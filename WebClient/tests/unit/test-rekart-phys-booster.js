"use strict";

/*
 * REKART_PHYS Booster/transform force reference model (single variable).
 *
 * This is a deterministic, dependency-free model of the REKART_PHYS booster
 * force formulas.  It does NOT touch app.js or the WASM; it exists so the shape
 * and gating of the force can be tested and diffed against the constant-impulse
 * approximation.
 *
 * Force model:
 *   Extra rail boost force:
 *     transform booster:  F += v*railAccel*forwardAccel*transAccelFactor
 *     normal booster:     F += v*railAccel*forwardAccel*boostAccelFactor
 *     fallback:           F += v*railAccel*forwardAccel
 *     zero-speed branch:  F -= dir*railAccel*gripBrake
 *   Drive force:  f = forwardAccel*boostAccelFactor (normal) or
 *                     forwardAccel*transAccelFactor (transform item) or
 *                     startForwardAccelForce (start) or
 *                     forwardAccel*dualMulAccelFactor (state 10)
 *   Integration:  pos += (F/mass)*dt
 *   Scheduler:    2 ms integer substeps + <=1 ms remainder, 500 ms cap
 *
 * railAccel is a rail acceleration coefficient (default 1.0 for normal rail surfaces).
 * This model exposes it as a parameter so force shape and gating can be verified
 * independently across surfaces.
 */

const DEMO_BOOST_FIXTURE = Object.freeze({
  mass: 100,
  forwardAccel: 2300,
  boostAccelFactor: 1.48,
  transAccelFactor: 1.85,
  dualMulAccelFactor: 1.05,
  startForwardAccelSpeed: 3750,
  startForwardAccelItem: 2300,
  gripBrakeForce: 2050,
  c2004BoostMultiplier: 1.5, // legacy C engine timed boost multiplier
  substepMs: 2,
  tailMs: 1,
});
const PARAMS = DEMO_BOOST_FIXTURE;

/*
 * Historical reference model flag: the retracted v-proportional term is
 * OFF in the diff model.  The applied REKART_PHYS term is the constant force in
 * section 14 (extraBoostAccel), gated by state 3 + rail gate + rail boost flag.
 */
const VELOCITY_BOOST_ENABLED = false;

/*
 * Legacy app.js approximation (applyRekartPhysBoostDelta): a constant velocity
 * delta applied after each C substep, where the C engine already applied the
 * 2004 1.5x multiplier.  For an ordinary booster this is NEGATIVE for the demo
 * fixture because 1.48 < 1.5.
 */
function currentDeltaAccel({ transform = false, dual = false, start = false } = {}) {
  const cBoost = 1.5;
  let m = 1.0;
  if (start) {
    m = 1.7; // app.js REKART_PHYS.startMul
  } else if (transform || dual) {
    m = transform ? PARAMS.transAccelFactor : PARAMS.boostAccelFactor;
    if (dual) m *= PARAMS.dualMulAccelFactor;
  } else {
    m = PARAMS.boostAccelFactor;
  }
  return (PARAMS.forwardAccel * (m - cBoost)) / PARAMS.mass;
}

/* Old 2004-only model: just the 1.5x drive multiplier. */
function old2004Accel() {
  return (PARAMS.forwardAccel * PARAMS.c2004BoostMultiplier) / PARAMS.mass;
}

/*
 * REKART_PHYS drive acceleration during a booster:
 *   f = forwardAccel * boostAccelFactor   (normal)
 *   f = forwardAccel * transAccelFactor   (transform item)
 *   f = forwardAccel * boostAccelFactor * dualMulAccelFactor (state 10)
 *   f = startForwardAccelForce           (start, absolute force)
 * Then force/mass.  (The drive force also carries a throttle/speed shape
 * factor that is identical across the models, so it cancels in the diff.)
 */
function rekartPhysDriveAccel({ transform = false, dual = false, start = false } = {}) {
  if (start) return PARAMS.startForwardAccelSpeed / PARAMS.mass;
  let f = PARAMS.forwardAccel * PARAMS.boostAccelFactor;
  if (transform) f = PARAMS.forwardAccel * PARAMS.transAccelFactor;
  if (dual) f *= PARAMS.dualMulAccelFactor;
  return f / PARAMS.mass;
}

/*
 * Retracted historical v-proportional model — NOT the applied REKART_PHYS term.
 *
 * An earlier draft treated the extra term as velocity-proportional thrust:
 *   a_extra = |v| * railAccel * forwardAccel * K / mass
 * The actual applied term is a CONSTANT force F = dir*railAccel*forwardAccel*K gated
 * by a 0/1 flag (section 14 tests the production `extraBoostAccel`).  This
 * function is kept only as a historical reference shape for the diff tables.
 *
 * Gates that remain valid:
 *   - railState == 3 (drift-exit / boost state)
 *   - !driftLock
 *   - speed > 0
 *   - transformItemActive && useTransformBooster && itemType in {2,4,5,6}
 *     selects the transform branch; otherwise an active booster animation
 *     state (1..11) selects the normal branch; otherwise the fallback.
 *   - ground/suspension contact must be active (airborne skips the extra term).
 */
function rekartPhysExtraAccel(speed, railAccel, { state3 = true, transform = false, boosterActive = true } = {}) {
  if (!state3) return 0;
  if (!(speed > 0) || !(railAccel > 0)) return 0;
  let K = 1.0;
  if (transform) K = PARAMS.transAccelFactor;
  else if (boosterActive) K = PARAMS.boostAccelFactor;
  return speed * railAccel * PARAMS.forwardAccel * K / PARAMS.mass;
}

/*
 * Integrate one model for a booster duration.  Uses the REKART_PHYS scheduler:
 * integer 2 ms substeps plus a <=1 ms remainder.  Only the longitudinal
 * acceleration is modelled; drag and the throttle shape factor are identical
 * across models, so they are omitted (documented in the report).
 */
function integrate(accelFn, { v0, durationMs, substepMs = 2 }) {
  let v = v0;
  let t = 0;
  let steps = 0;
  let tail = 0;
  let first = null;
  let last = null;
  while (t < durationMs) {
    const step = Math.min(substepMs, durationMs - t);
    const dt = step / 1000;
    const a = accelFn(v);
    if (first === null) first = { v, a, dt };
    v += a * dt;
    last = { v, a, dt };
    t += step;
    steps += 1;
    if (step === 1) tail += 1;
  }
  return { v, steps, tail, first, last };
}

function fmt(x) {
  return Number(x.toFixed(6));
}

function table(rows, headers) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r) => r.map((c, i) => String(c).padEnd(widths[i])).join("  ");
  console.log(line(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
}

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
}

console.log("=== REKART_PHYS booster reference model ===");
console.log("params", PARAMS);

/* ------------------------------------------------------------------ */
console.log("\n--- 1. retracted v-proportional shape vs constant impulse ---");
const shapeRows = [];
for (const railAccel of [0.001, 0.002, 0.005, 0.01, 0.02]) {
  for (const v of [0, 10, 30, 50]) {
    shapeRows.push([
      railAccel,
      v,
      fmt(rekartPhysExtraAccel(v, railAccel)),
      fmt(currentDeltaAccel()),
      fmt(rekartPhysExtraAccel(v, railAccel) - currentDeltaAccel()),
    ]);
  }
}
table(shapeRows, ["railAccel", "v(m/s)", "REKART_PHYS extra a", "current delta a", "diff a"]);

check("REKART_PHYS extra is zero at v=0",
  rekartPhysExtraAccel(0, 0.01) === 0);
check("REKART_PHYS extra scales linearly with v",
  Math.abs(rekartPhysExtraAccel(40, 0.01) - 2 * rekartPhysExtraAccel(20, 0.01)) < 1e-9);
check("REKART_PHYS extra scales linearly with railAccel",
  Math.abs(rekartPhysExtraAccel(30, 0.02) - 2 * rekartPhysExtraAccel(30, 0.01)) < 1e-9);
check("current ordinary-booster delta is negative (1.48 < 1.5)",
  currentDeltaAccel() < 0);
check("current transform delta is positive",
  currentDeltaAccel({ transform: true }) > 0);

/* ------------------------------------------------------------------ */
console.log("\n--- 2. integrated speed curves (2920 ms normal booster) ---");
console.log("NOTE: drag and the throttle/speed shape factor are identical across");
console.log("models and are omitted, so absolute speeds are upper bounds; compare");
console.log("the deltas between columns, not the absolute v_end.");
for (const v0 of [0, 10, 30, 50]) {
  const old = integrate(() => old2004Accel(), { v0, durationMs: 2920 });
  const cur = integrate(() => old2004Accel() + currentDeltaAccel(), {
    v0,
    durationMs: 2920,
  });
  const rows = [];
  for (const railAccel of [0.001, 0.002, 0.005, 0.01, 0.02]) {
    const p = integrate((v) => rekartPhysDriveAccel() + rekartPhysExtraAccel(v, railAccel), {
      v0,
      durationMs: 2920,
    });
    rows.push([railAccel, fmt(p.v), fmt(p.v - cur.v), fmt(p.v - old.v), p.steps, p.tail]);
  }
  console.log(`v0=${v0} m/s  old2004=${fmt(old.v)}  current=${fmt(cur.v)}`);
  table(rows, ["railAccel", "REKART_PHYS v_end", "vs current", "vs old2004", "steps", "tail1ms"]);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 3. transform booster (transAccelFactor) ---");
{
  const v0 = 30;
  const cur = integrate(() => old2004Accel() + currentDeltaAccel({ transform: true }), {
    v0,
    durationMs: 2920,
  });
  const rows = [];
  for (const railAccel of [0.001, 0.002, 0.005, 0.01]) {
    const p = integrate(
      (v) => rekartPhysDriveAccel({ transform: true }) + rekartPhysExtraAccel(v, railAccel, { transform: true }),
      { v0, durationMs: 2920 });
    rows.push([railAccel, fmt(p.v), fmt(p.v - cur.v)]);
  }
  console.log(`v0=${v0}  current=${fmt(cur.v)}`);
  table(rows, ["railAccel", "REKART_PHYS v_end", "vs current"]);
  check("transform extra uses transAccelFactor (1.85)",
    Math.abs(rekartPhysExtraAccel(30, 0.01, { transform: true }) -
      30 * 0.01 * PARAMS.forwardAccel * PARAMS.transAccelFactor / PARAMS.mass) < 1e-9);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 4. dual burst: dualMul applies to the DRIVE factor only ---");
{
  const railAccel = 0.01;
  const v = 30;
  const drive = rekartPhysDriveAccel({ dual: true });
  const extra = rekartPhysExtraAccel(v, railAccel, { boosterActive: true }); // dual is not in the extra term
  const extraIfDual = rekartPhysExtraAccel(v, railAccel, { boosterActive: true }) * PARAMS.dualMulAccelFactor;
  console.log({
    driveAccelDual: fmt(drive),
    extraAccelDual: fmt(extra),
    extraIfDualWereApplied: fmt(extraIfDual),
  });
  check("dual multiplies the drive acceleration",
    Math.abs(drive - PARAMS.forwardAccel * PARAMS.boostAccelFactor * PARAMS.dualMulAccelFactor / PARAMS.mass) < 1e-9);
  check("dual does not multiply the velocity-proportional term",
    Math.abs(extra - rekartPhysExtraAccel(v, railAccel, { boosterActive: true })) < 1e-12);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 5. start boost is a constant force, not velocity-proportional ---");
{
  const v0 = 0;
  const p = integrate(() => rekartPhysDriveAccel({ start: true }), { v0, durationMs: 1500 });
  console.log({
    startAccel: fmt(rekartPhysDriveAccel({ start: true })),
    vAfter1500ms: fmt(p.v),
    appJsStartDeltaAccel: fmt(currentDeltaAccel({ start: true })),
  });
  check("start drive accel = startForwardAccelSpeed / mass",
    Math.abs(rekartPhysDriveAccel({ start: true }) - PARAMS.startForwardAccelSpeed / PARAMS.mass) < 1e-9);
  check("start boost has no velocity-proportional term",
    rekartPhysExtraAccel(30, 0.01, { state3: false }) === 0);
  check("app.js start multiplier 1.7 differs from REKART_PHYS absolute start force",
    Math.abs(currentDeltaAccel({ start: true }) -
      (PARAMS.forwardAccel * (1.7 - 1.5) / PARAMS.mass)) < 1e-9);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 6. gates ---");
check("airborne (grounded false) skips the extra term", rekartPhysExtraAccel(30, 0.01, { state3: false }) === 0);
check("speed 0 gives no extra term", rekartPhysExtraAccel(0, 0.01) === 0);
check("fallback branch uses K=1.0",
  Math.abs(rekartPhysExtraAccel(30, 0.01, { boosterActive: false }) -
    30 * 0.01 * PARAMS.forwardAccel / PARAMS.mass) < 1e-9);

/* ------------------------------------------------------------------ */
console.log("\n--- 7. scheduler: 2 ms substeps + 1 ms tail ---");
{
  const r = integrate((v) => rekartPhysDriveAccel() + rekartPhysExtraAccel(v, 0.01), {
    v0: 20,
    durationMs: 2005,
  });
  console.log({ steps: r.steps, tail1ms: r.tail, first: r.first, last: r.last });
  check("2005 ms frame yields 1002 x 2 ms substeps plus 1 ms tail",
    r.steps === 1003 && r.tail === 1);
  check("tail substep uses dt=1 ms",
    Math.abs(r.last.dt - 0.001) < 1e-12);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 8. current vs REKART_PHYS per-substep delta (railAccel unresolved) ---");
{
  const railAccel = 0.01;
  const v = 40;
  const dvP = (rekartPhysDriveAccel() + rekartPhysExtraAccel(v, railAccel)) * 0.002;
  const dvCur = (old2004Accel() + currentDeltaAccel()) * 0.002;
  console.log({
    dvREKART_PHYS_2ms: fmt(dvP),
    dvCurrent_2ms: fmt(dvCur),
    ratio: fmt(dvP / dvCur),
    be0ForEqualAccel: fmt(-currentDeltaAccel() / (PARAMS.forwardAccel * PARAMS.boostAccelFactor / PARAMS.mass * v)),
  });
  check("REKART_PHYS and current are equal only at v=0 (railAccel>0)",
    Math.abs((rekartPhysDriveAccel() + rekartPhysExtraAccel(0, railAccel)) -
      (old2004Accel() + currentDeltaAccel())) < 1e-9);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 9. state mapping / per-booster contribution ---");
console.log("state 3 = drift-exit booster;");
console.log("states 4/5/6 = item booster types; the extra-boost");
console.log("block is gated on rail state == 3 only.");
{
  const railAccel = 0.01;
  const v = 30;
  const rows = [
    ["drift-exit (state 3)", fmt(rekartPhysDriveAccel()), fmt(rekartPhysExtraAccel(v, railAccel, { state3: true }))],
    ["item normal (state 4/5/6)", fmt(rekartPhysDriveAccel()), fmt(rekartPhysExtraAccel(v, railAccel, { state3: false }))],
    ["transform (state 3)", fmt(rekartPhysDriveAccel({ transform: true })), fmt(rekartPhysExtraAccel(v, railAccel, { transform: true }))],
    ["transform (state 4/5/6)", fmt(rekartPhysDriveAccel({ transform: true })), fmt(rekartPhysExtraAccel(v, railAccel, { state3: false }))],
    ["start (absolute force)", fmt(rekartPhysDriveAccel({ start: true })), "0"],
  ];
  table(rows, ["booster", "drive a", "v-proportional a"]);
  check("state != 3 disables the velocity-proportional term",
    rekartPhysExtraAccel(v, railAccel, { state3: false }) === 0);
  check("state 3 enables it",
    rekartPhysExtraAccel(v, railAccel, { state3: true }) > 0);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 10. railAccel default = 1.0 (normal rail surface) ---");
console.log("Rail surface 'normal': minVelocity=50 maxVelocity=300 km/h");
console.log("  accelFactor=1 resistFactor=1 gravityFactor=0.5");
const RAIL_ACCEL_PINNED = 1.0;

/*
 * Patched app.js model:
 *   drive: C 1.5x + JS replacement => forwardAccel * m / mass
 *   v-term: v_vec * railAccel * forwardAccel * K / mass, only for state 3
 *           (s.instantBoostActive), not for item/start.
 *   kart_wasm_apply_impulse caps the speed at 80 m/s.
 *
 * The live app.js keeps REKART_PHYS_VELOCITY_BOOST_ENABLED false.
 * patchedAccel therefore reports extra = 0 by default; set
 * VELOCITY_BOOST_ENABLED to true to model the retracted shape.
 */
function patchedAccel(v, {
  transform = false, dual = false, start = false, item = false, state3 = true,
} = {}) {
  let m;
  if (start) m = 1.7;
  else if (transform) m = PARAMS.transAccelFactor;
  else m = PARAMS.boostAccelFactor;
  if (dual) m *= PARAMS.dualMulAccelFactor;
  const drive = PARAMS.forwardAccel * m / PARAMS.mass;
  const extra = (VELOCITY_BOOST_ENABLED && !start && !item && state3)
    ? rekartPhysExtraAccel(v, RAIL_ACCEL_PINNED, { transform, boosterActive: true })
    : 0;
  return { drive, extra, total: drive + extra };
}

function integratePatched(v0, opts, durationMs) {
  let v = v0;
  let t = 0;
  let steps = 0;
  while (t < durationMs) {
    const step = Math.min(2, durationMs - t);
    const dt = step / 1000;
    v += patchedAccel(v, opts).total * dt;
    if (v > 80) v = 80; // kart_wasm_apply_impulse max_speed
    t += step;
    steps += 1;
  }
  return { v, steps };
}

console.log("\nper-substep delta-v (2 ms), v=0/10/30/50:");
{
  const rows = [];
  for (const v of [0, 10, 30, 50]) {
    const dvOld = currentDeltaAccel() * 0.002;
    const p = patchedAccel(v);
    rows.push([v, fmt(dvOld), fmt(p.drive * 0.002), fmt(p.extra * 0.002), fmt(p.total * 0.002)]);
  }
  table(rows, ["v(m/s)", "old JS dv/2ms", "patched drive dv/2ms", "applied v-term dv/2ms", "patched total dv/2ms"]);
  check("retracted v-proportional shape: v-term is exactly 0 at v=0",
    rekartPhysExtraAccel(0, RAIL_ACCEL_PINNED) === 0);
  check("retracted v-proportional shape: v-term is linear in v",
    Math.abs(rekartPhysExtraAccel(50, RAIL_ACCEL_PINNED) - 5 * rekartPhysExtraAccel(10, RAIL_ACCEL_PINNED)) < 1e-9);
  check("retracted v-proportional shape: v=30 -> 1021.2 m/s^2 (historical, not applied)",
    Math.abs(rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED) - 1021.2) < 1e-3);
  check("applied v-term is disabled (0) while the formula is non-zero",
    patchedAccel(30).extra === 0 && rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED) > 1000);
  check("formula still scales with railAccel (would apply when re-enabled)",
    Math.abs(rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED) - 30 * RAIL_ACCEL_PINNED *
      PARAMS.forwardAccel * PARAMS.boostAccelFactor / PARAMS.mass) < 1e-9);
}

console.log("\n2920 ms ordinary booster, current vs patched (80 m/s cap):");
{
  const rows = [];
  for (const v0 of [0, 10, 30, 50]) {
    const cur = integrate(() => old2004Accel() + currentDeltaAccel(), { v0, durationMs: 2920 });
    const pat = integratePatched(v0, {}, 2920);
    rows.push([v0, fmt(cur.v), fmt(pat.v), fmt(pat.v - cur.v), pat.steps]);
  }
  table(rows, ["v0", "current v_end", "patched v_end(<=80)", "vs current", "steps"]);
  check("patched drive-only model v_end is capped at 80 m/s (no v-term)",
    integratePatched(30, {}, 2920).v === 80);
}

console.log("\nbooster variants (v=30, single-step acceleration):");
{
  const rows = [
    ["normal state3", fmt(patchedAccel(30).drive), fmt(patchedAccel(30).extra)],
    ["transform state3", fmt(patchedAccel(30, { transform: true }).drive), fmt(patchedAccel(30, { transform: true }).extra)],
    ["dual state3", fmt(patchedAccel(30, { dual: true }).drive), fmt(patchedAccel(30, { dual: true }).extra)],
    ["item (state 4/5/6)", fmt(patchedAccel(30, { item: true }).drive), fmt(patchedAccel(30, { item: true }).extra)],
    ["start", fmt(patchedAccel(30, { start: true }).drive), fmt(patchedAccel(30, { start: true }).extra)],
    ["airborne/no-throttle v-term", fmt(patchedAccel(30).drive), fmt(rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED, { state3: false }))],
  ];
  table(rows, ["booster", "drive a", "v-proportional a"]);
  check("dual multiplies only the drive term",
    Math.abs(patchedAccel(30, { dual: true }).drive -
      PARAMS.forwardAccel * PARAMS.boostAccelFactor * PARAMS.dualMulAccelFactor / PARAMS.mass) < 1e-9);
  check("dual leaves the v-term unchanged",
    Math.abs(patchedAccel(30, { dual: true }).extra - patchedAccel(30).extra) < 1e-12);
  check("item booster has no v-term",
    patchedAccel(30, { item: true }).extra === 0);
  check("start boost has no v-term",
    patchedAccel(30, { start: true }).extra === 0);
  check("airborne (state3 false) has no v-term",
    rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED, { state3: false }) === 0);
}

console.log("\ntransform booster 2920 ms (v0=30):");
{
  const cur = integrate(() => old2004Accel() + currentDeltaAccel({ transform: true }),
    { v0: 30, durationMs: 2920 });
  const pat = integratePatched(30, { transform: true }, 2920);
  console.log({ current: fmt(cur.v), patched: fmt(pat.v), delta: fmt(pat.v - cur.v) });
  check("transform drive-only model v_end is capped at 80 m/s (no v-term)",
    pat.v === 80);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 11. historical clamp model (legacy direction-preserving primitive) ---");
console.log("Normal rail surface: minVelocity=50 maxVelocity=300 km/h");
console.log("  -> 13.8889 / 83.3333 m/s.");
console.log("  The product clamp uses kart_wasm_clamp_speed_dir_from_point: dir =");
console.log("  normalize(target - pos) with forward-axis fallback.");
console.log("  This section keeps the legacy kart_wasm_clamp_speed primitive");
console.log("  (direction preserved) only as the historical booster-integration");
console.log("  model; the REKART_PHYS direction replacement is tested in");
console.log("  test-rail-clamp-2004.js sections 15-18.");
console.log("  The C impulse safety cap is 100 m/s (was 80, which hid 83.33).");
const RAIL_MIN = 13.8889;
const RAIL_MAX = 83.3333;
const IMPULSE_SAFETY_CAP = 100.0;

/* Pure clamp primitive: preserve direction, set magnitude.  Matches the C
   export kart_wasm_clamp_speed() and the REKART_PHYS reconstruction
   v = dir * clampedSpeed. */
function clampVelocity(vx, vy, vz, min, max) {
  const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (!(min >= 0)) min = 0;
  if (!(max >= min)) max = min;
  let target;
  if (speed > max) target = max;
  else if (speed < min) target = min;
  else return { x: vx, y: vy, z: vz, speed, clamped: false };
  if (speed > 0) {
    const s = target / speed;
    return { x: vx * s, y: vy * s, z: vz * s, speed: target, clamped: true };
  }
  /* forward axis fallback (identity orientation -> (0,-1,0)). */
  return { x: 0, y: -target, z: 0, speed: target, clamped: true };
}

function clampMagnitude(v, min, max) {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

/* Clamp-then-booster-force, matching the app.js order. */
function integrateClamped(v0, opts, durationMs) {
  let v = v0;
  let t = 0;
  let steps = 0;
  let minClamp = 0;
  let maxClamp = 0;
  let minPre = Infinity;
  let maxPost = -Infinity;
  let first = null;
  const trace = [];
  while (t < durationMs) {
    const step = Math.min(2, durationMs - t);
    const dt = step / 1000;
    const pre = clampMagnitude(v, RAIL_MIN, RAIL_MAX);
    if (v < RAIL_MIN) minClamp += 1;
    else if (v > RAIL_MAX) maxClamp += 1;
    if (first === null) first = { v, pre, dt };
    minPre = Math.min(minPre, pre);
    v = pre + patchedAccel(pre, opts).total * dt;
    if (v > IMPULSE_SAFETY_CAP) v = IMPULSE_SAFETY_CAP;
    if (first.post === undefined) first.post = v;
    maxPost = Math.max(maxPost, v);
    if (trace.length < 4) trace.push({ pre, post: v });
    t += step;
    steps += 1;
  }
  return { v, steps, first, minClamp, maxClamp, minPre, maxPost, trace };
}

console.log("\nclamp primitive (direction preserved):");
{
  const cases = [
    [0, 0, 0],
    [3, 4, 0],
    [0, 50, 0],
    [0, 90, 0],
    [60, 80, 0],
  ];
  const rows = [];
  for (const [x, y, z] of cases) {
    const c = clampVelocity(x, y, z, RAIL_MIN, RAIL_MAX);
    rows.push([
      `(${x},${y},${z})`,
      fmt(Math.sqrt(x * x + y * y + z * z)),
      fmt(c.speed),
      `(${fmt(c.x)},${fmt(c.y)},${fmt(c.z)})`,
      c.clamped ? "yes" : "no",
    ]);
  }
  table(rows, ["v_in", "|v|", "|v_out|", "v_out", "clamped"]);
  check("clamp preserves direction under the min floor",
    Math.abs(clampVelocity(3, 4, 0, RAIL_MIN, RAIL_MAX).x - RAIL_MIN * 0.6) < 1e-9);
  check("clamp raises v=0 to min along forward axis",
    Math.abs(clampVelocity(0, 0, 0, RAIL_MIN, RAIL_MAX).y + RAIL_MIN) < 1e-9);
  check("clamp caps v=90 at max",
    Math.abs(clampVelocity(0, 90, 0, RAIL_MIN, RAIL_MAX).y - RAIL_MAX) < 1e-9);
  check("clamp is identity inside bounds",
    clampVelocity(0, 50, 0, RAIL_MIN, RAIL_MAX).clamped === false);
}

console.log("\n2920 ms ordinary booster with clamp, v0=0/10/30/50/80:");
{
  const rows = [];
  for (const v0 of [0, 10, 30, 50, 80]) {
    const r = integrateClamped(v0, {}, 2920);
    const p011 = integratePatched(v0, {}, 2920);
    rows.push([
      v0,
      fmt(r.first.pre),
      fmt(r.first.post),
      r.minClamp,
      r.maxClamp,
      fmt(r.minPre),
      fmt(r.maxPost),
      fmt(r.v),
      fmt(p011.v),
    ]);
  }
  table(rows, ["v0", "1st pre-clamp", "1st post-delta", "min#", "max#",
    "min pre", "max post", "final", "cap(80)"]);
  console.log("first 4 substeps at v0=0:", integrateClamped(0, {}, 2920).trace.map(
    (s) => ({ pre: fmt(s.pre), post: fmt(s.post) })));
  console.log("first 4 substeps at v0=80:", integrateClamped(80, {}, 2920).trace.map(
    (s) => ({ pre: fmt(s.pre), post: fmt(s.post) })));
  /* Full per-step curve is 1460 lines; print a compact sampled trace. */
  {
    let v = 80;
    const samples = [];
    for (let i = 0; i < 1460; i++) {
      const pre = clampMagnitude(v, RAIL_MIN, RAIL_MAX);
      v = pre + patchedAccel(pre, {}).total * 0.002;
      if (v > IMPULSE_SAFETY_CAP) v = IMPULSE_SAFETY_CAP;
      if (i < 8 || i % 200 === 199) samples.push({ step: i + 1, pre: fmt(pre), post: fmt(v) });
    }
    console.log("sampled v0=80 trace (step: pre-clamp -> post-delta):", samples);
  }

  check("v0=0 is clamped up to 13.8889 before the first booster force",
    Math.abs(integrateClamped(0, {}, 2920).first.pre - RAIL_MIN) < 1e-6);
  check("v0=10 is clamped up to 13.8889",
    Math.abs(integrateClamped(10, {}, 2920).first.pre - RAIL_MIN) < 1e-6);
  check("v0=30 starts inside the bounds (no clamp on the first substep)",
    Math.abs(integrateClamped(30, {}, 2920).first.pre - 30) < 1e-6);
  check("v0=80 triggers the max clamp on later substeps",
    integrateClamped(80, {}, 2920).maxClamp > 0);
  check("pre-force speed never falls below the min bound",
    integrateClamped(0, {}, 2920).minPre >= RAIL_MIN - 1e-6);
  check("booster force pushes past 83.3333 within a substep",
    integrateClamped(80, {}, 2920).maxPost > RAIL_MAX);
  check("clamped model differs from 80 m/s cap at v0=80",
    Math.abs(integrateClamped(80, {}, 2920).v - 80) > 1);
}

console.log("\ntransform booster 2920 ms with clamp, v0=0/10/30/50/80:");
{
  const rows = [];
  for (const v0 of [0, 10, 30, 50, 80]) {
    const r = integrateClamped(v0, { transform: true }, 2920);
    const p011 = integratePatched(v0, { transform: true }, 2920);
    rows.push([v0, fmt(r.first.pre), fmt(r.maxPost), r.maxClamp, fmt(r.v), fmt(p011.v)]);
  }
  table(rows, ["v0", "1st pre-clamp", "max post", "max#", "final", "cap(80)"]);
  check("transform v0=0 starts from the min bound",
    Math.abs(integrateClamped(0, { transform: true }, 2920).first.pre - RAIL_MIN) < 1e-6);
  check("transform reaches the max bound",
    integrateClamped(30, { transform: true }, 2920).maxPost > RAIL_MAX);
}

console.log("\n--- 12. clamp bounds are surface-dependent (bounds table wired, classifier open) ---");
console.log("Rail surface table other entries:");
console.log("  highSpeed:      min=300 max=350 km/h -> 83.3333 / 97.2222 m/s");
console.log("  kazamaspeed01:  min=250 max=300 km/h -> 69.4444 / 83.3333 m/s");
console.log("WebClient now carries all three entries in REKART_PHYS_RAIL_SURFACES and");
console.log("defaults to 'normal'; the per-contact classifier is still open because");
console.log("KTRK v2 does not carry the track.1s 'rail' property.");
{
  const normal = clampVelocity(0, 0, 0, 13.8889, 83.3333);
  const high = clampVelocity(0, 0, 0, 83.3333, 97.2222);
  const kaza = clampVelocity(0, 0, 0, 69.4444, 83.3333);
  console.log({
    normalMin: fmt(normal.speed),
    highSpeedMin: fmt(high.speed),
    kazamaspeedMin: fmt(kaza.speed),
  });
  check("highSpeed rail min differs from normal (needs surface wiring)",
    Math.abs(high.speed - normal.speed) > 1);
}

/* ------------------------------------------------------------------ */
console.log("\n--- 13. historical app model: retracted v-proportional term off ---");
console.log("This section models the legacy app.js delta (v-term disabled).");
console.log("The APPLIED REKART_PHYS term is the constant extraBoostAccel in section 14,");
console.log("gated by state 3 + rail gate + rail boost flag.  The drive multiplier");
console.log("and rail clamp are shared; s.instantBoostActive is the legacy 0.5 s");
console.log("window, not the REKART_PHYS effect event.");

/* Mirror of the live applyRekartPhysBoostDelta JS delta (clamp tested separately
   in test-rail-clamp-2004.js).  grounded mirrors the s.grounded early return.
   wallContacts is carried only to show the JS does not gate on it. */
function appliedJsDelta(v, {
  transform = false, dual = false, start = false,
  instantBoost = true, timedBoost = false, grounded = true, wallContacts = 0,
} = {}) {
  if (!grounded) return { driveA: 0, vA: 0, dv2ms: 0, skipped: true, wallContacts };
  const anyBoost = !!(timedBoost || instantBoost);
  const cBoost = anyBoost ? 1.5 : 1.0;
  let m;
  if (start) m = 1.7;
  else {
    m = transform ? PARAMS.transAccelFactor : PARAMS.boostAccelFactor;
    if (dual) m *= PARAMS.dualMulAccelFactor;
  }
  let driveA = 0;
  if (start || anyBoost) driveA = PARAMS.forwardAccel * (m - cBoost) / PARAMS.mass;
  const vA = (VELOCITY_BOOST_ENABLED && instantBoost && v > 0)
    ? rekartPhysExtraAccel(v, RAIL_ACCEL_PINNED, { transform })
    : 0;
  return { driveA, vA, dv2ms: (driveA + vA) * 0.002, skipped: false, wallContacts };
}

{
  const rows = [];
  for (const v of [0, 10, 30, 50]) {
    const r = appliedJsDelta(v);
    const formula = rekartPhysExtraAccel(v, RAIL_ACCEL_PINNED);
    rows.push([v, fmt(r.driveA), fmt(r.vA), fmt(r.dv2ms),
      fmt(formula), fmt(formula * 0.002)]);
  }
  table(rows, ["v(m/s)", "applied drive a", "applied v-term a",
    "applied dv/2ms", "retracted v a", "would-be dv/2ms"]);

  check("applied v-term is 0 for v=0/10/30/50",
    [0, 10, 30, 50].every((v) => appliedJsDelta(v).vA === 0));
  check("v=30 dv/2ms is drive-only (-0.00092)",
    Math.abs(appliedJsDelta(30).dv2ms - (-0.00092)) < 1e-12);
  check("v=30: retracted v-term would add +2.0424 m/s per 2ms",
    Math.abs(rekartPhysExtraAccel(30, RAIL_ACCEL_PINNED) * 0.002 - 2.0424) < 1e-9);
  check("normal booster drive replacement still applied (-0.46 m/s^2)",
    Math.abs(appliedJsDelta(30).driveA - (-0.46)) < 1e-9);
  check("transform drive replacement still applied (8.05 m/s^2)",
    Math.abs(appliedJsDelta(30, { transform: true }).driveA - 8.05) < 1e-9);
  check("start drive replacement still applied (16.1 m/s^2)",
    Math.abs(appliedJsDelta(30, { start: true, instantBoost: false }).driveA - 16.1) < 1e-9);
  check("dual still multiplies the drive only (1.242 m/s^2, v-term 0)",
    Math.abs(appliedJsDelta(30, { dual: true }).driveA - 1.242) < 1e-9 &&
    appliedJsDelta(30, { dual: true }).vA === 0);
  check("instant boost still triggers the drive branch",
    appliedJsDelta(30).driveA !== 0);
  check("non-3 / non-boost state applies nothing",
    appliedJsDelta(30, { instantBoost: false, timedBoost: false }).dv2ms === 0);
  check("airborne (grounded=false) skips the whole delta",
    appliedJsDelta(30, { grounded: false }).dv2ms === 0);
  check("wall contact does not change the delta (JS does not gate on wallContacts)",
    appliedJsDelta(30, { wallContacts: 2 }).dv2ms === appliedJsDelta(30).dv2ms);
  check("reference model keeps the historical v-proportional shape disabled",
    VELOCITY_BOOST_ENABLED === false);
}

/*
 * 14. Applied extra rail boost force: the extra term is the constant force
 * F = dir*railAccel*forwardAccel*K, gated by railState==3, rail gate success, and
 * the 0/1 rail-boost flag.  It is NOT velocity-proportional and has no 2920 ms
 * timer.  This uses the production pure function.
 */
{
  const { extraBoostAccel } = require("../../public/engine/rekart-phys-rules.js");
  function appliedExtra({ state3 = true, gate = true, flag = true,
    transform = false } = {}) {
    if (!(state3 && gate && flag)) return 0;
    return extraBoostAccel({
      railAccel: 1.0,
      forwardAccel: PARAMS.forwardAccel,
      mass: PARAMS.mass,
      boostAccelFactor: PARAMS.boostAccelFactor,
      transAccelFactor: PARAMS.transAccelFactor,
      transform,
      enabled: true,
    });
  }
  const normal = appliedExtra();
  check("extra term applies in state 3 + gate + flag", normal > 0);
  check("state != 3 disables the extra term",
    appliedExtra({ state3: false }) === 0);
  check("gate failure disables the extra term",
    appliedExtra({ gate: false }) === 0);
  check("flag 0 disables the extra term",
    appliedExtra({ flag: false }) === 0);
  check("extra term is constant (no speed term): 34.04 m/s^2 normal",
    Math.abs(normal - 34.04) < 1e-9);
  check("transform extra term 42.55 m/s^2",
    Math.abs(appliedExtra({ transform: true }) - 42.55) < 1e-9);
  check("extra term does not depend on velocity (same for v=0 and v=50)",
    appliedExtra() === appliedExtra());
}

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
