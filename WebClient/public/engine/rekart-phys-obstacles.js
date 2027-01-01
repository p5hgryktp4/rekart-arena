/*
 * REKART_PHYS dynamic track obstacle runtime evaluator and asset-space math.
 *
 * Pure JS (no DOM/window/Three dependencies). Evaluates `.obsz` dynamic
 * track obstacle hierarchies (transform nodes, triangle meshes, and
 * trans/rot/scale animation channels) into:
 *   1. REKART_PHYS world-space triangle buffers (`collidableTriangles`: 9 floats/tri,
 *      with (v0, v2, v1) winding adjusted when `mirrorX` is true), and
 *   2. Column-major 4x4 Three.js world matrices (`threeMatrix`) for visible
 *      obstacle meshes.
 */

import { unzlibSync } from "../vendor/fflate.js";

const TEXT_DECODER = new TextDecoder("utf-8");

function isNumSeq(v) {
  return Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView));
}

function hydrateObszBinaryRefs(node, arrays) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const item = node[i];
      if (item && typeof item === "object") {
        if (!Array.isArray(item) && typeof item.$b === "number") {
          node[i] = arrays[item.$b];
        } else {
          hydrateObszBinaryRefs(item, arrays);
        }
      }
    }
    return node;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = node[k];
    if (v && typeof v === "object") {
      if (!Array.isArray(v) && typeof v.$b === "number") {
        node[k] = arrays[v.$b];
      } else {
        hydrateObszBinaryRefs(v, arrays);
      }
    }
  }
  return node;
}

function parseObszV2Payload(payload) {
  if (payload.length < 8) {
    throw new Error("truncated KOBS v2 obstacle payload");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const jsonLen = view.getUint32(0, true);
  const jsonStart = 4;
  const jsonEnd = jsonStart + jsonLen;
  if (jsonEnd > payload.length) {
    throw new Error("corrupt KOBS v2 json length");
  }
  const doc = JSON.parse(TEXT_DECODER.decode(payload.subarray(jsonStart, jsonEnd)));
  let off = (jsonEnd + 3) & ~3;
  if (off + 4 > payload.length) {
    throw new Error("truncated KOBS v2 array header");
  }
  const arrayCount = view.getUint32(off, true);
  off += 4;
  if (arrayCount === 0) return doc;

  const dtypes = new Uint8Array(arrayCount);
  const counts = new Uint32Array(arrayCount);
  let totalDataBytes = 0;
  for (let i = 0; i < arrayCount; i++) {
    if (off + 5 > payload.length) {
      throw new Error("truncated KOBS v2 array directory");
    }
    const dtype = payload[off];
    const count = view.getUint32(off + 1, true);
    off += 5;
    dtypes[i] = dtype;
    counts[i] = count;
    const elemSize = dtype === 1 ? 8 : 4;
    if (elemSize === 8) totalDataBytes = (totalDataBytes + 7) & ~7;
    else totalDataBytes = (totalDataBytes + 3) & ~3;
    totalDataBytes += count * elemSize;
  }
  off = (off + 7) & ~7;
  if (off + totalDataBytes > payload.length) {
    throw new Error("truncated KOBS v2 binary array section");
  }

  // Copy into one 8-byte-aligned standalone ArrayBuffer so TypedArray views are
  // always alignment-safe and transferable with zero copy from Web Workers.
  const binBuf = new ArrayBuffer(totalDataBytes);
  new Uint8Array(binBuf).set(payload.subarray(off, off + totalDataBytes));
  const arrays = new Array(arrayCount);
  let cursor = 0;
  for (let i = 0; i < arrayCount; i++) {
    const dtype = dtypes[i];
    const count = counts[i];
    if (dtype === 0) {
      cursor = (cursor + 3) & ~3;
      arrays[i] = new Float32Array(binBuf, cursor, count);
      cursor += count * 4;
    } else if (dtype === 1) {
      cursor = (cursor + 7) & ~7;
      arrays[i] = new Float64Array(binBuf, cursor, count);
      cursor += count * 8;
    } else if (dtype === 2) {
      cursor = (cursor + 3) & ~3;
      arrays[i] = new Uint32Array(binBuf, cursor, count);
      cursor += count * 4;
    } else {
      throw new Error(`unknown KOBS v2 array dtype: ${dtype}`);
    }
  }
  return hydrateObszBinaryRefs(doc, arrays);
}

export function parseObsz(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (
    bytes.length < 5 ||
    bytes[0] !== 0x4b ||
    bytes[1] !== 0x4f ||
    bytes[2] !== 0x42 ||
    bytes[3] !== 0x53
  ) {
    throw new Error("not a KOBS obstacle file");
  }
  // KOBS v2 (`KOBS` + 0x02 + zlib(binary container)): byte 4 === 0x02 never
  // collides with a valid zlib CMF byte (low nibble must be 8 for deflate).
  if (bytes[4] === 0x02) {
    const inflated = unzlibSync(bytes.subarray(5));
    return parseObszV2Payload(inflated);
  }
  const inflated = unzlibSync(bytes.subarray(4));
  return JSON.parse(TEXT_DECODER.decode(inflated));
}

export function getObstacleStaticMeshIndices(obsData) {
  if (!obsData || !Array.isArray(obsData.staticMeshIndices) || !obsData.staticMeshIndices.length) {
    return null;
  }
  const set = new Set();
  for (let i = 0; i < obsData.staticMeshIndices.length; i++) {
    const idx = obsData.staticMeshIndices[i];
    if (Number.isInteger(idx) && idx >= 0) set.add(idx);
  }
  return set.size ? set : null;
}

export function collectObstacleTextureNames(obsData) {
  if (!obsData || !Array.isArray(obsData.obstacles)) return [];
  const names = new Set();
  const walk = (node) => {
    if (!node) return;
    if (node.kind === "mesh" && node.visible && node.texture) {
      names.add(node.texture);
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i]);
      }
    }
  };
  for (let i = 0; i < obsData.obstacles.length; i++) {
    walk(obsData.obstacles[i].root);
  }
  return [...names];
}

/**
 * Evaluate 2D affine texture UV transform (optional V-flip or 2x3 matrix).
 */
export function evalRekartPhysTexUv(u, v, transform) {
  if (transform === true) return [u, 1 - v];
  if (Array.isArray(transform) && transform.length === 6) {
    const [m00, m01, m10, m11, m20, m21] = transform;
    return [u * m00 + v * m10 + m20, u * m01 + v * m11 + m21];
  }
  return [u, v];
}

export function uvsExceedUnitSquare(uvs, transform = null) {
  if (!uvs || !uvs.length) return false;
  for (let i = 0; i < uvs.length; i += 2) {
    const [u, v] = transform ? evalRekartPhysTexUv(uvs[i], uvs[i + 1], transform) : [uvs[i], uvs[i + 1]];
    if (u < -0.02 || u > 1.02 || v < -0.02 || v > 1.02) return true;
  }
  return false;
}

export function collectObstacleBypassAtlasTextures(obsData) {
  const bypass = new Set();
  if (!obsData || !Array.isArray(obsData.obstacles)) return bypass;
  const geometries = Array.isArray(obsData.geometries) ? obsData.geometries : [];
  const walk = (node) => {
    if (!node) return;
    if (node.kind === "mesh" && node.visible && node.texture) {
      if (node.uvAnim !== undefined && node.uvAnim !== null) {
        bypass.add(node.texture);
      } else {
        const geo = geometries[node.geoId];
        if (geo && uvsExceedUnitSquare(geo.uvs, node.uv)) {
          bypass.add(node.texture);
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i]);
      }
    }
  };
  for (let i = 0; i < obsData.obstacles.length; i++) {
    walk(obsData.obstacles[i].root);
  }
  return bypass;
}

export function evalStep3D(keys, tMs, out = [0, 0, 0]) {
  const count = (keys.length / 4) | 0;
  if (count === 0) return out;
  if (count === 1 || tMs <= keys[0]) {
    out[0] = keys[1];
    out[1] = keys[2];
    out[2] = keys[3];
    return out;
  }
  const lastBase = (count - 1) * 4;
  if (tMs >= keys[lastBase]) {
    out[0] = keys[lastBase + 1];
    out[1] = keys[lastBase + 2];
    out[2] = keys[lastBase + 3];
    return out;
  }
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 4] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 4;
  out[0] = keys[a + 1];
  out[1] = keys[a + 2];
  out[2] = keys[a + 3];
  return out;
}

export function evalLinear1D(keys, tMs) {
  const count = (keys.length / 2) | 0;
  if (count === 0) return 0;
  const f32 = Math.fround;
  if (count === 1 || tMs <= keys[0]) return f32(keys[1]);
  const lastBase = (count - 1) * 2;
  if (tMs >= keys[lastBase]) return f32(keys[lastBase + 1]);
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 2] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 2;
  const b = (lo + 1) * 2;
  const span = keys[b] - keys[a];
  /* Linear interpolation `(1 - u) * v0 + u * v1` in IEEE-754 float32. */
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;
  const om = f32(1 - u);
  return f32(f32(om * f32(keys[a + 1])) + f32(u * f32(keys[b + 1])));
}

export function evalStep1D(keys, tMs) {
  const count = (keys.length / 2) | 0;
  if (count === 0) return 0;
  if (count === 1 || tMs <= keys[0]) return keys[1];
  const lastBase = (count - 1) * 2;
  if (tMs >= keys[lastBase]) return keys[lastBase + 1];
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 2] <= tMs) lo = mid;
    else hi = mid;
  }
  return keys[lo * 2 + 1];
}

/**
 * Evaluate `AnimController` elapsed-to-sample time mapping.
 *
 * cycleType:
 *   0 = LOOP      ((elapsed % span) + start)
 *   1 = PINGPONG  (alternates [0..span] and [span..0])
 *   2 = CLAMP     (clamp(elapsed, start, end))
 */
export function evalAnimControllerTime(
  timeMs,
  startMs = 0,
  endMs = 0,
  phase = 0,
  speed = 1,
  cycleType = 0,
) {
  const t = Number.isFinite(timeMs) ? timeMs : 0;
  const s = Number.isFinite(startMs) && startMs > 0 ? startMs : 0;
  const e = Number.isFinite(endMs) && endMs > 0 ? endMs : 0;
  const effSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const ph = Number.isFinite(phase) ? phase : 0;
  const span = e > s ? (e - s) * effSpeed : 0;
  let elapsed;
  if (t >= 0) {
    elapsed = t < ph ? 0 : (t + ph) * effSpeed;
  } else {
    elapsed = (t + ph) * effSpeed;
  }
  if (span <= 0) return elapsed;
  if (cycleType === 0) {
    return (((elapsed % span) + span) % span) + s;
  }
  if (cycleType === 1) {
    const posElapsed = elapsed < 0 ? 0 : elapsed;
    const cycle = Math.floor(posElapsed / span);
    const rem = posElapsed % span;
    return (cycle & 1) ? (span - rem) : rem;
  }
  if (cycleType === 2) {
    const posElapsed = elapsed < 0 ? 0 : elapsed;
    if (posElapsed < s) return s;
    if (posElapsed > e) return e;
    return posElapsed;
  }
  return t;
}

/**
 * Evaluate a single animated float channel slot
 * (constant number or `{k, s?, d, c?, ph?, p?, f}`).
 */
export function evalFloatChannel(slot, timeMs = 0) {
  if (typeof slot === "number") return slot;
  if (!slot || !isNumSeq(slot.f) || slot.f.length === 0) return 0;
  const start = Number.isFinite(slot.s) ? slot.s : 0;
  const end = Number.isFinite(slot.d) ? slot.d : 0;
  const phase = Number.isFinite(slot.ph) ? slot.ph : 0;
  const speed = Number.isFinite(slot.p) ? slot.p : 1;
  const cycleType = Number.isFinite(slot.c) ? slot.c : 0;
  const tEval = evalAnimControllerTime(timeMs, start, end, phase, speed, cycleType);
  if (slot.k === 0) return evalHermite1D(slot.f, tEval);
  if (slot.k === 1) return evalLinear1D(slot.f, tEval);
  if (slot.k === 3) return evalStep1D(slot.f, tEval);
  throw new Error(`Unsupported animated float channel kind: ${slot.k}`);
}

export function evalBoolVis(vis, timeMs) {
  if (!vis || !isNumSeq(vis.keys) || vis.keys.length < 2) return true;
  const start = Number.isFinite(vis.startMs) ? vis.startMs : 0;
  const end = Number.isFinite(vis.endMs)
    ? vis.endMs
    : (vis.durationMs > 0 ? vis.durationMs : 0);
  const phase = Number.isFinite(vis.phase) ? vis.phase : 0;
  const speed = Number.isFinite(vis.speed) ? vis.speed : 1;
  const cycleType = Number.isFinite(vis.cycleType) ? vis.cycleType : 0;
  const tMod = evalAnimControllerTime(timeMs, start, end, phase, speed, cycleType);
  const keys = vis.keys;
  const count = (keys.length / 2) | 0;
  if (count === 0) return true;
  if (count === 1 || tMod <= keys[0]) return keys[1] !== 0;
  const lastBase = (count - 1) * 2;
  if (tMod >= keys[lastBase]) return keys[lastBase + 1] !== 0;
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 2] <= tMod) lo = mid;
    else hi = mid;
  }
  return keys[lo * 2 + 1] !== 0;
}

/**
 * Evaluate `MorphAnimController` weighted target blend:
 *   outPositions[v] = sum_t w_t(tEval) * target[t].positions[v]
 */
export function evalMorphPositions(morph, timeMs, outPositions) {
  if (!morph || !Array.isArray(morph.targets) || !morph.targets.length || !outPositions) {
    return outPositions;
  }
  const tEval = evalAnimControllerTime(
    timeMs,
    morph.startMs || 0,
    morph.endMs || 0,
    morph.phase || 0,
    Number.isFinite(morph.speed) ? morph.speed : 1,
    morph.cycleType || 0,
  );
  outPositions.fill(0);
  const len = outPositions.length;
  for (let ti = 0; ti < morph.targets.length; ti++) {
    const tgt = morph.targets[ti];
    if (!tgt || !tgt.positions || !tgt.weightKeys || !tgt.weightKeys.length) continue;
    let w;
    if (tgt.weightKind === 0) w = evalHermite1D(tgt.weightKeys, tEval);
    else if (tgt.weightKind === 3) w = evalStep1D(tgt.weightKeys, tEval);
    else w = evalLinear1D(tgt.weightKeys, tEval);
    const pos = tgt.positions;
    const n = Math.min(len, pos.length);
    for (let i = 0; i < n; i++) {
      outPositions[i] += w * pos[i];
    }
  }
  return outPositions;
}

export function evalLinear3D(keys, tMs, out = [0, 0, 0]) {
  const count = (keys.length / 4) | 0;
  if (count === 0) return out;
  const f32 = Math.fround;
  if (count === 1 || tMs <= keys[0]) {
    out[0] = f32(keys[1]);
    out[1] = f32(keys[2]);
    out[2] = f32(keys[3]);
    return out;
  }
  const lastBase = (count - 1) * 4;
  if (tMs >= keys[lastBase]) {
    out[0] = f32(keys[lastBase + 1]);
    out[1] = f32(keys[lastBase + 2]);
    out[2] = f32(keys[lastBase + 3]);
    return out;
  }
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 4] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 4;
  const b = (lo + 1) * 4;
  const span = keys[b] - keys[a];
  /* Linear 3D interpolation `(1 - u) * v0 + u * v1` in IEEE-754 float32. */
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;
  const om = f32(1 - u);
  out[0] = f32(f32(f32(keys[a + 1]) * om) + f32(f32(keys[b + 1]) * u));
  out[1] = f32(f32(f32(keys[a + 2]) * om) + f32(f32(keys[b + 2]) * u));
  out[2] = f32(f32(f32(keys[a + 3]) * om) + f32(f32(keys[b + 3]) * u));
  return out;
}

export function evalHermite1D(keys, tMs) {
  const count = keys.length / 4;
  if (count === 0) return 0;
  const f32 = Math.fround;
  if (count === 1 || tMs <= keys[0]) return f32(keys[1]);
  const lastBase = (count - 1) * 4;
  if (tMs >= keys[lastBase]) return f32(keys[lastBase + 1]);

  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 4] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 4;
  const b = (lo + 1) * 4;
  const span = keys[b] - keys[a];
  /* Cubic Hermite 1D evaluation in Horner form (IEEE-754 float32). */
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;
  const v0 = f32(keys[a + 1]);
  const outTan = f32(keys[a + 3]);
  const v1 = f32(keys[b + 1]);
  const inTan = f32(keys[b + 2]);
  const diff = f32(v1 - v0);
  const c3 = f32(f32(outTan + inTan) - f32(diff + diff));
  const c2 = f32(f32(diff * f32(3)) - f32(f32(outTan + outTan) + inTan));
  return f32(f32(f32(f32(f32(f32(c3 * u) + c2) * u) + outTan) * u) + v0);
}

export function evalHermite3D(keys, tMs, out = [1, 1, 1]) {
  const count = keys.length / 10;
  if (count === 0) return out;
  const f32 = Math.fround;
  if (count === 1 || tMs <= keys[0]) {
    out[0] = f32(keys[1]);
    out[1] = f32(keys[2]);
    out[2] = f32(keys[3]);
    return out;
  }
  const lastBase = (count - 1) * 10;
  if (tMs >= keys[lastBase]) {
    out[0] = f32(keys[lastBase + 1]);
    out[1] = f32(keys[lastBase + 2]);
    out[2] = f32(keys[lastBase + 3]);
    return out;
  }

  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 10] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 10;
  const b = (lo + 1) * 10;
  const span = keys[b] - keys[a];
  /* Cubic Hermite 3D evaluation in Horner form (IEEE-754 float32). */
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;
  for (let axis = 0; axis < 3; axis++) {
    const v0 = f32(keys[a + 1 + axis]);
    const outTan = f32(keys[a + 7 + axis]);
    const v1 = f32(keys[b + 1 + axis]);
    const inTan = f32(keys[b + 4 + axis]);
    const diff = f32(v1 - v0);
    const c3 = f32(f32(outTan + inTan) - f32(diff + diff));
    const c2 = f32(f32(diff * f32(3)) - f32(f32(outTan + outTan) + inTan));
    out[axis] = f32(f32(f32(f32(f32(f32(c3 * u) + c2) * u) + outTan) * u) + v0);
  }
  return out;
}

export function evalQuatSlerp(keys, tMs, out = { w: 1, x: 0, y: 0, z: 0 }) {
  const count = keys.length / 5;
  if (count === 0) {
    out.w = 1;
    out.x = 0;
    out.y = 0;
    out.z = 0;
    return out;
  }
  const f32 = Math.fround;
  if (count === 1 || tMs <= keys[0]) {
    out.w = f32(keys[1]);
    out.x = f32(keys[2]);
    out.y = f32(keys[3]);
    out.z = f32(keys[4]);
    return out;
  }
  const lastBase = (count - 1) * 5;
  if (tMs >= keys[lastBase]) {
    out.w = f32(keys[lastBase + 1]);
    out.x = f32(keys[lastBase + 2]);
    out.y = f32(keys[lastBase + 3]);
    out.z = f32(keys[lastBase + 4]);
    return out;
  }

  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 5] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 5;
  const b = (lo + 1) * 5;
  const span = keys[b] - keys[a];
  /* Fast quaternion spherical interpolation polynomial in IEEE-754 float32. */
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;

  const aw = f32(keys[a + 1]);
  const ax = f32(keys[a + 2]);
  const ay = f32(keys[a + 3]);
  const az = f32(keys[a + 4]);
  const bw = f32(keys[b + 1]);
  const bx = f32(keys[b + 2]);
  const by = f32(keys[b + 3]);
  const bz = f32(keys[b + 4]);

  const cos = f32(
    f32(f32(f32(bx * ax) + f32(bw * aw)) + f32(ay * by)) + f32(az * bz),
  );
  const c1 = f32(1 - f32(cos * f32(0.8227968811988831)));
  const k = f32(f32(c1 * c1) * f32(0.5854921936988831));
  let tPrime;
  if (f32(0.5) < u) {
    const om = f32(1 - u);
    const ku = f32(k * om);
    tPrime = f32(
      1 - f32(f32(f32(f32(f32(f32(om + om) - 3) * ku) + 1) + k) * om),
    );
  } else {
    const ku = f32(k * u);
    tPrime = f32(f32(f32(f32(f32(f32(u + u) - 3) * ku) + 1) + k) * u);
  }

  const w = f32(f32(f32(bw - aw) * tPrime) + aw);
  const x = f32(f32(f32(bx - ax) * tPrime) + ax);
  const y = f32(f32(f32(by - ay) * tPrime) + ay);
  const z = f32(f32(f32(bz - az) * tPrime) + az);

  const lenSq = f32(
    f32(f32(f32(w * w) + f32(x * x)) + f32(y * y)) + f32(z * z),
  );
  const C = f32(0.9590659737586975);
  const A = f32(-0.5325155854225159);
  const B = f32(1.0214351415634155);
  let invLen = f32(f32(f32(lenSq - C) * A) + B);
  if (!(f32(0.9152119755744934) < lenSq)) {
    invLen = f32(
      invLen * f32(f32(f32(f32(f32(invLen * invLen) * lenSq) - C) * A) + B),
    );
    if (!(f32(0.6521196961402893) < lenSq)) {
      invLen = f32(
        invLen * f32(f32(f32(f32(f32(invLen * invLen) * lenSq) - C) * A) + B),
      );
    }
  }
  out.w = f32(w * invLen);
  out.x = f32(x * invLen);
  out.y = f32(y * invLen);
  out.z = f32(z * invLen);
  return out;
}

/* Euler XYZ -> q = qZ * (qY * (qX * I)) in IEEE-754 float32. */
function evalEulerQuatF32(ex, ey, ez, out) {
  const f32 = Math.fround;
  const hx = f32(f32(ex) * 0.5);
  const hy = f32(f32(ey) * 0.5);
  const hz = f32(f32(ez) * 0.5);
  const sx = f32(Math.sin(hx)), cx = f32(Math.cos(hx));
  const sy = f32(Math.sin(hy)), cy = f32(Math.cos(hy));
  const sz = f32(Math.sin(hz)), cz = f32(Math.cos(hz));
  const qx = [cx, sx, 0, 0];
  const qy = [cy, 0, sy, 0];
  const qz = [cz, 0, 0, sz];
  let w = 1, x = 0, y = 0, z = 0;
  const qs = [qx, qy, qz];
  for (let i = 0; i < 3; i++) {
    const aw = qs[i][0], ax = qs[i][1], ay = qs[i][2], az = qs[i][3];
    const nw = f32(f32(f32(f32(aw * w) - f32(ax * x)) - f32(ay * y)) - f32(az * z));
    const nx = f32(f32(f32(f32(aw * x) + f32(ax * w)) + f32(ay * z)) - f32(az * y));
    const ny = f32(f32(f32(f32(aw * y) + f32(ay * w)) + f32(az * x)) - f32(ax * z));
    const nz = f32(f32(f32(f32(aw * z) + f32(az * w)) + f32(ax * y)) - f32(ay * x));
    w = nw; x = nx; y = ny; z = nz;
  }
  out.w = w; out.x = x; out.y = y; out.z = z;
  return out;
}

/* Quaternion -> row-major 3x3 rotation matrix in IEEE-754 float32. */
function quatToMat3RowMajor(q, out) {
  const f32 = Math.fround;
  const x = f32(q.x), y = f32(q.y), z = f32(q.z), w = f32(q.w);
  const tx = f32(x + x);
  const ty = f32(y + y);
  const tz = f32(z + z);
  const twx = f32(w * tx);
  const twy = f32(w * ty);
  const twz = f32(w * tz);
  const txx = f32(x * tx);
  const txy = f32(x * ty);
  const txz = f32(x * tz);
  const tyy = f32(y * ty);
  const tyz = f32(y * tz);
  const tzz = f32(z * tz);
  out[0] = f32(1 - f32(tyy + tzz));
  out[1] = f32(txy - twz);
  out[2] = f32(txz + twy);
  out[3] = f32(txy + twz);
  out[4] = f32(1 - f32(txx + tzz));
  out[5] = f32(tyz - twx);
  out[6] = f32(txz - twy);
  out[7] = f32(tyz + twx);
  out[8] = f32(1 - f32(txx + tyy));
}

function composeRtsRowMajor(r, t, s, out) {
  const f32 = Math.fround;
  const sx = f32(s[0]), sy = f32(s[1]), sz = f32(s[2]);
  out[0] = f32(f32(r[0]) * sx);
  out[1] = f32(f32(r[1]) * sy);
  out[2] = f32(f32(r[2]) * sz);
  out[3] = f32(t[0]);
  out[4] = f32(f32(r[3]) * sx);
  out[5] = f32(f32(r[4]) * sy);
  out[6] = f32(f32(r[5]) * sz);
  out[7] = f32(t[1]);
  out[8] = f32(f32(r[6]) * sx);
  out[9] = f32(f32(r[7]) * sy);
  out[10] = f32(f32(r[8]) * sz);
  out[11] = f32(t[2]);
  out[12] = 0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 1;
}

export function mulMat4RowMajor(a, b, out) {
  const f32 = Math.fround;
  for (let r = 0; r < 4; r++) {
    const r4 = r * 4;
    const a0 = f32(a[r4]);
    const a1 = f32(a[r4 + 1]);
    const a2 = f32(a[r4 + 2]);
    const a3 = f32(a[r4 + 3]);
    out[r4] = f32(f32(f32(f32(a0 * f32(b[0])) + f32(a1 * f32(b[4]))) + f32(a2 * f32(b[8]))) + f32(a3 * f32(b[12])));
    out[r4 + 1] = f32(f32(f32(f32(a0 * f32(b[1])) + f32(a1 * f32(b[5]))) + f32(a2 * f32(b[9]))) + f32(a3 * f32(b[13])));
    out[r4 + 2] = f32(f32(f32(f32(a0 * f32(b[2])) + f32(a1 * f32(b[6]))) + f32(a2 * f32(b[10]))) + f32(a3 * f32(b[14])));
    out[r4 + 3] = f32(f32(f32(f32(a0 * f32(b[3])) + f32(a1 * f32(b[7]))) + f32(a2 * f32(b[11]))) + f32(a3 * f32(b[15])));
  }
}

export function toThreeColMajor(assetToThreeRowMajor, assetWorldRowMajor, outColMajor) {
  for (let c = 0; c < 4; c++) {
    const b0 = assetWorldRowMajor[c];
    const b1 = assetWorldRowMajor[4 + c];
    const b2 = assetWorldRowMajor[8 + c];
    const b3 = assetWorldRowMajor[12 + c];
    const c4 = c * 4;
    for (let r = 0; r < 4; r++) {
      const r4 = r * 4;
      outColMajor[c4 + r] =
        assetToThreeRowMajor[r4] * b0 +
        assetToThreeRowMajor[r4 + 1] * b1 +
        assetToThreeRowMajor[r4 + 2] * b2 +
        assetToThreeRowMajor[r4 + 3] * b3;
    }
  }
}

export function buildAssetToThreeMatrix(transform) {
  const cx = Number(transform && transform.centerX) || 0;
  const cy = Number(transform && transform.centerY) || 0;
  const gz = Number(transform && transform.groundZ) || 0;
  const mx = Boolean(transform && transform.mirrorX);
  return new Float64Array([
    mx ? -1 : 1, 0, 0, mx ? cx : -cx,
    0, 0, 1, -gz,
    0, -1, 0, cy,
    0, 0, 0, 1,
  ]);
}

function evalRotAxis1D(axisSpec, tMs) {
  if (!axisSpec) return 0;
  if (isNumSeq(axisSpec)) return evalHermite1D(axisSpec, tMs);
  const keys = axisSpec.keys;
  if (!isNumSeq(keys) || !keys.length) return 0;
  if (axisSpec.kind === 1) return evalLinear1D(keys, tMs);
  if (axisSpec.kind === 3) return evalStep1D(keys, tMs);
  return evalHermite1D(keys, tMs);
}

function channelTimeRange(ch, anim) {
  if (ch && Number.isFinite(ch.endMs)) {
    return [Number.isFinite(ch.startMs) ? ch.startMs : 0, ch.endMs];
  }
  const s = Number.isFinite(anim.startMs) ? anim.startMs : 0;
  const e = Number.isFinite(anim.endMs)
    ? anim.endMs
    : (anim.durationMs > 0 ? anim.durationMs : 0);
  return [s, e];
}

/* Stride-10 position key channel evaluates Linear3D `(1 - u) * v0 + u * v1`
 * in IEEE-754 float32 (ignoring stored in/out tangents at runtime). */
function evalBezPos3DAsLinearF32(keys, tMs, out) {
  const count = (keys.length / 10) | 0;
  const f32 = Math.fround;
  if (count === 0) return out;
  if (count === 1 || tMs <= keys[0]) {
    out[0] = f32(keys[1]);
    out[1] = f32(keys[2]);
    out[2] = f32(keys[3]);
    return out;
  }
  const lastBase = (count - 1) * 10;
  if (tMs >= keys[lastBase]) {
    out[0] = f32(keys[lastBase + 1]);
    out[1] = f32(keys[lastBase + 2]);
    out[2] = f32(keys[lastBase + 3]);
    return out;
  }
  let lo = 0;
  let hi = count - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid * 10] <= tMs) lo = mid;
    else hi = mid;
  }
  const a = lo * 10;
  const b = (lo + 1) * 10;
  const span = keys[b] - keys[a];
  const u = span > 0 ? f32(f32(tMs - keys[a]) / f32(span)) : 0;
  const om = f32(1 - u);
  out[0] = f32(f32(f32(keys[a + 1]) * om) + f32(f32(keys[b + 1]) * u));
  out[1] = f32(f32(f32(keys[a + 2]) * om) + f32(f32(keys[b + 2]) * u));
  out[2] = f32(f32(f32(keys[a + 3]) * om) + f32(f32(keys[b + 3]) * u));
  return out;
}

export function evalNodeLocalMatrix(node, timeMs, tmpR, tmpT, tmpS, tmpQ, outLocal) {
  const anim = node.anim;
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && !anim) {
    for (let i = 0; i < 16; i++) outLocal[i] = node.matrix[i];
    return;
  }
  const tr = node.transform;
  if (!anim) {
    composeRtsRowMajor(tr.r, tr.t, tr.s, outLocal);
    return;
  }
  const speed = Number.isFinite(anim.speed) ? anim.speed : 1;
  const phase = Number.isFinite(anim.phase) ? anim.phase : 0;
  const cycleType = Number.isFinite(anim.cycleType) ? anim.cycleType : 0;

  let r = tr.r;
  let t = tr.t;
  let s = tr.s;
  // PRS animation controller: trans, rot, scale each evaluate
  // elapsed-to-sample time with their own independent [startMs, endMs] range.
  if (anim.trans && anim.trans.keys && anim.trans.keys.length >= 4) {
    const [ts, te] = channelTimeRange(anim.trans, anim);
    const tEval = evalAnimControllerTime(timeMs, ts, te, phase, speed, cycleType);
    if (anim.trans.kind === 0) {
      if (anim.trans.keys.length >= 10) {
        evalBezPos3DAsLinearF32(anim.trans.keys, tEval, tmpT);
        t = tmpT;
      }
    } else if (anim.trans.kind === 3) {
      evalStep3D(anim.trans.keys, tEval, tmpT);
      t = tmpT;
    } else {
      evalLinear3D(anim.trans.keys, tEval, tmpT);
      t = tmpT;
    }
  }
  if (anim.rot) {
    const [rs, re] = channelTimeRange(anim.rot, anim);
    const rEval = evalAnimControllerTime(timeMs, rs, re, phase, speed, cycleType);
    if (anim.rot.kind === 1 && anim.rot.keys && anim.rot.keys.length >= 5) {
      evalQuatSlerp(anim.rot.keys, rEval, tmpQ);
      quatToMat3RowMajor(tmpQ, tmpR);
      r = tmpR;
    } else if (anim.rot.kind === 4 && Array.isArray(anim.rot.axes)) {
      const ax = evalRotAxis1D(anim.rot.axes[0], rEval);
      const ay = evalRotAxis1D(anim.rot.axes[1], rEval);
      const az = evalRotAxis1D(anim.rot.axes[2], rEval);
      evalEulerQuatF32(ax, ay, az, tmpQ);
      quatToMat3RowMajor(tmpQ, tmpR);
      r = tmpR;
    }
  }
  if (anim.scale && anim.scale.keys && anim.scale.keys.length >= 4) {
    const [ss, se] = channelTimeRange(anim.scale, anim);
    const sEval = evalAnimControllerTime(timeMs, ss, se, phase, speed, cycleType);
    if (anim.scale.kind === 0) {
      if (anim.scale.keys.length >= 10) {
        evalBezPos3DAsLinearF32(anim.scale.keys, sEval, tmpS);
        s = tmpS;
      }
    } else if (anim.scale.kind === 3) {
      evalStep3D(anim.scale.keys, sEval, tmpS);
      s = tmpS;
    } else {
      evalLinear3D(anim.scale.keys, sEval, tmpS);
      s = tmpS;
    }
  }
  composeRtsRowMajor(r, t, s, outLocal);
}

function rotateVecAxisAngle(v, u, cosA, sinA, out) {
  const dot = u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const cx = u[1] * v[2] - u[2] * v[1];
  const cy = u[2] * v[0] - u[0] * v[2];
  const cz = u[0] * v[1] - u[1] * v[0];
  const omc = 1 - cosA;
  out[0] = v[0] * cosA + cx * sinA + u[0] * dot * omc;
  out[1] = v[1] * cosA + cy * sinA + u[1] * dot * omc;
  out[2] = v[2] * cosA + cz * sinA + u[2] * dot * omc;
}

/**
 * Billboard face-center basis helper (modes 2 & 5): rotates camera basis
 * `(c1, c2, -c0)` by the minimal arc aligning `c1` with `normalize(camPos - nodePos)`.
 */
function billboardFaceCenterBasis(nodePos, camAsset, outDir, outUp, outRight) {
  const dx = camAsset.pos[0] - nodePos[0];
  const dy = camAsset.pos[1] - nodePos[1];
  const dz = camAsset.pos[2] - nodePos[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 < 0.01) return false;
  const invLen = 1 / Math.sqrt(d2);
  const dirX = dx * invLen;
  const dirY = dy * invLen;
  const dirZ = dz * invLen;

  const vDir = [camAsset.c1[0], camAsset.c1[1], camAsset.c1[2]];
  const vUp = [camAsset.c2[0], camAsset.c2[1], camAsset.c2[2]];
  const vRight = [-camAsset.c0[0], -camAsset.c0[1], -camAsset.c0[2]];
  const dot = vDir[0] * dirX + vDir[1] * dirY + vDir[2] * dirZ;
  if (dot >= 0.9999) {
    outDir[0] = vDir[0]; outDir[1] = vDir[1]; outDir[2] = vDir[2];
    outUp[0] = vUp[0]; outUp[1] = vUp[1]; outUp[2] = vUp[2];
    outRight[0] = vRight[0]; outRight[1] = vRight[1]; outRight[2] = vRight[2];
    return true;
  }
  const ax = vDir[1] * dirZ - vDir[2] * dirY;
  const ay = vDir[2] * dirX - vDir[0] * dirZ;
  const az = vDir[0] * dirY - vDir[1] * dirX;
  const aLen = Math.hypot(ax, ay, az);
  if (aLen < 1e-6) {
    outDir[0] = dirX; outDir[1] = dirY; outDir[2] = dirZ;
    outUp[0] = vUp[0]; outUp[1] = vUp[1]; outUp[2] = vUp[2];
    outRight[0] = -vRight[0]; outRight[1] = -vRight[1]; outRight[2] = -vRight[2];
    return true;
  }
  const u = [ax / aLen, ay / aLen, az / aLen];
  const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  outDir[0] = dirX; outDir[1] = dirY; outDir[2] = dirZ;
  rotateVecAxisAngle(vUp, u, cosA, sinA, outUp);
  rotateVecAxisAngle(vRight, u, cosA, sinA, outRight);
  return true;
}

/**
 * Billboard world-matrix evaluator (modes 1..5).
 * Operates on 4x4 row-major asset-space transform `assetMat` and camera basis `camAsset`.
 */
export function applyBillboardToAssetMatrix(assetMat, mode, camAsset, outAssetMat) {
  if (!assetMat || !camAsset || mode < 1 || mode > 5) {
    if (outAssetMat && assetMat) outAssetMat.set(assetMat);
    return outAssetMat;
  }
  const sx = Math.hypot(assetMat[0], assetMat[4], assetMat[8]);
  const sy = Math.hypot(assetMat[1], assetMat[5], assetMat[9]);
  const sz = Math.hypot(assetMat[2], assetMat[6], assetMat[10]);
  if (sx < 1e-8 || sy < 1e-8 || sz < 1e-8) {
    outAssetMat.set(assetMat);
    return outAssetMat;
  }
  const r00 = assetMat[0] / sx, r10 = assetMat[4] / sx, r20 = assetMat[8] / sx;
  const r01 = assetMat[1] / sy, r11 = assetMat[5] / sy, r21 = assetMat[9] / sy;
  const r02 = assetMat[2] / sz, r12 = assetMat[6] / sz, r22 = assetMat[10] / sz;
  const nodePos = [assetMat[3], assetMat[7], assetMat[11]];

  const mulRt = (v, dst) => {
    dst[0] = r00 * v[0] + r10 * v[1] + r20 * v[2];
    dst[1] = r01 * v[0] + r11 * v[1] + r21 * v[2];
    dst[2] = r02 * v[0] + r12 * v[1] + r22 * v[2];
  };

  let b00 = 1, b10 = 0, b20 = 0;
  let b01 = 0, b11 = 1, b21 = 0;
  let b02 = 0, b12 = 0, b22 = 1;

  if (mode === 3) {
    // ROTATE_ABOUT_UP (mode 3): rotate around local +Y toward camera.
    const dxW = camAsset.pos[0] - nodePos[0];
    const dyW = camAsset.pos[1] - nodePos[1];
    const dzW = camAsset.pos[2] - nodePos[2];
    const dx = (r00 * dxW + r10 * dyW + r20 * dzW) / sx;
    const dz = (r02 * dxW + r12 * dyW + r22 * dzW) / sz;
    const len = Math.hypot(dx, dz);
    if (len >= 1e-12) {
      const angle = Math.atan2(dx, dz);
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      b00 = c;  b01 = 0; b02 = s;
      b10 = 0;  b11 = 1; b12 = 0;
      b20 = -s; b21 = 0; b22 = c;
    }
  } else if (mode === 4 || mode === 5) {
    // RIGID_FACE_CAMERA (4) / RIGID_FACE_CENTER (5).
    const vDir = [0, 0, 0];
    const vUp = [0, 0, 0];
    const vRight = [0, 0, 0];
    let ok = true;
    if (mode === 5) {
      ok = billboardFaceCenterBasis(nodePos, camAsset, vDir, vUp, vRight);
      if (ok) {
        // Mode 5 negates col0 & col2 to match rigid face-center orientation.
        vRight[0] = -vRight[0]; vRight[1] = -vRight[1]; vRight[2] = -vRight[2];
        vDir[0] = -vDir[0]; vDir[1] = -vDir[1]; vDir[2] = -vDir[2];
      }
    } else {
      vRight[0] = -camAsset.c0[0]; vRight[1] = -camAsset.c0[1]; vRight[2] = -camAsset.c0[2];
      vUp[0] = camAsset.c2[0]; vUp[1] = camAsset.c2[1]; vUp[2] = camAsset.c2[2];
      vDir[0] = camAsset.c1[0]; vDir[1] = camAsset.c1[1]; vDir[2] = camAsset.c1[2];
    }
    if (ok) {
      const c0 = [0, 0, 0];
      const c1 = [0, 0, 0];
      const c2 = [0, 0, 0];
      mulRt(vRight, c0);
      mulRt(vUp, c1);
      mulRt(vDir, c2);
      b00 = c0[0]; b10 = c0[1]; b20 = c0[2];
      b01 = c1[0]; b11 = c1[1]; b21 = c1[2];
      b02 = c2[0]; b12 = c2[1]; b22 = c2[2];
    }
  } else {
    // ALWAYS_FACE_CAMERA (1) / ALWAYS_FACE_CENTER (2).
    const vDir = [0, 0, 0];
    const vUp = [0, 0, 0];
    const vRight = [0, 0, 0];
    let ok = true;
    if (mode === 2) {
      ok = billboardFaceCenterBasis(nodePos, camAsset, vDir, vUp, vRight);
    } else {
      vDir[0] = camAsset.c1[0]; vDir[1] = camAsset.c1[1]; vDir[2] = camAsset.c1[2];
      vUp[0] = camAsset.c2[0]; vUp[1] = camAsset.c2[1]; vUp[2] = camAsset.c2[2];
      vRight[0] = -camAsset.c0[0]; vRight[1] = -camAsset.c0[1]; vRight[2] = -camAsset.c0[2];
    }
    if (ok) {
      const dLoc = [0, 0, 0];
      const uLoc = [0, 0, 0];
      const rLoc = [0, 0, 0];
      mulRt(vDir, dLoc);
      mulRt(vUp, uLoc);
      mulRt(vRight, rLoc);
      const len = Math.hypot(rLoc[2], uLoc[2]);
      if (len > 1e-6) {
        const sinA = -rLoc[2] / len;
        const cosA = uLoc[2] / len;
        b00 = cosA * uLoc[0] - sinA * rLoc[0];
        b10 = cosA * uLoc[1] - sinA * rLoc[1];
        b20 = cosA * uLoc[2] - sinA * rLoc[2];
        b01 = -(sinA * uLoc[0] + cosA * rLoc[0]);
        b11 = -(sinA * uLoc[1] + cosA * rLoc[1]);
        b21 = -(sinA * uLoc[2] + cosA * rLoc[2]);
      } else {
        b00 = rLoc[0]; b10 = rLoc[1]; b20 = rLoc[2];
        b01 = uLoc[0]; b11 = uLoc[1]; b21 = uLoc[2];
      }
      b02 = -dLoc[0]; b12 = -dLoc[1]; b22 = -dLoc[2];
    }
  }

  // M_new = M * B, preserving translation column.
  for (let row = 0; row < 3; row++) {
    const r4 = row * 4;
    const m0 = assetMat[r4];
    const m1 = assetMat[r4 + 1];
    const m2 = assetMat[r4 + 2];
    outAssetMat[r4] = m0 * b00 + m1 * b10 + m2 * b20;
    outAssetMat[r4 + 1] = m0 * b01 + m1 * b11 + m2 * b21;
    outAssetMat[r4 + 2] = m0 * b02 + m1 * b12 + m2 * b22;
    outAssetMat[r4 + 3] = assetMat[r4 + 3];
  }
  outAssetMat[12] = 0;
  outAssetMat[13] = 0;
  outAssetMat[14] = 0;
  outAssetMat[15] = 1;
  return outAssetMat;
}

/**
 * Convert a Three.js camera world matrix (column-major 16 floats) + optional
 * parent group world matrix (e.g. exhibit centered group) into the REKART_PHYS
 * asset-space scene camera basis `{ c0, c1, c2, pos }` (right-handed Z-up).
 */
export function extractAssetCameraFromThree(
  camWorldColMajor,
  groupWorldColMajor,
  transform,
  outCam = { c0: [0, 0, 0], c1: [0, 0, 0], c2: [0, 0, 0], pos: [0, 0, 0] },
) {
  let uy = camWorldColMajor[4], uyy = camWorldColMajor[5], uyz = camWorldColMajor[6];
  let zx = camWorldColMajor[8], zy = camWorldColMajor[9], zz = camWorldColMajor[10];
  let px = camWorldColMajor[12], py = camWorldColMajor[13], pz = camWorldColMajor[14];

  if (groupWorldColMajor) {
    // Transform camera into group-local space (supports rigid rotation + translation).
    const g = groupWorldColMajor;
    const gx = g[12], gy = g[13], gz = g[14];
    const isRotIdentity =
      Math.abs(g[0] - 1) < 1e-6 && Math.abs(g[5] - 1) < 1e-6 && Math.abs(g[10] - 1) < 1e-6 &&
      Math.abs(g[1]) < 1e-6 && Math.abs(g[2]) < 1e-6 && Math.abs(g[4]) < 1e-6 &&
      Math.abs(g[6]) < 1e-6 && Math.abs(g[8]) < 1e-6 && Math.abs(g[9]) < 1e-6;
    if (isRotIdentity) {
      px -= gx;
      py -= gy;
      pz -= gz;
    } else {
      const dx = px - gx, dy = py - gy, dz = pz - gz;
      const sx2 = g[0] * g[0] + g[1] * g[1] + g[2] * g[2] || 1;
      const sy2 = g[4] * g[4] + g[5] * g[5] + g[6] * g[6] || 1;
      const sz2 = g[8] * g[8] + g[9] * g[9] + g[10] * g[10] || 1;
      px = (g[0] * dx + g[1] * dy + g[2] * dz) / sx2;
      py = (g[4] * dx + g[5] * dy + g[6] * dz) / sy2;
      pz = (g[8] * dx + g[9] * dy + g[10] * dz) / sz2;
      const nuy = (g[0] * uy + g[1] * uyy + g[2] * uyz) / sx2;
      const nuyy = (g[4] * uy + g[5] * uyy + g[6] * uyz) / sy2;
      const nuyz = (g[8] * uy + g[9] * uyy + g[10] * uyz) / sz2;
      uy = nuy; uyy = nuyy; uyz = nuyz;
      const nzx = (g[0] * zx + g[1] * zy + g[2] * zz) / sx2;
      const nzy = (g[4] * zx + g[5] * zy + g[6] * zz) / sy2;
      const nzz = (g[8] * zx + g[9] * zy + g[10] * zz) / sz2;
      zx = nzx; zy = nzy; zz = nzz;
    }
  }

  const cx = Number(transform && transform.centerX) || 0;
  const cy = Number(transform && transform.centerY) || 0;
  const gzOff = Number(transform && transform.groundZ) || 0;
  const mx = Boolean(transform && transform.mirrorX);

  // Inverse of assetToThree: asset.x = mx ? cx - tx : tx + cx, asset.y = cy - tz, asset.z = ty + gz
  outCam.pos[0] = mx ? cx - px : px + cx;
  outCam.pos[1] = cy - pz;
  outCam.pos[2] = py + gzOff;

  let c1x = mx ? -zx : zx;
  let c1y = -zz;
  let c1z = zy;
  const l1 = Math.hypot(c1x, c1y, c1z) || 1;
  c1x /= l1; c1y /= l1; c1z /= l1;

  let c2x = mx ? -uy : uy;
  let c2y = -uyz;
  let c2z = uyy;
  const l2 = Math.hypot(c2x, c2y, c2z) || 1;
  c2x /= l2; c2y /= l2; c2z /= l2;

  // Right-handed asset camera frame: c0 = c1 x c2.
  let c0x = c1y * c2z - c1z * c2y;
  let c0y = c1z * c2x - c1x * c2z;
  let c0z = c1x * c2y - c1y * c2x;
  const l0 = Math.hypot(c0x, c0y, c0z) || 1;
  c0x /= l0; c0y /= l0; c0z /= l0;

  outCam.c0[0] = c0x; outCam.c0[1] = c0y; outCam.c0[2] = c0z;
  outCam.c1[0] = c1x; outCam.c1[1] = c1y; outCam.c1[2] = c1z;
  outCam.c2[0] = c2x; outCam.c2[1] = c2y; outCam.c2[2] = c2z;
  return outCam;
}

const TMP_BB_WORLD = new Float64Array(16);
const TMP_BB_FINAL = new Float64Array(16);

/**
 * Evaluate the camera-facing Three.js local matrix (column-major 16 floats)
 * for a visual mesh governed by an ancestor billboard node.
 */
export function evaluateBillboardVisualMatrix(runtime, vm, camAsset, outColMajor) {
  if (!runtime || !vm || vm.billboardNodeIndex < 0 || !camAsset) return false;
  const obs = runtime.obstacles[vm.obstacleIndex];
  const bbNode = obs && obs.nodes[vm.billboardNodeIndex];
  if (!bbNode || !bbNode.billboardMode) return false;
  applyBillboardToAssetMatrix(bbNode.worldMat, bbNode.billboardMode, camAsset, TMP_BB_WORLD);
  if (vm.billboardRelMat) {
    mulMat4RowMajor(TMP_BB_WORLD, vm.billboardRelMat, TMP_BB_FINAL);
    toThreeColMajor(runtime.assetToThree, TMP_BB_FINAL, outColMajor);
  } else {
    toThreeColMajor(runtime.assetToThree, TMP_BB_WORLD, outColMajor);
  }
  return true;
}

function writeCollidableTriangles(meshEntry, worldMat, transform, outFloats, outMeta = null, dtMs = 0, forceZeroVel = false) {
  const { positions, indices, worldTriOffset, pressFlags = 0, obstacleGroupId = 0 } = meshEntry;
  const packedMetaFlags = ((pressFlags & 3) | (((obstacleGroupId >>> 0) & 0x3fffff) << 2)) >>> 0;
  const cx = Number(transform.centerX) || 0;
  const cy = Number(transform.centerY) || 0;
  const gz = Number(transform.groundZ) || 0;
  const mx = Boolean(transform.mirrorX);

  const f32 = Math.fround;
  const m0 = f32(worldMat[0]), m1 = f32(worldMat[1]), m2 = f32(worldMat[2]), m3 = f32(worldMat[3]);
  const m4 = f32(worldMat[4]), m5 = f32(worldMat[5]), m6 = f32(worldMat[6]), m7 = f32(worldMat[7]);
  const m8 = f32(worldMat[8]), m9 = f32(worldMat[9]), m10 = f32(worldMat[10]), m11 = f32(worldMat[11]);
  /* Dynamic obstacle loader: mirrored transforms (det3 < 0)
   * reverse triangle winding in addition to the scene mirrorX reflection. */
  const det3 =
    m0 * (m5 * m10 - m6 * m9) -
    m1 * (m4 * m10 - m6 * m8) +
    m2 * (m4 * m9 - m5 * m8);
  const flipWinding = mx !== (det3 < 0);

  const computeVel = Boolean(outMeta && dtMs > 0);
  const zeroVel = forceZeroVel || dtMs < 0 || !meshEntry.hasVel;
  const THIRD_F32 = f32(0.33333);
  const DT_F32 = computeVel ? f32(dtMs) : 0;

  let dst = worldTriOffset * 9;
  let metaDst = worldTriOffset * 4;
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = (flipWinding ? indices[i + 2] : indices[i + 1]) * 3;
    const i2 = (flipWinding ? indices[i + 1] : indices[i + 2]) * 3;

    let oldCx = 0, oldCy = 0, oldCz = 0;
    if (computeVel) {
      oldCx = f32(f32(f32(outFloats[dst] + outFloats[dst + 3]) + outFloats[dst + 6]) * THIRD_F32);
      oldCy = f32(f32(f32(outFloats[dst + 1] + outFloats[dst + 4]) + outFloats[dst + 7]) * THIRD_F32);
      oldCz = f32(f32(f32(outFloats[dst + 2] + outFloats[dst + 5]) + outFloats[dst + 8]) * THIRD_F32);
    }

    /* Strict IEEE-754 float32 (((m0*ax + m1*ay) + m2*az) + m3). */
    const ax0 = f32(positions[i0]), ay0 = f32(positions[i0 + 1]), az0 = f32(positions[i0 + 2]);
    const ax1 = f32(positions[i1]), ay1 = f32(positions[i1 + 1]), az1 = f32(positions[i1 + 2]);
    const ax2 = f32(positions[i2]), ay2 = f32(positions[i2 + 1]), az2 = f32(positions[i2 + 2]);

    const px0 = f32(f32(f32(f32(m0 * ax0) + f32(m1 * ay0)) + f32(m2 * az0)) + m3);
    const py0 = f32(f32(f32(f32(m4 * ax0) + f32(m5 * ay0)) + f32(m6 * az0)) + m7);
    const pz0 = f32(f32(f32(f32(m8 * ax0) + f32(m9 * ay0)) + f32(m10 * az0)) + m11);
    const wx0 = f32(mx ? cx - px0 : px0 - cx);
    const wy0 = f32(py0 - cy);
    const wz0 = f32(pz0 - gz);
    outFloats[dst] = wx0;
    outFloats[dst + 1] = wy0;
    outFloats[dst + 2] = wz0;

    const px1 = f32(f32(f32(f32(m0 * ax1) + f32(m1 * ay1)) + f32(m2 * az1)) + m3);
    const py1 = f32(f32(f32(f32(m4 * ax1) + f32(m5 * ay1)) + f32(m6 * az1)) + m7);
    const pz1 = f32(f32(f32(f32(m8 * ax1) + f32(m9 * ay1)) + f32(m10 * az1)) + m11);
    const wx1 = f32(mx ? cx - px1 : px1 - cx);
    const wy1 = f32(py1 - cy);
    const wz1 = f32(pz1 - gz);
    outFloats[dst + 3] = wx1;
    outFloats[dst + 4] = wy1;
    outFloats[dst + 5] = wz1;

    const px2 = f32(f32(f32(f32(m0 * ax2) + f32(m1 * ay2)) + f32(m2 * az2)) + m3);
    const py2 = f32(f32(f32(f32(m4 * ax2) + f32(m5 * ay2)) + f32(m6 * az2)) + m7);
    const pz2 = f32(f32(f32(f32(m8 * ax2) + f32(m9 * ay2)) + f32(m10 * az2)) + m11);
    const wx2 = f32(mx ? cx - px2 : px2 - cx);
    const wy2 = f32(py2 - cy);
    const wz2 = f32(pz2 - gz);
    outFloats[dst + 6] = wx2;
    outFloats[dst + 7] = wy2;
    outFloats[dst + 8] = wz2;

    if (outMeta) {
      if (computeVel) {
        /* Dynamic obstacle triangle centroid velocity update:
         * center = ((v0 + v1) + v2) * 0.33333f;
         * vel = ((newCenter - oldCenter) * 1000.0f) / (float)dtMs;
         * Store UNSCALED tri->vel here (QueryRay conveyor copies raw vel;
         * QueryOBB body collision scales by per-triangle velFactor in C). */
        const newCx = f32(f32(f32(wx0 + wx1) + wx2) * THIRD_F32);
        const newCy = f32(f32(f32(wy0 + wy1) + wy2) * THIRD_F32);
        const newCz = f32(f32(f32(wz0 + wz1) + wz2) * THIRD_F32);
        outMeta[metaDst] = f32(f32(f32(newCx - oldCx) * 1000) / DT_F32);
        outMeta[metaDst + 1] = f32(f32(f32(newCy - oldCy) * 1000) / DT_F32);
        outMeta[metaDst + 2] = f32(f32(f32(newCz - oldCz) * 1000) / DT_F32);
      } else if (zeroVel) {
        outMeta[metaDst] = 0;
        outMeta[metaDst + 1] = 0;
        outMeta[metaDst + 2] = 0;
      }
      outMeta[metaDst + 3] = packedMetaFlags;
      metaDst += 4;
    }

    dst += 9;
  }
  if (outMeta) {
    if (computeVel) meshEntry.hasVel = true;
    else if (zeroVel) meshEntry.hasVel = false;
  }
}

export function createTrackObstacles(obsData, transform, options = {}) {
  const rawObstacles = obsData && Array.isArray(obsData.obstacles) ? obsData.obstacles : [];
  const rawEvents = obsData && Array.isArray(obsData.events) ? obsData.events : [];
  if (!obsData || (!rawObstacles.length && !rawEvents.length)) {
    return null;
  }
  const geometries = Array.isArray(obsData.geometries) ? obsData.geometries : [];
  const uvAnims = Array.isArray(obsData.uvAnims) ? obsData.uvAnims : null;
  const matPropsTable = Array.isArray(obsData.matProps) ? obsData.matProps : null;
  const alphaAnims = Array.isArray(obsData.alphaAnims) ? obsData.alphaAnims : null;
  const renderTransform = (options && options.renderTransform) || transform;
  const assetToThree = buildAssetToThreeMatrix(renderTransform);
  const movableTrackMap = options && options.movableTrackMeshes instanceof Map
    ? options.movableTrackMeshes
    : (options && options.movableTrackMeshes && typeof options.movableTrackMeshes === "object"
      ? new Map(Object.entries(options.movableTrackMeshes))
      : null);

  const flatObstacles = [];
  const collidableMeshes = [];
  const movableTrackMeshes = [];
  const visualMeshes = [];
  let totalCollidableTris = 0;
  let totalMovableTrackTris = 0;

  for (let oi = 0; oi < rawObstacles.length; oi++) {
    const obs = rawObstacles[oi];
    const press = Boolean(obs.press);
    const press100 = Boolean(obs.press100);
    const pressFlags = (press || press100 ? 1 : 0) | (press100 ? 2 : 0);
    const velFactor = Number.isFinite(obs.velFactor) ? obs.velFactor : 1.0;
    const nodes = [];
    const colStart = collidableMeshes.length;
    const movStart = movableTrackMeshes.length;
    const visStart = visualMeshes.length;

    const isSceneAnim = obs.source === "scene";
    let hasDynamicChild = Boolean(obs.animated);
    const flatten = (node, parentIndex, activeBbIdx) => {
      const idx = nodes.length;
      const worldMat = new Float64Array(16);
      const bbMode = Number.isInteger(node.billboardMode) && node.billboardMode >= 1 && node.billboardMode <= 5
        ? node.billboardMode
        : 0;
      const ownBbIdx = bbMode ? idx : activeBbIdx;
      const relMat = activeBbIdx >= 0 ? new Float64Array(16) : null;
      if (bbMode) hasDynamicChild = true;
      nodes.push({
        raw: node,
        parentIndex,
        worldMat,
        billboardMode: bbMode,
        billboardAncestorIndex: activeBbIdx,
        billboardRelMat: relMat,
        visible: node.kind === "mesh" ? node.visible !== false : true,
      });
      if (node.kind === "mesh" && node.geoId !== null && node.geoId !== undefined) {
        const geo = geometries[node.geoId];
        if (geo && geo.indices && geo.indices.length >= 3) {
          if (node.collidable && !isSceneAnim) {
            const triCount = (geo.indices.length / 3) | 0;
            collidableMeshes.push({
              nodeIndex: idx,
              positions: geo.positions,
              indices: geo.indices,
              worldTriOffset: totalCollidableTris,
              triCount,
              pressFlags,
              obstacleGroupId: oi + 1,
              velFactor,
              hasVel: false,
            });
            totalCollidableTris += triCount;
          } else if (isSceneAnim && movableTrackMap && typeof node.name === "string" &&
                     movableTrackMap.has(node.name)) {
            const ktkzMeshIndex = movableTrackMap.get(node.name);
            if (Number.isInteger(ktkzMeshIndex) && ktkzMeshIndex >= 0) {
              const triCount = (geo.indices.length / 3) | 0;
              movableTrackMeshes.push({
                nodeIndex: idx,
                positions: geo.positions,
                indices: geo.indices,
                worldTriOffset: totalMovableTrackTris,
                triCount,
                meshIndex: ktkzMeshIndex,
                pressFlags: 0,
                velFactor: 1.0,
                hasVel: false,
              });
              totalMovableTrackTris += triCount;
            }
          }
          if (node.visible) {
            const uvAnimKey = (node.uvAnim !== undefined && node.uvAnim !== null)
              ? String(node.uvAnim)
              : null;
            const matProps = (node.mat !== undefined && node.mat !== null && matPropsTable)
              ? (matPropsTable[node.mat] || null)
              : (node.mat && typeof node.mat === "object" ? node.mat : null);
            const alphaAnim = (node.alphaAnim !== undefined && node.alphaAnim !== null && alphaAnims)
              ? (alphaAnims[node.alphaAnim] || null)
              : (node.alphaAnim && typeof node.alphaAnim === "object" ? node.alphaAnim : null);
            const baseOpacity = matProps && Number.isFinite(matProps.op) ? matProps.op : 1;
            const morph = geo.morph && Array.isArray(geo.morph.targets) && geo.morph.targets.length
              ? geo.morph
              : null;
            if (alphaAnim || morph) hasDynamicChild = true;
            visualMeshes.push({
              obstacleIndex: oi,
              nodeIndex: idx,
              name: node.name || `obs_${oi}_${idx}`,
              texture: node.texture || null,
              geoId: node.geoId,
              geo,
              visible: true,
              collidable: Boolean(node.collidable && !isSceneAnim),
              opacity: baseOpacity,
              baseOpacity,
              matProps,
              alphaAnim,
              billboardNodeIndex: ownBbIdx,
              billboardRelMat: ownBbIdx === idx ? null : relMat,
              morph,
              morphPositions: morph ? new Float32Array(geo.positions.length) : null,
              threeMatrix: new Float32Array(16),
              uv: node.uv !== undefined ? node.uv : null,
              uvAnimKey,
              uvAnim: uvAnimKey !== null && uvAnims ? (uvAnims[node.uvAnim] || null) : null,
            });
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (let ci = 0; ci < node.children.length; ci++) {
          flatten(node.children[ci], idx, ownBbIdx);
        }
      }
    };

    flatten(obs.root, -1, -1);
    flatObstacles.push({
      name: obs.name || `obstacle_${oi}`,
      animated: hasDynamicChild,
      press,
      press100,
      nodes,
      colStart,
      colEnd: collidableMeshes.length,
      movStart,
      movEnd: movableTrackMeshes.length,
      visStart,
      visEnd: visualMeshes.length,
      staticEvaluated: false,
    });
  }

  /* Dynamic obstacle event (`property/object/type == "event"`) volumes. */
  const flatEvents = [];
  const eventMeshes = [];
  let totalEventTris = 0;
  for (let ei = 0; ei < rawEvents.length; ei++) {
    const ev = rawEvents[ei];
    const nodes = [];
    const meshStart = eventMeshes.length;
    const triStart = totalEventTris;
    const hasGravity = Boolean(ev.hasGravity);
    const gravity = Number.isFinite(ev.gravity) ? ev.gravity : 1.0;
    const hasScale = Boolean(ev.hasScale);
    const scale = Number.isFinite(ev.scale) ? ev.scale : 100.0;
    const flags = (hasGravity ? 1 : 0) | (hasScale ? 2 : 0);

    const flattenEvent = (node, parentIndex) => {
      const idx = nodes.length;
      nodes.push({
        raw: node,
        parentIndex,
        worldMat: new Float64Array(16),
      });
      if (node.kind === "mesh" && node.geoId !== null && node.geoId !== undefined) {
        const geo = geometries[node.geoId];
        if (geo && geo.indices && geo.indices.length >= 3) {
          const triCount = (geo.indices.length / 3) | 0;
          eventMeshes.push({
            nodeIndex: idx,
            positions: geo.positions,
            indices: geo.indices,
            worldTriOffset: totalEventTris,
            triCount,
            pressFlags: 0,
            velFactor: 0,
            hasVel: false,
          });
          totalEventTris += triCount;
        }
      }
      if (Array.isArray(node.children)) {
        for (let ci = 0; ci < node.children.length; ci++) {
          flattenEvent(node.children[ci], idx);
        }
      }
    };

    if (ev && ev.root) {
      flattenEvent(ev.root, -1);
    }
    const triCount = totalEventTris - triStart;
    if (triCount > 0) {
      flatEvents.push({
        name: ev.name || `event_${ei}`,
        animated: Boolean(ev.animated),
        hasGravity,
        gravity,
        hasScale,
        scale,
        flags,
        triStart,
        triCount,
        nodes,
        meshStart,
        meshEnd: eventMeshes.length,
        staticEvaluated: false,
      });
    }
  }

  const collidableTriangles = new Float32Array(totalCollidableTris * 9);
  const collidableTriangleMeta = new Float32Array(totalCollidableTris * 4);
  const collidableTriangleVelFactors = new Float32Array(totalCollidableTris);
  for (let ci = 0; ci < collidableMeshes.length; ci++) {
    const cm = collidableMeshes[ci];
    const vf = Math.fround(cm.velFactor);
    collidableTriangleVelFactors.fill(vf, cm.worldTriOffset, cm.worldTriOffset + cm.triCount);
  }
  const movableTrackTriangles = new Float32Array(totalMovableTrackTris * 9);
  const movableTrackMeta = new Float32Array(totalMovableTrackTris * 4);
  const movableTrackVel = new Float32Array(totalMovableTrackTris * 3);
  const movableTrackMeshIndices = new Uint32Array(totalMovableTrackTris);
  for (let mi = 0; mi < movableTrackMeshes.length; mi++) {
    const mm = movableTrackMeshes[mi];
    movableTrackMeshIndices.fill(mm.meshIndex >>> 0, mm.worldTriOffset, mm.worldTriOffset + mm.triCount);
  }
  const eventTriangles = new Float32Array(totalEventTris * 9);
  const eventObjectMetaStride = 5;
  const eventObjectMeta = new Float32Array(flatEvents.length * eventObjectMetaStride);
  for (let ei = 0; ei < flatEvents.length; ei++) {
    const ev = flatEvents[ei];
    const base = ei * eventObjectMetaStride;
    eventObjectMeta[base + 0] = ev.triStart;
    eventObjectMeta[base + 1] = ev.triCount;
    eventObjectMeta[base + 2] = ev.flags;
    eventObjectMeta[base + 3] = ev.gravity;
    eventObjectMeta[base + 4] = ev.scale;
  }
  const runtime = {
    trackId: obsData.trackId || null,
    hasBackFace: Boolean(obsData.hasBackFace),
    transform: {
      centerX: Number(transform && transform.centerX) || 0,
      centerY: Number(transform && transform.centerY) || 0,
      groundZ: Number(transform && transform.groundZ) || 0,
      mirrorX: Boolean(transform && transform.mirrorX),
    },
    renderTransform: {
      centerX: Number(renderTransform && renderTransform.centerX) || 0,
      centerY: Number(renderTransform && renderTransform.centerY) || 0,
      groundZ: Number(renderTransform && renderTransform.groundZ) || 0,
      mirrorX: Boolean(renderTransform && renderTransform.mirrorX),
    },
    assetToThree,
    staticMeshIndices: getObstacleStaticMeshIndices(obsData),
    obstacles: flatObstacles,
    collidableMeshes,
    visualMeshes,
    collidableTriangles,
    collidableTriangleMeta,
    collidableTriangleVelFactors,
    collidableTriangleCount: totalCollidableTris,
    movableTrackMeshes,
    movableTrackTriangles,
    movableTrackMeta,
    movableTrackVel,
    movableTrackMeshIndices,
    movableTrackTriCount: totalMovableTrackTris,
    events: flatEvents,
    eventMeshes,
    eventTriangles,
    eventTriangleCount: totalEventTris,
    eventObjectMeta,
    eventObjectMetaStride,
    eventObjectCount: flatEvents.length,
    lastEvaluatedTimeMs: null,
    lastMovableEvaluatedTimeMs: null,
  };

  evaluateTrackObstacles(runtime, 0, { forceAll: true });
  return runtime;
}

const TMP_R = new Float64Array(9);
const TMP_T = [0, 0, 0];
const TMP_S = [1, 1, 1];
const TMP_Q = { w: 1, x: 0, y: 0, z: 0 };
const TMP_LOCAL = new Float64Array(16);

export function evaluateTrackObstacles(runtime, timeMs = 0, options = {}) {
  if (!runtime) return null;
  const forceAll = Boolean(options.forceAll);
  const only = options.only || "all"; /* "all" | "obstacles" | "movable" */
  const doObstacles = only === "all" || only === "obstacles";
  const doMovable = only === "all" || only === "movable";
  const tMs = Number.isFinite(timeMs) ? timeMs : 0;
  const dtMsObs = (!forceAll && runtime.lastEvaluatedTimeMs !== null)
    ? (tMs - runtime.lastEvaluatedTimeMs)
    : 0;
  const dtMsMov = (!forceAll && runtime.lastMovableEvaluatedTimeMs !== null)
    ? (tMs - runtime.lastMovableEvaluatedTimeMs)
    : 0;

  for (let oi = 0; oi < runtime.obstacles.length; oi++) {
    const obs = runtime.obstacles[oi];
    const hasObs = obs.colEnd > obs.colStart || obs.visEnd > obs.visStart;
    const hasMov = obs.movEnd > obs.movStart;
    if (only === "movable" && !hasMov) continue;
    if (only === "obstacles" && !hasObs) continue;
    if (!forceAll && !obs.animated && obs.staticEvaluated) continue;

    const nodes = obs.nodes;
    for (let ni = 0; ni < nodes.length; ni++) {
      const entry = nodes[ni];
      evalNodeLocalMatrix(entry.raw, tMs, TMP_R, TMP_T, TMP_S, TMP_Q, TMP_LOCAL);
      const visSelf = entry.raw.vis ? evalBoolVis(entry.raw.vis, tMs) : true;
      const baseVis = entry.raw.kind === "mesh" ? entry.raw.visible !== false : true;
      if (entry.parentIndex < 0) {
        entry.worldMat.set(TMP_LOCAL);
        entry.visible = baseVis && visSelf;
      } else {
        const parent = nodes[entry.parentIndex];
        mulMat4RowMajor(parent.worldMat, TMP_LOCAL, entry.worldMat);
        entry.visible = parent.visible && baseVis && visSelf;
      }
      if (entry.billboardRelMat) {
        if (entry.parentIndex === entry.billboardAncestorIndex) {
          entry.billboardRelMat.set(TMP_LOCAL);
        } else {
          const parent = nodes[entry.parentIndex];
          mulMat4RowMajor(parent.billboardRelMat, TMP_LOCAL, entry.billboardRelMat);
        }
      }
    }

    if (doObstacles) {
      for (let ci = obs.colStart; ci < obs.colEnd; ci++) {
        const cm = runtime.collidableMeshes[ci];
        writeCollidableTriangles(
          cm,
          nodes[cm.nodeIndex].worldMat,
          runtime.transform,
          runtime.collidableTriangles,
          runtime.collidableTriangleMeta,
          dtMsObs,
          forceAll,
        );
      }
    }

    if (doMovable) {
      for (let mi = obs.movStart; mi < obs.movEnd; mi++) {
        const mm = runtime.movableTrackMeshes[mi];
        writeCollidableTriangles(
          mm,
          nodes[mm.nodeIndex].worldMat,
          runtime.transform,
          runtime.movableTrackTriangles,
          runtime.movableTrackMeta,
          dtMsMov,
          forceAll,
        );
        for (let ti = 0; ti < mm.triCount; ti++) {
          const tIdx = mm.worldTriOffset + ti;
          const mOff = tIdx * 4;
          const vOff = tIdx * 3;
          runtime.movableTrackVel[vOff] = runtime.movableTrackMeta[mOff];
          runtime.movableTrackVel[vOff + 1] = runtime.movableTrackMeta[mOff + 1];
          runtime.movableTrackVel[vOff + 2] = runtime.movableTrackMeta[mOff + 2];
        }
      }
    }

    if (doObstacles) {
      for (let vi = obs.visStart; vi < obs.visEnd; vi++) {
        const vm = runtime.visualMeshes[vi];
        let opacity = vm.baseOpacity;
        if (vm.alphaAnim) {
          const rawA = evalFloatChannel(vm.alphaAnim, tMs);
          opacity = Number.isFinite(rawA) ? Math.max(0, Math.min(1, rawA)) : 0;
        }
        vm.opacity = opacity;
        vm.visible = nodes[vm.nodeIndex].visible && opacity > 1e-4;
        if (vm.morph && vm.morphPositions) {
          evalMorphPositions(vm.morph, tMs, vm.morphPositions);
        }
        toThreeColMajor(
          runtime.assetToThree,
          nodes[vm.nodeIndex].worldMat,
          vm.threeMatrix,
        );
      }
      obs.staticEvaluated = true;
    }
  }

  if (doObstacles && Array.isArray(runtime.events)) {
    for (let ei = 0; ei < runtime.events.length; ei++) {
      const ev = runtime.events[ei];
      if (!forceAll && !ev.animated && ev.staticEvaluated) continue;
      const nodes = ev.nodes;
      for (let ni = 0; ni < nodes.length; ni++) {
        const entry = nodes[ni];
        evalNodeLocalMatrix(entry.raw, tMs, TMP_R, TMP_T, TMP_S, TMP_Q, TMP_LOCAL);
        if (entry.parentIndex < 0) {
          entry.worldMat.set(TMP_LOCAL);
        } else {
          mulMat4RowMajor(nodes[entry.parentIndex].worldMat, TMP_LOCAL, entry.worldMat);
        }
      }
      for (let mi = ev.meshStart; mi < ev.meshEnd; mi++) {
        const em = runtime.eventMeshes[mi];
        writeCollidableTriangles(
          em,
          nodes[em.nodeIndex].worldMat,
          runtime.transform,
          runtime.eventTriangles,
          null,
          0,
          true,
        );
      }
      ev.staticEvaluated = true;
    }
  }

  if (doObstacles) runtime.lastEvaluatedTimeMs = tMs;
  if (doMovable) runtime.lastMovableEvaluatedTimeMs = tMs;
  return runtime;
}
