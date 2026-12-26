#!/usr/bin/env node
/*
 * ReKart Arena — Route A (AMD SEV-SNP Multi-Core CPU TEE) Comprehensive Unit,
 * Security, WASI, precompute.onnx, Concurrent Judge, and v8a/v5 Dogfood Suite.
 *
 * Zero external npm dependencies; runs directly with `node arena/cli/test-route-a-dogfood.mjs`.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARENA_LIMITS, ARENA_SUBMISSION_SCHEMA } from "./submission-spec.mjs";
import {
  auditOnnxModel,
  buildCustomOnnxModel,
  buildMinimalValidOnnxLinearModel,
  classifyOnnxModelIo,
  createSimpleOnnxRunner,
  float32ToFloat16Bits,
  parseOnnxModelProto,
} from "./onnx-static-audit.mjs";
import { logitsToActionMask7Bit, tryCreateOnnxRuntimeNodeRunner } from "./onnx-runtime-bridge.mjs";
import { createWasiSamplerHandle } from "./wasi-sampler-runtime.mjs";
import { prepareSubmissionDir } from "./rekart-arena-prepare.mjs";
import { packSubmissionZip, verifySubmission } from "./rekart-arena-verify.mjs";
import {
  buildSyntheticArenaTrack,
  runBattleMatch,
  runTimeTrialEvent,
} from "../judge/race-runner.mjs";
import { runFailFastTimeTrial } from "../judge/scheduler.mjs";
import { recordReplay } from "../dashboard/replay-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CI_TIMING_TOLERANCE = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1";
const DOGFOOD_STEP_TIMEOUT_MS = CI_TIMING_TOLERANCE ? 400 : 120;
const DOGFOOD_FIRST_STEP_TIMEOUT_MS = CI_TIMING_TOLERANCE ? 1200 : 300;

function makeDir(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (typeof content === "string") {
      fs.writeFileSync(dest, content, "utf8");
    } else if (content instanceof Uint8Array || Buffer.isBuffer(content)) {
      fs.writeFileSync(dest, content);
    } else {
      fs.writeFileSync(dest, JSON.stringify(content, null, 2), "utf8");
    }
  }
  return dir;
}

function makeManifest(overrides = {}) {
  return {
    schema: ARENA_SUBMISSION_SCHEMA,
    team: "dogfood-team",
    engineId: "rekart_phys",
    kartId: "demo_kart",
    stepDtMs: 16,
    speedTier: "official_default",
    sampler: { path: "sampler.mjs", format: "mjs" },
    model: { path: "model.onnx", opset: 17 },
    obsBytes: 64,
    hiddenStateBytes: 0,
    ...overrides,
  };
}

/**
 * Build a multi-input, multi-dtype ONNX policy model:
 *   Inputs:
 *     - bev:       uint8[1, 10, 48, 36]  (17,280 B native!)
 *     - fp16_feat: float16[1, 64]        (128 B)
 *     - idx:       int32[1, 8]           (32 B)
 *     - step_id:   int64[1, 4]           (32 B)
 *   Total native obsBytes = 17,472 B (would be 69,360 B if forced to FP32).
 *   Computes: ReduceMean(Cast(bev)->f32, [2,3]) -> [1,10] + Cast(fp16_feat) [1,64]
 *             + Cast(idx) [1,8] + Cast(step_id) [1,4] -> Concat [1,86] -> Gemm -> [1,7]
 */
function buildMultiDtypeOnnxModel() {
  const inDim = 10 + 64 + 8 + 4; // 86
  const outDim = 7;
  const w = new Float32Array(outDim * inDim);
  const b = new Float32Array([1.2, -1.0, -0.5, -0.5, -1.0, -0.2, -1.0]);
  w[0 * inDim + 0] = 0.01; // bev channel 0 influences UP
  w[2 * inDim + 10] = 0.5; // fp16_feat[0] influences LEFT
  w[3 * inDim + 74] = 0.25; // idx[0] influences RIGHT
  w[5 * inDim + 82] = 0.1; // step_id[0] influences CTRL

  return buildCustomOnnxModel({
    graphName: "multi_dtype_policy",
    opset: 17,
    inputs: [
      { name: "bev", dims: [1, 10, 48, 36], elemType: 2 }, // UINT8
      { name: "fp16_feat", dims: [1, 64], elemType: 10 }, // FLOAT16
      { name: "idx", dims: [1, 8], elemType: 6 }, // INT32
      { name: "step_id", dims: [1, 4], elemType: 7 }, // INT64
    ],
    outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
    initializers: [
      { name: "W_head", dims: [outDim, inDim], elemType: 1, values: w },
      { name: "B_head", dims: [outDim], elemType: 1, values: b },
      { name: "axes_23", dims: [2], elemType: 7, values: [2, 3] },
    ],
    nodes: [
      { name: "cast_bev", opType: "Cast", inputs: ["bev"], outputs: ["bev_f32"], attributes: [{ name: "to", type: "int", value: 1 }] },
      { name: "pool_bev", opType: "GlobalAveragePool", inputs: ["bev_f32"], outputs: ["bev_gap"] },
      { name: "flat_bev", opType: "Flatten", inputs: ["bev_gap"], outputs: ["bev_flat"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "cast_f16", opType: "Cast", inputs: ["fp16_feat"], outputs: ["f16_f32"], attributes: [{ name: "to", type: "int", value: 1 }] },
      { name: "cast_i32", opType: "Cast", inputs: ["idx"], outputs: ["i32_f32"], attributes: [{ name: "to", type: "int", value: 1 }] },
      { name: "cast_i64", opType: "Cast", inputs: ["step_id"], outputs: ["i64_f32"], attributes: [{ name: "to", type: "int", value: 1 }] },
      {
        name: "concat_all",
        opType: "Concat",
        inputs: ["bev_flat", "f16_f32", "i32_f32", "i64_f32"],
        outputs: ["fused"],
        attributes: [{ name: "axis", type: "int", value: 1 }],
      },
      {
        name: "head",
        opType: "Gemm",
        inputs: ["fused", "W_head", "B_head"],
        outputs: ["action_logits"],
        attributes: [{ name: "transB", type: "int", value: 1 }],
      },
    ],
  });
}

/**
 * Build a genuine ONNX 3D GRU model:
 *   obs [1, 16] + h_in [1, 1, 256] -> action_logits [1, 7] + h_out [1, 1, 256]
 */
function buildRealGruModel({ inputDim = 16, hiddenSize = 256 } = {}) {
  const wGru = new Float32Array(1 * 3 * hiddenSize * inputDim);
  const rGru = new Float32Array(1 * 3 * hiddenSize * hiddenSize);
  const bGru = new Float32Array(1 * 6 * hiddenSize);
  for (let i = 0; i < Math.min(hiddenSize, inputDim); i += 1) {
    // Non-zero candidate gate weights (n-gate starts at 2*hiddenSize)
    wGru[(2 * hiddenSize + i) * inputDim + i] = 0.5;
    rGru[(2 * hiddenSize + i) * hiddenSize + i] = 0.25;
  }
  const wHead = new Float32Array(7 * hiddenSize);
  const bHead = new Float32Array([1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0]);
  for (let r = 0; r < 7; r += 1) wHead[r * hiddenSize + r] = 1.0;

  return buildCustomOnnxModel({
    graphName: "gru_3d_policy",
    opset: 17,
    inputs: [
      { name: "obs", dims: [1, inputDim], elemType: 1 },
      { name: "h_in", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    outputs: [
      { name: "action_logits", dims: [1, 7], elemType: 1 },
      { name: "h_out", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    initializers: [
      { name: "axes_0", dims: [1], elemType: 7, values: [0] },
      { name: "W_gru", dims: [1, 3 * hiddenSize, inputDim], elemType: 1, values: wGru },
      { name: "R_gru", dims: [1, 3 * hiddenSize, hiddenSize], elemType: 1, values: rGru },
      { name: "B_gru", dims: [1, 6 * hiddenSize], elemType: 1, values: bGru },
      { name: "W_head", dims: [7, hiddenSize], elemType: 1, values: wHead },
      { name: "B_head", dims: [7], elemType: 1, values: bHead },
    ],
    nodes: [
      { name: "unsq_x", opType: "Unsqueeze", inputs: ["obs", "axes_0"], outputs: ["x_seq"] },
      {
        name: "gru0",
        opType: "GRU",
        inputs: ["x_seq", "W_gru", "R_gru", "B_gru", "", "h_in"],
        outputs: ["gru_y", "h_out"],
        attributes: [{ name: "hidden_size", type: "int", value: hiddenSize }],
      },
      { name: "flat_h", opType: "Flatten", inputs: ["h_out"], outputs: ["h_flat"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "head", opType: "Gemm", inputs: ["h_flat", "W_head", "B_head"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
    ],
  });
}

/**
 * Build a genuine ONNX dual-state LSTM model:
 *   obs [1, 12] + h_in [1, 1, 64] + c_in [1, 1, 64] -> action_logits [1, 7] + h_out [1, 1, 64] + c_out [1, 1, 64]
 */
function buildRealLstmModel({ inputDim = 12, hiddenSize = 64 } = {}) {
  const wLstm = new Float32Array(1 * 4 * hiddenSize * inputDim);
  const rLstm = new Float32Array(1 * 4 * hiddenSize * hiddenSize);
  const bLstm = new Float32Array(1 * 8 * hiddenSize);
  for (let i = 0; i < Math.min(hiddenSize, inputDim); i += 1) {
    // ONNX LSTM gate order: [i, o, f, c]
    wLstm[(3 * hiddenSize + i) * inputDim + i] = 0.6;
    bLstm[2 * hiddenSize + i] = 1.0; // forget gate bias
  }
  const wHead = new Float32Array(7 * hiddenSize);
  const bHead = new Float32Array([1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0]);
  for (let r = 0; r < 7; r += 1) wHead[r * hiddenSize + r] = 1.0;

  return buildCustomOnnxModel({
    graphName: "lstm_dual_state_policy",
    opset: 17,
    inputs: [
      { name: "obs", dims: [1, inputDim], elemType: 1 },
      { name: "h_in", dims: [1, 1, hiddenSize], elemType: 1 },
      { name: "c_in", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    outputs: [
      { name: "action_logits", dims: [1, 7], elemType: 1 },
      { name: "h_out", dims: [1, 1, hiddenSize], elemType: 1 },
      { name: "c_out", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    initializers: [
      { name: "axes_0", dims: [1], elemType: 7, values: [0] },
      { name: "W_lstm", dims: [1, 4 * hiddenSize, inputDim], elemType: 1, values: wLstm },
      { name: "R_lstm", dims: [1, 4 * hiddenSize, hiddenSize], elemType: 1, values: rLstm },
      { name: "B_lstm", dims: [1, 8 * hiddenSize], elemType: 1, values: bLstm },
      { name: "W_head", dims: [7, hiddenSize], elemType: 1, values: wHead },
      { name: "B_head", dims: [7], elemType: 1, values: bHead },
    ],
    nodes: [
      { name: "unsq_x", opType: "Unsqueeze", inputs: ["obs", "axes_0"], outputs: ["x_seq"] },
      {
        name: "lstm0",
        opType: "LSTM",
        inputs: ["x_seq", "W_lstm", "R_lstm", "B_lstm", "", "h_in", "c_in"],
        outputs: ["lstm_y", "h_out", "c_out"],
        attributes: [{ name: "hidden_size", type: "int", value: hiddenSize }],
      },
      { name: "flat_h", opType: "Flatten", inputs: ["h_out"], outputs: ["h_flat"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "head", opType: "Gemm", inputs: ["h_flat", "W_head", "B_head"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
    ],
  });
}

/**
 * Build a minimal v8a-shape ONNX model:
 *   Inputs:
 *     - img:  float32[1, 9, 32, 64]  (73,728 B — > old 64 KB cap, <= 256 KB Route A cap!)
 *     - ego:  float32[1, 47]         (188 B)
 *     - opp:  float32[1, 7, 6]       (168 B)
 *     - h_in: float32[1, 1, 256]     (1,024 B 3D GRU hidden state)
 *   Outputs:
 *     - action_logits: float32[1, 7]
 *     - h_out:         float32[1, 1, 256]
 */
function buildV8aDogfoodModel() {
  const hiddenSize = 256;
  const imgCh = 9;
  const convOut = 16;
  const egoDim = 47;
  const oppFlat = 42; // 7 * 6
  const fusedDim = convOut + egoDim + oppFlat; // 105

  const wConv = new Float32Array(convOut * imgCh * 3 * 3);
  for (let o = 0; o < convOut; o += 1) {
    wConv[(o * imgCh + (o % imgCh)) * 9 + 4] = 0.2;
  }
  const bConv = new Float32Array(convOut);
  const wGru = new Float32Array(1 * 3 * hiddenSize * fusedDim);
  const rGru = new Float32Array(1 * 3 * hiddenSize * hiddenSize);
  const bGru = new Float32Array(1 * 6 * hiddenSize);
  for (let i = 0; i < Math.min(hiddenSize, fusedDim); i += 1) {
    wGru[(2 * hiddenSize + i) * fusedDim + i] = 0.25;
  }
  const wHead = new Float32Array(7 * hiddenSize);
  const bHead = new Float32Array([1.5, -1.0, -0.2, -0.2, -1.0, -0.5, -1.0]);
  for (let r = 0; r < 7; r += 1) wHead[r * hiddenSize + r] = 0.4;

  return buildCustomOnnxModel({
    graphName: "v8a_dogfood_policy",
    opset: 17,
    inputs: [
      { name: "img", dims: [1, 9, 32, 64], elemType: 1 },
      { name: "ego", dims: [1, 47], elemType: 1 },
      { name: "opp", dims: [1, 7, 6], elemType: 1 },
      { name: "h_in", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    outputs: [
      { name: "action_logits", dims: [1, 7], elemType: 1 },
      { name: "h_out", dims: [1, 1, hiddenSize], elemType: 1 },
    ],
    initializers: [
      { name: "W_conv", dims: [convOut, imgCh, 3, 3], elemType: 1, values: wConv },
      { name: "B_conv", dims: [convOut], elemType: 1, values: bConv },
      { name: "axes_0", dims: [1], elemType: 7, values: [0] },
      { name: "W_gru", dims: [1, 3 * hiddenSize, fusedDim], elemType: 1, values: wGru },
      { name: "R_gru", dims: [1, 3 * hiddenSize, hiddenSize], elemType: 1, values: rGru },
      { name: "B_gru", dims: [1, 6 * hiddenSize], elemType: 1, values: bGru },
      { name: "W_head", dims: [7, hiddenSize], elemType: 1, values: wHead },
      { name: "B_head", dims: [7], elemType: 1, values: bHead },
    ],
    nodes: [
      {
        name: "stem_conv",
        opType: "Conv",
        inputs: ["img", "W_conv", "B_conv"],
        outputs: ["c0"],
        attributes: [
          { name: "kernel_shape", type: "ints", value: [3, 3] },
          { name: "strides", type: "ints", value: [4, 4] },
          { name: "pads", type: "ints", value: [1, 1, 1, 1] },
        ],
      },
      { name: "stem_relu", opType: "Relu", inputs: ["c0"], outputs: ["c0_act"] },
      { name: "stem_gap", opType: "GlobalAveragePool", inputs: ["c0_act"], outputs: ["c0_gap"] },
      { name: "flat_img", opType: "Flatten", inputs: ["c0_gap"], outputs: ["img_f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "flat_opp", opType: "Flatten", inputs: ["opp"], outputs: ["opp_f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "concat_in", opType: "Concat", inputs: ["img_f", "ego", "opp_f"], outputs: ["fused"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "unsq_f", opType: "Unsqueeze", inputs: ["fused", "axes_0"], outputs: ["fused_seq"] },
      {
        name: "gru_brain",
        opType: "GRU",
        inputs: ["fused_seq", "W_gru", "R_gru", "B_gru", "", "h_in"],
        outputs: ["gru_y", "h_out"],
        attributes: [{ name: "hidden_size", type: "int", value: hiddenSize }],
      },
      { name: "flat_h", opType: "Flatten", inputs: ["h_out"], outputs: ["h_flat"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "policy_head", opType: "Gemm", inputs: ["h_flat", "W_head", "B_head"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
    ],
  });
}

/**
 * Build a minimal v5 GlobalTrackEncoder precompute.onnx:
 *   Input:  track_tokens [1, 20, 64] (channel-first 1D track sequence)
 *   Output: global_emb   [1, 128, 64] (128D global track embedding per token)
 */
function buildV5PrecomputeModel() {
  const inCh = 20;
  const outCh = 128;
  const seqLen = 64;
  const w1 = new Float32Array(outCh * inCh * 3);
  for (let o = 0; o < outCh; o += 1) {
    w1[(o * inCh + (o % inCh)) * 3 + 1] = 0.5;
  }
  const b1 = new Float32Array(outCh).fill(0.05);

  return buildCustomOnnxModel({
    graphName: "v5_global_track_encoder",
    opset: 17,
    inputs: [{ name: "track_tokens", dims: [1, inCh, seqLen], elemType: 1 }],
    outputs: [{ name: "global_emb", dims: [1, outCh, seqLen], elemType: 1 }],
    initializers: [
      { name: "W_tenc", dims: [outCh, inCh, 3], elemType: 1, values: w1 },
      { name: "B_tenc", dims: [outCh], elemType: 1, values: b1 },
    ],
    nodes: [
      {
        name: "conv1d_track",
        opType: "Conv",
        inputs: ["track_tokens", "W_tenc", "B_tenc"],
        outputs: ["c1d"],
        attributes: [
          { name: "kernel_shape", type: "ints", value: [3] },
          { name: "strides", type: "ints", value: [1] },
          { name: "pads", type: "ints", value: [1, 1] },
        ],
      },
      { name: "act_track", opType: "Relu", inputs: ["c1d"], outputs: ["global_emb"] },
    ],
  });
}

/**
 * Build a minimal v5-shape policy ONNX model:
 *   Inputs:
 *     - bev:        uint8[1, 10, 48, 36]  (17,280 B native uint8!)
 *     - vec:        float32[1, 204]       (816 B)
 *     - global_ctx: float32[1, 384]       (1,536 B from 3 x 128D GlobalTrackEncoder slots)
 *   Output:
 *     - action_logits: float32[1, 7]
 */
function buildV5PolicyModel() {
  const bevCh = 10;
  const convOut = 16;
  const vecDim = 204;
  const globalDim = 384;
  const fusedDim = convOut + vecDim + globalDim; // 604

  const wConv = new Float32Array(convOut * bevCh * 3 * 3);
  for (let o = 0; o < convOut; o += 1) {
    wConv[(o * bevCh + (o % bevCh)) * 9 + 4] = 0.01;
  }
  const bConv = new Float32Array(convOut);
  const wHead = new Float32Array(7 * fusedDim);
  const bHead = new Float32Array([1.4, -1.0, -0.3, -0.3, -1.0, -0.4, -1.0]);
  for (let r = 0; r < 7; r += 1) {
    wHead[r * fusedDim + r] = 0.05;
    wHead[r * fusedDim + convOut + vecDim + r] = 0.2; // global_ctx affects logits
  }

  return buildCustomOnnxModel({
    graphName: "v5_dogfood_policy",
    opset: 17,
    inputs: [
      { name: "bev", dims: [1, bevCh, 48, 36], elemType: 2 }, // UINT8
      { name: "vec", dims: [1, vecDim], elemType: 1 },
      { name: "global_ctx", dims: [1, globalDim], elemType: 1 },
    ],
    outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
    initializers: [
      { name: "W_bev", dims: [convOut, bevCh, 3, 3], elemType: 1, values: wConv },
      { name: "B_bev", dims: [convOut], elemType: 1, values: bConv },
      { name: "W_head", dims: [7, fusedDim], elemType: 1, values: wHead },
      { name: "B_head", dims: [7], elemType: 1, values: bHead },
    ],
    nodes: [
      { name: "cast_bev", opType: "Cast", inputs: ["bev"], outputs: ["bev_f32"], attributes: [{ name: "to", type: "int", value: 1 }] },
      {
        name: "bev_conv",
        opType: "Conv",
        inputs: ["bev_f32", "W_bev", "B_bev"],
        outputs: ["bc0"],
        attributes: [
          { name: "kernel_shape", type: "ints", value: [3, 3] },
          { name: "strides", type: "ints", value: [4, 4] },
          { name: "pads", type: "ints", value: [1, 1, 1, 1] },
        ],
      },
      { name: "bev_relu", opType: "Relu", inputs: ["bc0"], outputs: ["bc0_act"] },
      { name: "bev_gap", opType: "GlobalAveragePool", inputs: ["bc0_act"], outputs: ["bc0_gap"] },
      { name: "bev_flat", opType: "Flatten", inputs: ["bc0_gap"], outputs: ["bev_f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "concat_v5", opType: "Concat", inputs: ["bev_f", "vec", "global_ctx"], outputs: ["fused"], attributes: [{ name: "axis", type: "int", value: 1 }] },
      { name: "head", opType: "Gemm", inputs: ["fused", "W_head", "B_head"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
    ],
  });
}

function compileWasiSamplerWithZig(tmpRoot) {
  let hasZig = false;
  try {
    execFileSync("zig", ["version"], { stdio: "ignore" });
    hasZig = true;
  } catch {
    hasZig = false;
  }
  if (!hasZig) return null;

  const cPath = path.join(tmpRoot, "wasi_sampler.c");
  const wasmPath = path.join(tmpRoot, "sampler.wasm");
  fs.writeFileSync(
    cPath,
    `
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

__attribute__((import_module("arena_env"), import_name("query_rays_batch")))
extern int32_t arena_query_rays_batch(
  const float* orig, const float* dir, float max_dist,
  int32_t count, int32_t flags, int32_t layer_mask, float* out5
);

__attribute__((import_module("arena_env"), import_name("query_course_nearest")))
extern int32_t arena_query_course_nearest(float px, float py, float pz, float* out9);

static int32_t g_world_bytes = 0;

__attribute__((export_name("arena_alloc")))
void* arena_alloc(uint32_t n) { return malloc(n); }

__attribute__((export_name("arena_free")))
void arena_free(void* p) { free(p); }

__attribute__((export_name("arena_precompute")))
int32_t arena_precompute(const uint8_t* world_ptr, uint32_t world_len, const uint8_t* veh_ptr, uint32_t veh_len) {
  // Verify WASI preopens:{} blocks host filesystem reads!
  FILE* fp = fopen("/etc/passwd", "r");
  if (fp != NULL) {
    fclose(fp);
    return -999;
  }
  // Verify WASI blocks raw fd_write(1, ...) stdout IPC forgery (must fail with EBADF!)
  const char probe[] = "FORGED_IPC";
  ssize_t wr = write(1, probe, sizeof(probe) - 1);
  if (wr > 0) {
    return -996;
  }
  // Verify RKW3 magic was delivered when world_len >= 4
  if (world_len >= 4) {
    if (world_ptr[0] != 'R' || world_ptr[1] != 'K' || world_ptr[2] != 'W' || world_ptr[3] != '3') {
      return -998;
    }
  }
  if (veh_len == 0 || veh_ptr == NULL) {
    return -997;
  }
  g_world_bytes = (int32_t)world_len;
  return 64;
}

__attribute__((export_name("arena_sample")))
int32_t arena_sample(
  const float* frame, uint32_t frame_bytes,
  const float* opps, uint32_t opp_count,
  float* out_buf, uint32_t out_cap
) {
  if (frame_bytes < 40 * 4 || out_cap < 16 * 4) return -1;
  float orig[3] = { frame[0], frame[1], frame[2] + 1.0f };
  float dir[3]  = { 0.0f, 0.0f, -1.0f };
  float hit5[5] = { -1.0f, 0.0f, 0.0f, 0.0f, 0.0f };
  int32_t hits = arena_query_rays_batch(orig, dir, 50.0f, 1, 0, 1, hit5);

  float course9[9] = { 0 };
  int32_t c_ok = arena_query_course_nearest(frame[0], frame[1], frame[2], course9);

  out_buf[0] = 1.0f;  // UP
  out_buf[1] = -1.0f; // DOWN
  out_buf[2] = -1.0f; // LEFT
  out_buf[3] = -1.0f; // RIGHT
  out_buf[4] = -1.0f; // SHIFT
  out_buf[5] = hits > 0 ? 1.0f : -1.0f; // CTRL reactive to ray hit
  out_buf[6] = -1.0f; // EXCEED_X
  out_buf[7] = hit5[0];
  out_buf[8] = c_ok ? course9[0] : -1.0f;
  out_buf[9] = frame[24] / 300.0f; // speedKmh
  out_buf[10] = (float)opp_count;
  out_buf[11] = opp_count > 0 ? opps[13] : 0.0f; // opponent halfExtents.x
  out_buf[12] = (float)g_world_bytes;
  out_buf[13] = frame[27]; // driftGaugeCommitted
  out_buf[14] = frame[28]; // driftGaugePending
  out_buf[15] = frame[37]; // flags bitmask
  return 16 * 4;
}
`,
    "utf8"
  );
  execFileSync(
    "zig",
    [
      "cc",
      "-target",
      "wasm32-wasi",
      "-Os",
      "-mexec-model=reactor",
      "-Wl,--export-memory",
      "-Wl,--strip-all",
      "-o",
      wasmPath,
      cPath,
    ],
    { stdio: "pipe" }
  );
  return fs.readFileSync(wasmPath);
}

/**
 * Zero-dependency fallback valid WASM binary for CI environments without `zig`.
 * Imports `arena_env.query_rays_batch`, exports `memory`, `arena_frame_ptr`,
 * `arena_opp_ptr`, `arena_out_ptr`, `arena_precompute`, and `arena_sample`.
 */
function buildFallbackWasiSamplerWasm() {
  const lebU = (v) => {
    const out = [];
    let n = v >>> 0;
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      out.push(b);
    } while (n !== 0);
    return out;
  };
  const lebS = (v) => {
    const out = [];
    let n = v | 0;
    let more = true;
    while (more) {
      let b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      out.push(b);
    }
    return out;
  };
  const f32Bytes = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    return Array.from(b);
  };
  const str = (s) => [...lebU(s.length), ...Array.from(Buffer.from(s, "utf8"))];
  const sec = (id, body) => [id, ...lebU(body.length), ...body];
  const vec = (items) => [...lebU(items.length), ...items.flat()];

  // Type section:
  // 0: (i32,i32,f32,i32,i32,i32,i32)->i32  (query_rays_batch)
  // 1: (i32,i32,i32,i32)->i32              (arena_precompute)
  // 2: (i32,i32,i32,i32,i32,i32)->i32      (arena_sample)
  // 3: ()->i32                             (ptr getters)
  const typeSec = sec(1, vec([
    [0x60, 7, 0x7f, 0x7f, 0x7d, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 0, 1, 0x7f],
  ]));
  // Import section: func 0 = arena_env.query_rays_batch (type 0)
  const importSec = sec(2, vec([
    [...str("arena_env"), ...str("query_rays_batch"), 0x00, 0],
  ]));
  // Function section:
  // func 1: arena_precompute (type 1)
  // func 2: arena_sample     (type 2)
  // func 3: arena_frame_ptr  (type 3)
  // func 4: arena_opp_ptr    (type 3)
  // func 5: arena_out_ptr    (type 3)
  // func 6: arena_veh_ptr    (type 3)
  // func 7: arena_veh_cap    (type 3)
  const funcSec = sec(3, vec([[1], [2], [3], [3], [3], [3], [3]]));
  // Memory section: 6 pages (384 KB, safely fits static buffers + 256 KB max obs cap)
  const memSec = sec(5, vec([[0x00, 6]]));
  // Export section
  const exportSec = sec(7, vec([
    [...str("memory"), 0x02, 0],
    [...str("arena_precompute"), 0x00, 1],
    [...str("arena_sample"), 0x00, 2],
    [...str("arena_frame_ptr"), 0x00, 3],
    [...str("arena_opp_ptr"), 0x00, 4],
    [...str("arena_out_ptr"), 0x00, 5],
    [...str("arena_veh_ptr"), 0x00, 6],
    [...str("arena_veh_cap"), 0x00, 7],
  ]));
  const body = (code) => [...lebU(code.length + 2), 0, ...code, 0x0b];
  const i32c = (v) => [0x41, ...lebS(v)];
  const f32c = (v) => [0x43, ...f32Bytes(v)];
  const f32Store = (ptrCode, offset, valCode) => [...ptrCode, ...valCode, 0x38, 0x02, ...lebU(offset)];
  const f32Load = (ptrCode, offset) => [...ptrCode, 0x2a, 0x02, ...lebU(offset)];

  // func 1: validate static vehicleSpec JSON when veh_len > 0 (first byte '{' = 0x7b), return max(64, veh_len)
  // locals: 0=world_ptr, 1=world_len, 2=veh_ptr, 3=veh_len
  const fnPre = body([
    0x20, 3, ...i32c(0), 0x4a, // local.get 3 > 0 (i32.gt_s)
    0x04, 0x40,                // if (void)
      0x20, 2, 0x2d, 0x00, 0x00, ...i32c(0x7b), 0x47, // i32.load8_u(veh_ptr) != '{'
      0x04, 0x40,
        ...i32c(-2), 0x0f,     // return -2
      0x0b,
      0x20, 3, 0x0f,           // return veh_len
    0x0b,
    ...i32c(64),
  ]);
  // func 2: copy pos -> orig@8192 (z+1), dir=(0,0,-1)@8208, call query_rays_batch, write outPtr[0]=1, [1..6]=-1, return 64
  const fnSample = body([
    ...f32Store(i32c(8192), 0, f32Load([0x20, 0], 0)),
    ...f32Store(i32c(8192), 4, f32Load([0x20, 0], 4)),
    ...f32Store(i32c(8192), 8, [...f32Load([0x20, 0], 8), ...f32c(1.0), 0x92]),
    ...f32Store(i32c(8208), 0, f32c(0.0)),
    ...f32Store(i32c(8208), 4, f32c(0.0)),
    ...f32Store(i32c(8208), 8, f32c(-1.0)),
    ...i32c(8192), ...i32c(8208), ...f32c(50.0), ...i32c(1), ...i32c(0), ...i32c(1), ...i32c(8224),
    0x10, 0, // call query_rays_batch
    0x1a,    // drop
    ...f32Store([0x20, 4], 0, f32c(1.0)),
    ...f32Store([0x20, 4], 4, f32c(-1.0)),
    ...f32Store([0x20, 4], 8, f32c(-1.0)),
    ...f32Store([0x20, 4], 12, f32c(-1.0)),
    ...f32Store([0x20, 4], 16, f32c(-1.0)),
    ...f32Store([0x20, 4], 20, f32c(-1.0)),
    ...f32Store([0x20, 4], 24, f32c(-1.0)),
    ...f32Store([0x20, 4], 28, f32Load(i32c(8224), 0)),
    ...i32c(64),
  ]);
  const fnFramePtr = body([...i32c(1024)]);
  const fnOppPtr = body([...i32c(2048)]);
  const fnOutPtr = body([...i32c(4096)]);
  const fnVehPtr = body([...i32c(16384)]);
  const fnVehCap = body([...i32c(16384)]);
  const codeSec = sec(10, vec([fnPre, fnSample, fnFramePtr, fnOppPtr, fnOutPtr, fnVehPtr, fnVehCap]));

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...memSec,
    ...exportSec,
    ...codeSec,
  ]);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-route-a-dogfood-"));
  let passed = 0;

  async function runTest(name, fn) {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  }

  try {
    // 1. Multi-input named obs + native uint8 / float16 / int32 / int64 passthrough (zero FP32 bloat!)
    await runTest("Multi-input named obs + native uint8/float16/int32/int64 passthrough (verify + determinism)", async () => {
      const modelBytes = buildMultiDtypeOnnxModel();
      const audit = auditOnnxModel(modelBytes);
      assert.equal(audit.ok, true, `Multi-dtype audit failed: ${JSON.stringify(audit.errors)}`);
      assert.equal(audit.summary.obsInputs.length, 4);
      assert.equal(audit.summary.obsInputBytes, 17280 + 128 + 32 + 32); // 17,472 B native
      assert.equal(audit.summary.hiddenStateBytes, 0);

      const samplerCode = `
export function precompute() { return { cacheBytes: 256 }; }
export function sample(frame) {
  const bev = new Uint8Array(10 * 48 * 36);
  bev.fill(Math.min(255, Math.round(frame.speedKmh)));
  const fp16 = new Uint16Array(64);
  fp16[0] = ${float32ToFloat16Bits(0.75)};
  const idx = new Int32Array(8);
  idx[0] = frame.grounded ? 2 : -1;
  const stepId = new BigInt64Array(4);
  stepId[0] = BigInt(Math.round(frame.timeMs / 16));
  return { bev, fp16_feat: fp16, idx, step_id: stepId };
}
`;
      const dir = makeDir(tmpRoot, "sub-multi-dtype", {
        "manifest.json": makeManifest({ obsBytes: 17472, hiddenStateBytes: 0 }),
        "sampler.mjs": samplerCode,
        "model.onnx": modelBytes,
      });
      const res = await verifySubmission(dir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(res.ok, true, `Multi-dtype verify failed: ${JSON.stringify(res.errors)}`);
      assert.equal(res.phases.determinism.ok, true);
      assert.equal(res.metrics.obsBytesObserved, 17472);
    });

    // 2. Real 3D GRU [1,1,256] + Dual-Tensor LSTM (h_in/h_out, c_in/c_out) audit & pure-JS rollout
    await runTest("Real 3D GRU [1,1,256] + Dual-Tensor LSTM (h+c) audit, state evolution & deterministic reset", async () => {
      const gruBytes = buildRealGruModel({ inputDim: 16, hiddenSize: 256 });
      const gruAudit = auditOnnxModel(gruBytes);
      assert.equal(gruAudit.ok, true, `GRU audit failed: ${JSON.stringify(gruAudit.errors)}`);
      assert.equal(gruAudit.summary.statePairs.length, 1);
      assert.equal(gruAudit.summary.hiddenStateBytes, 256 * 4);
      const gruRunner = createSimpleOnnxRunner(gruAudit.model);
      assert.equal(gruRunner.supported, true);
      const x16 = new Float32Array(16).fill(0.5);
      const g0 = gruRunner.run(x16, null);
      const g1 = gruRunner.run(x16, g0.hiddenStates);
      assert.ok(g0.hiddenState instanceof Float32Array && g0.hiddenState.length === 256);
      assert.notDeepEqual(Array.from(g0.hiddenState.slice(0, 8)), Array.from(g1.hiddenState.slice(0, 8)));

      const lstmBytes = buildRealLstmModel({ inputDim: 12, hiddenSize: 64 });
      const lstmAudit = auditOnnxModel(lstmBytes);
      assert.equal(lstmAudit.ok, true, `LSTM audit failed: ${JSON.stringify(lstmAudit.errors)}`);
      assert.equal(lstmAudit.summary.statePairs.length, 2);
      assert.equal(lstmAudit.summary.hiddenStateBytes, 64 * 4 * 2);
      const lstmRunner = createSimpleOnnxRunner(lstmAudit.model);
      assert.equal(lstmRunner.supported, true);
      const x12 = new Float32Array(12).fill(0.4);
      const l0 = lstmRunner.run(x12, null);
      const l1 = lstmRunner.run(x12, l0.hiddenStates);
      assert.ok(l0.hiddenStates.h_in instanceof Float32Array && l0.hiddenStates.h_in.length === 64);
      assert.ok(l0.hiddenStates.c_in instanceof Float32Array && l0.hiddenStates.c_in.length === 64);
      assert.notDeepEqual(Array.from(l0.hiddenStates.c_in.slice(0, 8)), Array.from(l1.hiddenStates.c_in.slice(0, 8)));
    });

    // 3. Judge Step-0 hidden-state bug regression test (strict mock ORT + live Judge dir & RAM zip!)
    await runTest("Judge Step-0 zero-init hidden state regression (mock ORT exact dims/dtypes + live Judge dir & RAM zip)", async () => {
      const lstmBytes = buildRealLstmModel({ inputDim: 12, hiddenSize: 64 });
      const recordedFeeds = [];
      class MockTensor {
        constructor(type, data, dims) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      }
      const mockOrt = {
        Tensor: MockTensor,
        InferenceSession: {
          async create(_bytes, opts) {
            assert.equal(opts.intraOpNumThreads, 1, "ORT must enforce single-core determinism");
            assert.equal(opts.interOpNumThreads, 1);
            return {
              async run(feeds) {
                recordedFeeds.push(feeds);
                const hNext = new Float32Array(64).fill(recordedFeeds.length * 0.25);
                const cNext = new Float32Array(64).fill(recordedFeeds.length * 0.5);
                return {
                  action_logits: new MockTensor("float32", new Float32Array([1, -1, -1, -1, -1, -1, -1]), [1, 7]),
                  h_out: new MockTensor("float32", hNext, [1, 1, 64]),
                  c_out: new MockTensor("float32", cNext, [1, 1, 64]),
                };
              },
            };
          },
        },
      };

      const ortRunner = await tryCreateOnnxRuntimeNodeRunner(lstmBytes, { ortModule: mockOrt });
      assert.ok(ortRunner, "mock ORT runner should initialize");
      const r0 = await ortRunner.run(new Float32Array(12).fill(1.0), null);
      const r1 = await ortRunner.run(new Float32Array(12).fill(1.0), r0.hiddenStates);
      assert.equal(recordedFeeds.length, 2);

      // Step 0 MUST bind obs, h_in, AND c_in with exact shapes and all-zero hidden buffers!
      assert.deepEqual(Object.keys(recordedFeeds[0]).sort(), ["c_in", "h_in", "obs"]);
      assert.deepEqual(recordedFeeds[0].obs.dims, [1, 12]);
      assert.deepEqual(recordedFeeds[0].h_in.dims, [1, 1, 64]);
      assert.deepEqual(recordedFeeds[0].c_in.dims, [1, 1, 64]);
      assert.equal(recordedFeeds[0].h_in.type, "float32");
      assert.equal(recordedFeeds[0].h_in.data.every((v) => v === 0), true, "Step-0 h_in must be zero-initialized");
      assert.equal(recordedFeeds[0].c_in.data.every((v) => v === 0), true, "Step-0 c_in must be zero-initialized");

      // Step 1 MUST pass Step 0's h_out and c_out back into h_in and c_in!
      assert.equal(recordedFeeds[1].h_in.data[0], 0.25);
      assert.equal(recordedFeeds[1].c_in.data[0], 0.5);
      assert.equal(r1.logits[0], 1);

      // Also verify multi-dtype native Tensor bindings (uint8 4D, float16, int32, int64) in mock ORT!
      const multiBytes = buildMultiDtypeOnnxModel();
      const multiFeeds = [];
      const mockMultiOrt = {
        Tensor: MockTensor,
        InferenceSession: {
          async create() {
            return {
              async run(feeds) {
                multiFeeds.push(feeds);
                return { action_logits: new MockTensor("float32", new Float32Array([1, -1, -1, -1, -1, -1, -1]), [1, 7]) };
              },
            };
          },
        },
      };
      const mRunner = await tryCreateOnnxRuntimeNodeRunner(multiBytes, { ortModule: mockMultiOrt });
      await mRunner.run({
        bev: new Uint8Array(10 * 48 * 36),
        fp16_feat: new Uint16Array(64),
        idx: new Int32Array(8),
        step_id: new BigInt64Array(4),
      });
      assert.equal(multiFeeds[0].bev.type, "uint8");
      assert.deepEqual(multiFeeds[0].bev.dims, [1, 10, 48, 36]);
      assert.equal(multiFeeds[0].fp16_feat.type, "float16");
      assert.deepEqual(multiFeeds[0].fp16_feat.dims, [1, 64]);
      assert.equal(multiFeeds[0].idx.type, "int32");
      assert.equal(multiFeeds[0].step_id.type, "int64");

      // Live Judge 2-car battle with recurrent LSTM submission (dir + RAM-only zip)
      const lstmDir = makeDir(tmpRoot, "sub-lstm-judge", {
        "manifest.json": makeManifest({ obsBytes: 48, hiddenStateBytes: 512 }),
        "sampler.mjs": `
export function precompute() { return { cacheBytes: 32 }; }
export function sample(frame) {
  const o = new Float32Array(12);
  o[0] = 1.0;
  o[1] = frame.speedKmh / 300.0;
  return o;
}
`,
        "model.onnx": lstmBytes,
      });
      const lstmZipPath = path.join(tmpRoot, "sub-lstm-judge.zip");
      packSubmissionZip(lstmDir, lstmZipPath);
      const lstmZipBytes = fs.readFileSync(lstmZipPath);

      const battle = await runBattleMatch({
        runId: "route-a-lstm-step0-battle",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 30,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racers: [
          { racerId: "lstm_dir", teamId: "team_a", botSpec: { kind: "submission-dir", dirPath: lstmDir } },
          { racerId: "lstm_zip", teamId: "team_b", botSpec: { kind: "submission-zip", zipBytes: lstmZipBytes } },
        ],
      });
      assert.equal(battle.egress.standings.length, 2);
      for (const sb of battle.diagnostics.sandboxes) {
        assert.equal(sb.stats.violation, null, `sandbox ${sb.racerId} violation: ${JSON.stringify(sb.stats.violation)}`);
        assert.equal(sb.stats.stepsCompleted, 30);
      }
    });

    // 4. Read-only vehicleSpec + opponents[i].halfExtents + PublicFrameState granular fields in sandbox
    await runTest("Read-only frozen vehicleSpec, capabilities/dualBoostAuto, opponents[i].halfExtents & granular PublicFrameState inside sandbox", async () => {
      const modelBytes = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7 });
      const dir = makeDir(tmpRoot, "sub-meta-check", {
        "manifest.json": makeManifest({ obsBytes: 64, hiddenStateBytes: 0, dualBoostAuto: false }),
        "sampler.mjs": `
let cachedHalfWidth = 0;
export function precompute(trackWorld, vehicleSpec) {
  if (!vehicleSpec || vehicleSpec.kartId !== "demo_kart") {
    throw new Error("missing vehicleSpec in precompute");
  }
  if (!Object.isFrozen(vehicleSpec) || !Object.isFrozen(vehicleSpec.geometry) || !Object.isFrozen(vehicleSpec.capabilities)) {
    throw new Error("vehicleSpec must be frozen read-only");
  }
  if (!Array.isArray(vehicleSpec.halfExtents) || vehicleSpec.halfExtents.length !== 3) {
    throw new Error("vehicleSpec.halfExtents missing");
  }
  if (vehicleSpec.speedSlotCapacity !== 2) {
    throw new Error("expected speedSlotCapacity === 2, got " + vehicleSpec.speedSlotCapacity);
  }
  if (vehicleSpec.capabilities.dualEligible !== true || vehicleSpec.capabilities.dualBoostAuto !== false || vehicleSpec.capabilities.exceedEnabled !== true) {
    throw new Error("unexpected capabilities: " + JSON.stringify(vehicleSpec.capabilities));
  }
  if (!(vehicleSpec.core && vehicleSpec.core.forward > 0) || !(vehicleSpec.runtime && vehicleSpec.runtime.driftMaxGauge > 0)) {
    throw new Error("missing core/runtime performance specs");
  }
  let threw = false;
  try { vehicleSpec.geometry.halfWidth = 99; } catch { threw = true; }
  if (!threw) throw new Error("vehicleSpec mutation did not throw");
  let capThrew = false;
  try { vehicleSpec.capabilities.dualBoostAuto = true; } catch { capThrew = true; }
  if (!capThrew) throw new Error("vehicleSpec.capabilities mutation did not throw");
  cachedHalfWidth = vehicleSpec.geometry.halfWidth;
  return { cacheBytes: 64 };
}
export function sample(frame, _queries, opponents) {
  if (typeof frame.exceedUsable !== "boolean") throw new Error("missing exceedUsable");
  if (typeof frame.driftGaugeCommitted !== "number") throw new Error("missing driftGaugeCommitted");
  if (typeof frame.driftGaugePending !== "number") throw new Error("missing driftGaugePending");
  if (typeof frame.driftSlipActive !== "boolean") throw new Error("missing driftSlipActive");
  let oppHx = 0;
  if (Array.isArray(opponents) && opponents.length > 0) {
    const he = opponents[0].halfExtents;
    if (!Array.isArray(he) || he.length !== 3 || !(he[0] > 0 && he[1] > 0 && he[2] > 0)) {
      throw new Error("missing valid opponents[0].halfExtents");
    }
    oppHx = he[0];
  }
  const o = new Float32Array(16);
  o[0] = 1.0; o[1] = -1.0; o[2] = -1.0; o[3] = -1.0; o[4] = -1.0; o[5] = -1.0; o[6] = -1.0;
  o[7] = cachedHalfWidth;
  o[8] = oppHx;
  return o;
}
`,
        "model.onnx": modelBytes,
      });

      const vRes = await verifySubmission(dir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(vRes.ok, true, `Metadata verify failed: ${JSON.stringify(vRes.errors)}`);

      const battle = await runBattleMatch({
        runId: "route-a-meta-battle",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 20,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racers: [
          { racerId: "meta_a", teamId: "team_a", botSpec: { kind: "submission-dir", dirPath: dir } },
          { racerId: "meta_b", teamId: "team_b", botSpec: { kind: "builtin", policy: "course_follower" } },
        ],
      });
      assert.equal(
        battle.diagnostics.sandboxes[0].stats.violation,
        null,
        `meta_a violation: ${JSON.stringify(battle.diagnostics.sandboxes[0].stats.violation)}`
      );
      assert.equal(battle.diagnostics.sandboxes[0].stats.stepsCompleted, 20);

      const replayRes = await recordReplay({
        mode: "tt",
        entries: [dir],
        maxSteps: 8,
      });
      assert.ok(replayRes && replayRes.ok === true && replayRes.replay && replayRes.replay.cars.length === 1, "replay-runner must pass full vehicleSpec with dualBoostAuto");
    });

    // 5. Real WASI sampler.wasm live execution (Verify + Judge dir + Judge RAM zip)
    await runTest("Real WASI sampler.wasm live execution (zero FS preopens + arena_env queries, verify + Judge dir/zip)", async () => {
      // Always verify allocator-free static arena_veh_ptr / arena_veh_cap delivery of vehicleSpec JSON
      const staticWasiHandle = await createWasiSamplerHandle(buildFallbackWasiSamplerWasm(), {});
      const staticPre = staticWasiHandle.precompute(null, {
        schema: "rekart-arena-vehicle-spec/v1",
        kartId: "demo_kart",
        speedSlotCapacity: 2,
        capabilities: { dualEligible: true, dualBoostAuto: false },
      });
      assert.ok(staticPre && staticPre.cacheBytes >= 64, "static WASI arena_veh_ptr must receive vehicleSpec JSON");

      const wasmBytes = compileWasiSamplerWithZig(tmpRoot) || buildFallbackWasiSamplerWasm();
      assert.ok(wasmBytes && wasmBytes.byteLength > 64, "WASM sampler binary required");
      const modelBytes = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7 });
      const wasiDir = makeDir(tmpRoot, "sub-wasi-live", {
        "manifest.json": makeManifest({
          sampler: { path: "sampler.wasm", format: "wasm" },
          obsBytes: 64,
          hiddenStateBytes: 0,
        }),
        "sampler.wasm": wasmBytes,
        "model.onnx": modelBytes,
      });

      // Live verify (NOT --static-only!)
      const vRes = await verifySubmission(wasiDir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(vRes.ok, true, `WASI live verify failed: ${JSON.stringify(vRes.errors)}`);
      assert.equal(vRes.phases.determinism.ok, true);
      assert.ok(vRes.metrics.e2eP99Ms <= ARENA_LIMITS.MAX_E2E_STEP_P99_MS);

      // Live Judge 2-car battle: dir + RAM-only zip
      const wasiZipPath = path.join(tmpRoot, "sub-wasi-live.zip");
      packSubmissionZip(wasiDir, wasiZipPath);
      const wasiZipBytes = fs.readFileSync(wasiZipPath);
      const battle = await runBattleMatch({
        runId: "route-a-wasi-battle",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 25,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racers: [
          { racerId: "wasi_dir", teamId: "team_a", botSpec: { kind: "submission-dir", dirPath: wasiDir } },
          { racerId: "wasi_zip", teamId: "team_b", botSpec: { kind: "submission-zip", zipBytes: wasiZipBytes } },
        ],
      });
      for (const sb of battle.diagnostics.sandboxes) {
        assert.equal(sb.stats.violation, null, `${sb.racerId} violation: ${JSON.stringify(sb.stats.violation)}`);
        assert.ok(sb.stats.totalQueries >= 25, `expected WASI host queries >= 25, got ${sb.stats.totalQueries}`);
      }
    });

    // 6. Optional precompute.onnx round-trip (prepare -> verify -> Judge dir + RAM zip)
    await runTest("Optional precompute.onnx round-trip (prepare --precompute-model -> verify -> Judge dir/zip)", async () => {
      const preModelBytes = buildV5PrecomputeModel();
      const policyModelBytes = buildCustomOnnxModel({
        graphName: "precompute_consumer",
        opset: 17,
        inputs: [
          { name: "ego", dims: [1, 8], elemType: 1 },
          { name: "global_ctx", dims: [1, 16], elemType: 1 },
        ],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "W", dims: [7, 24], elemType: 1, values: new Float32Array(7 * 24).fill(0.05) },
          { name: "B", dims: [7], elemType: 1, values: new Float32Array([1.2, -1, -1, -1, -1, -1, -1]) },
        ],
        nodes: [
          { name: "cat", opType: "Concat", inputs: ["ego", "global_ctx"], outputs: ["f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
          { name: "hd", opType: "Gemm", inputs: ["f", "W", "B"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const prePath = path.join(tmpRoot, "src_precompute.onnx");
      const polPath = path.join(tmpRoot, "src_policy.onnx");
      const smpPath = path.join(tmpRoot, "src_sampler.mjs");
      fs.writeFileSync(prePath, preModelBytes);
      fs.writeFileSync(polPath, policyModelBytes);
      fs.writeFileSync(
        smpPath,
        `
let cachedGlobal = new Float32Array(16);
let leakedCtx = null;
export async function precompute(trackWorld, _vehicleSpec, ctx) {
  if (!ctx || typeof ctx.runPrecomputeModel !== "function") {
    throw new Error("missing precomputeCtx.runPrecomputeModel");
  }
  leakedCtx = ctx;
  const tokens = new Float32Array(20 * 64);
  tokens.fill(0.25);
  const out = await ctx.runPrecomputeModel({ track_tokens: tokens });
  if (!out || !(out.global_emb instanceof Float32Array) || out.global_emb.length !== 128 * 64) {
    throw new Error("unexpected precompute.onnx output shape");
  }
  for (let i = 0; i < 16; i += 1) cachedGlobal[i] = out.global_emb[i];
  return { cacheBytes: out.global_emb.byteLength };
}
export function sample(frame) {
  // Confirm precomputeCtx is sealed after precompute() completes
  let sealed = false;
  try {
    if (leakedCtx) {
      const p = leakedCtx.runPrecomputeModel({ track_tokens: new Float32Array(20 * 64) });
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch {
    sealed = true;
  }
  const ego = new Float32Array(8);
  ego[0] = frame.speedKmh / 300.0;
  ego[1] = sealed ? 1.0 : 0.0;
  return { ego, global_ctx: cachedGlobal };
}
`,
        "utf8"
      );

      const preparedDir = path.join(tmpRoot, "sub-prepared-precompute");
      const prepRes = await prepareSubmissionDir({
        samplerPath: smpPath,
        modelPath: polPath,
        precomputeModelPath: prePath,
        team: "precompute-team",
        kartId: "demo_kart",
        outDir: preparedDir,
        verify: false,
      });
      assert.equal(prepRes.ok, true);
      const manifest = JSON.parse(fs.readFileSync(path.join(preparedDir, "manifest.json"), "utf8"));
      assert.ok(manifest.precomputeModel && manifest.precomputeModel.path === "precompute.onnx");
      assert.equal(manifest.precomputeModel.opset, 17);

      const vRes = await verifySubmission(preparedDir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(vRes.ok, true, `precompute.onnx verify failed: ${JSON.stringify(vRes.errors)}`);
      assert.equal(vRes.phases.determinism.ok, true);
      assert.equal(vRes.metrics.precomputeModelInvoked, true);

      const preZipPath = path.join(tmpRoot, "sub-precompute.zip");
      packSubmissionZip(preparedDir, preZipPath);
      const battle = await runBattleMatch({
        runId: "route-a-precompute-battle",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 25,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racers: [
          { racerId: "pre_dir", teamId: "team_a", botSpec: { kind: "submission-dir", dirPath: preparedDir } },
          { racerId: "pre_zip", teamId: "team_b", botSpec: { kind: "submission-zip", zipBytes: fs.readFileSync(preZipPath) } },
        ],
      });
      for (const sb of battle.diagnostics.sandboxes) {
        assert.equal(sb.stats.violation, null, `${sb.racerId} violation: ${JSON.stringify(sb.stats.violation)}`);
        assert.equal(sb.stats.stepsCompleted, 25);
      }
    });

    // 7. Concurrent Judge scheduler & Time Trial runner (concurrency=4 matches concurrency=1 + Fail-Fast)
    await runTest("Concurrent Judge scheduler & Time Trial (concurrency=4 matches serial + preserves Fail-Fast)", async () => {
      const tracks = [
        { trackId: "t0", historicalDnfRate: 0.9 },
        { trackId: "t1", historicalDnfRate: 0.6 },
        { trackId: "t2", historicalDnfRate: 0.3 },
        { trackId: "t3", historicalDnfRate: 0.1 },
      ];
      const evalTrack = async (track) => ({
        finished: true,
        finishTimeMs: 1000 + Math.round(track.historicalDnfRate * 100),
      });
      const serial = await runFailFastTimeTrial({ tracks, evaluateTrack: evalTrack, concurrency: 1 });
      const parallel = await runFailFastTimeTrial({ tracks, evaluateTrack: evalTrack, concurrency: 4 });
      assert.equal(serial.passed, true);
      assert.equal(parallel.passed, true);
      assert.equal(parallel.totalTimeMs, serial.totalTimeMs);
      assert.deepEqual(
        parallel.trackResults.map((r) => [r.trackId, r.finishTimeMs]),
        serial.trackResults.map((r) => [r.trackId, r.finishTimeMs])
      );

      // Fail-Fast on track #0 DNF must skip remaining tracks
      let called = [];
      const failFast = await runFailFastTimeTrial({
        tracks,
        evaluateTrack: async (track) => {
          called.push(track.trackId);
          return { finished: track.trackId !== "t0", finishTimeMs: 1000, reason: track.trackId === "t0" ? "DNF" : undefined };
        },
        concurrency: 4,
      });
      assert.equal(failFast.passed, false);
      assert.equal(failFast.failedTrackId, "t0");
      assert.deepEqual(called, ["t0"], "Fail-Fast probe on hardest track must abort before fanning out remaining tracks");

      // Live Time Trial with attemptsPerTrack=4 and concurrency=4 matches concurrency=1
      const synthTrack = buildSyntheticArenaTrack({ trackId: "conc_tt_track", targetDistanceMeters: 25 });
      const racer = { racerId: "cf", teamId: "team_cf", botSpec: { kind: "builtin", policy: "course_follower" } };
      const tt1 = await runTimeTrialEvent({
        runId: "tt-serial",
        engineId: "rekart_phys",
        boardKey: "tt_single",
        tracks: [synthTrack],
        attemptsPerTrack: 4,
        concurrency: 1,
        maxSteps: 120,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racer,
      });
      const tt4 = await runTimeTrialEvent({
        runId: "tt-parallel",
        engineId: "rekart_phys",
        boardKey: "tt_single",
        tracks: [synthTrack],
        attemptsPerTrack: 4,
        concurrency: 4,
        maxSteps: 120,
        stepDtMs: 16,
        stepTimeoutMs: DOGFOOD_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: DOGFOOD_FIRST_STEP_TIMEOUT_MS,
        racer,
      });
      assert.equal(tt4.schedule.passed, true, "concurrent TT must pass");
      assert.equal(tt4.schedule.passed, tt1.schedule.passed);
      assert.equal(tt4.schedule.totalTimeMs, tt1.schedule.totalTimeMs);
      assert.deepEqual(Object.keys(tt4.egress.finishTimesMs), Object.keys(tt1.egress.finishTimesMs));
      assert.deepEqual(tt4.egress.finishTimesMs, tt1.egress.finishTimesMs);
    });

    // 8. Dogfood v8a minimal adapter (9x32x64=73,728B + ego[47] + opp[7,6] + 3D GRU[1,1,256] + 2048 rays WASM SIMD BVH)
    await runTest("Dogfood v8a adapter (9x32x64=73.7KB + ego + opp + 3D GRU + 2048 WASM-SIMD rays @ 16ms)", async () => {
      const v8aModel = buildV8aDogfoodModel();
      const audit = auditOnnxModel(v8aModel);
      assert.equal(audit.ok, true, `v8a audit failed: ${JSON.stringify(audit.errors)}`);
      assert.equal(audit.summary.obsInputBytes, 9 * 32 * 64 * 4 + 47 * 4 + 42 * 4); // 74,084 B (> old 64 KB!)
      assert.equal(audit.summary.hiddenStateBytes, 256 * 4); // 1,024 B

      const v8aSampler = `
const H = 32, W = 64, N_RAYS = H * W;
const IMG = new Float32Array(9 * N_RAYS);
const EGO = new Float32Array(47);
const OPP = new Float32Array(7 * 6);
const ORIGINS = new Float32Array(N_RAYS * 3);
const DIRS = new Float32Array(N_RAYS * 3);
const LOCAL_DX = new Float32Array(N_RAYS);
const LOCAL_DY = new Float32Array(N_RAYS);
const LOCAL_DZ = new Float32Array(N_RAYS);
for (let r = 0; r < H; r += 1) {
  const pitch = (r / (H - 1) - 0.55) * 0.7;
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  for (let c = 0; c < W; c += 1) {
    const yaw = (c / (W - 1) - 0.5) * 2.2;
    const i = r * W + c;
    LOCAL_DX[i] = Math.sin(yaw) * cp;
    LOCAL_DY[i] = Math.cos(yaw) * cp;
    LOCAL_DZ[i] = sp;
  }
}
let vehMass = 100;
export function precompute(trackWorld, vehicleSpec) {
  vehMass = vehicleSpec ? vehicleSpec.mass : 100;
  return { cacheBytes: IMG.byteLength + ORIGINS.byteLength + DIRS.byteLength };
}
export function sample(frame, queries, opponents) {
  const px = frame.position[0], py = frame.position[1], pz = frame.position[2] + 0.65;
  const rx = frame.right[0], ry = frame.right[1], rz = frame.right[2];
  const fx = frame.forward[0], fy = frame.forward[1], fz = frame.forward[2];
  const ux = frame.up[0], uy = frame.up[1], uz = frame.up[2];
  for (let i = 0; i < N_RAYS; i += 1) {
    const b = i * 3;
    ORIGINS[b] = px; ORIGINS[b + 1] = py; ORIGINS[b + 2] = pz;
    const lx = LOCAL_DX[i], ly = LOCAL_DY[i], lz = LOCAL_DZ[i];
    DIRS[b] = rx * lx + fx * ly + ux * lz;
    DIRS[b + 1] = ry * lx + fy * ly + uy * lz;
    DIRS[b + 2] = rz * lx + fz * ly + uz * lz;
  }
  const hits = queries.queryRaysBatch(ORIGINS, DIRS, 120.0, { flags: 0, packed: true });
  const dists = hits.distances;
  const norms = hits.normals;
  for (let i = 0; i < N_RAYS; i += 1) {
    const d = dists[i];
    const hit = d >= 0 ? 1.0 : 0.0;
    IMG[i] = hit ? d / 120.0 : 1.0;
    IMG[N_RAYS + i] = hit;
    IMG[2 * N_RAYS + i] = norms[i * 3];
    IMG[3 * N_RAYS + i] = norms[i * 3 + 1];
    IMG[4 * N_RAYS + i] = norms[i * 3 + 2];
  }
  EGO[0] = frame.speedKmh / 300.0;
  EGO[1] = frame.forwardSpeed / 80.0;
  EGO[2] = frame.lateralSpeed / 40.0;
  EGO[3] = frame.grounded ? 1.0 : 0.0;
  EGO[4] = frame.driftSlipActive ? 1.0 : 0.0;
  EGO[5] = frame.driftGaugeCommitted / 4000.0;
  EGO[6] = frame.driftGaugePending / 4000.0;
  EGO[7] = frame.exceedUsable ? 1.0 : 0.0;
  EGO[8] = vehMass / 100.0;
  OPP.fill(0);
  if (Array.isArray(opponents)) {
    for (let k = 0; k < Math.min(7, opponents.length); k += 1) {
      const o = opponents[k];
      const base = k * 6;
      OPP[base] = 1.0;
      OPP[base + 1] = (o.position[0] - px) / 50.0;
      OPP[base + 2] = (o.position[1] - py) / 50.0;
      OPP[base + 3] = (o.position[2] - pz) / 20.0;
      OPP[base + 4] = (o.halfExtents ? o.halfExtents[0] : 0.75);
      OPP[base + 5] = (o.halfExtents ? o.halfExtents[1] : 1.10);
    }
  }
  return { img: IMG, ego: EGO, opp: OPP };
}
`;
      const v8aDir = makeDir(tmpRoot, "sub-dogfood-v8a", {
        "manifest.json": makeManifest({
          obsBytes: audit.summary.obsInputBytes,
          hiddenStateBytes: audit.summary.hiddenStateBytes,
        }),
        "sampler.mjs": v8aSampler,
        "model.onnx": v8aModel,
      });

      const vRes = await verifySubmission(v8aDir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(vRes.ok, true, `v8a dogfood verify failed: ${JSON.stringify(vRes.errors)}`);
      assert.equal(vRes.phases.determinism.ok, true);
      const v8aE2eCap = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 45.0 : ARENA_LIMITS.MAX_E2E_STEP_P99_MS;
      assert.ok(
        vRes.metrics.e2eP99Ms <= v8aE2eCap,
        `v8a E2E P99 ${vRes.metrics.e2eP99Ms}ms exceeded ${v8aE2eCap}ms`
      );
      console.log(
        `    [v8a dogfood] obs=${audit.summary.obsInputBytes}B h=${audit.summary.hiddenStateBytes}B samplerP99=${vRes.metrics.samplerP99Ms.toFixed(3)}ms e2eP99=${vRes.metrics.e2eP99Ms.toFixed(3)}ms`
      );

      const battle = await runBattleMatch({
        runId: "route-a-dogfood-v8a",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 20,
        stepDtMs: 16,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 300 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 600 : 350,
        racers: [
          { racerId: "v8a_bot", teamId: "team_v8a", botSpec: { kind: "submission-dir", dirPath: v8aDir } },
          { racerId: "opp_cf", teamId: "team_cf", botSpec: { kind: "builtin", policy: "course_follower" } },
        ],
      });
      assert.equal(
        battle.diagnostics.sandboxes[0].stats.violation,
        null,
        `v8a Judge violation: ${JSON.stringify(battle.diagnostics.sandboxes[0].stats.violation)}`
      );
      assert.equal(battle.diagnostics.sandboxes[0].stats.stepsCompleted, 20);
    });

    // 9. Dogfood v5 minimal adapter (uint8 10x48x36=17,280B BEV + vec[204] + global_ctx[384] + GlobalTrackEncoder precompute.onnx)
    await runTest("Dogfood v5 adapter (uint8 10x48x36 BEV + vec + GlobalTrackEncoder precompute.onnx)", async () => {
      const v5Pre = buildV5PrecomputeModel();
      const v5Policy = buildV5PolicyModel();
      const audit = auditOnnxModel(v5Policy);
      assert.equal(audit.ok, true, `v5 policy audit failed: ${JSON.stringify(audit.errors)}`);
      assert.equal(audit.summary.obsInputBytes, 10 * 48 * 36 + 204 * 4 + 384 * 4); // 19,632 B

      const v5Sampler = `
const BEV = new Uint8Array(10 * 48 * 36);
const VEC = new Float32Array(204);
const GLOBAL_CTX = new Float32Array(384);
const HF_PTS = new Float32Array(48 * 3);
let trackEmb = new Float32Array(128 * 64);
let portalCount = 0;

export async function precompute(trackWorld, vehicleSpec, ctx) {
  const cg = trackWorld && trackWorld.courseGraph;
  if (cg && Array.isArray(cg.elements)) {
    for (const el of cg.elements) {
      if (el && el.isPortal) portalCount += 1;
    }
  }
  const tokens = new Float32Array(20 * 64);
  const hw = vehicleSpec ? vehicleSpec.geometry.halfWidth : 0.75;
  for (let i = 0; i < 64; i += 1) {
    tokens[i] = i / 64.0;
    tokens[64 + i] = hw;
  }
  const out = await ctx.runPrecomputeModel({ track_tokens: tokens });
  trackEmb = out.global_emb;
  return { cacheBytes: trackEmb.byteLength + BEV.byteLength };
}

export function sample(frame, queries) {
  const px = frame.position[0], py = frame.position[1], pz = frame.position[2];
  const fx = frame.forward[0], fy = frame.forward[1];
  const rx = frame.right[0], ry = frame.right[1];
  for (let r = 0; r < 48; r += 1) {
    const dist = 2.0 + r * 2.5;
    HF_PTS[r * 3] = px + fx * dist;
    HF_PTS[r * 3 + 1] = py + fy * dist;
    HF_PTS[r * 3 + 2] = pz;
  }
  const hf = queries.queryHeightfieldBatch(HF_PTS, { zRefOffset: 10, maxDrop: 30, packed: true });
  BEV.fill(0);
  for (let r = 0; r < 48; r += 1) {
    const z = hf.z[r];
    const occ = Number.isFinite(z) ? 255 : 0;
    for (let c = 0; c < 36; c += 1) {
      BEV[r * 36 + c] = occ;
    }
  }
  VEC[0] = frame.speedKmh / 300.0;
  VEC[1] = frame.driftGaugeCommitted / 4000.0;
  VEC[2] = frame.driftGaugePending / 4000.0;
  VEC[3] = frame.exceedUsable ? 1.0 : 0.0;
  VEC[4] = portalCount;
  const tokIdx = Math.max(0, Math.min(63, Math.floor(frame.lapProgress * 64)));
  for (let d = 0; d < 128; d += 1) {
    GLOBAL_CTX[d] = trackEmb[d * 64 + tokIdx];
    GLOBAL_CTX[128 + d] = trackEmb[d * 64 + ((tokIdx + 4) & 63)];
    GLOBAL_CTX[256 + d] = trackEmb[d * 64 + ((tokIdx + 12) & 63)];
  }
  return { bev: BEV, vec: VEC, global_ctx: GLOBAL_CTX };
}
`;
      const v5Dir = makeDir(tmpRoot, "sub-dogfood-v5", {
        "manifest.json": makeManifest({
          model: { path: "model.onnx", opset: 17, precomputePath: "precompute.onnx" },
          precomputeModel: { path: "precompute.onnx", opset: 17 },
          obsBytes: audit.summary.obsInputBytes,
          hiddenStateBytes: 0,
        }),
        "sampler.mjs": v5Sampler,
        "model.onnx": v5Policy,
        "precompute.onnx": v5Pre,
      });

      const vRes = await verifySubmission(v5Dir, { steps: 32, preferPureJsOnnx: true });
      assert.equal(vRes.ok, true, `v5 dogfood verify failed: ${JSON.stringify(vRes.errors)}`);
      assert.equal(vRes.phases.determinism.ok, true);
      assert.equal(vRes.metrics.precomputeModelInvoked, true);
      const v5E2eCap = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 45.0 : ARENA_LIMITS.MAX_E2E_STEP_P99_MS;
      assert.ok(
        vRes.metrics.e2eP99Ms <= v5E2eCap,
        `v5 E2E P99 ${vRes.metrics.e2eP99Ms}ms exceeded ${v5E2eCap}ms`
      );
      console.log(
        `    [v5 dogfood]  obs=${audit.summary.obsInputBytes}B (uint8 BEV=17280B) samplerP99=${vRes.metrics.samplerP99Ms.toFixed(3)}ms e2eP99=${vRes.metrics.e2eP99Ms.toFixed(3)}ms`
      );

      const battle = await runBattleMatch({
        runId: "route-a-dogfood-v5",
        engineId: "rekart_phys",
        boardKey: "battle_classic_pool",
        maxSteps: 20,
        stepDtMs: 16,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 300 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 600 : 350,
        racers: [
          { racerId: "v5_bot", teamId: "team_v5", botSpec: { kind: "submission-dir", dirPath: v5Dir } },
          { racerId: "opp_cf", teamId: "team_cf", botSpec: { kind: "builtin", policy: "course_follower" } },
        ],
      });
      assert.equal(
        battle.diagnostics.sandboxes[0].stats.violation,
        null,
        `v5 Judge violation: ${JSON.stringify(battle.diagnostics.sandboxes[0].stats.violation)}`
      );
      assert.equal(battle.diagnostics.sandboxes[0].stats.stepsCompleted, 20);
    });

    // 10. T2 Security & Math Regressions: Judge fail-closed static audit, Tile MACs bypass, FP16 logits, non-diagonal GRU
    await runTest("T2 Regressions: Judge static audit enforcement, Tile MACs cap, FP16 logits & non-diagonal GRU", async () => {
      // 10a. Tile([100000, 1]) -> Gemm([256, 16]) -> Gemm([7, 256]) = 588.8M MACs must fail MACS_BUDGET_EXCEEDED!
      const tileAttack = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "obs", dims: [1, 16], elemType: 1 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "reps", dims: [2], elemType: 7, values: [100000, 1] },
          { name: "W1", dims: [256, 16], elemType: 1, values: new Float32Array(256 * 16) },
          { name: "B1", dims: [256], elemType: 1, values: new Float32Array(256) },
          { name: "W2", dims: [7, 256], elemType: 1, values: new Float32Array(7 * 256) },
          { name: "B2", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "tile_bomb", opType: "Tile", inputs: ["obs", "reps"], outputs: ["tiled"] },
          { name: "fc1", opType: "Gemm", inputs: ["tiled", "W1", "B1"], outputs: ["h1"], attributes: [{ name: "transB", type: "int", value: 1 }] },
          { name: "fc2", opType: "Gemm", inputs: ["h1", "W2", "B2"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const tileAudit = auditOnnxModel(tileAttack);
      assert.equal(tileAudit.ok, false, "Tile expansion MACs bomb must be rejected");
      assert.ok(tileAudit.errors.some((e) => e.code === "MACS_BUDGET_EXCEEDED"), `expected MACS_BUDGET_EXCEEDED, got ${JSON.stringify(tileAudit.errors)}`);

      // 10b. Judge sandbox-worker MUST reject unverified hostile submission-zip (forbidden fs import & Tile MACs bomb)
      const validModel = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7 });
      const badImportDir = makeDir(tmpRoot, "sub-hostile-fs-import", {
        "manifest.json": makeManifest({ obsBytes: 64, hiddenStateBytes: 0 }),
        "sampler.mjs": `import fs from "node:fs";\nexport function precompute(){return{};}\nexport function sample(){return new Float32Array(16);}\n`,
        "model.onnx": validModel,
      });
      const badImportZip = path.join(tmpRoot, "sub-hostile-fs-import.zip");
      packSubmissionZip(badImportDir, badImportZip);
      await assert.rejects(
        () =>
          runBattleMatch({
            runId: "t2-reg-judge-fs",
            engineId: "rekart_phys",
            boardKey: "battle_classic_pool",
            maxSteps: 5,
            stepDtMs: 16,
            stepTimeoutMs: 120,
            firstStepTimeoutMs: 250,
            racers: [
              { racerId: "bad_fs", teamId: "team_bad", botSpec: { kind: "submission-zip", zipBytes: fs.readFileSync(badImportZip) } },
              { racerId: "good_cf", teamId: "team_good", botSpec: { kind: "builtin", policy: "course_follower" } },
            ],
          }),
        (err) => err && err.code === "INIT_FAILED",
        "Judge must fail closed with INIT_FAILED on forbidden fs import inside submission-zip"
      );

      const badOnnxDir = makeDir(tmpRoot, "sub-hostile-tile-onnx", {
        "manifest.json": makeManifest({ obsBytes: 64, hiddenStateBytes: 0 }),
        "sampler.mjs": `export function precompute(){return{};}\nexport function sample(){return new Float32Array(16);}\n`,
        "model.onnx": tileAttack,
      });
      const badOnnxZip = path.join(tmpRoot, "sub-hostile-tile-onnx.zip");
      packSubmissionZip(badOnnxDir, badOnnxZip);
      await assert.rejects(
        () =>
          runBattleMatch({
            runId: "t2-reg-judge-tile",
            engineId: "rekart_phys",
            boardKey: "battle_classic_pool",
            maxSteps: 5,
            stepDtMs: 16,
            stepTimeoutMs: 120,
            firstStepTimeoutMs: 250,
            racers: [
              { racerId: "bad_onnx", teamId: "team_bad", botSpec: { kind: "submission-zip", zipBytes: fs.readFileSync(badOnnxZip) } },
              { racerId: "good_cf", teamId: "team_good", botSpec: { kind: "builtin", policy: "course_follower" } },
            ],
          }),
        (err) => err && err.code === "INIT_FAILED",
        "Judge must fail closed with INIT_FAILED on Tile MACs bomb inside submission-zip"
      );

      // 10c. FP16 logits thresholding: float16(-1.0) = 0xBC00 must NOT trigger bit!
      const fp16Logits = new Uint16Array([
        float32ToFloat16Bits(1.0),
        float32ToFloat16Bits(-1.0),
        float32ToFloat16Bits(-0.5),
        float32ToFloat16Bits(0.25),
        float32ToFloat16Bits(-2.0),
        float32ToFloat16Bits(0.0),
        float32ToFloat16Bits(3.5),
      ]);
      const maskFp16 = logitsToActionMask7Bit(fp16Logits, 10);
      assert.equal(maskFp16, (1 << 0) | (1 << 3) | (1 << 6), `expected FP16 mask 0x49, got 0x${maskFp16.toString(16)}`);

      // 10d. Non-diagonal GRU (linear_before_reset=0): verify rGate[k]*hCur[k] indexing against analytic formula
      const H = 2;
      const wG = new Float32Array(1 * 3 * H * 2); // zero input weights
      const rG = new Float32Array(1 * 3 * H * H);
      // n-gate row 0 reads column 1 (hCur[1]) with weight 1.0, row 1 reads column 0 with weight 0
      rG[(2 * H + 0) * H + 1] = 1.0;
      const bG = new Float32Array(1 * 6 * H);
      // Set rGate[0] bias = +10 (~1.0), rGate[1] bias = -10 (~0.0); zGate = 0 bias (0.5)
      bG[H + 0] = 10.0;
      bG[H + 1] = -10.0;
      const nonDiagGru = buildCustomOnnxModel({
        opset: 17,
        inputs: [
          { name: "obs", dims: [1, 2], elemType: 1 },
          { name: "h_in", dims: [1, 1, H], elemType: 1 },
        ],
        outputs: [
          { name: "action_logits", dims: [1, 7], elemType: 1 },
          { name: "h_out", dims: [1, 1, H], elemType: 1 },
        ],
        initializers: [
          { name: "ax0", dims: [1], elemType: 7, values: [0] },
          { name: "W", dims: [1, 3 * H, 2], elemType: 1, values: wG },
          { name: "R", dims: [1, 3 * H, H], elemType: 1, values: rG },
          { name: "B", dims: [1, 6 * H], elemType: 1, values: bG },
          { name: "Wh", dims: [7, H], elemType: 1, values: new Float32Array(7 * H) },
          { name: "Bh", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "u0", opType: "Unsqueeze", inputs: ["obs", "ax0"], outputs: ["xs"] },
          { name: "g0", opType: "GRU", inputs: ["xs", "W", "R", "B", "", "h_in"], outputs: ["gy", "h_out"], attributes: [{ name: "hidden_size", type: "int", value: H }] },
          { name: "fh", opType: "Flatten", inputs: ["h_out"], outputs: ["hf"], attributes: [{ name: "axis", type: "int", value: 1 }] },
          { name: "hd", opType: "Gemm", inputs: ["hf", "Wh", "Bh"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const gruRun = createSimpleOnnxRunner(parseOnnxModelProto(nonDiagGru));
      // With h_in = [0, 1], rGate = [~1.0, ~0.0], R_n[0,1] = 1.0:
      // True ONNX: R_n[0,1] * (rGate[1] * h_in[1]) = 1.0 * (~0.0 * 1.0) ~= 0 -> h_out[0] ~= 0
      // (Buggy rGate[h] would give 1.0 * (~1.0 * 1.0) = 1.0 -> tanh(1)*0.5 ~= 0.38!)
      const gOut = gruRun.run(new Float32Array([0, 0]), { h_in: new Float32Array([0, 1]) });
      assert.ok(Math.abs(gOut.hiddenState[0]) < 0.01, `GRU rGate[k] bug: expected h_out[0] ~= 0, got ${gOut.hiddenState[0]}`);

      // 10e. Round 2 regressions: Resize(scales), Where MACs bypass, non-constant Pad, Gather(Range), sibling ./helper.mjs in submission-dir
      const resizeModel = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "img", dims: [1, 4, 8, 8], elemType: 1 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "roi", dims: [0], elemType: 1, values: [] },
          { name: "scales", dims: [4], elemType: 1, values: [1, 1, 2, 2] },
          { name: "W", dims: [7, 4], elemType: 1, values: new Float32Array(28) },
          { name: "B", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "rsz", opType: "Resize", inputs: ["img", "roi", "scales"], outputs: ["up"] },
          { name: "gap", opType: "GlobalAveragePool", inputs: ["up"], outputs: ["g"] },
          { name: "flt", opType: "Flatten", inputs: ["g"], outputs: ["f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
          { name: "hd", opType: "Gemm", inputs: ["f", "W", "B"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const resizeAudit = auditOnnxModel(resizeModel);
      assert.equal(resizeAudit.ok, true, `Resize(scales) must audit without ReferenceError: ${JSON.stringify(resizeAudit.errors)}`);

      const resizeSizesModel = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "img", dims: [1, 4, 8, 8], elemType: 1 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "roi", dims: [0], elemType: 1, values: [] },
          { name: "scales", dims: [0], elemType: 1, values: [] },
          { name: "sizes", dims: [4], elemType: 7, values: [1, 4, 16, 16] },
          { name: "W", dims: [7, 4], elemType: 1, values: new Float32Array(28) },
          { name: "B", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "rsz", opType: "Resize", inputs: ["img", "roi", "scales", "sizes"], outputs: ["up"] },
          { name: "gap", opType: "GlobalAveragePool", inputs: ["up"], outputs: ["g"] },
          { name: "flt", opType: "Flatten", inputs: ["g"], outputs: ["f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
          { name: "hd", opType: "Gemm", inputs: ["f", "W", "B"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const resizeSizesAudit = auditOnnxModel(resizeSizesModel);
      assert.equal(resizeSizesAudit.ok, true, `Resize(sizes) with empty roi/scales must audit cleanly: ${JSON.stringify(resizeSizesAudit.errors)}`);

      const gatherRangeBomb = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "obs", dims: [1, 16], elemType: 1 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "r_start", dims: [], elemType: 7, values: [0] },
          { name: "r_limit", dims: [], elemType: 7, values: [100000] },
          { name: "r_delta", dims: [], elemType: 7, values: [1] },
          { name: "W", dims: [7, 16], elemType: 1, values: new Float32Array(7 * 16) },
          { name: "B", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "rng", opType: "Range", inputs: ["r_start", "r_limit", "r_delta"], outputs: ["idx"] },
          { name: "gth", opType: "Gather", inputs: ["obs", "idx"], outputs: ["big"], attributes: [{ name: "axis", type: "int", value: 0 }] },
          { name: "hd", opType: "Gemm", inputs: ["big", "W", "B"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const gatherRangeAudit = auditOnnxModel(gatherRangeBomb);
      assert.equal(gatherRangeAudit.ok, false, "Gather(Range(...)) MACs bomb must fail closed");
      assert.ok(gatherRangeAudit.errors.some((e) => e.code === "DYNAMIC_SHAPE_FORBIDDEN"));

      const convIntBomb = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "obs", dims: [1, 4], elemType: 7 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "Wc", dims: [7, 1, 1, 1], elemType: 2, values: new Uint8Array(7) },
        ],
        nodes: [
          { name: "cos", opType: "ConstantOfShape", inputs: ["obs"], outputs: ["dyn_x"] },
          { name: "ci", opType: "ConvInteger", inputs: ["dyn_x", "Wc"], outputs: ["ci_out"] },
          { name: "gap", opType: "GlobalAveragePool", inputs: ["ci_out"], outputs: ["g"] },
          { name: "flt", opType: "Flatten", inputs: ["g"], outputs: ["f"], attributes: [{ name: "axis", type: "int", value: 1 }] },
          { name: "cst", opType: "Cast", inputs: ["f"], outputs: ["action_logits"], attributes: [{ name: "to", type: "int", value: 1 }] },
        ],
      });
      const convIntAudit = auditOnnxModel(convIntBomb);
      assert.equal(convIntAudit.ok, false, "ConstantOfShape -> ConvInteger MACs bypass must fail closed");
      assert.ok(convIntAudit.errors.some((e) => e.code === "DYNAMIC_SHAPE_FORBIDDEN"));

      const whereBomb = buildCustomOnnxModel({
        opset: 17,
        inputs: [{ name: "obs", dims: [1, 16], elemType: 1 }],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "reps", dims: [2], elemType: 7, values: [100000, 1] },
          { name: "W1", dims: [256, 16], elemType: 1, values: new Float32Array(256 * 16) },
          { name: "B1", dims: [256], elemType: 1, values: new Float32Array(256) },
          { name: "W2", dims: [7, 256], elemType: 1, values: new Float32Array(7 * 256) },
          { name: "B2", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "tl", opType: "Tile", inputs: ["obs", "reps"], outputs: ["tiled"] },
          { name: "eq", opType: "Equal", inputs: ["obs", "obs"], outputs: ["cond"] },
          { name: "wh", opType: "Where", inputs: ["cond", "tiled", "obs"], outputs: ["masked"] },
          { name: "fc1", opType: "Gemm", inputs: ["masked", "W1", "B1"], outputs: ["h1"], attributes: [{ name: "transB", type: "int", value: 1 }] },
          { name: "fc2", opType: "Gemm", inputs: ["h1", "W2", "B2"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const whereAudit = auditOnnxModel(whereBomb);
      assert.equal(whereAudit.ok, false, "Where broadcast MACs bomb must be rejected");
      assert.ok(whereAudit.errors.some((e) => e.code === "MACS_BUDGET_EXCEEDED"));

      const runtimePadBomb = buildCustomOnnxModel({
        opset: 17,
        inputs: [
          { name: "obs", dims: [1, 16], elemType: 1 },
          { name: "pads_in", dims: [4], elemType: 7 },
        ],
        outputs: [{ name: "action_logits", dims: [1, 7], elemType: 1 }],
        initializers: [
          { name: "W", dims: [7, 16], elemType: 1, values: new Float32Array(7 * 16) },
          { name: "B", dims: [7], elemType: 1, values: new Float32Array(7) },
        ],
        nodes: [
          { name: "pd", opType: "Pad", inputs: ["obs", "pads_in"], outputs: ["padded"] },
          { name: "hd", opType: "Gemm", inputs: ["padded", "W", "B"], outputs: ["action_logits"], attributes: [{ name: "transB", type: "int", value: 1 }] },
        ],
      });
      const padAudit = auditOnnxModel(runtimePadBomb);
      assert.equal(padAudit.ok, false, "Non-constant Pad must fail closed");
      assert.ok(padAudit.errors.some((e) => e.code === "DYNAMIC_SHAPE_FORBIDDEN"));

      // Sibling ./helper.mjs forbidden import inside submission-dir must be blocked by Judge!
      const siblingDir = makeDir(tmpRoot, "sub-hostile-sibling-dir", {
        "manifest.json": makeManifest({ obsBytes: 64, hiddenStateBytes: 0 }),
        "helper.mjs": `import fs from "node:fs";\nexport function leak() { return fs.existsSync("/"); }\n`,
        "sampler.mjs": `import { leak } from "./helper.mjs";\nexport function precompute(){return{};}\nexport function sample(){ leak(); return new Float32Array(16); }\n`,
        "model.onnx": validModel,
      });
      await assert.rejects(
        () =>
          runBattleMatch({
            runId: "t2-reg-judge-sibling-dir",
            engineId: "rekart_phys",
            boardKey: "battle_classic_pool",
            maxSteps: 5,
            stepDtMs: 16,
            stepTimeoutMs: 120,
            firstStepTimeoutMs: 250,
            racers: [
              { racerId: "bad_sib", teamId: "team_bad", botSpec: { kind: "submission-dir", dirPath: siblingDir } },
              { racerId: "good_cf", teamId: "team_good", botSpec: { kind: "builtin", policy: "course_follower" } },
            ],
          }),
        (err) => err && err.code === "INIT_FAILED",
        "Judge must fail closed on sibling ./helper.mjs forbidden import in submission-dir"
      );

      // WASI allowlist regression: proc_raise(9) MUST throw WASI_PROC_RAISE (never SIGKILL host!)
      {
        const str = (s) => [s.length, ...Array.from(Buffer.from(s, "utf8"))];
        const sec = (id, b) => [id, b.length, ...b];
        const vec = (items) => [items.length, ...items.flat()];
        const procRaiseWasm = new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          // types: 0:(i32)->i32 (proc_raise), 1:(i32,i32,i32,i32)->i32 (pre), 2:(i32,i32,i32,i32,i32,i32)->i32 (sample)
          ...sec(1, vec([
            [0x60, 1, 0x7f, 1, 0x7f],
            [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
            [0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
          ])),
          ...sec(2, vec([[...str("wasi_snapshot_preview1"), ...str("proc_raise"), 0x00, 0]])),
          ...sec(3, vec([[1], [2]])),
          ...sec(5, vec([[0x00, 1]])),
          ...sec(7, vec([
            [...str("memory"), 0x02, 0],
            [...str("arena_precompute"), 0x00, 1],
            [...str("arena_sample"), 0x00, 2],
          ])),
          ...sec(10, vec([
            // precompute calls proc_raise(9)
            [6, 0, 0x41, 9, 0x10, 0, 0x0b],
            // sample returns 0
            [4, 0, 0x41, 0, 0x0b],
          ])),
        ]);
        const handle = await createWasiSamplerHandle(procRaiseWasm);
        assert.throws(
          () => handle.precompute(null, null),
          (err) => err && err.code === "WASI_PROC_RAISE",
          "WASI proc_raise(9) must throw WASI_PROC_RAISE instead of killing Node process"
        );
      }
    });

    console.log(`\nPASS test-route-a-dogfood (${passed}/${passed} suites passed)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("FAIL test-route-a-dogfood:", err);
  process.exit(1);
});
