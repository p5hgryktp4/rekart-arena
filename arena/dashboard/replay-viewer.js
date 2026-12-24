/**
 * ReKart Arena Dashboard — Browser 3D Replay Viewer
 *
 * Pure zero-dependency ES module importing only Three.js, the pure-JS DDS/TGA
 * decoder, the native coordinate-frame adapter, and the dynamic track obstacle
 * runtime evaluator.
 *
 * Coordinate frame: centered, un-mirrored right-handed Z-up (`camera.up.set(0, 0, 1)`)
 * matching the native physics world frame (`-Y` forward, `+X` driver's left,
 * `-X` driver's right, `+Z` up) with standard right-handed perspective projection
 * (zero camera projection mirror). Legacy `web-mirrored` (`mirrorX: true`) and
 * raw `native` replays are transparently adapted into this display frame.
 */

import * as THREE from "/vendor/three.module.js";
import { decodeDds, decodeTga } from "./dds-decoder.js";
import {
  KART_NORMALS_FRAME_ZUP_CCW,
  alignLightPositionForMirrorX,
  computeSignedVolume,
  parseDebugQueryParams,
  swapTriangleWindingInPlace,
} from "./geometry-normals.js";
import { mirrorOrientationQuat } from "/engine/coord-frame.js";
import {
  createTrackObstacles,
  evaluateTrackObstacles,
  getObstacleStaticMeshIndices,
} from "/engine/rekart-phys-obstacles.js";
import { parseKsvxBytes } from "/play/ksvx-bin.js";

export const REPLAY_FRAME_FIELDS = Object.freeze([
  "tMs",
  "x",
  "y",
  "z",
  "qw",
  "qx",
  "qy",
  "qz",
  "vx",
  "vy",
  "vz",
  "speedKmh",
  "mask",
  "driftGauge",
  "nitroSlots",
  "boostActive",
  "miniBoostReady",
  "dualBoostReady",
  "exceedGauge",
  "exceedActive",
  "drifting",
  "grounded",
  "lap",
  "lapProgress",
]);

const F_TMS = 0;
const F_X = 1;
const F_Y = 2;
const F_Z = 3;
const F_QW = 4;
const F_QX = 5;
const F_QY = 6;
const F_QZ = 7;
const F_VX = 8;
const F_VY = 9;
const F_VZ = 10;
const F_SPEED_KMH = 11;
const F_MASK = 12;
const F_DRIFT_GAUGE = 13;
const F_NITRO_SLOTS = 14;
const F_BOOST_ACTIVE = 15;
const F_MINI_BOOST_READY = 16;
const F_DUAL_BOOST_READY = 17;
const F_EXCEED_GAUGE = 18;
const F_EXCEED_ACTIVE = 19;
const F_DRIFTING = 20;
const F_GROUNDED = 21;
const F_LAP = 22;
const F_LAP_PROGRESS = 23;

const DEFAULT_STEP_DT_MS = 16;
const KTRK_HEADER_BYTES = 44;
const KTRK_MESH_NAME_BYTES = 96;
const KTRK_MESH_HEADER_BYTES = 204;

const TEAM_PALETTE = [
  { hex: 0x3b82f6, css: "#3b82f6", accent: 0xf59e0b },
  { hex: 0xef4444, css: "#ef4444", accent: 0xfde047 },
  { hex: 0x10b981, css: "#10b981", accent: 0x67e8f9 },
  { hex: 0xa855f7, css: "#a855f7", accent: 0xf472b6 },
  { hex: 0xf97316, css: "#f97316", accent: 0x38bdf8 },
  { hex: 0x06b6d4, css: "#06b6d4", accent: 0xfacc15 },
  { hex: 0xec4899, css: "#ec4899", accent: 0xa3e635 },
  { hex: 0xeab308, css: "#eab308", accent: 0x60a5fa },
];

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeTransform(tr) {
  return {
    centerX: finiteOr(tr && tr.centerX, 0),
    centerY: finiteOr(tr && tr.centerY, 0),
    groundZ: finiteOr(tr && tr.groundZ, 0),
    mirrorX: Boolean(tr && tr.mirrorX),
  };
}

function buildDisplayTransform(tr) {
  return {
    centerX: finiteOr(tr && tr.centerX, 0),
    centerY: finiteOr(tr && tr.centerY, 0),
    groundZ: finiteOr(tr && tr.groundZ, 0),
    mirrorX: false,
  };
}

function computeReplayToDisplayAdapter(replay, displayTransform, bundleTransform) {
  const cx = finiteOr(displayTransform && displayTransform.centerX, 0);
  const cy = finiteOr(displayTransform && displayTransform.centerY, 0);
  const gz = finiteOr(displayTransform && displayTransform.groundZ, 0);

  if (replay && replay.transform && typeof replay.transform === "object") {
    const src = normalizeTransform(replay.transform);
    return {
      flipX: src.mirrorX,
      offsetX: src.centerX - cx,
      offsetY: src.centerY - cy,
      offsetZ: src.groundZ - gz,
      sourceFrame: src.mirrorX ? "web-mirrored" : "native",
    };
  }

  const explicitFrame = replay && typeof replay.coordinateFrame === "string" ? replay.coordinateFrame : "";
  const coordSpace = replay && typeof replay.coordinateSpace === "string" ? replay.coordinateSpace : "";

  if (explicitFrame === "web-mirrored") {
    return {
      flipX: true,
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      sourceFrame: "web-mirrored",
    };
  }

  if (explicitFrame === "native" || coordSpace === "raw-ksv") {
    let needsCenterShift = false;
    if (cx !== 0 || cy !== 0 || gz !== 0) {
      if (coordSpace === "raw-ksv") {
        needsCenterShift = true;
      } else if (coordSpace !== "web-track") {
        const cars = replay && Array.isArray(replay.cars) ? replay.cars : [];
        const f0 = cars.length > 0 && Array.isArray(cars[0] && cars[0].frames) ? cars[0].frames[0] : null;
        if (f0) {
          const x0 = finiteOr(f0[F_X], 0);
          const y0 = finiteOr(f0[F_Y], 0);
          const distToCenter = Math.hypot(x0 - cx, y0 - cy);
          const distToOrigin = Math.hypot(x0, y0);
          if (distToCenter < distToOrigin) {
            needsCenterShift = true;
          }
        }
      }
    }
    return {
      flipX: false,
      offsetX: needsCenterShift ? -cx : 0,
      offsetY: needsCenterShift ? -cy : 0,
      offsetZ: needsCenterShift ? -gz : 0,
      sourceFrame: "native",
    };
  }

  // Legacy replay payload without `transform` or `coordinateFrame` (e.g. older trainer snapshot)
  const bundleMirrored = Boolean(bundleTransform && bundleTransform.mirrorX);
  return {
    flipX: bundleMirrored,
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    sourceFrame: bundleMirrored ? "web-mirrored" : "native",
  };
}

function isMagentaChromaKey(r, g, b, a) {
  return a > 0 && r >= 235 && b >= 235 && Math.abs(r - b) <= 8 && g <= 8;
}

function writeCompositedKartPixel(
  out, i,
  r0, g0, b0, a0,
  detR, detG, detB, detA,
  br, bg, bb,
  hr, hg, hb
) {
  const dark = r0 <= 127 && g0 <= 127 && b0 <= 127;
  const inv0 = 255 - a0;
  const tR = dark ? r0 : hr;
  const tG = dark ? g0 : hg;
  const tB = dark ? b0 : hb;
  let mR = Math.floor((inv0 * br) / 255) + Math.floor((a0 * tR) / 255);
  let mG = Math.floor((inv0 * bg) / 255) + Math.floor((a0 * tG) / 255);
  let mB = Math.floor((inv0 * bb) / 255) + Math.floor((a0 * tB) / 255);
  if (mR > 255) mR = 255;
  if (mG > 255) mG = 255;
  if (mB > 255) mB = 255;
  const inv1 = 255 - detA;
  const oR = Math.floor((inv1 * mR) / 255) + Math.floor((detA * detR) / 255);
  const oG = Math.floor((inv1 * mG) / 255) + Math.floor((detA * detG) / 255);
  const oB = Math.floor((inv1 * mB) / 255) + Math.floor((detA * detB) / 255);
  out[i] = oR > 255 ? 255 : oR;
  out[i + 1] = oG > 255 ? 255 : oG;
  out[i + 2] = oB > 255 ? 255 : oB;
  out[i + 3] = 255;
}

function readImagePixelsCanvas(image, targetW = 0, targetH = 0) {
  if (!image || typeof document === "undefined") return null;
  const width = targetW || image.naturalWidth || image.width || 0;
  const height = targetH || image.naturalHeight || image.height || 0;
  if (width <= 0 || height <= 0) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, width, height);
  return { width, height, data: ctx.getImageData(0, 0, width, height).data };
}

function rgbFromHex(hex) {
  return [(hex >>> 16) & 0xff, (hex >>> 8) & 0xff, hex & 0xff];
}

function kartPaintForCar(paletteHex, useNeutral) {
  if (useNeutral) {
    return {
      key: "neutral",
      base: [230, 236, 245],
      high: [255, 255, 255],
      secondBase: [59, 130, 246],
      secondHigh: [147, 197, 253],
    };
  }
  const [r, g, b] = rgbFromHex(paletteHex || 0x3b82f6);
  const base = [
    Math.round(r * 0.85 + 28),
    Math.round(g * 0.85 + 28),
    Math.round(b * 0.85 + 28),
  ];
  const high = [
    Math.min(255, base[0] + 64),
    Math.min(255, base[1] + 64),
    Math.min(255, base[2] + 64),
  ];
  return {
    key: `hex_${(paletteHex >>> 0).toString(16)}`,
    base,
    high,
    secondBase: [30, 41, 59],
    secondHigh: [148, 163, 184],
  };
}

function bakeKartCompositeCanvas({ img0, img1, img2, paint }) {
  const refImg = img1 || img0;
  if (!refImg || typeof document === "undefined") return null;
  const width = refImg.naturalWidth || refImg.width || 0;
  const height = refImg.naturalHeight || refImg.height || 0;
  if (width <= 0 || height <= 0) return null;

  const p0 = img0 ? readImagePixelsCanvas(img0, width, height) : null;
  const p1 = img1 ? readImagePixelsCanvas(img1, width, height) : null;
  const p2 = img2 ? readImagePixelsCanvas(img2, width, height) : null;
  if (!p1 && !p0) return null;

  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d");
  if (!outCtx) return null;
  const outImageData = outCtx.createImageData(width, height);
  const out = outImageData.data;

  const [br, bg, bb] = paint.base;
  const [hr, hg, hb] = paint.high;
  const [sbr, sbg, sbb] = paint.secondBase;
  const [shr, shg, shb] = paint.secondHigh;

  let chromaKeyedCount = 0;

  if (p0 && p1) {
    const d0 = p0.data;
    const d1 = p1.data;
    const d2 = p2 ? p2.data : null;
    for (let i = 0; i < d1.length; i += 4) {
      const r1 = d1[i];
      const g1 = d1[i + 1];
      const b1 = d1[i + 2];
      const a1 = d1[i + 3];
      if (isMagentaChromaKey(r1, g1, b1, a1)) {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
        chromaKeyedCount += 1;
        continue;
      }
      if (d2 && r1 === 0 && g1 === 255 && b1 === 255 && a1 === 255) {
        writeCompositedKartPixel(
          out, i,
          d0[i], d0[i + 1], d0[i + 2], d0[i + 3],
          d2[i], d2[i + 1], d2[i + 2], d2[i + 3],
          sbr, sbg, sbb, shr, shg, shb
        );
        continue;
      }
      writeCompositedKartPixel(
        out, i,
        d0[i], d0[i + 1], d0[i + 2], d0[i + 3],
        r1, g1, b1, a1,
        br, bg, bb, hr, hg, hb
      );
    }
  } else if (p1) {
    // Fallback when only 1.png exists: still remove magenta chroma-key pixels cleanly
    const d1 = p1.data;
    for (let i = 0; i < d1.length; i += 4) {
      const r1 = d1[i];
      const g1 = d1[i + 1];
      const b1 = d1[i + 2];
      const a1 = d1[i + 3];
      if (isMagentaChromaKey(r1, g1, b1, a1)) {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
        chromaKeyedCount += 1;
      } else {
        out[i] = r1;
        out[i + 1] = g1;
        out[i + 2] = b1;
        out[i + 3] = a1;
      }
    }
  } else {
    // Fallback when only 0.png exists
    const d0 = p0.data;
    for (let i = 0; i < d0.length; i += 4) {
      writeCompositedKartPixel(
        out, i,
        d0[i], d0[i + 1], d0[i + 2], d0[i + 3],
        0, 0, 0, 0,
        br, bg, bb, hr, hg, hb
      );
    }
  }

  outCtx.putImageData(outImageData, 0, 0);
  return { canvas: outCanvas, hasCutout: chromaKeyedCount > 0, chromaKeyedCount };
}

function transformAssetPoint(px, py, pz, tr, out = [0, 0, 0]) {
  out[0] = tr.mirrorX ? tr.centerX - px : px - tr.centerX;
  out[1] = py - tr.centerY;
  out[2] = pz - tr.groundZ;
  return out;
}

function isDdsBytes(bytes) {
  if (!bytes || bytes.byteLength < 128) return false;
  return (
    bytes[0] === 0x44 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x20
  );
}

function isTgaName(name) {
  return typeof name === "string" && /\.tga$/i.test(name.trim());
}

function analyzeRgbaAlpha(rgba) {
  let hasTransparent = false;
  let semiCount = 0;
  const pixelCount = rgba.byteLength >>> 2;
  const stride = pixelCount > 65536 ? 4 : 1;
  let sampled = 0;
  for (let i = 0; i < pixelCount; i += stride) {
    const a = rgba[(i << 2) + 3];
    if (a < 250) {
      hasTransparent = true;
      if (a > 12 && a < 244) semiCount += 1;
    }
    sampled += 1;
  }
  const semiRatio = sampled > 0 ? semiCount / sampled : 0;
  return {
    hasAlpha: hasTransparent,
    isTranslucent: hasTransparent && semiRatio > 0.04,
  };
}

function speedToColorRgb(speedKmh, out) {
  const s = clamp(Number.isFinite(speedKmh) ? speedKmh : 0, 0, 320);
  // 0 -> deep blue, 120 -> cyan, 200 -> amber, 270+ -> crimson
  let r, g, b;
  if (s <= 120) {
    const t = s / 120;
    r = 0.114 + (0.024 - 0.114) * t;
    g = 0.306 + (0.714 - 0.306) * t;
    b = 0.847 + (0.831 - 0.847) * t;
  } else if (s <= 200) {
    const t = (s - 120) / 80;
    r = 0.024 + (0.961 - 0.024) * t;
    g = 0.714 + (0.620 - 0.714) * t;
    b = 0.831 + (0.043 - 0.831) * t;
  } else {
    const t = clamp((s - 200) / 70, 0, 1);
    r = 0.961 + (0.937 - 0.961) * t;
    g = 0.620 + (0.267 - 0.620) * t;
    b = 0.043 + (0.267 - 0.043) * t;
  }
  out[0] = r;
  out[1] = g;
  out[2] = b;
}

/**
 * Parse a raw binary KTRK v2 buffer into Z-up world-space mesh descriptors.
 */
function parseKtrkZUp(rawBuffer, transform) {
  const bytes = rawBuffer instanceof Uint8Array
    ? rawBuffer
    : (ArrayBuffer.isView(rawBuffer)
      ? new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength)
      : new Uint8Array(rawBuffer));
  if (bytes.byteLength < KTRK_HEADER_BYTES) {
    throw new Error(`KTRK buffer too short (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes[0] !== 0x4b ||
    bytes[1] !== 0x54 ||
    bytes[2] !== 0x52 ||
    bytes[3] !== 0x4b
  ) {
    throw new Error("Invalid KTRK magic");
  }

  let o = 4;
  const version = dv.getUint32(o, true); o += 4;
  const meshCount = dv.getUint32(o, true); o += 4;
  const totalVerts = dv.getUint32(o, true); o += 4;
  const totalTris = dv.getUint32(o, true); o += 4;
  const min = [
    dv.getFloat32(o, true),
    dv.getFloat32(o + 4, true),
    dv.getFloat32(o + 8, true),
  ];
  o += 12;
  const max = [
    dv.getFloat32(o, true),
    dv.getFloat32(o + 4, true),
    dv.getFloat32(o + 8, true),
  ];
  o += 12;

  const tr = normalizeTransform(transform);
  const cx = tr.centerX;
  const cy = tr.centerY;
  const gz = tr.groundZ;
  const mirrorX = tr.mirrorX;

  const readFixedString = () => {
    let end = o;
    const limit = Math.min(bytes.byteLength, o + KTRK_MESH_NAME_BYTES);
    while (end < limit && bytes[end] !== 0) end += 1;
    const str = TEXT_DECODER.decode(bytes.subarray(o, end));
    o += KTRK_MESH_NAME_BYTES;
    return str;
  };

  const meshes = [];
  for (let m = 0; m < meshCount; m += 1) {
    if (o + KTRK_MESH_HEADER_BYTES > bytes.byteLength) break;
    const name = readFixedString();
    const texture = readFixedString();
    const flags = dv.getUint32(o, true); o += 4;
    const vertCount = dv.getUint32(o, true); o += 4;
    const indexCount = dv.getUint32(o, true); o += 4;

    const vertsBytes = vertCount * 20;
    const indicesBytes = indexCount * 4;
    if (o + vertsBytes + indicesBytes > bytes.byteLength) break;

    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    for (let v = 0; v < vertCount; v += 1) {
      const x = dv.getFloat32(o, true); o += 4;
      const y = dv.getFloat32(o, true); o += 4;
      const z = dv.getFloat32(o, true); o += 4;
      const u = dv.getFloat32(o, true); o += 4;
      const vv = dv.getFloat32(o, true); o += 4;

      const v3 = v * 3;
      positions[v3] = mirrorX ? cx - x : x - cx;
      positions[v3 + 1] = y - cy;
      positions[v3 + 2] = z - gz;
      const v2 = v * 2;
      uvs[v2] = u;
      uvs[v2 + 1] = vv;
    }

    const indices = new Uint32Array(indexCount);
    for (let i = 0; i < indexCount; i += 1) {
      indices[i] = dv.getUint32(o, true);
      o += 4;
    }
    if (mirrorX) {
      swapTriangleWindingInPlace(indices);
    }

    meshes.push({ name, texture, flags, positions, uvs, indices });
  }

  return { version, meshCount, totalVerts, totalTris, min, max, meshes };
}

function disposeObject3D(root, sharedTextures = null, sharedGeometries = null) {
  if (!root) return;
  const seenGeo = new Set();
  const seenMat = new Set();
  const seenTex = new Set();

  root.traverse((obj) => {
    if (obj.geometry && (!sharedGeometries || !sharedGeometries.has(obj.geometry))) {
      if (!seenGeo.has(obj.geometry)) {
        seenGeo.add(obj.geometry);
        obj.geometry.dispose();
      }
    }
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || seenMat.has(mat)) continue;
        seenMat.add(mat);
        if (mat.map && (!sharedTextures || !sharedTextures.has(mat.map)) && !seenTex.has(mat.map)) {
          seenTex.add(mat.map);
          mat.map.dispose();
        }
        mat.dispose();
      }
    }
  });
}

function applyUvTransform(rawUvs, uvTransform) {
  if (!rawUvs || !rawUvs.length) return null;
  const out = new Float32Array(rawUvs.length);
  if (uvTransform === true) {
    for (let i = 0; i < rawUvs.length; i += 2) {
      out[i] = rawUvs[i];
      out[i + 1] = 1 - rawUvs[i + 1];
    }
  } else if (Array.isArray(uvTransform) && uvTransform.length === 6) {
    const [m00, m01, m10, m11, m20, m21] = uvTransform;
    for (let i = 0; i < rawUvs.length; i += 2) {
      const u = rawUvs[i];
      const v = rawUvs[i + 1];
      out[i] = u * m00 + v * m10 + m20;
      out[i + 1] = u * m01 + v * m11 + m21;
    }
  } else {
    out.set(rawUvs);
  }
  return out;
}

function parseColorValue(color, fallbackHex) {
  if (typeof color === "number" && Number.isFinite(color)) return color;
  if (typeof color === "string" && color.trim()) {
    try {
      return new THREE.Color(color.trim()).getHex();
    } catch {
      return fallbackHex;
    }
  }
  return fallbackHex;
}

function makeLabelSprite(text, colorCss) {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const label = String(text || "").slice(0, 22);
    ctx.font = "700 24px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    const metrics = ctx.measureText(label);
    const pillW = clamp(Math.ceil(metrics.width) + 34, 88, 248);
    const pillH = 42;
    const x0 = (canvas.width - pillW) * 0.5;
    const y0 = (canvas.height - pillH) * 0.5;

    ctx.fillStyle = "rgba(15, 23, 42, 0.82)";
    ctx.strokeStyle = colorCss || "#38bdf8";
    ctx.lineWidth = 3;
    ctx.beginPath();
    const r = 12;
    ctx.moveTo(x0 + r, y0);
    ctx.lineTo(x0 + pillW - r, y0);
    ctx.quadraticCurveTo(x0 + pillW, y0, x0 + pillW, y0 + r);
    ctx.lineTo(x0 + pillW, y0 + pillH - r);
    ctx.quadraticCurveTo(x0 + pillW, y0 + pillH, x0 + pillW - r, y0 + pillH);
    ctx.lineTo(x0 + r, y0 + pillH);
    ctx.quadraticCurveTo(x0, y0 + pillH, x0, y0 + pillH - r);
    ctx.lineTo(x0, y0 + r);
    ctx.quadraticCurveTo(x0, y0, x0 + r, y0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, canvas.width * 0.5, canvas.height * 0.5 + 1);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(3.2, 0.8, 1);
  sprite.renderOrder = 20;
  return sprite;
}

function makeProceduralGridTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = "#263348";
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillRect(128, 128, 128, 128);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, 254, 254);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.moveTo(0, 128);
    ctx.lineTo(256, 128);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.repeat.set(60, 60);
  tex.needsUpdate = true;
  return tex;
}

function makeCheckeredStripTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const sq = 16;
    for (let y = 0; y < 2; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        ctx.fillStyle = ((x + y) & 1) === 0 ? "#f8fafc" : "#0f172a";
        ctx.fillRect(x * sq, y * sq, sq, sq);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildFallbackSkyDome() {
  const geo = new THREE.SphereGeometry(2800, 32, 16);
  const pos = geo.getAttribute("position");
  const colors = new Float32Array(pos.count * 3);
  const cZenith = new THREE.Color("#3f7fd4");
  const cMid = new THREE.Color("#9fc8ee");
  const cHorizon = new THREE.Color("#e8f2ff");
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i += 1) {
    const zNorm = clamp(pos.getZ(i) / 2800, -1, 1);
    if (zNorm >= 0.45) {
      tmp.copy(cMid).lerp(cZenith, (zNorm - 0.45) / 0.55);
    } else if (zNorm >= 0) {
      tmp.copy(cHorizon).lerp(cMid, zNorm / 0.45);
    } else {
      tmp.copy(cHorizon);
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = -100;
  mesh.frustumCulled = false;
  return mesh;
}

const DEFAULT_EXPOSURE = 1.0;
const DEFAULT_HEMI_INTENSITY = 1.6;
const DEFAULT_AMBIENT_INTENSITY = 0.35;
const DEFAULT_SUN_INTENSITY = 2.0;
const BASE_SUN_POSITION = Object.freeze([300, -180, 500]);
const DEFAULT_SKY_BG_HEX = 0x9fc4e8;

/**
 * Build a stylized Z-up fallback 3D kart (+X right, -Y forward, +Z up).
 */
function buildFallbackKartModel(paletteEntry, isGhost) {
  const root = new THREE.Group();
  root.name = "fallback_kart_model";

  const matOpts = isGhost
    ? { transparent: true, opacity: 0.55 }
    : {};

  const bodyMat = new THREE.MeshStandardMaterial({
    color: paletteEntry.hex,
    roughness: 0.35,
    metalness: 0.25,
    ...matOpts,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: paletteEntry.accent,
    roughness: 0.4,
    metalness: 0.25,
    ...matOpts,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.72,
    metalness: 0.15,
    ...matOpts,
  });
  const helmetMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    roughness: 0.25,
    metalness: 0.1,
    ...matOpts,
  });

  // Main chassis tub (width X, length Y, height Z)
  const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.14, 1.98, 0.34), bodyMat);
  chassis.position.set(0, 0.02, 0.36);
  root.add(chassis);

  // Sidepods
  for (const sx of [-0.62, 0.62]) {
    const pod = new THREE.Mesh(new THREE.BoxGeometry(0.22, 1.15, 0.26), trimMat);
    pod.position.set(sx, 0.05, 0.32);
    root.add(pod);
  }

  // Front nose cone (-Y is forward)
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.78, 0.64, 0.24), trimMat);
  nose.position.set(0, -1.08, 0.31);
  root.add(nose);

  // Front bumper bar
  const bumper = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.14, 0.16), darkMat);
  bumper.position.set(0, -1.36, 0.25);
  root.add(bumper);

  // Rear wing (+Y is rear)
  const wing = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.28, 0.08), trimMat);
  wing.position.set(0, 0.94, 0.84);
  root.add(wing);

  for (const sx of [-0.46, 0.46]) {
    const strut = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.22, 0.36), darkMat);
    strut.position.set(sx, 0.92, 0.64);
    root.add(strut);
  }

  // Dual rear exhaust pipes (+Y axis)
  for (const sx of [-0.26, 0.26]) {
    const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 0.34, 12), darkMat);
    pipe.position.set(sx, 1.04, 0.44);
    root.add(pipe);
  }

  // Stylized driver torso + helmet
  const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.23, 0.38, 10), bodyMat);
  torso.rotation.x = Math.PI / 2;
  torso.position.set(0, 0.12, 0.68);
  root.add(torso);

  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.24, 14, 10), helmetMat);
  helmet.position.set(0, 0.08, 1.02);
  root.add(helmet);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.12, 0.11), darkMat);
  visor.position.set(0, -0.14, 1.03);
  root.add(visor);

  // Four wheels (CylinderGeometry axis Y -> rotateZ(PI/2) aligns axle along X)
  const wheelGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.22, 16);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelCoords = [
    [-0.68, -0.68, 0.24],
    [0.68, -0.68, 0.24],
    [-0.70, 0.66, 0.26],
    [0.70, 0.66, 0.26],
  ];
  for (const [wx, wy, wz] of wheelCoords) {
    const wheel = new THREE.Mesh(wheelGeo, darkMat);
    wheel.position.set(wx, wy, wz);
    root.add(wheel);
  }

  return root;
}

function normalizeBbox(bbox) {
  if (!bbox) return null;
  if (Array.isArray(bbox.min) && Array.isArray(bbox.max) && bbox.min.length >= 3 && bbox.max.length >= 3) {
    return {
      min: [finiteOr(bbox.min[0]), finiteOr(bbox.min[1]), finiteOr(bbox.min[2])],
      max: [finiteOr(bbox.max[0]), finiteOr(bbox.max[1]), finiteOr(bbox.max[2])],
    };
  }
  if (
    Number.isFinite(bbox.minX) && Number.isFinite(bbox.maxX) &&
    Number.isFinite(bbox.minY) && Number.isFinite(bbox.maxY) &&
    Number.isFinite(bbox.minZ) && Number.isFinite(bbox.maxZ)
  ) {
    return {
      min: [bbox.minX, bbox.minY, bbox.minZ],
      max: [bbox.maxX, bbox.maxY, bbox.maxZ],
    };
  }
  if (Array.isArray(bbox) && bbox.length >= 6) {
    return {
      min: [finiteOr(bbox[0]), finiteOr(bbox[1]), finiteOr(bbox[2])],
      max: [finiteOr(bbox[3]), finiteOr(bbox[4]), finiteOr(bbox[5])],
    };
  }
  return null;
}

function findFrameBracket(frames, tMs) {
  const n = frames.length;
  if (n === 0) return null;
  if (n === 1 || tMs <= frames[0][F_TMS]) {
    return { i0: 0, i1: 0, alpha: 0 };
  }
  const lastIdx = n - 1;
  if (tMs >= frames[lastIdx][F_TMS]) {
    return { i0: lastIdx, i1: lastIdx, alpha: 0 };
  }
  let lo = 0;
  let hi = lastIdx;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid][F_TMS] <= tMs) lo = mid;
    else hi = mid;
  }
  const t0 = frames[lo][F_TMS];
  const t1 = frames[hi][F_TMS];
  const span = t1 - t0;
  const alpha = span > 1e-6 ? clamp((tMs - t0) / span, 0, 1) : 0;
  return { i0: lo, i1: hi, alpha };
}

function findTimeAtProgress(frames, targetProgress) {
  const n = frames.length;
  if (n === 0) return null;
  const scoreAt = (idx) => finiteOr(frames[idx][F_LAP], 0) + finiteOr(frames[idx][F_LAP_PROGRESS], 0);
  const firstScore = scoreAt(0);
  const lastScore = scoreAt(n - 1);
  if (targetProgress < firstScore || targetProgress > lastScore) return null;

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (scoreAt(mid) <= targetProgress) lo = mid;
    else hi = mid;
  }
  const s0 = scoreAt(lo);
  const s1 = scoreAt(hi);
  const span = s1 - s0;
  const u = span > 1e-6 ? clamp((targetProgress - s0) / span, 0, 1) : 0;
  return frames[lo][F_TMS] + (frames[hi][F_TMS] - frames[lo][F_TMS]) * u;
}

export class ArenaReplayViewer {
  constructor(container, options = {}) {
    if (!container) {
      throw new Error("ArenaReplayViewer requires a DOM container element");
    }
    this._container = container;
    this._apiBase = typeof options.apiBase === "string" ? options.apiBase.replace(/\/+$/, "") : "";
    this._packDir = options.packDir || options.pack || "";
    this._onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : null;
    this._loop = options.loop !== undefined ? Boolean(options.loop) : true;
    this._startCountdownDefault = options.startCountdown !== undefined ? options.startCountdown : true;

    // Feature toggles
    this._toggles = {
      showOfficialTextures: options.showOfficialTextures !== undefined ? Boolean(options.showOfficialTextures) : true,
      showSkydome: options.showSkydome !== undefined ? Boolean(options.showSkydome) : true,
      showObstacles: options.showObstacles !== undefined ? Boolean(options.showObstacles) : true,
      showTrajectory: options.showTrajectory !== undefined ? Boolean(options.showTrajectory) : true,
      showCenterline: options.showCenterline !== undefined ? Boolean(options.showCenterline) : false,
      showCollisionWireframe: options.showCollisionWireframe !== undefined ? Boolean(options.showCollisionWireframe) : false,
      showDebugPrimitives: options.showDebugPrimitives !== undefined ? Boolean(options.showDebugPrimitives) : true,
    };

    // Playback state
    this._replay = null;
    this._cars = [];
    this._stepDtMs = DEFAULT_STEP_DT_MS;
    this._durationMs = 0;
    this._totalFrames = 0;
    this._tMs = 0;
    this._exactFrameIndex = 0;
    this._playing = false;
    this._activeCountdownDurationMs = 0;
    this._countdownRemainingMs = 0;
    this._countdownGoFlashMs = 0;
    this._countdownOverlayEl = null;
    this._speed = finiteOr(options.speed, 1) > 0 ? finiteOr(options.speed, 1) : 1;
    this._focusedSlot = 0;
    this._loadToken = 0;
    this._disposed = false;
    this._lastRafMs = null;
    this._rafId = null;
    this._tick = null;
    this._onVisibilityChange = null;
    this._renderDirty = true;
    this._lastRenderMs = -1e9;
    this._renderIntervalMs = 0;
    this._pendingAdvanceMs = 0;
    this._isVisible = true;
    this._intersectionObserver = null;
    this._softwareRenderer = false;

    // Camera state (Z-up right-handed)
    this._cameraMode = options.cameraMode === "topdown" || options.cameraMode === "orbit"
      ? options.cameraMode
      : "chase";
    this._snapCamera = true;
    this._chasePos = new THREE.Vector3();
    this._chaseTarget = new THREE.Vector3();
    this._chaseDistance = 7.5;
    this._chaseHeight = 3.2;
    this._topdownHeight = 58;
    this._orbitAzimuth = Math.PI * 0.5;
    this._orbitElevation = 0.42;
    this._orbitDistance = 16;
    this._orbitPan = new THREE.Vector3(0, 0, 0.8);

    // Reusable scratch vectors/quaternions
    this._tmpQuatA = new THREE.Quaternion();
    this._tmpQuatB = new THREE.Quaternion();
    this._tmpQuatOut = new THREE.Quaternion();
    this._tmpVecA = new THREE.Vector3();
    this._tmpVecB = new THREE.Vector3();
    this._tmpVecC = new THREE.Vector3();
    this._tmpVecD = new THREE.Vector3();
    this._tmpForward = new THREE.Vector3();

    // Pointer interaction state
    this._dragMode = null;
    this._lastPointerX = 0;
    this._lastPointerY = 0;

    // Scene & Three.js resources
    const initW = Math.max(1, container.clientWidth || 800);
    const initH = Math.max(1, container.clientHeight || 450);

    const queryDebug = typeof window !== "undefined" && window.location
      ? parseDebugQueryParams(window.location.search)
      : { hasDebugParam: false, mode: "standard", forceFrontSide: false };
    this._debugRenderMode =
      options.debugRenderMode === "normals" || options.debugRenderMode === "litwhite"
        ? options.debugRenderMode
        : queryDebug.mode;
    this._forceFrontSide =
      options.forceFrontSide !== undefined
        ? Boolean(options.forceFrontSide)
        : queryDebug.forceFrontSide;
    this._exposure = clamp(finiteOr(options.exposure, DEFAULT_EXPOSURE), 0.4, 2.2);
    this._hemiIntensity = clamp(finiteOr(options.hemiIntensity, DEFAULT_HEMI_INTENSITY), 0, 3.0);
    this._lightingMirrorX = Boolean(options.lightingMirrorX);

    this._renderer = new THREE.WebGLRenderer({
      antialias: options.antialias !== undefined ? Boolean(options.antialias) : true,
      alpha: false,
      powerPreference: "high-performance",
    });
    try {
      const gl = this._renderer.getContext();
      const dbg = gl && typeof gl.getExtension === "function"
        ? gl.getExtension("WEBGL_debug_renderer_info")
        : null;
      const rendererName = dbg && typeof gl.getParameter === "function"
        ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "")
        : "";
      this._softwareRenderer = /basic render driver|swiftshader|llvmpipe|software/i.test(rendererName);
    } catch {
      this._softwareRenderer = false;
    }
    if (this._softwareRenderer) {
      this._renderIntervalMs = 66;
    }
    const defaultDpr = Math.min(window.devicePixelRatio || 1, this._softwareRenderer ? 0.75 : 2);
    const maxDpr = finiteOr(options.pixelRatio, defaultDpr);
    this._renderer.setPixelRatio(
      clamp(maxDpr, this._softwareRenderer ? 0.5 : 1, this._softwareRenderer ? 1.5 : 3)
    );
    this._renderer.setSize(initW, initH, false);
    this._renderer.outputColorSpace = THREE.SRGBColorSpace;
    this._renderer.toneMapping = THREE.NoToneMapping;
    this._renderer.toneMappingExposure = this._exposure;

    const canvas = this._renderer.domElement;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    canvas.style.touchAction = "none";
    container.appendChild(canvas);
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        try {
          if (window.getComputedStyle(container).position === "static") {
            container.style.position = "relative";
          }
        } catch {
          // ignore non-DOM test container
        }
      }
      const cdEl = document.createElement("div");
      cdEl.className = "arena-replay-countdown-overlay";
      cdEl.style.cssText =
        "position:absolute;top:20%;left:50%;transform:translate(-50%,-50%);" +
        "pointer-events:none;z-index:12;font:900 56px/1 system-ui,-apple-system,sans-serif;" +
        "letter-spacing:0.06em;color:#fff;text-shadow:0 4px 18px rgba(0,0,0,0.65);" +
        "padding:8px 20px;border-radius:14px;background:rgba(15,23,42,0.42);display:none;";
      container.appendChild(cdEl);
      this._countdownOverlayEl = cdEl;
    }

    this._scene = new THREE.Scene();
    this._scene.background = new THREE.Color(DEFAULT_SKY_BG_HEX);
    this._defaultFog = new THREE.Fog(DEFAULT_SKY_BG_HEX, 450, 2600);
    this._scene.fog = this._defaultFog;
    this._scene.environment = null;

    this._camera = new THREE.PerspectiveCamera(58, initW / initH, 0.2, 4500);
    this._camera.up.set(0, 0, 1);
    this._camera.position.set(0, 12, 8);
    this._camera.lookAt(0, 0, 0);

    // Z-up daylight rig matching WebClient RACE_LIGHTS (NoToneMapping, exposure 1.0, IBL off)
    this._ambientLight = new THREE.AmbientLight(0xffffff, DEFAULT_AMBIENT_INTENSITY);
    this._scene.add(this._ambientLight);

    this._hemiLight = new THREE.HemisphereLight(0xffffff, 0x4e5a46, this._hemiIntensity);
    this._hemiLight.position.set(0, 0, 1);
    this._scene.add(this._hemiLight);

    this._sunLight = new THREE.DirectionalLight(0xfff2df, DEFAULT_SUN_INTENSITY);
    this._scene.add(this._sunLight);

    // Shared diagnostic override materials (reused across reloads, disposed in dispose())
    this._debugNormalMat = new THREE.MeshNormalMaterial({
      side: this._effectiveMaterialSide(),
    });
    this._debugLitWhiteMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0.0,
      side: this._effectiveMaterialSide(),
    });
    this._syncLightingRig();

    // Scene layer roots
    this._skydomeRoot = new THREE.Group();
    this._skydomeRoot.name = "arena_skydome_root";
    this._scene.add(this._skydomeRoot);

    this._trackRoot = new THREE.Group();
    this._trackRoot.name = "arena_track_root";
    this._scene.add(this._trackRoot);

    this._collisionWireRoot = new THREE.Group();
    this._collisionWireRoot.name = "arena_collision_wire_root";
    this._collisionWireRoot.visible = this._toggles.showCollisionWireframe;
    this._scene.add(this._collisionWireRoot);

    // Dynamic obstacle visual matrices are evaluated in Y-up Three.js space;
    // rotating the container by +PI/2 around X aligns them 1:1 with Z-up physics.
    this._obstaclesRoot = new THREE.Group();
    this._obstaclesRoot.name = "arena_obstacles_root";
    this._obstaclesRoot.rotation.x = Math.PI / 2;
    this._obstaclesRoot.visible = this._toggles.showObstacles;
    this._scene.add(this._obstaclesRoot);

    this._obstaclesFallbackRoot = new THREE.Group();
    this._obstaclesFallbackRoot.name = "arena_obstacles_fallback_root";
    this._obstaclesFallbackRoot.visible = this._toggles.showObstacles;
    this._scene.add(this._obstaclesFallbackRoot);

    this._centerlineRoot = new THREE.Group();
    this._centerlineRoot.name = "arena_centerline_root";
    this._centerlineRoot.visible = this._toggles.showCenterline;
    this._scene.add(this._centerlineRoot);

    this._trajectoryRoot = new THREE.Group();
    this._trajectoryRoot.name = "arena_trajectory_root";
    this._trajectoryRoot.visible = this._toggles.showTrajectory;
    this._scene.add(this._trajectoryRoot);

    this._debugRoot = new THREE.Group();
    this._debugRoot.name = "arena_debug_root";
    this._debugRoot.visible = this._toggles.showDebugPrimitives;
    this._scene.add(this._debugRoot);

    this._carsRoot = new THREE.Group();
    this._carsRoot.name = "arena_cars_root";
    this._scene.add(this._carsRoot);

    // Per-load asset registries & caches
    this._trackTransform = buildDisplayTransform(null);
    this._replayAdapter = {
      flipX: false,
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      sourceFrame: "native",
    };
    this._trackMaterials = [];
    this._obsStaticMeshes = [];
    this._sharedTextures = new Map();
    this._sharedGeometries = new Set();
    this._kartModelCache = new Map();
    this._kartImageCache = new Map();
    this._kartTextureCache = new Map();
    this._obsRuntime = null;
    this._obsVisualEntries = [];
    this._obsCollidableGeo = null;
    this._skydomeAnchorZ = 0;
    this._hasOfficialSkydome = false;
    this._debugCacheKey = "";

    this._artStatus = this._createEmptyArtStatus();

    // Default fallback sky while idle
    this._fallbackSkyMesh = buildFallbackSkyDome();
    this._skydomeRoot.add(this._fallbackSkyMesh);
    this._skydomeRoot.visible = this._toggles.showSkydome;

    this._bindEvents();
    this._startLoop();
  }

  _createEmptyArtStatus(trackId = null) {
    return {
      trackId,
      mode: "idle",
      coordinateFrame: "native-unmirrored",
      sourceCoordinateFrame: "native",
      hasKtkz: false,
      hasArtDir: false,
      hasTrack1s: false,
      hasSkydome: false,
      skydomeLoaded: false,
      hasObstacles: false,
      obstacleCount: 0,
      hasGraph: false,
      texturesTotal: 0,
      texturesLoaded: 0,
      texturesFailed: 0,
      texturesMissingNames: [],
      uvTransformsApplied: 0,
      kartsOfficialLoaded: 0,
      kartsFallbackCount: 0,
      kartsPending: 0,
      kartsTotal: 0,
      fallbackKartIds: [],
      fallbackLayers: [],
    };
  }

  _recomputeFallbackLayers() {
    const a = this._artStatus;
    if (!a || a.mode === "idle" || a.mode === "loading") {
      if (a) a.fallbackLayers = [];
      return;
    }
    const layers = [];
    if (a.mode === "procedural" || !a.hasKtkz) {
      layers.push("track_geometry");
    }
    if (!a.hasArtDir) {
      layers.push("art_dir");
    }
    if (a.mode === "official" && a.texturesTotal > 0 && a.texturesFailed > 0) {
      layers.push("track_textures");
    }
    if (a.mode === "official" && !a.hasSkydome) {
      layers.push("skydome");
    }
    if (a.kartsTotal > 0 && a.kartsFallbackCount > 0) {
      layers.push("kart_models");
    }
    a.fallbackLayers = layers;
  }

  _mapReplayPoint(x, y, z, out = [0, 0, 0]) {
    const ad = this._replayAdapter;
    out[0] = (ad.flipX ? -x : x) + ad.offsetX;
    out[1] = y + ad.offsetY;
    out[2] = z + ad.offsetZ;
    return out;
  }

  _mapReplayVector(vx, vy, vz, out = [0, 0, 0]) {
    out[0] = this._replayAdapter.flipX ? -vx : vx;
    out[1] = vy;
    out[2] = vz;
    return out;
  }

  _mapReplayQuat(qw, qx, qy, qz, targetThreeQuat) {
    const q = mirrorOrientationQuat([qw, qx, qy, qz], this._replayAdapter.flipX);
    targetThreeQuat.set(q[1], q[2], q[3], q[0]).normalize();
    return targetThreeQuat;
  }

  _apiUrl(endpointPath, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v) !== "") {
        qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return `${this._apiBase}${endpointPath}${query ? `?${query}` : ""}`;
  }

  _bindEvents() {
    const canvas = this._renderer.domElement;

    this._onMouseDown = (ev) => {
      if (this._disposed) return;
      if (this._cameraMode !== "orbit") return;
      if (ev.button === 2 || (ev.button === 0 && ev.shiftKey)) {
        this._dragMode = "pan";
      } else if (ev.button === 0) {
        this._dragMode = "rotate";
      } else {
        return;
      }
      this._lastPointerX = ev.clientX;
      this._lastPointerY = ev.clientY;
      ev.preventDefault();
      this.requestRender();
    };

    this._onMouseMove = (ev) => {
      if (this._disposed || !this._dragMode) return;
      const dx = ev.clientX - this._lastPointerX;
      const dy = ev.clientY - this._lastPointerY;
      this._lastPointerX = ev.clientX;
      this._lastPointerY = ev.clientY;

      if (this._dragMode === "rotate") {
        this._orbitAzimuth -= dx * 0.0065;
        this._orbitElevation = clamp(this._orbitElevation + dy * 0.0055, 0.06, Math.PI * 0.48);
      } else if (this._dragMode === "pan") {
        const panScale = this._orbitDistance * 0.0016;
        const right = this._tmpVecA.set(1, 0, 0).applyQuaternion(this._camera.quaternion);
        const up = this._tmpVecB.set(0, 1, 0).applyQuaternion(this._camera.quaternion);
        this._orbitPan.addScaledVector(right, -dx * panScale);
        this._orbitPan.addScaledVector(up, dy * panScale);
      }
      this.requestRender();
    };

    this._onMouseUp = () => {
      if (!this._dragMode) return;
      this._dragMode = null;
      this.requestRender();
    };

    this._onContextMenu = (ev) => {
      if (this._cameraMode === "orbit") {
        ev.preventDefault();
      }
    };

    this._onWheel = (ev) => {
      if (this._disposed) return;
      ev.preventDefault();
      const factor = 1 + clamp(ev.deltaY, -300, 300) * 0.0012;
      if (this._cameraMode === "orbit") {
        this._orbitDistance = clamp(this._orbitDistance * factor, 3.0, 280.0);
      } else if (this._cameraMode === "topdown") {
        this._topdownHeight = clamp(this._topdownHeight * factor, 18.0, 220.0);
      } else {
        this._chaseDistance = clamp(this._chaseDistance * factor, 4.5, 18.0);
        this._chaseHeight = clamp(this._chaseDistance * 0.42, 2.0, 8.0);
      }
      this.requestRender();
    };

    this._onDblClick = () => {
      if (this._disposed) return;
      if (this._cameraMode === "orbit") {
        this._orbitPan.set(0, 0, 0.8);
        this._orbitDistance = 16;
        this._orbitElevation = 0.42;
      }
      this.requestRender();
    };

    canvas.addEventListener("mousedown", this._onMouseDown);
    window.addEventListener("mousemove", this._onMouseMove);
    window.addEventListener("mouseup", this._onMouseUp);
    canvas.addEventListener("contextmenu", this._onContextMenu);
    canvas.addEventListener("wheel", this._onWheel, { passive: false });
    canvas.addEventListener("dblclick", this._onDblClick);

    this._resizeObserver = null;
    if (typeof ResizeObserver !== "undefined") {
      this._resizeObserver = new ResizeObserver(() => {
        if (!this._disposed) this.resize();
      });
      this._resizeObserver.observe(this._container);
    }
    this._onWindowResize = () => {
      if (!this._disposed) this.resize();
    };
    window.addEventListener("resize", this._onWindowResize);

    // Pause rendering/playback while the viewport is switched away or scrolled offscreen
    if (typeof IntersectionObserver !== "undefined") {
      this._intersectionObserver = new IntersectionObserver((entries) => {
        const entry = entries && entries.length > 0 ? entries[entries.length - 1] : null;
        const visible = Boolean(entry && entry.isIntersecting);
        this._setViewportVisible(visible);
      }, { threshold: 0.01 });
      try {
        this._intersectionObserver.observe(this._container);
      } catch {
        this._intersectionObserver = null;
      }
    }
  }

  _setViewportVisible(visible) {
    const next = Boolean(visible);
    if (!next) {
      this._isVisible = false;
      this._stopLoop();
      return;
    }
    this._isVisible = true;
    if (this._rafId !== null) return;
    this._lastRafMs = null;
    this._lastRenderMs = -1e9;
    this._pendingAdvanceMs = 0;
    this._renderDirty = true;
    this._ensureLoop();
  }

  _effectiveMaterialSide() {
    return this._forceFrontSide ? THREE.FrontSide : THREE.DoubleSide;
  }

  _syncLightingRig() {
    const sunPos = alignLightPositionForMirrorX(BASE_SUN_POSITION, this._lightingMirrorX);
    this._sunLight.position.set(sunPos[0], sunPos[1], sunPos[2]);
    this._renderer.toneMapping =
      Math.abs(this._exposure - 1.0) > 1e-4
        ? THREE.LinearToneMapping
        : THREE.NoToneMapping;
    this._renderer.toneMappingExposure = this._exposure;
    this._scene.environment = null;

    if (this._debugRenderMode === "litwhite") {
      // Brightness diagnostic mode: pure white diffuse + sun light only
      this._sunLight.intensity = DEFAULT_SUN_INTENSITY;
      this._hemiLight.intensity = 0;
      this._ambientLight.intensity = 0;
      this._scene.fog = null;
    } else if (this._debugRenderMode === "normals") {
      this._sunLight.intensity = DEFAULT_SUN_INTENSITY;
      this._hemiLight.intensity = this._hemiIntensity;
      this._ambientLight.intensity = DEFAULT_AMBIENT_INTENSITY;
      this._scene.fog = null;
    } else {
      this._sunLight.intensity = DEFAULT_SUN_INTENSITY;
      this._hemiLight.intensity = this._hemiIntensity;
      this._ambientLight.intensity = DEFAULT_AMBIENT_INTENSITY;
      this._scene.fog = this._defaultFog;
    }
  }

  _restoreOriginalMaterials(root) {
    if (!root) return;
    root.traverse((obj) => {
      if (obj && obj.isMesh && obj.userData && obj.userData.__arenaOrigMaterial) {
        obj.material = obj.userData.__arenaOrigMaterial;
        delete obj.userData.__arenaOrigMaterial;
      }
    });
  }

  _applyDebugMaterialsToRoot(root) {
    if (!root) return;
    const side = this._effectiveMaterialSide();
    root.traverse((obj) => {
      if (!obj || !obj.isMesh || !obj.material) return;
      if (obj.userData && obj.userData.__arenaSkipDebugOverride) return;
      if (!obj.userData) obj.userData = {};
      if (!obj.userData.__arenaOrigMaterial) {
        obj.userData.__arenaOrigMaterial = obj.material;
      }
      const orig = obj.userData.__arenaOrigMaterial;
      if (this._debugRenderMode === "normals") {
        obj.material = this._debugNormalMat;
      } else if (this._debugRenderMode === "litwhite") {
        obj.material = this._debugLitWhiteMat;
      } else {
        obj.material = orig;
        delete obj.userData.__arenaOrigMaterial;
        const mats = Array.isArray(orig) ? orig : [orig];
        for (const mat of mats) {
          if (mat && mat.side !== side) {
            mat.side = side;
            mat.needsUpdate = true;
          }
        }
      }
    });
  }

  _syncDebugMaterials() {
    const side = this._effectiveMaterialSide();
    if (this._debugNormalMat.side !== side) {
      this._debugNormalMat.side = side;
      this._debugNormalMat.needsUpdate = true;
    }
    if (this._debugLitWhiteMat.side !== side) {
      this._debugLitWhiteMat.side = side;
      this._debugLitWhiteMat.needsUpdate = true;
    }
    this._syncLightingRig();
    this._applyDebugMaterialsToRoot(this._trackRoot);
    this._applyDebugMaterialsToRoot(this._obstaclesRoot);
    this._applyDebugMaterialsToRoot(this._obstaclesFallbackRoot);
    for (const actor of this._cars) {
      this._applyDebugMaterialsToRoot(actor.modelHolder);
    }
  }

  _clearLoadedScene() {
    // Restore original materials before disposal so shared debug materials remain valid
    this._restoreOriginalMaterials(this._trackRoot);
    this._restoreOriginalMaterials(this._obstaclesRoot);
    this._restoreOriginalMaterials(this._obstaclesFallbackRoot);
    for (const actor of this._cars) {
      this._restoreOriginalMaterials(actor.modelHolder);
    }

    const sharedTexSet = new Set(this._sharedTextures.values());
    for (const tex of this._kartTextureCache.values()) {
      if (tex) sharedTexSet.add(tex);
    }
    disposeObject3D(this._trackRoot, sharedTexSet, this._sharedGeometries);
    disposeObject3D(this._collisionWireRoot, sharedTexSet, this._sharedGeometries);
    disposeObject3D(this._obstaclesRoot, sharedTexSet, null);
    disposeObject3D(this._obstaclesFallbackRoot, sharedTexSet, null);
    disposeObject3D(this._centerlineRoot, null, null);
    disposeObject3D(this._trajectoryRoot, null, null);
    disposeObject3D(this._debugRoot, null, null);
    disposeObject3D(this._carsRoot, sharedTexSet, null);

    // Dispose skydome children except fallback sky mesh
    for (let i = this._skydomeRoot.children.length - 1; i >= 0; i -= 1) {
      const child = this._skydomeRoot.children[i];
      if (child === this._fallbackSkyMesh) continue;
      this._skydomeRoot.remove(child);
      disposeObject3D(child, sharedTexSet, null);
    }
    if (this._fallbackSkyMesh) {
      this._fallbackSkyMesh.visible = true;
    }

    this._trackRoot.clear();
    this._collisionWireRoot.clear();
    this._obstaclesRoot.clear();
    this._obstaclesFallbackRoot.clear();
    this._centerlineRoot.clear();
    this._trajectoryRoot.clear();
    this._debugRoot.clear();
    this._carsRoot.clear();

    for (const geo of this._sharedGeometries) {
      geo.dispose();
    }
    this._sharedGeometries.clear();

    for (const tex of this._sharedTextures.values()) {
      if (tex && typeof tex.dispose === "function") tex.dispose();
    }
    this._sharedTextures.clear();

    this._trackMaterials = [];
    this._obsStaticMeshes = [];
    this._cars = [];
    this._obsRuntime = null;
    this._obsVisualEntries = [];
    this._obsCollidableGeo = null;
    this._hasOfficialSkydome = false;
    this._skydomeAnchorZ = 0;
    this._debugCacheKey = "";
  }

  async _decodeTextureBytes(arrayBuffer, texName, formatHint = "", { flipY = false } = {}) {
    const bytes = new Uint8Array(arrayBuffer);
    const fmt = String(formatHint || "").toLowerCase();
    const maxAniso = Math.min(16, this._renderer.capabilities.getMaxAnisotropy() || 1);

    if (isDdsBytes(bytes) || fmt === "dds") {
      const decoded = decodeDds(bytes);
      const alphaInfo = analyzeRgbaAlpha(decoded.rgba);
      const tex = new THREE.DataTexture(
        decoded.rgba,
        decoded.width,
        decoded.height,
        THREE.RGBAFormat
      );
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.flipY = flipY;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = maxAniso;
      tex.needsUpdate = true;
      return { texture: tex, ...alphaInfo };
    }

    if (isTgaName(texName) || fmt === "tga") {
      const decoded = decodeTga(bytes);
      const alphaInfo = analyzeRgbaAlpha(decoded.rgba);
      const tex = new THREE.DataTexture(
        decoded.rgba,
        decoded.width,
        decoded.height,
        THREE.RGBAFormat
      );
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.flipY = flipY;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = maxAniso;
      tex.needsUpdate = true;
      return { texture: tex, ...alphaInfo };
    }

    // PNG / JPG / WebP via Image + ObjectURL
    const mime = fmt === "jpg" || fmt === "jpeg" || /\.jpe?g$/i.test(texName || "")
      ? "image/jpeg"
      : "image/png";
    const blob = new Blob([bytes], { type: mime });
    const img = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Failed to decode image texture ${texName || ""}`));
      };
      image.src = url;
    });

    const tex = new THREE.Texture(img);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.flipY = flipY;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = maxAniso;
    tex.needsUpdate = true;
    return {
      texture: tex,
      hasAlpha: mime === "image/png",
      isTranslucent: false,
    };
  }

  async _fetchTrackTexture(trackId, texName, metaEntry, pack, loadToken) {
    const cacheKey = `${trackId}::${texName}`;
    if (this._sharedTextures.has(cacheKey)) {
      const existing = this._sharedTextures.get(cacheKey);
      return existing ? existing.userData.__arenaTexMeta : null;
    }

    const queryUrl = this._apiUrl("/api/art/texture", { track: trackId, name: texName, pack });
    let primaryUrl = queryUrl;
    if (metaEntry && typeof metaEntry.url === "string" && metaEntry.url) {
      let resolved = metaEntry.url.startsWith("http")
        ? metaEntry.url
        : `${this._apiBase}${metaEntry.url.startsWith("/") ? metaEntry.url : `/${metaEntry.url}`}`;
      if (pack && !resolved.includes("pack=")) {
        resolved += `${resolved.includes("?") ? "&" : "?"}pack=${encodeURIComponent(pack)}`;
      }
      primaryUrl = resolved;
    }

    let resp = await fetch(primaryUrl).catch(() => null);
    if ((!resp || !resp.ok) && primaryUrl !== queryUrl) {
      resp = await fetch(queryUrl).catch(() => null);
    }
    if (!resp || !resp.ok) return null;
    const buf = await resp.arrayBuffer();
    if (this._disposed || loadToken !== this._loadToken) return null;

    const decoded = await this._decodeTextureBytes(buf, texName, metaEntry && metaEntry.format, { flipY: false });
    if (this._disposed || loadToken !== this._loadToken) {
      decoded.texture.dispose();
      return null;
    }
    decoded.texture.userData = { __arenaTexMeta: decoded };
    this._sharedTextures.set(cacheKey, decoded.texture);
    return decoded;
  }

  /**
   * Load a `.ksvx` replay object (`ksvx/v1.0` / `ksvx/v1.1` / legacy `rekart-arena-replay/v1`),
   * raw `KXB1`/UTF-8 bytes (`Uint8Array` / `ArrayBuffer`), or URL.
   */
  async loadReplay(replayInput, loadOptions = {}) {
    if (this._disposed) return { ok: false, reason: "disposed" };

    const loadToken = ++this._loadToken;
    let replay = replayInput;
    if (typeof replayInput === "string") {
      const resp = await fetch(replayInput);
      if (!resp.ok) {
        throw new Error(`Failed to fetch replay (${resp.status})`);
      }
      const rawBuf = await resp.arrayBuffer();
      if (this._disposed || loadToken !== this._loadToken) {
        return { ok: false, reason: "superseded" };
      }
      const parsed = parseKsvxBytes(new Uint8Array(rawBuf));
      if (!parsed.ok || !parsed.doc) {
        throw new Error(`Invalid .ksvx replay: ${(parsed.errors || ["Malformed .ksvx"]).join("; ")}`);
      }
      replay = parsed.doc;
    } else if (replayInput instanceof Uint8Array || replayInput instanceof ArrayBuffer) {
      const parsed = parseKsvxBytes(replayInput);
      if (!parsed.ok || !parsed.doc) {
        throw new Error(`Invalid .ksvx replay: ${(parsed.errors || ["Malformed .ksvx"]).join("; ")}`);
      }
      replay = parsed.doc;
    }
    if (!replay || typeof replay !== "object" || !Array.isArray(replay.cars)) {
      throw new Error("Invalid replay payload: expected ksvx/v1.0 object with cars[]");
    }

    this._clearLoadedScene();

    const pack = loadOptions.packDir || loadOptions.pack || replay.packDir || replay.pack || this._packDir || "";
    this._replay = replay;
    const rawStep = replay.stepDtMs === null ? null : finiteOr(replay.stepDtMs, 0);
    this._stepDtMs = rawStep && rawStep > 0 ? rawStep : DEFAULT_STEP_DT_MS;
    this._timingMode = replay.timingMode === "variable" || replay.stepDtMs === null ? "variable" : "fixed";
    this._sampleRateHz =
      this._timingMode === "fixed"
        ? (finiteOr(replay.sampleRateHz, 0) > 0 ? finiteOr(replay.sampleRateHz, 0) : Number((1000 / this._stepDtMs).toFixed(4)))
        : null;
    this._schema = typeof replay.schema === "string" && replay.schema ? replay.schema : "ksvx/v1.0";

    const trackId = String(replay.trackId || "demo_track");
    const mode = String(replay.mode || "tt");
    const rawCars = replay.cars;

    let maxDurationMs = 0;
    let maxFrames = 0;
    for (const c of rawCars) {
      const frames = Array.isArray(c && c.frames) ? c.frames : [];
      if (frames.length > maxFrames) maxFrames = frames.length;
      if (frames.length > 0) {
        const lastT = finiteOr(frames[frames.length - 1][F_TMS], 0);
        if (lastT > maxDurationMs) maxDurationMs = lastT;
      }
    }

    this._durationMs = maxDurationMs;
    this._totalFrames = maxFrames;
    this._tMs = 0;
    this._exactFrameIndex = 0;
    this._playing = loadOptions.autoplay !== undefined ? Boolean(loadOptions.autoplay) : true;
    const cdOpt = loadOptions.startCountdown !== undefined ? loadOptions.startCountdown : this._startCountdownDefault;
    const standingStart = !(replay.meta && replay.meta.standingStart === false);
    this._activeCountdownDurationMs =
      !standingStart || !cdOpt
        ? 0
        : (typeof cdOpt === "number" ? Math.max(0, Math.round(cdOpt)) : 3000);
    this._countdownRemainingMs = this._playing ? this._activeCountdownDurationMs : 0;
    this._countdownGoFlashMs = 0;
    this._syncCountdownOverlay();
    this._snapCamera = true;

    this._artStatus = this._createEmptyArtStatus(trackId);
    this._artStatus.mode = "loading";
    this._artStatus.kartsTotal = rawCars.length;
    this._artStatus.kartsPending = rawCars.length;

    // Seed initial un-mirrored display transform & replay adapter from replay metadata
    const initialRawTransform = replay.transform ? normalizeTransform(replay.transform) : null;
    this._trackTransform = buildDisplayTransform(initialRawTransform);
    this._replayAdapter = computeReplayToDisplayAdapter(
      replay,
      this._trackTransform,
      initialRawTransform
    );
    this._artStatus.sourceCoordinateFrame = this._replayAdapter.sourceFrame;

    // 1. Build car actors immediately with fallback 3D karts & trajectories
    const showLabels = rawCars.length > 1;
    for (let ci = 0; ci < rawCars.length; ci += 1) {
      const carSpec = rawCars[ci];
      const slot = Number.isInteger(carSpec.slot)
        ? carSpec.slot
        : (Number.isInteger(carSpec.carIndex) ? carSpec.carIndex : ci);
      const palette = TEAM_PALETTE[ci % TEAM_PALETTE.length];
      const isGhost = mode === "ghost" && ci > 0;
      const actor = this._createCarActor(carSpec, slot, palette, isGhost, showLabels);
      this._cars.push(actor);
      this._carsRoot.add(actor.root);
      this._buildCarTrajectory(actor, ci === 0);
    }

    this._focusedSlot = this._cars.length > 0 ? this._cars[0].slot : 0;

    // Place cars & camera at t = 0 right away so viewport is responsive immediately
    this._applyStateAtTime(0, 0);
    this._emitUpdate();

    // 2. Kick off async official kart model upgrades in parallel
    for (const actor of this._cars) {
      this._upgradeCarToOfficialModel(actor, pack, loadToken).catch(() => {});
    }

    // 3. Fetch track bundle + track sidecars in parallel
    let bundle = null;
    let sidecars = null;
    try {
      const [bundleRes, sidecarsRes] = await Promise.all([
        fetch(this._apiUrl("/api/art/track-bundle", { track: trackId, pack })).catch(() => null),
        fetch(this._apiUrl("/api/art/track-sidecars", { track: trackId, pack })).catch(() => null),
      ]);
      if (bundleRes && bundleRes.ok) {
        bundle = await bundleRes.json().catch(() => null);
      }
      if (sidecarsRes && sidecarsRes.ok) {
        sidecars = await sidecarsRes.json().catch(() => null);
      }
    } catch {
      // Fallback to procedural track below
    }

    if (this._disposed || loadToken !== this._loadToken) {
      return { ok: false, reason: "superseded" };
    }

    const rawBundleTransform =
      (bundle && bundle.transform) ||
      (sidecars && sidecars.entry && sidecars.entry.transform) ||
      replay.transform ||
      null;
    const displayTransform = buildDisplayTransform(rawBundleTransform);
    this._trackTransform = displayTransform;
    this._lightingMirrorX = Boolean(displayTransform.mirrorX);
    this._syncLightingRig();

    const prevAdapter = this._replayAdapter;
    const nextAdapter = computeReplayToDisplayAdapter(
      replay,
      displayTransform,
      rawBundleTransform ? normalizeTransform(rawBundleTransform) : null
    );
    this._replayAdapter = nextAdapter;
    this._artStatus.sourceCoordinateFrame = nextAdapter.sourceFrame;

    if (
      prevAdapter.flipX !== nextAdapter.flipX ||
      Math.abs(prevAdapter.offsetX - nextAdapter.offsetX) > 1e-4 ||
      Math.abs(prevAdapter.offsetY - nextAdapter.offsetY) > 1e-4 ||
      Math.abs(prevAdapter.offsetZ - nextAdapter.offsetZ) > 1e-4
    ) {
      disposeObject3D(this._trajectoryRoot, null, null);
      this._trajectoryRoot.clear();
      for (let ci = 0; ci < this._cars.length; ci += 1) {
        this._cars[ci].trajectoryLine = null;
        this._buildCarTrajectory(this._cars[ci], this._cars[ci].slot === this._focusedSlot);
      }
      this._debugCacheKey = "";
      this._snapCamera = true;
      this._applyStateAtTime(this._tMs, this._exactFrameIndex);
    }

    this._artStatus.hasKtkz = Boolean(bundle && bundle.hasKtkz);
    this._artStatus.hasArtDir = Boolean(bundle && bundle.hasArtDir);
    this._artStatus.hasTrack1s = Boolean(bundle && bundle.hasTrack1s);
    this._artStatus.hasSkydome = Boolean(bundle && bundle.hasSkydome);
    this._artStatus.hasGraph = Boolean((bundle && bundle.hasGraph) || (sidecars && sidecars.graph));
    this._artStatus.hasObstacles = Boolean((bundle && bundle.hasObs) || (sidecars && sidecars.obs));
    this._artStatus.texturesMissingNames = Array.isArray(bundle && bundle.missingTextures)
      ? bundle.missingTextures.slice(0, 20)
      : [];

    // 4. Build centerline & gate overlays from sidecars.graph (un-mirrored centered Z-up)
    if (sidecars && sidecars.graph) {
      this._buildCenterlineAndGates(sidecars.graph, displayTransform);
    }

    const obsStaticSkip =
      sidecars && sidecars.obs ? getObstacleStaticMeshIndices(sidecars.obs) : null;

    // 5. Build official KTRK track or procedural fallback track
    let builtOfficialTrack = false;
    if (bundle && !bundle.procedural && bundle.hasKtkz) {
      try {
        const ktrkResp = await fetch(this._apiUrl("/api/art/track-ktrk", { track: trackId, pack }));
        if (ktrkResp.ok) {
          const ktrkBuf = await ktrkResp.arrayBuffer();
          if (this._disposed || loadToken !== this._loadToken) {
            return { ok: false, reason: "superseded" };
          }
          builtOfficialTrack = this._buildKtrkTrack(
            ktrkBuf,
            displayTransform,
            bundle,
            trackId,
            pack,
            loadToken,
            obsStaticSkip
          );
        }
      } catch {
        builtOfficialTrack = false;
      }
    }

    if (!builtOfficialTrack) {
      this._artStatus.mode = "procedural";
      this._buildProceduralTrack(sidecars && sidecars.graph, displayTransform);
    } else {
      this._artStatus.mode = "official";
    }

    // 6. Load official skydome if available
    if (bundle && bundle.hasSkydome) {
      this._loadSkydome(trackId, displayTransform, bundle, pack, loadToken).catch(() => {});
    }

    // 7. Build Phase 2 dynamic obstacles from sidecars.obs (un-mirrored centered Z-up)
    if (sidecars && sidecars.obs) {
      this._buildDynamicObstacles(sidecars.obs, displayTransform, bundle, trackId, pack, loadToken);
      this._syncObstacleStaticMeshVisibility();
      this._updateObstacles(this._tMs);
    }

    this._syncDebugMaterials();
    this._recomputeFallbackLayers();
    this._emitUpdate();
    this.requestRender();
    return { ok: true, artStatus: { ...this._artStatus } };
  }

  _createCarActor(carSpec, slot, palette, isGhost, showLabels) {
    const root = new THREE.Group();
    root.name = `arena_car_${slot}`;

    const modelHolder = new THREE.Group();
    modelHolder.name = "kart_model_holder";
    const fallbackModel = buildFallbackKartModel(palette, isGhost);
    modelHolder.add(fallbackModel);
    root.add(modelHolder);

    // Team ground ring / beacon
    const ringGeo = new THREE.RingGeometry(1.18, 1.38, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: palette.hex,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: isGhost ? 0.35 : 0.72,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.set(0, 0, 0.06);
    ringMesh.visible = showLabels;
    root.add(ringMesh);

    // Dual rear exhaust flame cones (+Y is rear; ConeGeometry tip points +Y)
    const flameGroup = new THREE.Group();
    flameGroup.visible = false;
    const flameMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const flameCoreMat = new THREE.MeshBasicMaterial({
      color: 0xe0f2fe,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const flameOuterGeo = new THREE.ConeGeometry(0.16, 0.95, 10);
    flameOuterGeo.translate(0, 0.475, 0);
    const flameInnerGeo = new THREE.ConeGeometry(0.09, 0.58, 10);
    flameInnerGeo.translate(0, 0.29, 0);

    for (const sx of [-0.26, 0.26]) {
      const outer = new THREE.Mesh(flameOuterGeo, flameMat);
      outer.position.set(sx, 1.12, 0.44);
      flameGroup.add(outer);

      const inner = new THREE.Mesh(flameInnerGeo, flameCoreMat);
      inner.position.set(sx, 1.12, 0.44);
      flameGroup.add(inner);
    }
    root.add(flameGroup);

    // Rear tire drift glow accents
    const driftGlowGroup = new THREE.Group();
    driftGlowGroup.visible = false;
    const driftMat = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const sparkGeo = new THREE.SphereGeometry(0.22, 10, 8);
    for (const sx of [-0.68, 0.68]) {
      const glow = new THREE.Mesh(sparkGeo, driftMat);
      glow.scale.set(0.75, 1.8, 0.55);
      glow.position.set(sx, 0.82, 0.14);
      driftGlowGroup.add(glow);
    }
    root.add(driftGlowGroup);

    // Floating sprite label when multiple cars exist
    let labelSprite = null;
    if (showLabels) {
      const labelText = carSpec.label || carSpec.team || `Car ${slot}`;
      labelSprite = makeLabelSprite(labelText, palette.css);
      labelSprite.position.set(0, 0, 1.95);
      root.add(labelSprite);
    }

    const frames = Array.isArray(carSpec.frames) ? carSpec.frames : [];
    const debugFrames = Array.isArray(carSpec.debugFrames)
      ? carSpec.debugFrames
      : (Array.isArray(carSpec.meta?.debugFrames) ? carSpec.meta.debugFrames : []);
    const rawFinish = carSpec.finishMs !== undefined && carSpec.finishMs !== null
      ? carSpec.finishMs
      : carSpec.finishTimeMs;
    const finishTimeMs =
      rawFinish !== null && rawFinish !== undefined && Number.isFinite(Number(rawFinish))
        ? Number(rawFinish)
        : null;

    return {
      slot,
      label: String(carSpec.label || carSpec.team || `Car ${slot}`),
      team: String(carSpec.team || ""),
      kartId: String(carSpec.kartId || "demo_kart"),
      finished: Boolean(carSpec.finished),
      finishTimeMs,
      maxSpeedKmh: finiteOr(carSpec.maxSpeedKmh, 0),
      preGoKeys: Array.isArray(carSpec?.meta?.preGoKeys) ? carSpec.meta.preGoKeys : null,
      frames,
      debugFrames,
      palette,
      isGhost,
      root,
      modelHolder,
      ringMesh,
      flameGroup,
      flameMat,
      flameCoreMat,
      driftGlowGroup,
      driftMat,
      labelSprite,
      trajectoryLine: null,
      lastSample: null,
    };
  }

  async _loadKartSlotImage(kartId, slotKey, pack, loadToken) {
    const cacheKey = `${kartId}::img::${slotKey}`;
    if (this._kartImageCache.has(cacheKey)) {
      return this._kartImageCache.get(cacheKey);
    }
    try {
      const resp = await fetch(this._apiUrl("/api/art/kart-texture", {
        kart: kartId,
        slot: slotKey,
        pack,
      }));
      if (!resp.ok) {
        this._kartImageCache.set(cacheKey, null);
        return null;
      }
      const buf = await resp.arrayBuffer();
      if (this._disposed || loadToken !== this._loadToken) return null;
      const blob = new Blob([buf], { type: "image/png" });
      const img = await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const image = new Image();
        image.onload = () => {
          URL.revokeObjectURL(url);
          resolve(image);
        };
        image.onerror = () => {
          URL.revokeObjectURL(url);
          reject(new Error(`Failed to decode kart PNG ${kartId}/${slotKey}`));
        };
        image.src = url;
      });
      if (this._disposed || loadToken !== this._loadToken) return null;
      this._kartImageCache.set(cacheKey, img);
      return img;
    } catch {
      this._kartImageCache.set(cacheKey, null);
      return null;
    }
  }

  async loadKartMesh(
    kartId,
    {
      pack = "",
      isGhost = false,
      fallbackColor = 0x3b82f6,
      useNeutralPaint = true,
      loadToken = this._loadToken,
    } = {}
  ) {
    if (!kartId || this._disposed) return null;

    let modelData = this._kartModelCache.get(kartId);
    if (modelData === undefined) {
      try {
        const resp = await fetch(this._apiUrl("/api/art/kart-model", { kart: kartId, pack }));
        if (!resp.ok) {
          this._kartModelCache.set(kartId, null);
          return null;
        }
        modelData = await resp.json();
        if (!modelData || !Array.isArray(modelData.meshes) || modelData.meshes.length === 0) {
          this._kartModelCache.set(kartId, null);
          return null;
        }
        this._kartModelCache.set(kartId, modelData);
      } catch {
        this._kartModelCache.set(kartId, null);
        return null;
      }
    }
    if (!modelData || this._disposed || loadToken !== this._loadToken) return null;

    const availableSlots = Array.isArray(modelData.availableTextures)
      ? modelData.availableTextures.map((s) => Number(s))
      : [];
    const kartFlipY = modelData.uvFlipY !== undefined ? Boolean(modelData.uvFlipY) : false;
    const maxAniso = Math.min(16, this._renderer.capabilities.getMaxAnisotropy() || 1);

    const paint = kartPaintForCar(fallbackColor, useNeutralPaint);
    const bakeCacheKey = `${kartId}::baked::${paint.key}::flip${kartFlipY ? 1 : 0}`;
    let bakedEntry = this._kartTextureCache.get(bakeCacheKey);

    if (bakedEntry === undefined && availableSlots.length > 0) {
      const [img0, img1, img2] = await Promise.all([
        availableSlots.includes(0) ? this._loadKartSlotImage(kartId, 0, pack, loadToken) : Promise.resolve(null),
        availableSlots.includes(1) ? this._loadKartSlotImage(kartId, 1, pack, loadToken) : Promise.resolve(null),
        availableSlots.includes(2) ? this._loadKartSlotImage(kartId, 2, pack, loadToken) : Promise.resolve(null),
      ]);
      if (this._disposed || loadToken !== this._loadToken) return null;

      const composited = bakeKartCompositeCanvas({ img0, img1, img2, paint });
      if (composited) {
        const tex = new THREE.CanvasTexture(composited.canvas);
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.flipY = kartFlipY;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = maxAniso;
        tex.needsUpdate = true;
        tex.userData = {
          __arenaKartCutout: composited.hasCutout,
          __arenaChromaKeyed: composited.chromaKeyedCount,
        };
        bakedEntry = tex;
        this._kartTextureCache.set(bakeCacheKey, tex);
      } else {
        bakedEntry = null;
        this._kartTextureCache.set(bakeCacheKey, null);
      }
    }

    const officialGroup = new THREE.Group();
    officialGroup.name = `official_kart_${kartId}`;

    const tex = bakedEntry || null;
    const hasCutout = Boolean(tex && tex.userData && tex.userData.__arenaKartCutout);

    let builtAny = false;
    const trustedNormalsFrame = modelData.normalsFrame === KART_NORMALS_FRAME_ZUP_CCW;
    for (const m of modelData.meshes) {
      if (!m || !Array.isArray(m.positions) || m.positions.length < 9) continue;
      const geo = new THREE.BufferGeometry();
      const posArr = new Float32Array(m.positions);
      geo.setAttribute("position", new THREE.BufferAttribute(posArr, 3));
      if (Array.isArray(m.uvs) && m.uvs.length >= (m.positions.length / 3) * 2) {
        geo.setAttribute("uv", new THREE.Float32BufferAttribute(m.uvs, 2));
      }
      let idxArr = null;
      let flippedClosed = false;
      if (Array.isArray(m.indices) && m.indices.length >= 3) {
        idxArr = new Uint32Array(m.indices);
        if (!trustedNormalsFrame && computeSignedVolume(posArr, idxArr) < -1e-5) {
          swapTriangleWindingInPlace(idxArr);
          flippedClosed = true;
        }
        geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
      }
      if (
        trustedNormalsFrame &&
        !flippedClosed &&
        Array.isArray(m.normals) &&
        m.normals.length === m.positions.length
      ) {
        geo.setAttribute("normal", new THREE.Float32BufferAttribute(m.normals, 3));
      } else {
        geo.computeVertexNormals();
      }

      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        color: tex ? 0xffffff : fallbackColor,
        roughness: 0.85,
        metalness: 0.0,
        side: this._effectiveMaterialSide(),
        alphaTest: hasCutout ? 127 / 255 : 0,
        transparent: isGhost,
        opacity: isGhost ? 0.55 : 1.0,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = m.name || "kart_part";
      officialGroup.add(mesh);
      builtAny = true;
    }

    if (!builtAny) return null;

    // Optional ground shadow quad if model declares hasShadow
    const bbox = normalizeBbox(modelData.bbox);
    if (modelData.hasShadow) {
      const shadowCacheKey = `${kartId}::slot::shadow::flip0`;
      let shadowTex = this._kartTextureCache.get(shadowCacheKey);
      if (shadowTex === undefined) {
        const shadowImg = await this._loadKartSlotImage(kartId, "shadow", pack, loadToken);
        if (shadowImg && !this._disposed && loadToken === this._loadToken) {
          shadowTex = new THREE.Texture(shadowImg);
          shadowTex.wrapS = THREE.ClampToEdgeWrapping;
          shadowTex.wrapT = THREE.ClampToEdgeWrapping;
          shadowTex.flipY = false;
          shadowTex.colorSpace = THREE.SRGBColorSpace;
          shadowTex.needsUpdate = true;
          this._kartTextureCache.set(shadowCacheKey, shadowTex);
        } else {
          shadowTex = null;
          this._kartTextureCache.set(shadowCacheKey, null);
        }
      }
      if (shadowTex && !this._disposed && loadToken === this._loadToken) {
        const w = bbox ? Math.max(1.2, (bbox.max[0] - bbox.min[0]) * 1.15) : 1.9;
        const l = bbox ? Math.max(1.8, (bbox.max[1] - bbox.min[1]) * 1.15) : 2.6;
        const shadowGeo = new THREE.PlaneGeometry(w, l);
        const shadowMat = new THREE.MeshBasicMaterial({
          map: shadowTex,
          transparent: true,
          opacity: isGhost ? 0.25 : 0.55,
          depthWrite: false,
        });
        const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
        shadowMesh.position.set(0, 0, 0.03);
        shadowMesh.userData.__arenaSkipDebugOverride = true;
        officialGroup.add(shadowMesh);
      }
    }

    return { group: officialGroup, bbox };
  }

  async _upgradeCarToOfficialModel(actor, pack, loadToken) {
    const loaded = await this.loadKartMesh(actor.kartId, {
      pack,
      isGhost: actor.isGhost,
      fallbackColor: actor.palette.hex,
      useNeutralPaint: this._cars.length <= 1,
      loadToken,
    });
    if (this._disposed || loadToken !== this._loadToken) return;

    this._artStatus.kartsPending = Math.max(0, this._artStatus.kartsPending - 1);
    if (!loaded) {
      this._artStatus.kartsFallbackCount += 1;
      if (actor.kartId && !this._artStatus.fallbackKartIds.includes(actor.kartId)) {
        this._artStatus.fallbackKartIds.push(actor.kartId);
      }
      this._recomputeFallbackLayers();
      this._emitUpdate();
      return;
    }

    const { group: officialGroup, bbox } = loaded;

    // Align exhaust flames, label height, and team ring to model bbox
    if (bbox) {
      const rearY = bbox.max[1] + 0.04;
      const midZ = bbox.min[2] + (bbox.max[2] - bbox.min[2]) * 0.42;
      for (const child of actor.flameGroup.children) {
        child.position.y = rearY;
        child.position.z = midZ;
      }
      if (actor.labelSprite) {
        actor.labelSprite.position.z = Math.max(1.6, bbox.max[2] + 0.85);
      }
    }

    // Swap fallback model cleanly for official 3D kart model
    this._restoreOriginalMaterials(actor.modelHolder);
    const preservedTexSet = new Set(this._sharedTextures.values());
    for (const tex of this._kartTextureCache.values()) {
      if (tex) preservedTexSet.add(tex);
    }
    disposeObject3D(actor.modelHolder, preservedTexSet, null);
    actor.modelHolder.clear();
    actor.modelHolder.add(officialGroup);
    this._applyDebugMaterialsToRoot(actor.modelHolder);

    this._artStatus.kartsOfficialLoaded += 1;
    this._recomputeFallbackLayers();
    this._emitUpdate();
  }

  _buildCarTrajectory(actor, isFocused) {
    const frames = actor.frames;
    if (!frames || frames.length < 2) return;

    const count = frames.length;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const rgb = [0, 0, 0];
    const pt = [0, 0, 0];

    for (let i = 0; i < count; i += 1) {
      const f = frames[i];
      const i3 = i * 3;
      this._mapReplayPoint(finiteOr(f[F_X], 0), finiteOr(f[F_Y], 0), finiteOr(f[F_Z], 0), pt);
      positions[i3] = pt[0];
      positions[i3 + 1] = pt[1];
      positions[i3 + 2] = pt[2] + 0.18;

      speedToColorRgb(finiteOr(f[F_SPEED_KMH], 0), rgb);
      colors[i3] = rgb[0];
      colors[i3 + 1] = rgb[1];
      colors[i3 + 2] = rgb[2];
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));

    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: isFocused ? 0.95 : 0.55,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.name = `trajectory_${actor.slot}`;
    line.renderOrder = 5;
    actor.trajectoryLine = line;
    this._trajectoryRoot.add(line);
  }

  _syncObstacleStaticMeshVisibility() {
    if (!this._obsStaticMeshes.length) return;
    const hideStatic = Boolean(this._toggles.showObstacles && this._obsVisualEntries.length > 0);
    for (let i = 0; i < this._obsStaticMeshes.length; i += 1) {
      this._obsStaticMeshes[i].visible = !hideStatic;
    }
  }

  _buildKtrkTrack(ktrkBuf, transform, bundle, trackId, pack, loadToken, obsStaticSkip = null) {
    const parsed = parseKtrkZUp(ktrkBuf, transform);
    if (!parsed.meshes.length) return false;

    const textureTable = (bundle && bundle.textures) || {};
    const meshUvTransforms = (bundle && bundle.meshUvTransforms && typeof bundle.meshUvTransforms === "object")
      ? bundle.meshUvTransforms
      : null;
    let uvTransformsApplied = 0;
    const materialsByTex = new Map();
    const trackMaterialCache = new Map();
    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const groups = new Map();
    const wireParts = [];
    const materialSide = this._effectiveMaterialSide();
    const getTrackMaterialRecord = (texture, untexturedColor) => {
      const materialKey = `${texture || ""}\u0000${untexturedColor}\u0000${materialSide}`;
      let record = trackMaterialCache.get(materialKey);
      if (record) return record;
      // Match WebClient's Lambert shading for track geometry; drop to unlit basic
      // material on software WebGL (WARP/SwiftShader/llvmpipe) to spare CPU rasterization.
      const mat = this._softwareRenderer
        ? new THREE.MeshBasicMaterial({ color: untexturedColor, side: materialSide, fog: true })
        : new THREE.MeshLambertMaterial({ color: untexturedColor, side: materialSide });
      const entry = {
        material: mat,
        officialTexture: null,
        officialAlphaTest: 0,
        officialTransparent: false,
        officialDepthWrite: true,
        untexturedColor,
      };
      record = { materialKey, mat, entry };
      trackMaterialCache.set(materialKey, record);
      this._trackMaterials.push(entry);
      if (texture) {
        let bucket = materialsByTex.get(texture);
        if (!bucket) {
          bucket = [];
          materialsByTex.set(texture, bucket);
        }
        bucket.push(entry);
      }
      return record;
    };

    for (let i = 0; i < parsed.meshes.length; i += 1) {
      const m = parsed.meshes[i];
      if (!m.positions.length || !m.indices.length) continue;

      const uvXf = meshUvTransforms ? (meshUvTransforms[i] ?? meshUvTransforms[String(i)]) : null;
      let uvsBuf = m.uvs;
      if (uvXf) {
        const transformed = applyUvTransform(m.uvs, uvXf);
        if (transformed) {
          uvsBuf = transformed;
          uvTransformsApplied += 1;
        }
      }

      const isCollidable = (m.flags & 1) !== 0;
      const untexturedColor = isCollidable ? 0x64748b : 0x94a3b8;
      const skippable = Boolean(obsStaticSkip && obsStaticSkip.has(i));
      const rec = getTrackMaterialRecord(m.texture || "", untexturedColor);
      // Merge static KTRK submeshes per material & obstacle-skip bucket to collapse
      // 500+ per-mesh draw calls down to a few dozen batches on all GPUs.
      const groupKey = `${rec.materialKey}\u0000${skippable ? "skip" : "main"}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          material: rec.mat,
          texture: m.texture || "",
          skippable,
          parts: [],
          meshIndices: [],
          uvTransformApplied: false,
          vertexCount: 0,
          indexCount: 0,
        };
        groups.set(groupKey, group);
      }
      group.parts.push({ pos: m.positions, uv: uvsBuf, idx: m.indices });
      group.meshIndices.push(i);
      group.uvTransformApplied = group.uvTransformApplied || Boolean(uvXf);
      group.vertexCount += Math.floor(m.positions.length / 3);
      group.indexCount += m.indices.length;

      if (isCollidable) {
        wireParts.push({ pos: m.positions, idx: m.indices });
      }
    }

    const buildMergedGeometry = (parts, totalVertexCount, totalIndexCount, withUv) => {
      const positions = new Float32Array(totalVertexCount * 3);
      const uvs = withUv ? new Float32Array(totalVertexCount * 2) : null;
      const indices = new Uint32Array(totalIndexCount);
      let vOff = 0;
      let uvOff = 0;
      let iOff = 0;
      for (const part of parts) {
        positions.set(part.pos, vOff);
        if (withUv) {
          uvs.set(part.uv, uvOff);
          uvOff += part.uv.length;
        }
        const vertBase = vOff / 3;
        for (let k = 0; k < part.idx.length; k += 1) {
          indices[iOff + k] = part.idx[k] + vertBase;
        }
        iOff += part.idx.length;
        vOff += part.pos.length;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      if (withUv) {
        geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      }
      geo.setIndex(new THREE.BufferAttribute(indices, 1));
      if (withUv) {
        geo.computeVertexNormals();
      }
      this._sharedGeometries.add(geo);
      return geo;
    };

    for (const group of groups.values()) {
      const geo = buildMergedGeometry(group.parts, group.vertexCount, group.indexCount, true);
      const mesh = new THREE.Mesh(geo, group.material);
      mesh.name = `track_batch_${group.meshIndices.length}`;
      mesh.userData.ktrkMeshIndex = group.meshIndices[0];
      mesh.userData.ktrkMeshIndices = group.meshIndices;
      mesh.userData.textureName = group.texture;
      mesh.userData.uvTransformApplied = group.uvTransformApplied;
      this._trackRoot.add(mesh);
      if (group.skippable) {
        this._obsStaticMeshes.push(mesh);
      }
    }

    if (wireParts.length > 0) {
      const wireVertexCount = wireParts.reduce((sum, part) => sum + Math.floor(part.pos.length / 3), 0);
      const wireIndexCount = wireParts.reduce((sum, part) => sum + part.idx.length, 0);
      const wireGeo = buildMergedGeometry(wireParts, wireVertexCount, wireIndexCount, false);
      const wireMesh = new THREE.Mesh(wireGeo, wireMat);
      wireMesh.name = "collision_wire_merged";
      wireMesh.renderOrder = 4;
      this._collisionWireRoot.add(wireMesh);
    }

    this._artStatus.uvTransformsApplied = uvTransformsApplied;

    // Async texture loading with bounded concurrency
    const texNames = [...materialsByTex.keys()];
    this._artStatus.texturesTotal = texNames.length;
    this._artStatus.texturesLoaded = 0;
    this._artStatus.texturesFailed = 0;

    const loadAllTextures = async () => {
      const concurrency = 6;
      let cursor = 0;
      const worker = async () => {
        while (cursor < texNames.length) {
          if (this._disposed || loadToken !== this._loadToken) return;
          const idx = cursor++;
          const texName = texNames[idx];
          const metaEntry = textureTable[texName] || null;
          if (metaEntry && metaEntry.found === false) {
            this._artStatus.texturesFailed += 1;
            continue;
          }
          try {
            const decoded = await this._fetchTrackTexture(trackId, texName, metaEntry, pack, loadToken);
            if (this._disposed || loadToken !== this._loadToken) return;
            if (!decoded) {
              this._artStatus.texturesFailed += 1;
              continue;
            }
            this._artStatus.texturesLoaded += 1;
            const entries = materialsByTex.get(texName) || [];
            for (const item of entries) {
              item.officialTexture = decoded.texture;
              if (decoded.isTranslucent) {
                item.officialTransparent = true;
                item.officialAlphaTest = 0.05;
                item.officialDepthWrite = false;
              } else if (decoded.hasAlpha) {
                item.officialTransparent = false;
                item.officialAlphaTest = 0.45;
                item.officialDepthWrite = true;
              } else {
                item.officialTransparent = false;
                item.officialAlphaTest = 0;
                item.officialDepthWrite = true;
              }
              this._applyTrackMaterialMode(item);
            }
            this.requestRender();
          } catch {
            this._artStatus.texturesFailed += 1;
          }
        }
      };

      const workers = [];
      for (let w = 0; w < Math.min(concurrency, texNames.length); w += 1) {
        workers.push(worker());
      }
      await Promise.all(workers);
      if (!this._disposed && loadToken === this._loadToken) {
        this._recomputeFallbackLayers();
        this._emitUpdate();
        this.requestRender();
      }
    };

    if (texNames.length > 0) {
      loadAllTextures().catch(() => {});
    }

    return true;
  }

  _applyTrackMaterialMode(item) {
    const mat = item.material;
    const useTex = this._toggles.showOfficialTextures && Boolean(item.officialTexture);
    if (useTex) {
      mat.map = item.officialTexture;
      mat.color.setHex(0xffffff);
      mat.transparent = item.officialTransparent;
      mat.alphaTest = item.officialAlphaTest;
      mat.depthWrite = item.officialDepthWrite;
    } else {
      mat.map = null;
      mat.color.setHex(item.untexturedColor);
      mat.transparent = false;
      mat.alphaTest = 0;
      mat.depthWrite = true;
    }
    mat.needsUpdate = true;
  }

  async _loadSkydome(trackId, transform, bundle, pack, loadToken) {
    const resp = await fetch(this._apiUrl("/api/art/skydome", { track: trackId, pack }));
    if (!resp.ok) return;
    const buf = await resp.arrayBuffer();
    if (this._disposed || loadToken !== this._loadToken) return;

    const skyTransform = {
      centerX: 0,
      centerY: 0,
      groundZ: 0,
      mirrorX: false,
    };
    const parsed = parseKtrkZUp(buf, skyTransform);
    if (!parsed.meshes.length) return;

    const skyGroup = new THREE.Group();
    skyGroup.name = "official_skydome";

    const skyTextures = (bundle && bundle.skydomeTextures && !Array.isArray(bundle.skydomeTextures))
      ? bundle.skydomeTextures
      : ((bundle && bundle.textures) || {});
    const skyUvTransforms = (bundle && bundle.skydomeUvTransforms && typeof bundle.skydomeUvTransforms === "object")
      ? bundle.skydomeUvTransforms
      : null;
    const matsByTex = new Map();

    // Compute bounds to center and normalize radius cleanly inside camera far plane
    const min = parsed.min;
    const max = parsed.max;
    const spanX = Math.abs(max[0] - min[0]);
    const spanY = Math.abs(max[1] - min[1]);
    const spanZ = Math.abs(max[2] - min[2]);
    const maxSpan = Math.max(spanX, spanY, spanZ, 1);
    const desiredRadius = 1100;
    const scale = maxSpan > 1 ? desiredRadius / (maxSpan * 0.5) : 1;

    const centerX = (min[0] + max[0]) * 0.5;
    const centerY = (min[1] + max[1]) * 0.5;
    const centerZ = min[2] >= -5 ? min[2] : (min[2] + max[2]) * 0.5;

    for (let i = 0; i < parsed.meshes.length; i += 1) {
      const m = parsed.meshes[i];
      if (!m.positions.length || !m.indices.length) continue;

      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
      const skyUvXf = skyUvTransforms ? (skyUvTransforms[i] ?? skyUvTransforms[String(i)]) : null;
      const skyUvs = (skyUvXf ? applyUvTransform(m.uvs, skyUvXf) : null) || m.uvs;
      geo.setAttribute("uv", new THREE.BufferAttribute(skyUvs, 2));
      // Official skydome triangles face inward toward the interior camera; normalize any outward dome inward
      const skyIdx = new Uint32Array(m.indices);
      if (computeSignedVolume(m.positions, skyIdx) > 1e-4) {
        swapTriangleWindingInPlace(skyIdx);
      }
      geo.setIndex(new THREE.BufferAttribute(skyIdx, 1));

      const mat = new THREE.MeshBasicMaterial({
        color: DEFAULT_SKY_BG_HEX,
        side: THREE.DoubleSide,
        fog: false,
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = -100 + i;
      mesh.frustumCulled = false;
      skyGroup.add(mesh);

      if (m.texture) {
        let arr = matsByTex.get(m.texture);
        if (!arr) {
          arr = [];
          matsByTex.set(m.texture, arr);
        }
        arr.push(mat);
      }
    }

    if (skyGroup.children.length === 0) return;

    const offsetX = -centerX;
    const offsetY = -centerY;
    const offsetZ = -centerZ;
    skyGroup.scale.setScalar(scale);
    skyGroup.position.set(offsetX * scale, offsetY * scale, offsetZ * scale);

    const wrapper = new THREE.Group();
    wrapper.name = "official_skydome_wrapper";
    wrapper.add(skyGroup);
    this._skydomeRoot.add(wrapper);
    this._hasOfficialSkydome = true;
    this._skydomeAnchorZ = 0;
    if (this._fallbackSkyMesh) {
      this._fallbackSkyMesh.visible = false;
    }

    // Load skydome textures asynchronously
    await Promise.all(
      [...matsByTex.entries()].map(async ([texName, mats]) => {
        try {
          const meta = skyTextures[texName] || null;
          const decoded = await this._fetchTrackTexture(trackId, texName, meta, pack, loadToken);
          if (!decoded || this._disposed || loadToken !== this._loadToken) return;
          for (const mat of mats) {
            mat.map = decoded.texture;
            mat.color.setHex(0xffffff);
            if (decoded.isTranslucent) {
              mat.transparent = true;
            }
            mat.needsUpdate = true;
          }
        } catch {
          // Keep fallback sky color on failed texture
        }
      })
    );

    if (!this._disposed && loadToken === this._loadToken) {
      this._artStatus.skydomeLoaded = true;
      this._emitUpdate();
    }
  }

  _buildProceduralTrack(graph, transform) {
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity;

    const expandPoint = (x, y, z) => {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
    };

    const roadPoints = [];
    const tmp = [0, 0, 0];
    if (graph && Array.isArray(graph.elements)) {
      for (const el of graph.elements) {
        if (!el || !Array.isArray(el.path)) continue;
        for (const pt of el.path) {
          if (!Array.isArray(pt) || pt.length < 3) continue;
          transformAssetPoint(pt[0], pt[1], pt[2], transform, tmp);
          expandPoint(tmp[0], tmp[1], tmp[2]);
          roadPoints.push([tmp[0], tmp[1], tmp[2]]);
        }
      }
    }

    for (const actor of this._cars) {
      for (let i = 0; i < actor.frames.length; i += 2) {
        const f = actor.frames[i];
        this._mapReplayPoint(finiteOr(f[F_X], 0), finiteOr(f[F_Y], 0), finiteOr(f[F_Z], 0), tmp);
        expandPoint(tmp[0], tmp[1], tmp[2]);
      }
    }

    if (!Number.isFinite(minX)) {
      minX = -120; maxX = 120; minY = -120; maxY = 120; minZ = 0;
    }

    const pad = 120;
    const width = Math.max(260, maxX - minX + pad * 2);
    const height = Math.max(260, maxY - minY + pad * 2);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const baseZ = minZ - 0.08;

    const gridTex = makeProceduralGridTexture();
    const repeatX = Math.max(10, Math.round(width / 8));
    const repeatY = Math.max(10, Math.round(height / 8));
    gridTex.repeat.set(repeatX, repeatY);

    const slabGeo = new THREE.PlaneGeometry(width, height);
    const slabMat = new THREE.MeshStandardMaterial({
      map: gridTex,
      roughness: 0.9,
      metalness: 0.05,
      side: this._effectiveMaterialSide(),
    });
    const slab = new THREE.Mesh(slabGeo, slabMat);
    slab.position.set(cx, cy, baseZ);
    this._trackRoot.add(slab);

    // Synthesize asphalt road ribbon along graph centerline (or focused car path)
    let ribbonPts = roadPoints;
    if (ribbonPts.length < 4 && this._cars.length > 0 && this._cars[0].frames.length >= 4) {
      ribbonPts = [];
      const fr = this._cars[0].frames;
      const step = Math.max(1, Math.floor(fr.length / 240));
      for (let i = 0; i < fr.length; i += step) {
        this._mapReplayPoint(finiteOr(fr[i][F_X], 0), finiteOr(fr[i][F_Y], 0), finiteOr(fr[i][F_Z], 0), tmp);
        ribbonPts.push([tmp[0], tmp[1], tmp[2]]);
      }
    }

    if (ribbonPts.length >= 2) {
      const halfRoad = 7.5;
      const positions = [];
      const uvs = [];
      const indices = [];
      let accumDist = 0;

      for (let i = 0; i < ribbonPts.length; i += 1) {
        const cur = ribbonPts[i];
        const prev = ribbonPts[Math.max(0, i - 1)];
        const next = ribbonPts[Math.min(ribbonPts.length - 1, i + 1)];
        if (i > 0) {
          accumDist += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        }
        let tx = next[0] - prev[0];
        let ty = next[1] - prev[1];
        const tLen = Math.hypot(tx, ty) || 1;
        tx /= tLen;
        ty /= tLen;
        const rx = ty;
        const ry = -tx;
        const rz = cur[2] - 0.02;

        positions.push(cur[0] - rx * halfRoad, cur[1] - ry * halfRoad, rz);
        positions.push(cur[0] + rx * halfRoad, cur[1] + ry * halfRoad, rz);
        uvs.push(0, accumDist * 0.1, 1, accumDist * 0.1);

        if (i < ribbonPts.length - 1) {
          const b = i * 2;
          indices.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        }
      }

      const roadGeo = new THREE.BufferGeometry();
      roadGeo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      roadGeo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      roadGeo.setIndex(indices);
      roadGeo.computeVertexNormals();
      this._sharedGeometries.add(roadGeo);

      const roadMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.82,
        metalness: 0.08,
        side: this._effectiveMaterialSide(),
      });
      const roadMesh = new THREE.Mesh(roadGeo, roadMat);
      this._trackRoot.add(roadMesh);

      // Start/finish checkered strip at first point
      const p0 = ribbonPts[0];
      const p1 = ribbonPts[1];
      const heading = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
      const checkTex = makeCheckeredStripTexture();
      const stripGeo = new THREE.PlaneGeometry(halfRoad * 2, 2.2);
      const stripMat = new THREE.MeshBasicMaterial({
        map: checkTex,
        side: THREE.DoubleSide,
      });
      const strip = new THREE.Mesh(stripGeo, stripMat);
      strip.position.set(p0[0], p0[1], p0[2] + 0.02);
      strip.rotation.z = heading - Math.PI * 0.5;
      this._trackRoot.add(strip);
    }
  }

  _buildDynamicObstacles(obsData, transform, bundle, trackId, pack, loadToken) {
    let runtime;
    try {
      runtime = createTrackObstacles(obsData, transform);
    } catch {
      return;
    }
    if (!runtime) return;

    this._obsRuntime = runtime;
    this._artStatus.hasObstacles = true;
    this._artStatus.obstacleCount = Array.isArray(runtime.obstacles) ? runtime.obstacles.length : 0;

    const textureTable = (bundle && bundle.textures) || {};
    const entriesByTex = new Map();

    if (Array.isArray(runtime.visualMeshes) && runtime.visualMeshes.length > 0) {
      for (let i = 0; i < runtime.visualMeshes.length; i += 1) {
        const vm = runtime.visualMeshes[i];
        const geoSrc = vm && vm.geo;
        if (!geoSrc || !geoSrc.positions || !geoSrc.indices || !geoSrc.indices.length) continue;

        const geo = new THREE.BufferGeometry();
        const posArr = new Float32Array(geoSrc.positions);
        const posAttr = new THREE.BufferAttribute(posArr, 3);
        if (vm.morph) {
          posAttr.setUsage(THREE.DynamicDrawUsage);
        }
        geo.setAttribute("position", posAttr);

        if (geoSrc.uvs && geoSrc.uvs.length) {
          const transformedUvs = applyUvTransform(geoSrc.uvs, vm.uv);
          if (transformedUvs) {
            geo.setAttribute("uv", new THREE.BufferAttribute(transformedUvs, 2));
          }
        }
        const obsIdx = new Uint32Array(geoSrc.indices);
        if (computeSignedVolume(posArr, obsIdx) < -1e-5) {
          swapTriangleWindingInPlace(obsIdx);
        }
        geo.setIndex(new THREE.BufferAttribute(obsIdx, 1));
        geo.computeVertexNormals();

        const untexturedColor = vm.collidable ? 0xf59e0b : 0x38bdf8;
        const baseOpacity = Number.isFinite(vm.baseOpacity) ? clamp(vm.baseOpacity, 0, 1) : 1;
        const mat = new THREE.MeshStandardMaterial({
          color: untexturedColor,
          roughness: 0.48,
          metalness: 0.18,
          side: this._effectiveMaterialSide(),
          transparent: baseOpacity < 0.999,
          opacity: baseOpacity,
        });

        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = vm.name || `obstacle_vis_${i}`;
        mesh.matrixAutoUpdate = false;
        mesh.matrix.fromArray(vm.threeMatrix);
        mesh.visible = Boolean(vm.visible);
        this._obstaclesRoot.add(mesh);

        const matItem = {
          material: mat,
          officialTexture: null,
          officialAlphaTest: 0,
          officialTransparent: baseOpacity < 0.999,
          officialDepthWrite: true,
          untexturedColor,
        };
        this._trackMaterials.push(matItem);
        this._obsVisualEntries.push({ mesh, vm, material: mat, posAttr, matItem });

        if (vm.texture) {
          let list = entriesByTex.get(vm.texture);
          if (!list) {
            list = [];
            entriesByTex.set(vm.texture, list);
          }
          list.push(matItem);
        }
      }

      // Async load official textures for obstacle visual meshes
      for (const [texName, items] of entriesByTex.entries()) {
        const meta = textureTable[texName] || null;
        if (meta && meta.found === false) continue;
        this._fetchTrackTexture(trackId, texName, meta, pack, loadToken)
          .then((decoded) => {
            if (!decoded || this._disposed || loadToken !== this._loadToken) return;
            for (const item of items) {
              item.officialTexture = decoded.texture;
              if (decoded.isTranslucent) {
                item.officialTransparent = true;
                item.officialAlphaTest = 0.05;
                item.officialDepthWrite = false;
              } else if (decoded.hasAlpha) {
                item.officialAlphaTest = 0.45;
              }
              this._applyTrackMaterialMode(item);
            }
            this.requestRender();
          })
          .catch(() => {});
      }
    } else if (runtime.collidableTriangleCount > 0) {
      // Physics-only obstacle fallback directly in Z-up world coordinates
      const geo = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(runtime.collidableTriangles, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute("position", posAttr);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        roughness: 0.45,
        metalness: 0.15,
        side: this._effectiveMaterialSide(),
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = "obstacle_collidable_fallback";
      this._obstaclesFallbackRoot.add(mesh);
      this._obsCollidableGeo = geo;
    }
  }

  _updateObstacles(tMs) {
    if (!this._obsRuntime) return;
    evaluateTrackObstacles(this._obsRuntime, tMs);

    for (let i = 0; i < this._obsVisualEntries.length; i += 1) {
      const entry = this._obsVisualEntries[i];
      const vm = entry.vm;
      entry.mesh.visible = Boolean(vm.visible);
      entry.mesh.matrix.fromArray(vm.threeMatrix);
      entry.mesh.matrixWorldNeedsUpdate = true;

      if (vm.morphPositions && entry.posAttr) {
        entry.posAttr.array.set(vm.morphPositions);
        entry.posAttr.needsUpdate = true;
      }
      if (vm.alphaAnim) {
        const op = clamp(finiteOr(vm.opacity, 1), 0, 1);
        entry.material.opacity = op;
        entry.material.transparent = op < 0.999 || entry.matItem.officialTransparent;
      }
    }

    if (this._obsCollidableGeo) {
      const posAttr = this._obsCollidableGeo.getAttribute("position");
      if (posAttr) posAttr.needsUpdate = true;
      this._obsCollidableGeo.computeVertexNormals();
    }
  }

  _buildCenterlineAndGates(graph, transform) {
    const elements = Array.isArray(graph.elements) ? graph.elements : [];
    if (elements.length === 0) return;

    const linePositions = [];
    const gatePositions = [];
    const startGatePositions = [];
    const pA = [0, 0, 0];
    const pB = [0, 0, 0];
    const tmpV = [0, 0, 0];

    const startId = graph.startElementId;
    const finishId = graph.finishElementId;

    for (let ei = 0; ei < elements.length; ei += 1) {
      const el = elements[ei];
      if (!el) continue;

      if (Array.isArray(el.path) && el.path.length >= 2) {
        for (let pi = 0; pi < el.path.length - 1; pi += 1) {
          const a = el.path[pi];
          const b = el.path[pi + 1];
          if (!Array.isArray(a) || a.length < 3 || !Array.isArray(b) || b.length < 3) continue;
          transformAssetPoint(a[0], a[1], a[2], transform, pA);
          transformAssetPoint(b[0], b[1], b[2], transform, pB);
          linePositions.push(pA[0], pA[1], pA[2] + 0.22, pB[0], pB[1], pB[2] + 0.22);
        }
      }

      // Extract gate bar from element.gate (triA + triB + tangent, or simple left/right)
      if (el.gate && typeof el.gate === "object") {
        const isStartOrFinish = Boolean(
          el.finishGate ||
          (startId !== undefined && el.id === startId) ||
          (finishId !== undefined && el.id === finishId)
        );
        const dst = isStartOrFinish ? startGatePositions : gatePositions;
        const postHeight = isStartOrFinish ? 3.8 : 2.1;

        let leftPt = null;
        let rightPt = null;

        if (Array.isArray(el.gate.triA) && Array.isArray(el.gate.triB)) {
          const verts = [];
          for (const tri of [el.gate.triA, el.gate.triB]) {
            for (const v of tri) {
              if (Array.isArray(v) && v.length >= 3) {
                transformAssetPoint(v[0], v[1], v[2], transform, tmpV);
                verts.push([tmpV[0], tmpV[1], tmpV[2]]);
              }
            }
          }
          if (verts.length >= 2) {
            let tx = 0, ty = 1;
            if (Array.isArray(el.gate.tangent) && el.gate.tangent.length >= 2) {
              tx = transform.mirrorX ? -finiteOr(el.gate.tangent[0], 0) : finiteOr(el.gate.tangent[0], 0);
              ty = finiteOr(el.gate.tangent[1], 1);
            }
            const tLen = Math.hypot(tx, ty) || 1;
            const rx = ty / tLen;
            const ry = -tx / tLen;
            let minProj = Infinity;
            let maxProj = -Infinity;
            for (const v of verts) {
              const proj = v[0] * rx + v[1] * ry;
              if (proj < minProj) {
                minProj = proj;
                leftPt = v;
              }
              if (proj > maxProj) {
                maxProj = proj;
                rightPt = v;
              }
            }
          }
        } else if (Array.isArray(el.gate.left) && Array.isArray(el.gate.right)) {
          leftPt = transformAssetPoint(el.gate.left[0], el.gate.left[1], el.gate.left[2], transform, [0, 0, 0]);
          rightPt = transformAssetPoint(el.gate.right[0], el.gate.right[1], el.gate.right[2], transform, [0, 0, 0]);
        }

        if (leftPt && rightPt) {
          const zL = leftPt[2] + 0.24;
          const zR = rightPt[2] + 0.24;
          // Ground bar
          dst.push(leftPt[0], leftPt[1], zL, rightPt[0], rightPt[1], zR);
          // Vertical posts
          dst.push(leftPt[0], leftPt[1], zL, leftPt[0], leftPt[1], zL + postHeight);
          dst.push(rightPt[0], rightPt[1], zR, rightPt[0], rightPt[1], zR + postHeight);
          // Top crossbar for start/finish gate
          if (isStartOrFinish) {
            dst.push(
              leftPt[0], leftPt[1], zL + postHeight,
              rightPt[0], rightPt[1], zR + postHeight
            );
          }
        }
      }
    }

    if (linePositions.length >= 6) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(linePositions, 3));
      const mat = new THREE.LineBasicMaterial({
        color: 0x22c55e,
        transparent: true,
        opacity: 0.88,
        depthWrite: false,
      });
      const segs = new THREE.LineSegments(geo, mat);
      segs.renderOrder = 6;
      this._centerlineRoot.add(segs);
    }

    if (gatePositions.length >= 6) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(gatePositions, 3));
      const mat = new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
      });
      const segs = new THREE.LineSegments(geo, mat);
      segs.renderOrder = 6;
      this._centerlineRoot.add(segs);
    }

    if (startGatePositions.length >= 6) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(startGatePositions, 3));
      const mat = new THREE.LineBasicMaterial({
        color: 0xfacc15,
        transparent: true,
        opacity: 0.96,
        depthWrite: false,
      });
      const segs = new THREE.LineSegments(geo, mat);
      segs.renderOrder = 7;
      this._centerlineRoot.add(segs);
    }
  }

  _sampleCarState(actor, tMs, exactIndex = null) {
    const frames = actor.frames;
    if (!frames || frames.length === 0) return null;

    let f0, f1, alpha;
    if (exactIndex !== null) {
      const idx = clamp(exactIndex, 0, frames.length - 1);
      f0 = frames[idx];
      f1 = f0;
      alpha = 0;
    } else {
      const br = findFrameBracket(frames, tMs);
      if (!br) return null;
      f0 = frames[br.i0];
      f1 = frames[br.i1];
      alpha = br.alpha;
    }

    const rawX = f0[F_X] + (f1[F_X] - f0[F_X]) * alpha;
    const rawY = f0[F_Y] + (f1[F_Y] - f0[F_Y]) * alpha;
    const rawZ = f0[F_Z] + (f1[F_Z] - f0[F_Z]) * alpha;
    const dispPos = this._mapReplayPoint(rawX, rawY, rawZ);
    const x = dispPos[0];
    const y = dispPos[1];
    const z = dispPos[2];

    this._mapReplayQuat(
      finiteOr(f0[F_QW], 1),
      finiteOr(f0[F_QX], 0),
      finiteOr(f0[F_QY], 0),
      finiteOr(f0[F_QZ], 0),
      this._tmpQuatA
    );

    if (alpha > 1e-6 && f0 !== f1) {
      this._mapReplayQuat(
        finiteOr(f1[F_QW], 1),
        finiteOr(f1[F_QX], 0),
        finiteOr(f1[F_QY], 0),
        finiteOr(f1[F_QZ], 0),
        this._tmpQuatB
      );
      this._tmpQuatOut.copy(this._tmpQuatA).slerp(this._tmpQuatB, alpha);
    } else {
      this._tmpQuatOut.copy(this._tmpQuatA);
    }

    const rawVx = finiteOr(f0[F_VX], 0) + (finiteOr(f1[F_VX], 0) - finiteOr(f0[F_VX], 0)) * alpha;
    const rawVy = finiteOr(f0[F_VY], 0) + (finiteOr(f1[F_VY], 0) - finiteOr(f0[F_VY], 0)) * alpha;
    const rawVz = finiteOr(f0[F_VZ], 0) + (finiteOr(f1[F_VZ], 0) - finiteOr(f0[F_VZ], 0)) * alpha;
    const dispVel = this._mapReplayVector(rawVx, rawVy, rawVz);
    const vx = dispVel[0];
    const vy = dispVel[1];
    const vz = dispVel[2];
    const speedKmh = finiteOr(f0[F_SPEED_KMH], 0) + (finiteOr(f1[F_SPEED_KMH], 0) - finiteOr(f0[F_SPEED_KMH], 0)) * alpha;
    const driftGauge = finiteOr(f0[F_DRIFT_GAUGE], 0) + (finiteOr(f1[F_DRIFT_GAUGE], 0) - finiteOr(f0[F_DRIFT_GAUGE], 0)) * alpha;
    const exceedGauge = finiteOr(f0[F_EXCEED_GAUGE], 0) + (finiteOr(f1[F_EXCEED_GAUGE], 0) - finiteOr(f0[F_EXCEED_GAUGE], 0)) * alpha;
    const lap0 = finiteOr(f0[F_LAP], 0);
    const lap1 = finiteOr(f1[F_LAP], 0);
    const lapProgress = lap0 === lap1
      ? finiteOr(f0[F_LAP_PROGRESS], 0) + (finiteOr(f1[F_LAP_PROGRESS], 0) - finiteOr(f0[F_LAP_PROGRESS], 0)) * alpha
      : finiteOr(f0[F_LAP_PROGRESS], 0);

    if (this._countdownRemainingMs > 0 && tMs <= 0 && exactIndex === null) {
      const cdDur = this._activeCountdownDurationMs > 0 ? this._activeCountdownDurationMs : 3000;
      const elapsedCdMs = Math.max(0, Math.min(cdDur, cdDur - this._countdownRemainingMs));
      let preGoMask = 0;
      if (Array.isArray(actor.preGoKeys)) {
        for (let i = 0; i < actor.preGoKeys.length; i += 1) {
          const ev = actor.preGoKeys[i];
          if (!Array.isArray(ev) || ev.length < 2) continue;
          const evT = Number(ev[0]);
          if (!Number.isFinite(evT) || evT > elapsedCdMs) break;
          preGoMask = Number(ev[1]) & 0x7f;
        }
      }
      return {
        slot: actor.slot,
        label: actor.label,
        team: actor.team,
        kartId: actor.kartId,
        finished: actor.finished,
        finishTimeMs: actor.finishTimeMs,
        maxSpeedKmh: actor.maxSpeedKmh,
        tMs: 0,
        x,
        y,
        z,
        qw: this._tmpQuatOut.w,
        qx: this._tmpQuatOut.x,
        qy: this._tmpQuatOut.y,
        qz: this._tmpQuatOut.z,
        vx: 0,
        vy: 0,
        vz: 0,
        speedKmh: 0,
        mask: preGoMask,
        driftGauge: 0,
        nitroSlots: 0,
        boostActive: false,
        miniBoostReady: false,
        dualBoostReady: false,
        exceedGauge: 0,
        exceedActive: false,
        drifting: false,
        grounded: f0[F_GROUNDED] !== 0 && f0[F_GROUNDED] !== false,
        lap: lap0,
        lapProgress,
      };
    }

    return {
      slot: actor.slot,
      label: actor.label,
      team: actor.team,
      kartId: actor.kartId,
      finished: actor.finished,
      finishTimeMs: actor.finishTimeMs,
      maxSpeedKmh: actor.maxSpeedKmh,
      tMs: exactIndex !== null ? finiteOr(f0[F_TMS], tMs) : tMs,
      x,
      y,
      z,
      qw: this._tmpQuatOut.w,
      qx: this._tmpQuatOut.x,
      qy: this._tmpQuatOut.y,
      qz: this._tmpQuatOut.z,
      vx,
      vy,
      vz,
      speedKmh,
      mask: finiteOr(f0[F_MASK], 0) | 0,
      driftGauge,
      nitroSlots: finiteOr(f0[F_NITRO_SLOTS], 0),
      boostActive: Boolean(f0[F_BOOST_ACTIVE]),
      miniBoostReady: Boolean(f0[F_MINI_BOOST_READY]),
      dualBoostReady: Boolean(f0[F_DUAL_BOOST_READY]),
      exceedGauge,
      exceedActive: Boolean(f0[F_EXCEED_ACTIVE]),
      drifting: Boolean(f0[F_DRIFTING]),
      grounded: Boolean(f0[F_GROUNDED]),
      lap: lap0,
      lapProgress,
    };
  }

  _updateDebugPrimitives(tMs) {
    if (!this._toggles.showDebugPrimitives || !this._replay) {
      this._debugRoot.visible = false;
      return;
    }

    const activeSets = [];
    const keyParts = [];

    const pickDebugFrame = (debugFrames, tag) => {
      if (!Array.isArray(debugFrames) || debugFrames.length === 0) return;
      let lo = 0;
      let hi = debugFrames.length - 1;
      if (tMs < finiteOr(debugFrames[0].tMs, 0) - this._stepDtMs * 2) return;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (finiteOr(debugFrames[mid].tMs, 0) <= tMs) lo = mid;
        else hi = mid;
      }
      const chosen = finiteOr(debugFrames[hi].tMs, 0) <= tMs ? hi : lo;
      const df = debugFrames[chosen];
      if (!df || !Array.isArray(df.primitives) || df.primitives.length === 0) return;
      keyParts.push(`${tag}:${chosen}`);
      activeSets.push(df.primitives);
    };

    const focusedActor = this._getFocusedActor();
    if (focusedActor) {
      pickDebugFrame(focusedActor.debugFrames, `car${focusedActor.slot}`);
    }
    const globalDebugFrames = Array.isArray(this._replay.debugFrames)
      ? this._replay.debugFrames
      : (Array.isArray(this._replay.meta?.debugFrames) ? this._replay.meta.debugFrames : null);
    if (globalDebugFrames) {
      pickDebugFrame(globalDebugFrames, "global");
    }

    this._debugRoot.visible = activeSets.length > 0;
    const nextKey = keyParts.join("|");
    if (nextKey === this._debugCacheKey) return;
    this._debugCacheKey = nextKey;

    disposeObject3D(this._debugRoot, null, null);
    this._debugRoot.clear();
    if (activeSets.length === 0) return;

    const hitSphereGeo = new THREE.SphereGeometry(0.22, 8, 6);
    const pointSphereGeo = new THREE.SphereGeometry(1, 10, 8);
    let usedHitGeo = false;
    let usedPointGeo = false;

    for (const primitives of activeSets) {
      for (let i = 0; i < primitives.length; i += 1) {
        const p = primitives[i];
        if (!p || typeof p !== "object") continue;

        if (p.kind === "ray" && Array.isArray(p.origin) && Array.isArray(p.dir)) {
          const orig = this._mapReplayPoint(finiteOr(p.origin[0], 0), finiteOr(p.origin[1], 0), finiteOr(p.origin[2], 0));
          const ox = orig[0];
          const oy = orig[1];
          const oz = orig[2];
          const dir = this._mapReplayVector(finiteOr(p.dir[0], 0), finiteOr(p.dir[1], 0), finiteOr(p.dir[2], 0));
          let dx = dir[0];
          let dy = dir[1];
          let dz = dir[2];
          const dLen = Math.hypot(dx, dy, dz) || 1;
          dx /= dLen; dy /= dLen; dz /= dLen;
          const dist = Math.max(0, finiteOr(p.distance, 10));
          const ex = ox + dx * dist;
          const ey = oy + dy * dist;
          const ez = oz + dz * dist;

          const colorHex = parseColorValue(p.color, p.hit ? 0xef4444 : 0x38bdf8);
          const geo = new THREE.BufferGeometry();
          geo.setAttribute("position", new THREE.Float32BufferAttribute([ox, oy, oz, ex, ey, ez], 3));
          const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.9 });
          const line = new THREE.Line(geo, mat);
          line.renderOrder = 10;
          this._debugRoot.add(line);

          if (p.hit) {
            usedHitGeo = true;
            const m = new THREE.Mesh(
              hitSphereGeo,
              new THREE.MeshBasicMaterial({ color: colorHex })
            );
            m.position.set(ex, ey, ez);
            m.renderOrder = 11;
            this._debugRoot.add(m);
          }
        } else if (p.kind === "point" && Array.isArray(p.pos)) {
          usedPointGeo = true;
          const colorHex = parseColorValue(p.color, 0xfacc15);
          const radius = Math.max(0.05, finiteOr(p.radius, 0.32));
          const m = new THREE.Mesh(
            pointSphereGeo,
            new THREE.MeshBasicMaterial({ color: colorHex })
          );
          const pt = this._mapReplayPoint(finiteOr(p.pos[0], 0), finiteOr(p.pos[1], 0), finiteOr(p.pos[2], 0));
          m.position.set(pt[0], pt[1], pt[2]);
          m.scale.setScalar(radius);
          m.renderOrder = 11;
          this._debugRoot.add(m);
        } else if (p.kind === "polyline" && Array.isArray(p.points) && p.points.length >= 2) {
          const verts = [];
          const tmpPt = [0, 0, 0];
          for (const pt of p.points) {
            if (Array.isArray(pt) && pt.length >= 3) {
              this._mapReplayPoint(finiteOr(pt[0], 0), finiteOr(pt[1], 0), finiteOr(pt[2], 0), tmpPt);
              verts.push(tmpPt[0], tmpPt[1], tmpPt[2]);
            }
          }
          if (verts.length >= 6) {
            const colorHex = parseColorValue(p.color, 0xa855f7);
            const geo = new THREE.BufferGeometry();
            geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
            const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.95 });
            const line = new THREE.Line(geo, mat);
            line.renderOrder = 10;
            this._debugRoot.add(line);
          }
        } else if (p.kind === "box" && Array.isArray(p.center)) {
          const sx = Array.isArray(p.size) ? finiteOr(p.size[0], 1) : finiteOr(p.size, 1);
          const sy = Array.isArray(p.size) ? finiteOr(p.size[1], sx) : sx;
          const sz = Array.isArray(p.size) ? finiteOr(p.size[2], sx) : sx;
          const colorHex = parseColorValue(p.color, 0x22c55e);
          const boxGeo = new THREE.BoxGeometry(sx, sy, sz);
          const edgesGeo = new THREE.EdgesGeometry(boxGeo);
          boxGeo.dispose();
          const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.9 });
          const wire = new THREE.LineSegments(edgesGeo, mat);
          const ctr = this._mapReplayPoint(finiteOr(p.center[0], 0), finiteOr(p.center[1], 0), finiteOr(p.center[2], 0));
          wire.position.set(ctr[0], ctr[1], ctr[2]);
          if (Array.isArray(p.quat) && p.quat.length === 4) {
            this._mapReplayQuat(p.quat[0], p.quat[1], p.quat[2], p.quat[3], wire.quaternion);
          }
          wire.renderOrder = 10;
          this._debugRoot.add(wire);
        }
      }
    }

    if (!usedHitGeo) hitSphereGeo.dispose();
    if (!usedPointGeo) pointSphereGeo.dispose();
  }

  _applyStateAtTime(tMs, exactIndex = null) {
    const pulse = 0.85 + 0.25 * Math.sin(tMs * 0.045);

    for (let i = 0; i < this._cars.length; i += 1) {
      const actor = this._cars[i];
      const sample = this._sampleCarState(actor, tMs, exactIndex);
      actor.lastSample = sample;
      if (!sample) {
        actor.root.visible = false;
        continue;
      }
      actor.root.visible = true;
      actor.root.position.set(sample.x, sample.y, sample.z);
      actor.root.quaternion.set(sample.qx, sample.qy, sample.qz, sample.qw);

      // Rear exhaust flames (exceedActive = gold-orange, boostActive = cyan-blue)
      const isExceed = sample.exceedActive;
      const isBoost = sample.boostActive;
      if (isExceed || isBoost) {
        actor.flameGroup.visible = true;
        if (isExceed) {
          actor.flameMat.color.setHex(0xf97316);
          actor.flameCoreMat.color.setHex(0xfef08a);
          actor.flameGroup.scale.set(1.18, 1.35 * pulse, 1.18);
        } else {
          actor.flameMat.color.setHex(0x06b6d4);
          actor.flameCoreMat.color.setHex(0xe0f2fe);
          actor.flameGroup.scale.set(1.0, 1.05 * pulse, 1.0);
        }
      } else {
        actor.flameGroup.visible = false;
      }

      // Rear tire drift glow accent
      actor.driftGlowGroup.visible = sample.drifting;
      if (sample.drifting) {
        actor.driftGlowGroup.scale.set(1, 0.9 + 0.25 * pulse, 1);
      }
    }

    this._updateObstacles(tMs);
    this._updateDebugPrimitives(tMs);
  }

  _getFocusedActor() {
    for (let i = 0; i < this._cars.length; i += 1) {
      if (this._cars[i].slot === this._focusedSlot) return this._cars[i];
    }
    return this._cars[0] || null;
  }

  _updateCamera(dtSec) {
    const focused = this._getFocusedActor();
    const s = focused && focused.lastSample;
    if (!s) return;

    this._camera.up.set(0, 0, 1);
    const carPos = this._tmpVecA.set(s.x, s.y, s.z);
    const carQuat = this._tmpQuatA.set(s.qx, s.qy, s.qz, s.qw).normalize();
    // Kart local forward is -Y in right-handed Z-up physics coordinates
    const forward = this._tmpForward.set(0, -1, 0).applyQuaternion(carQuat);

    if (this._cameraMode === "chase") {
      const horizLen = Math.hypot(forward.x, forward.y);
      const fx = horizLen > 1e-4 ? forward.x : 0;
      const fy = horizLen > 1e-4 ? forward.y : -1;
      const fz = clamp(forward.z * 0.35, -0.35, 0.35);
      const fLen = Math.hypot(fx, fy, fz) || 1;
      const nfx = fx / fLen;
      const nfy = fy / fLen;
      const nfz = fz / fLen;

      const desiredPos = this._tmpVecB.set(
        carPos.x - nfx * this._chaseDistance,
        carPos.y - nfy * this._chaseDistance,
        carPos.z - nfz * this._chaseDistance + this._chaseHeight
      );
      const desiredTarget = this._tmpVecC.set(
        carPos.x + nfx * 8.0,
        carPos.y + nfy * 8.0,
        carPos.z + nfz * 8.0 + 0.9
      );

      if (this._snapCamera) {
        this._chasePos.copy(desiredPos);
        this._chaseTarget.copy(desiredTarget);
        this._snapCamera = false;
      } else {
        const posAlpha = 1 - Math.exp(-8.5 * Math.max(0.001, dtSec));
        const tgtAlpha = 1 - Math.exp(-12.0 * Math.max(0.001, dtSec));
        this._chasePos.lerp(desiredPos, posAlpha);
        this._chaseTarget.lerp(desiredTarget, tgtAlpha);
      }

      this._camera.position.copy(this._chasePos);
      this._camera.lookAt(this._chaseTarget);
    } else if (this._cameraMode === "topdown") {
      // Slight -Y offset avoids Z-up lookAt degeneracy while remaining north-up overhead
      const desiredPos = this._tmpVecB.set(
        carPos.x,
        carPos.y - this._topdownHeight * 0.08,
        carPos.z + this._topdownHeight
      );
      if (this._snapCamera) {
        this._chasePos.copy(desiredPos);
        this._chaseTarget.copy(carPos);
        this._snapCamera = false;
      } else {
        const a = 1 - Math.exp(-10.0 * Math.max(0.001, dtSec));
        this._chasePos.lerp(desiredPos, a);
        this._chaseTarget.lerp(carPos, a);
      }
      this._camera.position.copy(this._chasePos);
      this._camera.lookAt(this._chaseTarget);
    } else {
      // Interactive Z-up spherical orbit around focused car + pan offset
      if (this._snapCamera) {
        this._orbitAzimuth = Math.atan2(-forward.y, -forward.x);
        this._snapCamera = false;
      }
      const target = this._tmpVecC.copy(carPos).add(this._orbitPan);
      const rHoriz = this._orbitDistance * Math.cos(this._orbitElevation);
      const camX = target.x + rHoriz * Math.cos(this._orbitAzimuth);
      const camY = target.y + rHoriz * Math.sin(this._orbitAzimuth);
      const camZ = target.z + this._orbitDistance * Math.sin(this._orbitElevation);
      this._camera.position.set(camX, camY, camZ);
      this._camera.lookAt(target);
    }

    // Keep skydome centered on camera
    this._skydomeRoot.position.set(
      this._camera.position.x,
      this._camera.position.y,
      this._camera.position.z - this._skydomeAnchorZ
    );
  }

  _buildLeaderboardAndSplit() {
    const entries = [];
    for (let i = 0; i < this._cars.length; i += 1) {
      const actor = this._cars[i];
      const s = actor.lastSample;
      const lap = s ? s.lap : 0;
      const lapProgress = s ? s.lapProgress : 0;
      const progressScore = lap + lapProgress;
      const finishedNow = Boolean(
        actor.finished && actor.finishTimeMs !== null && this._tMs >= actor.finishTimeMs
      );
      entries.push({
        rank: 0,
        slot: actor.slot,
        label: actor.label,
        team: actor.team,
        kartId: actor.kartId,
        lap,
        lapProgress,
        progressScore,
        speedKmh: s ? s.speedKmh : 0,
        finished: finishedNow,
        finishTimeMs: actor.finishTimeMs,
        gapProgress: 0,
      });
    }

    entries.sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished && a.finishTimeMs !== b.finishTimeMs) {
        return a.finishTimeMs - b.finishTimeMs;
      }
      if (Math.abs(b.progressScore - a.progressScore) > 1e-6) {
        return b.progressScore - a.progressScore;
      }
      if (Math.abs(b.speedKmh - a.speedKmh) > 1e-3) {
        return b.speedKmh - a.speedKmh;
      }
      return a.slot - b.slot;
    });

    const leaderScore = entries.length > 0 ? entries[0].progressScore : 0;
    for (let i = 0; i < entries.length; i += 1) {
      entries[i].rank = i + 1;
      entries[i].gapProgress = Number((leaderScore - entries[i].progressScore).toFixed(4));
    }

    let splitDeltaMs = null;
    if (this._cars.length >= 2) {
      const focused = this._getFocusedActor();
      let reference = null;
      if (this._replay && this._replay.mode === "ghost") {
        reference = this._cars.find((c) => c.slot !== focused.slot) || null;
      } else if (entries.length >= 2) {
        const refSlot = entries[0].slot === focused.slot ? entries[1].slot : entries[0].slot;
        reference = this._cars.find((c) => c.slot === refSlot) || null;
      }

      if (focused && reference && focused.lastSample && reference.lastSample) {
        const focusedProg = focused.lastSample.lap + focused.lastSample.lapProgress;
        const refProg = reference.lastSample.lap + reference.lastSample.lapProgress;
        const refTimeAtFocused = findTimeAtProgress(reference.frames, focusedProg);
        if (refTimeAtFocused !== null) {
          splitDeltaMs = Math.round(this._tMs - refTimeAtFocused);
        } else {
          const focusedTimeAtRef = findTimeAtProgress(focused.frames, refProg);
          if (focusedTimeAtRef !== null) {
            splitDeltaMs = Math.round(focusedTimeAtRef - this._tMs);
          }
        }
      }
    }

    return { leaderboard: entries, splitDeltaMs };
  }

  _resolveCurrentFrameIndex(focused) {
    if (this._exactFrameIndex !== null) return this._exactFrameIndex;
    const frames = focused && Array.isArray(focused.frames) ? focused.frames : null;
    if (frames && frames.length > 0) {
      const br = findFrameBracket(frames, this._tMs);
      if (br) return br.alpha >= 0.5 ? br.i1 : br.i0;
    }
    return clamp(Math.floor(this._tMs / this._stepDtMs), 0, Math.max(0, this._totalFrames - 1));
  }

  _emitUpdate({ markDirty = true } = {}) {
    if (this._disposed) return;
    if (markDirty) {
      this.requestRender();
    }
    if (!this._onUpdate) return;
    const focused = this._getFocusedActor();
    const { leaderboard, splitDeltaMs } = this._buildLeaderboardAndSplit();
    const frameIndex = this._resolveCurrentFrameIndex(focused);

    this._onUpdate({
      tMs: this._tMs,
      durationMs: this._durationMs,
      frameIndex,
      totalFrames: this._totalFrames,
      stepDtMs: this._timingMode === "variable" ? null : this._stepDtMs,
      sampleRateHz: this._sampleRateHz,
      timingMode: this._timingMode,
      schema: this._schema,
      playing: this._playing,
      speed: this._speed,
      cameraMode: this._cameraMode,
      focusedSlot: this._focusedSlot,
      focusedCar: focused && focused.lastSample ? { ...focused.lastSample } : null,
      leaderboard,
      splitDeltaMs,
      artStatus: { ...this._artStatus },
      debugRender: this.getDebugRenderState(),
    });
  }

  requestRender() {
    if (this._disposed) return;
    this._renderDirty = true;
    this._ensureLoop();
  }

  _isViewportInactive() {
    if (typeof document !== "undefined" && document.hidden === true) return true;
    if (!this._isVisible) return true;
    if (this._container) {
      if ((this._container.clientWidth || 0) === 0) return true;
      if ((this._container.clientHeight || 0) === 0) return true;
    }
    return false;
  }

  _stopLoop() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _ensureLoop() {
    if (this._disposed || this._rafId !== null || this._isViewportInactive()) return;
    if (typeof this._tick !== "function") return;
    this._rafId = requestAnimationFrame(this._tick);
  }

  _startLoop() {
    this._tick = (nowMs) => {
      this._rafId = null;
      if (this._disposed || this._isViewportInactive()) return;
      const now = Number.isFinite(nowMs)
        ? nowMs
        : (typeof performance !== "undefined" ? performance.now() : Date.now());
      const elapsedMs = this._lastRafMs === null ? 16.667 : clamp(now - this._lastRafMs, 0, 100);
      this._lastRafMs = now;

      const playing = Boolean(this._playing && this._replay && this._durationMs > 0);
      if (playing) {
        this._pendingAdvanceMs = Math.min(250, this._pendingAdvanceMs + elapsedMs);
      } else {
        this._pendingAdvanceMs = 0;
      }

      // On-demand rendering: idle paused views consume 0% CPU/GPU.
      // Hardware GPUs run uncapped at native rAF cadence (intervalMs = 0);
      // software WebGL adaptively paces frames to stay responsive.
      const intervalMs = playing && this._softwareRenderer ? this._renderIntervalMs : 0;
      const due = this._renderDirty || playing || this._dragMode !== null;
      const shouldRender =
        due && (this._renderDirty || intervalMs <= 0 || now - this._lastRenderMs >= intervalMs - 1);

      if (shouldRender) {
        const advanceMs = playing ? this._pendingAdvanceMs : 0;
        this._pendingAdvanceMs = 0;
        if (playing) {
          this._exactFrameIndex = null;
          const scaledAdvance = advanceMs * this._speed;
          if (this._countdownRemainingMs > 0) {
            if (scaledAdvance < this._countdownRemainingMs) {
              this._countdownRemainingMs -= scaledAdvance;
              this._tMs = 0;
            } else {
              const overflow = scaledAdvance - this._countdownRemainingMs;
              this._countdownRemainingMs = 0;
              this._countdownGoFlashMs = 750;
              this._tMs += overflow;
            }
          } else {
            if (this._countdownGoFlashMs > 0) {
              this._countdownGoFlashMs = Math.max(0, this._countdownGoFlashMs - scaledAdvance);
            }
            this._tMs += scaledAdvance;
          }
          if (this._tMs >= this._durationMs) {
            if (this._loop) {
              this._tMs = 0;
              this._countdownRemainingMs = this._activeCountdownDurationMs;
              this._countdownGoFlashMs = 0;
              this._snapCamera = true;
            } else {
              this._tMs = this._durationMs;
              this._playing = false;
            }
          }
          this._syncCountdownOverlay();
          this._applyStateAtTime(this._tMs, null);
          this._emitUpdate({ markDirty: false });
        }

        this._updateCamera((advanceMs || elapsedMs) * 0.001);
        const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
        this._renderer.render(this._scene, this._camera);
        const renderCostMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
        this._renderDirty = false;
        this._lastRenderMs = now;

        if (this._playing && this._softwareRenderer) {
          if (renderCostMs > 22) this._renderIntervalMs = Math.min(180, this._renderIntervalMs + 10);
          else if (renderCostMs < 10) this._renderIntervalMs = Math.max(50, this._renderIntervalMs - 4);
        }
      }

      if (!this._disposed && (this._playing || this._dragMode !== null || this._renderDirty)) {
        this._ensureLoop();
      }
    };

    if (!this._onVisibilityChange) {
      this._onVisibilityChange = () => {
        if (this._disposed) return;
        if (this._isViewportInactive()) {
          this._stopLoop();
          return;
        }
        this._lastRafMs = null;
        this._lastRenderMs = -1e9;
        this._pendingAdvanceMs = 0;
        this._renderDirty = true;
        this._ensureLoop();
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this._onVisibilityChange);
      }
    }
    this._renderDirty = true;
    this._ensureLoop();
  }

  // ---------------------------------------------------------------------------
  // Public Playback, Camera, Overlay & Lifecycle API
  // ---------------------------------------------------------------------------

  _computeCountdownStage() {
    if (this._countdownRemainingMs > 2000) return 1;
    if (this._countdownRemainingMs > 1000) return 2;
    if (this._countdownRemainingMs > 0) return 3;
    if (this._countdownGoFlashMs > 0 && this._playing) return 4;
    return 0;
  }

  _syncCountdownOverlay() {
    const el = this._countdownOverlayEl;
    if (!el) return;
    const stage = this._playing ? this._computeCountdownStage() : 0;
    if (stage === 0) {
      el.style.display = "none";
      el.textContent = "";
      return;
    }
    el.style.display = "block";
    el.textContent = stage === 1 ? "3" : stage === 2 ? "2" : stage === 3 ? "1" : "GO!";
    el.style.color = stage === 4 ? "#4ade80" : "#ffffff";
  }

  play() {
    if (this._disposed) return;
    if (this._durationMs > 0 && this._tMs >= this._durationMs) {
      this._tMs = 0;
      this._countdownRemainingMs = this._activeCountdownDurationMs;
      this._countdownGoFlashMs = 0;
      this._snapCamera = true;
    }
    this._playing = true;
    this._exactFrameIndex = null;
    this._syncCountdownOverlay();
    this._emitUpdate();
  }

  pause() {
    if (this._disposed) return;
    this._playing = false;
    this._syncCountdownOverlay();
    this._emitUpdate();
  }

  togglePlay() {
    if (this._playing) this.pause();
    else this.play();
    return this._playing;
  }

  setPlaying(flag) {
    if (flag) this.play();
    else this.pause();
  }

  setSpeed(multiplier) {
    const v = finiteOr(multiplier, 1);
    if (v <= 0) return;
    this._speed = clamp(v, 0.05, 16);
    this._emitUpdate();
  }

  seekTime(tMs) {
    if (this._disposed) return;
    this._countdownRemainingMs = 0;
    this._countdownGoFlashMs = 0;
    this._syncCountdownOverlay();
    this._tMs = clamp(finiteOr(tMs, 0), 0, this._durationMs);
    this._exactFrameIndex = null;
    this._snapCamera = true;
    this._applyStateAtTime(this._tMs, null);
    this._emitUpdate();
  }

  seekFrame(frameIndex) {
    if (this._disposed || this._totalFrames === 0) return;
    this._countdownRemainingMs = 0;
    this._countdownGoFlashMs = 0;
    this._syncCountdownOverlay();
    const idx = clamp(Math.round(finiteOr(frameIndex, 0)), 0, this._totalFrames - 1);
    this._exactFrameIndex = idx;
    const focused = this._getFocusedActor();
    if (focused && focused.frames[idx]) {
      this._tMs = finiteOr(focused.frames[idx][F_TMS], idx * this._stepDtMs);
    } else {
      this._tMs = clamp(idx * this._stepDtMs, 0, this._durationMs);
    }
    this._snapCamera = true;
    this._applyStateAtTime(this._tMs, idx);
    this._emitUpdate();
  }

  stepFrames(delta = 1) {
    if (this._disposed || this._totalFrames === 0) return;
    this._playing = false;
    const focused = this._getFocusedActor();
    const baseIdx = this._resolveCurrentFrameIndex(focused);
    const nextIdx = clamp(baseIdx + Math.trunc(finiteOr(delta, 1)), 0, this._totalFrames - 1);
    this.seekFrame(nextIdx);
  }

  restart() {
    this.seekFrame(0);
    if (this._playing && this._activeCountdownDurationMs > 0) {
      this._countdownRemainingMs = this._activeCountdownDurationMs;
      this._syncCountdownOverlay();
      this._emitUpdate();
    }
  }

  setCameraMode(mode) {
    if (mode !== "chase" && mode !== "topdown" && mode !== "orbit") return;
    if (this._cameraMode === mode) return;
    this._cameraMode = mode;
    this._dragMode = null;
    this._snapCamera = true;
    this._emitUpdate();
  }

  setFocusedSlot(slot) {
    const target = this._cars.find((c) => c.slot === slot);
    if (!target) return;
    this._focusedSlot = target.slot;
    this._snapCamera = true;
    this._debugCacheKey = "";
    for (const actor of this._cars) {
      if (actor.trajectoryLine && actor.trajectoryLine.material) {
        actor.trajectoryLine.material.opacity = actor.slot === this._focusedSlot ? 0.95 : 0.55;
      }
    }
    this._updateDebugPrimitives(this._tMs);
    this._emitUpdate();
  }

  cycleFocusedCar() {
    if (this._cars.length <= 1) return;
    const idx = this._cars.findIndex((c) => c.slot === this._focusedSlot);
    const next = this._cars[(idx + 1) % this._cars.length];
    this.setFocusedSlot(next.slot);
  }

  resetCamera() {
    this._chaseDistance = 7.5;
    this._chaseHeight = 3.2;
    this._topdownHeight = 58;
    this._orbitDistance = 16;
    this._orbitElevation = 0.42;
    this._orbitPan.set(0, 0, 0.8);
    this._snapCamera = true;
    this.requestRender();
  }

  setShowOfficialTextures(enabled) {
    this._toggles.showOfficialTextures = Boolean(enabled);
    for (let i = 0; i < this._trackMaterials.length; i += 1) {
      this._applyTrackMaterialMode(this._trackMaterials[i]);
    }
    this.requestRender();
  }

  setShowSkydome(enabled) {
    this._toggles.showSkydome = Boolean(enabled);
    this._skydomeRoot.visible = this._toggles.showSkydome;
    this.requestRender();
  }

  setShowObstacles(enabled) {
    this._toggles.showObstacles = Boolean(enabled);
    this._obstaclesRoot.visible = this._toggles.showObstacles;
    this._obstaclesFallbackRoot.visible = this._toggles.showObstacles;
    this._syncObstacleStaticMeshVisibility();
    this.requestRender();
  }

  setShowTrajectory(enabled) {
    this._toggles.showTrajectory = Boolean(enabled);
    this._trajectoryRoot.visible = this._toggles.showTrajectory;
    this.requestRender();
  }

  setShowCenterline(enabled) {
    this._toggles.showCenterline = Boolean(enabled);
    this._centerlineRoot.visible = this._toggles.showCenterline;
    this.requestRender();
  }

  setShowCollisionWireframe(enabled) {
    this._toggles.showCollisionWireframe = Boolean(enabled);
    this._collisionWireRoot.visible = this._toggles.showCollisionWireframe;
    this.requestRender();
  }

  setShowDebugPrimitives(enabled) {
    this._toggles.showDebugPrimitives = Boolean(enabled);
    this._updateDebugPrimitives(this._tMs);
    this.requestRender();
  }

  setDebugRenderMode(mode) {
    const next = mode === "normals" || mode === "litwhite" ? mode : "standard";
    if (this._debugRenderMode === next) return;
    this._debugRenderMode = next;
    this._syncDebugMaterials();
    this._emitUpdate();
  }

  setForceFrontSide(enabled) {
    const next = Boolean(enabled);
    if (this._forceFrontSide === next) return;
    this._forceFrontSide = next;
    this._syncDebugMaterials();
    this._emitUpdate();
  }

  setExposure(value) {
    const next = clamp(finiteOr(value, DEFAULT_EXPOSURE), 0.4, 2.2);
    this._exposure = next;
    this._syncLightingRig();
    this._emitUpdate();
  }

  setHemiIntensity(value) {
    const next = clamp(finiteOr(value, DEFAULT_HEMI_INTENSITY), 0, 3.0);
    this._hemiIntensity = next;
    this._syncLightingRig();
    this._emitUpdate();
  }

  setLightingMirrorX(mirrorX) {
    this._lightingMirrorX = Boolean(mirrorX);
    this._syncLightingRig();
    this.requestRender();
  }

  getDebugRenderState() {
    return {
      mode: this._debugRenderMode,
      forceFrontSide: this._forceFrontSide,
      exposure: this._exposure,
      hemiIntensity: this._hemiIntensity,
      toneMapping: this._renderer.toneMapping === THREE.LinearToneMapping ? "linear" : "none",
      lightingMirrorX: this._lightingMirrorX,
      sunPosition: [this._sunLight.position.x, this._sunLight.position.y, this._sunLight.position.z],
    };
  }

  setOption(name, value) {
    switch (name) {
      case "showOfficialTextures": this.setShowOfficialTextures(value); break;
      case "showSkydome": this.setShowSkydome(value); break;
      case "showObstacles": this.setShowObstacles(value); break;
      case "showTrajectory": this.setShowTrajectory(value); break;
      case "showCenterline": this.setShowCenterline(value); break;
      case "showCollisionWireframe": this.setShowCollisionWireframe(value); break;
      case "showDebugPrimitives": this.setShowDebugPrimitives(value); break;
      case "debugRenderMode": this.setDebugRenderMode(value); break;
      case "forceFrontSide": this.setForceFrontSide(value); break;
      case "exposure": this.setExposure(value); break;
      case "hemiIntensity": this.setHemiIntensity(value); break;
      case "cameraMode": this.setCameraMode(value); break;
      case "speed": this.setSpeed(value); break;
      case "loop": this._loop = Boolean(value); break;
      default: break;
    }
  }

  getState() {
    const focused = this._getFocusedActor();
    return {
      tMs: this._tMs,
      durationMs: this._durationMs,
      countdownRemainingMs: Math.max(0, Math.round(this._countdownRemainingMs)),
      countdownStage: this._computeCountdownStage(),
      frameIndex: this._resolveCurrentFrameIndex(focused),
      totalFrames: this._totalFrames,
      stepDtMs: this._timingMode === "variable" ? null : this._stepDtMs,
      sampleRateHz: this._sampleRateHz,
      timingMode: this._timingMode,
      schema: this._schema,
      playing: this._playing,
      speed: this._speed,
      cameraMode: this._cameraMode,
      focusedSlot: this._focusedSlot,
      toggles: { ...this._toggles },
      debugRender: this.getDebugRenderState(),
      artStatus: { ...this._artStatus },
    };
  }

  resize(width, height) {
    if (this._disposed) return;
    const w = Math.max(1, Math.floor(width || this._container.clientWidth || 1));
    const h = Math.max(1, Math.floor(height || this._container.clientHeight || 1));
    this._camera.aspect = w / h;
    this._camera.updateProjectionMatrix();
    this._renderer.setSize(w, h, false);
    if ((this._container.clientWidth || 0) > 0 && (this._container.clientHeight || 0) > 0) {
      this._isVisible = true;
      this._lastRafMs = null;
      this._pendingAdvanceMs = 0;
    }
    this.requestRender();
  }

  render() {
    if (this._disposed) return;
    this._updateCamera(0.016);
    this._renderer.render(this._scene, this._camera);
    this._renderDirty = false;
    this._lastRenderMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._loadToken += 1;

    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._onVisibilityChange);
      this._onVisibilityChange = null;
    }
    if (this._intersectionObserver) {
      try {
        this._intersectionObserver.disconnect();
      } catch {
        // ignore observer cleanup failure
      }
      this._intersectionObserver = null;
    }
    this._tick = null;

    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    window.removeEventListener("resize", this._onWindowResize);
    window.removeEventListener("mousemove", this._onMouseMove);
    window.removeEventListener("mouseup", this._onMouseUp);

    const canvas = this._renderer.domElement;
    if (canvas) {
      canvas.removeEventListener("mousedown", this._onMouseDown);
      canvas.removeEventListener("contextmenu", this._onContextMenu);
      canvas.removeEventListener("wheel", this._onWheel);
      canvas.removeEventListener("dblclick", this._onDblClick);
      if (canvas.parentNode === this._container) {
        this._container.removeChild(canvas);
      }
    }
    if (this._countdownOverlayEl && this._countdownOverlayEl.parentNode === this._container) {
      this._container.removeChild(this._countdownOverlayEl);
    }
    this._countdownOverlayEl = null;

    this._clearLoadedScene();
    for (const tex of this._kartTextureCache.values()) {
      if (tex && typeof tex.dispose === "function") tex.dispose();
    }
    this._kartTextureCache.clear();
    this._kartImageCache.clear();
    this._kartModelCache.clear();

    if (this._fallbackSkyMesh) {
      disposeObject3D(this._fallbackSkyMesh, null, null);
      this._fallbackSkyMesh = null;
    }
    if (this._debugNormalMat) {
      this._debugNormalMat.dispose();
      this._debugNormalMat = null;
    }
    if (this._debugLitWhiteMat) {
      this._debugLitWhiteMat.dispose();
      this._debugLitWhiteMat = null;
    }

    this._renderer.dispose();
    this._onUpdate = null;
  }
}
