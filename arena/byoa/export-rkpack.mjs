#!/usr/bin/env node
/*
 * ReKart Arena — Zero-Key Local BYOA / Demo -> `.rkpack` Converter.
 *
 * Converts either the built-in CC0 Demo track (`--demo`) or any locally unpacked
 * BYOA physics pack (`--pack <dir>`) into standard RKPK v1 `.rkpack` files ready
 * for 0-ULP GPU vectorized simulation (`ArenaGpuEnv`, Apple Metal & NVIDIA CUDA).
 *
 * Single source of truth:
 *   - Uses `buildSyntheticArenaTrack()` (`arena/cli/rekart-arena-verify.mjs`) for `--demo`.
 *   - Uses `loadByoaTrackRuntime()` + `resolveByoaKartSpec()` (`arena/byoa/track-runtime.mjs`)
 *     for `--pack <dir>`, guaranteeing identical geometry, sidecars, rail blobs, obstacles,
 *     and start pose to `rekart-arena verify` and the Open Judge (`rekart_phys.wasm`).
 *   - Captures post-reset `g_step_io` + `g_step_query` directly from `rekart_phys.wasm`.
 *   - Zero external npm dependencies; zero private files; zero decryption keys.
 *
 * Usage:
 *   node arena/byoa/export-rkpack.mjs --demo --out ./rkpacks
 *   node arena/byoa/export-rkpack.mjs --pack ./my-byoa-pack --track <id> --out ./rkpacks
 *   node arena/byoa/export-rkpack.mjs --pack ./my-byoa-pack --all --kart <kartId> --out ./rkpacks
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  resolveArenaCarResetOptions,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import * as courseActions from "../../WebClient/public/engine/rekart-phys-course-actions.js";
import * as obsMod from "../../WebClient/public/engine/rekart-phys-obstacles.js";
import { stepConfigIoIndex, stepFlagIoIndex } from "../../WebClient/public/engine/rekart-phys-step.js";
import {
  buildSyntheticArenaTrack,
  createLiveArenaTestEngine,
} from "../cli/rekart-arena-verify.mjs";
import {
  loadByoaTrackRuntime,
  resolveByoaKartSpec,
} from "./track-runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_WASM_PATH = path.join(REPO_ROOT, "WebClient", "public", "assets", "rekart_phys.wasm");
const DEFAULT_DEMO_KART_PATH = path.join(
  REPO_ROOT,
  "WebClient",
  "public",
  "assets",
  "demo-pack",
  "karts",
  "demo_kart.json"
);

export const RKPK_MAGIC = 0x4b504b52; // "RKPK" little-endian
export const RKPK_VERSION = 1;
export const RKPK_HEADER_BYTES = 256;
export const COURSE_POINT_FLOATS = 24; // v3 course_point layout (96 B)
export const GOLDEN_RECORD_FLOATS = 16; // 64 B per golden frame

export const RKPK_FLAG_HAS_RAIL = 1 << 0;
export const RKPK_FLAG_HAS_BRANCHES = 1 << 1;
export const RKPK_FLAG_HAS_GOLDEN = 1 << 2;
export const RKPK_FLAG_OPEN_COURSE = 1 << 4;
export const RKPK_FLAG_HAS_OBS = 1 << 5;
export const RKPK_FLAG_HAS_PORTALS = 1 << 6;
export const RKPK_FLAG_HAS_V3_COURSE = 1 << 7;
export const RKPK_FLAG_HAS_RESET_META = 1 << 8;
export const RKPK_FLAG_ARENA_IMMEDIATE_RELEASE = 1 << 10;
export const RKPK_FLAG_ARENA_STANDING_GO = 1 << 11;
export const RKPK_FLAG_LAP_COUNT_SHIFT = 12;
export const RKPK_FLAG_HAS_KART_EXT = 1 << 16;
export const RKEX_MAGIC = 0x58454b52; // "RKEX" little-endian
export const RKEX_VERSION = 1;
export const RKEX_BYTES = 64;

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function align8(n) {
  return (n + 7) & ~7;
}

function writeStringField(buf, offset, maxBytes, str) {
  const raw = Buffer.from(String(str || ""), "utf8");
  const n = Math.min(raw.length, maxBytes - 1);
  raw.copy(buf, offset, 0, n);
  buf[offset + n] = 0;
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function vec3Sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vec3Len(v) {
  return Math.hypot(v[0], v[1], v[2]);
}

function vec3Dist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function vec3Norm(v, fallback = [0, 1, 0]) {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(l) || l <= 1e-8) return fallback.slice();
  return [v[0] / l, v[1] / l, v[2] / l];
}

function toWorldPoint(pt, transform) {
  const tr = transform || { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false };
  const dx = Number(pt[0]) - tr.centerX;
  return [
    tr.mirrorX ? -dx : dx,
    Number(pt[1]) - tr.centerY,
    Number(pt[2]) - tr.groundZ,
  ];
}

function toWorldDir(dir, transform) {
  const tr = transform || { mirrorX: false };
  return vec3Norm([
    tr.mirrorX ? -Number(dir[0]) : Number(dir[0]),
    Number(dir[1]),
    Number(dir[2]),
  ]);
}

/**
 * Pack `createTrackObstacles` runtime into the compact RKOB v2/v3 binary chunk
 * consumed by `rekart_phys_host_obstacles_load` (0-ULP parity with `rekart_phys.wasm`).
 * Emits RKOB v3 when animated `movableTrackMeshes` are present, otherwise v2.
 */
export function packRkobV2Buffer(obsData, transform, movableTrackMeshes = null) {
  if (!obsData) return Buffer.alloc(0);
  const tr = transform || { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false };
  const movOpts =
    movableTrackMeshes &&
    ((movableTrackMeshes instanceof Map && movableTrackMeshes.size > 0) ||
      (Array.isArray(movableTrackMeshes) && movableTrackMeshes.length > 0))
      ? { movableTrackMeshes }
      : undefined;
  const rt = obsMod.createTrackObstacles(obsData, tr, movOpts);
  if (
    !rt ||
    (rt.collidableTriangleCount <= 0 &&
      rt.eventObjectCount <= 0 &&
      !(rt.movableTrackTriCount > 0))
  ) {
    return Buffer.alloc(0);
  }

  const keptObs = [];
  const packedNodes = [];
  const packedMeshes = [];
  const keptEvents = [];
  const packedEvtNodes = [];
  const packedEvtMeshes = [];
  const keptMovables = [];
  const packedMovNodes = [];
  const packedMovMeshes = [];
  const animF64 = [];
  const posF32 = [];
  const idxU32 = [];

  const pushAnim = (arr) => {
    if (!arr || !arr.length) return [0, 0];
    const o = animF64.length;
    for (let k = 0; k < arr.length; k += 1) animF64.push(Number(arr[k]));
    return [o, arr.length];
  };

  const channelTimeRange = (ch, anim) => {
    if (ch && Number.isFinite(ch.endMs)) {
      return [Number.isFinite(ch.startMs) ? Number(ch.startMs) : 0.0, Number(ch.endMs)];
    }
    const s = anim && Number.isFinite(anim.startMs) ? Number(anim.startMs) : 0.0;
    const e = anim && Number.isFinite(anim.endMs)
      ? Number(anim.endMs)
      : (anim && anim.durationMs > 0 ? Number(anim.durationMs) : 0.0);
    return [s, e];
  };

  const packNode = (nd, dstArr) => {
    const raw = nd.raw;
    const anim = raw.anim;
    const hasMatrix = Array.isArray(raw.matrix) && raw.matrix.length === 16 && !anim ? 1 : 0;
    const trLocal = raw.transform || {
      r: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      t: [0, 0, 0],
      s: [1, 1, 1],
    };
    const [tOff, tLen] = anim && anim.trans && anim.trans.keys ? pushAnim(anim.trans.keys) : [0, 0];
    const [ts, te] = anim && anim.trans ? channelTimeRange(anim.trans, anim) : [0.0, 0.0];
    const transKind = anim && anim.trans
      ? (anim.trans.kind === 0 ? 0 : (anim.trans.kind === 3 ? 3 : 1))
      : 1;
    let rotKind = 0;
    let rOff = 0;
    let rLen = 0;
    const axOff = [0, 0, 0];
    const axLen = [0, 0, 0];
    const axKind = [0, 0, 0];
    const [rs, re] = anim && anim.rot ? channelTimeRange(anim.rot, anim) : [0.0, 0.0];
    if (anim && anim.rot) {
      if (anim.rot.kind === 1 && anim.rot.keys) {
        rotKind = 1;
        [rOff, rLen] = pushAnim(anim.rot.keys);
      } else if (anim.rot.kind === 4 && Array.isArray(anim.rot.axes)) {
        rotKind = 4;
        for (let a = 0; a < 3; a += 1) {
          const ax = anim.rot.axes[a];
          if (Array.isArray(ax)) {
            axKind[a] = 0;
            [axOff[a], axLen[a]] = pushAnim(ax);
          } else if (ax && Array.isArray(ax.keys)) {
            axKind[a] = Number.isFinite(ax.kind) ? (ax.kind >>> 0) : 0;
            [axOff[a], axLen[a]] = pushAnim(ax.keys);
          }
        }
      }
    }
    const [sOff, sLen] = anim && anim.scale && anim.scale.keys ? pushAnim(anim.scale.keys) : [0, 0];
    const [ss, se] = anim && anim.scale ? channelTimeRange(anim.scale, anim) : [0.0, 0.0];
    const scaleKind = anim && anim.scale
      ? (anim.scale.kind === 0 ? 0 : (anim.scale.kind === 3 ? 3 : 1))
      : 0;
    dstArr.push({
      parentIdx: nd.parentIndex,
      hasAnim: anim ? 1 : 0,
      hasMatrix,
      r: trLocal.r,
      t: trLocal.t,
      s: trLocal.s,
      matrix: hasMatrix ? raw.matrix : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      animSpeed: anim && Number.isFinite(anim.speed) ? Number(anim.speed) : 1.0,
      animDurMs: anim && anim.durationMs > 0 ? Number(anim.durationMs) : 0.0,
      animPhase: anim && Number.isFinite(anim.phase) ? Number(anim.phase) : 0.0,
      cycleType: anim && Number.isFinite(anim.cycleType) ? (anim.cycleType >>> 0) : 0,
      ts, te, rs, re, ss, se,
      transKind, scaleKind, axKind,
      tOff, tLen, rotKind, rOff, rLen, axOff, axLen, sOff, sLen,
    });
  };

  const writeNodeV2 = (buf, cur, nd) => {
    buf.writeInt32LE(nd.parentIdx, cur + 0);
    buf.writeUInt32LE(nd.hasAnim, cur + 4);
    for (let k = 0; k < 9; k += 1) buf.writeDoubleLE(nd.r[k], cur + 8 + k * 8);
    for (let k = 0; k < 3; k += 1) buf.writeDoubleLE(nd.t[k], cur + 80 + k * 8);
    for (let k = 0; k < 3; k += 1) buf.writeDoubleLE(nd.s[k], cur + 104 + k * 8);
    buf.writeDoubleLE(nd.animSpeed, cur + 128);
    buf.writeDoubleLE(nd.animDurMs, cur + 136);
    buf.writeUInt32LE(nd.tOff, cur + 144);
    buf.writeUInt32LE(nd.tLen, cur + 148);
    buf.writeUInt32LE(nd.rotKind, cur + 152);
    buf.writeUInt32LE(nd.rOff, cur + 156);
    buf.writeUInt32LE(nd.rLen, cur + 160);
    buf.writeUInt32LE(nd.axOff[0], cur + 164);
    buf.writeUInt32LE(nd.axLen[0], cur + 168);
    buf.writeUInt32LE(nd.axOff[1], cur + 172);
    buf.writeUInt32LE(nd.axLen[1], cur + 176);
    buf.writeUInt32LE(nd.axOff[2], cur + 180);
    buf.writeUInt32LE(nd.axLen[2], cur + 184);
    buf.writeUInt32LE(nd.sOff, cur + 188);
    buf.writeUInt32LE(nd.sLen, cur + 192);
    buf.writeUInt32LE(nd.hasMatrix, cur + 196);
    buf.writeDoubleLE(nd.animPhase, cur + 200);
    buf.writeDoubleLE(nd.ts, cur + 208);
    buf.writeDoubleLE(nd.te, cur + 216);
    buf.writeDoubleLE(nd.rs, cur + 224);
    buf.writeDoubleLE(nd.re, cur + 232);
    buf.writeDoubleLE(nd.ss, cur + 240);
    buf.writeDoubleLE(nd.se, cur + 248);
    buf.writeUInt32LE(nd.cycleType, cur + 256);
    buf.writeUInt32LE(nd.transKind, cur + 260);
    buf.writeUInt32LE(nd.scaleKind, cur + 264);
    buf.writeUInt32LE(nd.axKind[0], cur + 268);
    buf.writeUInt32LE(nd.axKind[1], cur + 272);
    buf.writeUInt32LE(nd.axKind[2], cur + 276);
    for (let k = 0; k < 16; k += 1) buf.writeDoubleLE(Number(nd.matrix[k]), cur + 280 + k * 8);
    return cur + 408;
  };

  const writeMeshV2 = (buf, cur, m) => {
    buf.writeUInt32LE(m.nodeIdx, cur + 0);
    buf.writeUInt32LE(m.posOff, cur + 4);
    buf.writeUInt32LE(m.idxOff, cur + 8);
    buf.writeUInt32LE(m.triCount, cur + 12);
    buf.writeUInt32LE(m.worldTriOffset, cur + 16);
    buf.writeUInt32LE(m.pressFlags >>> 0, cur + 20);
    buf.writeFloatLE(m.velFactor, cur + 24);
    buf.writeUInt32LE((m.meshIndex || 0) >>> 0, cur + 28);
    return cur + 32;
  };

  for (const obs of rt.obstacles) {
    if (obs.colEnd <= obs.colStart) continue;
    const nodeStart = packedNodes.length;
    const meshStart = packedMeshes.length;
    for (const nd of obs.nodes) packNode(nd, packedNodes);
    for (let ci = obs.colStart; ci < obs.colEnd; ci += 1) {
      const cm = rt.collidableMeshes[ci];
      const pOff = posF32.length;
      for (let k = 0; k < cm.positions.length; k += 1) posF32.push(Number(cm.positions[k]));
      const iOff = idxU32.length;
      for (let k = 0; k < cm.indices.length; k += 1) idxU32.push(cm.indices[k] >>> 0);
      packedMeshes.push({
        nodeIdx: cm.nodeIndex,
        posOff: pOff,
        idxOff: iOff,
        triCount: cm.triCount,
        worldTriOffset: cm.worldTriOffset,
        pressFlags: cm.pressFlags || 0,
        velFactor: Number.isFinite(cm.velFactor) ? Number(cm.velFactor) : 1.0,
      });
    }
    keptObs.push({
      animated: obs.animated ? 1 : 0,
      nodeStart,
      nodeCount: obs.nodes.length,
      meshStart,
      meshCount: obs.colEnd - obs.colStart,
    });
  }

  if (Array.isArray(rt.events)) {
    for (const ev of rt.events) {
      if (ev.meshEnd <= ev.meshStart || ev.triCount <= 0) continue;
      const nodeStart = packedEvtNodes.length;
      const meshStart = packedEvtMeshes.length;
      for (const nd of ev.nodes) packNode(nd, packedEvtNodes);
      for (let mi = ev.meshStart; mi < ev.meshEnd; mi += 1) {
        const em = rt.eventMeshes[mi];
        const pOff = posF32.length;
        for (let k = 0; k < em.positions.length; k += 1) posF32.push(Number(em.positions[k]));
        const iOff = idxU32.length;
        for (let k = 0; k < em.indices.length; k += 1) idxU32.push(em.indices[k] >>> 0);
        packedEvtMeshes.push({
          nodeIdx: em.nodeIndex,
          posOff: pOff,
          idxOff: iOff,
          triCount: em.triCount,
          worldTriOffset: em.worldTriOffset,
          pressFlags: 0,
          velFactor: 0.0,
        });
      }
      keptEvents.push({
        animated: ev.animated ? 1 : 0,
        nodeStart,
        nodeCount: ev.nodes.length,
        meshStart,
        meshCount: ev.meshEnd - ev.meshStart,
        triStart: ev.triStart,
        triCount: ev.triCount,
        flags: ev.flags >>> 0,
        gravity: Number.isFinite(ev.gravity) ? Number(ev.gravity) : 1.0,
        scale: Number.isFinite(ev.scale) ? Number(ev.scale) : 100.0,
      });
    }
  }

  if (rt.movableTrackTriCount > 0 && Array.isArray(rt.movableTrackMeshes)) {
    for (const obs of rt.obstacles) {
      if (obs.movEnd <= obs.movStart) continue;
      const nodeStart = packedMovNodes.length;
      const meshStart = packedMovMeshes.length;
      for (const nd of obs.nodes) packNode(nd, packedMovNodes);
      for (let mi = obs.movStart; mi < obs.movEnd; mi += 1) {
        const mm = rt.movableTrackMeshes[mi];
        const pOff = posF32.length;
        for (let k = 0; k < mm.positions.length; k += 1) posF32.push(Number(mm.positions[k]));
        const iOff = idxU32.length;
        for (let k = 0; k < mm.indices.length; k += 1) idxU32.push(mm.indices[k] >>> 0);
        packedMovMeshes.push({
          nodeIdx: mm.nodeIndex,
          posOff: pOff,
          idxOff: iOff,
          triCount: mm.triCount,
          worldTriOffset: mm.worldTriOffset,
          pressFlags: 0,
          velFactor: 1.0,
          meshIndex: mm.meshIndex >>> 0,
        });
      }
      keptMovables.push({
        animated: obs.animated ? 1 : 0,
        nodeStart,
        nodeCount: obs.nodes.length,
        meshStart,
        meshCount: obs.movEnd - obs.movStart,
      });
    }
  }

  const hasMovables = keptMovables.length > 0 && (rt.movableTrackTriCount || 0) > 0;
  const rkobVersion = hasMovables ? 3 : 2;
  const hdrBytes = hasMovables ? 96 : 80;
  const totalBytes =
    hdrBytes +
    keptObs.length * 24 +
    packedNodes.length * 408 +
    packedMeshes.length * 32 +
    keptEvents.length * 40 +
    packedEvtNodes.length * 408 +
    packedEvtMeshes.length * 32 +
    (hasMovables
      ? (keptMovables.length * 24 + packedMovNodes.length * 408 + packedMovMeshes.length * 32)
      : 0) +
    animF64.length * 8 +
    posF32.length * 4 +
    idxU32.length * 4;
  const obsBuf = Buffer.alloc(totalBytes);
  obsBuf.writeUInt32LE(0x424f4b52, 0); // "RKOB"
  obsBuf.writeUInt32LE(rkobVersion, 4); // RKOB v2 (or v3 with movable track surfaces)
  obsBuf.writeDoubleLE(rt.transform.centerX, 8);
  obsBuf.writeDoubleLE(rt.transform.centerY, 16);
  obsBuf.writeDoubleLE(rt.transform.groundZ, 24);
  obsBuf.writeUInt32LE(rt.transform.mirrorX ? 1 : 0, 32);
  obsBuf.writeUInt32LE(keptObs.length, 36);
  obsBuf.writeUInt32LE(packedNodes.length, 40);
  obsBuf.writeUInt32LE(packedMeshes.length, 44);
  obsBuf.writeUInt32LE(rt.collidableTriangleCount, 48);
  obsBuf.writeUInt32LE(animF64.length, 52);
  obsBuf.writeUInt32LE(posF32.length, 56);
  obsBuf.writeUInt32LE(idxU32.length, 60);
  obsBuf.writeUInt32LE(keptEvents.length, 64);
  obsBuf.writeUInt32LE(packedEvtNodes.length, 68);
  obsBuf.writeUInt32LE(packedEvtMeshes.length, 72);
  obsBuf.writeUInt32LE(rt.eventTriangleCount || 0, 76);
  if (hasMovables) {
    obsBuf.writeUInt32LE(keptMovables.length, 80);
    obsBuf.writeUInt32LE(packedMovNodes.length, 84);
    obsBuf.writeUInt32LE(packedMovMeshes.length, 88);
    obsBuf.writeUInt32LE(rt.movableTrackTriCount || 0, 92);
  }

  let cur = hdrBytes;
  for (const o of keptObs) {
    obsBuf.writeUInt32LE(o.animated, cur + 0);
    obsBuf.writeUInt32LE(o.nodeStart, cur + 4);
    obsBuf.writeUInt32LE(o.nodeCount, cur + 8);
    obsBuf.writeUInt32LE(o.meshStart, cur + 12);
    obsBuf.writeUInt32LE(o.meshCount, cur + 16);
    cur += 24;
  }
  for (const nd of packedNodes) cur = writeNodeV2(obsBuf, cur, nd);
  for (const m of packedMeshes) cur = writeMeshV2(obsBuf, cur, m);
  for (const ev of keptEvents) {
    obsBuf.writeUInt32LE(ev.animated, cur + 0);
    obsBuf.writeUInt32LE(ev.nodeStart, cur + 4);
    obsBuf.writeUInt32LE(ev.nodeCount, cur + 8);
    obsBuf.writeUInt32LE(ev.meshStart, cur + 12);
    obsBuf.writeUInt32LE(ev.meshCount, cur + 16);
    obsBuf.writeUInt32LE(ev.triStart, cur + 20);
    obsBuf.writeUInt32LE(ev.triCount, cur + 24);
    obsBuf.writeUInt32LE(ev.flags, cur + 28);
    obsBuf.writeFloatLE(ev.gravity, cur + 32);
    obsBuf.writeFloatLE(ev.scale, cur + 36);
    cur += 40;
  }
  for (const nd of packedEvtNodes) cur = writeNodeV2(obsBuf, cur, nd);
  for (const m of packedEvtMeshes) cur = writeMeshV2(obsBuf, cur, m);
  if (hasMovables) {
    for (const o of keptMovables) {
      obsBuf.writeUInt32LE(o.animated, cur + 0);
      obsBuf.writeUInt32LE(o.nodeStart, cur + 4);
      obsBuf.writeUInt32LE(o.nodeCount, cur + 8);
      obsBuf.writeUInt32LE(o.meshStart, cur + 12);
      obsBuf.writeUInt32LE(o.meshCount, cur + 16);
      cur += 24;
    }
    for (const nd of packedMovNodes) cur = writeNodeV2(obsBuf, cur, nd);
    for (const m of packedMovMeshes) cur = writeMeshV2(obsBuf, cur, m);
  }
  for (let k = 0; k < animF64.length; k += 1) {
    obsBuf.writeDoubleLE(animF64[k], cur);
    cur += 8;
  }
  for (let k = 0; k < posF32.length; k += 1) {
    obsBuf.writeFloatLE(posF32[k], cur);
    cur += 4;
  }
  for (let k = 0; k < idxU32.length; k += 1) {
    obsBuf.writeUInt32LE(idxU32[k], cur);
    cur += 4;
  }
  return obsBuf;
}

/**
 * Build v3 `course_point` records (24 floats each) preserving exact `routeSections[0].points`
 * vertex coordinates so GPU `query_course_nearest_batch` matches `arena-world-geometry.js`
 * segment-for-segment.
 */
function buildCoursePointsFromRouteSections(routeSections, defaultHalfWidth = 14.0) {
  const sec = Array.isArray(routeSections) && routeSections.length > 0 ? routeSections[0] : null;
  const rawPts = sec && Array.isArray(sec.points) ? sec.points : [];
  if (rawPts.length < 2) {
    return { points: [], totalLen: 0, actualStep: 1.0, closed: false };
  }

  const n = rawPts.length;
  const cumS = new Float64Array(n);
  for (let i = 1; i < n; i += 1) {
    const segLen = vec3Dist(rawPts[i - 1], rawPts[i]);
    // Skip portal jumps > 80m in arc length while keeping exact vertices.
    cumS[i] = cumS[i - 1] + (segLen <= 80.0 ? segLen : 0.0);
  }
  const totalLen = cumS[n - 1];
  const avgStep = n > 1 && totalLen > 0 ? totalLen / (n - 1) : 1.0;
  const closed = vec3Dist(rawPts[0], rawPts[n - 1]) < 0.25;

  const points = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = [Number(rawPts[i][0]) || 0, Number(rawPts[i][1]) || 0, Number(rawPts[i][2]) || 0];
    const nextIdx = i + 1 < n ? i + 1 : i;
    const prevIdx = i > 0 ? i - 1 : 0;
    const tan = i + 1 < n
      ? vec3Norm(vec3Sub(rawPts[nextIdx], rawPts[i]), [0, -1, 0])
      : vec3Norm(vec3Sub(rawPts[i], rawPts[prevIdx]), [0, -1, 0]);
    points[i] = {
      pos: p,
      tan,
      up: [0, 0, 1],
      s: cumS[i],
      distToFinish: Math.max(0, totalLen - cumS[i]),
      curvature: 0.0,
      slope: tan[2],
      halfWidth: defaultHalfWidth,
      branchId: 0,
      forkTargetIdx: -1,
    };
  }
  for (let i = 1; i + 1 < n; i += 1) {
    const t0 = points[i - 1].tan;
    const t1 = points[i + 1].tan;
    let dYaw = Math.atan2(t1[1], t1[0]) - Math.atan2(t0[1], t0[0]);
    while (dYaw > Math.PI) dYaw -= 2 * Math.PI;
    while (dYaw < -Math.PI) dYaw += 2 * Math.PI;
    const ds = Math.max(avgStep, cumS[i + 1] - cumS[i - 1]);
    points[i].curvature = ds > 1e-4 ? dYaw / ds : 0.0;
  }

  return { points, totalLen, actualStep: avgStep, closed };
}

function packCoursePointsBuffer(pts) {
  const arr = new Float32Array(pts.length * COURSE_POINT_FLOATS);
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const b = i * COURSE_POINT_FLOATS;
    arr[b + 0] = p.pos[0];
    arr[b + 1] = p.pos[1];
    arr[b + 2] = p.pos[2];
    arr[b + 3] = p.tan[0];
    arr[b + 4] = p.tan[1];
    arr[b + 5] = p.tan[2];
    arr[b + 6] = p.up[0];
    arr[b + 7] = p.up[1];
    arr[b + 8] = p.up[2];
    arr[b + 9] = p.s;
    arr[b + 10] = p.distToFinish;
    arr[b + 11] = p.curvature;
    arr[b + 12] = p.slope;
    arr[b + 13] = p.halfWidth;
    arr[b + 14] = p.branchId;
    arr[b + 15] = p.forkTargetIdx;
    arr[b + 16] = p.halfWidth; // leftEdgeM
    arr[b + 17] = p.halfWidth; // rightEdgeM
    arr[b + 18] = 0.0; // leftHazard
    arr[b + 19] = 0.0; // rightHazard
    arr[b + 20] = 0.0; // surfaceDrag
    arr[b + 21] = 0.0; // padKind
    arr[b + 22] = 0.0; // padLatOffset
    arr[b + 23] = 0.0; // extra0
  }
  return Buffer.from(arr.buffer);
}

function packPortalsBuffer(graph, transform, coursePts, warpCfgRaw = null) {
  const portals = [];
  if (graph && Array.isArray(graph.elements)) {
    const elemById = new Map(graph.elements.map((e) => [e.id, e]));
    for (const el of graph.elements) {
      if (!el || typeof el.name !== "string") continue;
      if (el.name !== "warpnext" && !el.name.startsWith("warpnext:")) continue;
      if (!Array.isArray(el.next) || el.next.length === 0) continue;
      const targetId = el.next[0];
      const target = elemById.get(targetId);
      if (!target || !Array.isArray(target.path) || !Array.isArray(target.path[0]) || target.path[0].length < 9) {
        continue;
      }
      const rec = target.path[0];
      const wPos = toWorldPoint([rec[0], rec[1], rec[2]], transform);
      const wFwd = toWorldDir([rec[3], rec[4], rec[5]], transform);
      const col1 = [-wFwd[0], -wFwd[1], -wFwd[2]];
      const cross3 = (a, b) => [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
      ];
      let wRight = vec3Norm(cross3(col1, [0, 0, 1]), [1, 0, 0]);
      const wUp = vec3Norm(cross3(wRight, col1), [0, 0, 1]);
      wRight = vec3Norm(wRight, [1, 0, 0]);
      const quat = courseActions.basisToQuaternion(wRight, wFwd, wUp);
      if (!quat) continue;
      const landPos = [
        wPos[0] - 0.2 * wFwd[0],
        wPos[1] - 0.2 * wFwd[1],
        wPos[2] - 0.2 * wFwd[2],
      ];
      let targetCourseIdx = -1;
      let bestDist = Infinity;
      for (let ci = 0; ci < coursePts.length; ci += 1) {
        const d = vec3Dist(coursePts[ci].pos, landPos);
        if (d < bestDist) {
          bestDist = d;
          targetCourseIdx = ci;
        }
      }
      portals.push({
        triggerId: el.id >>> 0,
        targetId: targetId >>> 0,
        targetCourseIdx,
        pos: landPos,
        quat,
        right: wRight,
        up: wUp,
        forward: wFwd,
      });
    }
  }
  const normWarpCfg = courseActions.normalizeWarpConfig(warpCfgRaw);
  const warpCfgBits = (
    (1 << 31) |
    (normWarpCfg.inType === "fairy" ? 1 : 0) |
    (normWarpCfg.outType === "fairy" ? 2 : 0) |
    ((Math.max(0, Math.min(32767, normWarpCfg.outTime | 0)) & 0x7fff) << 16)
  ) >>> 0;
  const buf = Buffer.alloc(portals.length * 80);
  for (let pi = 0; pi < portals.length; pi += 1) {
    const pr = portals[pi];
    const b = pi * 80;
    buf.writeUInt32LE(pr.triggerId, b + 0);
    buf.writeUInt32LE(pr.targetId, b + 4);
    buf.writeInt32LE(pr.targetCourseIdx, b + 8);
    buf.writeUInt32LE(warpCfgBits, b + 12);
    buf.writeFloatLE(pr.pos[0], b + 16);
    buf.writeFloatLE(pr.pos[1], b + 20);
    buf.writeFloatLE(pr.pos[2], b + 24);
    buf.writeFloatLE(pr.quat[0], b + 28);
    buf.writeFloatLE(pr.quat[1], b + 32);
    buf.writeFloatLE(pr.quat[2], b + 36);
    buf.writeFloatLE(pr.quat[3], b + 40);
    buf.writeFloatLE(pr.right[0], b + 44);
    buf.writeFloatLE(pr.right[1], b + 48);
    buf.writeFloatLE(pr.right[2], b + 52);
    buf.writeFloatLE(pr.up[0], b + 56);
    buf.writeFloatLE(pr.up[1], b + 60);
    buf.writeFloatLE(pr.up[2], b + 64);
    buf.writeFloatLE(pr.forward[0], b + 68);
    buf.writeFloatLE(pr.forward[1], b + 72);
    buf.writeFloatLE(pr.forward[2], b + 76);
  }
  return { buf, count: portals.length };
}

function goldenArenaMaskAt(frameIdx) {
  let mask = ARENA_CONTROL_BITS.UP;
  if (frameIdx >= 20 && frameIdx < 36) {
    mask |= ARENA_CONTROL_BITS.RIGHT;
    if (frameIdx >= 24 && frameIdx < 32) mask |= ARENA_CONTROL_BITS.SHIFT;
  } else if (frameIdx >= 36 && frameIdx < 42) {
    mask = (frameIdx === 37 ? 0 : ARENA_CONTROL_BITS.UP) | ARENA_CONTROL_BITS.LEFT;
  } else if (frameIdx >= 48 && frameIdx < 60) {
    mask |= ARENA_CONTROL_BITS.LEFT;
    if (frameIdx >= 52 && frameIdx < 58) mask |= ARENA_CONTROL_BITS.SHIFT;
  }
  return mask;
}

function arenaMaskToLegacyGoldenBits(mask, mirrorX) {
  const up = (mask & ARENA_CONTROL_BITS.UP) ? 1 : 0;
  const down = (mask & ARENA_CONTROL_BITS.DOWN) ? 1 : 0;
  const left = (mask & ARENA_CONTROL_BITS.LEFT) ? 1 : 0;
  const right = (mask & ARENA_CONTROL_BITS.RIGHT) ? 1 : 0;
  const drift = (mask & ARENA_CONTROL_BITS.SHIFT) ? 1 : 0;
  const boost = (mask & ARENA_CONTROL_BITS.CTRL) ? 1 : 0;
  const steer = mirrorX ? (right - left) : (left - right);
  const steerCode = steer < 0 ? 1 : (steer > 0 ? 2 : 0);
  return up | (down << 1) | (steerCode << 2) | (drift << 4) | (boost << 5);
}

/**
 * Export a single track (built-in `--demo` or BYOA `--pack`) to a `.rkpack` file.
 */
export async function exportRkpackTrack({
  demo = false,
  packDir = null,
  trackId = null,
  kartId = "demo_kart",
  nativeCoordinates = true,
  resetMode = null, // "immediate" | "standing-go" | null (auto)
  goldenFrames = 64,
  goldenDtMs = ARENA_STEP_DT_MS,
  outPath = null,
  outDir = null,
} = {}) {
  const isDemo = Boolean(demo || !packDir);
  const resolvedPackDir = !isDemo && packDir ? path.resolve(packDir) : null;

  let trackBundle;
  let graphJson = null;
  let surfTrack = null;
  let propEntry = null;
  let warpCfgRaw = null;

  if (isDemo) {
    trackBundle = buildSyntheticArenaTrack();
    trackBundle.fromByoaPack = false;
    trackBundle.coordinateFrame = "native";
  } else {
    trackBundle = loadByoaTrackRuntime({
      packDir: resolvedPackDir,
      trackId,
      strictTrackLookup: true,
      nativeCoordinates: Boolean(nativeCoordinates),
    });
    if (!trackBundle) {
      throw new Error(`Could not load BYOA track "${trackId || "<default>"}" from ${resolvedPackDir}`);
    }
    const tid = trackBundle.trackId;
    graphJson = readJsonIfExists(path.join(resolvedPackDir, "tracks", `graph_${tid}.json`));
    const rpDoc = readJsonIfExists(path.join(resolvedPackDir, "rail-polyline.json"));
    if (!graphJson && rpDoc && rpDoc.elementGraphs && rpDoc.elementGraphs[tid]) {
      graphJson = rpDoc.elementGraphs[tid];
    }
    const surfDoc = readJsonIfExists(path.join(resolvedPackDir, "track-surfaces.json"));
    surfTrack = surfDoc && surfDoc.tracks ? surfDoc.tracks[tid] || null : null;
    const propsDoc = readJsonIfExists(path.join(resolvedPackDir, "track-properties.json"));
    propEntry = propsDoc && propsDoc.tracks ? propsDoc.tracks[tid] || null : null;
    const warpDoc = readJsonIfExists(path.join(resolvedPackDir, "warp-config.json"));
    warpCfgRaw =
      trackBundle.warpConfig ||
      (warpDoc && warpDoc.tracks ? warpDoc.tracks[tid] || null : null);
  }

  let resolvedKartId = String(kartId || "demo_kart");
  let kartSpec = JSON.parse(fs.readFileSync(DEFAULT_DEMO_KART_PATH, "utf8"));
  if (resolvedPackDir && resolvedKartId !== "demo_kart") {
    const resolved = resolveByoaKartSpec({ packDir: resolvedPackDir, kartId: resolvedKartId });
    if (!resolved) {
      throw new Error(`Kart "${resolvedKartId}" not found in BYOA pack: ${resolvedPackDir}`);
    }
    resolvedKartId = resolved.kartId;
    kartSpec = resolved.spec;
  }

  const effectiveResetMode = resetMode || (isDemo ? "immediate" : "standing-go");
  if (effectiveResetMode !== "immediate" && effectiveResetMode !== "standing-go") {
    throw new Error(`Invalid resetMode "${effectiveResetMode}" (expected "immediate" or "standing-go")`);
  }

  // Instantiate authoritative Arena engine (`rekart_phys.wasm`) to capture exact init IO & query.
  const live = await createLiveArenaTestEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: resolvedKartId,
    packDir: resolvedPackDir,
    trackId: isDemo ? null : trackBundle.trackId,
    nativeCoordinates: Boolean(!isDemo && nativeCoordinates),
    stepDtMs: goldenDtMs,
  });

  const engine = live.engine;
  const backend = engine.backend;
  const ex = backend._ex;
  const wasmSha = engine.engineSha256 || sha256Hex(fs.readFileSync(DEFAULT_WASM_PATH));

  let initIoCopy;
  let initQueryCopy;
  let snappedStartPos = trackBundle.startPose.position.slice();
  let itemCap = 2;
  let bk = {};
  let goldenRecords;
  let maxGoldenSpeed = 0;

  try {
    // Capture exact post-reset `g_step_io` and `g_step_query` BEFORE countdown/zero-frame.
    backend.reset({ startPose: trackBundle.startPose });
    if (backend._startPose && Array.isArray(backend._startPose.position)) {
      snappedStartPos = backend._startPose.position.slice();
    }
    bk = backend._kart || {};
    // This raw pack-capture path bypasses adapter.reset(); mirror its kart item-cap apply so
    // the packed itemCap and the golden tape (engine.reset) run with the same inventory limit.
    if (typeof backend.setItemInventoryMax === "function") {
      const slotCap =
        Number.isInteger(kartSpec.speedSlotCapacity) && kartSpec.speedSlotCapacity > 0
          ? kartSpec.speedSlotCapacity
          : 2;
      backend.setItemInventoryMax(slotCap);
    }
    const prime = backend.primeCallerData();
    if (!prime || !prime.ok) {
      throw new Error(`${trackBundle.trackId}: primeCallerData failed: ${JSON.stringify(prime)}`);
    }
    const ioPtr = ex.rekart_phys_step_io_ptr() >>> 0;
    const ioFloats = ex.rekart_phys_step_io_floats() >>> 0;
    initIoCopy = new Float32Array(new Float32Array(ex.memory.buffer, ioPtr, ioFloats));
    if (backend._kart && backend._kart.chargerEligible === true && backend._kart.chargerSystemboosterUseCount > 0) {
      initIoCopy[stepFlagIoIndex("SLOT_EQUIPPED")] = 1;
      initIoCopy[stepConfigIoIndex("ITEM_USE_COUNT")] = Math.trunc(backend._kart.chargerSystemboosterUseCount);
      initIoCopy[stepConfigIoIndex("ITEM_USE_TIME")] = backend._kart.chargerSystemUseTime > 0
        ? backend._kart.chargerSystemUseTime
        : 0;
    }

    const queryPtr = ex.rekart_phys_step_query_ptr() >>> 0;
    const queryWords = ex.rekart_phys_step_query_words() >>> 0;
    initQueryCopy = new Uint32Array(new Uint32Array(ex.memory.buffer, queryPtr, queryWords));

    itemCap = typeof ex.rekart_phys_step_item_inventory_max === "function"
      ? (ex.rekart_phys_step_item_inventory_max() >>> 0)
      : 2;

    // Optional golden parity tape using exact Arena reset + 16 ms stepping.
    const nGolden = Math.max(0, Math.trunc(Number(goldenFrames) || 0));
    goldenRecords = new Float32Array(nGolden * GOLDEN_RECORD_FLOATS);
    if (nGolden > 0) {
      const resetOpts = resolveArenaCarResetOptions({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        startPose: trackBundle.startPose,
        fromByoaPack: true,
        standingStart: effectiveResetMode === "standing-go",
      });
      engine.reset(resetOpts);
      const goldenU32 = new Uint32Array(goldenRecords.buffer);
      const isMirrorX = Boolean(trackBundle.transform && trackBundle.transform.mirrorX);
      for (let f = 0; f < nGolden; f += 1) {
        const mask = goldenArenaMaskAt(f);
        const frame = engine.step(goldenDtMs, mask);
        const spd = Math.hypot(frame.velocity[0], frame.velocity[1], frame.velocity[2]);
        if (spd > maxGoldenSpeed) maxGoldenSpeed = spd;
        const base = f * GOLDEN_RECORD_FLOATS;
        goldenU32[base + 0] = goldenDtMs >>> 0;
        goldenU32[base + 1] = arenaMaskToLegacyGoldenBits(mask, isMirrorX) >>> 0;
        goldenRecords[base + 2] = frame.position[0];
        goldenRecords[base + 3] = frame.position[1];
        goldenRecords[base + 4] = frame.position[2];
        goldenRecords[base + 5] = frame.velocity[0];
        goldenRecords[base + 6] = frame.velocity[1];
        goldenRecords[base + 7] = frame.velocity[2];
        goldenRecords[base + 8] = spd;
        goldenRecords[base + 9] = frame.forward[0];
        goldenRecords[base + 10] = frame.forward[1];
        goldenRecords[base + 11] = frame.drifting ? 2 : 0;
        goldenRecords[base + 12] = frame.driftGaugeCommitted;
        goldenRecords[base + 13] = frame.boostActive ? 1 : 0;
        goldenRecords[base + 14] = frame.boostActive ? 3 : 0;
        goldenRecords[base + 15] = frame.wallContact ? 1 : 0;
      }
    }
  } finally {
    if (typeof engine.dispose === "function") engine.dispose();
  }

  // Extract boost & Exceed feature config matching `rekart-phys-backend.js:_applyBoostFeatures()`.
  const useTransform = bk.useTransformBooster === true ? 1 : 0;
  const dualLowSpeedKmh = (
    bk.dualTransLowSpeedKmh !== null && bk.dualTransLowSpeedKmh !== undefined
  )
    ? bk.dualTransLowSpeedKmh
    : (bk.dualTransLowSpeed !== null && bk.dualTransLowSpeed !== undefined
      ? bk.dualTransLowSpeed * 3.6
      : null);
  const dualEnabled = (
    useTransform === 1 &&
    bk.dualEligible === true &&
    bk.dualMul > 1 &&
    bk.dualTickMin !== null &&
    bk.dualTickMin !== undefined &&
    bk.dualTickMin >= 0 &&
    bk.dualTickMax !== null &&
    bk.dualTickMax !== undefined &&
    bk.dualTickMax > 0 &&
    bk.dualTickMax >= bk.dualTickMin &&
    bk.dualTickMax <= 100 &&
    typeof dualLowSpeedKmh === "number" &&
    Number.isFinite(dualLowSpeedKmh) &&
    dualLowSpeedKmh >= 0
  ) ? 1 : 0;
  const dualTickMin = dualEnabled ? bk.dualTickMin : 0;
  const dualTickMax = dualEnabled ? bk.dualTickMax : 0;
  const dualTransLowSpeed = dualEnabled ? (dualLowSpeedKmh / 3.6) : 0;
  const transformTimeMs = useTransform && bk.transformTimeMs > 0 ? bk.transformTimeMs : 0;
  const untransformTimeMs = useTransform && bk.untransformTimeMs > 0 ? bk.untransformTimeMs : 0;
  const isTransformAutoCharge = bk.isTransformAutoCharge === false ? 0 : 1;
  const dualAuto = bk.dualAuto === false ? 0 : 1;
  const driftBoostTimeMs = (
    bk.driftBoostTickMs !== null && bk.driftBoostTickMs !== undefined && bk.driftBoostTickMs > 0
  ) ? Math.trunc(bk.driftBoostTickMs) : 500;
  const exceedCap = bk.instAccelGaugeLength > 0 ? bk.instAccelGaugeLength : 0;
  const autoChargeLowSpeedKmh = initIoCopy[stepConfigIoIndex("AUTO_CHARGE_LOW_SPEED_KMH")];
  const kartExtBuf = Buffer.alloc(RKEX_BYTES);
  kartExtBuf.writeUInt32LE(RKEX_MAGIC, 0);
  kartExtBuf.writeUInt32LE(RKEX_VERSION, 4);
  kartExtBuf.writeFloatLE(exceedCap, 8);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.instAccelGaugeMinUsable || 0) : 0, 12);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.instAccelGaugeMinVelBound || 0) : 0, 16);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.instAccelGaugeMinVelLoss || 0) : 0, 20);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.chargeInstAccelGaugeByGrip || 0) : 0, 24);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.chargeInstAccelGaugeByBoost || 0) : 0, 28);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.chargeInstAccelGaugeByWall || 0) : 0, 32);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.chargeInstAccelGaugeByWallAdded || 0) : 0, 36);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (bk.chargeInstAccelGaugeByBoostAdded || 0) : 0, 40);
  kartExtBuf.writeUInt32LE(exceedCap > 0 ? Math.max(0, Math.trunc(bk.instAccelGaugeCooldownTime || 0)) : 0, 44);
  kartExtBuf.writeFloatLE(exceedCap > 0 ? (Number.isFinite(autoChargeLowSpeedKmh) ? autoChargeLowSpeedKmh : 0) : 0, 48);
  kartExtBuf.writeUInt8(isTransformAutoCharge, 52);
  kartExtBuf.writeUInt8(dualAuto, 53);
  kartExtBuf.writeUInt16LE(0, 54);
  kartExtBuf.writeUInt32LE(driftBoostTimeMs >>> 0, 56);
  kartExtBuf.writeFloatLE(dualEnabled ? dualLowSpeedKmh : 0, 60);

  // Course centerline directly from Arena `staticGeometry.routeSections`.
  const routeSections =
    (trackBundle.staticGeometry && trackBundle.staticGeometry.routeSections) ||
    trackBundle.routeSections ||
    [];
  const defaultHalfWidth = isDemo ? 18.0 : 14.0;
  const course = buildCoursePointsFromRouteSections(routeSections, defaultHalfWidth);
  const singleLapFinish = graphJson
    ? Boolean(courseActions.isSingleLapFinishGateCourse(
        graphJson,
        propEntry ? propEntry.lapCount : null,
        propEntry ? propEntry.lapSource : null
      ))
    : false;
  // Because `routeSections[0].points` already appends `[...first]` when closed,
  // `openCourse = true` makes GPU `query_course_nearest_batch` iterate exact segments `0..N-2`
  // with zero duplicate closing wrap segment!
  const openCourse = !course.closed || singleLapFinish;

  let finishElementId = -1;
  if (graphJson && Array.isArray(graphJson.elements)) {
    for (const el of graphJson.elements) {
      if (el && el.finishGate === true) {
        finishElementId = Number(el.id) | 0;
        break;
      }
    }
  }

  const ktkzBuf = Buffer.from(trackBundle.ktkzBytes);
  const sidecarBuf = Buffer.from(trackBundle.sidecarBytes);
  const railBuf = trackBundle.railBlobBytes ? Buffer.from(trackBundle.railBlobBytes) : Buffer.alloc(0);
  const initIoBuf = Buffer.from(initIoCopy.buffer);
  const initQueryBuf = Buffer.from(initQueryCopy.buffer);
  const courseBuf = packCoursePointsBuffer(course.points);
  const goldenBuf = Buffer.from(goldenRecords.buffer);
  const obsBuf = packRkobV2Buffer(
    trackBundle.obsData,
    trackBundle.transform,
    trackBundle.movableTrackMeshes
  );
  const portalPack = packPortalsBuffer(graphJson, trackBundle.transform, course.points, warpCfgRaw);
  const portalBuf = portalPack.buf;

  const resetMeshSet = surfTrack ? courseActions.buildResetSurfaceMeshSet(surfTrack) : new Set();
  const resetMeshes = [...resetMeshSet].sort((a, b) => a - b);
  const resetMeshBuf = Buffer.alloc(resetMeshes.length * 4);
  for (let ri = 0; ri < resetMeshes.length; ri += 1) {
    resetMeshBuf.writeUInt32LE(resetMeshes[ri] >>> 0, ri * 4);
  }
  const worldGraph = graphJson ? courseActions.courseGraphToWorld(graphJson, trackBundle.transform || { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false }) : null;
  const resetTris = worldGraph && Array.isArray(worldGraph.resetTriangles) ? worldGraph.resetTriangles : [];
  const resetTriBuf = Buffer.alloc(resetTris.length * 36);
  for (let ti = 0; ti < resetTris.length; ti += 1) {
    const rt = resetTris[ti];
    const b = ti * 36;
    resetTriBuf.writeFloatLE(rt.a[0], b + 0);
    resetTriBuf.writeFloatLE(rt.a[1], b + 4);
    resetTriBuf.writeFloatLE(rt.a[2], b + 8);
    resetTriBuf.writeFloatLE(rt.b[0], b + 12);
    resetTriBuf.writeFloatLE(rt.b[1], b + 16);
    resetTriBuf.writeFloatLE(rt.b[2], b + 20);
    resetTriBuf.writeFloatLE(rt.c[0], b + 24);
    resetTriBuf.writeFloatLE(rt.c[1], b + 28);
    resetTriBuf.writeFloatLE(rt.c[2], b + 32);
  }

  let off = RKPK_HEADER_BYTES;
  const ktkzOffset = off; off = align8(off + ktkzBuf.length);
  const sidecarOffset = off; off = align8(off + sidecarBuf.length);
  const railOffset = railBuf.length > 0 ? off : 0; off = align8(off + railBuf.length);
  const initIoOffset = off; off = align8(off + initIoBuf.length);
  const initQueryOffset = off; off = align8(off + initQueryBuf.length);
  const courseOffset = courseBuf.length > 0 ? off : 0; off = align8(off + courseBuf.length);
  const branchOffset = 0;
  const goldenOffset = goldenBuf.length > 0 ? off : 0; off = align8(off + goldenBuf.length);
  const obsOffset = obsBuf.length > 0 ? off : 0; off = align8(off + obsBuf.length);
  const portalOffset = portalBuf.length > 0 ? off : 0; off = align8(off + portalBuf.length);
  const resetMeshOffset = resetMeshBuf.length > 0 ? off : 0; off = align8(off + resetMeshBuf.length);
  const resetTriOffset = resetTriBuf.length > 0 ? off : 0; off = align8(off + resetTriBuf.length);
  const kartExtOffset = off; off = align8(off + kartExtBuf.length);
  const totalBytes = off;

  const lapCount = Math.max(1, Math.min(15, Math.trunc(Number(trackBundle.laps) || 2)));
  let flags = 0;
  if (railBuf.length > 0) flags |= RKPK_FLAG_HAS_RAIL;
  if (goldenBuf.length > 0) flags |= RKPK_FLAG_HAS_GOLDEN;
  // Always encode exact 0..N-2 polyline segments (no wrap segment) matching routeSections[0].points.
  flags |= RKPK_FLAG_OPEN_COURSE;
  if (obsBuf.length > 0) flags |= RKPK_FLAG_HAS_OBS;
  if (portalBuf.length > 0) flags |= RKPK_FLAG_HAS_PORTALS;
  flags |= RKPK_FLAG_HAS_V3_COURSE;
  flags |= RKPK_FLAG_HAS_RESET_META;
  flags |= effectiveResetMode === "standing-go"
    ? RKPK_FLAG_ARENA_STANDING_GO
    : RKPK_FLAG_ARENA_IMMEDIATE_RELEASE;
  flags |= (lapCount & 0xf) << RKPK_FLAG_LAP_COUNT_SHIFT;
  flags |= RKPK_FLAG_HAS_KART_EXT;

  const outBuf = Buffer.alloc(totalBytes);
  outBuf.writeUInt32LE(RKPK_MAGIC, 0);
  outBuf.writeUInt32LE(RKPK_VERSION, 4);
  outBuf.writeUInt32LE(RKPK_HEADER_BYTES, 8);
  outBuf.writeUInt32LE(flags >>> 0, 12);
  writeStringField(outBuf, 16, 32, trackBundle.trackId);
  writeStringField(outBuf, 48, 32, resolvedKartId);

  outBuf.writeUInt32LE(ktkzOffset, 80);
  outBuf.writeUInt32LE(ktkzBuf.length, 84);
  outBuf.writeUInt32LE(sidecarOffset, 88);
  outBuf.writeUInt32LE(sidecarBuf.length, 92);
  outBuf.writeUInt32LE(railOffset, 96);
  outBuf.writeUInt32LE(railBuf.length, 100);
  outBuf.writeUInt32LE(initIoOffset, 104);
  outBuf.writeUInt32LE(initIoCopy.length, 108);
  outBuf.writeUInt32LE(initQueryOffset, 112);
  outBuf.writeUInt32LE(initQueryCopy.length, 116);
  outBuf.writeUInt32LE(courseOffset, 120);
  outBuf.writeUInt32LE(course.points.length, 124);
  outBuf.writeUInt32LE(branchOffset, 128);
  outBuf.writeUInt32LE(0, 132);
  outBuf.writeUInt32LE(goldenOffset, 136);
  outBuf.writeUInt32LE(Math.trunc(goldenRecords.length / GOLDEN_RECORD_FLOATS), 140);

  outBuf.writeFloatLE(course.totalLen, 144);
  outBuf.writeFloatLE(course.actualStep, 148);
  outBuf.writeUInt32LE(itemCap, 152);
  outBuf.writeUInt32LE(useTransform, 156);
  outBuf.writeUInt32LE(dualEnabled, 160);
  outBuf.writeUInt32LE(dualTickMin, 164);
  outBuf.writeUInt32LE(dualTickMax, 168);
  outBuf.writeFloatLE(dualTransLowSpeed, 172);
  outBuf.writeFloatLE(transformTimeMs, 176);
  outBuf.writeFloatLE(untransformTimeMs, 180);
  outBuf.writeFloatLE(snappedStartPos[0], 184);
  outBuf.writeFloatLE(snappedStartPos[1], 188);
  outBuf.writeFloatLE(snappedStartPos[2], 192);
  outBuf.writeFloatLE(trackBundle.startPose.forward[0], 196);
  outBuf.writeFloatLE(trackBundle.startPose.forward[1], 200);
  outBuf.writeFloatLE(trackBundle.startPose.forward[2], 204);
  outBuf.writeUInt32LE(goldenDtMs >>> 0, 208);
  outBuf.writeUInt32LE(obsOffset, 212);
  outBuf.writeUInt32LE(obsBuf.length, 216);
  outBuf.writeUInt32LE(portalOffset, 220);
  outBuf.writeUInt32LE(portalPack.count, 224);
  outBuf.writeUInt32LE(resetMeshOffset, 228);
  outBuf.writeUInt32LE(resetMeshes.length, 232);
  outBuf.writeUInt32LE(resetTriOffset, 236);
  outBuf.writeUInt32LE(resetTris.length, 240);
  outBuf.writeInt32LE(finishElementId, 244);
  outBuf.writeUInt32LE(0, 248); // bevOffset (optional)
  outBuf.writeUInt32LE(0, 252); // bevLen

  ktkzBuf.copy(outBuf, ktkzOffset);
  sidecarBuf.copy(outBuf, sidecarOffset);
  if (railBuf.length > 0) railBuf.copy(outBuf, railOffset);
  initIoBuf.copy(outBuf, initIoOffset);
  initQueryBuf.copy(outBuf, initQueryOffset);
  if (courseBuf.length > 0) courseBuf.copy(outBuf, courseOffset);
  if (goldenBuf.length > 0) goldenBuf.copy(outBuf, goldenOffset);
  if (obsBuf.length > 0) obsBuf.copy(outBuf, obsOffset);
  if (portalBuf.length > 0) portalBuf.copy(outBuf, portalOffset);
  if (resetMeshBuf.length > 0) resetMeshBuf.copy(outBuf, resetMeshOffset);
  if (resetTriBuf.length > 0) resetTriBuf.copy(outBuf, resetTriOffset);
  kartExtBuf.copy(outBuf, kartExtOffset);

  const rawTrackId = String(trackBundle.trackId || "");
  const safeTrackBase = path.basename(rawTrackId);
  if (!safeTrackBase || safeTrackBase === "." || safeTrackBase === ".." || safeTrackBase !== rawTrackId) {
    throw new Error(`Unsafe trackId rejected for output filename: ${rawTrackId}`);
  }
  const finalOutPath = outPath
    ? path.resolve(outPath)
    : path.join(path.resolve(outDir || "."), `${safeTrackBase}.rkpack`);
  fs.mkdirSync(path.dirname(finalOutPath), { recursive: true });
  fs.writeFileSync(finalOutPath, outBuf);

  return {
    id: trackBundle.trackId,
    file: path.basename(finalOutPath),
    outPath: finalOutPath,
    kartId: resolvedKartId,
    bytes: outBuf.length,
    sha256: sha256Hex(outBuf),
    wasmSha256: wasmSha,
    coordinateFrame: trackBundle.coordinateFrame || "native",
    resetMode: effectiveResetMode,
    lapCount,
    lapLengthM: Number(course.totalLen.toFixed(2)),
    coursePoints: course.points.length,
    hasRailBlob: railBuf.length > 0,
    hasObstacles: obsBuf.length > 0,
    portalCount: portalPack.count,
    resetMeshCount: resetMeshes.length,
    resetTriCount: resetTris.length,
    finishElementId,
    goldenFrames: Math.trunc(goldenRecords.length / GOLDEN_RECORD_FLOATS),
    goldenDtMs,
    goldenMaxKmh: Number((maxGoldenSpeed * 3.6).toFixed(1)),
  };
}

/**
 * Batch-export one or more tracks into `outDir` + `manifest.json`.
 */
export async function exportRkpackBatch({
  demo = false,
  packDir = null,
  trackIds = [],
  all = false,
  kartId = "demo_kart",
  nativeCoordinates = true,
  resetMode = null,
  goldenFrames = 64,
  goldenDtMs = ARENA_STEP_DT_MS,
  outDir = "./rkpacks",
  outFile = null,
} = {}) {
  const isDemo = Boolean(demo || !packDir);
  const resolvedOutDir = path.resolve(outDir);
  const selectedIds = [];

  if (isDemo) {
    selectedIds.push("arena_verify_track");
  } else {
    const resolvedPack = path.resolve(packDir);
    const tracksDoc = readJsonIfExists(path.join(resolvedPack, "tracks.json"));
    if (!tracksDoc || !tracksDoc.tracks || typeof tracksDoc.tracks !== "object") {
      throw new Error(`Missing or invalid tracks.json in BYOA pack: ${resolvedPack}`);
    }
    if (all) {
      for (const [tid, entry] of Object.entries(tracksDoc.tracks)) {
        if (entry && typeof entry.ktkz === "string" && entry.ktkz.length > 0 && !entry.procedural) {
          selectedIds.push(tid);
        }
      }
      selectedIds.sort();
    } else if (trackIds.length > 0) {
      selectedIds.push(...trackIds);
    } else {
      const defId = tracksDoc.default || Object.keys(tracksDoc.tracks)[0];
      if (!defId) throw new Error(`No tracks found in ${resolvedPack}/tracks.json`);
      selectedIds.push(defId);
    }
  }

  if (outFile && selectedIds.length !== 1) {
    throw new Error(`--out-file requires exactly 1 track (got ${selectedIds.length})`);
  }

  const exported = [];
  for (const tid of selectedIds) {
    const res = await exportRkpackTrack({
      demo: isDemo,
      packDir: isDemo ? null : packDir,
      trackId: isDemo ? null : tid,
      kartId,
      nativeCoordinates,
      resetMode,
      goldenFrames,
      goldenDtMs,
      outPath: outFile || null,
      outDir: resolvedOutDir,
    });
    exported.push(res);
  }

  const wasmSha = exported[0]?.wasmSha256 || sha256Hex(fs.readFileSync(DEFAULT_WASM_PATH));
  const manifest = {
    schema: "rkpack-manifest",
    version: RKPK_VERSION,
    createdAtUtc: new Date().toISOString(),
    source: isDemo ? "arena-demo" : "byoa-pack",
    kart: exported[0]?.kartId || kartId,
    wasmSha256: wasmSha,
    trackCount: exported.length,
    tracks: exported.map(({ outPath: _ignored, wasmSha256: _ws, ...rest }) => rest),
  };

  let manifestPath = null;
  if (!outFile) {
    fs.mkdirSync(resolvedOutDir, { recursive: true });
    manifestPath = path.join(resolvedOutDir, "manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  return { ok: true, manifestPath, manifest, tracks: exported };
}

function printHelp() {
  console.log(`ReKart Arena — Zero-Key BYOA / Demo -> .rkpack Converter

Usage:
  node arena/cli/rekart-arena.mjs export-rkpack --demo --out <dir>
  node arena/cli/rekart-arena.mjs export-rkpack --pack <byoa-dir> [--track <id> | --tracks a,b | --all] --out <dir>

Options:
  --demo                 Export built-in CC0 arena_verify_track + demo_kart (no BYOA pack needed)
  --pack <dir>           Local BYOA physics pack directory (default: REKART_ARENA_PACK_DIR)
  --track <id>           Export a single track ID from <pack>/tracks.json
  --tracks <a,b,...>     Export a comma-separated list of track IDs
  --all                  Export all non-procedural tracks in <pack>/tracks.json
  --kart <id>            Kart ID from <pack>/karts/<id>.json or sha256:<hex> (default: demo_kart)
  --kart-id <id>         Alias for --kart
  --native               Export in native right-handed coordinates (no mirrorX, default)
  --web-mirrored         Export in legacy Arena web-mirrored coordinates
  --immediate-release    Use immediateRelease reset template (default for --demo)
  --standing-go          Use standingGoTemplate + seedStartLine reset template (default for --pack)
  --golden-frames <N>    Number of 16 ms golden verification frames to embed (default: 64, 0=skip)
  --out <dir>            Output directory for <trackId>.rkpack + manifest.json (default: ./rkpacks)
  --out-file <file>      Output single .rkpack path (requires 1 track)
  --json                 Print machine-readable JSON summary
  -h, --help             Show this help`);
}

function parseCliArgs(argv) {
  const opts = {
    demo: false,
    packDir: null,
    trackIds: [],
    all: false,
    kartId: "demo_kart",
    nativeCoordinates: true,
    resetMode: null,
    goldenFrames: 64,
    outDir: "./rkpacks",
    outFile: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--demo") opts.demo = true;
    else if (a === "--all") opts.all = true;
    else if (a === "--native") opts.nativeCoordinates = true;
    else if (a === "--web-mirrored") opts.nativeCoordinates = false;
    else if (a === "--immediate-release") opts.resetMode = "immediate";
    else if (a === "--standing-go") opts.resetMode = "standing-go";
    else if (a === "--json") opts.json = true;
    else if (a === "--pack" && argv[i + 1]) opts.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) opts.trackIds.push(argv[++i]);
    else if (a === "--tracks" && argv[i + 1]) {
      opts.trackIds.push(...argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if ((a === "--kart" || a === "--kart-id") && argv[i + 1]) opts.kartId = argv[++i];
    else if (a === "--golden-frames" && argv[i + 1]) {
      const rawGf = argv[++i];
      const gf = Number(rawGf);
      if (!Number.isInteger(gf) || gf < 0) {
        throw new Error(`--golden-frames must be a non-negative integer, got: ${rawGf}`);
      }
      opts.goldenFrames = gf;
    } else if (a === "--out" && argv[i + 1]) opts.outDir = argv[++i];
    else if (a === "--out-file" && argv[i + 1]) opts.outFile = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  if (!opts.help && !opts.demo && !opts.packDir) {
    const envPack = (process.env.REKART_ARENA_PACK_DIR || "").trim();
    if (envPack) opts.packDir = envPack;
  }
  if (!opts.help && !opts.demo && !opts.packDir) {
    throw new Error("Pass --demo or --pack <byoa-dir> (or set REKART_ARENA_PACK_DIR)");
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const result = await exportRkpackBatch(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const t of result.tracks) {
      console.log(
        `[export-rkpack] ${t.id.padEnd(20)} ${(t.bytes / 1024).toFixed(1).padStart(7)} KB | ` +
        `frame=${t.coordinateFrame} reset=${t.resetMode} | ` +
        `lap=${t.lapLengthM.toFixed(1)}m (${t.coursePoints} pts) | ` +
        `goldenMax=${t.goldenMaxKmh.toFixed(1)} km/h | sha256=${t.sha256.slice(0, 12)}...`
      );
    }
    if (result.manifestPath) {
      console.log(`Wrote ${result.tracks.length} track(s) -> ${result.manifestPath}`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL export-rkpack: ${err.message || err}`);
    process.exit(1);
  });
}
