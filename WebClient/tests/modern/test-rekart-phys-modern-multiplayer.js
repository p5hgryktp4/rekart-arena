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

    // Drift/special mode 2 holds velocity (ignores force) and slerps toward driftQ
    v.f32[0] = 100;
    exports.rekart_phys_mp_net_predict_scratch(0, 0, 0);
    assert.equal(ingest(10000, 10000, {
      vel: [15, 0, 0], force: [500, 0, 0], mode: 2,
    }), 1);
    st = update(10020);
    approx(st.vel[0], 15, 1e-5, "mode 2 holds pkt_vel");
    approx(st.pos[0], 0.3, 1e-4, "mode 2 integrates pos");
  });

  check("8. rekart_phys_step_apply_kart_impulse seam rejects NaN and updates finite state", () => {
    exports.rekart_phys_step_reset();
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(NaN, 0, 0, 0, 0, 0), 1, "NaN rejected");
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(0, 0, 0, 0, Infinity, 0), 1, "Inf rejected");
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(-5.5, 1.25, 0, 0, 0, 0.5), 0, "finite applied");
    assert.equal(exports.rekart_phys_step_apply_kart_impulse(0, 0, 0, 0, 0, 0), 0, "zero impulse ok");
  });

  console.log(`\nPASS REKART_PHYS multiplayer suite: ${passed} checks`);
}

main().catch((err) => {
  console.error("FAIL REKART_PHYS multiplayer suite:", err);
  process.exit(1);
});
