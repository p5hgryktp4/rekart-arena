#!/usr/bin/env node
/*
 * ReKart Arena Starter Template 03 — Parallel Node.js Vectorized Environment
 *
 * Drives N concurrent `createArenaEngine("rekart_phys")` (or BYOE `"kartsim"`)
 * instances on the unified 8 ms (125 Hz) physics step with a configurable decision interval
 * (`--step-dt`, any positive multiple of 8 ms in 8..496 ms; default 16 ms / 62.5 Hz), the
 * official 7-bit Exceed control mask (0x7F), and any pluggable sampler (`--sampler <preset-or-path>`).
 *
 * Built-in sampler presets:
 *   - lidar_1d      (default): `./sampler.mjs` (15-ray 1D lidar fan + kinematics, 36D)
 *   - minimal_state          : `./sampler_minimal_state.mjs` (kinematics + tangent, 16D)
 *   - grid_2d                : `./sampler_2d_grid.mjs` (3x16x16 local BEV grid, 768D)
 *   - waypoints_ego          : `../02_bc_imitation/sampler.mjs` (6 ego waypoints + kinematics, 32D)
 *   - <custom.mjs>           : any user ESM sampler exporting `precompute` + `sample`
 *
 * Usage:
 *   # Benchmark 4 concurrent live rekart_phys.wasm environments for 64 steps:
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64 --sampler lidar_1d
 *
 *   # Drive a verified local BYOA pack with a specific track, kart, and sampler:
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --pack ./.rekart-arena-cache --track village_R01 --kart-id demo_kart --sampler minimal_state
 *
 *   # Drive external BYOE KartSim secondary engine (separate kartsim:* leaderboard):
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --engine kartsim --kartsim-path ./my-kartsim.mjs --envs 2 --steps 32
 *
 *   # JSONL stdio server for Python PPO trainers (`train_ppo.py`):
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --stdio --envs 8 --sampler lidar_1d
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_ENGINE_IDS,
  ARENA_PHYSICS_STEP_DT_MS,
  arenaDurationMsToSteps,
  computeArenaDecisionStride,
  isValidArenaModelStepDtMs,
  normalizeArenaModelStepDtMs,
  resolveArenaCarResetOptions,
} from "../../../WebClient/public/engine/arena-engine-adapter.js";
import {
  createSandboxWorldQueryEngine,
  normalizePrecomputeResult,
} from "../../../WebClient/public/engine/arena-world-geometry.js";
import { createLiveArenaTestEngine } from "../../cli/rekart-arena-verify.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SAMPLER_PRESETS = Object.freeze({
  lidar_1d: path.resolve(__dirname, "sampler.mjs"),
  minimal_state: path.resolve(__dirname, "sampler_minimal_state.mjs"),
  grid_2d: path.resolve(__dirname, "sampler_2d_grid.mjs"),
  waypoints_ego: path.resolve(__dirname, "..", "02_bc_imitation", "sampler.mjs"),
});

export function resolveSamplerSpec(samplerInput = null, defaultPreset = "lidar_1d") {
  const raw = typeof samplerInput === "string" ? samplerInput.trim() : "";
  const key = raw || defaultPreset;
  if (Object.prototype.hasOwnProperty.call(SAMPLER_PRESETS, key)) {
    return {
      preset: key,
      samplerPath: SAMPLER_PRESETS[key],
    };
  }
  const resolved = path.resolve(key);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(
      `Sampler not found: "${key}" (resolved: ${resolved}; presets: ${Object.keys(SAMPLER_PRESETS).join(", ")})`
    );
  }
  return {
    preset: "custom",
    samplerPath: resolved,
  };
}

export async function loadSamplerModule(samplerPath) {
  const mod = await import(pathToFileURL(path.resolve(samplerPath)).href);
  if (typeof mod.createSampler === "function") {
    const inst = mod.createSampler();
    if (!inst || typeof inst.sample !== "function") {
      throw new Error(`Sampler factory in "${samplerPath}" did not return a sample() method`);
    }
    return {
      precompute: (geo, veh, ctx) => (typeof inst.precompute === "function" ? inst.precompute(geo, veh, ctx) : undefined),
      sample: (frame, queries, opponents = [], dynamicWorld = null) =>
        inst.sample(frame, queries, opponents, dynamicWorld),
    };
  }
  if (typeof mod.sample !== "function") {
    throw new Error(`Sampler "${samplerPath}" must export function sample(frameState, queries, opponents, dynamicWorld)`);
  }
  return {
    precompute: (geo, veh, ctx) => (typeof mod.precompute === "function" ? mod.precompute(geo, veh, ctx) : undefined),
    sample: (frame, queries, opponents = [], dynamicWorld = null) =>
      mod.sample(frame, queries, opponents, dynamicWorld),
  };
}

function extractObsTypedArray(sampleResult) {
  const raw =
    sampleResult &&
    typeof sampleResult === "object" &&
    !(sampleResult instanceof Float32Array) &&
    !(sampleResult instanceof Uint8Array)
      ? sampleResult.obs
      : sampleResult;
  if (raw instanceof Float32Array || raw instanceof Uint8Array) {
    if (raw.length <= 0) {
      throw new Error("sampler.sample() returned an empty observation array");
    }
    return raw;
  }
  throw new Error("sampler.sample() must return Float32Array or Uint8Array");
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function makeQueries(_engine, staticGeometry) {
  return createSandboxWorldQueryEngine(staticGeometry);
}

/**
 * Minimal textbook baseline reward: pure forward progress along the course tangent,
 * with a tiny stall penalty and off-track termination penalty only.
 * Competitors are encouraged to design their own reward shaping.
 */
function computeStepReward(frame, near, outOfBounds = false, decisionStepDtMs = ARENA_DEFAULT_DECISION_STEP_DT_MS) {
  const dtSec = decisionStepDtMs / 1000.0;
  const alongCourse = near && near.tangent ? dot3(frame.velocity, near.tangent) : frame.forwardSpeed;
  const progressReward = alongCourse * dtSec * 0.1;
  // Scale stall penalty by dtSec (-0.625/s -> -0.01/step @ 16 ms, -0.005/step @ 8 ms) so per-second shaping is dt-invariant.
  const stallPenalty = (Number(frame.speedKmh) || 0) < 1.0 ? -0.625 * dtSec : 0.0;
  const offTrackPenalty = outOfBounds ? -1.0 : 0.0;
  return progressReward + stallPenalty + offTrackPenalty;
}

export async function createArenaVecEnv({
  numEnvs = 4,
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  kartId = "demo_kart",
  packDir = null,
  trackId = null,
  kartsimPath = null,
  samplerPath = null,
  stepDtMs = ARENA_DEFAULT_DECISION_STEP_DT_MS,
  maxSteps = null,
} = {}) {
  if (!isValidArenaModelStepDtMs(stepDtMs)) {
    throw new RangeError(
      `Invalid stepDtMs (${stepDtMs}): must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
    );
  }
  const decisionStepDtMs = normalizeArenaModelStepDtMs(stepDtMs);
  const decisionStride = computeArenaDecisionStride(decisionStepDtMs, ARENA_PHYSICS_STEP_DT_MS);
  const resolvedMaxSteps =
    Number.isInteger(maxSteps) && maxSteps > 0
      ? maxSteps
      : arenaDurationMsToSteps(16_384, decisionStepDtMs);
  const count = Math.max(1, Math.trunc(Number(numEnvs) || 4));
  const samplerSpec = resolveSamplerSpec(samplerPath, "lidar_1d");
  const samplerMod = await loadSamplerModule(samplerSpec.samplerPath);

  const envs = [];
  let staticGeometry = null;
  let vehicleSpec = null;
  let resolvedTrackId = trackId || "arena_verify_track";
  let kartFromPack = false;
  let trackFromPack = false;
  let wiringDiagnostics = null;

  for (let i = 0; i < count; i += 1) {
    const handle = await createLiveArenaTestEngine({
      engineId,
      kartId,
      packDir,
      trackId,
      kartsimPath,
      stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
      quietWiringWarnings: i > 0,
    });
    staticGeometry = handle.staticGeometry;
    vehicleSpec = handle.vehicleSpec || vehicleSpec;
    resolvedTrackId = handle.trackId || resolvedTrackId;
    kartFromPack = Boolean(handle.kartFromPack);
    trackFromPack = Boolean(handle.trackFromPack);
    if (i === 0) wiringDiagnostics = handle.wiringDiagnostics || null;
    envs.push({
      id: i,
      engine: handle.engine,
      startPose: handle.startPose,
      trackFromPack: Boolean(handle.trackFromPack),
      queries: makeQueries(handle.engine, handle.staticGeometry),
      stepCount: 0,
      episodeReturn: 0,
      lastFrame: null,
    });
  }

  // Derive a track-floor-aware Z out-of-bounds threshold so low-elevation or portal tracks never false-reset.
  let courseMinZ = Infinity;
  if (staticGeometry && staticGeometry.bounds && Array.isArray(staticGeometry.bounds.min)) {
    const bz = Number(staticGeometry.bounds.min[2]);
    if (Number.isFinite(bz) && bz < courseMinZ) courseMinZ = bz;
  }
  if (staticGeometry && Array.isArray(staticGeometry.routeSections)) {
    for (const sec of staticGeometry.routeSections) {
      if (!sec || !Array.isArray(sec.points)) continue;
      for (const pt of sec.points) {
        const pz = Array.isArray(pt) ? Number(pt[2]) : NaN;
        if (Number.isFinite(pz) && pz < courseMinZ) courseMinZ = pz;
      }
    }
  }
  const fallThresholdZ = Number.isFinite(courseMinZ) ? Math.min(-5.0, courseMinZ - 15.0) : -5.0;

  const preRes = await samplerMod.precompute(staticGeometry, vehicleSpec, { hasPrecomputeModel: false });
  const { subscribe } = normalizePrecomputeResult(preRes);

  function sampleObs(env, frame, opponents = []) {
    const dyn =
      typeof env.engine.getDynamicWorld === "function"
        ? env.engine.getDynamicWorld({
            includeObstacleTriangles: Boolean(subscribe.dynamicObstacleTriangles),
            includeMovableSurfaces: subscribe.movableSurfaces !== false,
            includeEventZones: subscribe.eventZones !== false,
            opponents,
          })
        : null;
    if (dyn && typeof env.queries.setDynamicWorld === "function") {
      env.queries.setDynamicWorld(dyn);
    }
    const insulatedFrame =
      frame && frame.stepDtMs !== decisionStepDtMs ? { ...frame, stepDtMs: decisionStepDtMs } : frame;
    return extractObsTypedArray(samplerMod.sample(insulatedFrame, env.queries, opponents, dyn));
  }

  function resetOne(env) {
    env.stepCount = 0;
    env.episodeReturn = 0;
    const rawFrame = env.engine.reset(
      resolveArenaCarResetOptions({
        engineId,
        startPose: env.startPose,
        fromByoaPack: env.trackFromPack,
        standingStart: true,
      })
    );
    const frame = { ...rawFrame, timeMs: 0, stepDtMs: decisionStepDtMs };
    env.lastFrame = frame;
    return { obs: sampleObs(env, frame), frame };
  }

  // Auto-detect observation dimensions directly from the first live sample() output.
  const probe = resetOne(envs[0]);
  const obsDim = probe.obs.length;
  const obsBytes = probe.obs.byteLength;

  return {
    numEnvs: count,
    obsDim,
    obsBytes,
    actionBits: 7,
    physicsStepDtMs: ARENA_PHYSICS_STEP_DT_MS,
    stepDtMs: decisionStepDtMs,
    decisionStride,
    engineId,
    kartId,
    trackId: resolvedTrackId,
    kartFromPack,
    trackFromPack,
    wiringDiagnostics,
    fallThresholdZ,
    samplerPreset: samplerSpec.preset,
    samplerPath: samplerSpec.samplerPath,
    reset(indices = null) {
      const targetIndices = Array.isArray(indices)
        ? indices
        : Array.from({ length: count }, (_, idx) => idx);
      const obsList = new Array(count);
      const frames = new Array(count);
      for (const idx of targetIndices) {
        const res = resetOne(envs[idx]);
        obsList[idx] = res.obs;
        frames[idx] = res.frame;
      }
      for (let i = 0; i < count; i += 1) {
        if (!obsList[i]) {
          const f = envs[i].lastFrame || { ...envs[i].engine.snapshot(), stepDtMs: decisionStepDtMs };
          obsList[i] = sampleObs(envs[i], f);
          frames[i] = f;
        }
      }
      return { obs: obsList, frames };
    },
    step(actionMasks) {
      if (!Array.isArray(actionMasks) || actionMasks.length !== count) {
        throw new Error(`step() expects array of ${count} 7-bit masks`);
      }
      const obsList = new Array(count);
      const rewards = new Float32Array(count);
      const dones = new Uint8Array(count);
      const infos = new Array(count);
      const frames = new Array(count);

      for (let i = 0; i < count; i += 1) {
        const env = envs[i];
        const mask = (Number(actionMasks[i]) | 0) & ARENA_CONTROL_BITS.MASK;
        let rawFrame = env.lastFrame;
        let substepsExecuted = 0;
        for (let sub = 0; sub < decisionStride; sub += 1) {
          rawFrame = env.engine.step(ARENA_PHYSICS_STEP_DT_MS, mask);
          substepsExecuted += 1;
          if (rawFrame.finished) break;
        }
        const frame = { ...rawFrame, stepDtMs: decisionStepDtMs };
        env.stepCount += 1;
        env.lastFrame = frame;

        let near = null;
        try {
          near = env.queries.queryCourseNearest(frame.position);
        } catch {
          near = null;
        }

        const outOfBounds =
          frame.position[2] < fallThresholdZ || (near && Number.isFinite(near.distance) && near.distance > 35.0);
        const elapsedStepMs = Math.max(ARENA_PHYSICS_STEP_DT_MS, substepsExecuted * ARENA_PHYSICS_STEP_DT_MS);
        const reward = computeStepReward(frame, near, outOfBounds, elapsedStepMs);
        env.episodeReturn += reward;

        const done = Boolean(frame.finished || outOfBounds || env.stepCount >= resolvedMaxSteps);

        rewards[i] = reward;
        dones[i] = done ? 1 : 0;
        infos[i] = {
          speedKmh: frame.speedKmh,
          timeMs: frame.timeMs,
          stepCount: env.stepCount,
          episodeReturn: env.episodeReturn,
          outOfBounds,
          finished: frame.finished,
        };

        if (done) {
          const resetRes = resetOne(env);
          obsList[i] = resetRes.obs;
          frames[i] = resetRes.frame;
        } else {
          obsList[i] = sampleObs(env, frame);
          frames[i] = frame;
        }
      }

      return { obs: obsList, rewards, dones, infos, frames };
    },
    dispose() {
      for (const env of envs) {
        env.engine.dispose();
      }
      envs.length = 0;
    },
  };
}

function parseCliArgs(argv) {
  const args = {
    envs: 4,
    steps: null,
    maxSteps: null,
    stepDtMs: ARENA_DEFAULT_DECISION_STEP_DT_MS,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "demo_kart",
    packDir: null,
    trackId: null,
    kartsimPath: null,
    samplerPath: null,
    stdio: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--stdio") args.stdio = true;
    else if (a === "--envs" && argv[i + 1]) args.envs = Number(argv[++i]);
    else if (a === "--steps" && argv[i + 1]) args.steps = Number(argv[++i]);
    else if (a === "--max-steps" && argv[i + 1]) args.maxSteps = Number(argv[++i]);
    else if ((a === "--step-dt" || a === "--step-dt-ms") && argv[i + 1]) args.stepDtMs = Number(argv[++i]);
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) args.kartId = argv[++i];
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.trackId = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
    else if (a === "--sampler" && argv[i + 1]) args.samplerPath = argv[++i];
  }
  if (!isValidArenaModelStepDtMs(args.stepDtMs)) {
    throw new RangeError(
      `Invalid --step-dt (${args.stepDtMs}): must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
    );
  }
  const decisionStepDtMs = normalizeArenaModelStepDtMs(args.stepDtMs);
  args.stepDtMs = decisionStepDtMs;
  if (args.steps === null) args.steps = arenaDurationMsToSteps(2048, decisionStepDtMs);
  if (args.maxSteps === null) args.maxSteps = arenaDurationMsToSteps(16_384, decisionStepDtMs);
  return args;
}

async function runStdioServer(args) {
  const vec = await createArenaVecEnv({
    numEnvs: args.envs,
    engineId: args.engineId,
    kartId: args.kartId,
    packDir: args.packDir,
    trackId: args.trackId,
    kartsimPath: args.kartsimPath,
    samplerPath: args.samplerPath,
    stepDtMs: args.stepDtMs,
    maxSteps: args.maxSteps,
  });

  process.stdout.write(
    JSON.stringify({
      ready: true,
      numEnvs: vec.numEnvs,
      obsDim: vec.obsDim,
      obsBytes: vec.obsBytes,
      actionBits: vec.actionBits,
      physicsStepDtMs: vec.physicsStepDtMs,
      stepDtMs: vec.stepDtMs,
      decisionStride: vec.decisionStride,
      engineId: vec.engineId,
      kartId: vec.kartId,
      trackId: vec.trackId,
      kartFromPack: vec.kartFromPack,
      trackFromPack: vec.trackFromPack,
      wiringDiagnostics: vec.wiringDiagnostics,
      samplerPreset: vec.samplerPreset,
      samplerPath: vec.samplerPath,
    }) + "\n"
  );

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, error: err.message }) + "\n");
      continue;
    }
    if (req.cmd === "close") {
      vec.dispose();
      process.stdout.write(JSON.stringify({ ok: true, closed: true }) + "\n");
      rl.close();
      break;
    }
    if (req.cmd === "reset") {
      const res = vec.reset(req.indices || null);
      process.stdout.write(
        JSON.stringify({
          ok: true,
          obs: res.obs.map((o) => Array.from(o)),
        }) + "\n"
      );
      continue;
    }
    if (req.cmd === "step") {
      const res = vec.step(req.actions);
      process.stdout.write(
        JSON.stringify({
          ok: true,
          obs: res.obs.map((o) => Array.from(o)),
          rewards: Array.from(res.rewards),
          dones: Array.from(res.dones),
          infos: res.infos,
        }) + "\n"
      );
      continue;
    }
    process.stdout.write(JSON.stringify({ ok: false, error: `Unknown cmd: ${req.cmd}` }) + "\n");
  }
  vec.dispose();
}

async function runBenchmark(args) {
  const vec = await createArenaVecEnv({
    numEnvs: args.envs,
    engineId: args.engineId,
    kartId: args.kartId,
    packDir: args.packDir,
    trackId: args.trackId,
    kartsimPath: args.kartsimPath,
    samplerPath: args.samplerPath,
    stepDtMs: args.stepDtMs,
    maxSteps: args.maxSteps,
  });

  vec.reset();
  const actions = new Array(vec.numEnvs).fill(ARENA_CONTROL_BITS.UP);
  const t0 = performance.now();
  let lastRes = null;
  for (let s = 0; s < args.steps; s += 1) {
    // Alternate slight steering + Exceed on half the envs to exercise full 7-bit mask
    for (let e = 0; e < vec.numEnvs; e += 1) {
      let mask = ARENA_CONTROL_BITS.UP;
      if (s > 30 && e % 2 === 1) mask |= ARENA_CONTROL_BITS.RIGHT;
      if (s > 40 && e % 2 === 0) mask |= ARENA_CONTROL_BITS.EXCEED_X;
      actions[e] = mask;
    }
    lastRes = vec.step(actions);
  }
  const elapsedMs = performance.now() - t0;
  const totalEnvSteps = vec.numEnvs * args.steps;
  const stepsPerSec = (totalEnvSteps / Math.max(0.001, elapsedMs)) * 1000;
  const meanSpeedKmh =
    lastRes.infos.reduce((acc, info) => acc + info.speedKmh, 0) / Math.max(1, lastRes.infos.length);

  const warpSummary = vec.wiringDiagnostics && vec.wiringDiagnostics.warpEdgeCount > 0
    ? ` warpMode=${vec.wiringDiagnostics.warpMode}(edges=${vec.wiringDiagnostics.warpEdgeCount})`
    : "";
  console.log(
    `PASS ArenaVecEnv engine=${vec.engineId} track=${vec.trackId} kart=${vec.kartId} sampler=${vec.samplerPreset} envs=${vec.numEnvs} steps=${args.steps} totalEnvSteps=${totalEnvSteps} ` +
      `obsDim=${vec.obsDim} elapsedMs=${elapsedMs.toFixed(2)} throughput=${stepsPerSec.toFixed(0)} steps/s ` +
      `meanSpeedKmh=${meanSpeedKmh.toFixed(2)}${warpSummary}`
  );
  vec.dispose();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const runner = args.stdio ? runStdioServer(args) : runBenchmark(args);
  runner.catch((err) => {
    console.error("FAIL ArenaVecEnv:", err);
    process.exit(1);
  });
}
