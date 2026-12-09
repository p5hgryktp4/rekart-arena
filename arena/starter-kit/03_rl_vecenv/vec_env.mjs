#!/usr/bin/env node
/*
 * ReKart Arena Starter Template 03 — Parallel Node.js Vectorized Environment
 *
 * Drives N concurrent `createArenaEngine("rekart_phys")` (or BYOE `"kartsim"`)
 * instances at 32 ms with the official 7-bit Exceed control mask (0x7F) and the
 * shared reference ray/heightfield/course sampler (`./sampler.mjs`).
 *
 * Usage:
 *   # Benchmark 4 concurrent live rekart_phys.wasm environments for 64 steps:
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64
 *
 *   # Drive a verified local BYOA pack with a specific track & kart:
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --pack ./.rekart-arena-cache --track village_R01 --kart-id demo_kart
 *
 *   # Drive external BYOE KartSim secondary engine (separate kartsim:* leaderboard):
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --engine kartsim --kartsim-path ./my-kartsim.mjs --envs 2 --steps 32
 *
 *   # JSONL stdio server for Python PPO trainers (`train_ppo.py`):
 *   node arena/starter-kit/03_rl_vecenv/vec_env.mjs --stdio --envs 8
 */

import path from "node:path";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
} from "../../../WebClient/public/engine/arena-engine-adapter.js";
import { createLiveArenaTestEngine } from "../../cli/rekart-arena-verify.mjs";
import { RL_OBS_DIM, precompute, sample } from "./sampler.mjs";

const __filename = fileURLToPath(import.meta.url);

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function makeQueries(engine, staticGeometry) {
  return {
    queryRaysBatch: (origins, dirs, maxDist, flags = 0) =>
      engine.queryRaysBatch(origins, dirs, maxDist, flags),
    queryHeightfieldBatch: (points, opts) => engine.queryHeightfieldBatch(points, opts),
    queryCourseNearest: (pt) => engine.queryCourseNearest(pt),
    getStaticGeometry: () => staticGeometry,
  };
}

function computeStepReward(frame, near) {
  const dtSec = ARENA_STEP_DT_MS / 1000.0;
  const alongCourse = near && near.tangent ? dot3(frame.velocity, near.tangent) : frame.forwardSpeed;
  const progressReward = alongCourse * dtSec * 0.25;
  const centerPenalty = near ? Math.min(2.0, (near.distance || 0) * 0.04) : 0;
  const boostBonus = (frame.boostActive ? 0.08 : 0) + (frame.exceedActive ? 0.1 : 0);
  const driftBonus = frame.drifting && frame.forwardSpeed > 15 ? 0.02 : 0;
  return progressReward + boostBonus + driftBonus - centerPenalty;
}

export async function createArenaVecEnv({
  numEnvs = 4,
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  kartId = "demo_kart",
  packDir = null,
  trackId = null,
  kartsimPath = null,
  maxSteps = 512,
} = {}) {
  const count = Math.max(1, Math.trunc(Number(numEnvs) || 4));
  const envs = [];
  let staticGeometry = null;
  let resolvedTrackId = trackId || "arena_verify_track";
  let kartFromPack = false;
  let trackFromPack = false;

  for (let i = 0; i < count; i += 1) {
    const handle = await createLiveArenaTestEngine({
      engineId,
      kartId,
      packDir,
      trackId,
      kartsimPath,
    });
    staticGeometry = handle.staticGeometry;
    resolvedTrackId = handle.trackId || resolvedTrackId;
    kartFromPack = Boolean(handle.kartFromPack);
    trackFromPack = Boolean(handle.trackFromPack);
    envs.push({
      id: i,
      engine: handle.engine,
      queries: makeQueries(handle.engine, handle.staticGeometry),
      stepCount: 0,
      episodeReturn: 0,
      lastFrame: null,
    });
  }

  precompute(staticGeometry);

  function resetOne(env) {
    env.stepCount = 0;
    env.episodeReturn = 0;
    const frame = env.engine.reset({ immediateRelease: true });
    env.lastFrame = frame;
    return { obs: sample(frame, env.queries), frame };
  }

  return {
    numEnvs: count,
    obsDim: RL_OBS_DIM,
    actionBits: 7,
    stepDtMs: ARENA_STEP_DT_MS,
    engineId,
    kartId,
    trackId: resolvedTrackId,
    kartFromPack,
    trackFromPack,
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
          const f = envs[i].lastFrame || envs[i].engine.snapshot();
          obsList[i] = sample(f, envs[i].queries);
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
        const frame = env.engine.step(ARENA_STEP_DT_MS, mask);
        env.stepCount += 1;
        env.lastFrame = frame;

        let near = null;
        try {
          near = env.queries.queryCourseNearest(frame.position);
        } catch {
          near = null;
        }
        const reward = computeStepReward(frame, near);
        env.episodeReturn += reward;

        const outOfBounds =
          frame.position[2] < -5.0 || (near && Number.isFinite(near.distance) && near.distance > 35.0);
        const done = Boolean(frame.finished || outOfBounds || env.stepCount >= maxSteps);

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
          obsList[i] = sample(frame, env.queries);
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
    steps: 64,
    maxSteps: 512,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "demo_kart",
    packDir: null,
    trackId: null,
    kartsimPath: null,
    stdio: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--stdio") args.stdio = true;
    else if (a === "--envs" && argv[i + 1]) args.envs = Number(argv[++i]);
    else if (a === "--steps" && argv[i + 1]) args.steps = Number(argv[++i]);
    else if (a === "--max-steps" && argv[i + 1]) args.maxSteps = Number(argv[++i]);
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) args.kartId = argv[++i];
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.trackId = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
  }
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
    maxSteps: args.maxSteps,
  });

  process.stdout.write(
    JSON.stringify({
      ready: true,
      numEnvs: vec.numEnvs,
      obsDim: vec.obsDim,
      actionBits: vec.actionBits,
      stepDtMs: vec.stepDtMs,
      engineId: vec.engineId,
      kartId: vec.kartId,
      trackId: vec.trackId,
      kartFromPack: vec.kartFromPack,
      trackFromPack: vec.trackFromPack,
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

  console.log(
    `PASS ArenaVecEnv engine=${vec.engineId} track=${vec.trackId} kart=${vec.kartId} envs=${vec.numEnvs} steps=${args.steps} totalEnvSteps=${totalEnvSteps} ` +
      `obsDim=${vec.obsDim} elapsedMs=${elapsedMs.toFixed(2)} throughput=${stepsPerSec.toFixed(0)} steps/s ` +
      `meanSpeedKmh=${meanSpeedKmh.toFixed(2)}`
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
