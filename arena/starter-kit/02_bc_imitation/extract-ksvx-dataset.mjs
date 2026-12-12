#!/usr/bin/env node
/**
 * ReKart Arena Starter Template 02 — Zero-Dependency `.ksvx` Dataset Extractor & JS BC Trainer
 *
 * Closes the beginner Behavioral Cloning loop directly from verified `.ksvx` replays
 * (e.g. `arena/verify-physics/golden/village_R01.ksvx` or the full 10-track golden suite):
 *
 *   1. Extract a standard `.npz` dataset (`obs.npy` [N, D] float32 + `action_masks.npy` [N] uint8
 *      + `track_indices.npy` [N] int32) ready for PyTorch (`bc_train_and_export.py --data`):
 *        - With `--pack <byoa-dir>`: replays `.ksvx` on live `rekart_phys.wasm` and evaluates ANY
 *          `--sampler <path.mjs>` (`precompute` + `sample`), guaranteeing 0-skew exact features.
 *        - Without `--pack`: builds centerline `routeSections` & `PublicFrameState` directly from
 *          `.ksvx` frames and runs `02_bc_imitation/sampler.mjs` (zero BYOA assets required).
 *
 *   2. Optional zero-PyTorch local BC training (`--train-out <submission-dir>`):
 *        Trains a 2-layer MLP (`obsDim -> hiddenDim -> 7`, ReLU, BCEWithLogits + Adam) in pure
 *        Node.js and exports a compliant `manifest.json` + `sampler.mjs` + `model.onnx` (Opset 17)
 *        ready for `rekart-arena verify` and `rekart-arena replay`.
 *
 * Zero external npm dependencies; Node.js built-ins + local repo ESM modules only.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
} from "../../../WebClient/public/engine/arena-engine-adapter.js";
import {
  createSandboxWorldQueryEngine,
  normalizePrecomputeResult,
} from "../../../WebClient/public/engine/arena-world-geometry.js";
import { zipSync } from "../../../WebClient/public/vendor/fflate.js";
import { buildMinimalValidOnnxLinearModel } from "../../cli/onnx-static-audit.mjs";
import { ARENA_SUBMISSION_SCHEMA } from "../../cli/submission-spec.mjs";
import {
  orientationWxyzToBasis,
  rolloutEngineFromKsvx,
} from "../../verify-physics/compare-ksvx.mjs";
import { parseKsvxText } from "../../verify-physics/ksvx-codec.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_BC_SAMPLER_PATH = path.join(__dirname, "sampler.mjs");
export const DEFAULT_GOLDEN_KSVX_DIR = path.resolve(__dirname, "..", "..", "verify-physics", "golden");

const ACTION_BITS = 7;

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

function sanitizeSlug(raw, fallback = "bc-starter-team") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function resolveContainedManifestFile(baseDir, relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new Error(`Invalid manifest entry file path: ${JSON.stringify(relPath)}`);
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path traversal rejected (absolute path in manifest): ${relPath}`);
  }
  const root = path.resolve(baseDir);
  const full = path.resolve(root, relPath);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected in manifest: ${relPath}`);
  }
  return full;
}

/**
 * Resolve one or more `.ksvx` file paths, directories, or golden `manifest.json` files.
 */
export function collectKsvxPaths(inputs) {
  const list = Array.isArray(inputs) ? inputs : inputs ? [inputs] : [];
  const out = [];
  const seen = new Set();

  const pushFile = (p) => {
    const abs = path.resolve(p);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  };

  for (const raw of list) {
    if (!raw) continue;
    const resolved = path.resolve(String(raw));
    if (!fs.existsSync(resolved)) {
      throw new Error(`KSVX path not found: ${resolved}`);
    }
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      const manifestPath = path.join(resolved, "manifest.json");
      if (fs.existsSync(manifestPath)) {
        const man = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (Array.isArray(man.replays) && man.replays.length > 0) {
          for (const entry of man.replays) {
            pushFile(resolveContainedManifestFile(resolved, entry && entry.file));
          }
          continue;
        }
      }
      const files = fs
        .readdirSync(resolved)
        .filter((f) => f.endsWith(".ksvx"))
        .sort();
      for (const f of files) {
        pushFile(path.join(resolved, f));
      }
    } else if (resolved.endsWith(".json")) {
      const man = JSON.parse(fs.readFileSync(resolved, "utf8"));
      if (Array.isArray(man.replays) && man.replays.length > 0) {
        const baseDir = path.dirname(resolved);
        for (const entry of man.replays) {
          pushFile(resolveContainedManifestFile(baseDir, entry && entry.file));
        }
      } else {
        pushFile(resolved);
      }
    } else {
      pushFile(resolved);
    }
  }

  return out;
}

function normalizeQuatWxyz(q) {
  const w = Number(q && q[0]) || 0;
  const x = Number(q && q[1]) || 0;
  const y = Number(q && q[2]) || 0;
  const z = Number(q && q[3]) || 0;
  const len = Math.hypot(w, x, y, z);
  if (len <= 1e-12) return [1, 0, 0, 0];
  return [w / len, x / len, y / len, z / len];
}

/**
 * Estimate body-frame angular velocity (rad/s) matching `rekart_phys` `snapshot.angularVelocity`:
 *   dq_body = conj(qPrev) * qCur
 */
function estimateBodyAngularVelocity(qPrevRaw, qCurRaw, dtSec) {
  if (!qPrevRaw || !qCurRaw || !(dtSec > 1e-6)) return [0, 0, 0];
  const [w0, x0, y0, z0] = normalizeQuatWxyz(qPrevRaw);
  let [w1, x1, y1, z1] = normalizeQuatWxyz(qCurRaw);
  if (w0 * w1 + x0 * x1 + y0 * y1 + z0 * z1 < 0) {
    w1 = -w1;
    x1 = -x1;
    y1 = -y1;
    z1 = -z1;
  }
  // dq_body = conj(qPrev) * qCur = (w0, -x0, -y0, -z0) * (w1, x1, y1, z1)
  const dw = w0 * w1 + x0 * x1 + y0 * y1 + z0 * z1;
  const dx = w0 * x1 - x0 * w1 - y0 * z1 + z0 * y1;
  const dy = w0 * y1 + x0 * z1 - y0 * w1 - z0 * x1;
  const dz = w0 * z1 - x0 * y1 + y0 * x1 - z0 * w1;
  const sinHalf = Math.hypot(dx, dy, dz);
  if (sinHalf < 1e-9) return [0, 0, 0];
  const angle = 2 * Math.atan2(sinHalf, Math.max(-1, Math.min(1, dw)));
  const scale = angle / (sinHalf * dtSec);
  return [dx * scale, dy * scale, dz * scale];
}

function ksvxTupleToPublicFrameState(tuple, prevTuple, doc) {
  const pos = [tuple[1], tuple[2], tuple[3]];
  const ori = [tuple[4], tuple[5], tuple[6], tuple[7]];
  const vel = [tuple[8], tuple[9], tuple[10]];
  const basis = orientationWxyzToBasis(ori);
  const dtMs = prevTuple ? Math.max(1e-3, tuple[0] - prevTuple[0]) : Number(doc.stepDtMs) || ARENA_STEP_DT_MS;
  const angVel = prevTuple
    ? estimateBodyAngularVelocity([prevTuple[4], prevTuple[5], prevTuple[6], prevTuple[7]], ori, dtMs / 1000)
    : [0, 0, 0];
  const fwdSpeed = vel[0] * basis.forward[0] + vel[1] * basis.forward[1] + vel[2] * basis.forward[2];
  const latSpeed = vel[0] * basis.right[0] + vel[1] * basis.right[1] + vel[2] * basis.right[2];
  return {
    engineId: doc.engineId || ARENA_ENGINE_IDS.PRIMARY,
    stepDtMs: dtMs,
    timeMs: tuple[0],
    position: pos,
    orientation: basis.orientation,
    velocity: vel,
    angularVelocity: angVel,
    forward: basis.forward,
    right: basis.right,
    up: basis.up,
    forwardSpeed: fwdSpeed,
    lateralSpeed: latSpeed,
    speedKmh: tuple[11],
    grounded: Boolean(tuple[21]),
    drifting: Boolean(tuple[20]),
    driftSlipActive: Boolean(tuple[20]),
    driftGauge: tuple[13],
    nitroSlots: tuple[14],
    boostActive: Boolean(tuple[15]),
    miniBoostReady: Boolean(tuple[16]),
    dualBoostActive: Boolean(tuple[17]),
    exceedGauge: tuple[18],
    exceedActive: Boolean(tuple[19]),
    lap: tuple[22],
    lapProgress: tuple[23],
    finished: false,
  };
}

function buildRouteGeometryFromKsvxCar(trackId, frames) {
  const pts = [];
  let last = null;
  for (let i = 0; i < frames.length; i += 1) {
    const p = [frames[i][1], frames[i][2], frames[i][3]];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) >= 0.5) {
      pts.push(p);
      last = p;
    }
  }
  if (pts.length >= 3) {
    const first = pts[0];
    const end = pts[pts.length - 1];
    const endDist = Math.hypot(end[0] - first[0], end[1] - first[1], end[2] - first[2]);
    if (endDist > 1.0 && endDist <= 25.0) {
      pts.push([first[0], first[1], first[2]]);
    }
  }
  return {
    id: trackId || "ksvx_track",
    routeSections: [
      {
        id: 0,
        next: [0],
        points: pts,
      },
    ],
  };
}

function extractFlatFloatObs(raw) {
  let payload = raw;
  if (
    payload &&
    typeof payload === "object" &&
    !(payload instanceof Float32Array) &&
    !(ArrayBuffer.isView(payload)) &&
    !Array.isArray(payload) &&
    payload.obs !== undefined
  ) {
    payload = payload.obs;
  }
  if (payload instanceof Float32Array) return payload;
  if (ArrayBuffer.isView(payload) || Array.isArray(payload)) {
    return Float32Array.from(payload);
  }
  throw new Error(
    "Sampler returned unsupported observation type for flat BC dataset (expected Float32Array or { obs: Float32Array })"
  );
}

/**
 * Extract causally aligned `(obs[i], action_masks[i])` pairs from `.ksvx` replays.
 * Target `action_masks[i]` is the 7-bit control mask applied at state `frames[i]` to produce `frames[i+1]`.
 */
export async function extractDatasetFromKsvx({
  ksvxPaths,
  packDir = null,
  samplerPath = DEFAULT_BC_SAMPLER_PATH,
  carIndex = 0,
} = {}) {
  const files = collectKsvxPaths(ksvxPaths);
  if (files.length === 0) {
    throw new Error("No .ksvx files provided");
  }
  const absSampler = path.resolve(samplerPath || DEFAULT_BC_SAMPLER_PATH);
  const samplerMod = await import(pathToFileURL(absSampler).href);
  if (typeof samplerMod.sample !== "function") {
    throw new Error(`Sampler module must export sample(frameState, queries): ${absSampler}`);
  }

  const obsChunks = [];
  const maskChunks = [];
  const trackIdxChunks = [];
  const trackSummaries = [];
  let obsDim = null;
  let totalSamples = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
    const filePath = files[fileIdx];
    const parsed = parseKsvxText(fs.readFileSync(filePath, "utf8"));
    if (!parsed.ok || !parsed.doc) {
      throw new Error(`Invalid .ksvx "${filePath}": ${(parsed.errors || []).join("; ")}`);
    }
    const doc = parsed.doc;
    const car = doc.cars[carIndex];
    if (!car || !Array.isArray(car.frames) || car.frames.length < 2) {
      throw new Error(`Car ${carIndex} in "${filePath}" has fewer than 2 frames`);
    }

    const sampleCount = car.frames.length - 1;
    const fileMasks = new Uint8Array(sampleCount);
    const fileTrackIds = new Int32Array(sampleCount);
    fileTrackIds.fill(fileIdx);
    const fileObsRows = new Array(sampleCount);
    let modeUsed = "ksvx-trajectory";

    if (packDir) {
      modeUsed = "byoa-exact-rollout";
      let queries = null;
      let sub = {};
      let precomputed = false;
      await rolloutEngineFromKsvx({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        referenceDoc: doc,
        referenceCar: car,
        byoaPackDir: packDir,
        onStep({ stepIndex, prevFrame, mask7Bit, engine, track }) {
          if (!precomputed) {
            const staticGeo = track.staticGeometry || {
              id: track.id || track.trackId,
              routeSections: track.routeSections || [],
            };
            queries = createSandboxWorldQueryEngine(staticGeo);
            if (typeof samplerMod.precompute === "function") {
              sub = normalizePrecomputeResult(
                samplerMod.precompute(staticGeo, engine.vehicleSpec || null)
              ).subscribe || {};
            }
            precomputed = true;
          }
          const dyn =
            typeof engine.getDynamicWorld === "function"
              ? engine.getDynamicWorld({
                  includeObstacleTriangles: Boolean(sub.dynamicObstacleTriangles),
                  includeMovableSurfaces: sub.movableSurfaces !== false,
                  includeEventZones: sub.eventZones !== false,
                  opponents: [],
                })
              : null;
          if (dyn && typeof queries.setDynamicWorld === "function") {
            queries.setDynamicWorld(dyn);
          }
          const row = extractFlatFloatObs(samplerMod.sample(prevFrame, queries, [], dyn));
          if (obsDim === null) obsDim = row.length;
          else if (row.length !== obsDim) {
            throw new Error(`Inconsistent obsDim across tracks: expected ${obsDim}, got ${row.length}`);
          }
          fileObsRows[stepIndex] = new Float32Array(row);
          fileMasks[stepIndex] = mask7Bit & ARENA_CONTROL_BITS.MASK;
        },
      });
    } else {
      const staticGeo = buildRouteGeometryFromKsvxCar(doc.trackId, car.frames);
      const queries = createSandboxWorldQueryEngine(staticGeo);
      if (typeof samplerMod.precompute === "function") {
        samplerMod.precompute(staticGeo, null);
      }
      for (let i = 0; i < sampleCount; i += 1) {
        const prevTuple = i > 0 ? car.frames[i - 1] : null;
        const curState = ksvxTupleToPublicFrameState(car.frames[i], prevTuple, doc);
        const row = extractFlatFloatObs(samplerMod.sample(curState, queries, [], null));
        if (obsDim === null) obsDim = row.length;
        else if (row.length !== obsDim) {
          throw new Error(`Inconsistent obsDim across tracks: expected ${obsDim}, got ${row.length}`);
        }
        fileObsRows[i] = new Float32Array(row);
        // Causal alignment: frames[i+1][12] is the 7-bit mask applied at state frames[i]
        fileMasks[i] = (Number(car.frames[i + 1][12]) | 0) & ARENA_CONTROL_BITS.MASK;
      }
    }

    const flat = new Float32Array(sampleCount * obsDim);
    for (let i = 0; i < sampleCount; i += 1) {
      flat.set(fileObsRows[i], i * obsDim);
    }
    obsChunks.push(flat);
    maskChunks.push(fileMasks);
    trackIdxChunks.push(fileTrackIds);
    totalSamples += sampleCount;
    trackSummaries.push({
      file: path.basename(filePath),
      trackId: doc.trackId,
      samples: sampleCount,
      stepDtMs: doc.stepDtMs,
      mode: modeUsed,
    });
  }

  const obs = new Float32Array(totalSamples * obsDim);
  const actionMasks = new Uint8Array(totalSamples);
  const trackIndices = new Int32Array(totalSamples);
  let sampleOff = 0;
  for (let c = 0; c < obsChunks.length; c += 1) {
    obs.set(obsChunks[c], sampleOff * obsDim);
    actionMasks.set(maskChunks[c], sampleOff);
    trackIndices.set(trackIdxChunks[c], sampleOff);
    sampleOff += maskChunks[c].length;
  }

  return {
    obs,
    obsDim,
    sampleCount: totalSamples,
    actionMasks,
    trackIndices,
    samplerPath: absSampler,
    tracks: trackSummaries,
  };
}

/**
 * Encode a typed array into a NumPy `.npy` v1.0 binary buffer.
 */
export function encodeNpyBuffer(typedArray, shape, descr) {
  const shapeTuple = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  let headerStr = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeTuple}, }`;
  const magicLen = 10; // 6 magic + 2 version + 2 header_len
  const rawLen = magicLen + headerStr.length + 1; // +1 for trailing '\n'
  const pad = (64 - (rawLen % 64)) % 64;
  headerStr = `${headerStr}${" ".repeat(pad)}\n`;
  const headerBytes = Buffer.from(headerStr, "ascii");
  const prefix = Buffer.alloc(magicLen);
  prefix[0] = 0x93;
  prefix.write("NUMPY", 1, "ascii");
  prefix[6] = 1; // major
  prefix[7] = 0; // minor
  prefix.writeUInt16LE(headerBytes.length, 8);
  const payload = Buffer.from(
    typedArray.buffer,
    typedArray.byteOffset,
    typedArray.byteLength
  );
  return Buffer.concat([prefix, headerBytes, payload]);
}

/**
 * Write a standard uncompressed `.npz` archive readable directly by `numpy.load()`.
 */
export function writeNpzDataset(outPath, { obs, obsDim, actionMasks, trackIndices }) {
  const n = actionMasks.length;
  const obsNpy = encodeNpyBuffer(obs, [n, obsDim], "<f4");
  const masksNpy = encodeNpyBuffer(actionMasks, [n], "|u1");
  const tracksNpy = encodeNpyBuffer(trackIndices, [n], "<i4");
  const zipped = zipSync(
    {
      "obs.npy": new Uint8Array(obsNpy.buffer, obsNpy.byteOffset, obsNpy.byteLength),
      "action_masks.npy": new Uint8Array(masksNpy.buffer, masksNpy.byteOffset, masksNpy.byteLength),
      "track_indices.npy": new Uint8Array(tracksNpy.buffer, tracksNpy.byteOffset, tracksNpy.byteLength),
    },
    { level: 0 }
  );
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, Buffer.from(zipped));
  return { outPath: absOut, bytes: zipped.byteLength, sampleCount: n, obsDim };
}

/**
 * Pure Node.js 2-layer MLP Behavioral Cloning trainer (ReLU + BCEWithLogits + Adam).
 * Produces weights directly compatible with `buildMinimalValidOnnxLinearModel` (Opset 17).
 */
export function trainJsBehavioralCloning({
  obs,
  obsDim,
  actionMasks,
  hiddenDim = 32,
  epochs = 30,
  batchSize = 64,
  lr = 5e-3,
  weightDecay = 1e-4,
  seed = 42,
} = {}) {
  const n = actionMasks ? actionMasks.length : 0;
  if (n < 1) throw new Error("Empty dataset for BC training");
  if (!Number.isInteger(obsDim) || obsDim < 1) {
    throw new Error(`Invalid obsDim (${obsDim}); expected integer >= 1`);
  }
  const numEpochs = Number(epochs);
  if (!Number.isInteger(numEpochs) || numEpochs < 1) {
    throw new Error(`Invalid epochs (${epochs}); expected integer >= 1`);
  }
  const bsCap = Number(batchSize);
  if (!Number.isInteger(bsCap) || bsCap < 1) {
    throw new Error(`Invalid batchSize (${batchSize}); expected integer >= 1`);
  }
  const learningRate = Number(lr);
  if (!Number.isFinite(learningRate) || learningRate <= 0) {
    throw new Error(`Invalid lr (${lr}); expected finite number > 0`);
  }
  const rawHidden = Number(hiddenDim);
  if (!Number.isInteger(rawHidden) || rawHidden < 1 || rawHidden > 256) {
    throw new Error(`Invalid hiddenDim (${hiddenDim}); expected integer in [1, 256]`);
  }
  const hDim = rawHidden;
  const outDim = ACTION_BITS;
  const rand = createRng(seed);

  const w1 = new Float32Array(hDim * obsDim);
  const b1 = new Float32Array(hDim);
  const w2 = new Float32Array(outDim * hDim);
  const b2 = new Float32Array(outDim);

  const s1 = Math.sqrt(2.0 / obsDim);
  const s2 = Math.sqrt(2.0 / hDim);
  for (let i = 0; i < w1.length; i += 1) w1[i] = gaussianRng(rand) * s1;
  for (let i = 0; i < w2.length; i += 1) w2[i] = gaussianRng(rand) * s2;

  // Initialize output bias to empirical log-odds for fast, stable convergence
  const bitCounts = new Float64Array(outDim);
  for (let i = 0; i < n; i += 1) {
    const m = actionMasks[i] & 0x7f;
    for (let o = 0; o < outDim; o += 1) {
      if ((m >> o) & 1) bitCounts[o] += 1;
    }
  }
  for (let o = 0; o < outDim; o += 1) {
    const p = Math.min(0.99, Math.max(0.01, bitCounts[o] / n));
    b2[o] = Math.log(p / (1 - p));
  }

  // Adam state buffers
  const params = [w1, b1, w2, b2];
  const grads = params.map((p) => new Float32Array(p.length));
  const m1 = params.map((p) => new Float32Array(p.length));
  const m2 = params.map((p) => new Float32Array(p.length));
  const [gw1, gb1, gw2, gb2] = grads;

  const indices = new Int32Array(n);
  for (let i = 0; i < n; i += 1) indices[i] = i;

  const hPre = new Float32Array(hDim);
  const hAct = new Float32Array(hDim);
  const dOut = new Float32Array(outDim);
  const dH = new Float32Array(hDim);

  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  let stepNum = 0;
  const history = [];

  for (let epoch = 1; epoch <= numEpochs; epoch += 1) {
    // Deterministic Fisher-Yates shuffle
    for (let i = n - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }

    let epochLoss = 0;
    let epochCorrect = 0;
    const totalBits = n * outDim;

    for (let start = 0; start < n; start += bsCap) {
      const end = Math.min(n, start + bsCap);
      const bs = end - start;
      gw1.fill(0);
      gb1.fill(0);
      gw2.fill(0);
      gb2.fill(0);

      for (let bi = start; bi < end; bi += 1) {
        const idx = indices[bi];
        const xOff = idx * obsDim;
        const mask = actionMasks[idx] & 0x7f;

        // Forward layer 1
        for (let j = 0; j < hDim; j += 1) {
          let acc = b1[j];
          const wRow = j * obsDim;
          for (let k = 0; k < obsDim; k += 1) {
            acc += w1[wRow + k] * obs[xOff + k];
          }
          hPre[j] = acc;
          hAct[j] = acc > 0 ? acc : 0;
        }

        // Forward layer 2 + BCEWithLogits loss & gradient
        for (let o = 0; o < outDim; o += 1) {
          let z = b2[o];
          const wRow = o * hDim;
          for (let j = 0; j < hDim; j += 1) {
            z += w2[wRow + j] * hAct[j];
          }
          const y = (mask >> o) & 1;
          // Numerically stable BCE: max(z, 0) - z * y + log(1 + exp(-|z|))
          const absZ = Math.abs(z);
          epochLoss += Math.max(z, 0) - z * y + Math.log1p(Math.exp(-absZ));
          if ((z > 0 ? 1 : 0) === y) epochCorrect += 1;

          const sig = z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
          dOut[o] = (sig - y) / (bs * outDim);
        }

        // Backward layer 2
        dH.fill(0);
        for (let o = 0; o < outDim; o += 1) {
          const g = dOut[o];
          gb2[o] += g;
          const wRow = o * hDim;
          for (let j = 0; j < hDim; j += 1) {
            gw2[wRow + j] += g * hAct[j];
            dH[j] += g * w2[wRow + j];
          }
        }

        // Backward layer 1 (ReLU)
        for (let j = 0; j < hDim; j += 1) {
          if (hPre[j] <= 0) continue;
          const g = dH[j];
          gb1[j] += g;
          const wRow = j * obsDim;
          for (let k = 0; k < obsDim; k += 1) {
            gw1[wRow + k] += g * obs[xOff + k];
          }
        }
      }

      // AdamW update
      stepNum += 1;
      const bc1 = 1 - Math.pow(beta1, stepNum);
      const bc2 = 1 - Math.pow(beta2, stepNum);
      for (let pIdx = 0; pIdx < params.length; pIdx += 1) {
        const p = params[pIdx];
        const g = grads[pIdx];
        const pm1 = m1[pIdx];
        const pm2 = m2[pIdx];
        const isWeight = pIdx === 0 || pIdx === 2;
        for (let i = 0; i < p.length; i += 1) {
          const gi = g[i];
          const mVal = beta1 * pm1[i] + (1 - beta1) * gi;
          const vVal = beta2 * pm2[i] + (1 - beta2) * gi * gi;
          pm1[i] = mVal;
          pm2[i] = vVal;
          const mHat = mVal / bc1;
          const vHat = vVal / bc2;
          const decay = isWeight ? learningRate * weightDecay * p[i] : 0;
          p[i] -= decay + (learningRate * mHat) / (Math.sqrt(vHat) + eps);
        }
      }
    }

    const avgLoss = epochLoss / totalBits;
    const bitAcc = (100 * epochCorrect) / totalBits;
    history.push({ epoch, bceLoss: Number(avgLoss.toFixed(5)), bitAccPct: Number(bitAcc.toFixed(2)) });
  }

  const last = history[history.length - 1];
  return {
    inDim: obsDim,
    hiddenDim: hDim,
    outDim,
    w1,
    b1,
    w2,
    b2,
    finalLoss: last.bceLoss,
    bitAccPct: last.bitAccPct,
    history,
  };
}

/**
 * Export a trained JS BC policy as a spec-compliant Arena submission directory.
 */
export function exportJsBcSubmission({
  outDir,
  team = "bc-starter-team",
  kartId = "demo_kart",
  samplerPath = DEFAULT_BC_SAMPLER_PATH,
  policy,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const onnxBytes = buildMinimalValidOnnxLinearModel({
    inDim: policy.inDim,
    hiddenDim: policy.hiddenDim,
    outDim: policy.outDim,
    opset: 17,
    weights: policy.w1,
    bias: policy.b1,
    weights2: policy.w2,
    bias2: policy.b2,
    producerName: "rekart-arena-bc-starter",
  });

  const modelPath = path.join(resolvedOut, "model.onnx");
  const outSamplerPath = path.join(resolvedOut, "sampler.mjs");
  const manifestPath = path.join(resolvedOut, "manifest.json");
  fs.writeFileSync(modelPath, onnxBytes);
  const absSamplerSrc = path.resolve(samplerPath);
  if (absSamplerSrc !== path.resolve(outSamplerPath)) {
    fs.copyFileSync(absSamplerSrc, outSamplerPath);
  }

  const manifest = {
    schema: ARENA_SUBMISSION_SCHEMA,
    team: sanitizeSlug(team),
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: String(kartId || "demo_kart").trim() || "demo_kart",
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
    obsBytes: policy.inDim * 4,
    hiddenStateBytes: 0,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    outDir: resolvedOut,
    modelPath,
    samplerPath: outSamplerPath,
    manifestPath,
    modelBytes: onnxBytes.byteLength,
    obsDim: policy.inDim,
    obsBytes: policy.inDim * 4,
    hiddenDim: policy.hiddenDim,
  };
}

function parseCliArgs(argv) {
  const opts = {
    ksvx: [],
    pack: "",
    sampler: DEFAULT_BC_SAMPLER_PATH,
    out: "",
    trainOut: "",
    team: "bc-starter-team",
    kartId: "demo_kart",
    hiddenDim: 32,
    epochs: 30,
    batchSize: 64,
    lr: 5e-3,
    seed: 42,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--ksvx" && argv[i + 1]) {
      for (const piece of argv[++i].split(",")) {
        if (piece.trim()) opts.ksvx.push(piece.trim());
      }
    } else if ((a === "--pack" || a === "--byoa-pack") && argv[i + 1]) opts.pack = argv[++i];
    else if (a === "--sampler" && argv[i + 1]) opts.sampler = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (a === "--train-out" && argv[i + 1]) opts.trainOut = argv[++i];
    else if (a === "--team" && argv[i + 1]) opts.team = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) opts.kartId = argv[++i];
    else if (a === "--hidden-dim" && argv[i + 1]) opts.hiddenDim = Number.parseInt(argv[++i], 10);
    else if (a === "--epochs" && argv[i + 1]) opts.epochs = Number.parseInt(argv[++i], 10);
    else if (a === "--batch-size" && argv[i + 1]) opts.batchSize = Number.parseInt(argv[++i], 10);
    else if (a === "--lr" && argv[i + 1]) opts.lr = Number(argv[++i]);
    else if (a === "--seed" && argv[i + 1]) opts.seed = Number.parseInt(argv[++i], 10);
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (opts.ksvx.length === 0 && !opts.out && !opts.trainOut)) {
    console.log(
      [
        "ReKart Arena — Zero-Dependency .ksvx Behavioral Cloning Dataset Extractor & Starter Trainer",
        "",
        "Usage:",
        "  # 1. Extract .npz dataset for local PyTorch from verified golden .ksvx replays:",
        "  node arena/starter-kit/02_bc_imitation/extract-ksvx-dataset.mjs \\",
        "    --ksvx arena/verify-physics/golden/village_R01.ksvx \\",
        "    [--pack ./.rekart-arena-cache] \\",
        "    [--sampler arena/starter-kit/02_bc_imitation/sampler.mjs] \\",
        "    --out ./village_bc.npz",
        "",
        "  # 2. Zero-PyTorch instant BC training + ONNX Opset 17 submission export:",
        "  node arena/starter-kit/02_bc_imitation/extract-ksvx-dataset.mjs \\",
        "    --ksvx arena/verify-physics/golden/village_R01.ksvx \\",
        "    [--pack ./.rekart-arena-cache] \\",
        "    --train-out ./my_bc_bot --team my-team --kart-id demo_kart --epochs 35",
        "",
        "Options:",
        "  --ksvx <path>         .ksvx file, directory, or golden manifest.json (repeatable; default: golden/village_R01.ksvx)",
        "  --pack <dir>          Optional local BYOA pack for 0-skew exact rekart_phys.wasm rollout extraction",
        "  --sampler <file.mjs>  Sampler module (default: arena/starter-kit/02_bc_imitation/sampler.mjs)",
        "  --out <file.npz>      Write uncompressed NumPy .npz dataset (obs, action_masks, track_indices)",
        "  --train-out <dir>     Train a 2-layer MLP in pure Node.js and export submission dir (model.onnx + sampler.mjs + manifest.json)",
        "  --team <slug>         Team slug for manifest.json (default: bc-starter-team)",
        "  --kart-id <id>        Kart ID for manifest.json (default: demo_kart)",
        "  --hidden-dim <n>      Hidden units for JS BC trainer (default: 32)",
        "  --epochs <n>          Training epochs for JS BC trainer (default: 30)",
        "  --batch-size <n>      Mini-batch size (default: 64)",
        "  --lr <float>          Adam learning rate (default: 0.005)",
        "  --seed <n>            Deterministic RNG seed (default: 42)",
        "  --json                Print structured JSON output",
      ].join("\n")
    );
    process.exit(opts.help ? 0 : 1);
  }

  const ksvxInputs =
    opts.ksvx.length > 0 ? opts.ksvx : [path.join(DEFAULT_GOLDEN_KSVX_DIR, "village_R01.ksvx")];
  if (!opts.out && !opts.trainOut) {
    throw new Error("Pass --out <dataset.npz> and/or --train-out <submission-dir>");
  }

  const dataset = await extractDatasetFromKsvx({
    ksvxPaths: ksvxInputs,
    packDir: opts.pack || null,
    samplerPath: opts.sampler,
  });

  const summary = {
    ok: true,
    sampleCount: dataset.sampleCount,
    obsDim: dataset.obsDim,
    tracks: dataset.tracks,
    npz: null,
    training: null,
    submission: null,
  };

  if (opts.out) {
    summary.npz = writeNpzDataset(opts.out, dataset);
  }

  if (opts.trainOut) {
    const policy = trainJsBehavioralCloning({
      obs: dataset.obs,
      obsDim: dataset.obsDim,
      actionMasks: dataset.actionMasks,
      hiddenDim: opts.hiddenDim,
      epochs: opts.epochs,
      batchSize: opts.batchSize,
      lr: opts.lr,
      seed: opts.seed,
    });
    const exported = exportJsBcSubmission({
      outDir: opts.trainOut,
      team: opts.team,
      kartId: opts.kartId,
      samplerPath: dataset.samplerPath,
      policy,
    });
    summary.training = {
      hiddenDim: policy.hiddenDim,
      epochs: opts.epochs,
      finalLoss: policy.finalLoss,
      bitAccPct: policy.bitAccPct,
    };
    summary.submission = exported;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    console.log(
      `[KSVX-BC] extracted ${summary.sampleCount} samples (obsDim=${summary.obsDim}) from ${summary.tracks.length} replay(s)`
    );
    if (summary.npz) {
      console.log(`[KSVX-BC] wrote dataset: ${summary.npz.outPath} (${summary.npz.bytes} B)`);
    }
    if (summary.training && summary.submission) {
      console.log(
        `[KSVX-BC] trained MLP (${summary.obsDim}->${summary.training.hiddenDim}->7, ${summary.training.epochs} epochs): bce_loss=${summary.training.finalLoss} bit_acc=${summary.training.bitAccPct}%`
      );
      console.log(
        `[KSVX-BC] exported submission: ${summary.submission.outDir} (${summary.submission.modelBytes} B ONNX)`
      );
      console.log(
        `[KSVX-BC] next: node arena/cli/rekart-arena.mjs verify ${summary.submission.outDir}`
      );
    }
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
