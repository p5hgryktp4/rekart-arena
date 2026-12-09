#!/usr/bin/env node
/*
 * ReKart Arena — Zero-Dependency Starter Policy Trainer (`rekart-arena train`)
 *
 * Runs an evolutionary policy search over a lightweight 2-layer MLP (36 -> 16 -> 7)
 * directly on parallel live `rekart_phys.wasm` (`ArenaVecEnv`) instances, streaming
 * structured progress (`status.json` + `metrics.jsonl`) so the Local Training Control
 * Panel (`serve-dashboard.mjs`) can display real-time progress, reward/speed curves,
 * throughput, and one-click pre-flight verification.
 *
 * Exports a fully spec-compliant submission (`manifest.json`, `sampler.mjs`, `model.onnx`)
 * to `<runDir>/submission/` that passes `rekart-arena verify` out of the box.
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { ARENA_CONTROL_BITS, ARENA_ENGINE_IDS } from "../../WebClient/public/engine/arena-engine-adapter.js";
import { buildMinimalValidOnnxLinearModel } from "../cli/onnx-static-audit.mjs";
import { ARENA_SUBMISSION_SCHEMA } from "../cli/submission-spec.mjs";
import { RL_OBS_BYTES, RL_OBS_DIM } from "../starter-kit/03_rl_vecenv/sampler.mjs";
import { createArenaVecEnv } from "../starter-kit/03_rl_vecenv/vec_env.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLER_SRC_PATH = path.resolve(__dirname, "..", "starter-kit", "03_rl_vecenv", "sampler.mjs");

export const TRAINING_STATUS_SCHEMA = "rekart-arena-training-status/v1";
export const POLICY_HIDDEN_DIM = 16;
export const POLICY_OUT_DIM = 7;

function createRng(seed) {
  let s = (Number(seed) >>> 0) || 0x13579bdf;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianRng(rand) {
  let u = 0;
  let v = 0;
  while (u <= 1e-7) u = rand();
  while (v <= 1e-7) v = rand();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function sanitizeSlug(raw, fallback = "starter-team") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

export function createDefaultRunId(team = "starter-team") {
  const slug = sanitizeSlug(team, "starter").slice(0, 20);
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");
  const rand = Math.floor(Math.random() * 9000 + 1000);
  return `${slug}-${stamp}-${rand}`;
}

function atomicWriteJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function createInitialPolicy(rand) {
  const inDim = RL_OBS_DIM;
  const hDim = POLICY_HIDDEN_DIM;
  const outDim = POLICY_OUT_DIM;

  const w1 = new Float32Array(hDim * inDim);
  const b1 = new Float32Array(hDim);
  const w2 = new Float32Array(outDim * hDim);
  const b2 = new Float32Array(outDim);

  // Small deterministic random base
  for (let i = 0; i < w1.length; i += 1) w1[i] = gaussianRng(rand) * 0.04;
  for (let i = 0; i < w2.length; i += 1) w2[i] = gaussianRng(rand) * 0.04;

  // Mild driving warm-start priors on obs[15]=lateralOffset, obs[16]=headingSin,
  // obs[29]=nitroSlots, obs[31]=miniBoostReady, obs[32]=exceedGauge
  // Hidden unit 0: positive steering need (turn right)
  w1[0 * inDim + 16] = 1.6;
  w1[0 * inDim + 15] = -0.7;
  // Hidden unit 1: negative steering need (turn left)
  w1[1 * inDim + 16] = -1.6;
  w1[1 * inDim + 15] = 0.7;
  // Hidden unit 2: sharp turn magnitude for drift
  w1[2 * inDim + 16] = 1.2;
  w1[2 * inDim + 19] = 0.4;
  b1[2] = -0.45;
  // Hidden unit 3: boost / mini-boost readiness
  w1[3 * inDim + 29] = 1.0;
  w1[3 * inDim + 31] = 1.4;
  // Hidden unit 4: exceed readiness
  w1[4 * inDim + 32] = 1.4;
  b1[4] = -0.5;

  // Action head priors (0:UP, 1:DOWN, 2:LEFT, 3:RIGHT, 4:DRIFT, 5:BOOST, 6:EXCEED)
  b2[0] = 1.2; // Always throttle unless learned otherwise
  b2[1] = -1.2; // Avoid reverse by default
  b2[2] = -0.18;
  w2[2 * hDim + 1] = 1.5; // LEFT
  b2[3] = -0.18;
  w2[3 * hDim + 0] = 1.5; // RIGHT
  b2[4] = -0.55;
  w2[4 * hDim + 2] = 1.0; // DRIFT
  b2[5] = -0.25;
  w2[5 * hDim + 3] = 1.2; // BOOST
  b2[6] = -0.35;
  w2[6 * hDim + 4] = 1.2; // EXCEED

  return { w1, b1, w2, b2 };
}

function clonePolicy(p) {
  return {
    w1: new Float32Array(p.w1),
    b1: new Float32Array(p.b1),
    w2: new Float32Array(p.w2),
    b2: new Float32Array(p.b2),
  };
}

function perturbPolicy(base, sigma, rand) {
  const out = clonePolicy(base);
  for (let i = 0; i < out.w1.length; i += 1) out.w1[i] += gaussianRng(rand) * sigma;
  for (let i = 0; i < out.b1.length; i += 1) out.b1[i] += gaussianRng(rand) * sigma * 0.5;
  for (let i = 0; i < out.w2.length; i += 1) out.w2[i] += gaussianRng(rand) * sigma;
  for (let i = 0; i < out.b2.length; i += 1) out.b2[i] += gaussianRng(rand) * sigma * 0.5;
  return out;
}

function blendPolicy(base, winner, alpha = 0.65) {
  const out = clonePolicy(base);
  const inv = 1 - alpha;
  for (let i = 0; i < out.w1.length; i += 1) out.w1[i] = out.w1[i] * inv + winner.w1[i] * alpha;
  for (let i = 0; i < out.b1.length; i += 1) out.b1[i] = out.b1[i] * inv + winner.b1[i] * alpha;
  for (let i = 0; i < out.w2.length; i += 1) out.w2[i] = out.w2[i] * inv + winner.w2[i] * alpha;
  for (let i = 0; i < out.b2.length; i += 1) out.b2[i] = out.b2[i] * inv + winner.b2[i] * alpha;
  return out;
}

function forwardPolicyMask(policy, obs, hBuf) {
  const inDim = RL_OBS_DIM;
  const hDim = POLICY_HIDDEN_DIM;
  const outDim = POLICY_OUT_DIM;
  const { w1, b1, w2, b2 } = policy;

  for (let j = 0; j < hDim; j += 1) {
    let acc = b1[j];
    const row = j * inDim;
    for (let k = 0; k < inDim; k += 1) {
      acc += w1[row + k] * obs[k];
    }
    hBuf[j] = acc > 0 ? acc : 0;
  }

  let mask = 0;
  for (let o = 0; o < outDim; o += 1) {
    let acc = b2[o];
    const row = o * hDim;
    for (let j = 0; j < hDim; j += 1) {
      acc += w2[row + j] * hBuf[j];
    }
    if (Number.isFinite(acc) && acc > 0) {
      mask |= 1 << o;
    }
  }
  return mask & ARENA_CONTROL_BITS.MASK;
}

function exportSubmission({ submissionDir, team, kartId, policy }) {
  fs.mkdirSync(submissionDir, { recursive: true });
  const onnxBytes = buildMinimalValidOnnxLinearModel({
    inDim: RL_OBS_DIM,
    hiddenDim: POLICY_HIDDEN_DIM,
    outDim: POLICY_OUT_DIM,
    opset: 17,
    weights: policy.w1,
    bias: policy.b1,
    weights2: policy.w2,
    bias2: policy.b2,
    producerName: "rekart-arena-starter-trainer",
  });
  const modelPath = path.join(submissionDir, "model.onnx");
  const samplerPath = path.join(submissionDir, "sampler.mjs");
  const manifestPath = path.join(submissionDir, "manifest.json");

  fs.writeFileSync(modelPath, onnxBytes);
  fs.copyFileSync(SAMPLER_SRC_PATH, samplerPath);

  const manifest = {
    schema: ARENA_SUBMISSION_SCHEMA,
    team,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId,
    stepDtMs: 32,
    speedTier: "official_default",
    sampler: {
      path: "sampler.mjs",
      format: "mjs",
    },
    model: {
      path: "model.onnx",
      opset: 17,
    },
    obsBytes: RL_OBS_BYTES,
    hiddenStateBytes: 0,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return {
    submissionDir,
    modelPath,
    samplerPath,
    manifestPath,
    modelBytes: onnxBytes.byteLength,
  };
}

function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runStarterTraining(options = {}) {
  const team = sanitizeSlug(options.team || "starter-team");
  const numEnvs = Math.max(2, Math.min(32, Math.trunc(Number(options.envs) || 4)));
  const evalSteps = Math.max(16, Math.min(512, Math.trunc(Number(options.evalSteps) || 64)));
  const stepsPerIter = numEnvs * evalSteps;
  const rawTargetSteps = Math.max(stepsPerIter, Math.trunc(Number(options.steps) || 4096));
  const totalIterations = Math.max(1, Math.ceil(rawTargetSteps / stepsPerIter));
  const targetSteps = totalIterations * stepsPerIter;
  const seed = Number.isFinite(Number(options.seed)) ? Math.trunc(Number(options.seed)) : 42;
  const stepDelayMs = Math.max(0, Math.min(5000, Math.trunc(Number(options.stepDelayMs) || 0)));
  const kartId = String(options.kartId || "demo_kart").trim() || "demo_kart";
  const packDir = options.packDir ? path.resolve(options.packDir) : null;
  const trackId = options.trackId ? String(options.trackId).trim() : null;
  const runsDir = path.resolve(options.runsDir || path.join(process.cwd(), ".rekart-arena-runs"));
  const runId = sanitizeSlug(options.runId || createDefaultRunId(team));
  const runDir = path.join(runsDir, runId);
  const submissionDir = path.join(runDir, "submission");
  const statusPath = path.join(runDir, "status.json");
  const metricsPath = path.join(runDir, "metrics.jsonl");

  fs.mkdirSync(runDir, { recursive: true });

  const startedAtIso = new Date().toISOString();
  const tStart = performance.now();
  let stopRequested = false;

  const onStopSignal = () => {
    stopRequested = true;
  };
  process.on("SIGTERM", onStopSignal);
  process.on("SIGINT", onStopSignal);

  const statusObj = {
    schema: TRAINING_STATUS_SCHEMA,
    runId,
    team,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    trackId: trackId || "arena_verify_track",
    kartId,
    packDir,
    status: "running",
    pid: process.pid,
    startedAt: startedAtIso,
    updatedAt: startedAtIso,
    finishedAt: null,
    elapsedMs: 0,
    currentStep: 0,
    targetSteps,
    progressPct: 0,
    iteration: 0,
    totalIterations,
    numEnvs,
    evalSteps,
    stepsPerSec: 0,
    latestReward: 0,
    bestReward: null,
    avgSpeedKmh: 0,
    maxSpeedKmh: 0,
    submissionDir: null,
    modelBytes: 0,
    error: null,
  };
  atomicWriteJson(statusPath, statusObj);

  let vec = null;
  const rand = createRng(seed);
  let bestPolicy = createInitialPolicy(rand);
  let bestReward = -Infinity;
  const hBuf = new Float32Array(POLICY_HIDDEN_DIM);

  try {
    vec = await createArenaVecEnv({
      numEnvs,
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      kartId,
      packDir,
      trackId,
      maxSteps: Math.max(evalSteps + 16, 256),
    });

    statusObj.trackId = vec.trackId;
    statusObj.updatedAt = new Date().toISOString();
    atomicWriteJson(statusPath, statusObj);

    for (let iter = 1; iter <= totalIterations; iter += 1) {
      if (stopRequested) break;

      const decay = 1 - (iter - 1) / Math.max(1, totalIterations);
      const sigma = 0.04 + 0.14 * decay;

      // Candidate 0 = current best policy (elitism); candidates 1..N-1 = Gaussian perturbations
      const candidates = new Array(numEnvs);
      candidates[0] = bestPolicy;
      for (let e = 1; e < numEnvs; e += 1) {
        candidates[e] = perturbPolicy(bestPolicy, sigma, rand);
      }

      let obsState = vec.reset();
      const epRewards = new Float64Array(numEnvs);
      const envSpeedSums = new Float64Array(numEnvs);
      let iterMaxSpeed = 0;
      const actions = new Array(numEnvs);

      for (let s = 0; s < evalSteps; s += 1) {
        for (let e = 0; e < numEnvs; e += 1) {
          actions[e] = forwardPolicyMask(candidates[e], obsState.obs[e], hBuf);
        }
        const stepRes = vec.step(actions);
        for (let e = 0; e < numEnvs; e += 1) {
          epRewards[e] += stepRes.rewards[e];
          const spd = Number(stepRes.infos[e]?.speedKmh) || 0;
          envSpeedSums[e] += spd;
          if (spd > iterMaxSpeed) iterMaxSpeed = spd;
        }
        obsState = { obs: stepRes.obs, frames: stepRes.frames };
      }

      let bestIdx = 0;
      let iterBestReward = epRewards[0];
      let sumReward = 0;
      let sumSpeed = 0;
      for (let e = 0; e < numEnvs; e += 1) {
        sumReward += epRewards[e];
        sumSpeed += envSpeedSums[e] / evalSteps;
        if (epRewards[e] > iterBestReward) {
          iterBestReward = epRewards[e];
          bestIdx = e;
        }
      }

      if (iterBestReward > bestReward) {
        bestReward = iterBestReward;
        bestPolicy = bestIdx === 0 ? bestPolicy : blendPolicy(bestPolicy, candidates[bestIdx], 0.75);
      }

      const currentStep = iter * stepsPerIter;
      const elapsedMs = Math.max(1, performance.now() - tStart);
      const stepsPerSec = Math.round((currentStep / elapsedMs) * 1000);
      const progressPct = Number(Math.min(100, (currentStep / targetSteps) * 100).toFixed(1));
      const meanReward = Number((sumReward / numEnvs).toFixed(3));
      const bestRewardRounded = Number(bestReward.toFixed(3));
      const avgSpeedKmh = Number((sumSpeed / numEnvs).toFixed(2));
      const maxSpeedKmh = Number(iterMaxSpeed.toFixed(2));
      const nowIso = new Date().toISOString();

      const metricRow = {
        ts: nowIso,
        iteration: iter,
        totalIterations,
        step: currentStep,
        targetSteps,
        progressPct,
        reward: meanReward,
        iterBestReward: Number(iterBestReward.toFixed(3)),
        bestReward: bestRewardRounded,
        avgSpeedKmh,
        maxSpeedKmh,
        stepsPerSec,
      };
      fs.appendFileSync(metricsPath, JSON.stringify(metricRow) + "\n", "utf8");

      statusObj.updatedAt = nowIso;
      statusObj.elapsedMs = Math.round(elapsedMs);
      statusObj.currentStep = currentStep;
      statusObj.progressPct = progressPct;
      statusObj.iteration = iter;
      statusObj.stepsPerSec = stepsPerSec;
      statusObj.latestReward = meanReward;
      statusObj.bestReward = bestRewardRounded;
      statusObj.avgSpeedKmh = avgSpeedKmh;
      statusObj.maxSpeedKmh = maxSpeedKmh;
      atomicWriteJson(statusPath, statusObj);

      if (typeof options.onProgress === "function") {
        options.onProgress(metricRow, { ...statusObj });
      }
      if (stepDelayMs > 0 && iter < totalIterations && !stopRequested) {
        await sleepMs(stepDelayMs);
      }
    }

    const exported = exportSubmission({
      submissionDir,
      team,
      kartId,
      policy: bestPolicy,
    });

    const finishedIso = new Date().toISOString();
    statusObj.status = stopRequested ? "stopped" : "completed";
    statusObj.updatedAt = finishedIso;
    statusObj.finishedAt = finishedIso;
    statusObj.elapsedMs = Math.round(performance.now() - tStart);
    if (!stopRequested) {
      statusObj.currentStep = targetSteps;
      statusObj.progressPct = 100;
    }
    statusObj.submissionDir = exported.submissionDir;
    statusObj.modelBytes = exported.modelBytes;
    atomicWriteJson(statusPath, statusObj);

    return {
      ok: true,
      runDir,
      statusPath,
      metricsPath,
      status: statusObj,
      exported,
    };
  } catch (err) {
    const failedIso = new Date().toISOString();
    statusObj.status = "failed";
    statusObj.updatedAt = failedIso;
    statusObj.finishedAt = failedIso;
    statusObj.elapsedMs = Math.round(performance.now() - tStart);
    statusObj.error = String(err && err.message ? err.message : err);
    atomicWriteJson(statusPath, statusObj);
    throw err;
  } finally {
    process.off("SIGTERM", onStopSignal);
    process.off("SIGINT", onStopSignal);
    if (vec) {
      vec.dispose();
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    team: "starter-team",
    steps: 4096,
    envs: 4,
    evalSteps: 64,
    seed: 42,
    packDir: null,
    trackId: null,
    kartId: "demo_kart",
    runsDir: path.join(process.cwd(), ".rekart-arena-runs"),
    runId: "",
    stepDelayMs: 0,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--team" && argv[i + 1]) opts.team = argv[++i];
    else if (a === "--steps" && argv[i + 1]) opts.steps = Number(argv[++i]);
    else if (a === "--envs" && argv[i + 1]) opts.envs = Number(argv[++i]);
    else if (a === "--eval-steps" && argv[i + 1]) opts.evalSteps = Number(argv[++i]);
    else if (a === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]);
    else if (a === "--pack" && argv[i + 1]) opts.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) opts.trackId = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) opts.kartId = argv[++i];
    else if (a === "--runs-dir" && argv[i + 1]) opts.runsDir = argv[++i];
    else if (a === "--run-id" && argv[i + 1]) opts.runId = argv[++i];
    else if (a === "--step-delay-ms" && argv[i + 1]) opts.stepDelayMs = Number(argv[++i]);
    else throw new Error(`Unknown argument for train: ${a}`);
  }
  return opts;
}

function printHelp() {
  console.log(`ReKart Arena — Zero-Dependency Starter Policy Trainer

Usage:
  node arena/cli/rekart-arena.mjs train [options]

Options:
  --team <slug>         Team slug for exported manifest.json (default: starter-team)
  --steps <N>           Target total environment steps (default: 4096)
  --envs <N>            Parallel rekart_phys.wasm environments (default: 4)
  --eval-steps <N>      Steps per evaluation rollout per iteration (default: 64)
  --pack <dir>          Optional verified BYOA AssetPack cache directory
  --track <id>          Optional track ID inside BYOA pack
  --kart-id <id>        Kart ID (default: demo_kart)
  --runs-dir <dir>      Output runs directory read by dashboard (default: ./.rekart-arena-runs)
  --run-id <id>         Explicit run ID folder name
  --seed <N>            Deterministic PRNG seed (default: 42)
  --step-delay-ms <ms>  Optional delay between iterations (default: 0)
  --json                Print final structured JSON summary`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const res = await runStarterTraining({
    ...opts,
    onProgress(metric) {
      if (!opts.json) {
        console.log(
          `[train] iter=${metric.iteration}/${metric.totalIterations} ` +
            `step=${metric.step}/${metric.targetSteps} (${metric.progressPct.toFixed(1)}%) ` +
            `reward=${metric.reward.toFixed(2)} best=${metric.bestReward.toFixed(2)} ` +
            `speed=${metric.avgSpeedKmh.toFixed(1)}/${metric.maxSpeedKmh.toFixed(1)} km/h ` +
            `throughput=${metric.stepsPerSec} steps/s`
        );
      }
    },
  });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `PASS train run=${res.status.runId} status=${res.status.status} ` +
        `bestReward=${res.status.bestReward} maxSpeedKmh=${res.status.maxSpeedKmh} ` +
        `submission=${res.exported.submissionDir}`
    );
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL train: ${err.message || err}`);
    process.exit(1);
  });
}
