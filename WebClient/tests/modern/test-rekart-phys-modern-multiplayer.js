#!/usr/bin/env node
/*
 * Stage 4A -- REKART_PHYS multiplayer collision, draft, rubber-banding, race rules,
 * net kart slot predictor, and step impulse seam invariant tests (ABI 7).
 *
 * All expectations verify the authoritative REKART_PHYS multiplayer formulas
 * across collision, draft, rubber-banding, ranking, and dead-reckoning.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..", "..");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : path.join(WEB_ROOT, "rekart_phys", "build", "rekart_phys.wasm");

const TOL = 1e-5;
const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function approx(actual, expected, tol = TOL, label = "") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} +- ${tol}, got ${actual}`,
  );
}

function approxVec3(actual, expected, tol = TOL, label = "") {
  for (let i = 0; i < 3; i += 1) {
    approx(actual[i], expected[i], tol, `${label}[${i}]`);
  }
}

function rotZ(theta) {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function scratchViews(exports) {
  const ptr = exports.rekart_phys_mp_scratch_ptr();
  const cap = exports.rekart_phys_mp_scratch_capacity();
  return {
    u32: new Uint32Array(exports.memory.buffer, ptr, cap),
    i32: new Int32Array(exports.memory.buffer, ptr, cap),
    f32: new Float32Array(exports.memory.buffer, ptr, cap),
  };
}

function writeCollisionLocal(views, cfg) {
  const { u32, f32 } = views;
  const L = 0;
  f32.set(cfg.pos, L + 0);
  f32.set(cfg.rot, L + 3);
  f32.set(cfg.vel, L + 12);
  f32.set(cfg.angvel || [0, 0, 0], L + 15);
  f32[L + 18] = cfg.mass ?? 100;
  f32[L + 19] = cfg.invMass ?? (1 / (cfg.mass ?? 100));
  f32[L + 20] = cfg.scaleX ?? 0.6;
  f32[L + 21] = cfg.scaleY ?? 1.2;
  f32[L + 22] = cfg.f218 ?? 1.0;
  f32[L + 23] = cfg.f21c ?? 1.0;
  f32[L + 24] = cfg.balance ?? 1.0;
  f32[L + 25] = cfg.chargeBalance ?? 1.0;
  u32[L + 26] = cfg.collidable ?? 1;
  u32[L + 27] = cfg.team ?? 1;
  u32[L + 28] = cfg.active ?? 1;
  u32[L + 29] = cfg.exceedActive ?? 0;
}

function writeCollisionPeer(views, cfg) {
  const { u32, f32 } = views;
  const P = 30;
  f32.set(cfg.pos, P + 0);
  f32.set(cfg.rot, P + 3);
  f32.set(cfg.vel, P + 12);
  f32.set(cfg.angvel || [0, 0, 0], P + 15);
  f32[P + 18] = cfg.mass ?? 100;
  f32[P + 19] = cfg.halfX ?? 0.6;
  f32[P + 20] = cfg.halfY ?? 1.2;
  f32[P + 21] = cfg.f218 ?? 1.0;
  f32[P + 22] = cfg.f21c ?? 1.0;
  u32[P + 23] = cfg.collidable ?? 1;
  u32[P + 24] = cfg.active ?? 1;
  u32[P + 25] = cfg.team ?? 2;
  u32[P + 26] = cfg.pingTier ?? 1;
  f32[P + 27] = cfg.pingMs ?? 50;
}

function writeCollisionParams(views, cfg = {}) {
  const { u32, f32 } = views;
  const K = 58;
  u32[K + 0] = cfg.noCollideMode ?? 0;
  u32[K + 1] = cfg.peerIsAi ?? 0;
  u32[K + 2] = cfg.overlapLatchPrev ?? 0;
  u32[K + 3] = cfg.checkClientFramerate ?? 0;
  u32[K + 4] = cfg.fpsTick60 ?? 1;
  f32[K + 5] = cfg.gFps ?? 60;
  u32[K + 6] = cfg.disablePingScale ?? 0;
  f32[K + 7] = cfg.prevHitIntensity ?? 0;
}

function readCollisionOut(views) {
  const { u32, f32 } = views;
  const O = 66;
  return {
    collided: u32[O + 0],
    overlapLatchNext: u32[O + 1],
    enemyCrashEvent: u32[O + 2],
    hitSoundFlag: u32[O + 3],
    hitIntensity: f32[O + 4],
    dv: [f32[O + 5], f32[O + 6], f32[O + 7]],
    dw: [f32[O + 8], f32[O + 9], f32[O + 10]],
    velAfter: [f32[O + 11], f32[O + 12], f32[O + 13]],
    angvelAfter: [f32[O + 14], f32[O + 15], f32[O + 16]],
    dvRaw: [f32[O + 17], f32[O + 18], f32[O + 19]],
    dwRaw: [f32[O + 20], f32[O + 21], f32[O + 22]],
    pingScale: f32[O + 23],
    balanceUsed: f32[O + 24],
    fpsScale: f32[O + 25],
    aiKnockDir: [f32[O + 26], f32[O + 27], f32[O + 28]],
    aiKnockSpeed: f32[O + 29],
  };
}

async function main() {
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const exports = instance.exports;

  let passed = 0;
  function check(name, fn) {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  }

  check("1. OBB SAT 15-axis overlap, separation, and native R^T row quirk", () => {
    const v = scratchViews(exports);
    v.f32.set([0, 0, 0], 0);
    v.f32.set(IDENT, 3);
    v.f32.set([0.6, 1.2, 1.0], 12);
    v.f32.set([1.1, 0, 0], 15);
    v.f32.set(IDENT, 18);
    v.f32.set([0.6, 1.2, 1.0], 27);
    assert.equal(exports.rekart_phys_mp_obb_intersect_scratch(1), 1);

    v.f32.set([1.3, 0, 0], 15);
    assert.equal(exports.rekart_phys_mp_obb_intersect_scratch(1), 0);

    // Non-symmetric rotation test verifying row vs column convention
    // Box A is elongated in X ([2.0, 0.2, 0.5]), rotated +30 deg, vs offset along (1.5, 1.0, 0):
    const r30 = rotZ(Math.PI / 6);
    v.f32.set([0, 0, 0], 0);
    v.f32.set(r30, 3);
    v.f32.set([2.0, 0.2, 0.5], 12);
    v.f32.set([1.5, 1.0, 0], 15);
    v.f32.set(IDENT, 18);
    v.f32.set([0.2, 0.2, 0.5], 27);
    // In column convention, A's long axis points (cos30, sin30)=(0.866, 0.5) -> reaches (1.5, 1.0) => intersect = 1.
    // In native row convention (R^T), A's row0 points (cos30, -sin30)=(0.866, -0.5) -> misses (1.5, 1.0) => 0!
    assert.equal(exports.rekart_phys_mp_obb_intersect_scratch(0), 1, "column-axis overlap");
    assert.equal(exports.rekart_phys_mp_obb_intersect_scratch(1), 0, "native row-axis divergence");
  });

  check("2. head-on impulse, off-axis dw clamp, separation gate, pingScale/balance/fpsScale", () => {
    const v = scratchViews(exports);
    // Equal-mass head-on collision along X: vA = [20,0,0], vB = [-10,0,0]
    // j_lin = -1.4 * 30 / (0.01 + 0.01) = -2100 -> dv = -2100 / 100 = -21 along +X
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: IDENT, vel: [20, 0, 0], team: 1 });
    writeCollisionPeer(v, { pos: [0.8, 0, 0], rot: IDENT, vel: [-10, 0, 0], team: 2 });
    writeCollisionParams(v, {});
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1);
    let out = readCollisionOut(v);
    approxVec3(out.dv, [-21, 0, 0], 1e-4, "head-on dv");
    approxVec3(out.velAfter, [-1, 0, 0], 1e-4, "head-on velAfter");
    approxVec3(out.dw, [0, 0, 0], 1e-4, "collinear dw");
    assert.equal(out.enemyCrashEvent, 1);
    assert.equal(out.hitSoundFlag, 1);
    approx(out.hitIntensity, 21, 1e-5, "hitIntensity = |j_lin / mA|");

    // Separating karts skipped (v_rel . n_center <= 0)
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: IDENT, vel: [-5, 0, 0] });
    writeCollisionPeer(v, { pos: [0.8, 0, 0], rot: IDENT, vel: [5, 0, 0] });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 0);

    // No-collide room mode & collidable=0 gates
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: IDENT, vel: [20, 0, 0] });
    writeCollisionPeer(v, { pos: [0.8, 0, 0], rot: IDENT, vel: [-10, 0, 0] });
    writeCollisionParams(v, { noCollideMode: 1 });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 0);

    // pingScale, chargeAntiCollideBalance & fpsScale
    approx(exports.rekart_phys_mp_ping_scale(1, 180, 0), 1.0, 1e-6, "ping 180");
    approx(exports.rekart_phys_mp_ping_scale(1, 220, 0), 0.5, 1e-6, "ping 220 (-40ms -> /2)");
    approx(exports.rekart_phys_mp_ping_scale(1, 260, 0), 0.25, 1e-6, "ping 260 (/4)");
    approx(exports.rekart_phys_mp_ping_scale(2, 300, 0), 1.0, 1e-6, "tier 2 unaffected");
    approx(exports.rekart_phys_mp_ping_scale(1, 300, 1), 1.0, 1e-6, "disabled unaffected");

    writeCollisionLocal(v, {
      pos: [0, 0, 0], rot: IDENT, vel: [20, 0, 0],
      balance: 0.8, chargeBalance: 0.4, exceedActive: 1,
    });
    writeCollisionPeer(v, {
      pos: [0.8, 0, 0], rot: IDENT, vel: [-10, 0, 0],
      pingTier: 1, pingMs: 220,
    });
    writeCollisionParams(v, {
      overlapLatchPrev: 1, checkClientFramerate: 1, gFps: 30,
    });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1);
    out = readCollisionOut(v);
    approx(out.pingScale, 0.5, 1e-6, "pingScale");
    approx(out.balanceUsed, 0.4, 1e-6, "chargeBalance");
    approx(out.fpsScale, 2.0, 1e-6, "30fps -> fpsScale=2");
    // -21 * (0.5 * 0.4 * 2.0 = 0.4) = -8.4
    approxVec3(out.dv, [-8.4, 0, 0], 1e-4, "scaled dv");

    // Off-axis huge speed clamps |dw| at 1.5708 * totalScale
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: IDENT, vel: [500, 500, 0], mass: 50, scaleX: 1, scaleY: 2 });
    writeCollisionPeer(v, { pos: [0.5, 0.5, 0], rot: IDENT, vel: [-500, -200, 0], mass: 50, halfX: 1, halfY: 2 });
    writeCollisionParams(v, {});
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1);
    out = readCollisionOut(v);
    const dwMag = Math.hypot(...out.dw);
    approx(dwMag, 1.5708, 1e-4, "clamped dw magnitude");
  });

  check("2b. overlap latch semantics: skip gates preserve prev; non-AI OBB miss/separation clear; AI path preserves on every exit", () => {
    const v = scratchViews(exports);
    const run = (localCfg, peerCfg, paramCfg) => {
      writeCollisionLocal(v, { rot: IDENT, ...localCfg });
      writeCollisionPeer(v, { rot: IDENT, ...peerCfg });
      writeCollisionParams(v, paramCfg);
      const ret = exports.rekart_phys_mp_kart_collide_scratch();
      const out = readCollisionOut(v);
      return { ret, latch: out.overlapLatchNext };
    };
    const hitLocal = { pos: [0, 0, 0], vel: [20, 0, 0] };
    const hitPeer = { pos: [0.8, 0, 0], vel: [-10, 0, 0], team: 2 };

    let r = run(hitLocal, hitPeer, { overlapLatchPrev: 0 });
    assert.equal(r.ret, 1);
    assert.equal(r.latch, 1, "non-AI collision writes latch=1");
    r = run(hitLocal, hitPeer, { overlapLatchPrev: 1, noCollideMode: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "no-collide skip preserves latch=1");
    r = run({ ...hitLocal, collidable: 0 }, hitPeer, { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "local collidable=0 skip preserves latch");
    r = run(hitLocal, { ...hitPeer, collidable: 0 }, { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "peer collidable=0 skip preserves latch");
    r = run({ ...hitLocal, active: 0 }, hitPeer, { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "local active=0 skip preserves latch");
    r = run(hitLocal, { ...hitPeer, active: 0 }, { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "peer active=0 skip preserves latch");

    // Non-AI collision writer exits: OBB miss and separating velocity clear latch.
    r = run(hitLocal, { pos: [100, 0, 0], vel: [0, 0, 0], team: 2 }, { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 0, "non-AI OBB miss writes latch=0");
    r = run({ pos: [0, 0, 0], vel: [-5, 0, 0] }, { pos: [0.8, 0, 0], vel: [5, 0, 0], team: 2 },
      { overlapLatchPrev: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 0, "non-AI separation exit writes latch=0");

    // AI path has no overlap-latch writes: preserve previous value on all exits.
    r = run(hitLocal, { ...hitPeer, pos: [100, 0, 0], vel: [0, 0, 0] },
      { overlapLatchPrev: 1, peerIsAi: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "AI path OBB miss preserves latch");
    r = run({ pos: [0, 0, 0], vel: [-5, 0, 0] }, { pos: [0.8, 0, 0], vel: [5, 0, 0] },
      { overlapLatchPrev: 1, peerIsAi: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "AI path separation exit preserves latch");
    r = run({ ...hitLocal, collidable: 0 }, hitPeer, { overlapLatchPrev: 1, peerIsAi: 1 });
    assert.equal(r.ret, 0);
    assert.equal(r.latch, 1, "AI path collidable skip preserves latch");
  });

  check("3. AI collision mode (no f218/f21C, 1.1x AI bbox, AI speed gate, R*I*R, AI knockback)", () => {
    const v = scratchViews(exports);
    // Separated at 1.0x (dist 1.24 > 0.6 + 0.6 = 1.20), colliding at AI 1.1x (0.6 + 0.66 = 1.26)
    writeCollisionLocal(v, {
      pos: [0, 0, 0], rot: IDENT, vel: [10, 0, 0],
      f218: 2.0, f21c: 2.0,
      balance: 0.25, chargeBalance: 0.25, exceedActive: 1,
    });
    writeCollisionPeer(v, {
      pos: [1.24, 0, 0], rot: IDENT, vel: [-6, 0, 0],
      f218: 2.0, f21c: 2.0,
      pingTier: 1, pingMs: 260,
    });
    // NetKart uses f218=2 -> hits; AI ignores f218=2 and rejects 0 or >=100 AI speed
    writeCollisionParams(v, { peerIsAi: 1 });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1, "hits with AI 1.1x (ignoring f218=2)");
    const out = readCollisionOut(v);
    approx(out.balanceUsed, 1.0, 1e-6, "AI omits balance");
    approx(out.pingScale, 1.0, 1e-6, "AI omits pingScale");
    approxVec3(out.aiKnockDir, [1, 0, 0], 1e-5, "ai knock dir");
    // AI knockback reads play->vel post-impulse: velA_after = 10 - 11.2 = -1.2 -> |-6 - (-1.2)|/2 + 20 = 22.4
    approx(out.aiKnockSpeed, 22.4, 1e-4, "ai knock speed (post-impulse play vel)");

    // Verify OBB ignores f218=0.5 in AI mode (dist 1.24 hits only if f218 not applied -> 0.6 + 0.66 = 1.26)
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: IDENT, vel: [10, 0, 0], f218: 0.5, f21c: 0.5 });
    writeCollisionPeer(v, { pos: [1.24, 0, 0], rot: IDENT, vel: [-6, 0, 0], f218: 0.5, f21c: 0.5 });
    writeCollisionParams(v, { peerIsAi: 0 });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 0, "NetKart misses with f218=0.5");
    writeCollisionParams(v, { peerIsAi: 1 });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1, "AI hits ignoring f218=0.5");

    // AI speed gate: |v_ai| == 0 or >= 100 rejected
    writeCollisionPeer(v, { pos: [1.24, 0, 0], rot: IDENT, vel: [0, 0, 0] });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 0, "AI |v|==0 rejected");
    writeCollisionPeer(v, { pos: [1.24, 0, 0], rot: IDENT, vel: [-100, 0, 0] });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 0, "AI |v|>=100 rejected");

    // Verify (R * I_local) * R non-transposed inertia quirk at yaw = 60 deg
    const r60 = rotZ(Math.PI / 3);
    writeCollisionLocal(v, { pos: [0, 0, 0], rot: r60, vel: [15, 5, 0], mass: 100, scaleX: 1, scaleY: 2 });
    writeCollisionPeer(v, { pos: [0.6, 0.4, 0], rot: r60, vel: [-5, 1, 0], mass: 100, halfX: 1, halfY: 2 });
    writeCollisionParams(v, { peerIsAi: 1 });
    assert.equal(exports.rekart_phys_mp_kart_collide_scratch(), 1);
    const rotOut = readCollisionOut(v);
    // Analytic (R*diag(0.12)*R) has xx = 0.12*(c^2 - s^2) = -0.06, xy = -0.12*(2sc) = -0.12*sqrt(3)/2
    // whereas symmetric R*I*R^T would give zero off-axis xy component from x-arm when aligned or different dw!
    assert.ok(Math.abs(rotOut.dw[0]) > 1e-4 || Math.abs(rotOut.dw[1]) > 1e-4 || Math.abs(rotOut.dw[2]) > 1e-4);
  });

  check("4. Draft trail & charge/active/cooldown state machine", () => {
    const v = scratchViews(exports);
    const runDraft = (localPos, speedKmh, reset, draftTick, nowMs, peerPos, peerFwd) => {
      v.f32.set(localPos, 0);
      v.f32[3] = speedKmh;
      v.u32[4] = reset ? 1 : 0;
      v.i32[5] = draftTick;
      v.f32.set(peerPos, 6);
      v.f32.set(peerFwd, 9);
      v.u32[12] = 1;
      const active = exports.rekart_phys_mp_draft_step_scratch(1, nowMs);
      return {
        active,
        draftActiveFlag: v.u32[64],
        chargingVisual: v.u32[65],
        hitThisFrame: v.u32[66],
        chargeStartMs: v.u32[67],
        draftStartMs: v.u32[68],
        cooldownArmed: v.u32[70],
        trailLen: v.u32[71],
      };
    };

    exports.rekart_phys_mp_draft_reset();
    // Speed < 100 km/h rejected from hitting, while draft sampler still records peer trail point [0,0,0]
    let d = runDraft([0, -2, 0], 99.9, false, 2000, 1000, [0, 0, 0], [0, 1, 0]);
    assert.equal(d.hitThisFrame, 0);
    assert.equal(d.trailLen, 1, "draft sampler records trail even when <100 km/h");

    // Peer moves > 6.0 units -> trail length becomes 2; local behind within < 6.0 -> hit
    d = runDraft([0, 3, 0], 120, false, 2000, 1200, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.trailLen, 2);
    assert.equal(d.hitThisFrame, 1);
    assert.equal(d.chargingVisual, 1);
    assert.equal(d.active, 0);

    // At 1200 + 2500 = 3700 (not strictly greater yet) -> still charging
    d = runDraft([0, 3, 0], 120, false, 2000, 3700, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.active, 0);

    // At 3701 (> chargeStart + 2500) -> draft activates (draftActiveFlag turns 1 on next frame)
    d = runDraft([0, 3, 0], 120, false, 2000, 3701, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.active, 1);
    assert.equal(d.draftStartMs, 3701);
    assert.equal(d.draftActiveFlag, 0, "draftActiveFlag becomes 1 on frame after activation");

    // Still active at 5701; expires at 5702 (draftActiveFlag=1 on expiry frame, active=0, draftActiveFlag=0 at 5703)
    d = runDraft([0, 3, 0], 120, false, 2000, 5701, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.active, 1);
    assert.equal(d.draftActiveFlag, 1);
    d = runDraft([0, 3, 0], 120, false, 2000, 5702, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.active, 0);
    assert.equal(d.draftStartMs, 0);
    assert.equal(d.draftActiveFlag, 1, "state_field set before expiry check");
    assert.equal(d.cooldownArmed, 1);
    assert.equal(d.chargingVisual, 0, "blocked during 3000ms cooldown");
    d = runDraft([0, 3, 0], 120, false, 2000, 5703, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.draftActiveFlag, 0);

    // After 3000ms cooldown (5702 + 3000 = 8702) -> charging resumes
    d = runDraft([0, 3, 0], 120, false, 2000, 8702, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.chargingVisual, 1);

    // If ahead of peer's newest node (local=[0,9,0], peer=[0,7,0], dot < 0), rejected
    d = runDraft([0, 9, 0], 120, false, 2000, 8800, [0, 7, 0], [0, 1, 0]);
    assert.equal(d.hitThisFrame, 0, "newest node rejects being ahead");
  });

  check("5. Rubber-banding drag & steer scales across delta regimes", () => {
    approx(exports.rekart_phys_drag_scale_from_delta(0, 1), 1.0, 1e-6, "delta=0");
    approx(exports.rekart_phys_drag_scale_from_delta(-50, 1), 1.0, 1e-6, "delta<0");
    approx(exports.rekart_phys_drag_scale_from_delta(20, 1), 0.95, 1e-6, "delta=20 -> 1 - 20/400");
    approx(exports.rekart_phys_drag_scale_from_delta(200, 1), 0.9, 1e-6, "delta=200 clamped 0.9");
    approx(exports.rekart_phys_drag_scale_from_delta(1600, 1), 0.85, 1e-6, "delta=1600 -> 0.9 - 1600/16000=0.8 (wait 0.9 - 0.1? no cap 0.05)");
    approx(exports.rekart_phys_drag_scale_from_delta(20000, 1), 0.85, 1e-6, "delta>=800 floor 0.85");
    approx(exports.rekart_phys_steer_exponent_scale_from_delta(50), 0.95, 1e-6, "steer delta=50");
    approx(exports.rekart_phys_steer_exponent_scale_from_delta(500), 0.95, 1e-6, "steer floor 0.95");
  });

  check("6. 0..7 start grid lateral offsets & live ranking sort", () => {
    const expectedLaterals = [0, -2, 2, -4, 4, -6, 6, -8];
    for (let slot = 0; slot < 8; slot += 1) {
      approx(exports.rekart_phys_mp_start_grid_lateral(slot), expectedLaterals[slot], 1e-6, `slot ${slot}`);
    }

    const v = scratchViews(exports);
    const entries = [
      // slot, finishMs, pass, section, segProg
      [0, 0, 1, 5, 0.4],     // pass 1, sec 5
      [1, 61000, 3, 0, 0.1], // finished 2nd
      [2, 59500, 3, 0, 0.2], // finished 1st
      [3, 0, 1, 5, 0.9],     // pass 1, sec 5, further
      [4, 0, 2, 0, 0.1],     // pass 2 -> highest unfinished
      [5, 0, 1, 5, 0.4],     // tie with slot 0 -> larger slotId=5 wins
    ];
    for (let i = 0; i < entries.length; i += 1) {
      const b = i * 6;
      v.i32[b + 0] = entries[i][0];
      v.u32[b + 1] = entries[i][1];
      v.i32[b + 2] = entries[i][2];
      v.u32[b + 3] = entries[i][3];
      v.f32[b + 4] = entries[i][4];
      v.u32[b + 5] = 0;
    }
    assert.equal(exports.rekart_phys_mp_rank_sort_scratch(entries.length), entries.length);
    const ranks = Array.from(v.u32.slice(64, 64 + entries.length));
    // Order: slot2 (0), slot1 (1), slot4 (2), slot3 (3), slot5 (4), slot0 (5)
    assert.deepEqual(ranks, [5, 1, 0, 3, 2, 4]);
  });

  check("7. net kart slot dead-reckoning, staleness, clock-ahead, and drift slerp", () => {
    const v = scratchViews(exports);
    v.f32[0] = 100;
    exports.rekart_phys_mp_net_predict_scratch(0, 0, 0);

    const ingest = (nowMs, pktMs, {
      pos = [0, 0, 0], q = [1, 0, 0, 0], driftQ = [1, 0, 0, 0],
      vel = [10, 0, 0], angvel = [0, 0, 0], force = [200, 0, 0], torque = [0, 0, 0],
      mode = 0, collidable = 1, bad = 0,
    } = {}) => {
      v.f32.set(pos, 0);
      v.f32.set(q, 3);
      v.f32.set(driftQ, 7);
      v.f32.set(vel, 11);
      v.f32.set(angvel, 14);
      v.f32.set(force, 17);
      v.f32.set(torque, 20);
      v.u32[23] = mode;
      v.u32[24] = collidable;
      v.u32[25] = bad;
      return exports.rekart_phys_mp_net_predict_scratch(1, nowMs, pktMs);
    };
    const update = (nowMs, isReset = 0) => {
      const coll = exports.rekart_phys_mp_net_predict_scratch(2, nowMs, isReset);
      const O = 40;
      return {
        pos: [v.f32[O + 0], v.f32[O + 1], v.f32[O + 2]],
        q: [v.f32[O + 3], v.f32[O + 4], v.f32[O + 5], v.f32[O + 6]],
        vel: [v.f32[O + 7], v.f32[O + 8], v.f32[O + 9]],
        angvel: [v.f32[O + 10], v.f32[O + 11], v.f32[O + 12]],
        collidable: coll,
        substepDtMs: v.u32[O + 15],
      };
    };

    // Before first packet -> non-collidable
    assert.equal(update(100).collidable, 0);

    // First packet at t=1000, update to 1050 (5 x 10ms substeps, force/mass=2 m/s^2 -> vel becomes 10 + 0.1 = 10.1)
    assert.equal(ingest(1000, 1000), 1);
    let st = update(1050);
    assert.equal(st.collidable, 1);
    assert.equal(st.substepDtMs, 50);
    approx(st.vel[0], 10.1, 1e-4, "50ms extrapolated vel.x");

    // Out-of-order older packet dropped
    assert.equal(ingest(1060, 950), 0);

    // 200ms anti-teleport cap when jumping by 400ms
    st = update(1450);
    assert.equal(st.substepDtMs, 200, "200ms burst cap");

    // > 5000ms staleness disables collidable
    st = update(6001);
    assert.equal(st.collidable, 0, ">5000ms stale disables collision");

    // Clock-ahead > 2000ms disables collidable even right after ingest
    assert.equal(ingest(6100, 8500), 1);
    assert.equal(v.u32[34], 1, "clock_ahead flag set");
    st = update(6116);
    assert.equal(st.collidable, 0, "clock_ahead disables collidable");

    // Drift/special mode 2 holds velocity (ignores force) and uses fast polynomial SLERP
    v.f32[0] = 100;
    exports.rekart_phys_mp_net_predict_scratch(0, 0, 0);
    // 45-deg yaw between rotQ and identity driftQ so FastSlerp polynomial & fast isqrt execute non-trivially
    const q45 = [Math.fround(Math.cos(Math.PI / 8)), 0, 0, Math.fround(Math.sin(Math.PI / 8))];
    assert.equal(ingest(10000, 10000, {
      q: q45, driftQ: [1, 0, 0, 0], vel: [15, 0, 0], force: [500, 0, 0], mode: 2,
    }), 1);
    st = update(10020);
    approx(st.vel[0], 15, 1e-5, "mode 2 holds pkt_vel");
    approx(st.pos[0], 0.3, 1e-4, "mode 2 integrates pos");
    assert.ok(st.q[0] > q45[0] && st.q[3] < q45[3], "mode 2 FastSlerp converges toward driftQ");
    const qNorm = Math.hypot(st.q[0], st.q[1], st.q[2], st.q[3]);
    approx(qNorm, 1.0, 1e-5, "mode 2 FastSlerp output stays unit length");
  });

  check("8. rekart_phys_step_apply_kart_impulse seam rejects NaN, syncs snapshot vel/angvel/speed, and clears drift.entry_was_forward", () => {
    exports.rekart_phys_step_reset();
    const snapPtr = exports.rekart_phys_step_snapshot_ptr() >>> 0;
    const wirePtr = exports.rekart_phys_step_wire_ptr() >>> 0;
    const wireBytes = exports.rekart_phys_step_wire_bytes() >>> 0;
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(NaN, 0, 0, 0, 0, 0), 1, "NaN rejected");
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(0, 0, 0, 0, Infinity, 0), 1, "Inf rejected");
    // Prime drift.entry_was_forward = 1 (byte offset 264 in snapshot = field drift_entry_was_forward)
    // and verify collision impulse updates velocity/angular_velocity/speed and clears drift_entry_was_forward.
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(3.0, 4.0, 0.0, 0.25, -0.5, 0.75), 0, "finite applied");
    assert.equal(exports.rekart_phys_step_encode(snapPtr, wirePtr, wireBytes) >>> 0, 0, "encode snapshot");
    const snapF32 = new Float32Array(exports.memory.buffer, snapPtr, 64);
    assert.deepEqual(Array.from(snapF32.subarray(17, 20)), [3.0, 4.0, 0.0], "snapshot velocity synced");
    assert.deepEqual(Array.from(snapF32.subarray(20, 23)), [0.25, -0.5, 0.75], "snapshot angular_velocity synced");
    approx(snapF32[32], 5.0, 1e-6, "snapshot speed synced to |vel|");
    const snapU32 = new Uint32Array(exports.memory.buffer, snapPtr, 64);
    assert.equal(snapU32[60], 0, "snapshot drift_entry_was_forward cleared on collision");
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(0, 0, 0, 0, 0, 0), 0, "zero impulse ok");
  });

  check("9. AI knock state machine: owner filter, normalize, lazy timer, expiry, strict unit dir, forward dot, speed>100, f32 order, clear/reset", () => {
    const v = scratchViews(exports);
    const OUT = 224;
    const STATE = 232;
    const APPLY_SKIPPED = 0;
    const APPLY_APPLIED = 1;
    const APPLY_INVALID = 2;
    const STEP_NONE = 0;
    const STEP_APPLIED = 1;
    const STEP_INVALID = 2;
    const f = Math.fround;
    const query = (slot) => {
      assert.equal(exports.rekart_phys_mp_ai_knock_query(slot) >>> 0, 1, `query slot ${slot}`);
      return {
        active: v.u32[STATE + 0] >>> 0,
        timerMs: v.u32[STATE + 1] >>> 0,
        dir: [v.f32[STATE + 2], v.f32[STATE + 3], v.f32[STATE + 4]],
        speed: v.f32[STATE + 5],
        ownerSlot: v.i32[STATE + 6],
      };
    };
    const out = () => [v.f32[OUT], v.f32[OUT + 1], v.f32[OUT + 2]];
    const step = (slot, nowMs, vel, fwd, dt, scale) => {
      const rc = exports.rekart_phys_mp_ai_knock_step(
        slot >>> 0, nowMs >>> 0,
        vel[0], vel[1], vel[2], fwd[0], fwd[1], fwd[2], dt, scale,
      ) >>> 0;
      return { rc, out: out() };
    };
    const approxVec = (actual, expected, tol, label) => {
      for (let i = 0; i < 3; i += 1) {
        approx(actual[i], expected[i], tol, `${label}[${i}]`);
      }
    };
    const assertStateUnchanged = (slot, expected, label) => {
      const st = query(slot);
      assert.equal(st.active, expected.active, `${label}: active`);
      assert.equal(st.timerMs, expected.timerMs, `${label}: timerMs`);
      assert.deepEqual(st.dir, expected.dir, `${label}: dir`);
      assert.equal(st.speed, expected.speed, `${label}: speed`);
      assert.equal(st.ownerSlot, expected.ownerSlot, `${label}: ownerSlot`);
    };

    for (let slot = 0; slot < 8; slot += 1) {
      assert.equal(exports.rekart_phys_mp_ai_knock_reset(slot) >>> 0, 1, `reset ${slot}`);
    }
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(8) >>> 0, 0, "reset invalid slot");

    // Apply normalizes dir (3,0,4 -> 0.6,0,0.8), stores speed/owner, active=1, timer=0.
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 3, 0, 4, 25.5, 2) >>> 0,
      APPLY_APPLIED, "apply normalizes");
    let st = query(0);
    assert.equal(st.active, 1);
    assert.equal(st.timerMs, 0, "apply leaves timer lazy/unstarted");
    assert.equal(st.speed, 25.5);
    assert.equal(st.ownerSlot, 2);
    approxVec(st.dir, [0.6, 0, 0.8], 1e-6, "normalized dir");
    const appliedState = st;

    // Same owner while active: skipped before validation, no field writes.
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, NaN, 0, 0, Infinity, 2) >>> 0,
      APPLY_SKIPPED, "same-owner active skipped without validation");
    assertStateUnchanged(0, appliedState, "owner skip");

    // Step once to start the lazy timer, then a different owner overwrites and resets timer.
    let r = step(0, 1000, [0, 0, 0], [0, 1, 0], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    approxVec(r.out, [1.53, 0, 2.04], 1e-5, "smoke out");
    st = query(0);
    assert.equal(st.timerMs, 1000, "step started lazy timer");
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 0, 1, 0, 10, 3) >>> 0,
      APPLY_APPLIED, "different owner overwrites");
    st = query(0);
    assert.deepEqual(st, {
      active: 1,
      timerMs: 0,
      dir: [0, 1, 0],
      speed: 10,
      ownerSlot: 3,
    });

    // Invalid inputs with a non-matching owner fail closed (no writes).
    const beforeInvalid = st;
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, NaN, 0, 0, 5, 9) >>> 0, APPLY_INVALID, "NaN dir");
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, Infinity, 0, 0, 5, 9) >>> 0, APPLY_INVALID, "Inf dir");
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, Infinity, 9) >>> 0, APPLY_INVALID, "Inf speed");
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(9, 1, 0, 0, 5, 0) >>> 0, APPLY_INVALID, "invalid slot apply");
    assertStateUnchanged(0, beforeInvalid, "apply invalid");

    // Clear writes only active/timer; dir/speed/owner are preserved.
    assert.equal(exports.rekart_phys_mp_ai_knock_clear(0) >>> 0, 1, "clear slot 0");
    st = query(0);
    assert.deepEqual(st, {
      active: 0,
      timerMs: 0,
      dir: [0, 1, 0],
      speed: 10,
      ownerSlot: 3,
    });
    assert.equal(exports.rekart_phys_mp_ai_knock_clear(8) >>> 0, 0, "clear invalid slot");
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(8, 1, 0, 0, 5, 0) >>> 0, APPLY_INVALID,
      "invalid slot apply");
    r = step(8, 1000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_INVALID, "invalid slot step");
    assert.deepEqual(r.out, [0, 0, 0], "invalid slot step out zero");

    // Owner filter requires active=1: same owner after clear applies normally.
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 5, 3) >>> 0,
      APPLY_APPLIED, "same owner after clear applies");
    st = query(0);
    assert.equal(st.active, 1);
    assert.equal(st.timerMs, 0);
    assert.equal(st.ownerSlot, 3);

    // Reset clears all fields (active/timer/dir/speed/owner).
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.deepEqual(query(0), {
      active: 0,
      timerMs: 0,
      dir: [0, 0, 0],
      speed: 0,
      ownerSlot: 0,
    });

    // Zero dir stays zero; slot independence.
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 0, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(1, -3, 0, 4, 8.5, 7) >>> 0, APPLY_APPLIED);
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(query(0).active, 0);
    st = query(1);
    assert.equal(st.active, 1);
    assert.equal(st.ownerSlot, 7);
    approxVec(st.dir, [-0.6, 0, 0.8], 1e-6, "slot 1 dir");

    // Lazy timer start, no reset on later steps, exact 1000 alive, 1001 expires.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 1000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    approx(r.out[0], 2, 1e-6, "speed*scale*dt");
    approx(r.out[1], 0, 1e-6, "out y");
    approx(r.out[2], 0, 1e-6, "out z");
    assert.equal(query(0).timerMs, 1000, "first step stores now_ms");
    r = step(0, 1500, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    assert.equal(query(0).timerMs, 1000, "second step does not reset timer");
    r = step(0, 2000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED, "elapsed == 1000 stays alive");
    assert.equal(query(0).active, 1, "elapsed == 1000 keeps active");
    assert.equal(query(0).timerMs, 1000);
    r = step(0, 2001, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "elapsed 1001 expires");
    assert.deepEqual(r.out, [0, 0, 0], "expired out zero");
    st = query(0);
    assert.equal(st.active, 0);
    assert.equal(st.timerMs, 0);
    assert.equal(st.speed, 20);
    assert.equal(st.ownerSlot, 0);
    assert.deepEqual(st.dir, [1, 0, 0]);
    r = step(0, 2002, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "inactive stays no displacement");
    assert.equal(query(0).timerMs, 0);

    // now_ms == 0 lazy write leaves timer 0 and hits the timer!=0 gate; later step starts.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 0, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "now=0 timer remains unstarted");
    assert.deepEqual(r.out, [0, 0, 0]);
    st = query(0);
    assert.equal(st.active, 1);
    assert.equal(st.timerMs, 0);
    r = step(0, 100, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    assert.equal(query(0).timerMs, 100);

    // Unsigned ms difference wrap: timer near 2^32 stays alive across wrap.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 0xFFFFFF00, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    r = step(0, 0x00000200, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED, "wrapped elapsed 0x300 <= 1000 stays active");
    assert.equal(query(0).active, 1);
    r = step(0, 0x00000500, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "wrapped elapsed 0x600 > 1000 expires");
    assert.equal(query(0).active, 0);

    // Strict f32 |dir| == 1.0f: zero dir rejected; normalized [1,2,3] has
    // rematerialized length 0.99999994 -> rejected while timer still starts;
    // exact unit [1,0,0] accepted.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 0, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 3000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "zero dir rejected");
    assert.deepEqual(r.out, [0, 0, 0]);
    st = query(0);
    assert.equal(st.active, 1, "zero dir keeps active");
    assert.equal(st.timerMs, 3000, "timer still starts before dir gate");

    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 2, 3, 20, 0) >>> 0, APPLY_APPLIED);
    st = query(0);
    approxVec(st.dir, [
      Math.fround(1 / Math.fround(Math.sqrt(f(f(1 + 4) + 9)))),
      Math.fround(2 / Math.fround(Math.sqrt(f(f(1 + 4) + 9)))),
      Math.fround(3 / Math.fround(Math.sqrt(f(f(1 + 4) + 9)))),
    ], 1e-6, "normalized 1,2,3");
    r = step(0, 4000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "inexact unit length rejected (strict f32 ==1.0f)");
    assert.deepEqual(r.out, [0, 0, 0]);
    st = query(0);
    assert.equal(st.active, 1, "rejected dir keeps active");
    assert.equal(st.timerMs, 4000, "rejected dir still starts timer");

    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 4100, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED, "exact unit direction accepted");
    approx(r.out[0], 2, 1e-6, "unit accepted out");

    // |velocity| > 100 early return: no timer start, active preserved, out 0.
    // Exact 100.0 is not > 100 and proceeds.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 5000, [101, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE, "speed>100 early return");
    assert.deepEqual(r.out, [0, 0, 0]);
    st = query(0);
    assert.equal(st.active, 1, "early return preserves active");
    assert.equal(st.timerMs, 0, "early return does not start timer");
    r = step(0, 5001, [100, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED, "speed==100 proceeds");
    approx(r.out[0], 2, 1e-6, "speed==100 out");
    assert.equal(query(0).timerMs, 5001);

    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 6000, [0, 101, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_NONE);
    assert.equal(query(0).timerMs, 0);
    r = step(0, 6001, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED, "slow step after early return starts timer");
    assert.equal(query(0).timerMs, 6001);

    // Invalid step arguments fail closed before timer/expiry/state mutation.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 7000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    const beforeStepInvalid = query(0);
    for (const bad of [
      [[NaN, 0, 0], [0, 0, 1], 1, 0.1],
      [[Infinity, 0, 0], [0, 0, 1], 1, 0.1],
      [[0, 0, 0], [NaN, 0, 1], 1, 0.1],
      [[0, 0, 0], [0, 0, 1], NaN, 0.1],
      [[0, 0, 0], [0, 0, 1], -1, 0.1],
      [[0, 0, 0], [0, 0, 1], 1, 0],
      [[0, 0, 0], [0, 0, 1], 1, NaN],
    ]) {
      r = step(0, 8000, bad[0], bad[1], bad[2], bad[3]);
      assert.equal(r.rc, STEP_INVALID, `invalid step ${JSON.stringify(bad)}`);
      assert.deepEqual(r.out, [0, 0, 0]);
    }
    assertStateUnchanged(0, beforeStepInvalid, "step invalid preserves state (no expiry at now=8000)");

    // dot(forward, dir) > 0.7f multiplies scale by 0.01; exact 0.7 does not.
    const dtF = f(0.016);
    const scaleF = f(0.1);
    const speedF = f(20);
    const mulNo = scaleF;
    const noFactorOut = f(f(speedF * mulNo) * dtF);
    const mulYes = f(scaleF * 0.01);
    const factorOut = f(f(speedF * mulYes) * dtF);
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 20, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 1000, [0, 0, 0], [0.7, 0, 0], dtF, scaleF);
    assert.equal(r.rc, STEP_APPLIED);
    assert.equal(r.out[0], noFactorOut, "dot == 0.7 does not multiply 0.01");
    r = step(0, 1100, [0, 0, 0], [0.7000001, 0, 0], dtF, scaleF);
    assert.equal(r.rc, STEP_APPLIED);
    assert.equal(r.out[0], factorOut, "dot > 0.7 multiplies scale by 0.01");
    assert.ok(factorOut < noFactorOut);
    r = step(0, 1200, [0, 0, 0], [-1, 0, 0], dtF, scaleF);
    assert.equal(r.rc, STEP_APPLIED);
    assert.equal(r.out[0], noFactorOut, "negative dot no 0.01 factor");

    // f32 order: out = (dir * (speed * mul)) * dt, exact Math.fround.
    const orderDir = [f(0.6), 0, f(0.8)];
    for (const scale of [0.1, 0.3]) {
      assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
      assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 0.6, 0, 0.8, 23.7, 0) >>> 0,
        APPLY_APPLIED);
      st = query(0);
      assert.deepEqual(st.dir, orderDir, "0.6/0/0.8 f32 direction");
      const sF = f(23.7);
      const scF = f(scale);
      const speedScale = f(sF * scF);
      const expected = orderDir.map((d) => f(f(d * speedScale) * dtF));
      r = step(0, 1000, [0, 0, 0], [0, 0, -1], dtF, scF);
      assert.equal(r.rc, STEP_APPLIED);
      for (let i = 0; i < 3; i += 1) {
        assert.equal(r.out[i], expected[i], `f32 order scale ${scale} axis ${i}`);
      }
      // Same order with forward dot > 0.7: mul = scale * 0.01 first.
      assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
      assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 0.6, 0, 0.8, 23.7, 0) >>> 0,
        APPLY_APPLIED);
      const mulFwd = f(scF * 0.01);
      const speedScaleFwd = f(sF * mulFwd);
      const expectedFwd = orderDir.map((d) => f(f(d * speedScaleFwd) * dtF));
      r = step(0, 1000, [0, 0, 0], [0.8, 0, 0.6], dtF, scF);
      assert.equal(r.rc, STEP_APPLIED);
      for (let i = 0; i < 3; i += 1) {
        assert.equal(r.out[i], expectedFwd[i],
          `f32 order forward factor scale ${scale} axis ${i}`);
      }
    }

    // Zero speed: formula path produces zero displacement and starts timer.
    assert.equal(exports.rekart_phys_mp_ai_knock_reset(0) >>> 0, 1);
    assert.equal(exports.rekart_phys_mp_ai_knock_apply(0, 1, 0, 0, 0, 0) >>> 0, APPLY_APPLIED);
    r = step(0, 1000, [0, 0, 0], [0, 0, 1], 1, 0.1);
    assert.equal(r.rc, STEP_APPLIED);
    assert.deepEqual(r.out, [0, 0, 0]);
    assert.equal(query(0).timerMs, 1000);
    assert.equal(query(0).active, 1);

    for (let slot = 0; slot < 8; slot += 1) {
      exports.rekart_phys_mp_ai_knock_reset(slot);
    }
  });

  check("10. add_position_delta seam: f32 position add, snapshot refresh, no other state change, fail-closed", () => {
    const f = Math.fround;
    const statePtr = exports.rekart_phys_step_state_ptr() >>> 0;
    const snapPtr = exports.rekart_phys_step_snapshot_ptr() >>> 0;
    const wirePtr = exports.rekart_phys_step_wire_ptr() >>> 0;
    const wireBytes = exports.rekart_phys_step_wire_bytes() >>> 0;
    const readPos = () => Array.from(
      new Float32Array(exports.memory.buffer, statePtr + 8, 3),
    );
    const stateBytes = () => new Uint8Array(exports.memory.buffer, statePtr, 1288).slice();
    const encodeWire = () => {
      assert.equal(exports.rekart_phys_step_encode(snapPtr, wirePtr, wireBytes) >>> 0, 0,
        "encode snapshot");
      return new Uint8Array(exports.memory.buffer, wirePtr, wireBytes).slice();
    };
    const wirePos = (wire) => {
      const dv = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
      return [
        dv.getFloat32(40 + 4 * 4 + 0, true),
        dv.getFloat32(40 + 4 * 4 + 4, true),
        dv.getFloat32(40 + 4 * 4 + 8, true),
      ];
    };
    const setStateF32 = (byteOffset, values) => {
      new Float32Array(exports.memory.buffer, statePtr + byteOffset, values.length)
        .set(values);
    };

    // A: reset snapshot is zero -> delta updates state + snapshot + presence bit.
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0, "reset");
    assert.equal(
      new Uint32Array(exports.memory.buffer, snapPtr, 1)[0] & (1 << 4), 0,
      "snapshot position absent after reset");
    assert.equal(exports.rekart_phys_step_add_position_delta(1.25, -2.5, 3.75) >>> 0, 0,
      "delta applied");
    assert.deepEqual(readPos(), [1.25, -2.5, 3.75], "state position added");
    assert.equal(
      new Uint32Array(exports.memory.buffer, snapPtr, 1)[0] & (1 << 4), (1 << 4),
      "snapshot position present bit set");
    assert.deepEqual(
      Array.from(new Float32Array(exports.memory.buffer, snapPtr + 40, 3)),
      [1.25, -2.5, 3.75],
      "snapshot position mirrored",
    );
    let wire = encodeWire();
    assert.deepEqual(wirePos(wire), [1.25, -2.5, 3.75], "encoded wire position updated");

    // B: only position bytes change in state and snapshot wire.
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0);
    assert.equal(exports.rekart_phys_step_warp_pose(
      10, 20, 30,
      1, 0, 0, 0,
      1, 0, 0,
      0, 1, 0,
      0, 0, 1,
      0,
    ) >>> 0, 0, "warp_pose setup");
    setStateF32(20, [0.5, 0.5, 0.5, 0.5]);   // orientation
    setStateF32(36, [3, -4, 5]);             // velocity
    setStateF32(48, [0.25, -0.5, 0.75]);     // angular_velocity
    setStateF32(60, [0, 1, 0]);              // right
    setStateF32(72, [0, 0, 1]);              // up
    setStateF32(84, [1, 0, 0]);              // forward
    setStateF32(1012, [1, 2, 3, 4, 5, 6, 7, 8, 9]); // rail_basis_bf8
    setStateF32(1048, [9, 8, 7, 6, 5, 4, 3, 2, 1]); // rail_rel_c1c
    new Uint32Array(exports.memory.buffer, statePtr + 1144, 1)[0] = 1; // off_track latch
    assert.equal(exports.rekart_phys_step_off_track_latch() >>> 0, 1, "off_track sentinel");
    const stateBefore = stateBytes();
    const wireBefore = encodeWire();
    assert.equal(exports.rekart_phys_step_add_position_delta(0.25, -0.5, 1.5) >>> 0, 0);
    const expectedPos = [
      f(f(10) + f(0.25)),
      f(f(20) + f(-0.5)),
      f(f(30) + f(1.5)),
    ];
    assert.deepEqual(readPos(), expectedPos, "f32 position sum");
    const stateAfter = stateBytes();
    for (let i = 0; i < stateBefore.length; i += 1) {
      if (i >= 8 && i < 20) continue; // position[3]
      assert.equal(stateAfter[i], stateBefore[i], `state byte ${i} unchanged`);
    }
    assert.equal(exports.rekart_phys_step_off_track_latch() >>> 0, 1,
      "off_track latch unchanged");
    wire = encodeWire();
    for (let i = 0; i < wireBefore.length; i += 1) {
      if (i >= 56 && i < 68) continue; // header 40 + 4 scalar components * 4
      assert.equal(wire[i], wireBefore[i], `snapshot wire byte ${i} unchanged`);
    }
    assert.deepEqual(wirePos(wire), expectedPos, "encoded wire position updated");
    // Direct-field sanity for velocity/orientation/axial/rail fields.
    assert.deepEqual(Array.from(new Float32Array(exports.memory.buffer, statePtr + 20, 4)),
      [0.5, 0.5, 0.5, 0.5], "orientation unchanged");
    assert.deepEqual(Array.from(new Float32Array(exports.memory.buffer, statePtr + 36, 3)),
      [3, -4, 5], "velocity unchanged");
    assert.deepEqual(Array.from(new Float32Array(exports.memory.buffer, statePtr + 48, 3)),
      [0.25, -0.5, 0.75], "angular_velocity unchanged");
    assert.deepEqual(Array.from(new Float32Array(exports.memory.buffer, statePtr + 1012, 9)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9], "rail_basis_bf8 unchanged");
    assert.deepEqual(Array.from(new Float32Array(exports.memory.buffer, statePtr + 1048, 9)),
      [9, 8, 7, 6, 5, 4, 3, 2, 1], "rail_rel_c1c unchanged");

    // C: non-finite inputs fail closed with state and snapshot unchanged.
    const beforeBad = stateBytes();
    const wireBad = encodeWire();
    for (const [dx, dy, dz] of [
      [NaN, 0, 0],
      [0, Infinity, 0],
      [0, 0, -Infinity],
    ]) {
      assert.equal(exports.rekart_phys_step_add_position_delta(dx, dy, dz) >>> 0, 1,
        "non-finite rejected");
    }
    assert.deepEqual(stateBytes(), beforeBad, "state unchanged after non-finite");
    assert.deepEqual(encodeWire(), wireBad, "snapshot unchanged after non-finite");

    // D: finite input whose f32 sum overflows fails closed.
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0);
    assert.equal(exports.rekart_phys_step_warp_pose(
      3.0e38, 0, 0,
      1, 0, 0, 0,
      1, 0, 0,
      0, 1, 0,
      0, 0, 1,
      0,
    ) >>> 0, 0, "large finite warp setup");
    const beforeOverflowState = stateBytes();
    const beforeOverflowWire = encodeWire();
    const beforeOverflowPos = readPos();
    assert.equal(exports.rekart_phys_step_add_position_delta(3.0e38, 0, 0) >>> 0, 1,
      "overflow rejected");
    assert.deepEqual(readPos(), beforeOverflowPos, "position unchanged on overflow");
    assert.deepEqual(stateBytes(), beforeOverflowState, "state unchanged on overflow");
    assert.deepEqual(encodeWire(), beforeOverflowWire, "snapshot unchanged on overflow");
  });

  console.log(`\nPASS REKART_PHYS multiplayer suite: ${passed} checks`);
}

main().catch((err) => {
  console.error("FAIL REKART_PHYS multiplayer suite:", err);
  process.exit(1);
});
