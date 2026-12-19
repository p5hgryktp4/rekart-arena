#!/usr/bin/env node
/*
 * ReKart Arena — Zero-Dependency Starter Policy Trainer (`rekart-arena train`)
 *
 * Runs a deliberately simple evolutionary baseline over a lightweight 2-layer MLP
 * (`obsDim -> 16 -> 7`, zero hand-tuned driving priors) directly on parallel live
 * `rekart_phys.wasm` (`ArenaVecEnv`) instances, streaming structured progress
 * (`status.json` + `metrics.jsonl`) and auto-recording replay telemetry
 * (`replays/best.{ksvx,ksv}` & `replays/latest.{ksvx,ksv}`).
 *
 * Supports pluggable samplers (`--sampler minimal_state | lidar_1d | waypoints_ego | grid_2d | <path.mjs>`)
 * and local BYOA track/kart packs (`--pack`, `--track`, `--kart-id`).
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

import {
  ARENA_CONTROL_BITS,
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_ENGINE_IDS,
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_STEP_DT_MS,
  arenaDurationMsToSteps,
  computeArenaDecisionStride,
  resolveArenaCarResetOptions,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  createSandboxWorldQueryEngine,
  normalizePrecomputeResult,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import { buildMinimalValidOnnxLinearModel } from "../cli/onnx-static-audit.mjs";
import { createLiveArenaTestEngine } from "../cli/rekart-arena-verify.mjs";
import { ARENA_SUBMISSION_SCHEMA } from "../cli/submission-spec.mjs";
import {
  formatResolvedPathsLog,
  resolveLocalEnvironment,
} from "../cli/local-config.mjs";
import {
  buildGhostRecordFromFrames,
  exportRaceToKsv,
  hasNonIdentityTrackTransform,
} from "../judge/race-runner.mjs";
import {
  createArenaVecEnv,
  loadSamplerModule,
  resolveSamplerSpec,
} from "../starter-kit/03_rl_vecenv/vec_env.mjs";
import {
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  encodeKsvxBinary,
} from "../verify-physics/ksvx-codec.mjs";

const __filename = fileURLToPath(import.meta.url);

export const TRAINING_STATUS_SCHEMA = "rekart-arena-training-status/v1";
export const ARENA_REPLAY_SCHEMA = KSVX_SCHEMA;
export const POLICY_HIDDEN_DIM = 16;
export const POLICY_OUT_DIM = 7;

const REPLAY_THROTTLE_MS = 2500;
const REPLAY_MAX_DURATION_MS = 10_240; // ~10.2 s preview replay (640 decisions @ 16 ms / 1280 physics steps @ 8 ms)
const REPLAY_MAX_STEPS_CAP = arenaDurationMsToSteps(REPLAY_MAX_DURATION_MS, ARENA_DEFAULT_DECISION_STEP_DT_MS);
const DEFAULT_EVAL_DURATION_MS = 2048; // ~2.0 s per eval episode (128 decisions @ 16 ms)
const DEFAULT_TRAIN_EPISODE_DURATION_MS = 8192; // ~8.2 s cap (512 decisions @ 16 ms)

let atomicWriteSeq = 0;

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

function atomicWriteFile(filePath, data, encoding = null) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteSeq += 1;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${atomicWriteSeq}.tmp`;
  if (encoding) {
    fs.writeFileSync(tmpPath, data, encoding);
  } else {
    fs.writeFileSync(tmpPath, data);
  }
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteJson(filePath, obj) {
  atomicWriteFile(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function roundScaled(v, scale = 1e4) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * scale) / scale : 0;
}

function createInitialPolicy(inDim, rand) {
  const hDim = POLICY_HIDDEN_DIM;
  const outDim = POLICY_OUT_DIM;

  const w1 = new Float32Array(hDim * inDim);
  const b1 = new Float32Array(hDim);
  const w2 = new Float32Array(outDim * hDim);
  const b2 = new Float32Array(outDim);

  // Clean small Gaussian init (sigma=0.05); no hand-engineered steering/drift/boost priors.
  for (let i = 0; i < w1.length; i += 1) w1[i] = gaussianRng(rand) * 0.05;
  for (let i = 0; i < w2.length; i += 1) w2[i] = gaussianRng(rand) * 0.05;

  // Mild forward throttle / anti-reverse bias only
  b2[0] = 0.5;
  b2[1] = -0.5;

  return { inDim, hDim, outDim, w1, b1, w2, b2 };
}

function clonePolicy(p) {
  return {
    inDim: p.inDim,
    hDim: p.hDim,
    outDim: p.outDim,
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
  const { inDim, hDim, outDim, w1, b1, w2, b2 } = policy;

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

function extractObsArray(raw) {
  const arr =
    raw && typeof raw === "object" && !(raw instanceof Float32Array) && !(raw instanceof Uint8Array)
      ? raw.obs
      : raw;
  return arr;
}

function makeReplayQueries(_engine, staticGeometry) {
  return createSandboxWorldQueryEngine(staticGeometry);
}

function packCompactReplayFrame(frame, mask) {
  const pos = Array.isArray(frame.position) ? frame.position : [0, 0, 0];
  const q = Array.isArray(frame.orientation) ? frame.orientation : [1, 0, 0, 0];
  const vel = Array.isArray(frame.velocity) ? frame.velocity : [0, 0, 0];
  return [
    Math.round(Number(frame.timeMs) || 0),
    roundScaled(pos[0], 1e4),
    roundScaled(pos[1], 1e4),
    roundScaled(pos[2], 1e4),
    roundScaled(q[0], 1e5),
    roundScaled(q[1], 1e5),
    roundScaled(q[2], 1e5),
    roundScaled(q[3], 1e5),
    roundScaled(vel[0], 1e4),
    roundScaled(vel[1], 1e4),
    roundScaled(vel[2], 1e4),
    roundScaled(frame.speedKmh, 1e2),
    (Number(mask) | 0) & ARENA_CONTROL_BITS.MASK,
    roundScaled(frame.driftGauge, 1e4),
    Number(frame.nitroSlots) || 0,
    frame.boostActive ? 1 : 0,
    frame.miniBoostReady ? 1 : 0,
    frame.dualBoostReady ? 1 : 0,
    roundScaled(frame.exceedGauge, 1e4),
    frame.exceedActive ? 1 : 0,
    frame.drifting ? 1 : 0,
    frame.grounded ? 1 : 0,
    Number(frame.lap) || 0,
    roundScaled(frame.lapProgress, 1e3),
  ];
}

function recordDeterministicReplay({
  replayHandle,
  replaySampler,
  replaySubscribe,
  policy,
  hBuf,
  maxSteps,
  runId,
  team,
  trackId,
  kartId,
  samplerPreset,
  replaysDir,
}) {
  const { engine, staticGeometry, startPose, trackFromPack } = replayHandle;
  const queries = makeReplayQueries(engine, staticGeometry);
  const decisionStepDtMs = ARENA_DEFAULT_DECISION_STEP_DT_MS;
  const decisionStride = computeArenaDecisionStride(decisionStepDtMs, ARENA_PHYSICS_STEP_DT_MS);
  const decisionLimit = Math.max(
    2,
    Math.min(
      Number(maxSteps) || arenaDurationMsToSteps(DEFAULT_TRAIN_EPISODE_DURATION_MS, decisionStepDtMs),
      REPLAY_MAX_STEPS_CAP
    )
  );
  const physicsLimit = decisionLimit * decisionStride;

  const initFrame = engine.reset(
    resolveArenaCarResetOptions({
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      startPose,
      fromByoaPack: Boolean(trackFromPack),
      standingStart: true,
    })
  );
  let curFrame = { ...initFrame, timeMs: 0, stepDtMs: decisionStepDtMs };

  const rawFrames = [curFrame];
  const rawMasks = [0];
  const compactFrames = [packCompactReplayFrame(curFrame, 0)];
  let maxSpeedKmh = Number(curFrame.speedKmh) || 0;
  let finished = Boolean(curFrame.finished);
  let finishTimeMs = finished ? 0 : null;
  let heldMask = 0;

  const sub = replaySubscribe || {};
  for (let s = 0; s < physicsLimit; s += 1) {
    if (s % decisionStride === 0) {
      const dyn = typeof engine.getDynamicWorld === "function"
        ? engine.getDynamicWorld({
            includeObstacleTriangles: Boolean(sub.dynamicObstacleTriangles),
            includeMovableSurfaces: sub.movableSurfaces !== false,
            includeEventZones: sub.eventZones !== false,
            opponents: [],
          })
        : null;
      if (dyn && typeof queries.setDynamicWorld === "function") queries.setDynamicWorld(dyn);
      const obs = extractObsArray(replaySampler.sample(curFrame, queries, [], dyn));
      heldMask = forwardPolicyMask(policy, obs, hBuf);
    }
    const nextFrame = engine.step(ARENA_PHYSICS_STEP_DT_MS, heldMask);
    const simTimeMs = (s + 1) * ARENA_PHYSICS_STEP_DT_MS;
    const stamped = { ...nextFrame, timeMs: simTimeMs, stepDtMs: decisionStepDtMs };

    rawFrames.push(stamped);
    rawMasks.push(heldMask);
    compactFrames.push(packCompactReplayFrame(stamped, heldMask));

    const spd = Number(stamped.speedKmh) || 0;
    if (spd > maxSpeedKmh) maxSpeedKmh = spd;

    if (stamped.finished) {
      finished = true;
      finishTimeMs = simTimeMs;
      break;
    }

    let near = null;
    try {
      near = queries.queryCourseNearest(stamped.position);
    } catch {
      near = null;
    }
    const outOfBounds =
      stamped.position[2] < -5.0 || (near && Number.isFinite(near.distance) && near.distance > 35.0);
    if (outOfBounds && s >= decisionStride) {
      break;
    }
    curFrame = stamped;
  }

  const trackTransform = replayHandle && replayHandle.transform ? { ...replayHandle.transform } : null;
  const ghostRecord = buildGhostRecordFromFrames({
    trackId,
    kartId,
    driverId: "demo_driver",
    physicsBackend: ARENA_ENGINE_IDS.PRIMARY,
    frames: rawFrames,
    masks: rawMasks,
    stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
    riderName: team,
    trackTransform,
    standingStart: Boolean(trackFromPack),
  });
  const ksvEncoded = exportRaceToKsv([ghostRecord], {
    trackId,
    trackTransform,
    title: `ReKart Arena ${runId}`,
    description: `team=${team} sampler=${samplerPreset}`,
    playerNames: [team],
  });

  const createdAt = new Date().toISOString();
  const durationMs = compactFrames.length > 0 ? compactFrames[compactFrames.length - 1][0] : 0;
  const isWebTrack = hasNonIdentityTrackTransform(trackTransform);
  const baseReplay = {
    schema: ARENA_REPLAY_SCHEMA,
    runId,
    mode: "tt",
    source: "training",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: "",
    trackId,
    laps: 2,
    kartId,
    timingMode: "fixed",
    stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
    sampleRateHz: Number((1000 / ARENA_PHYSICS_STEP_DT_MS).toFixed(4)),
    durationMs,
    createdAt,
    coordinateSpace: isWebTrack ? "web-track" : "raw-ksv",
    coordinateFrame: isWebTrack && trackTransform.mirrorX ? "web-mirrored" : "native",
    transform: trackTransform,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars: [
      {
        carIndex: 0,
        slot: 0,
        label: team,
        team,
        kartId,
        finishMs: finishTimeMs,
        finishTimeMs,
        finished,
        maxSpeedKmh: roundScaled(maxSpeedKmh, 1e2),
        frames: compactFrames,
      },
    ],
    meta: {
      standingStart: Boolean(trackFromPack),
    },
  };

  fs.mkdirSync(replaysDir, { recursive: true });
  for (const replayId of ["best", "latest"]) {
    const ksvxBin = encodeKsvxBinary({
      ...baseReplay,
      replayId,
    });
    atomicWriteFile(
      path.join(replaysDir, `${replayId}.ksvx`),
      Buffer.from(ksvxBin.buffer, ksvxBin.byteOffset, ksvxBin.byteLength)
    );
    atomicWriteFile(path.join(replaysDir, `${replayId}.ksv`), ksvEncoded.bytes);
  }

  return {
    replaysDir,
    bestReplayId: "best",
    latestReplayId: "latest",
    frameCount: compactFrames.length,
    ksvBytes: ksvEncoded.bytes.byteLength,
  };
}

function exportSubmission({ submissionDir, team, kartId, policy, samplerPath, obsDim }) {
  fs.mkdirSync(submissionDir, { recursive: true });
  const obsBytes = obsDim * 4;
  const onnxBytes = buildMinimalValidOnnxLinearModel({
    inDim: obsDim,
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
  const outSamplerPath = path.join(submissionDir, "sampler.mjs");
  const manifestPath = path.join(submissionDir, "manifest.json");

  fs.writeFileSync(modelPath, onnxBytes);
  fs.copyFileSync(samplerPath, outSamplerPath);

  const manifest = {
    schema: ARENA_SUBMISSION_SCHEMA,
    team,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId,
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: "official_default",
    sampler: {
      path: "sampler.mjs",
      format: "mjs",
    },
    model: {
      path: "model.onnx",
      opset: 17,
    },
    obsBytes,
    hiddenStateBytes: 0,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return {
    submissionDir,
    modelPath,
    samplerPath: outSamplerPath,
    manifestPath,
    modelBytes: onnxBytes.byteLength,
    obsDim,
    obsBytes,
  };
}

function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runStarterTraining(options = {}) {
  const team = sanitizeSlug(options.team || "starter-team");
  const numEnvs = Math.max(2, Math.min(32, Math.trunc(Number(options.envs) || 4)));
  const defaultEvalSteps = arenaDurationMsToSteps(DEFAULT_EVAL_DURATION_MS, ARENA_STEP_DT_MS);
  const evalSteps = Math.max(16, Math.min(1024, Math.trunc(Number(options.evalSteps) || defaultEvalSteps)));
  const stepsPerIter = numEnvs * evalSteps;
  const rawTargetSteps = Math.max(stepsPerIter, Math.trunc(Number(options.steps) || 4096));
  const totalIterations = Math.max(1, Math.ceil(rawTargetSteps / stepsPerIter));
  const targetSteps = totalIterations * stepsPerIter;
  const maxSteps = Math.max(evalSteps + 32, arenaDurationMsToSteps(DEFAULT_TRAIN_EPISODE_DURATION_MS, ARENA_STEP_DT_MS));
  const seed = Number.isFinite(Number(options.seed)) ? Math.trunc(Number(options.seed)) : 42;
  const stepDelayMs = Math.max(0, Math.min(5000, Math.trunc(Number(options.stepDelayMs) || 0)));
  const kartId = String(options.kartId || "demo_kart").trim() || "demo_kart";
  const packDir = options.packDir ? path.resolve(options.packDir) : null;
  const trackId = options.trackId ? String(options.trackId).trim() : null;
  const requestedSampler =
    String(options.sampler || options.samplerPath || "minimal_state").trim() || "minimal_state";
  const runsDir = path.resolve(options.runsDir || path.join(process.cwd(), ".rekart-arena-runs"));
  const runId = sanitizeSlug(options.runId || createDefaultRunId(team));
  const runDir = path.join(runsDir, runId);
  const submissionDir = path.join(runDir, "submission");
  const replaysDir = path.join(runDir, "replays");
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
    samplerPreset: requestedSampler,
    samplerPath: null,
    obsDim: null,
    obsBytes: 0,
    latestReplayId: null,
    bestReplayId: null,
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
  let replayHandle = null;
  let replaySampler = null;
  let replaySubscribe = null;
  const rand = createRng(seed);
  const hBuf = new Float32Array(POLICY_HIDDEN_DIM);

  async function ensureReplayRunner(samplerSpec) {
    if (!replayHandle) {
      replayHandle = await createLiveArenaTestEngine({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        kartId,
        packDir,
        trackId,
        stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
      });
      replaySampler = await loadSamplerModule(samplerSpec.samplerPath);
      replaySubscribe = normalizePrecomputeResult(
        replaySampler.precompute(replayHandle.staticGeometry)
      ).subscribe;
    }
  }

  try {
    const samplerSpec = resolveSamplerSpec(requestedSampler, "minimal_state");
    vec = await createArenaVecEnv({
      numEnvs,
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      kartId,
      packDir,
      trackId,
      samplerPath: samplerSpec.samplerPath,
      maxSteps,
    });

    const obsDim = vec.obsDim;
    const obsBytes = obsDim * 4;
    let bestPolicy = createInitialPolicy(obsDim, rand);
    let bestReward = -Infinity;
    let bestPolicyVersion = 0;
    let recordedBestVersion = -1;
    let lastReplayWriteMs = -Infinity;
    let lastReplayInfo = null;

    statusObj.trackId = vec.trackId;
    statusObj.samplerPreset = samplerSpec.preset;
    statusObj.samplerPath = samplerSpec.samplerPath;
    statusObj.obsDim = obsDim;
    statusObj.obsBytes = obsBytes;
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
        bestPolicyVersion += 1;

        const nowPerf = performance.now();
        if (nowPerf - lastReplayWriteMs >= REPLAY_THROTTLE_MS) {
          await ensureReplayRunner(samplerSpec);
          lastReplayInfo = recordDeterministicReplay({
            replayHandle,
            replaySampler,
            replaySubscribe,
            policy: bestPolicy,
            hBuf,
            maxSteps,
            runId,
            team,
            trackId: vec.trackId,
            kartId,
            samplerPreset: samplerSpec.preset,
            replaysDir,
          });
          lastReplayWriteMs = performance.now();
          recordedBestVersion = bestPolicyVersion;
          statusObj.bestReplayId = lastReplayInfo.bestReplayId;
          statusObj.latestReplayId = lastReplayInfo.latestReplayId;
        }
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

    // Guarantee final best & latest replays are recorded for the exported policy.
    if (recordedBestVersion !== bestPolicyVersion || !statusObj.bestReplayId) {
      await ensureReplayRunner(samplerSpec);
      lastReplayInfo = recordDeterministicReplay({
        replayHandle,
        replaySampler,
        replaySubscribe,
        policy: bestPolicy,
        hBuf,
        maxSteps,
        runId,
        team,
        trackId: vec.trackId,
        kartId,
        samplerPreset: samplerSpec.preset,
        replaysDir,
      });
      statusObj.bestReplayId = lastReplayInfo.bestReplayId;
      statusObj.latestReplayId = lastReplayInfo.latestReplayId;
    }

    const exported = exportSubmission({
      submissionDir,
      team,
      kartId,
      policy: bestPolicy,
      samplerPath: samplerSpec.samplerPath,
      obsDim,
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
      replays: lastReplayInfo,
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
    if (replayHandle && replayHandle.engine) {
      replayHandle.engine.dispose();
    }
    if (vec) {
      vec.dispose();
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    team: null,
    steps: null,
    envs: null,
    evalSteps: null,
    seed: 42,
    packDir: null,
    trackId: null,
    kartId: null,
    sampler: null,
    runsDir: null,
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
    else if (a === "--sampler" && argv[i + 1]) opts.sampler = argv[++i];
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
  --team <slug>           Team slug for exported manifest.json (default: config or starter-team)
  --sampler <preset|path> Sampler preset (minimal_state, lidar_1d, waypoints_ego, grid_2d)
                          or custom .mjs sampler path (default: config or minimal_state)
  --steps <N>             Target total environment steps (default: config or 4096)
  --envs <N>              Parallel rekart_phys.wasm environments (default: config or 4)
  --eval-steps <N>        Steps per evaluation rollout per iteration (default: ${arenaDurationMsToSteps(DEFAULT_EVAL_DURATION_MS, ARENA_STEP_DT_MS)}; minimal workflow scaffold)
  --pack <dir>            Optional verified BYOA AssetPack cache directory
  --track <id>            Optional track ID inside BYOA pack
  --kart-id <id>          Kart ID (default: config or demo_kart)
  --runs-dir <dir>        Output runs directory read by dashboard (default: config or ./.rekart-arena-runs)
  --run-id <id>           Explicit run ID folder name
  --seed <N>              Deterministic PRNG seed (default: 42)
  --step-delay-ms <ms>    Optional delay between iterations (default: 0)
  --json                  Print final structured JSON summary

Environment & Local Config (CLI > Env > .rekart-arena.local.json > Auto):
  REKART_ARENA_PACK_DIR   Default BYOA physics pack directory
  .rekart-arena.local.json Persisted packDir, runsDir & defaults.{team,trackId,kartId,sampler,envs,steps}`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const resolvedEnv = resolveLocalEnvironment({
    cli: {
      packDir: opts.packDir,
      runsDir: opts.runsDir,
    },
  });
  const effectivePackDir = resolvedEnv.packDir;
  const effectiveRunsDir = resolvedEnv.runsDir;
  const d = resolvedEnv.defaults;
  const effectiveOpts = {
    ...opts,
    packDir: effectivePackDir,
    runsDir: effectiveRunsDir,
    team: opts.team || d.team,
    steps: opts.steps ?? d.steps,
    envs: opts.envs ?? d.envs,
    kartId: opts.kartId || d.kartId,
    sampler: opts.sampler || d.sampler,
    trackId: opts.trackId || (d.trackId || null),
  };

  if (!opts.json) {
    console.log(`[train] ${formatResolvedPathsLog(resolvedEnv)}`);
    for (const w of resolvedEnv.warnings) {
      console.warn(`[train] WARN: ${w}`);
    }
  }

  const res = await runStarterTraining({
    ...effectiveOpts,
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
        `sampler=${res.status.samplerPreset} obsDim=${res.status.obsDim} ` +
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
