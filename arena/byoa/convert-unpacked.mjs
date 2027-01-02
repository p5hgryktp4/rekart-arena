#!/usr/bin/env node
/*
 * ReKart Arena — Zero-Key, Zero-Commercial-Asset Unpacked Geometry Converter
 *
 * Converts a user's locally unpacked (already-decrypted) track & kart directory
 * into the canonical physics-only ReKart Arena BYOA intermediate AssetPack layout
 * (`tracks/<id>.ktkz`, `tracks/obs_<id>.obsz`, `tracks.json`, `track-start.json`,
 * `track-properties.json`, `track-surfaces.json`, `karts/<id>.json`).
 *
 * Compliance & security invariants:
 *   - Ships ZERO proprietary archive decryption keys or archive unpackers.
 *   - Ships ZERO commercial assets, textures, audio, or parameter tables.
 *   - Uses exact IEEE-754 float32 (`Math.fround`) matrix/vertex math so converted
 *     `KTRK v2` geometry achieves bit-exact 0-ULP parity when verified against
 *     `official-hashes.json` (which hashes decompressed canonical geometry).
 *   - Zero external npm dependencies; Node.js built-ins only.
 *
 * Supported unpacked input layouts inside `--in <dir>`:
 *   1. Binary `.1s` 3D scene files (full physics + sidecar extraction):
 *        - `<in>/track/<id>/track.1s`
 *        - `<in>/track_/<id>/track.1s`
 *        - `<in>/track_<id>/track.1s`
 *        - `<in>/tracks/<id>/track.1s` or `<in>/<id>/track.1s`
 *   2. Raw uncompressed `KTRK` geometry files: `<in>/tracks/<id>.ktrk`
 *   3. Open JSON triangle-mesh files: `<in>/tracks/<id>.json`
 *        `{ meshes: [{ name, collidable, vertices: [[x,y,z,u?,v?]], indices: [...] }] }`
 *   4. Unpacked kart physics & collision geometry:
 *        - `<in>/kart_/<id>/param*.{xml,kml,bml,eml}` (+ optional `model.1s`)
 *        - `<in>/kart/<id>/param*.{xml,kml,bml,eml}` (+ optional `model.1s`)
 *        - `<in>/karts/<id>.json` (pre-converted JSON)
 *   5. Optional common track metadata (`<in>/track/common/track@zz.{xml,bml}` +
 *      `trackLocale@cn.{xml,bml}`) and optional pre-existing sidecar JSONs.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  canonicalStringify,
  countGraphWarpnextElements,
  extractCanonicalTrackBinary,
  extractPhysicsTrackWarpConfig,
  sha256Hex,
} from "./canonical-hash.mjs";
import { writeLocalConfig, writePackArtSourceHint } from "../cli/local-config.mjs";
import { isExcludedCrossoverTrack } from "./official-hashes.mjs";
import { convertAllUnpackedKarts } from "./converters/kart-converter.mjs";
import {
  extractTrackSidecarsFrom1s,
  inspectTrackWarpConfigFromDir,
  loadCommonTrackMetadata,
} from "./converters/track-sidecars.mjs";
import {
  ENCRYPTED_ARCHIVE_RX,
  collectUnpackedSearchRoots,
  detectEncryptedArchives,
  formatEncryptedArchiveError,
  inspectEncryptedArchives,
} from "./converters/unpacked-layout.mjs";

export {
  ENCRYPTED_ARCHIVE_RX,
  collectUnpackedSearchRoots,
  detectEncryptedArchives,
  formatEncryptedArchiveError,
  inspectEncryptedArchives,
};

const __filename = fileURLToPath(import.meta.url);

// Binary scene record markers (16-bit LE tags)
const TAG_DEF = 0x47aa;
const TAG_REF = 0x47bb;
const SHARED_DEF = 0x27aa;
const SHARED_REF = 0x27bb;

const REC_CAMERA = 0x0300;
const REC_NODE = 0x033c;
const REC_TRILIST = 0x0382;
const REC_TRISTRIP = 0x03f8;
const REC_BILLBOARD = 0x0442;
const REC_MESH_INDEXED = 0x0446;
const REC_MAT_A = 0x0481;
const REC_MAT_B = 0x0492;
const REC_MAT_TEX = 0x0496;
const REC_DEPTH = 0x04dc;
const REC_ATTR_A = 0x04fc;
const REC_ATTR_B = 0x0505;
const REC_ANIM_TRS = 0x052a;
const REC_ALPHA = 0x054b;
const REC_ANIM_VIS = 0x0567;
const REC_ANIM_FLOAT = 0x062b;
const REC_ANIM_COLOR = 0x0634;
const REC_ANIM_MORPH = 0x063b;
const REC_CULL = 0x0645;

const f32 = Math.fround;

export const IDENT_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

// ---------------------------------------------------------------------------
// Scalar float32 matrix & winding helpers (matches 0-ULP scene transform math)
// ---------------------------------------------------------------------------

export function rtsToMat4(tr) {
  const { r, t, s } = tr;
  const sx = f32(s[0]);
  const sy = f32(s[1]);
  const sz = f32(s[2]);
  return new Float32Array([
    f32(f32(r[0]) * sx), f32(f32(r[1]) * sy), f32(f32(r[2]) * sz), f32(t[0]),
    f32(f32(r[3]) * sx), f32(f32(r[4]) * sy), f32(f32(r[5]) * sz), f32(t[1]),
    f32(f32(r[6]) * sx), f32(f32(r[7]) * sy), f32(f32(r[8]) * sz), f32(t[2]),
    0, 0, 0, 1,
  ]);
}

export function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let row = 0; row < 3; row += 1) {
    const rb = row * 4;
    const a0 = a[rb];
    const a1 = a[rb + 1];
    const a2 = a[rb + 2];
    const a3 = a[rb + 3];
    for (let col = 0; col < 3; col += 1) {
      const s0 = f32(a0 * b[col]);
      const s1 = f32(a1 * b[4 + col]);
      const s2 = f32(a2 * b[8 + col]);
      out[rb + col] = f32(f32(s0 + s1) + s2);
    }
    const t0 = f32(a0 * b[3]);
    const t1 = f32(a1 * b[7]);
    const t2 = f32(a2 * b[11]);
    out[rb + 3] = f32(f32(f32(t0 + t1) + t2) + a3);
  }
  out[15] = 1;
  return out;
}

export function det3Mat4(m) {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  );
}

function hasRoadProp(rawProps) {
  if (!Array.isArray(rawProps) || rawProps.length === 0) return false;
  const stack = [...rawProps];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n || typeof n !== "object") continue;
    if (n.name === "road") return true;
    if (Array.isArray(n.children)) {
      for (let i = 0; i < n.children.length; i += 1) stack.push(n.children[i]);
    }
  }
  return false;
}

export function expandIndices(geo, recVer, flipWinding) {
  const raw = geo.indices;
  const gmode = geo.gmode;
  if (!raw || raw.length < 3) return [];

  if (gmode === 1 || recVer === REC_TRISTRIP) {
    const tris = [];
    for (let i = 0; i < raw.length - 2; i += 1) {
      let a = raw[i];
      let b = raw[i + 1];
      let c = raw[i + 2];
      if (a === b || b === c || c === a) continue;
      if ((i & 1) !== 0) {
        const tmp = a;
        a = b;
        b = tmp;
      }
      if (flipWinding) {
        const tmp = b;
        b = c;
        c = tmp;
      }
      tris.push(a, b, c);
    }
    return tris;
  }

  if (gmode === 2) {
    const tris = [];
    const root = raw[0];
    for (let i = 1; i < raw.length - 1; i += 1) {
      let a = root;
      let b = raw[i];
      let c = raw[i + 1];
      if (a !== b && b !== c && c !== a) {
        if (flipWinding) {
          const tmp = b;
          b = c;
          c = tmp;
        }
        tris.push(a, b, c);
      }
    }
    return tris;
  }

  const n = Math.floor(raw.length / 3) * 3;
  if (!flipWinding) {
    const tris = new Array(n);
    for (let i = 0; i < n; i += 1) tris[i] = raw[i];
    return tris;
  }
  const tris = new Array(n);
  for (let i = 0; i < n; i += 3) {
    tris[i] = raw[i];
    tris[i + 1] = raw[i + 2];
    tris[i + 2] = raw[i + 1];
  }
  return tris;
}

function computeUvAffine(uOff, vOff, uScale, vScale, rot) {
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const m00 = uScale * c;
  const m01 = -uScale * s;
  const m10 = -vScale * s;
  const m11 = -vScale * c;
  const m20 = 0.5 - (0.5 + uOff) * uScale * c - (-0.5 - vOff) * vScale * s;
  const m21 = 0.5 - (-0.5 - uOff) * uScale * s - (-0.5 - vOff) * vScale * c;
  const r6 = (x) => {
    const rounded = Math.round(x * 1e6) / 1e6;
    return Object.is(rounded, -0) ? 0 : rounded;
  };
  return [r6(m00), r6(m01), r6(m10), r6(m11), r6(m20), r6(m21)];
}

/**
 * Summarize the 5 optional float-channel UV transform slots (`uOff, vOff, uScale, vScale, rot`)
 * on a texture record into either `null` (inactive), `true` (identity V-flip `v' = 1 - v`),
 * or a 6-float 2D affine matrix `[m00, m01, m10, m11, m20, m21]`.
 */
export function summarizeStaticUvSlots(uvSlots) {
  if (!Array.isArray(uvSlots) || uvSlots.length !== 5) return null;
  for (let i = 0; i < 5; i += 1) {
    if (uvSlots[i] === null || uvSlots[i] === undefined) return null;
  }
  const vals = uvSlots.map((x) => Number(x));
  if (!vals.every((x) => Number.isFinite(x))) return true;
  const [uOff, vOff, uScale, vScale, rot] = vals;
  if (Math.abs(uScale) < 1e-4 || Math.abs(vScale) < 1e-4) return true;
  if (
    Math.abs(uOff) <= 1e-4 &&
    Math.abs(vOff) <= 1e-4 &&
    Math.abs(uScale - 1.0) <= 1e-4 &&
    Math.abs(vScale - 1.0) <= 1e-4 &&
    Math.abs(rot) <= 1e-4
  ) {
    return true;
  }
  return computeUvAffine(uOff, vOff, uScale, vScale, rot);
}

// ---------------------------------------------------------------------------
// Zero-Key Binary `.1s` Scene Graph Reader (Geometry + Properties Only)
// ---------------------------------------------------------------------------

export class SceneGraphReader {
  constructor(buf) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    this.len = this.buf.byteLength;
    this.sharedTex = new Map();
    this.sharedProp = new Map();
    this.sharedGeo = new Map();
    this.sharedGeoIndexed = new Map();
    this.sharedChan = new Map();
    this.sharedFloatChan = new Map();
    this.sharedMorph = new Map();
    this.floatAnimsById = new Map();
    this.texPropsById = new Map();
    this.depthPropsById = new Map();
    this._prescanSharedTables();
  }

  u8(off) {
    return this.buf[off];
  }

  u16(off) {
    return this.view.getUint16(off, true);
  }

  u32(off) {
    return this.view.getUint32(off, true);
  }

  f32(off) {
    return this.view.getFloat32(off, true);
  }

  readWstr(off) {
    const count = this.u32(off);
    off += 4;
    const end = off + count * 2;
    if (count > 65536 || end > this.len) {
      throw new Error(`Invalid UTF-16 string length ${count} at offset ${off - 4}`);
    }
    const text = this.buf.subarray(off, end).toString("utf16le");
    return { val: text, off: end };
  }

  readPropNode(off) {
    const nRes = this.readWstr(off);
    const vRes = this.readWstr(nRes.off);
    off = vRes.off;
    const attrCnt = this.u32(off);
    off += 4;
    if (attrCnt > 128) throw new Error(`Invalid property attribute count ${attrCnt}`);
    const attrs = {};
    for (let i = 0; i < attrCnt; i += 1) {
      const kRes = this.readWstr(off);
      const valRes = this.readWstr(kRes.off);
      attrs[kRes.val] = valRes.val;
      off = valRes.off;
    }
    const childCnt = this.u32(off);
    off += 4;
    if (childCnt > 128) throw new Error(`Invalid property child count ${childCnt}`);
    const children = [];
    for (let i = 0; i < childCnt; i += 1) {
      const cRes = this.readPropNode(off);
      children.push(cRes.val);
      off = cRes.off;
    }
    return { val: { name: nRes.val, val: vRes.val, attrs, children }, off };
  }

  readRts(off) {
    const r = new Float32Array(9);
    const t = new Float32Array(3);
    const s = new Float32Array(3);
    for (let i = 0; i < 9; i += 1) r[i] = this.f32(off + i * 4);
    for (let i = 0; i < 3; i += 1) t[i] = this.f32(off + 36 + i * 4);
    for (let i = 0; i < 3; i += 1) s[i] = this.f32(off + 48 + i * 4);
    return { val: { r, t, s }, off: off + 60 };
  }

  _prescanSharedTables() {
    // Pre-scan shared texture names
    const texSig = Buffer.from([0xaa, 0x47, 0x96, 0x04]);
    let idx = 0;
    while (idx < this.len) {
      const p = this.buf.indexOf(texSig, idx);
      if (p < 0) break;
      idx = p + 2;
      if (p + 17 > this.len) continue;
      if (this.u8(p + 12) === 1 && this.u16(p + 13) === SHARED_DEF) {
        const sid = this.u16(p + 15);
        try {
          const { val } = this.readWstr(p + 17);
          this.sharedTex.set(sid, val);
        } catch {
          // ignore false scan match
        }
      }
    }

    // Pre-scan shared property trees
    const propSig = Buffer.concat([
      Buffer.from([0x08, 0x00, 0x00, 0x00]),
      Buffer.from("property", "utf16le"),
    ]);
    idx = 0;
    while (idx < this.len) {
      const p = this.buf.indexOf(propSig, idx);
      if (p < 0) break;
      idx = p + 4;
      if (p >= 4 && this.u16(p - 4) === SHARED_DEF) {
        const sid = this.u16(p - 2);
        try {
          const { val } = this.readPropNode(p);
          this.sharedProp.set(sid, val);
        } catch {
          // ignore false scan match
        }
      }
    }
  }

  readSharedWstr(off, store) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const res = this.readWstr(off + 4);
      store.set(sid, res.val);
      return res;
    }
    if (tag === SHARED_REF) {
      if (!store.has(sid)) throw new Error(`Unresolved shared string ref ${sid}`);
      return { val: store.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected shared string tag ${tag} at offset ${off}`);
  }

  readSharedProp(off) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const res = this.readPropNode(off + 4);
      this.sharedProp.set(sid, res.val);
      return res;
    }
    if (tag === SHARED_REF) {
      if (!this.sharedProp.has(sid)) throw new Error(`Unresolved shared prop ref ${sid}`);
      return { val: this.sharedProp.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected shared prop tag ${tag} at offset ${off}`);
  }

  _skipAnimChannel(off, parseFn) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const nextOff = parseFn(off + 4);
      this.sharedChan.set(sid, true);
      return nextOff;
    }
    if (tag === SHARED_REF) {
      return off + 4;
    }
    throw new Error(`Unexpected animation channel tag ${tag} at offset ${off}`);
  }

  _skipVecChannel(off) {
    const kind = this.u32(off);
    const cnt = this.u32(off + 4);
    off += 8;
    if (kind === 0) return off + cnt * 40;
    if (kind === 1 || kind === 3) return off + cnt * 16;
    throw new Error(`Unsupported vector channel kind ${kind}`);
  }

  _skipRotChannel(off) {
    const kind = this.u32(off);
    off += 4;
    if (kind === 1) {
      const cnt = this.u32(off);
      return off + 4 + cnt * 20;
    }
    if (kind === 4) {
      const order = this.u32(off);
      if (order !== 2) throw new Error(`Unsupported euler channel order ${order}`);
      off += 24;
      for (let ax = 0; ax < 3; ax += 1) {
        const chKind = this.u32(off);
        const cnt = this.u32(off + 4);
        off += 8;
        if (chKind === 0) off += cnt * 16;
        else if (chKind === 1 || chKind === 3) off += cnt * 8;
        else throw new Error(`Unsupported euler sub-channel kind ${chKind}`);
      }
      return off;
    }
    throw new Error(`Unsupported rotation channel kind ${kind}`);
  }

  _readFloatChannel(off) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_REF) {
      const cached = this.sharedFloatChan.get(sid);
      return { v0: cached ? cached.v0 : 0, off: off + 4 };
    }
    if (tag !== SHARED_DEF) throw new Error(`Unexpected float channel tag ${tag}`);
    off += 4;
    const kind = this.u32(off);
    const cnt = this.u32(off + 4);
    off += 8;
    let v0 = 0;
    if (cnt > 0 && off + 8 <= this.len) {
      const raw = this.f32(off + 4);
      v0 = Number.isFinite(raw) ? raw : 0;
    }
    if (kind === 0) off += cnt * 16;
    else if (kind === 1 || kind === 3) off += cnt * 8;
    else if (kind === 2) off += cnt * 28;
    else throw new Error(`Unsupported float channel kind ${kind}`);
    this.sharedFloatChan.set(sid, { v0 });
    return { v0, off };
  }

  _skipFloatChannel(off) {
    return this._readFloatChannel(off).off;
  }

  _skipVisAnim(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) return off + 4;
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_VIS) {
      throw new Error(`Expected visibility animation record at offset ${off}`);
    }
    off += 40;
    const chTag = this.u16(off);
    if (chTag === SHARED_REF) return off + 4;
    if (chTag !== SHARED_DEF) throw new Error(`Unexpected visibility channel tag ${chTag}`);
    const sid = this.u16(off + 2);
    const cnt = this.u32(off + 8);
    this.sharedChan.set(sid, true);
    return off + 12 + cnt * 5;
  }

  _readFloatAnim(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) {
      const id = this.u16(off + 2);
      const cached = this.floatAnimsById.get(id);
      return { v0: cached ? cached.v0 : 0, off: off + 4 };
    }
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_FLOAT) {
      throw new Error(`Expected float animation record at offset ${off}`);
    }
    const id = this.u16(off + 6);
    const chRes = this._readFloatChannel(off + 40);
    this.floatAnimsById.set(id, { v0: chRes.v0 });
    return chRes;
  }

  _skipFloatAnim(off) {
    return this._readFloatAnim(off).off;
  }

  _skipColorAnim(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) return off + 4;
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_COLOR) {
      throw new Error(`Expected color animation record at offset ${off}`);
    }
    off += 40;
    const chTag = this.u16(off);
    if (chTag === SHARED_REF) return off + 4;
    if (chTag !== SHARED_DEF) throw new Error(`Unexpected color channel tag ${chTag}`);
    off += 4;
    const kind = this.u32(off);
    const cnt = this.u32(off + 4);
    off += 8;
    if (kind === 0) return off + cnt * 16;
    if (kind === 1 || kind === 3) return off + cnt * 8;
    if (kind === 2) return off + cnt * 28;
    throw new Error(`Unsupported color channel kind ${kind}`);
  }

  _skipMatB(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) return off + 4;
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_MAT_B) {
      throw new Error(`Expected material record B at offset ${off}`);
    }
    off += 33;
    for (let i = 0; i < 4; i += 1) {
      const hasCtrl = this.u8(off);
      off += 1;
      if (hasCtrl) off = this._skipColorAnim(off);
    }
    return off;
  }

  _skipTrsAnim(off) {
    if (this.u16(off) !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_TRS) {
      throw new Error(`Expected TRS animation record at offset ${off}`);
    }
    off += 40;
    if (this.u8(off++)) off = this._skipAnimChannel(off, (o) => this._skipVecChannel(o));
    if (this.u8(off++)) off = this._skipAnimChannel(off, (o) => this._skipRotChannel(o));
    if (this.u8(off++)) off = this._skipAnimChannel(off, (o) => this._skipVecChannel(o));
    return off + 25;
  }

  _skipFixedRecord(off, expectedRec, bodyBytes) {
    const tag = this.u16(off);
    if (tag === TAG_REF) return off + 4;
    if (tag !== TAG_DEF || this.u16(off + 2) !== expectedRec) {
      throw new Error(`Expected fixed record ${expectedRec} at offset ${off}`);
    }
    return off + 8 + bodyBytes;
  }

  _readDepthProp(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) {
      const id = this.u16(off + 2);
      return { prop: this.depthPropsById.get(id) || null, isRef: true, off: off + 4 };
    }
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_DEPTH) {
      throw new Error(`Expected depth record at offset ${off}`);
    }
    const id = this.u16(off + 6);
    off += 13;
    let prop = null;
    if (this.u8(off++)) {
      const pRes = this.readSharedProp(off);
      prop = pRes.val;
      off = pRes.off;
    }
    this.depthPropsById.set(id, prop);
    return { prop, isRef: false, off };
  }

  _readTexProp(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) {
      const id = this.u16(off + 2);
      const cached = this.texPropsById.get(id);
      if (!cached) throw new Error(`Unresolved texture record ref ${id}`);
      return { texture: cached.texture, prop: cached.prop, uvTransform: cached.uvTransform, off: off + 4 };
    }
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_MAT_TEX) {
      throw new Error(`Expected texture record at offset ${off}`);
    }
    const id = this.u16(off + 6);
    off += 12;
    let texture = null;
    if (this.u8(off++)) {
      const tRes = this.readSharedWstr(off, this.sharedTex);
      texture = tRes.val;
      off = tRes.off;
    }
    off += 24;
    const uvSlotVals = [null, null, null, null, null];
    for (let i = 0; i < 5; i += 1) {
      if (this.u8(off++)) {
        const faRes = this._readFloatAnim(off);
        uvSlotVals[i] = faRes.v0;
        off = faRes.off;
      }
    }
    const uvTransform = summarizeStaticUvSlots(uvSlotVals);
    off += 4; // baseAlpha
    if (this.u8(off++)) off = this._skipFloatAnim(off);
    let prop = null;
    if (this.u8(off++)) {
      const pRes = this.readSharedProp(off);
      prop = pRes.val;
      off = pRes.off;
    }
    this.texPropsById.set(id, { texture, prop, uvTransform });
    return { texture, prop, uvTransform, off };
  }

  _readElementProps(off) {
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_ALPHA, 15);
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_CULL, 4);
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_MAT_A, 24);
    if (this.u8(off++)) off = this._skipMatB(off);

    let texture = null;
    let uvTransform = null;
    const rawProps = [];
    if (this.u8(off++)) {
      const tRes = this._readTexProp(off);
      texture = tRes.texture;
      uvTransform = tRes.uvTransform;
      if (tRes.prop) rawProps.push(tRes.prop);
      off = tRes.off;
    }
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_ATTR_B, 38);
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_ATTR_A, 1);

    if (this.u8(off++)) {
      const dRes = this._readDepthProp(off);
      if (dRes.prop) rawProps.push(dRes.prop);
      off = dRes.off;
      if (dRes.isRef) {
        if (this.u8(off++)) {
          const eRes = this.readSharedProp(off);
          if (eRes.val) rawProps.push(eRes.val);
          off = eRes.off;
        }
      }
    } else {
      if (this.u8(off++)) {
        const eRes = this.readSharedProp(off);
        if (eRes.val) rawProps.push(eRes.val);
        off = eRes.off;
      }
    }

    return { texture, uvTransform, rawProps, off };
  }

  _readInlineGeo(off) {
    const vc = this.u16(off);
    off += 2;
    const hasPos = this.u8(off++);
    let positions = null;
    if (hasPos) {
      positions = new Float32Array(vc * 3);
      for (let i = 0; i < vc * 3; i += 1) {
        positions[i] = this.f32(off + i * 4);
      }
      off += vc * 12;
    }
    if (this.u8(off++)) off += vc * 12; // normals
    if (this.u8(off++)) off += vc * 4; // colors
    const hasUv = this.u8(off++);
    const hasUv2 = this.u8(off++);
    let uvs = null;
    if (hasUv) {
      uvs = new Float32Array(vc * 2);
      for (let i = 0; i < vc * 2; i += 1) {
        uvs[i] = this.f32(off + i * 4);
      }
      off += vc * 8;
    }
    if (hasUv2) off += vc * 8;

    let gmode;
    if (
      off + 5 <= this.len &&
      this.u8(off) === 1 &&
      this.u16(off + 1) === TAG_DEF &&
      this.u16(off + 3) === REC_ANIM_MORPH
    ) {
      off += 41;
      const mtag = this.u16(off);
      const sid = this.u16(off + 2);
      if (mtag === SHARED_REF) {
        off += 4;
      } else if (mtag === SHARED_DEF) {
        off += 4;
        const nTargets = this.u32(off);
        off += 4;
        for (let t = 0; t < nTargets; t += 1) {
          const tvc = this.u16(off);
          off += 2;
          if (this.u8(off++)) off += tvc * 12;
          if (this.u8(off++)) off += tvc * 12;
          if (this.u8(off++)) off += tvc * 4;
          off += 1;
          off = this._skipFloatChannel(off);
        }
        this.sharedMorph.set(sid, true);
      } else {
        throw new Error(`Unexpected morph target tag ${mtag} at offset ${off}`);
      }
      gmode = 1;
    } else {
      gmode = this.u8(off++);
    }

    const ic = this.u16(off);
    off += 2;
    const indices = new Uint16Array(ic);
    for (let i = 0; i < ic; i += 1) {
      indices[i] = this.u16(off + i * 2);
    }
    off += ic * 2;

    return { val: { vc, positions, uvs, gmode, indices }, off };
  }

  _readSharedGeo(off) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const res = this._readInlineGeo(off + 4);
      this.sharedGeo.set(sid, res.val);
      return res;
    }
    if (tag === SHARED_REF) {
      if (!this.sharedGeo.has(sid)) throw new Error(`Unresolved shared geometry ref ${sid}`);
      return { val: this.sharedGeo.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected shared geometry tag ${tag} at offset ${off}`);
  }

  _readInlineGeoIndexed(off) {
    const nPos = this.u32(off);
    off += 4;
    const posTable = new Float32Array(nPos * 3);
    for (let i = 0; i < nPos * 3; i += 1) posTable[i] = this.f32(off + i * 4);
    off += nPos * 12;

    const nNrm = this.u32(off);
    off += 4 + nNrm * 12;

    const nVerts = this.u32(off);
    off += 4;
    const positions = new Float32Array(nVerts * 3);
    const uvs = new Float32Array(nVerts * 2);
    for (let i = 0; i < nVerts; i += 1) {
      const pIdx = this.u16(off);
      const u = this.f32(off + 4);
      const v = this.f32(off + 8);
      off += 12;
      if (pIdx >= nPos) throw new Error(`Indexed mesh vertex index ${pIdx} >= ${nPos}`);
      positions[i * 3] = posTable[pIdx * 3];
      positions[i * 3 + 1] = posTable[pIdx * 3 + 1];
      positions[i * 3 + 2] = posTable[pIdx * 3 + 2];
      uvs[i * 2] = u;
      uvs[i * 2 + 1] = v;
    }

    const nFaces = this.u32(off);
    off += 4;
    const indices = new Uint32Array(nFaces * 3);
    for (let i = 0; i < nFaces; i += 1) {
      indices[i * 3] = this.u16(off);
      indices[i * 3 + 1] = this.u16(off + 2);
      indices[i * 3 + 2] = this.u16(off + 4);
      off += 20;
    }

    return { val: { vc: nVerts, positions, uvs, gmode: 0, indices }, off };
  }

  _readSharedGeoIndexed(off) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const res = this._readInlineGeoIndexed(off + 4);
      this.sharedGeoIndexed.set(sid, res.val);
      return res;
    }
    if (tag === SHARED_REF) {
      if (!this.sharedGeoIndexed.has(sid)) throw new Error(`Unresolved indexed geometry ref ${sid}`);
      return { val: this.sharedGeoIndexed.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected indexed geometry tag ${tag} at offset ${off}`);
  }

  _readGroupNode(off, extraTail) {
    const recVer = this.u16(off + 2);
    off += 8;
    const nameRes = this.readWstr(off);
    off = nameRes.off;
    const childCnt = this.u32(off);
    off += 4;
    const children = [];
    for (let i = 0; i < childCnt; i += 1) {
      const cRes = this.readSceneNode(off);
      children.push(cRes.val);
      off = cRes.off;
    }
    const trRes = this.readRts(off);
    off = trRes.off + 58;
    if (this.u8(off++)) off = this._skipVisAnim(off);
    if (this.u8(off++)) off = this._skipTrsAnim(off);
    else off += 1;
    const props = this._readElementProps(off);
    off = props.off + extraTail;
    return {
      val: {
        kind: "node",
        ver: recVer,
        name: nameRes.val,
        transform: trRes.val,
        texture: props.texture,
        uvTransform: props.uvTransform,
        rawProps: props.rawProps,
        children,
      },
      off,
    };
  }

  _readCameraNode(off) {
    const res = this._readGroupNode(off, 0);
    off = res.off + 1;
    for (let i = 0; i < 3; i += 1) {
      off += 4;
      if (this.u8(off++)) off = this._skipFloatAnim(off);
    }
    return { val: res.val, off };
  }

  _readMeshNode(off, recVer) {
    off += 8;
    const nameRes = this.readWstr(off);
    off = nameRes.off;
    const childCnt = this.u32(off);
    off += 4;
    const children = [];
    for (let i = 0; i < childCnt; i += 1) {
      const cRes = this.readSceneNode(off);
      children.push(cRes.val);
      off = cRes.off;
    }
    const trRes = this.readRts(off);
    off = trRes.off + 61;
    const props = this._readElementProps(off);
    off = props.off + 4; // alphaBias
    const geoRes =
      recVer === REC_MESH_INDEXED
        ? this._readSharedGeoIndexed(off)
        : this._readSharedGeo(off);
    return {
      val: {
        kind: "mesh",
        ver: recVer,
        name: nameRes.val,
        transform: trRes.val,
        texture: props.texture,
        uvTransform: props.uvTransform,
        rawProps: props.rawProps,
        geo: geoRes.val,
        children,
      },
      off: geoRes.off,
    };
  }

  readSceneNode(off) {
    if (this.u16(off) !== TAG_DEF) {
      throw new Error(`Expected scene node marker at offset ${off}`);
    }
    const recVer = this.u16(off + 2);
    if (recVer === REC_NODE) return this._readGroupNode(off, 0);
    if (recVer === REC_BILLBOARD) return this._readGroupNode(off, 4);
    if (recVer === REC_CAMERA) return this._readCameraNode(off);
    if (recVer === REC_TRILIST || recVer === REC_TRISTRIP || recVer === REC_MESH_INDEXED) {
      return this._readMeshNode(off, recVer);
    }
    throw new Error(`Unsupported scene node type ${recVer} at offset ${off}`);
  }
}

// ---------------------------------------------------------------------------
// KTRK v2 & KTKZ / KOBS Writers
// ---------------------------------------------------------------------------

export function buildKtrkBinary(meshes) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let totalVerts = 0;
  let totalTris = 0;
  let collidableMeshCount = 0;

  for (const m of meshes) {
    totalVerts += m.vertCount;
    totalTris += Math.floor(m.indices.length / 3);
    if (m.flags & 1) collidableMeshCount += 1;
    const v = m.verts;
    for (let i = 0; i < m.vertCount; i += 1) {
      const x = v[i * 5];
      const y = v[i * 5 + 1];
      const z = v[i * 5 + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }

  const chunks = [];
  const header = Buffer.alloc(44);
  header.write("KTRK", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(meshes.length, 8);
  header.writeUInt32LE(totalVerts, 12);
  header.writeUInt32LE(totalTris, 16);
  header.writeFloatLE(minX, 20);
  header.writeFloatLE(minY, 24);
  header.writeFloatLE(minZ, 28);
  header.writeFloatLE(maxX, 32);
  header.writeFloatLE(maxY, 36);
  header.writeFloatLE(maxZ, 40);
  chunks.push(header);

  for (const m of meshes) {
    const mh = Buffer.alloc(204);
    const nb = Buffer.from(String(m.name || ""), "utf8").subarray(0, 95);
    const tb = Buffer.from(String(m.texture || ""), "utf8").subarray(0, 95);
    nb.copy(mh, 0);
    tb.copy(mh, 96);
    mh.writeUInt32LE(m.flags >>> 0, 192);
    mh.writeUInt32LE(m.vertCount >>> 0, 196);
    mh.writeUInt32LE(m.indices.length >>> 0, 200);
    chunks.push(mh);

    const vbuf = Buffer.allocUnsafe(m.vertCount * 20);
    for (let i = 0; i < m.vertCount * 5; i += 1) {
      vbuf.writeFloatLE(m.verts[i], i * 4);
    }
    chunks.push(vbuf);

    const ibuf = Buffer.allocUnsafe(m.indices.length * 4);
    for (let i = 0; i < m.indices.length; i += 1) {
      ibuf.writeUInt32LE(m.indices[i] >>> 0, i * 4);
    }
    chunks.push(ibuf);
  }

  const rawKtrk = Buffer.concat(chunks);
  return {
    rawKtrk,
    stats: {
      meshCount: meshes.length,
      vertexCount: totalVerts,
      triangleCount: totalTris,
      collidableMeshCount,
      bounds: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      },
    },
  };
}

export function wrapKtkz(rawKtrk, level = 6) {
  const compressed = zlib.deflateRawSync(rawKtrk, { level });
  const header = Buffer.alloc(8);
  header.write("KTKZ", 0, "ascii");
  header.writeUInt32LE(rawKtrk.byteLength >>> 0, 4);
  return Buffer.concat([header, compressed]);
}

export function wrapKobs(obsObj, level = 6) {
  const jsonBytes = Buffer.from(canonicalStringify(obsObj), "utf8");
  const compressed = zlib.deflateSync(jsonBytes, { level });
  return Buffer.concat([Buffer.from("KOBS", "ascii"), compressed]);
}

/**
 * Convert an already-unpacked `.1s` scene binary into canonical `KTRK v2` geometry.
 */
export function convertOneSToKtrk(rawBytes) {
  const reader = new SceneGraphReader(rawBytes);
  const headVer = reader.len >= 4 && reader.u16(0) === TAG_DEF ? reader.u16(2) : -1;
  const rootOffset =
    headVer === REC_NODE ||
    headVer === REC_BILLBOARD ||
    headVer === REC_CAMERA ||
    headVer === REC_TRILIST ||
    headVer === REC_TRISTRIP ||
    headVer === REC_MESH_INDEXED
      ? 0
      : 12;
  const { val: root } = reader.readSceneNode(rootOffset);
  const meshes = [];
  const meshUvTransforms = {};

  function walk(node, pmat, inhTex) {
    const cmat = mulMat4(pmat, rtsToMat4(node.transform));
    const curTex = node.texture || inhTex;

    if (node.kind === "mesh" && node.geo && node.geo.positions && node.geo.indices) {
      const pos = node.geo.positions;
      const uvs = node.geo.uvs;
      const vc = Math.floor(pos.length / 3);
      const flip = det3Mat4(cmat) < 0.0;
      const indices = expandIndices(node.geo, node.ver, flip);
      if (vc > 0 && indices.length > 0) {
        const m0 = cmat[0], m1 = cmat[1], m2 = cmat[2], m3 = cmat[3];
        const m4 = cmat[4], m5 = cmat[5], m6 = cmat[6], m7 = cmat[7];
        const m8 = cmat[8], m9 = cmat[9], m10 = cmat[10], m11 = cmat[11];
        const verts = new Float32Array(vc * 5);
        for (let i = 0; i < vc; i += 1) {
          const px = f32(pos[3 * i]);
          const py = f32(pos[3 * i + 1]);
          const pz = f32(pos[3 * i + 2]);
          let wx = f32(f32(f32(f32(m0 * px) + f32(m1 * py)) + f32(m2 * pz)) + m3);
          let wy = f32(f32(f32(f32(m4 * px) + f32(m5 * py)) + f32(m6 * pz)) + m7);
          let wz = f32(f32(f32(f32(m8 * px) + f32(m9 * py)) + f32(m10 * pz)) + m11);
          if (!Number.isFinite(wx)) wx = 0;
          if (!Number.isFinite(wy)) wy = 0;
          if (!Number.isFinite(wz)) wz = 0;
          let u = uvs && 2 * i + 1 < uvs.length ? uvs[2 * i] : 0;
          let v = uvs && 2 * i + 1 < uvs.length ? uvs[2 * i + 1] : 0;
          if (!Number.isFinite(u)) u = 0;
          if (!Number.isFinite(v)) v = 0;
          verts[i * 5] = wx;
          verts[i * 5 + 1] = wy;
          verts[i * 5 + 2] = wz;
          verts[i * 5 + 3] = u;
          verts[i * 5 + 4] = v;
        }
        const tex = node.texture || curTex || "";
        const flags = hasRoadProp(node.rawProps) ? 1 : 0;
        const meshIdx = meshes.length;
        if (node.uvTransform) {
          meshUvTransforms[meshIdx] = node.uvTransform;
        }
        meshes.push({
          name: node.name,
          texture: tex,
          flags,
          vertCount: vc,
          verts,
          indices,
          uvTransform: node.uvTransform || null,
        });
      }
    }

    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i += 1) {
        walk(node.children[i], cmat, curTex);
      }
    }
  }

  walk(root, IDENT_MAT4, "");
  return {
    ...buildKtrkBinary(meshes),
    root,
    meshes,
    meshUvTransforms,
  };
}

/**
 * Convert an open JSON triangle-mesh definition into canonical `KTRK v2` geometry.
 */
export function convertOpenJsonToKtrk(meshDoc) {
  if (!meshDoc || !Array.isArray(meshDoc.meshes)) {
    throw new Error("Open mesh JSON must contain a `meshes` array");
  }
  const meshes = [];
  for (const m of meshDoc.meshes) {
    const rawVerts = Array.isArray(m.vertices) ? m.vertices : [];
    const indices = Array.isArray(m.indices) ? m.indices.map((x) => Number(x) >>> 0) : [];
    if (rawVerts.length === 0 || indices.length === 0) continue;
    const verts = new Float32Array(rawVerts.length * 5);
    for (let i = 0; i < rawVerts.length; i += 1) {
      const pt = rawVerts[i];
      verts[i * 5] = f32(Number(pt[0]) || 0);
      verts[i * 5 + 1] = f32(Number(pt[1]) || 0);
      verts[i * 5 + 2] = f32(Number(pt[2]) || 0);
      verts[i * 5 + 3] = f32(Number(pt[3]) || 0);
      verts[i * 5 + 4] = f32(Number(pt[4]) || 0);
    }
    meshes.push({
      name: String(m.name || `mesh_${meshes.length}`),
      texture: String(m.texture || ""),
      flags: m.collidable === false ? 0 : 1,
      vertCount: rawVerts.length,
      verts,
      indices,
    });
  }
  return buildKtrkBinary(meshes);
}

// ---------------------------------------------------------------------------
// Directory Discovery & End-to-End Pack Assembly
// ---------------------------------------------------------------------------

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function discoverUnpackedTracks(inDir) {
  const found = new Map();

  function register(trackId, entry) {
    const cleanId = String(trackId || "").trim();
    if (!cleanId || cleanId === "common" || found.has(cleanId)) return;
    found.set(cleanId, entry);
  }

  function scanRoot(rootDir, isTopRoot) {
    // Case 0: user passed a single unpacked track directory containing `track.1s`
    if (isTopRoot) {
      const directOneS = path.join(rootDir, "track.1s");
      if (fs.existsSync(directOneS) && fs.statSync(directOneS).isFile()) {
        const base = path.basename(rootDir).replace(/^track_/, "");
        register(base, { kind: "1s", filePath: directOneS });
      }
    }

    // Case 1: `<root>/track_<id>/track.1s` or `<root>/<id>/track.1s`
    let rootEntries = [];
    try {
      rootEntries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      rootEntries = [];
    }
    rootEntries.sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of rootEntries) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(rootDir, ent.name);
      const candidate = path.join(sub, "track.1s");
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const id = ent.name.startsWith("track_") ? ent.name.slice("track_".length) : ent.name;
        register(id, { kind: "1s", filePath: candidate });
      }
    }

    // Case 2: `<root>/track/<id>/track.1s`, `<root>/track_/<id>/track.1s`, or `<root>/tracks/<id>/track.1s`
    for (const containerName of ["track", "track_", "tracks"]) {
      const container = path.join(rootDir, containerName);
      if (!fs.existsSync(container) || !fs.statSync(container).isDirectory()) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(container, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => compareAscii(a.name, b.name));
      for (const ent of entries) {
        if (ent.isDirectory()) {
          if (ent.name.toLowerCase() === "common") continue;
          const candidate = path.join(container, ent.name, "track.1s");
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            register(ent.name, { kind: "1s", filePath: candidate });
          }
        } else if (ent.isFile()) {
          if (ent.name.endsWith(".ktrk")) {
            register(ent.name.slice(0, -5), { kind: "ktrk", filePath: path.join(container, ent.name) });
          } else if (ent.name.endsWith(".ktkz")) {
            register(ent.name.slice(0, -5), { kind: "ktkz", filePath: path.join(container, ent.name) });
          } else if (
            ent.name.endsWith(".json") &&
            !ent.name.startsWith("graph_") &&
            !ent.name.startsWith("obs_") &&
            !ent.name.startsWith("tracktex_")
          ) {
            register(ent.name.slice(0, -5), { kind: "open-json", filePath: path.join(container, ent.name) });
          }
        }
      }
    }
  }

  const searchRoots = collectUnpackedSearchRoots(inDir);
  for (let i = 0; i < searchRoots.length; i += 1) {
    scanRoot(searchRoots[i], i === 0);
  }

  return found;
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function copyIfExists(src, dest) {
  if (fs.existsSync(src) && fs.statSync(src).isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return true;
  }
  return false;
}

export function convertUnpackedDirectory({
  inDir,
  outDir,
  tracksFilter = null,
  kartsFilter = null,
  mirrorX = true,
  compressionLevel = 6,
  includeCrossover = false,
  skipKarts = false,
} = {}) {
  if (!inDir) throw new Error("convertUnpackedDirectory requires inDir");
  if (!outDir) throw new Error("convertUnpackedDirectory requires outDir");

  const resolvedIn = path.resolve(inDir);
  const resolvedOut = path.resolve(outDir);
  if (!fs.existsSync(resolvedIn) || !fs.statSync(resolvedIn).isDirectory()) {
    throw new Error(`Input directory does not exist: ${resolvedIn}`);
  }
  const encInfo = inspectEncryptedArchives(resolvedIn);
  if (encInfo.found) {
    throw new Error(formatEncryptedArchiveError(resolvedIn, encInfo));
  }

  const filterSet =
    Array.isArray(tracksFilter) && tracksFilter.length > 0
      ? new Set(tracksFilter.map((s) => String(s).trim()).filter(Boolean))
      : null;

  const commonMeta = loadCommonTrackMetadata(resolvedIn);
  const discovered = discoverUnpackedTracks(resolvedIn);

  // Apply metadata `folder=` remappings (e.g. an alternate folder name mapped to an official track ID).
  // If the folder ID itself is not an independent track in commonMeta, remap it cleanly to the target ID;
  // if explicitly requested in `tracksFilter`, also allow aliasing a shared folder.
  if (commonMeta.size > 0) {
    const foldersToDrop = new Set();
    for (const [metaId, meta] of commonMeta.entries()) {
      if (!meta || !meta.folder || meta.folder === metaId) continue;
      if (discovered.has(metaId)) continue;
      const src = discovered.get(meta.folder);
      if (!src) continue;
      const folderIsStandalone = commonMeta.has(meta.folder);
      if (!folderIsStandalone || (filterSet && filterSet.has(metaId))) {
        discovered.set(metaId, src);
        if (!folderIsStandalone) {
          foldersToDrop.add(meta.folder);
        }
      }
    }
    for (const dropId of foldersToDrop) {
      discovered.delete(dropId);
    }
  }

  const outTracksDir = path.join(resolvedOut, "tracks");
  fs.mkdirSync(outTracksDir, { recursive: true });

  // Load any existing manifest/sidecar tables in input dir to preserve compatible metadata
  const existingTracksDoc = readJsonIfExists(path.join(resolvedIn, "tracks.json"));
  const existingStartDoc = readJsonIfExists(path.join(resolvedIn, "track-start.json"));
  const existingPropsDoc = readJsonIfExists(path.join(resolvedIn, "track-properties.json"));
  const existingSurfacesDoc = readJsonIfExists(path.join(resolvedIn, "track-surfaces.json"));
  const existingRailPolyDoc = readJsonIfExists(path.join(resolvedIn, "rail-polyline.json"));
  const existingRailSurfDoc = readJsonIfExists(path.join(resolvedIn, "rail-surfaces.json"));
  const existingWarpConfigDoc = readJsonIfExists(path.join(resolvedIn, "warp-config.json"));
  const existingWarpCamerasDoc = readJsonIfExists(path.join(resolvedIn, "warpnext-cameras.json"));

  const tracksOut = {};
  const trackStartOut = { version: 1, tracks: {} };
  const trackPropsOut = {
    version: 1,
    defaultLapCount:
      existingPropsDoc && Number.isInteger(existingPropsDoc.defaultLapCount)
        ? existingPropsDoc.defaultLapCount
        : 3,
    tracks: {},
  };
  const trackSurfacesOut = { version: 4, tracks: {} };
  const railPolylineOut = { version: 8, tracks: {}, elementGraphs: {} };
  const railSurfacesOut = { version: 1, tracks: {} };
  const warpConfigOut = { version: 2, tracks: {} };

  const converted = [];
  const skippedTracks = [];
  const crossoverTracksSkipped = [];

  for (const trackId of Array.from(discovered.keys()).sort()) {
    if (filterSet && !filterSet.has(trackId)) continue;
    if (!includeCrossover && isExcludedCrossoverTrack(trackId)) {
      crossoverTracksSkipped.push(trackId);
      continue;
    }

    const src = discovered.get(trackId);
    try {
      let rawKtrk;
      let stats;
      let sidecars = null;

      if (src.kind === "1s") {
        const raw1s = fs.readFileSync(src.filePath);
        const built = convertOneSToKtrk(raw1s);
        rawKtrk = built.rawKtrk;
        stats = built.stats;
        sidecars = extractTrackSidecarsFrom1s({
          raw1s,
          trackId,
          trackDir: path.dirname(src.filePath),
          parsedRoot: built.root,
          ktkzMeshes: built.meshes,
          ktkzStats: stats,
          mirrorX: Boolean(mirrorX),
          commonMeta,
        });
      } else if (src.kind === "ktrk") {
        rawKtrk = fs.readFileSync(src.filePath);
        if (rawKtrk.byteLength < 44 || rawKtrk.subarray(0, 4).toString("ascii") !== "KTRK") {
          throw new Error(`Invalid KTRK header in ${src.filePath}`);
        }
        stats = {
          meshCount: rawKtrk.readUInt32LE(8),
          vertexCount: rawKtrk.readUInt32LE(12),
          triangleCount: rawKtrk.readUInt32LE(16),
          collidableMeshCount: rawKtrk.readUInt32LE(8),
          bounds: {
            min: [rawKtrk.readFloatLE(20), rawKtrk.readFloatLE(24), rawKtrk.readFloatLE(28)],
            max: [rawKtrk.readFloatLE(32), rawKtrk.readFloatLE(36), rawKtrk.readFloatLE(40)],
          },
        };
      } else if (src.kind === "ktkz") {
        rawKtrk = extractCanonicalTrackBinary("ktkz", fs.readFileSync(src.filePath));
        stats = {
          meshCount: rawKtrk.readUInt32LE(8),
          vertexCount: rawKtrk.readUInt32LE(12),
          triangleCount: rawKtrk.readUInt32LE(16),
          collidableMeshCount: rawKtrk.readUInt32LE(8),
          bounds: {
            min: [rawKtrk.readFloatLE(20), rawKtrk.readFloatLE(24), rawKtrk.readFloatLE(28)],
            max: [rawKtrk.readFloatLE(32), rawKtrk.readFloatLE(36), rawKtrk.readFloatLE(40)],
          },
        };
      } else if (src.kind === "open-json") {
        const doc = JSON.parse(fs.readFileSync(src.filePath, "utf8"));
        const built = convertOpenJsonToKtrk(doc);
        rawKtrk = built.rawKtrk;
        stats = built.stats;
      }

      const ktkzBytes = wrapKtkz(rawKtrk, compressionLevel);
      const outKtkzRel = `tracks/${trackId}.ktkz`;
      fs.writeFileSync(path.join(resolvedOut, outKtkzRel), ktkzBytes);

      const prevEntry =
        existingTracksDoc && existingTracksDoc.tracks && existingTracksDoc.tracks[trackId]
          ? existingTracksDoc.tracks[trackId]
          : {};
      const metaEntry = commonMeta.get(trackId) || null;
      const inferredMode =
        prevEntry.mode ||
        (metaEntry && metaEntry.mode) ||
        (/_R\d/i.test(trackId)
          ? "speed"
          : /_I\d/i.test(trackId)
            ? "item"
            : /_(P|A|F|B|C|D|E|S)\d/i.test(trackId)
              ? "special"
              : "other");

      const manifestEntry = {
        ...prevEntry,
        mode: inferredMode,
        ktkz: outKtkzRel,
        meshCount: stats.meshCount,
        vertexCount: stats.vertexCount,
        triangleCount: stats.triangleCount,
        collidableMeshCount: prevEntry.collidableMeshCount ?? stats.collidableMeshCount,
        bounds: prevEntry.bounds || stats.bounds,
        mirrorX: prevEntry.mirrorX !== undefined ? Boolean(prevEntry.mirrorX) : Boolean(mirrorX),
      };

      if (sidecars && sidecars.manifestPatch) {
        manifestEntry.cMin = prevEntry.cMin || sidecars.manifestPatch.cMin;
        manifestEntry.cMax = prevEntry.cMax || sidecars.manifestPatch.cMax;
        manifestEntry.cGroundZ =
          prevEntry.cGroundZ !== undefined ? prevEntry.cGroundZ : sidecars.manifestPatch.cGroundZ;
        manifestEntry.legacyCourse =
          prevEntry.legacyCourse !== undefined
            ? Boolean(prevEntry.legacyCourse)
            : Boolean(sidecars.manifestPatch.legacyCourse);
      }

      let hasGraph = false;
      let hasObs = false;
      const rawFallbackWarpCfg =
        (existingWarpConfigDoc &&
          existingWarpConfigDoc.tracks &&
          existingWarpConfigDoc.tracks[trackId]) ||
        (existingWarpCamerasDoc &&
          existingWarpCamerasDoc.warpConfig &&
          existingWarpCamerasDoc.warpConfig[trackId]) ||
        null;
      const fallbackWarpCfg =
        rawFallbackWarpCfg && typeof rawFallbackWarpCfg === "object"
          ? extractPhysicsTrackWarpConfig(rawFallbackWarpCfg)
          : null;

      if (sidecars) {
        if (sidecars.warpEdgeCount > 0 && !sidecars.warpConfig && !fallbackWarpCfg) {
          const detail =
            sidecars.warpConfigStatus === "parse-error"
              ? "corrupt or unreadable"
              : "missing (and track.1s has no warpnextcamera_cam camera record)";
          throw new Error(
            `Track "${trackId}" has ${sidecars.warpEdgeCount} warpnext portal edge(s) in track.1s, ` +
              `but track.bml / track.xml is ${detail} in ${path.dirname(src.filePath)} ` +
              `(required to resolve <warp> portal physics mode)`
          );
        }
        if (sidecars.startPose) {
          trackStartOut.tracks[trackId] = sidecars.startPose;
        }
        if (sidecars.properties) {
          trackPropsOut.tracks[trackId] = sidecars.properties;
        }
        if (sidecars.surfaces) {
          trackSurfacesOut.tracks[trackId] = sidecars.surfaces;
        }
        if (sidecars.railPolyline) {
          railPolylineOut.tracks[trackId] = sidecars.railPolyline;
        }
        if (sidecars.railSurfaces) {
          railSurfacesOut.tracks[trackId] = sidecars.railSurfaces;
        }
        if (sidecars.warpConfig || fallbackWarpCfg) {
          warpConfigOut.tracks[trackId] = extractPhysicsTrackWarpConfig(
            sidecars.warpConfig || fallbackWarpCfg
          );
        }
        if (sidecars.graph) {
          fs.writeFileSync(
            path.join(outTracksDir, `graph_${trackId}.json`),
            JSON.stringify(sidecars.graph) + "\n",
            "utf8"
          );
          hasGraph = true;
        }
        if (sidecars.obs) {
          fs.writeFileSync(
            path.join(outTracksDir, `obs_${trackId}.obsz`),
            wrapKobs(sidecars.obs, compressionLevel)
          );
          hasObs = true;
        }
      } else {
        // Non-.1s input (open-json / ktrk / ktkz): preserve optional pre-existing sidecars
        const srcGraphPath = path.join(resolvedIn, "tracks", `graph_${trackId}.json`);
        const preGraph = readJsonIfExists(srcGraphPath);
        const preRailGraph =
          existingRailPolyDoc &&
          existingRailPolyDoc.elementGraphs &&
          existingRailPolyDoc.elementGraphs[trackId]
            ? existingRailPolyDoc.elementGraphs[trackId]
            : null;
        const non1sWarpEdges = Math.max(
          countGraphWarpnextElements(preGraph),
          countGraphWarpnextElements(preRailGraph)
        );
        if (non1sWarpEdges > 0 && !fallbackWarpCfg) {
          throw new Error(
            `Track "${trackId}" has ${non1sWarpEdges} warpnext portal edge(s) in course graph, ` +
              `but warpConfig is missing from warp-config.json / warpnext-cameras.json`
          );
        }
        if (existingStartDoc && existingStartDoc.tracks && existingStartDoc.tracks[trackId]) {
          trackStartOut.tracks[trackId] = existingStartDoc.tracks[trackId];
        }
        if (existingPropsDoc && existingPropsDoc.tracks && existingPropsDoc.tracks[trackId]) {
          trackPropsOut.tracks[trackId] = existingPropsDoc.tracks[trackId];
        }
        if (existingSurfacesDoc && existingSurfacesDoc.tracks && existingSurfacesDoc.tracks[trackId]) {
          trackSurfacesOut.tracks[trackId] = existingSurfacesDoc.tracks[trackId];
        }
        if (existingRailPolyDoc && existingRailPolyDoc.tracks && existingRailPolyDoc.tracks[trackId]) {
          railPolylineOut.tracks[trackId] = existingRailPolyDoc.tracks[trackId];
        }
        if (preRailGraph) {
          railPolylineOut.elementGraphs[trackId] = preRailGraph;
        }
        if (existingRailSurfDoc && existingRailSurfDoc.tracks && existingRailSurfDoc.tracks[trackId]) {
          railSurfacesOut.tracks[trackId] = existingRailSurfDoc.tracks[trackId];
        }
        if (fallbackWarpCfg) {
          warpConfigOut.tracks[trackId] = fallbackWarpCfg;
        }
        hasGraph = copyIfExists(
          srcGraphPath,
          path.join(outTracksDir, `graph_${trackId}.json`)
        );
        const obsJsonSrc = path.join(resolvedIn, "tracks", `obs_${trackId}.json`);
        const obsBinSrc = path.join(resolvedIn, "tracks", `obs_${trackId}.obsz`);
        if (fs.existsSync(obsJsonSrc)) {
          const obsObj = JSON.parse(fs.readFileSync(obsJsonSrc, "utf8"));
          fs.writeFileSync(
            path.join(outTracksDir, `obs_${trackId}.obsz`),
            wrapKobs(obsObj, compressionLevel)
          );
          hasObs = true;
        } else {
          hasObs = copyIfExists(obsBinSrc, path.join(outTracksDir, `obs_${trackId}.obsz`));
        }
      }

      if (hasGraph) {
        manifestEntry.courseGraph = true;
      }
      tracksOut[trackId] = manifestEntry;

      converted.push({
        trackId,
        sourceKind: src.kind,
        meshCount: stats.meshCount,
        vertexCount: stats.vertexCount,
        triangleCount: stats.triangleCount,
        ktrkBytes: rawKtrk.byteLength,
        ktkzBytes: ktkzBytes.byteLength,
        hasGraph,
        hasObs,
        hasWarpConfig: Boolean(warpConfigOut.tracks[trackId]),
        canonicalKtrkSha256: sha256Hex(rawKtrk),
      });
    } catch (err) {
      skippedTracks.push({
        trackId,
        sourcePath: src.filePath,
        reason: err && err.message ? err.message : String(err),
      });
    }
  }

  const defaultTrackId =
    (existingTracksDoc && existingTracksDoc.default && tracksOut[existingTracksDoc.default]
      ? existingTracksDoc.default
      : null) ||
    (tracksOut.village_R01 ? "village_R01" : Object.keys(tracksOut)[0] || null);

  fs.writeFileSync(
    path.join(resolvedOut, "tracks.json"),
    JSON.stringify({ default: defaultTrackId, mirrorX: Boolean(mirrorX), tracks: tracksOut }, null, 2) + "\n",
    "utf8"
  );

  // Write generated/merged shared sidecars when populated
  if (Object.keys(trackStartOut.tracks).length > 0) {
    fs.writeFileSync(
      path.join(resolvedOut, "track-start.json"),
      JSON.stringify(trackStartOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(path.join(resolvedIn, "track-start.json"), path.join(resolvedOut, "track-start.json"));
  }

  if (Object.keys(trackPropsOut.tracks).length > 0) {
    fs.writeFileSync(
      path.join(resolvedOut, "track-properties.json"),
      JSON.stringify(trackPropsOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(
      path.join(resolvedIn, "track-properties.json"),
      path.join(resolvedOut, "track-properties.json")
    );
  }

  if (Object.keys(trackSurfacesOut.tracks).length > 0) {
    fs.writeFileSync(
      path.join(resolvedOut, "track-surfaces.json"),
      JSON.stringify(trackSurfacesOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(
      path.join(resolvedIn, "track-surfaces.json"),
      path.join(resolvedOut, "track-surfaces.json")
    );
  }

  if (
    Object.keys(railPolylineOut.tracks).length > 0 ||
    Object.keys(railPolylineOut.elementGraphs).length > 0
  ) {
    fs.writeFileSync(
      path.join(resolvedOut, "rail-polyline.json"),
      JSON.stringify(railPolylineOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(
      path.join(resolvedIn, "rail-polyline.json"),
      path.join(resolvedOut, "rail-polyline.json")
    );
  }

  if (Object.keys(railSurfacesOut.tracks).length > 0) {
    fs.writeFileSync(
      path.join(resolvedOut, "rail-surfaces.json"),
      JSON.stringify(railSurfacesOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(
      path.join(resolvedIn, "rail-surfaces.json"),
      path.join(resolvedOut, "rail-surfaces.json")
    );
  }

  if (Object.keys(warpConfigOut.tracks).length > 0) {
    fs.writeFileSync(
      path.join(resolvedOut, "warp-config.json"),
      JSON.stringify(warpConfigOut, null, 2) + "\n",
      "utf8"
    );
  } else {
    copyIfExists(
      path.join(resolvedIn, "warp-config.json"),
      path.join(resolvedOut, "warp-config.json")
    );
  }
  copyIfExists(
    path.join(resolvedIn, "warpnext-cameras.json"),
    path.join(resolvedOut, "warpnext-cameras.json")
  );

  // Convert unpacked kart directories (`kart_/`, `kart/`) and copy pre-converted `karts/*.json`
  let kartsConverted = 0;
  let kartsCopied = 0;
  let skippedKarts = [];
  if (!skipKarts) {
    const outKartsDir = path.join(resolvedOut, "karts");
    const kartRes = convertAllUnpackedKarts(resolvedIn, outKartsDir, {
      kartsFilter,
      write: true,
    });
    kartsCopied = kartRes.kartsCopiedFromJson || 0;
    const totalFromRes = Number.isInteger(kartRes.kartsConverted) ? kartRes.kartsConverted : 0;
    kartsConverted = Math.max(0, totalFromRes - kartsCopied);
    skippedKarts = kartRes.skipped || [];
  }

  // Write non-hashed local art source hint (ignored by official-hashes.mjs)
  writePackArtSourceHint(resolvedOut, resolvedIn);

  return {
    ok: true,
    inDir: resolvedIn,
    outDir: resolvedOut,
    artHintPath: path.join(resolvedOut, ".local-art-source.json"),
    tracksConverted: converted.length,
    kartsConverted,
    kartsCopied,
    kartsTotal: kartsConverted + kartsCopied,
    crossoverTracksSkipped,
    skippedTracks,
    skippedKarts,
    tracks: converted,
  };
}

function parseCliArgs(argv) {
  const opts = {
    inDir: "",
    outDir: "",
    tracks: null,
    karts: null,
    mirrorX: true,
    compressionLevel: 6,
    includeCrossover: false,
    skipKarts: false,
    saveConfig: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--no-mirror-x") opts.mirrorX = false;
    else if (a === "--include-crossover") opts.includeCrossover = true;
    else if (a === "--skip-karts") opts.skipKarts = true;
    else if (a === "--save-config") opts.saveConfig = true;
    else if (a === "--in" && argv[i + 1]) opts.inDir = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.outDir = argv[++i];
    else if (a === "--tracks" && argv[i + 1]) {
      opts.tracks = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--karts" && argv[i + 1]) {
      opts.karts = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--level" && argv[i + 1]) {
      opts.compressionLevel = Math.max(1, Math.min(9, Math.trunc(Number(argv[++i]) || 6)));
    } else {
      throw new Error(`Unknown argument for convert: ${a}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`ReKart Arena — Zero-Key Unpacked Geometry & Kart Converter

Converts locally unpacked (already-decrypted) track geometry (.1s / .ktrk / open JSON),
physics sidecars (start poses, lap counts, surfaces, course graphs, obstacles, rails),
and vehicle parameters (param*.xml/.kml/.bml + model.1s collision bounds) into a
canonical BYOA AssetPack ready for \`rekart-arena init --pack\`.
Ships ZERO decryption keys and ZERO commercial assets.

Usage:
  node arena/cli/rekart-arena.mjs convert --in <unpacked-dir> --out <pack-dir> [options]

Options:
  --in <dir>           User-unpacked client directory (refuses encrypted archives)
  --out <dir>          Destination intermediate BYOA AssetPack directory
  --tracks <a,b>       Optional comma-separated track ID filter
  --karts <a,b>        Optional comma-separated kart ID filter
  --level <1..9>       Deflate compression level (default: 6; hashes are compression-invariant)
  --no-mirror-x        Set default mirrorX=false for tracks lacking tracks.json
  --include-crossover  Include excluded third-party crossover themes during conversion
  --skip-karts         Skip vehicle parameter conversion
  --save-config        Save packDir (--out) & artDir (--in) into .rekart-arena.local.json
  --json               Print structured JSON summary`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.inDir || !opts.outDir) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  const res = convertUnpackedDirectory({
    inDir: opts.inDir,
    outDir: opts.outDir,
    tracksFilter: opts.tracks,
    kartsFilter: opts.karts,
    mirrorX: opts.mirrorX,
    compressionLevel: opts.compressionLevel,
    includeCrossover: opts.includeCrossover,
    skipKarts: opts.skipKarts,
  });
  if (opts.saveConfig) {
    const saved = writeLocalConfig({ packDir: res.outDir, artDir: res.inDir });
    res.localConfigPath = saved.path;
  }
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const parts = [
      `tracks=${res.tracksConverted}`,
      `karts=${res.kartsTotal} (converted=${res.kartsConverted}, copied=${res.kartsCopied})`,
    ];
    if (res.crossoverTracksSkipped.length > 0) {
      parts.push(`crossoverSkipped=${res.crossoverTracksSkipped.length}`);
    }
    if (res.skippedTracks.length > 0) {
      parts.push(`skippedTracks=${res.skippedTracks.length}`);
    }
    if (res.skippedKarts.length > 0) {
      parts.push(`skippedKarts=${res.skippedKarts.length}`);
    }
    if (res.localConfigPath) {
      parts.push(`config=${res.localConfigPath}`);
    }
    console.log(`PASS convert ${parts.join(" ")} out=${res.outDir}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`FAIL convert: ${err.message || err}`);
    process.exit(1);
  }
}
