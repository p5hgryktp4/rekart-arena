/*
 * ReKart Arena — Tier-1 Bit-Exact Lossless `.ksvx` Binary Container Codec (`KXB1`).
 *
 * Single source of truth for compressing and decompressing canonical `.ksvx`
 * (`ksvx/v1.0` & `ksvx/v1.1`) documents with ZERO information loss (0-ULP exact
 * IEEE-754 reconstruction of all 24 frame columns, arbitrary metadata, optional
 * WebClient `webFrames`, `inputLog`, and `ksvx/v1.1` `frameEvents`).
 *
 * Wire specification: `arena/KSVX-SPEC.md` §8 (`KXB1` v1).
 * Cross-language mirror: `ai/ksvx.py` (pure Python stdlib, 1:1 wire compatible).
 *
 * Design highlights:
 *   - Zero Node-only or browser-only dependencies (reuses `../vendor/fflate.js`
 *     raw deflate/inflate symmetrically in Node.js and browsers).
 *   - 100% portable IEEE-754-2008 basic arithmetic (`+`, `-`, `*`, `/`, `sqrt`)
 *     — never relies on platform-varying `Math.hypot` or round-half-to-even ties.
 *   - Fail-closed envelope verification: magic (`KXB1`), version, reserved flags,
 *     exact payload lengths, inflated size caps, IEEE CRC-32 checksum, and
 *     canonical `validateKsvxDoc()` check.
 */

import { Inflate, deflateSync } from "../vendor/fflate.js";
import {
  KSVX_BIN_MAGIC,
  KSVX_BIN_MIME_TYPE,
  KSVX_FRAME_FIELDS,
  KSVX_LIMITS,
  isKsvxBinaryBytes,
  parseKsvxText,
  validateKsvxDoc,
} from "./ksvx-codec.js";

/**
 * Bounded streaming RFC 1951 raw inflate with strict zip-bomb protection,
 * zero eager allocation of `expectedLen`, and fail-closed rejection of
 * incomplete streams or trailing bytes past the BFINAL block.
 */
function safeInflateRawExact(comp, expectedLen) {
  const chunks = [];
  let total = 0;
  let overflow = false;
  const inf = new Inflate((chunk) => {
    if (chunk.length === 0) return;
    total += chunk.length;
    if (total > expectedLen) {
      overflow = true;
      throw new Error(`KXB1 deflate output exceeds declared structRawLen (${expectedLen})`);
    }
    chunks.push(chunk);
  });
  const SLICE = 2048;
  for (let off = 0; off < comp.length; off += SLICE) {
    const end = Math.min(comp.length, off + SLICE);
    const isLast = end >= comp.length;
    inf.push(comp.subarray(off, end), isLast);
    if (inf.s && inf.s.f === 1 && !inf.s.l && !isLast) {
      throw new Error("KXB1 trailing bytes after deflate BFINAL block");
    }
  }
  if (comp.length === 0) {
    inf.push(comp, true);
  }
  if (overflow || total !== expectedLen) {
    throw new Error(`KXB1 inflated length ${total} != header ${expectedLen}`);
  }
  if (!inf.s || inf.s.f !== 1 || inf.s.l) {
    throw new Error("KXB1 incomplete deflate stream");
  }
  const allowedRem = (inf.s.p & 7) > 0 ? 1 : 0;
  if (inf.p && inf.p.length > allowedRem) {
    throw new Error(`KXB1 trailing bytes after deflate end (${inf.p.length - allowedRem} extra bytes)`);
  }
  const out = new Uint8Array(expectedLen);
  let pos = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    out.set(chunks[i], pos);
    pos += chunks[i].length;
  }
  return out;
}

export { KSVX_BIN_MAGIC, KSVX_BIN_MIME_TYPE };
export const KSVX_BIN_VERSION = 1;
export const KSVX_BIN_HEADER_BYTES = 28;
export const KSVX_BIN_FLAG_DEFLATE = 1;
export const KSVX_BIN_BLOCK_SIZE = 128;
export const KSVX_BIN_MAX_STRUCT_BYTES = 128 * 1024 * 1024;
export const KSVX_BIN_MAX_TAIL_BYTES = 128 * 1024 * 1024;

const MASK64 = 0xffffffffffffffffn;
const SIGN64 = 0x8000000000000000n;
const FULL64 = 0x10000000000000000n;

const ACTION_TO_INDEX = Object.freeze({ 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 8: 6 });
const INDEX_TO_ACTION = Object.freeze([0, 1, 2, 3, 4, 5, 8]);

const TAG_QUAT_RAW_F32 = 127;

// ==================== IEEE 802.3 CRC-32 ====================
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32Update(crc, bytes) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32Bytes(...chunks) {
  let c = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    if (chunks[i] && chunks[i].length > 0) c = crc32Update(c, chunks[i]);
  }
  return c >>> 0;
}

// ==================== Portable IEEE-754 & Integer Helpers ====================
const _f32b = new ArrayBuffer(4);
const _f32 = new Float32Array(_f32b);
const _u32 = new Uint32Array(_f32b);
const _f64b = new ArrayBuffer(8);
const _f64 = new Float64Array(_f64b);
const _u64 = new BigUint64Array(_f64b);

function f32ToOrd(x) {
  _f32[0] = x;
  const u = _u32[0];
  return ((u & 0x80000000) ? (~u) : (u ^ 0x80000000)) >>> 0;
}

function ordToF32(ord) {
  const o = ord >>> 0;
  _u32[0] = (o & 0x80000000) ? (o ^ 0x80000000) : (~o);
  return _f32[0];
}

function nextF32(x, d) {
  return ordToF32((f32ToOrd(x) + d) >>> 0);
}

function f64ToOrd(x) {
  _f64[0] = x;
  const u = _u64[0];
  return (u & SIGN64) ? (~u & MASK64) : (u ^ SIGN64);
}

function ordToF64(ord) {
  const o = ord & MASK64;
  _u64[0] = (o & SIGN64) ? (o ^ SIGN64) : (~o & MASK64);
  return _f64[0];
}

function nextF64(x, d) {
  return ordToF64((f64ToOrd(x) + BigInt(d)) & MASK64);
}

function zz32(s) {
  return ((s << 1) ^ (s >> 31)) >>> 0;
}

function unzz32(u) {
  return (u >>> 1) ^ -(u & 1);
}

function zz64(s) {
  return s >= 0n ? (s << 1n) : ((-s << 1n) - 1n);
}

function unzz64(u) {
  return (u & 1n) ? -((u + 1n) >> 1n) : (u >> 1n);
}

function bitlen32(u) {
  return u === 0 ? 0 : (32 - Math.clz32(u));
}

function bitlen64(u) {
  let c = 0;
  let v = u;
  while (v > 0n) {
    v >>= 1n;
    c += 1;
  }
  return c;
}

function ctz64(u) {
  if (u === 0n) return 64;
  let c = 0;
  let v = u;
  while ((v & 1n) === 0n) {
    v >>= 1n;
    c += 1;
  }
  return c;
}

/** Portable round-half-away-from-zero matching JS/Python/C identically. */
function roundHalfAway(x) {
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

/** Portable IEEE-754 quaternion normalization (zero `Math.hypot` dependence). */
function normQuatPortable(q, invAdj) {
  if (invAdj === TAG_QUAT_RAW_F32) {
    return [q[0], q[1], q[2], q[3]];
  }
  const sumSq = ((q[0] * q[0] + q[1] * q[1]) + q[2] * q[2]) + q[3] * q[3];
  const len = Math.sqrt(sumSq);
  if (!Number.isFinite(len) || len <= 1e-12) return [1, 0, 0, 0];
  const inv0 = 1.0 / len;
  const inv = invAdj === 0 ? inv0 : nextF64(inv0, invAdj);
  return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
}

function recoverQ32(q) {
  let m = 0;
  for (let j = 1; j < 4; j += 1) {
    if (Math.abs(q[j]) > Math.abs(q[m])) m = j;
  }
  const f0 = [Math.fround(q[0]), Math.fround(q[1]), Math.fround(q[2]), Math.fround(q[3])];
  if (f0[0] === q[0] && f0[1] === q[1] && f0[2] === q[2] && f0[3] === q[3]) {
    return { ok: true, q32: f0, m, invAdj: TAG_QUAT_RAW_F32 };
  }
  const adjs = [0, 1, -1, 2, -2];
  for (let dm = 0; dm <= 12; dm += 1) {
    const sgns = dm === 0 ? [0] : [-dm, dm];
    for (let si = 0; si < sgns.length; si += 1) {
      const am = nextF32(f0[m], sgns[si]);
      if (am === 0) continue;
      const estLen = am / q[m];
      const cand = [
        m === 0 ? am : Math.fround(q[0] * estLen),
        m === 1 ? am : Math.fround(q[1] * estLen),
        m === 2 ? am : Math.fround(q[2] * estLen),
        m === 3 ? am : Math.fround(q[3] * estLen),
      ];
      for (let ai = 0; ai < adjs.length; ai += 1) {
        const adj = adjs[ai];
        const n = normQuatPortable(cand, adj);
        if (n[0] === q[0] && n[1] === q[1] && n[2] === q[2] && n[3] === q[3]) {
          return { ok: true, q32: cand, m, invAdj: adj };
        }
      }
    }
  }
  return { ok: false, q32: f0, m, invAdj: 0 };
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

// ==================== Bounds-Checked Binary & Bit Streams ====================
class ByteWriter {
  constructor(cap = 65536) {
    this.buf = new Uint8Array(cap);
    this.view = new DataView(this.buf.buffer);
    this.len = 0;
  }
  grow(n) {
    if (this.len + n <= this.buf.length) return;
    let c = this.buf.length * 2;
    while (c < this.len + n) c *= 2;
    const nb = new Uint8Array(c);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
    this.view = new DataView(nb.buffer);
  }
  u8(v) { this.grow(1); this.buf[this.len++] = v & 0xff; }
  u16(v) { this.grow(2); this.view.setUint16(this.len, v & 0xffff, true); this.len += 2; }
  u32(v) { this.grow(4); this.view.setUint32(this.len, v >>> 0, true); this.len += 4; }
  f64(v) { this.grow(8); this.view.setFloat64(this.len, v, true); this.len += 8; }
  bytes(arr) { this.grow(arr.length); this.buf.set(arr, this.len); this.len += arr.length; }
  uvar(v) {
    let x = v >>> 0;
    this.grow(5);
    while (x >= 0x80) {
      this.buf[this.len++] = (x & 0x7f) | 0x80;
      x >>>= 7;
    }
    this.buf[this.len++] = x;
  }
  svar(v) { this.uvar(zz32(v | 0)); }
  uvar64(v) {
    let x = BigInt(v);
    this.grow(10);
    while (x >= 0x80n) {
      this.buf[this.len++] = Number(x & 0x7fn) | 0x80;
      x >>= 7n;
    }
    this.buf[this.len++] = Number(x);
  }
  svar64(v) { this.uvar64(zz64(BigInt(v))); }
  finish() { return this.buf.subarray(0, this.len); }
}

class ByteReader {
  constructor(bytes) {
    this.buf = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  _need(n) {
    if (n < 0 || this.pos + n > this.buf.length) {
      throw new Error(`KXB1 unexpected EOF at offset ${this.pos} (need ${n}, len ${this.buf.length})`);
    }
  }
  u8() { this._need(1); return this.buf[this.pos++]; }
  u16() { this._need(2); const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
  u32() { this._need(4); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
  f64() { this._need(8); const v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; }
  bytes(n) {
    this._need(n);
    const s = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
  uvar() {
    let res = 0;
    let shift = 0;
    while (true) {
      const b = this.u8();
      if (shift === 28 && (b & 0xf0) !== 0) {
        throw new Error("KXB1 varint32 overflow");
      }
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res >>> 0;
      shift += 7;
      if (shift > 28) throw new Error("KXB1 varint32 overflow");
    }
  }
  svar() { return unzz32(this.uvar()); }
  uvar64() {
    let res = 0n;
    let shift = 0n;
    while (true) {
      const b = this.u8();
      if (shift === 63n && (b & 0xfe) !== 0) {
        throw new Error("KXB1 varint64 overflow");
      }
      res |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res;
      shift += 7n;
      if (shift > 63n) throw new Error("KXB1 varint64 overflow");
    }
  }
  svar64() { return unzz64(this.uvar64()); }
  boolByte(label) {
    const v = this.u8();
    if (v !== 0 && v !== 1) {
      throw new Error(`KXB1 invalid ${label} flag byte ${v} (expected 0 or 1)`);
    }
    return v === 1;
  }
}

class BitWriter {
  constructor(cap = 65536) {
    this.buf = new Uint8Array(cap);
    this.byteLen = 0;
    this.acc = 0;
    this.bits = 0;
  }
  grow(n) {
    if (this.byteLen + n <= this.buf.length) return;
    let c = this.buf.length * 2;
    while (c < this.byteLen + n) c *= 2;
    const nb = new Uint8Array(c);
    nb.set(this.buf.subarray(0, this.byteLen));
    this.buf = nb;
  }
  writeBits(val, count) {
    if (count === 0) return;
    if (count > 24) {
      this.writeBits(val & 0xffffff, 24);
      this.writeBits(val >>> 24, count - 24);
      return;
    }
    this.acc |= (val & ((1 << count) - 1)) << this.bits;
    this.bits += count;
    if (this.bits >= 8) {
      this.grow(4);
      while (this.bits >= 8) {
        this.buf[this.byteLen++] = this.acc & 0xff;
        this.acc >>>= 8;
        this.bits -= 8;
      }
    }
  }
  writeBits64(valBig, count) {
    let v = valBig;
    let rem = count;
    while (rem > 0) {
      const take = Math.min(24, rem);
      this.writeBits(Number(v & ((1n << BigInt(take)) - 1n)), take);
      v >>= BigInt(take);
      rem -= take;
    }
  }
  finish() {
    if (this.bits > 0) {
      this.grow(1);
      this.buf[this.byteLen++] = this.acc & 0xff;
      this.acc = 0;
      this.bits = 0;
    }
    return this.buf.subarray(0, this.byteLen);
  }
}

class BitReader {
  constructor(bytes) {
    this.buf = bytes;
    this.pos = 0;
    this.acc = 0;
    this.bits = 0;
  }
  readBits(count) {
    if (count === 0) return 0;
    if (count > 24) {
      const lo = this.readBits(24);
      const hi = this.readBits(count - 24);
      return (lo | (hi << 24)) >>> 0;
    }
    while (this.bits < count) {
      if (this.pos >= this.buf.length) {
        throw new Error(`KXB1 tail bitstream EOF at byte ${this.pos}`);
      }
      this.acc |= this.buf[this.pos++] << this.bits;
      this.bits += 8;
    }
    const out = this.acc & ((1 << count) - 1);
    this.acc >>>= count;
    this.bits -= count;
    return out >>> 0;
  }
  readBits64(count) {
    let res = 0n;
    let shift = 0n;
    let rem = count;
    while (rem > 0) {
      const take = Math.min(24, rem);
      res |= BigInt(this.readBits(take)) << shift;
      shift += BigInt(take);
      rem -= take;
    }
    return res;
  }
  assertFullyConsumed(label = "tail") {
    if (this.pos !== this.buf.length) {
      throw new Error(`KXB1 trailing unread bytes in ${label} bitstream (${this.buf.length - this.pos} bytes)`);
    }
    if (this.bits > 0 && (this.acc & ((1 << this.bits) - 1)) !== 0) {
      throw new Error(`KXB1 non-zero padding bits in ${label} bitstream`);
    }
  }
}

// ==================== Tier-1 Residual Column Codec (DeltaCls + SignXor + Top1 + Tail) ====================
function encodeSigned32Column(resArr, symW, tailW) {
  const n = resArr.length;
  const dCls = new Uint8Array(n);
  const sgnBW = new BitWriter(Math.max(16, (n >> 3) + 8));
  const top1BW = new BitWriter(Math.max(16, (n >> 3) + 8));
  let prevCls = 0;
  let prevSgn = 0;

  for (let i = 0; i < n; i += 1) {
    const d = resArr[i] | 0;
    const sgn = d < 0 ? 1 : 0;
    const mag = (sgn ? -d : d) >>> 0;
    const cls = bitlen32(mag);
    dCls[i] = zz32(cls - prevCls);
    prevCls = cls;
    if (cls > 0) {
      sgnBW.writeBits(sgn ^ prevSgn, 1);
      prevSgn = sgn;
      if (cls >= 2) {
        top1BW.writeBits((mag >>> (cls - 2)) & 1, 1);
        if (cls >= 3) {
          tailW.writeBits(mag, cls - 2);
        }
      }
    }
  }
  symW.bytes(dCls);
  symW.bytes(sgnBW.finish());
  symW.bytes(top1BW.finish());
}

function decodeSigned32Column(n, symR, tailR) {
  const dCls = symR.bytes(n);
  const clsArr = new Uint8Array(n);
  let prevCls = 0;
  let sgnCount = 0;
  let top1Count = 0;
  for (let i = 0; i < n; i += 1) {
    const cls = prevCls + unzz32(dCls[i]);
    if (cls < 0 || cls > 32) {
      throw new Error(`KXB1 invalid f32 residual class ${cls} at index ${i}`);
    }
    clsArr[i] = cls;
    prevCls = cls;
    if (cls > 0) sgnCount += 1;
    if (cls >= 2) top1Count += 1;
  }
  const sgnBytes = symR.bytes((sgnCount + 7) >> 3);
  const top1Bytes = symR.bytes((top1Count + 7) >> 3);
  const sgnBR = new BitReader(sgnBytes);
  const top1BR = new BitReader(top1Bytes);

  const out = new Int32Array(n);
  let prevSgn = 0;
  for (let i = 0; i < n; i += 1) {
    const cls = clsArr[i];
    if (cls === 0) {
      out[i] = 0;
      continue;
    }
    const sgn = prevSgn ^ sgnBR.readBits(1);
    prevSgn = sgn;
    let mag;
    if (cls === 1) {
      mag = 1;
    } else {
      const t1 = top1BR.readBits(1);
      if (cls === 2) {
        mag = 2 | t1;
      } else {
        const shift = cls - 2;
        const tail = tailR.readBits(shift);
        mag = (((2 | t1) << shift) | tail) >>> 0;
      }
    }
    out[i] = sgn ? ((-mag) | 0) : (mag | 0);
  }
  return out;
}

function encodeSigned64Column(diffPairs, symW, tailW) {
  // diffPairs: array of { sgn: 0|1, mag: BigInt } of length n
  const n = diffPairs.length;
  const dCls = new Uint8Array(n);
  const sgnBW = new BitWriter(Math.max(16, (n >> 3) + 8));
  const top1BW = new BitWriter(Math.max(16, (n >> 3) + 8));
  let prevCls = 0;
  let prevSgn = 0;

  for (let i = 0; i < n; i += 1) {
    const { sgn, mag } = diffPairs[i];
    const cls = bitlen64(mag);
    dCls[i] = zz32(cls - prevCls);
    prevCls = cls;
    if (cls > 0) {
      sgnBW.writeBits(sgn ^ prevSgn, 1);
      prevSgn = sgn;
      if (cls >= 2) {
        top1BW.writeBits(Number((mag >> BigInt(cls - 2)) & 1n), 1);
        if (cls >= 3) {
          tailW.writeBits64(mag, cls - 2);
        }
      }
    }
  }
  symW.bytes(dCls);
  symW.bytes(sgnBW.finish());
  symW.bytes(top1BW.finish());
}

function decodeSigned64Column(n, symR, tailR) {
  const dCls = symR.bytes(n);
  const clsArr = new Uint8Array(n);
  let prevCls = 0;
  let sgnCount = 0;
  let top1Count = 0;
  for (let i = 0; i < n; i += 1) {
    const cls = prevCls + unzz32(dCls[i]);
    if (cls < 0 || cls > 64) {
      throw new Error(`KXB1 invalid f64 residual class ${cls} at index ${i}`);
    }
    clsArr[i] = cls;
    prevCls = cls;
    if (cls > 0) sgnCount += 1;
    if (cls >= 2) top1Count += 1;
  }
  const sgnBytes = symR.bytes((sgnCount + 7) >> 3);
  const top1Bytes = symR.bytes((top1Count + 7) >> 3);
  const sgnBR = new BitReader(sgnBytes);
  const top1BR = new BitReader(top1Bytes);

  const out = new Array(n);
  let prevSgn = 0;
  for (let i = 0; i < n; i += 1) {
    const cls = clsArr[i];
    if (cls === 0) {
      out[i] = { sgn: 0, mag: 0n };
      continue;
    }
    const sgn = prevSgn ^ sgnBR.readBits(1);
    prevSgn = sgn;
    let mag;
    if (cls === 1) {
      mag = 1n;
    } else {
      const t1 = BigInt(top1BR.readBits(1));
      if (cls === 2) {
        mag = 2n | t1;
      } else {
        const shift = cls - 2;
        const tail = tailR.readBits64(shift);
        mag = ((2n | t1) << BigInt(shift)) | tail;
      }
    }
    out[i] = { sgn, mag };
  }
  return out;
}

function f64DiffPair(actualOrd, predOrd) {
  const diff = (actualOrd - predOrd) & MASK64;
  if (diff === 0n) return { sgn: 0, mag: 0n };
  if (diff >= SIGN64) return { sgn: 1, mag: FULL64 - diff };
  return { sgn: 0, mag: diff };
}

function f64ApplyPair(predOrd, pair) {
  if (pair.mag === 0n) return predOrd;
  return pair.sgn ? ((predOrd - pair.mag) & MASK64) : ((predOrd + pair.mag) & MASK64);
}

// ==================== Compact Sparse / Dense Discrete Coders ====================
function encodeCompactU8(arr, w) {
  const n = arr.length;
  if (n === 0) {
    w.u8(1);
    return;
  }
  let changes = 0;
  for (let i = 1; i < n; i += 1) {
    if (arr[i] !== arr[i - 1]) changes += 1;
  }
  // Mode 0 = sparse change-list when changes < 35% of n; Mode 1 = dense raw bytes
  if (changes * 3 < n) {
    w.u8(0);
    w.u8(arr[0]);
    w.uvar(changes);
    let lastIdx = 0;
    for (let i = 1; i < n; i += 1) {
      if (arr[i] !== arr[i - 1]) {
        w.uvar(i - lastIdx);
        w.u8(arr[i]);
        lastIdx = i;
      }
    }
  } else {
    w.u8(1);
    w.bytes(arr);
  }
}

function decodeCompactU8(r, n) {
  const mode = r.u8();
  if (mode === 1) {
    return new Uint8Array(r.bytes(n));
  }
  if (mode !== 0) throw new Error(`KXB1 invalid u8 stream mode ${mode}`);
  const out = new Uint8Array(n);
  if (n === 0) return out;
  let cur = r.u8();
  const cnt = r.uvar();
  let idx = 0;
  for (let c = 0; c < cnt; c += 1) {
    const step = r.uvar();
    if (step === 0 || idx + step >= n) {
      throw new Error(`KXB1 sparse u8 index out of bounds (${idx} + ${step} >= ${n})`);
    }
    const nextIdx = idx + step;
    out.fill(cur, idx, nextIdx);
    cur = r.u8();
    idx = nextIdx;
  }
  out.fill(cur, idx, n);
  return out;
}

function encodeSparseInt(arr, w) {
  const n = arr.length;
  if (n === 0) return;
  let last = arr[0];
  w.svar(last);
  let cnt = 0;
  for (let i = 1; i < n; i += 1) {
    if (arr[i] !== arr[i - 1]) cnt += 1;
  }
  w.uvar(cnt);
  let lastIdx = 0;
  for (let i = 1; i < n; i += 1) {
    if (arr[i] !== last) {
      w.uvar(i - lastIdx);
      w.svar((arr[i] - last) | 0);
      last = arr[i];
      lastIdx = i;
    }
  }
}

function decodeSparseInt(r, n) {
  const out = new Int32Array(n);
  if (n === 0) return out;
  let cur = r.svar();
  const cnt = r.uvar();
  let idx = 0;
  for (let c = 0; c < cnt; c += 1) {
    const step = r.uvar();
    if (step === 0 || idx + step >= n) {
      throw new Error(`KXB1 sparse int index out of bounds (${idx} + ${step} >= ${n})`);
    }
    const nextIdx = idx + step;
    out.fill(cur, idx, nextIdx);
    cur = (cur + r.svar()) | 0;
    idx = nextIdx;
  }
  out.fill(cur, idx, n);
  return out;
}

// ==================== Portable Physics & Polynomial Predictors ====================
function substepWeights(dtMs) {
  const N = Math.max(1, Math.floor(dtMs / 2.0 + 0.5));
  const I1 = (N + 1) / (2 * N);
  const I2 = ((N + 1) * (2 * N + 1)) / (6 * N * N);
  return {
    I1,
    q0: (I1 + I2) * 0.5,
    q1: 1.0 - I2,
    q2: (I2 - I1) * 0.5,
  };
}

function predPolyF64(arr, i, order) {
  if (i === 0) return 0.0;
  if (order === 1 || i === 1) return arr[i - 1];
  if (order === 2 || i === 2) return 2.0 * arr[i - 1] - arr[i - 2];
  if (order === 3 || i === 3) return ((3.0 * arr[i - 1] - 3.0 * arr[i - 2]) + arr[i - 3]);
  return (((4.0 * arr[i - 1] - 6.0 * arr[i - 2]) + 4.0 * arr[i - 3]) - arr[i - 4]);
}

function predPolyF32(arr, i, order) {
  return Math.fround(predPolyF64(arr, i, order));
}

function evalVelPred(arr, i, pid, axis, isF32, stateBytes, tArr) {
  if (pid <= 4) return isF32 ? predPolyF32(arr, i, pid) : predPolyF64(arr, i, pid);
  // pid === 5: airborne gravity (-58.8 m/s^2 on Z) + landing discontinuity drop
  if (i > 0) {
    const g = (stateBytes[i] >> 7) & 1;
    const gp = (stateBytes[i - 1] >> 7) & 1;
    if (axis === 2 && g === 0 && gp === 0) {
      const dt = (tArr[i] - tArr[i - 1]) / 1000.0;
      const p = arr[i - 1] - 58.8 * dt;
      return isF32 ? Math.fround(p) : p;
    }
    if (g !== gp) return arr[i - 1];
  }
  return isF32 ? predPolyF32(arr, i, 3) : predPolyF64(arr, i, 3);
}

function evalPosPred(arr, va, i, pid, isF32, tArr) {
  if (i === 0) return 0.0;
  if (pid === 0) {
    const dtMs = tArr[i] - tArr[i - 1];
    const dt = dtMs / 1000.0;
    const w = substepWeights(dtMs);
    const val = i >= 2
      ? arr[i - 1] + (((w.q0 * va[i]) + (w.q1 * va[i - 1])) + (w.q2 * va[i - 2])) * dt
      : arr[i - 1] + (((1.0 - w.I1) * va[i - 1]) + (w.I1 * va[i])) * dt;
    return isF32 ? Math.fround(val) : val;
  }
  if (pid === 1) {
    const dt = (tArr[i] - tArr[i - 1]) / 1000.0;
    const val = arr[i - 1] + (0.5 * (va[i - 1] + va[i])) * dt;
    return isF32 ? Math.fround(val) : val;
  }
  if (pid === 2) {
    const dt = (tArr[i] - tArr[i - 1]) / 1000.0;
    const val = i >= 2
      ? arr[i - 1] + ((((5.0 * va[i]) + (8.0 * va[i - 1])) - va[i - 2]) / 12.0) * dt
      : arr[i - 1] + (0.5 * (va[i - 1] + va[i])) * dt;
    return isF32 ? Math.fround(val) : val;
  }
  return isF32 ? predPolyF32(arr, i, 3) : predPolyF64(arr, i, 3);
}

function evalDriftPredF32(arr, i, pid) {
  if (i === 0) return 0;
  if (pid === 1 || i === 1) return arr[i - 1];
  if (pid === 2) return Math.fround(2.0 * arr[i - 1] - arr[i - 2]);
  if (arr[i - 1] > arr[i - 2]) return Math.fround(2.0 * arr[i - 1] - arr[i - 2]);
  return arr[i - 1];
}

function reconstructExpectedWebFlags(mask, stateByte) {
  let ef = 0;
  if (stateByte & 128) ef |= 1;
  if (mask & 16) ef |= 2;
  if (stateByte & 64) ef |= 4;
  if (stateByte & 4) ef |= 16;
  if (stateByte & 16) ef |= 256;
  if (mask & 1) ef |= 1024;
  if (mask & 2) ef |= 2048;
  if (mask & 4) ef |= 4096;
  if (mask & 8) ef |= 8192;
  if (mask & 32) ef |= 16384;
  return ef;
}

function reconstructExpectedWebReserved(driftGauge, stateByte, gaugeCap) {
  const ratio = Math.max(0.0, Math.min(1.0, driftGauge / gaugeCap));
  const permille = Math.floor(ratio * 1000.0 + 0.5) & 0x3ff;
  return (0x8000 | permille | ((stateByte & 3) << 10) | ((stateByte & 8) ? (1 << 13) : 0)) & 0xffff;
}

// ==================== FrameEvents Helper ====================
function encodeFrameEventsStream(fe, symW) {
  const m = fe.length;
  symW.uvar(m);
  let nonEmpty = 0;
  for (let i = 0; i < m; i += 1) {
    if (fe[i].length > 0) nonEmpty += 1;
  }
  symW.uvar(nonEmpty);
  let lastIdx = 0;
  let lastTime = 0n;
  for (let i = 0; i < m; i += 1) {
    const evs = fe[i];
    if (evs.length === 0) continue;
    symW.uvar(i - lastIdx);
    lastIdx = i;
    symW.u8(evs.length);
    for (let e = 0; e < evs.length; e += 1) {
      const ev = evs[e];
      const actIdx = ACTION_TO_INDEX[ev.action];
      if (actIdx === undefined) {
        throw new Error(`KXB1 invalid frameEvent action ${ev.action}`);
      }
      const hasT = ev.timeMs !== undefined && ev.timeMs !== null;
      symW.u8((actIdx & 7) | (ev.down ? 8 : 0) | (hasT ? 16 : 0));
      if (hasT) {
        const curT = BigInt(ev.timeMs);
        symW.svar64(curT - lastTime);
        lastTime = curT;
      }
    }
  }
}

function isColumnarWebFrames(wf, expectedLen) {
  if (!Array.isArray(wf) || wf.length !== expectedLen) return false;
  for (let i = 0; i < expectedLen; i += 1) {
    const row = wf[i];
    if (!Array.isArray(row) || row.length !== 3) return false;
    if (typeof row[0] !== "number" || !Number.isFinite(row[0])) return false;
    if (!Number.isInteger(row[1]) || row[1] < 0 || row[1] > 0xffff) return false;
    if (!Number.isInteger(row[2]) || row[2] < 0 || row[2] > 0xffff) return false;
  }
  return true;
}

function resolveStrictGaugeCap(carMeta) {
  const raw = carMeta && typeof carMeta === "object" ? carMeta.gaugeCap : null;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 3860.0;
}

function decodeFrameEventsStream(symR) {
  const m = symR.uvar();
  if (m > KSVX_LIMITS.maxFramesPerCar) {
    throw new Error(`KXB1 frameEvents length ${m} exceeds cap`);
  }
  const nonEmpty = symR.uvar();
  if (nonEmpty > m) {
    throw new Error(`KXB1 frameEvents nonEmpty ${nonEmpty} > length ${m}`);
  }
  const out = Array.from({ length: m }, () => []);
  let idx = 0;
  let lastTime = 0n;
  for (let k = 0; k < nonEmpty; k += 1) {
    const step = symR.uvar();
    if (k > 0 && step === 0) throw new Error("KXB1 non-monotonic frameEvents step");
    idx += step;
    if (idx >= m) throw new Error(`KXB1 frameEvents index ${idx} >= ${m}`);
    const cnt = symR.u8();
    if (cnt === 0 || cnt > 64) throw new Error(`KXB1 invalid frameEvents count ${cnt}`);
    const evs = new Array(cnt);
    for (let e = 0; e < cnt; e += 1) {
      const packed = symR.u8();
      if ((packed & 0xe0) !== 0) {
        throw new Error(`KXB1 reserved bits set in frameEvent byte 0x${packed.toString(16)}`);
      }
      const actIdx = packed & 7;
      if (actIdx >= INDEX_TO_ACTION.length) throw new Error(`KXB1 invalid action index ${actIdx}`);
      const ev = { action: INDEX_TO_ACTION[actIdx], down: Boolean(packed & 8) };
      if (packed & 16) {
        lastTime += symR.svar64();
        if (lastTime < 0n || lastTime > 0xffffffffn) {
          throw new Error(`KXB1 frameEvent timeMs out of u32 range: ${lastTime}`);
        }
        ev.timeMs = Number(lastTime);
      }
      evs[e] = ev;
    }
    out[idx] = evs;
  }
  return out;
}

// ==================== Public API: isKsvxBinary / encodeKsvxBinary / decodeKsvxBinary ====================
export function isKsvxBinary(input) {
  return isKsvxBinaryBytes(input);
}

/**
 * Encode a canonical `.ksvx` (`ksvx/v1.0` or `ksvx/v1.1`) document into the
 * Tier-1 bit-exact lossless `KXB1` binary container (`Uint8Array`).
 */
export function encodeKsvxBinary(rawDoc, { compress = true, level = 6 } = {}) {
  const checked = validateKsvxDoc(rawDoc);
  if (!checked.ok || !checked.normalized) {
    throw new Error(`Cannot encode invalid .ksvx to KXB1: ${checked.errors.join("; ")}`);
  }
  const doc = checked.normalized;
  const symW = new ByteWriter(65536);
  const tailW = new BitWriter(65536);

  // Strip bulk per-frame arrays into compact metadata JSON (preserving all extra/future fields)
  const headerObj = {
    ...doc,
    frameFields: undefined,
    cars: doc.cars.map((car) => {
      const c = { ...car };
      c._kxbFrames = car.frames.length;
      delete c.frames;
      if (Array.isArray(c.frameEvents)) {
        c._kxbCarEvents = 1;
        delete c.frameEvents;
      }
      if (c.inputLog && typeof c.inputLog === "object") {
        const il = { ...c.inputLog };
        c._kxbInputLog = 1;
        c._kxbInputLogLen = il.masks.length;
        if (Array.isArray(il.dtMs)) c._kxbInputLogDt = 1;
        if (Array.isArray(il.frameEvents)) c._kxbInputLogEvents = 1;
        delete il.masks;
        delete il.dtMs;
        delete il.frameEvents;
        c.inputLog = il;
      }
      if (c.meta && isColumnarWebFrames(c.meta.webFrames, car.frames.length)) {
        const m = { ...c.meta };
        c._kxbWebFrames = 1;
        delete m.webFrames;
        c.meta = m;
      }
      return c;
    }),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  symW.uvar(headerBytes.length);
  symW.bytes(headerBytes);

  for (let cIdx = 0; cIdx < doc.cars.length; cIdx += 1) {
    const car = doc.cars[cIdx];
    const frames = car.frames;
    const n = frames.length;

    // 1. tMs (col 0)
    const tArr = new Float64Array(n);
    for (let i = 0; i < n; i += 1) tArr[i] = frames[i][0];
    {
      const t0 = tArr[0];
      const dt0 = n >= 2 ? (tArr[1] - tArr[0]) : 0;
      let exactArith = n >= 2 && dt0 > 0;
      let round4Arith = n >= 2 && dt0 > 0;
      for (let i = 0; i < n && (exactArith || round4Arith); i += 1) {
        const pred = t0 + i * dt0;
        if (exactArith && tArr[i] !== pred) exactArith = false;
        if (round4Arith) {
          if (!Number.isFinite(pred) || Math.abs(pred) >= 1e11 || roundHalfAway(pred * 1e4) / 1e4 !== tArr[i]) {
            round4Arith = false;
          }
        }
      }
      if (exactArith || round4Arith) {
        symW.u8(exactArith ? 0 : 1);
        symW.f64(t0);
        symW.f64(dt0);
      } else {
        let allInt = true;
        for (let i = 0; i < n; i += 1) {
          if (!Number.isInteger(tArr[i]) || tArr[i] > 0x7fffffff) {
            allInt = false;
            break;
          }
        }
        if (allInt) {
          symW.u8(2);
          symW.uvar(tArr[0]);
          if (n > 1) symW.svar((tArr[1] - tArr[0]) | 0);
          for (let i = 2; i < n; i += 1) {
            symW.svar(((tArr[i] - tArr[i - 1]) - (tArr[i - 1] - tArr[i - 2])) | 0);
          }
        } else {
          symW.u8(3);
          const pairs = new Array(n);
          for (let i = 0; i < n; i += 1) {
            const p = predPolyF64(tArr, i, 2);
            pairs[i] = f64DiffPair(f64ToOrd(tArr[i]), f64ToOrd(p));
          }
          encodeSigned64Column(pairs, symW, tailW);
        }
      }
    }

    // 2. Discrete state columns: mask (12), stateByte (14..17, 19..21), lap (22)
    const masks = new Uint8Array(n);
    const stateBytes = new Uint8Array(n);
    const nitroOverflow = [];
    const laps = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      const r = frames[i];
      masks[i] = r[12] & 0x7f;
      const ns = Math.trunc(r[14]);
      if (ns !== r[14] || ns < 0 || ns > 3) {
        nitroOverflow.push([i, r[14]]);
      }
      for (const bCol of [15, 16, 17, 19, 20, 21]) {
        if (r[bCol] !== 0 && r[bCol] !== 1) {
          throw new Error(`KXB1 non-boolean value ${r[bCol]} in column ${bCol} at car[${cIdx}].frames[${i}]`);
        }
      }
      if (!Number.isInteger(r[22]) || r[22] < -0x80000000 || r[22] > 0x7fffffff) {
        throw new Error(`KXB1 lap column out of int32 range (${r[22]}) at car[${cIdx}].frames[${i}]`);
      }
      stateBytes[i] =
        (Math.max(0, Math.min(3, ns)) & 3) |
        ((r[15] ? 1 : 0) << 2) |
        ((r[16] ? 1 : 0) << 3) |
        ((r[17] ? 1 : 0) << 4) |
        ((r[19] ? 1 : 0) << 5) |
        ((r[20] ? 1 : 0) << 6) |
        ((r[21] ? 1 : 0) << 7);
      laps[i] = r[22] | 0;
    }
    encodeCompactU8(masks, symW);
    encodeCompactU8(stateBytes, symW);
    symW.uvar(nitroOverflow.length);
    for (let k = 0; k < nitroOverflow.length; k += 1) {
      symW.uvar(nitroOverflow[k][0]);
      symW.f64(nitroOverflow[k][1]);
    }
    encodeSparseInt(laps, symW);

    // 3. lapProgress (col 23)
    {
      let changes = 0;
      for (let i = 1; i < n; i += 1) {
        if (frames[i][23] !== frames[i - 1][23]) changes += 1;
      }
      let rationalN = 0;
      if (changes * 4 < n) {
        let minPos = Infinity;
        let allInUnit = true;
        for (let i = 0; i < n; i += 1) {
          const v = frames[i][23];
          if (v < 0 || v > 1) {
            allInUnit = false;
            break;
          }
          if (v > 0 && v < 1 && v < minPos) minPos = v;
        }
        if (allInUnit && Number.isFinite(minPos) && minPos >= 1.0 / 65536.0) {
          const candN = Math.floor(1.0 / minPos + 0.5);
          if (candN >= 2 && candN <= 65535) {
            let ok = true;
            for (let i = 0; i < n; i += 1) {
              const v = frames[i][23];
              const k = Math.floor(v * candN + 0.5);
              if (k / candN !== v) {
                ok = false;
                break;
              }
            }
            if (ok) rationalN = candN;
          }
        }
      }
      if (rationalN > 0) {
        symW.u8(0);
        symW.uvar(rationalN);
        const ks = new Int32Array(n);
        for (let i = 0; i < n; i += 1) ks[i] = Math.floor(frames[i][23] * rationalN + 0.5);
        encodeSparseInt(ks, symW);
      } else if (changes * 3 < n) {
        symW.u8(1);
        symW.f64(frames[0][23]);
        symW.uvar(changes);
        let lastIdx = 0;
        for (let i = 1; i < n; i += 1) {
          if (frames[i][23] !== frames[i - 1][23]) {
            symW.uvar(i - lastIdx);
            symW.f64(frames[i][23]);
            lastIdx = i;
          }
        }
      } else {
        symW.u8(2);
        const lpArr = new Float64Array(n);
        const pairs = new Array(n);
        for (let i = 0; i < n; i += 1) {
          lpArr[i] = frames[i][23];
          const p = predPolyF64(lpArr, i, 2);
          pairs[i] = f64DiffPair(f64ToOrd(lpArr[i]), f64ToOrd(p));
        }
        encodeSigned64Column(pairs, symW, tailW);
      }
    }

    // 4. Quaternion (cols 4..7): portable f32-origin recovery + unit-sphere 3-comp + block-adaptive P2..P4
    {
      const f32Ok = new Uint8Array(n);
      const qAligned = [new Float64Array(n), new Float64Array(n), new Float64Array(n), new Float64Array(n)];
      const hemiFlip = new Uint8Array(n);
      const maxIdxArr = new Uint8Array(n);
      const mPacked = new Uint8Array(n);
      const invAdjArr = [];
      let nF32 = 0;
      let nF64 = 0;

      for (let i = 0; i < n; i += 1) {
        const q = [frames[i][4], frames[i][5], frames[i][6], frames[i][7]];
        const rec = recoverQ32(q);
        f32Ok[i] = rec.ok ? 1 : 0;
        let useQ;
        if (rec.ok) {
          nF32 += 1;
          invAdjArr.push(rec.invAdj === TAG_QUAT_RAW_F32 ? TAG_QUAT_RAW_F32 : (rec.invAdj + 2));
          useQ = rec.q32;
        } else {
          nF64 += 1;
          useQ = q;
        }
        let flip = 0;
        if (i > 0) {
          const dot = ((qAligned[0][i - 1] * useQ[0] + qAligned[1][i - 1] * useQ[1]) +
            qAligned[2][i - 1] * useQ[2]) + qAligned[3][i - 1] * useQ[3];
          if (dot < 0) {
            flip = 1;
            useQ = [-useQ[0], -useQ[1], -useQ[2], -useQ[3]];
          }
        }
        hemiFlip[i] = flip;
        for (let j = 0; j < 4; j += 1) qAligned[j][i] = useQ[j];
        maxIdxArr[i] = rec.m;
        mPacked[i] = rec.m | (useQ[rec.m] < 0 ? 4 : 0);
      }

      const qMode = nF64 === 0 ? 0 : (nF32 > 0 ? 1 : 2);
      symW.u8(qMode);
      if (qMode === 1) encodeCompactU8(f32Ok, symW);
      if (qMode !== 2) encodeCompactU8(Uint8Array.from(invAdjArr), symW);
      encodeCompactU8(hemiFlip, symW);
      encodeCompactU8(mPacked, symW);

      const nBlocks = Math.ceil(n / KSVX_BIN_BLOCK_SIZE);
      const blkOrders = new Uint8Array(nBlocks);
      for (let b = 0; b < nBlocks; b += 1) {
        const blk = b * KSVX_BIN_BLOCK_SIZE;
        const end = Math.min(n, blk + KSVX_BIN_BLOCK_SIZE);
        let bestOrder = 4;
        let bestCost = Infinity;
        for (let oi = 0; oi < 3; oi += 1) {
          const ord = oi + 2; // 2, 3, 4
          let cost = 0;
          for (let i = blk; i < end; i += 1) {
            const m = maxIdxArr[i];
            for (let j = 0; j < 4; j += 1) {
              if (j === m) continue;
              if (f32Ok[i]) {
                const p = predPolyF32(qAligned[j], i, ord);
                const d = (f32ToOrd(qAligned[j][i]) - f32ToOrd(p)) | 0;
                cost += bitlen32((d < 0 ? -d : d) >>> 0);
              } else {
                const p = predPolyF64(qAligned[j], i, ord);
                cost += bitlen64(f64DiffPair(f64ToOrd(qAligned[j][i]), f64ToOrd(p)).mag);
              }
            }
          }
          if (cost < bestCost) {
            bestCost = cost;
            bestOrder = ord;
          }
        }
        blkOrders[b] = bestOrder;
      }
      symW.bytes(blkOrders);

      const res32 = [new Int32Array(nF32), new Int32Array(nF32), new Int32Array(nF32), new Int32Array(nF32)];
      const res64 = [new Array(nF64), new Array(nF64), new Array(nF64), new Array(nF64)];
      let idx32 = 0;
      let idx64 = 0;
      for (let i = 0; i < n; i += 1) {
        const ord = blkOrders[(i / KSVX_BIN_BLOCK_SIZE) | 0];
        const m = maxIdxArr[i];
        const sgn = (mPacked[i] & 4) ? -1.0 : 1.0;
        if (f32Ok[i]) {
          let sumSq = 0.0;
          for (let slot = 0; slot < 3; slot += 1) {
            const j = slot >= m ? slot + 1 : slot;
            const p = predPolyF32(qAligned[j], i, ord);
            res32[slot][idx32] = (f32ToOrd(qAligned[j][i]) - f32ToOrd(p)) | 0;
            const v = qAligned[j][i];
            sumSq += v * v;
          }
          const recon = Math.fround(sgn * Math.sqrt(Math.max(0.0, 1.0 - sumSq)));
          res32[3][idx32] = (f32ToOrd(qAligned[m][i]) - f32ToOrd(recon)) | 0;
          idx32 += 1;
        } else {
          let sumSq = 0.0;
          for (let slot = 0; slot < 3; slot += 1) {
            const j = slot >= m ? slot + 1 : slot;
            const p = predPolyF64(qAligned[j], i, ord);
            res64[slot][idx64] = f64DiffPair(f64ToOrd(qAligned[j][i]), f64ToOrd(p));
            const v = qAligned[j][i];
            sumSq += v * v;
          }
          const recon = sgn * Math.sqrt(Math.max(0.0, 1.0 - sumSq));
          res64[3][idx64] = f64DiffPair(f64ToOrd(qAligned[m][i]), f64ToOrd(recon));
          idx64 += 1;
        }
      }
      if (nF32 > 0) {
        for (let s = 0; s < 4; s += 1) encodeSigned32Column(res32[s], symW, tailW);
      }
      if (nF64 > 0) {
        for (let s = 0; s < 4; s += 1) encodeSigned64Column(res64[s], symW, tailW);
      }
    }

    // 5. Velocity (vx, vy, vz: cols 8..10)
    const velArrs = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
    const velIsF32 = [true, true, true];
    for (let j = 0; j < 3; j += 1) {
      for (let i = 0; i < n; i += 1) {
        const v = frames[i][8 + j];
        velArrs[j][i] = v;
        if (Math.fround(v) !== v) velIsF32[j] = false;
      }
    }
    for (let j = 0; j < 3; j += 1) {
      const isF32 = velIsF32[j];
      symW.u8(isF32 ? 1 : 0);
      const a = velArrs[j];
      const nBlocks = Math.ceil(n / KSVX_BIN_BLOCK_SIZE);
      const blkPids = new Uint8Array(nBlocks);
      const cands = j === 2 ? [2, 3, 4, 5] : [2, 3, 4];
      const res32 = isF32 ? new Int32Array(n) : null;
      const res64 = isF32 ? null : new Array(n);

      for (let b = 0; b < nBlocks; b += 1) {
        const blk = b * KSVX_BIN_BLOCK_SIZE;
        const end = Math.min(n, blk + KSVX_BIN_BLOCK_SIZE);
        let bestPid = 3;
        let bestCost = Infinity;
        for (let ci = 0; ci < cands.length; ci += 1) {
          const pid = cands[ci];
          let cost = 0;
          for (let i = blk; i < end; i += 1) {
            const p = evalVelPred(a, i, pid, j, isF32, stateBytes, tArr);
            if (isF32) {
              const d = (f32ToOrd(a[i]) - f32ToOrd(p)) | 0;
              cost += bitlen32((d < 0 ? -d : d) >>> 0);
            } else {
              cost += bitlen64(f64DiffPair(f64ToOrd(a[i]), f64ToOrd(p)).mag);
            }
          }
          if (cost < bestCost) {
            bestCost = cost;
            bestPid = pid;
          }
        }
        blkPids[b] = bestPid;
        for (let i = blk; i < end; i += 1) {
          const p = evalVelPred(a, i, bestPid, j, isF32, stateBytes, tArr);
          if (isF32) res32[i] = (f32ToOrd(a[i]) - f32ToOrd(p)) | 0;
          else res64[i] = f64DiffPair(f64ToOrd(a[i]), f64ToOrd(p));
        }
      }
      symW.bytes(blkPids);
      if (isF32) encodeSigned32Column(res32, symW, tailW);
      else encodeSigned64Column(res64, symW, tailW);
    }

    // 6. Position (x, y, z: cols 1..3) — velocity-coupled SubstepQuad / Trap / AM3 / Poly3
    for (let j = 0; j < 3; j += 1) {
      const a = new Float64Array(n);
      let isF32 = true;
      for (let i = 0; i < n; i += 1) {
        const v = frames[i][1 + j];
        a[i] = v;
        if (Math.fround(v) !== v) isF32 = false;
      }
      symW.u8(isF32 ? 1 : 0);
      const va = velArrs[j];
      const nBlocks = Math.ceil(n / KSVX_BIN_BLOCK_SIZE);
      const blkPids = new Uint8Array(nBlocks);
      const res32 = isF32 ? new Int32Array(n) : null;
      const res64 = isF32 ? null : new Array(n);

      for (let b = 0; b < nBlocks; b += 1) {
        const blk = b * KSVX_BIN_BLOCK_SIZE;
        const end = Math.min(n, blk + KSVX_BIN_BLOCK_SIZE);
        let bestPid = 0;
        let bestCost = Infinity;
        for (let pid = 0; pid < 4; pid += 1) {
          let cost = 0;
          for (let i = blk; i < end; i += 1) {
            const p = evalPosPred(a, va, i, pid, isF32, tArr);
            if (isF32) {
              const d = (f32ToOrd(a[i]) - f32ToOrd(p)) | 0;
              cost += bitlen32((d < 0 ? -d : d) >>> 0);
            } else {
              cost += bitlen64(f64DiffPair(f64ToOrd(a[i]), f64ToOrd(p)).mag);
            }
          }
          if (cost < bestCost) {
            bestCost = cost;
            bestPid = pid;
          }
        }
        blkPids[b] = bestPid;
        for (let i = blk; i < end; i += 1) {
          const p = evalPosPred(a, va, i, bestPid, isF32, tArr);
          if (isF32) res32[i] = (f32ToOrd(a[i]) - f32ToOrd(p)) | 0;
          else res64[i] = f64DiffPair(f64ToOrd(a[i]), f64ToOrd(p));
        }
      }
      symW.bytes(blkPids);
      if (isF32) encodeSigned32Column(res32, symW, tailW);
      else encodeSigned64Column(res64, symW, tailW);
    }

    // 7. speedKmh (col 11) — algebraic |v| * 3.6 coupling
    {
      let allF32Mul36 = true;
      for (let i = 0; i < n; i += 1) {
        const s = frames[i][11];
        if (Math.fround(s / 3.6) * 3.6 !== s) {
          allF32Mul36 = false;
          break;
        }
      }
      symW.u8(allF32Mul36 ? 1 : 0);
      if (allF32Mul36) {
        const res32 = new Int32Array(n);
        for (let i = 0; i < n; i += 1) {
          const vx = Math.fround(velArrs[0][i]);
          const vy = Math.fround(velArrs[1][i]);
          const vz = Math.fround(velArrs[2][i]);
          const sumSq = Math.fround(Math.fround(Math.fround(vx * vx) + Math.fround(vy * vy)) + Math.fround(vz * vz));
          const pred = Math.fround(Math.sqrt(sumSq));
          const actual = Math.fround(frames[i][11] / 3.6);
          res32[i] = (f32ToOrd(actual) - f32ToOrd(pred)) | 0;
        }
        encodeSigned32Column(res32, symW, tailW);
      } else {
        const res64 = new Array(n);
        for (let i = 0; i < n; i += 1) {
          const vx = velArrs[0][i];
          const vy = velArrs[1][i];
          const vz = velArrs[2][i];
          const pred = Math.sqrt(((vx * vx + vy * vy) + vz * vz)) * 3.6;
          res64[i] = f64DiffPair(f64ToOrd(frames[i][11]), f64ToOrd(pred));
        }
        encodeSigned64Column(res64, symW, tailW);
      }
    }

    // 8. driftGauge (col 13) — f32 base + trailing-zero-trimmed f64 fix
    {
      const f32Base = new Float32Array(n);
      const fixIndices = [];
      for (let i = 0; i < n; i += 1) {
        const v = frames[i][13];
        const rawF = Math.fround(v);
        const f = Number.isFinite(rawF) ? rawF : 0;
        f32Base[i] = f;
        if (f !== v) fixIndices.push(i);
      }
      symW.u8(fixIndices.length > 0 ? 1 : 0);
      const nBlocks = Math.ceil(n / KSVX_BIN_BLOCK_SIZE);
      const blkPids = new Uint8Array(nBlocks);
      const res32 = new Int32Array(n);
      for (let b = 0; b < nBlocks; b += 1) {
        const blk = b * KSVX_BIN_BLOCK_SIZE;
        const end = Math.min(n, blk + KSVX_BIN_BLOCK_SIZE);
        let bestPid = 3;
        let bestCost = Infinity;
        for (let pid = 1; pid <= 3; pid += 1) {
          let cost = 0;
          for (let i = blk; i < end; i += 1) {
            const p = evalDriftPredF32(f32Base, i, pid);
            const d = (f32ToOrd(f32Base[i]) - f32ToOrd(p)) | 0;
            cost += bitlen32((d < 0 ? -d : d) >>> 0);
          }
          if (cost < bestCost) {
            bestCost = cost;
            bestPid = pid;
          }
        }
        blkPids[b] = bestPid;
        for (let i = blk; i < end; i += 1) {
          const p = evalDriftPredF32(f32Base, i, bestPid);
          res32[i] = (f32ToOrd(f32Base[i]) - f32ToOrd(p)) | 0;
        }
      }
      symW.bytes(blkPids);
      encodeSigned32Column(res32, symW, tailW);

      if (fixIndices.length > 0) {
        symW.uvar(fixIndices.length);
        let lastIdx = 0;
        for (let k = 0; k < fixIndices.length; k += 1) {
          const idx = fixIndices[k];
          symW.uvar(idx - lastIdx);
          lastIdx = idx;
          const pair = f64DiffPair(f64ToOrd(frames[idx][13]), f64ToOrd(f32Base[idx]));
          const tz = ctz64(pair.mag);
          const trimmed = pair.mag >> BigInt(tz);
          symW.u8((pair.sgn << 7) | (tz & 0x3f));
          symW.uvar64(trimmed >> 1n);
        }
      }
    }

    // 9. exceedGauge (col 18)
    {
      const a = new Float64Array(n);
      let isF32 = true;
      for (let i = 0; i < n; i += 1) {
        a[i] = frames[i][18];
        if (Math.fround(a[i]) !== a[i]) isF32 = false;
      }
      symW.u8(isF32 ? 1 : 0);
      if (isF32) {
        const res32 = new Int32Array(n);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF32(a, i, 2);
          res32[i] = (f32ToOrd(a[i]) - f32ToOrd(p)) | 0;
        }
        encodeSigned32Column(res32, symW, tailW);
      } else {
        const res64 = new Array(n);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF64(a, i, 2);
          res64[i] = f64DiffPair(f64ToOrd(a[i]), f64ToOrd(p));
        }
        encodeSigned64Column(res64, symW, tailW);
      }
    }

    // 10. Optional WebClient car.meta.webFrames: [steerAngle, flags, reserved]
    if (car.meta && isColumnarWebFrames(car.meta.webFrames, n)) {
      const wf = car.meta.webFrames;
      const gaugeCap = resolveStrictGaugeCap(car.meta);
      const steerInt = new Int32Array(n);
      const flagsXor = new Int32Array(n);
      const resXor = new Int32Array(n);
      let steerScaledOk = true;
      for (let i = 0; i < n; i += 1) {
        const sa = wf[i][0];
        const si = roundHalfAway(sa * 1e6);
        if (!Number.isFinite(sa) || Math.abs(si) > 0x3fffffff || (si === 0 ? 0 : si / 1e6) !== sa) {
          steerScaledOk = false;
        } else {
          steerInt[i] = si | 0;
        }
        flagsXor[i] = (wf[i][1] ^ reconstructExpectedWebFlags(masks[i], stateBytes[i])) & 0xffff;
        resXor[i] = (wf[i][2] ^ reconstructExpectedWebReserved(frames[i][13], stateBytes[i], gaugeCap)) & 0xffff;
      }
      symW.u8(steerScaledOk ? 1 : 0);
      if (steerScaledOk) {
        const steerRes = new Int32Array(n);
        for (let i = 0; i < n; i += 1) {
          const pred = i === 0 ? 0 : (i === 1 ? steerInt[0] : ((2 * steerInt[i - 1] - steerInt[i - 2]) | 0));
          steerRes[i] = (steerInt[i] - pred) | 0;
        }
        encodeSigned32Column(steerRes, symW, tailW);
      } else {
        for (let i = 0; i < n; i += 1) symW.f64(wf[i][0]);
      }
      encodeSparseInt(flagsXor, symW);
      encodeSparseInt(resXor, symW);
    }

    // 11. Optional ksvx/v1.1 car.frameEvents & car.inputLog
    if (Array.isArray(car.frameEvents)) {
      encodeFrameEventsStream(car.frameEvents, symW);
    }
    if (car.inputLog && typeof car.inputLog === "object") {
      const il = car.inputLog;
      const sameAsFrames = il.masks.length === n - 1 && il.masks.every((m, idx) => m === masks[idx + 1]);
      symW.u8(sameAsFrames ? 1 : 0);
      if (!sameAsFrames) {
        encodeCompactU8(Uint8Array.from(il.masks), symW);
      }
      if (Array.isArray(il.dtMs)) {
        let allInt = true;
        for (let i = 0; i < il.dtMs.length; i += 1) {
          if (!Number.isInteger(il.dtMs[i]) || il.dtMs[i] > 0x7fffffff) {
            allInt = false;
            break;
          }
        }
        symW.u8(allInt ? 1 : 0);
        if (allInt) {
          encodeSparseInt(Int32Array.from(il.dtMs), symW);
        } else {
          for (let i = 0; i < il.dtMs.length; i += 1) symW.f64(il.dtMs[i]);
        }
      }
      if (Array.isArray(il.frameEvents)) {
        encodeFrameEventsStream(il.frameEvents, symW);
      }
    }
  }

  const structRaw = symW.finish();
  const tailBuf = tailW.finish();
  const checksum = crc32Bytes(structRaw, tailBuf);
  const useDeflate = Boolean(compress);
  const rawLevel = Number(level);
  const clampedLevel = Number.isFinite(rawLevel) ? Math.max(0, Math.min(9, Math.trunc(rawLevel))) : 6;
  const structPayload = useDeflate
    ? deflateSync(structRaw, { level: clampedLevel })
    : structRaw;

  const out = new Uint8Array(KSVX_BIN_HEADER_BYTES + structPayload.length + tailBuf.length);
  const dv = new DataView(out.buffer);
  out[0] = 0x4b; // 'K'
  out[1] = 0x58; // 'X'
  out[2] = 0x42; // 'B'
  out[3] = 0x31; // '1'
  dv.setUint16(4, KSVX_BIN_VERSION, true);
  dv.setUint16(6, useDeflate ? KSVX_BIN_FLAG_DEFLATE : 0, true);
  dv.setUint32(8, structRaw.length >>> 0, true);
  dv.setUint32(12, structPayload.length >>> 0, true);
  dv.setUint32(16, tailBuf.length >>> 0, true);
  dv.setUint32(20, checksum >>> 0, true);
  dv.setUint32(24, 0, true);
  out.set(structPayload, KSVX_BIN_HEADER_BYTES);
  out.set(tailBuf, KSVX_BIN_HEADER_BYTES + structPayload.length);
  return out;
}

/**
 * Decode and strictly verify a `KXB1` binary `.ksvx` payload.
 * Returns `{ ok, doc, errors, warnings, meta }` (fail-closed on any corruption).
 */
export function decodeKsvxBinary(input) {
  const bytes = toUint8Array(input);
  if (!bytes || bytes.byteLength < KSVX_BIN_HEADER_BYTES) {
    return {
      ok: false,
      doc: null,
      errors: [`KXB1 payload too short (${bytes ? bytes.byteLength : 0} bytes)`],
      warnings: [],
      meta: null,
    };
  }
  if (bytes.byteLength > KSVX_LIMITS.maxFileBytes) {
    return {
      ok: false,
      doc: null,
      errors: [`KXB1 payload exceeds maximum allowed size (${KSVX_LIMITS.maxFileBytes} bytes)`],
      warnings: [],
      meta: null,
    };
  }
  if (!isKsvxBinaryBytes(bytes)) {
    return { ok: false, doc: null, errors: ["Invalid KXB1 magic header"], warnings: [], meta: null };
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4, true);
  const flags = dv.getUint16(6, true);
  const structRawLen = dv.getUint32(8, true);
  const structCompLen = dv.getUint32(12, true);
  const tailLen = dv.getUint32(16, true);
  const expectedCrc32 = dv.getUint32(20, true);
  const reserved = dv.getUint32(24, true);

  if (version !== KSVX_BIN_VERSION) {
    return { ok: false, doc: null, errors: [`Unsupported KXB1 version ${version}`], warnings: [], meta: null };
  }
  if ((flags & ~KSVX_BIN_FLAG_DEFLATE) !== 0 || reserved !== 0) {
    return {
      ok: false,
      doc: null,
      errors: [`Unsupported KXB1 flags/reserved (flags=0x${flags.toString(16)}, reserved=0x${reserved.toString(16)})`],
      warnings: [],
      meta: null,
    };
  }
  if (structRawLen > KSVX_BIN_MAX_STRUCT_BYTES || tailLen > KSVX_BIN_MAX_TAIL_BYTES) {
    return { ok: false, doc: null, errors: ["KXB1 uncompressed section exceeds safety cap"], warnings: [], meta: null };
  }
  if (KSVX_BIN_HEADER_BYTES + structCompLen + tailLen !== bytes.byteLength) {
    return {
      ok: false,
      doc: null,
      errors: [
        `KXB1 length mismatch: header declares ${KSVX_BIN_HEADER_BYTES + structCompLen + tailLen} bytes, got ${bytes.byteLength}`,
      ],
      warnings: [],
      meta: null,
    };
  }

  const structComp = bytes.subarray(KSVX_BIN_HEADER_BYTES, KSVX_BIN_HEADER_BYTES + structCompLen);
  const tailBuf = bytes.subarray(KSVX_BIN_HEADER_BYTES + structCompLen);
  let structRaw;
  if (flags & KSVX_BIN_FLAG_DEFLATE) {
    try {
      structRaw = safeInflateRawExact(structComp, structRawLen);
    } catch (err) {
      return {
        ok: false,
        doc: null,
        errors: [`KXB1 inflate failed: ${err && err.message ? err.message : err}`],
        warnings: [],
        meta: null,
      };
    }
  } else {
    if (structCompLen !== structRawLen) {
      return { ok: false, doc: null, errors: ["KXB1 uncompressed structCompLen != structRawLen"], warnings: [], meta: null };
    }
    structRaw = structComp;
  }

  const actualCrc32 = crc32Bytes(structRaw, tailBuf);
  if (actualCrc32 !== expectedCrc32) {
    return {
      ok: false,
      doc: null,
      errors: [
        `KXB1 CRC-32 mismatch (0x${actualCrc32.toString(16)} != 0x${expectedCrc32.toString(16)})`,
      ],
      warnings: [],
      meta: null,
    };
  }

  try {
    const symR = new ByteReader(structRaw);
    const tailR = new BitReader(tailBuf);

    const hLen = symR.uvar();
    const headerJson = new TextDecoder("utf-8").decode(symR.bytes(hLen));
    const doc = JSON.parse(headerJson);
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.cars)) {
      return { ok: false, doc: null, errors: ["KXB1 header missing cars[]"], warnings: [], meta: null };
    }
    if (doc.cars.length === 0 || doc.cars.length > KSVX_LIMITS.maxCars) {
      return { ok: false, doc: null, errors: [`KXB1 invalid car count ${doc.cars.length}`], warnings: [], meta: null };
    }
    doc.frameFields = [...KSVX_FRAME_FIELDS];

    for (let cIdx = 0; cIdx < doc.cars.length; cIdx += 1) {
      const car = doc.cars[cIdx];
      if (!car || typeof car !== "object" || Array.isArray(car)) {
        throw new Error(`KXB1 cars[${cIdx}] must be a plain object`);
      }
      const rawFrames = car._kxbFrames;
      if (!Number.isInteger(rawFrames) || rawFrames <= 0 || rawFrames > KSVX_LIMITS.maxFramesPerCar) {
        throw new Error(`KXB1 invalid frame count ${rawFrames} for car ${cIdx}`);
      }
      const n = rawFrames;
      const hasCarEvents = Boolean(car._kxbCarEvents);
      const hasInputLog = Boolean(car._kxbInputLog);
      const rawIlLen = car._kxbInputLogLen;
      const hasIlDt = Boolean(car._kxbInputLogDt);
      const hasIlEvents = Boolean(car._kxbInputLogEvents);
      const hasWebFrames = Boolean(car._kxbWebFrames);
      delete car._kxbFrames;
      delete car._kxbCarEvents;
      delete car._kxbInputLog;
      delete car._kxbInputLogLen;
      delete car._kxbInputLogDt;
      delete car._kxbInputLogEvents;
      delete car._kxbWebFrames;

      // 1. tMs
      const tArr = new Float64Array(n);
      const tMode = symR.u8();
      if (tMode === 0 || tMode === 1) {
        const t0 = symR.f64();
        const dt0 = symR.f64();
        for (let i = 0; i < n; i += 1) {
          const v = t0 + i * dt0;
          if (tMode === 1) {
            if (!Number.isFinite(v) || Math.abs(v) >= 1e11) {
              throw new Error(`KXB1 tMs round4 overflow at frame ${i}`);
            }
            tArr[i] = roundHalfAway(v * 1e4) / 1e4;
          } else {
            tArr[i] = v;
          }
        }
      } else if (tMode === 2) {
        tArr[0] = symR.uvar();
        if (n > 1) tArr[1] = tArr[0] + symR.svar();
        for (let i = 2; i < n; i += 1) {
          tArr[i] = tArr[i - 1] + (tArr[i - 1] - tArr[i - 2]) + symR.svar();
        }
      } else if (tMode === 3) {
        const pairs = decodeSigned64Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF64(tArr, i, 2);
          tArr[i] = ordToF64(f64ApplyPair(f64ToOrd(p), pairs[i]));
        }
      } else {
        throw new Error(`KXB1 unsupported tMs mode ${tMode}`);
      }

      // 2. Discrete
      const masks = decodeCompactU8(symR, n);
      const stateBytes = decodeCompactU8(symR, n);
      const ovCnt = symR.uvar();
      if (ovCnt > n) {
        throw new Error(`KXB1 nitroOverflow count ${ovCnt} exceeds frame count ${n}`);
      }
      const nitroOvMap = new Map();
      for (let k = 0; k < ovCnt; k += 1) {
        const idx = symR.uvar();
        if (idx >= n) throw new Error(`KXB1 nitroOverflow index ${idx} >= ${n}`);
        nitroOvMap.set(idx, symR.f64());
      }
      const laps = decodeSparseInt(symR, n);

      // 3. lapProgress
      const lapProg = new Float64Array(n);
      const lpMode = symR.u8();
      if (lpMode === 0) {
        const N = symR.uvar();
        if (N === 0) throw new Error("KXB1 lapProgress denominator N=0");
        const ks = decodeSparseInt(symR, n);
        for (let i = 0; i < n; i += 1) lapProg[i] = ks[i] / N;
      } else if (lpMode === 1) {
        let cur = symR.f64();
        const cnt = symR.uvar();
        let idx = 0;
        for (let k = 0; k < cnt; k += 1) {
          const step = symR.uvar();
          if (step === 0 || idx + step >= n) throw new Error("KXB1 lapProgress sparse index out of bounds");
          const nextIdx = idx + step;
          lapProg.fill(cur, idx, nextIdx);
          cur = symR.f64();
          idx = nextIdx;
        }
        lapProg.fill(cur, idx, n);
      } else if (lpMode === 2) {
        const pairs = decodeSigned64Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF64(lapProg, i, 2);
          lapProg[i] = ordToF64(f64ApplyPair(f64ToOrd(p), pairs[i]));
        }
      } else {
        throw new Error(`KXB1 unsupported lapProgress mode ${lpMode}`);
      }

      // 4. Quaternion
      const qMode = symR.u8();
      let f32Ok;
      let nF32 = 0;
      let nF64 = 0;
      if (qMode === 0) {
        f32Ok = new Uint8Array(n).fill(1);
        nF32 = n;
      } else if (qMode === 2) {
        f32Ok = new Uint8Array(n);
        nF64 = n;
      } else if (qMode === 1) {
        f32Ok = decodeCompactU8(symR, n);
        for (let i = 0; i < n; i += 1) {
          if (f32Ok[i] > 1) throw new Error(`KXB1 invalid f32Ok flag ${f32Ok[i]} at ${i}`);
          if (f32Ok[i]) nF32 += 1;
          else nF64 += 1;
        }
      } else {
        throw new Error(`KXB1 unsupported quaternion mode ${qMode}`);
      }
      const invAdjRaw = qMode !== 2 ? decodeCompactU8(symR, nF32) : null;
      if (invAdjRaw) {
        for (let i = 0; i < nF32; i += 1) {
          if (invAdjRaw[i] > 4 && invAdjRaw[i] !== TAG_QUAT_RAW_F32) {
            throw new Error(`KXB1 invalid quat invAdj ${invAdjRaw[i]} at ${i}`);
          }
        }
      }
      const hemiFlip = decodeCompactU8(symR, n);
      const mPacked = decodeCompactU8(symR, n);
      for (let i = 0; i < n; i += 1) {
        if (hemiFlip[i] > 1) throw new Error(`KXB1 invalid hemiFlip ${hemiFlip[i]} at ${i}`);
        if (mPacked[i] > 7) throw new Error(`KXB1 invalid quat mPacked ${mPacked[i]} at ${i}`);
      }
      const nBlocks = Math.ceil(n / KSVX_BIN_BLOCK_SIZE);
      const blkOrders = symR.bytes(nBlocks);
      for (let b = 0; b < nBlocks; b += 1) {
        if (blkOrders[b] < 2 || blkOrders[b] > 4) {
          throw new Error(`KXB1 invalid quat predictor order ${blkOrders[b]} at block ${b}`);
        }
      }

      const res32 = nF32 > 0
        ? [
            decodeSigned32Column(nF32, symR, tailR),
            decodeSigned32Column(nF32, symR, tailR),
            decodeSigned32Column(nF32, symR, tailR),
            decodeSigned32Column(nF32, symR, tailR),
          ]
        : null;
      const res64 = nF64 > 0
        ? [
            decodeSigned64Column(nF64, symR, tailR),
            decodeSigned64Column(nF64, symR, tailR),
            decodeSigned64Column(nF64, symR, tailR),
            decodeSigned64Column(nF64, symR, tailR),
          ]
        : null;

      const qAligned = [new Float64Array(n), new Float64Array(n), new Float64Array(n), new Float64Array(n)];
      const qOut = [new Float64Array(n), new Float64Array(n), new Float64Array(n), new Float64Array(n)];
      let idx32 = 0;
      let idx64 = 0;
      for (let i = 0; i < n; i += 1) {
        const ord = blkOrders[(i / KSVX_BIN_BLOCK_SIZE) | 0];
        const m = mPacked[i] & 3;
        const sgn = (mPacked[i] & 4) ? -1.0 : 1.0;
        const signMul = hemiFlip[i] ? -1.0 : 1.0;
        if (f32Ok[i]) {
          let sumSq = 0.0;
          for (let slot = 0; slot < 3; slot += 1) {
            const j = slot >= m ? slot + 1 : slot;
            const p = predPolyF32(qAligned[j], i, ord);
            const v32 = ordToF32((f32ToOrd(p) + res32[slot][idx32]) >>> 0);
            qAligned[j][i] = v32;
            sumSq += v32 * v32;
          }
          const recon = Math.fround(sgn * Math.sqrt(Math.max(0.0, 1.0 - sumSq)));
          qAligned[m][i] = ordToF32((f32ToOrd(recon) + res32[3][idx32]) >>> 0);
          const rawAdj = invAdjRaw[idx32];
          const adj = rawAdj === TAG_QUAT_RAW_F32 ? TAG_QUAT_RAW_F32 : (rawAdj - 2);
          const qn = normQuatPortable(
            [
              qAligned[0][i] * signMul,
              qAligned[1][i] * signMul,
              qAligned[2][i] * signMul,
              qAligned[3][i] * signMul,
            ],
            adj,
          );
          for (let j = 0; j < 4; j += 1) qOut[j][i] = qn[j];
          idx32 += 1;
        } else {
          let sumSq = 0.0;
          for (let slot = 0; slot < 3; slot += 1) {
            const j = slot >= m ? slot + 1 : slot;
            const p = predPolyF64(qAligned[j], i, ord);
            const v = ordToF64(f64ApplyPair(f64ToOrd(p), res64[slot][idx64]));
            qAligned[j][i] = v;
            sumSq += v * v;
          }
          const recon = sgn * Math.sqrt(Math.max(0.0, 1.0 - sumSq));
          qAligned[m][i] = ordToF64(f64ApplyPair(f64ToOrd(recon), res64[3][idx64]));
          for (let j = 0; j < 4; j += 1) qOut[j][i] = qAligned[j][i] * signMul;
          idx64 += 1;
        }
      }

      // 5. Velocity
      const velArrs = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
      for (let j = 0; j < 3; j += 1) {
        const isF32 = symR.boolByte("velocity.isF32");
        const a = velArrs[j];
        const blkPids = symR.bytes(nBlocks);
        const maxVelPid = j === 2 ? 5 : 4;
        for (let b = 0; b < nBlocks; b += 1) {
          if (blkPids[b] < 2 || blkPids[b] > maxVelPid) {
            throw new Error(`KXB1 invalid velocity predictor ${blkPids[b]} for axis ${j}`);
          }
        }
        if (isF32) {
          const r32 = decodeSigned32Column(n, symR, tailR);
          for (let i = 0; i < n; i += 1) {
            const pid = blkPids[(i / KSVX_BIN_BLOCK_SIZE) | 0];
            const p = evalVelPred(a, i, pid, j, true, stateBytes, tArr);
            a[i] = ordToF32((f32ToOrd(p) + r32[i]) >>> 0);
          }
        } else {
          const r64 = decodeSigned64Column(n, symR, tailR);
          for (let i = 0; i < n; i += 1) {
            const pid = blkPids[(i / KSVX_BIN_BLOCK_SIZE) | 0];
            const p = evalVelPred(a, i, pid, j, false, stateBytes, tArr);
            a[i] = ordToF64(f64ApplyPair(f64ToOrd(p), r64[i]));
          }
        }
      }

      // 6. Position
      const posArrs = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
      for (let j = 0; j < 3; j += 1) {
        const isF32 = symR.boolByte("position.isF32");
        const a = posArrs[j];
        const va = velArrs[j];
        const blkPids = symR.bytes(nBlocks);
        for (let b = 0; b < nBlocks; b += 1) {
          if (blkPids[b] > 3) {
            throw new Error(`KXB1 invalid position predictor ${blkPids[b]} for axis ${j}`);
          }
        }
        if (isF32) {
          const r32 = decodeSigned32Column(n, symR, tailR);
          for (let i = 0; i < n; i += 1) {
            const pid = blkPids[(i / KSVX_BIN_BLOCK_SIZE) | 0];
            const p = evalPosPred(a, va, i, pid, true, tArr);
            a[i] = ordToF32((f32ToOrd(p) + r32[i]) >>> 0);
          }
        } else {
          const r64 = decodeSigned64Column(n, symR, tailR);
          for (let i = 0; i < n; i += 1) {
            const pid = blkPids[(i / KSVX_BIN_BLOCK_SIZE) | 0];
            const p = evalPosPred(a, va, i, pid, false, tArr);
            a[i] = ordToF64(f64ApplyPair(f64ToOrd(p), r64[i]));
          }
        }
      }

      // 7. speedKmh
      const speedArr = new Float64Array(n);
      const spdF32Mode = symR.boolByte("speedKmh.f32");
      if (spdF32Mode) {
        const r32 = decodeSigned32Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const vx = Math.fround(velArrs[0][i]);
          const vy = Math.fround(velArrs[1][i]);
          const vz = Math.fround(velArrs[2][i]);
          const sumSq = Math.fround(Math.fround(Math.fround(vx * vx) + Math.fround(vy * vy)) + Math.fround(vz * vz));
          const pred = Math.fround(Math.sqrt(sumSq));
          const actual = ordToF32((f32ToOrd(pred) + r32[i]) >>> 0);
          speedArr[i] = actual * 3.6;
        }
      } else {
        const r64 = decodeSigned64Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const vx = velArrs[0][i];
          const vy = velArrs[1][i];
          const vz = velArrs[2][i];
          const pred = Math.sqrt(((vx * vx + vy * vy) + vz * vz)) * 3.6;
          speedArr[i] = ordToF64(f64ApplyPair(f64ToOrd(pred), r64[i]));
        }
      }

      // 8. driftGauge
      const dgArr = new Float64Array(n);
      const anyDgFix = symR.boolByte("driftGauge.anyFix");
      const dgPids = symR.bytes(nBlocks);
      for (let b = 0; b < nBlocks; b += 1) {
        if (dgPids[b] < 1 || dgPids[b] > 3) {
          throw new Error(`KXB1 invalid driftGauge predictor ${dgPids[b]} at block ${b}`);
        }
      }
      const dgRes32 = decodeSigned32Column(n, symR, tailR);
      const f32Base = new Float32Array(n);
      for (let i = 0; i < n; i += 1) {
        const pid = dgPids[(i / KSVX_BIN_BLOCK_SIZE) | 0];
        const p = evalDriftPredF32(f32Base, i, pid);
        f32Base[i] = ordToF32((f32ToOrd(p) + dgRes32[i]) >>> 0);
        dgArr[i] = f32Base[i];
      }
      if (anyDgFix) {
        const fixCnt = symR.uvar();
        if (fixCnt > n) throw new Error(`KXB1 driftGauge fixCnt ${fixCnt} > ${n}`);
        let idx = 0;
        for (let k = 0; k < fixCnt; k += 1) {
          const step = symR.uvar();
          if (k > 0 && step === 0) throw new Error("KXB1 non-monotonic driftGauge fix index");
          idx += step;
          if (idx >= n) throw new Error(`KXB1 driftGauge fix index ${idx} >= ${n}`);
          const tag = symR.u8();
          if ((tag & 0x40) !== 0) {
            throw new Error(`KXB1 reserved bit set in driftGauge fix tag 0x${tag.toString(16)}`);
          }
          const sgn = (tag >> 7) & 1;
          const tz = tag & 0x3f;
          const hi = symR.uvar64();
          const mag = ((hi << 1n) | 1n) << BigInt(tz);
          dgArr[idx] = ordToF64(f64ApplyPair(f64ToOrd(f32Base[idx]), { sgn, mag }));
        }
      }

      // 9. exceedGauge
      const exArr = new Float64Array(n);
      const exF32 = symR.boolByte("exceedGauge.isF32");
      if (exF32) {
        const r32 = decodeSigned32Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF32(exArr, i, 2);
          exArr[i] = ordToF32((f32ToOrd(p) + r32[i]) >>> 0);
        }
      } else {
        const r64 = decodeSigned64Column(n, symR, tailR);
        for (let i = 0; i < n; i += 1) {
          const p = predPolyF64(exArr, i, 2);
          exArr[i] = ordToF64(f64ApplyPair(f64ToOrd(p), r64[i]));
        }
      }

      // Assemble canonical 24-column frames
      const frames = new Array(n);
      for (let i = 0; i < n; i += 1) {
        const sb = stateBytes[i];
        const nz = (v) => (v === 0 ? 0 : v);
        frames[i] = [
          nz(tArr[i]),
          nz(posArrs[0][i]),
          nz(posArrs[1][i]),
          nz(posArrs[2][i]),
          nz(qOut[0][i]),
          nz(qOut[1][i]),
          nz(qOut[2][i]),
          nz(qOut[3][i]),
          nz(velArrs[0][i]),
          nz(velArrs[1][i]),
          nz(velArrs[2][i]),
          nz(speedArr[i]),
          masks[i],
          nz(dgArr[i]),
          nitroOvMap.has(i) ? nitroOvMap.get(i) : (sb & 3),
          (sb >> 2) & 1,
          (sb >> 3) & 1,
          (sb >> 4) & 1,
          nz(exArr[i]),
          (sb >> 5) & 1,
          (sb >> 6) & 1,
          (sb >> 7) & 1,
          laps[i],
          nz(lapProg[i]),
        ];
      }
      car.frames = frames;

      // 10. Optional webFrames
      if (hasWebFrames) {
        const gaugeCap = resolveStrictGaugeCap(car.meta);
        const steerScaled = symR.boolByte("webFrames.steerScaled");
        const steerVals = new Float64Array(n);
        if (steerScaled) {
          const sRes = decodeSigned32Column(n, symR, tailR);
          const sInt = new Int32Array(n);
          for (let i = 0; i < n; i += 1) {
            const pred = i === 0 ? 0 : (i === 1 ? sInt[0] : ((2 * sInt[i - 1] - sInt[i - 2]) | 0));
            sInt[i] = (pred + sRes[i]) | 0;
            steerVals[i] = sInt[i] === 0 ? 0 : sInt[i] / 1e6;
          }
        } else {
          for (let i = 0; i < n; i += 1) {
            const v = symR.f64();
            if (!Number.isFinite(v)) throw new Error(`KXB1 non-finite webFrames steerAngle at ${i}`);
            steerVals[i] = v;
          }
        }
        const flagsXor = decodeSparseInt(symR, n);
        const resXor = decodeSparseInt(symR, n);
        const wf = new Array(n);
        for (let i = 0; i < n; i += 1) {
          const ef = reconstructExpectedWebFlags(masks[i], stateBytes[i]);
          const er = reconstructExpectedWebReserved(frames[i][13], stateBytes[i], gaugeCap);
          wf[i] = [
            steerVals[i] === 0 ? 0 : steerVals[i],
            (ef ^ flagsXor[i]) & 0xffff,
            (er ^ resXor[i]) & 0xffff,
          ];
        }
        if (!car.meta || typeof car.meta !== "object") car.meta = {};
        car.meta.webFrames = wf;
      }

      // 11. Optional frameEvents / inputLog
      if (hasCarEvents) {
        car.frameEvents = decodeFrameEventsStream(symR);
      }
      if (hasInputLog) {
        if (!car.inputLog || typeof car.inputLog !== "object" || Array.isArray(car.inputLog)) {
          throw new Error(`KXB1 cars[${cIdx}].inputLog must be an object`);
        }
        if (!Number.isInteger(rawIlLen) || rawIlLen < 0 || rawIlLen > KSVX_LIMITS.maxFramesPerCar) {
          throw new Error(`KXB1 invalid inputLog length ${rawIlLen}`);
        }
        const ilLen = rawIlLen;
        const same = symR.boolByte("inputLog.sameAsFrames");
        if (same) {
          if (ilLen !== n - 1) {
            throw new Error(`KXB1 inputLog sameAsFrames length mismatch (${ilLen} != ${n - 1})`);
          }
          car.inputLog.masks = Array.from(masks.subarray(1));
        } else {
          car.inputLog.masks = Array.from(decodeCompactU8(symR, ilLen));
        }
        if (hasIlDt) {
          const allInt = symR.boolByte("inputLog.dtAllInt");
          if (allInt) {
            car.inputLog.dtMs = Array.from(decodeSparseInt(symR, ilLen));
          } else {
            const dts = new Array(ilLen);
            for (let i = 0; i < ilLen; i += 1) dts[i] = symR.f64();
            car.inputLog.dtMs = dts;
          }
        }
        if (hasIlEvents) {
          car.inputLog.frameEvents = decodeFrameEventsStream(symR);
        }
      }
    }

    if (symR.pos !== structRaw.length) {
      return {
        ok: false,
        doc: null,
        errors: [`KXB1 trailing unread bytes in struct stream (${structRaw.length - symR.pos} bytes)`],
        warnings: [],
        meta: null,
      };
    }
    tailR.assertFullyConsumed("tail");

    const checked = validateKsvxDoc(doc);
    return {
      ok: checked.ok,
      doc: checked.normalized,
      errors: checked.errors,
      warnings: checked.warnings,
      meta: {
        version,
        flags,
        structRawLen,
        structCompLen,
        tailLen,
        crc32: expectedCrc32,
      },
    };
  } catch (err) {
    return {
      ok: false,
      doc: null,
      errors: [err && err.message ? err.message : String(err)],
      warnings: [],
      meta: null,
    };
  }
}

/**
 * Universal `.ksvx` parser accepting `KXB1` binary bytes (`Uint8Array` / `ArrayBuffer`),
 * UTF-8 JSON bytes, or UTF-8 JSON strings. Auto-detects container format via `"KXB1"` magic.
 */
export function parseKsvxBytes(input) {
  if (typeof input === "string") {
    const res = parseKsvxText(input);
    return { ...res, encoding: "json" };
  }
  const bytes = toUint8Array(input);
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, doc: null, encoding: null, errors: ["Empty .ksvx payload"], warnings: [] };
  }
  if (isKsvxBinaryBytes(bytes)) {
    const res = decodeKsvxBinary(bytes);
    return { ...res, encoding: "kxb1" };
  }
  if (bytes.byteLength > KSVX_LIMITS.maxFileBytes) {
    return {
      ok: false,
      doc: null,
      encoding: "json",
      errors: [`.ksvx file exceeds maximum allowed size (${KSVX_LIMITS.maxFileBytes} bytes)`],
      warnings: [],
    };
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  const res = parseKsvxText(text);
  return { ...res, encoding: "json" };
}
