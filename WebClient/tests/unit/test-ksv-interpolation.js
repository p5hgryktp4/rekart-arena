#!/usr/bin/env node
"use strict";
/*
 * Real-time C1 Cubic Hermite + SQUAD interpolation contract for KSV-only
 * `GhostPlayback` (preserves raw 10 Hz keyframes, smooth at 60/120/144 Hz;
 * non-KSV records stay on pure linear lerp + slerpQuat in auto mode).
 *
 * Pure Node: no browser, no DOM, no WASM.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

function quatAngleDeg(a, b) {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
}

function makeRecord(samples, overrides = {}) {
  return {
    trackId: "village_R01",
    kartId: "demo_kart",
    driverId: "demo_driver",
    officialColorId: 1,
    physicsBackend: "ksv-original",
    lapTimeMs: samples[samples.length - 1].tMs,
    sampleIntervalMs: 100,
    standingStart: true,
    ...overrides,
  };
}

async function main() {
  const playDir = path.join(__dirname, "..", "..", "public", "play");
  const schema = await import(pathToFileURL(path.join(playDir, "ghost-schema.js")));
  const player = await import(pathToFileURL(path.join(playDir, "ghost-player.js")));
  const codec = await import(pathToFileURL(path.join(playDir, "ksv-codec.js")));

  // 1. Auto-selection & explicit override modes
  const linearSamples = [];
  for (let i = 0; i <= 10; i += 1) {
    linearSamples.push({
      tMs: i * 100,
      position: [i * 5, i * 2, 10 + i * 0.5],
      orientation: [1, 0, 0, 0],
      velocity: [50, 20, 5],
      speed: Math.hypot(50, 20, 5),
      steerAngle: 0,
      flags: schema.GHOST_FLAGS.grounded,
    });
  }
  const ksvRec = schema.createGhostRecord(makeRecord(linearSamples), linearSamples);
  const pbKsvAuto = new player.GhostPlayback(ksvRec);
  assert.equal(pbKsvAuto.interpolationMode, "cubic", "KSV record must auto-select cubic mode");
  const pbKsvLin = new player.GhostPlayback(ksvRec, { interpolation: "linear" });
  assert.equal(pbKsvLin.interpolationMode, "linear", "explicit linear option must disable cubic");

  const hiRateSamples = linearSamples.map((s, i) => ({ ...s, tMs: i * 33 }));
  const rekartPhysRec = schema.createGhostRecord(
    makeRecord(hiRateSamples, { physicsBackend: "rekart_phys", sampleIntervalMs: 33 }),
    hiRateSamples,
  );
  assert.equal(new player.GhostPlayback(rekartPhysRec).interpolationMode, "linear", "30Hz REKART_PHYS stays linear in auto");

  // Low-rate non-KSV records (50 ms / 100 ms) must stay linear in auto mode (cubic is KSV-only)
  const lowRate50Samples = linearSamples.map((s, i) => ({ ...s, tMs: i * 50 }));
  const lowRate50Rec = schema.createGhostRecord(
    makeRecord(lowRate50Samples, { physicsBackend: "rekart_phys", sampleIntervalMs: 50 }),
    lowRate50Samples,
  );
  assert.equal(
    new player.GhostPlayback(lowRate50Rec).interpolationMode,
    "linear",
    "50ms non-KSV record must stay linear in auto",
  );
  const lowRate100NonKsvRec = schema.createGhostRecord(
    makeRecord(linearSamples, { physicsBackend: "rekart_phys", sampleIntervalMs: 100 }),
    linearSamples,
  );
  assert.equal(
    new player.GhostPlayback(lowRate100NonKsvRec).interpolationMode,
    "linear",
    "100ms non-KSV record must stay linear in auto",
  );

  // Record carrying `ksvMeta` still auto-selects cubic even without `ksv-original` backend string
  const ksvMetaRec = schema.createGhostRecord(
    makeRecord(linearSamples, { physicsBackend: "rekart_phys", sampleIntervalMs: 100 }),
    linearSamples,
    { ksvMeta: { format: "rekart-phys-ksv", version: 12 } },
  );
  assert.equal(
    new player.GhostPlayback(ksvMetaRec).interpolationMode,
    "cubic",
    "record with ksvMeta must auto-select cubic",
  );

  // Non-KSV sharp vertical velocity jump stays pure linear (no velocity-Hermite Z dip)
  const landingSamples = [
    { tMs: 0, position: [0, 0, 1.55], orientation: [1, 0, 0, 0], velocity: [0, -40, -18], speed: 44, steerAngle: 0, flags: 0 },
    { tMs: 32, position: [0, -1.28, 0.926], orientation: [1, 0, 0, 0], velocity: [0, -40, -19.0], speed: 44.3, steerAngle: 0, flags: schema.GHOST_FLAGS.grounded },
    { tMs: 64, position: [0, -2.56, 0.857], orientation: [1, 0, 0, 0], velocity: [0, -40, 4.9], speed: 40.3, steerAngle: 0, flags: schema.GHOST_FLAGS.grounded },
    { tMs: 96, position: [0, -3.84, 0.91], orientation: [1, 0, 0, 0], velocity: [0, -40, 0.5], speed: 40.0, steerAngle: 0, flags: schema.GHOST_FLAGS.grounded },
  ];
  const ksvxLandingPb = new player.GhostPlayback(
    schema.createGhostRecord(
      makeRecord(landingSamples, { physicsBackend: "rekart_phys", sampleIntervalMs: 32 }),
      landingSamples,
    ),
  );
  const ksvxLandingMid = ksvxLandingPb.sample(48);
  assert.ok(
    Math.abs(ksvxLandingMid.position[2] - (0.926 + 0.857) * 0.5) < 1e-5,
    `non-KSV landing midpoint Z must stay pure linear (got ${ksvxLandingMid.position[2]})`,
  );
  assert.ok(
    Math.abs(ksvxLandingMid.velocity[2] - (-19.0 + 4.9) * 0.5) < 1e-4,
    `non-KSV landing midpoint vz must stay pure linear (got ${ksvxLandingMid.velocity[2]})`,
  );

  assert.equal(
    new player.GhostPlayback(rekartPhysRec, { interpolation: "cubic" }).interpolationMode,
    "cubic",
    "explicit cubic option enables cubic on 30Hz tape",
  );
  const twoFrameRec = schema.createGhostRecord(
    makeRecord(linearSamples.slice(0, 2)),
    linearSamples.slice(0, 2),
  );
  assert.equal(
    new player.GhostPlayback(twoFrameRec, { interpolation: "cubic" }).interpolationMode,
    "linear",
    "2-frame tape falls back to linear",
  );

  // Constant-velocity straight line stays exact at 60/120 Hz timestamps
  for (let ms = 0; ms <= 1000; ms += 1000 / 120) {
    const f = pbKsvAuto.sample(ms);
    const t = ms / 1000;
    assert.ok(Math.abs(f.position[0] - 50 * t) < 1e-4, `straight x@${ms}: ${f.position[0]}`);
    assert.ok(Math.abs(f.position[1] - 20 * t) < 1e-4, `straight y@${ms}: ${f.position[1]}`);
    assert.ok(Math.abs(f.position[2] - (10 + 5 * t)) < 1e-4, `straight z@${ms}: ${f.position[2]}`);
    assert.ok(Math.abs(f.velocity[0] - 50) < 1e-3, `straight vx@${ms}: ${f.velocity[0]}`);
    assert.ok(Math.abs(f.speed - Math.hypot(50, 20, 5)) < 1e-3, `straight speed@${ms}`);
  }

  // 2. Analytic circular drift (10 Hz -> 60/120/200 Hz) + alternating antipodal q/-q flips
  const R = 30;
  const omega = 1.5;
  const circSamples = [];
  for (let i = 0; i <= 40; i += 1) {
    const t = i * 0.1;
    const th = omega * t;
    const sign = (i & 1) ? -1 : 1; // Deliberate hemisphere flip every frame!
    circSamples.push({
      tMs: i * 100,
      position: [R * Math.cos(th), R * Math.sin(th), 5],
      orientation: [sign * Math.cos(th / 2), 0, 0, sign * Math.sin(th / 2)],
      velocity: [-R * omega * Math.sin(th), R * omega * Math.cos(th), 0],
      speed: R * omega,
      steerAngle: -0.4,
      flags: schema.GHOST_FLAGS.grounded | schema.GHOST_FLAGS.driftSlip,
    });
  }
  const circRec = schema.createGhostRecord(makeRecord(circSamples), circSamples);
  const circCub = new player.GhostPlayback(circRec);
  const circLin = new player.GhostPlayback(circRec, { interpolation: "linear" });

  let maxLinErr = 0;
  let maxCubErr = 0;
  let maxAngErr = 0;
  for (let ms = 100; ms <= 3900; ms += 5) {
    const t = ms / 1000;
    const th = omega * t;
    const gx = R * Math.cos(th);
    const gy = R * Math.sin(th);
    const gq = [Math.cos(th / 2), 0, 0, Math.sin(th / 2)];
    const lf = circLin.sample(ms);
    const cf = circCub.sample(ms);
    maxLinErr = Math.max(maxLinErr, Math.hypot(lf.position[0] - gx, lf.position[1] - gy));
    maxCubErr = Math.max(maxCubErr, Math.hypot(cf.position[0] - gx, cf.position[1] - gy));
    maxAngErr = Math.max(maxAngErr, quatAngleDeg(cf.orientation, gq));
    const qLen = Math.hypot(...cf.orientation);
    assert.ok(Math.abs(qLen - 1) < 1e-5, `non-unit quat len ${qLen}`);
  }
  assert.ok(maxCubErr < 0.005, `circular cubic error ${maxCubErr}m must be < 5mm`);
  assert.ok(maxLinErr / maxCubErr > 20, `cubic must beat linear by >20x (got ${maxLinErr / maxCubErr})`);
  assert.ok(maxAngErr < 0.05, `SQUAD angular error across antipodal flips ${maxAngErr} deg`);

  // Verify C1 velocity continuity across interior 100 ms keyframes
  for (let k = 2; k <= 38; k += 1) {
    const tKey = k * 100;
    const vBefore = circCub.sample(tKey - 0.1).velocity;
    const vAfter = circCub.sample(tKey + 0.1).velocity;
    const dv = Math.hypot(vAfter[0] - vBefore[0], vAfter[1] - vBefore[1], vAfter[2] - vBefore[2]);
    assert.ok(dv < 0.1, `velocity jump across keyframe ${tKey}ms: ${dv}`);
  }

  // 3. Stationary launch + PCHIP Z ramp monotonicity (zero backward creep, zero ground dip)
  const rampCoords = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [2, 0, 0],
    [6, 0, 1],
    [12, 0, 2.5],
    [18, 0, 3.0],
    [24, 0, 3.0],
    [24, 0, 3.0],
  ];
  const rampSamples = rampCoords.map((p, i) => ({
    tMs: i * 100,
    position: p,
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    speed: 0,
    steerAngle: 0,
    flags: schema.GHOST_FLAGS.grounded,
  }));
  const rampPb = new player.GhostPlayback(
    schema.createGhostRecord(makeRecord(rampSamples), rampSamples),
  );
  let prevX = -Infinity;
  for (let ms = 0; ms <= 800; ms += 1000 / 120) {
    const f = rampPb.sample(ms);
    assert.ok(f.position[0] >= prevX - 1e-4, `backward creep x@${ms}: ${f.position[0]} < ${prevX}`);
    assert.ok(f.position[0] <= 24.001, `overshoot past stop x@${ms}: ${f.position[0]}`);
    assert.ok(f.position[2] >= -1e-4, `ramp floor dip z@${ms}: ${f.position[2]}`);
    assert.ok(f.position[2] <= 3.001, `ramp ceiling overshoot z@${ms}: ${f.position[2]}`);
    prevX = f.position[0];
  }

  // 4. Hard 180-degree wall bounce guard (no overshoot past wall)
  const bounceX = [0, 5, 10, 5, 0];
  const bounceSamples = bounceX.map((x, i) => ({
    tMs: i * 100,
    position: [x, 0, 0],
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    speed: 0,
    steerAngle: 0,
    flags: schema.GHOST_FLAGS.grounded,
  }));
  const bouncePb = new player.GhostPlayback(
    schema.createGhostRecord(makeRecord(bounceSamples), bounceSamples),
  );
  for (let ms = 0; ms <= 400; ms += 5) {
    const f = bouncePb.sample(ms);
    assert.ok(f.position[0] <= 10.01, `wall bounce overshoot x@${ms}: ${f.position[0]}`);
    assert.ok(f.position[0] >= -0.01, `wall bounce undershoot x@${ms}: ${f.position[0]}`);
  }

  // 5. Teleport / fairy warp & large time-gap discontinuity isolation
  const warpPos = [
    [0, 0, 0],
    [5, 0, 0],
    [10, 0, 0],
    [810, 0, 20], // 800 m fairy warp in 100 ms!
    [815, 0, 20],
    [820, 0, 20],
  ];
  const warpSamples = warpPos.map((p, i) => ({
    tMs: i * 100,
    position: p,
    orientation: [1, 0, 0, 0],
    velocity: [50, 0, 0],
    speed: 50,
    steerAngle: 0,
    flags: schema.GHOST_FLAGS.grounded,
  }));
  const warpPb = new player.GhostPlayback(
    schema.createGhostRecord(makeRecord(warpSamples), warpSamples),
  );
  for (let ms = 0; ms <= 500; ms += 1000 / 60) {
    const f = warpPb.sample(ms);
    assert.ok(f.speed < 100, `warp velocity spiked at ${ms}ms: ${f.speed}`);
    if (ms <= 200) {
      assert.ok(f.position[0] >= -0.01 && f.position[0] <= 10.01, `pre-warp overshoot x@${ms}: ${f.position[0]}`);
    } else if (ms >= 300) {
      assert.ok(f.position[0] >= 809.99 && f.position[0] <= 820.01, `post-warp overshoot x@${ms}: ${f.position[0]}`);
    } else if (ms < 250) {
      assert.ok(Math.abs(f.position[0] - 10) < 1e-4, `mid-warp pre-snap x@${ms}: ${f.position[0]}`);
    } else {
      assert.ok(Math.abs(f.position[0] - 810) < 1e-4, `mid-warp post-snap x@${ms}: ${f.position[0]}`);
    }
  }

  // Large non-teleport time gap (1000 ms) degrades cleanly to linear without overshoot
  const gapSamples = [
    { tMs: 0, position: [0, 0, 0], orientation: [1, 0, 0, 0], velocity: [20, 0, 0], speed: 20, steerAngle: 0, flags: 1 },
    { tMs: 100, position: [2, 0, 0], orientation: [1, 0, 0, 0], velocity: [20, 0, 0], speed: 20, steerAngle: 0, flags: 1 },
    { tMs: 1100, position: [22, 0, 0], orientation: [1, 0, 0, 0], velocity: [20, 0, 0], speed: 20, steerAngle: 0, flags: 1 },
    { tMs: 1200, position: [24, 0, 0], orientation: [1, 0, 0, 0], velocity: [20, 0, 0], speed: 20, steerAngle: 0, flags: 1 },
  ];
  const gapPb = new player.GhostPlayback(
    schema.createGhostRecord(makeRecord(gapSamples), gapSamples),
  );
  const gapMid = gapPb.sample(600);
  assert.ok(Math.abs(gapMid.position[0] - 12) < 1e-4, `gap midpoint x=${gapMid.position[0]}`);

  // 6. Real sample `.ksv` (1014 frames, 21 q-flips, 2 fairy warps) @ 60 FPS
  const { createAssetResolver } = require("../../scripts/lib/assets-resolver.js");
  const realKsvPath = createAssetResolver({ webClientDir: path.resolve(__dirname, "..", "..") })
    .resolveSampleKsv();
  if (realKsvPath && fs.existsSync(realKsvPath)) {
    const bytes = fs.readFileSync(realKsvPath);
    const { tapes } = codec.ksvToGhostTapes(bytes, { fileName: "PRO_10_nemo_R01_7.ksv" });
    const tape = tapes[0];
    const pbCub = new player.GhostPlayback(tape);
    const pbLin = new player.GhostPlayback(tape, { interpolation: "linear" });
    assert.equal(pbCub.interpolationMode, "cubic");

    // Exact keyframe reproduction (0 drift on raw 10 Hz timestamps)
    let maxKeyErr = 0;
    for (let i = 0; i < pbCub.count; i += 1) {
      const f = pbCub.sample(pbCub.times[i]);
      const err = Math.hypot(
        f.position[0] - pbCub.positions[i * 3],
        f.position[1] - pbCub.positions[i * 3 + 1],
        f.position[2] - pbCub.positions[i * 3 + 2],
      );
      if (err > maxKeyErr) maxKeyErr = err;
    }
    assert.ok(maxKeyErr < 1e-4, `real KSV keyframe error ${maxKeyErr}`);

    // Full 60 FPS sweep: finite, unit quats, bounded speed across both 820m warps, smoother rotation & trajectory
    const dt60 = 1000 / 60;
    let maxSpeed = 0;
    let linMaxPosAccel = 0;
    let cubMaxPosAccel = 0;
    let linAngJumpSq = 0;
    let cubAngJumpSq = 0;
    let smoothCount = 0;
    let prevL1 = null;
    let prevL2 = null;
    let prevC1 = null;
    let prevC2 = null;
    for (let ms = 0; ms <= pbCub.lapTimeMs; ms += dt60) {
      const cf = pbCub.sample(ms);
      const lf = pbLin.sample(ms);
      for (const v of [...cf.position, ...cf.orientation, ...cf.velocity, cf.speed, cf.steerAngle]) {
        assert.ok(Number.isFinite(v), `non-finite value at ${ms}ms`);
      }
      const qLen = Math.hypot(...cf.orientation);
      assert.ok(Math.abs(qLen - 1) < 1e-5, `real KSV quat len ${qLen} at ${ms}ms`);
      if (cf.speed > maxSpeed) maxSpeed = cf.speed;

      // Compare smoothness strictly outside both warp portal windows (42.9s & 91.2s)
      const inWarpWindow = (ms >= 42500 && ms <= 43300) || (ms >= 90800 && ms <= 91600);
      if (inWarpWindow) {
        prevL1 = null;
        prevL2 = null;
        prevC1 = null;
        prevC2 = null;
      } else {
        if (prevL1 && prevL2) {
          const lAcc = Math.hypot(
            lf.position[0] - 2 * prevL1.position[0] + prevL2.position[0],
            lf.position[1] - 2 * prevL1.position[1] + prevL2.position[1],
            lf.position[2] - 2 * prevL1.position[2] + prevL2.position[2],
          );
          const cAcc = Math.hypot(
            cf.position[0] - 2 * prevC1.position[0] + prevC2.position[0],
            cf.position[1] - 2 * prevC1.position[1] + prevC2.position[1],
            cf.position[2] - 2 * prevC1.position[2] + prevC2.position[2],
          );
          if (lAcc > linMaxPosAccel) linMaxPosAccel = lAcc;
          if (cAcc > cubMaxPosAccel) cubMaxPosAccel = cAcc;
          const lDa = Math.abs(
            quatAngleDeg(lf.orientation, prevL1.orientation) -
            quatAngleDeg(prevL1.orientation, prevL2.orientation),
          );
          const cDa = Math.abs(
            quatAngleDeg(cf.orientation, prevC1.orientation) -
            quatAngleDeg(prevC1.orientation, prevC2.orientation),
          );
          linAngJumpSq += lDa * lDa;
          cubAngJumpSq += cDa * cDa;
          smoothCount += 1;
        }
        prevL2 = prevL1;
        prevL1 = lf;
        prevC2 = prevC1;
        prevC1 = cf;
      }
    }
    const angGain = Math.sqrt(linAngJumpSq / cubAngJumpSq);
    assert.ok(maxSpeed < 120, `real KSV max cubic speed ${maxSpeed} must stay bounded`);
    assert.ok(cubMaxPosAccel < linMaxPosAccel * 0.5, `peak 60fps kink must drop >2x (lin=${linMaxPosAccel}, cub=${cubMaxPosAccel})`);
    assert.ok(angGain > 2.0, `SQUAD angular smoothness gain must be >2x (got ${angGain.toFixed(2)}x)`);

    // Roundtrip re-export back to 10 Hz KSV remains intact
    const reEncoded = codec.encodeGhostTapesToKsv(tape);
    assert.equal(codec.isKsvBytes(reEncoded.bytes), true);

    console.log("PASS test-ksv-interpolation", {
      circularGain: `${(maxLinErr / maxCubErr).toFixed(1)}x`,
      realKsvFrames60fps: smoothCount,
      realKsvMaxKeyframeErrM: maxKeyErr,
      realKsvMaxSpeedMs: +maxSpeed.toFixed(2),
      peakPosKinkLinearM: +linMaxPosAccel.toFixed(4),
      peakPosKinkCubicM: +cubMaxPosAccel.toFixed(4),
      squadAngularGain: `${angGain.toFixed(2)}x`,
    });
  } else {
    console.log("PASS test-ksv-interpolation (synthetic only; real KSV fixture absent)");
  }
}

main().catch((err) => {
  console.error("FAIL test-ksv-interpolation", err);
  process.exit(1);
});
