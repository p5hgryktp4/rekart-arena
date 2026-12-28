/*
 * Pure REKART_PHYS `.ksv` replay container codec & adapter -> `rekart-ghost-lap` v1.
 *
 * Container layout (versions v9..v12):
 *
 *   1. Outer envelope:
 *        u32  payloadLen          (bytes after this 4B field)
 *        u8   magic               (0x53 'S')
 *        u8   flags               (bit0 = zlib compressed, bit1 = 64B XOR-framed replay container header)
 *        u32  expectedAdler32     (adler32(raw, seed=0))
 *        u32  key                 (present iff flags & 2; default 0x36699336)
 *        u32  uncompressedLen     (present iff flags & 1)
 *        u8[] payload             (64B repeating XOR table:
 *                                   kt[0] = key ^ 0x8473fbc1,
 *                                   kt[i] = kt[i-1] - 0x7b8c043f mod 2^32,
 *                                   followed by zlib stream)
 *
 *   2. Inner stream (`KsvFormat9..12Header` + `KSV v9..12`):
 *        Header hashes:
 *          v9  = 0x39d40673 (0 trailing bytes after blob)  -> Data 0x1943042a
 *          v10 = 0x3f0e069b (1 trailing byte  after blob)  -> Data 0x1d8d0452
 *          v11 = 0x3f15069c (2 trailing bytes after blob)  -> Data 0x1d8e0453
 *          v12 = 0x3f1c069d (3 trailing bytes after blob)  -> Data 0x1d8f0454
 *        PlayerInfo:
 *          wstr name, wstr club, u16[14] equip ([0]=characterId, [1]=kartPaintId, [2]=characterColorId, [3]=kartItemId),
 *          wstr pet/extra, u8[2], u16[6], u16[2].
 *
 *   3. Per-frame RecordStamp (18B standard / 20B when trackMaxZ > 1500):
 *        u16  tick                -> timeMs = tick * 100
 *        i16  xRaw, yRaw          -> x = xRaw / 10.0, y = yRaw / 10.0
 *        i16|i32 zRaw             -> z = zRaw / 50.0 + 590.0
 *        i16  qw, qx, qy, qz      -> normalized [qw, qx, qy, qz] / 10000.0
 *        u16  status              -> packed status flags:
 *                                    bits 0..2:
 *                                      0=idle, 1=normal/item(3/5..8), 2=team(4), 3=drift-mini(2),
 *                                      4=stage(18), 5=boost-pad(13), 6=boost-pad-impulse(14), 7=start/after(1)
 *                                    bit  7 (0x0080): drift active
 *                                    when (status & 0x0700) === 0:
 *                                      bit 12 (0x1000): dual primed/firing
 *                                      bit 13 (0x2000): dual active (`actionState === 10`)
 *                                      bit 15 (0x8000): V1/X Exceed (`instAccel`) active
 *
 * Pure ES module: no DOM, no Three.js, runs identically in Node and Browser.
 */

import { unzlibSync, zlibSync } from "../vendor/fflate.js";
import {
  KART_CATALOG_TUPLES,
  getActiveCatalogPackId,
} from "../engine/catalog-metadata.js";
import { buildRekartPhysVisualSteerModel } from "../engine/kart-steer.js";
import {
  createGhostRecord,
  decodeFrameBufferBase64,
  encodeFrameBufferBase64,
  encodeFrames,
  frameCount,
  GHOST_FLAGS,
  readFrame,
} from "./ghost-schema.js";
import { GhostPlayback } from "./ghost-player.js";

export const KSV_ENVELOPE_MAGIC = 0x53; // 'S'
export const KSV_DEFAULT_KEY = 0x36699336;
export const KSV_XOR_SEED = 0x8473fbc1;
export const KSV_XOR_STEP = 0x7b8c043f;
export const KSV_TICK_MS = 100;
/** Official pre-GO countdown duration recorded in `.ksv` files (70 ticks = 7000 ms). */
export const KSV_COUNTDOWN_MS = 7000;
export const KSV_XY_SCALE = 10.0;
export const KSV_Z_SCALE = 50.0;
export const KSV_Z_OFFSET = 590.0;
export const KSV_QUAT_SCALE = 10000.0;
/** Optional default track IDs whose elevation range requires 20-byte wide-Z (`i32`) stamp records. */
export const KSV_WIDE_Z_TRACK_IDS = Object.freeze([]);
/** Standard `.ksv` region codes accepted by compatible loaders (`0x002F`, `0x00F1`). */
export const KSV_REKART_PHYS_ALLOWED_REGION_CODES = Object.freeze([0x002f, 0x00f1]);

/** Official classic protagonist `driverId -> characterItemId` fallback table (aligns with `arena-appearance.js`). */
export const KSV_CLASSIC_CHARACTER_ITEM_IDS = Object.freeze({
  dao: 2,
  dizni: 3,
  ethi: 4,
  kephi: 5,
  marid: 6,
  mos: 7,
  uni: 8,
});

/** Official `.ksv` header `modeBytes[1]` contest/mode enum. */
export const KSV_CONTEST_TYPES = Object.freeze({
  INVALID: 0,
  SPEED_INDIVIDUAL: 1,
  ITEM_INDIVIDUAL: 2,
  SPEED_TEAM: 3,
  ITEM_TEAM: 4,
  SPEED_SCHOOL: 5,
  ITEM_SCHOOL: 6,
  FLAG_TEAM: 7,
  FLAG_INDIVIDUAL: 8,
  TIME_ATTACK: 9,
});

const KSV_DATE_EPOCH_MS = Date.UTC(1900, 0, 1);

/**
 * Pack a timestamp into the official 32-bit `.ksv` recording date/time word:
 *   - low  u16: whole days since 1900-01-01
 *   - high u16: `(hour * 3600 + minute * 60 + second) >>> 2` (4-second units)
 */
export function encodeKsvDateTime(dateInput = new Date(), { utc = false } = {}) {
  const rawDate = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const d = Number.isNaN(rawDate.getTime()) ? new Date() : rawDate;
  const dayStartMs = utc
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
    : Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const secOfDay = utc
    ? (d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds())
    : (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds());
  const days = Math.max(0, Math.min(0xffff, Math.floor((dayStartMs - KSV_DATE_EPOCH_MS) / 86400000)));
  const time4s = ((secOfDay >>> 2) & 0xffff);
  return (((time4s << 16) | days) >>> 0);
}

/** Unpack the official 32-bit `.ksv` recording date/time word. */
export function decodeKsvDateTime(packedU32) {
  const v = Number(packedU32) >>> 0;
  const days = v & 0xffff;
  const time4s = (v >>> 16) & 0xffff;
  const seconds = time4s * 4;
  const dateIso = new Date(KSV_DATE_EPOCH_MS + days * 86400000).toISOString().slice(0, 10);
  const hh = Math.floor(seconds / 3600);
  const mm = Math.floor((seconds % 3600) / 60);
  const ss = seconds % 60;
  const timeIso = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  return { days, time4s, seconds, dateIso, timeIso };
}

/** Format header-hash -> version & trailing-byte count after header blob. */
export const KSV_HEADER_VERSIONS = Object.freeze({
  0x39d40673: Object.freeze({ version: 9, name: "KsvFormat9Header", dataHash: 0x1943042a, extraBytes: 0 }),
  0x3f0e069b: Object.freeze({ version: 10, name: "KsvFormat10Header", dataHash: 0x1d8d0452, extraBytes: 1 }),
  0x3f15069c: Object.freeze({ version: 11, name: "KsvFormat11Header", dataHash: 0x1d8e0453, extraBytes: 2 }),
  0x3f1c069d: Object.freeze({ version: 12, name: "KsvFormat12Header", dataHash: 0x1d8f0454, extraBytes: 3 }),
});

export const KSV_DATA_HASHES = Object.freeze({
  0x1943042a: 9,
  0x1d8d0452: 10,
  0x1d8e0453: 11,
  0x1d8f0454: 12,
});

export const KSV_VERSION_INFO = Object.freeze(
  Object.fromEntries(
    Object.entries(KSV_HEADER_VERSIONS).map(([hashStr, info]) => [
      info.version,
      Object.freeze({
        version: info.version,
        name: info.name,
        headerHash: Number(hashStr) >>> 0,
        dataHash: info.dataHash >>> 0,
        extraBytes: info.extraBytes,
      }),
    ]),
  ),
);

function bytesToBase64(bytes) {
  if (!bytes || bytes.length === 0) return "";
  return encodeFrameBufferBase64(bytes);
}

function base64ToBytes(base64) {
  if (typeof base64 !== "string" || base64.length === 0) return new Uint8Array(0);
  return new Uint8Array(decodeFrameBufferBase64(base64));
}

function encodeU16ArrayBase64(values) {
  if (!values || values.length === 0) return "";
  const buf = new ArrayBuffer(values.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < values.length; i += 1) {
    view.setUint16(i * 2, (values[i] || 0) & 0xffff, true);
  }
  return encodeFrameBufferBase64(buf);
}

function decodeU16ArrayBase64(base64) {
  const bytes = base64ToBytes(base64);
  if (bytes.length < 2) return null;
  const count = Math.floor(bytes.length / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getUint16(i * 2, true);
  }
  return out;
}

let cachedCatalogPackId = null;
let cachedCatalogCount = -1;
let cachedItemIdToKartId = new Map();
let cachedKartIdToItemId = new Map();
let cachedKartIdLowerToItemId = new Map();

function ensureKartItemMaps() {
  const packId = getActiveCatalogPackId();
  const keys = Object.keys(KART_CATALOG_TUPLES);
  if (packId === cachedCatalogPackId && keys.length === cachedCatalogCount) {
    return;
  }
  const byItem = new Map();
  const byId = new Map();
  const byLower = new Map();
  for (const kartId of keys) {
    const tuple = KART_CATALOG_TUPLES[kartId];
    if (Array.isArray(tuple) && tuple.length >= 5) {
      const itemId = tuple[4];
      if (Number.isInteger(itemId) && itemId > 0) {
        if (!byItem.has(itemId)) byItem.set(itemId, kartId);
        if (!byId.has(kartId)) byId.set(kartId, itemId);
        const low = kartId.toLowerCase();
        if (!byLower.has(low)) byLower.set(low, itemId);
      }
    }
  }
  cachedCatalogPackId = packId;
  cachedCatalogCount = keys.length;
  cachedItemIdToKartId = byItem;
  cachedKartIdToItemId = byId;
  cachedKartIdLowerToItemId = byLower;
}

/** Map numeric REKART_PHYS kart `itemId` -> canonical `kartId` (or null if unknown). */
export function resolveKartIdByItemId(itemId) {
  if (!Number.isInteger(itemId) || itemId <= 0) return null;
  ensureKartItemMaps();
  return cachedItemIdToKartId.get(itemId) || null;
}

/** Reverse map canonical `kartId` -> numeric REKART_PHYS kart `itemId` (case-insensitive; 0 if unknown). */
export function resolveKartItemId(kartId) {
  if (typeof kartId !== "string" || !kartId) return 0;
  ensureKartItemMaps();
  const clean = kartId.trim();
  if (!clean) return 0;
  return cachedKartIdToItemId.get(clean) || cachedKartIdLowerToItemId.get(clean.toLowerCase()) || 0;
}

/** Build numeric character `itemId` -> `driverId` lookup from `character-colors.json`. */
export function buildCharacterItemMap(characterColorTable) {
  const map = new Map();
  for (const [driverId, id] of Object.entries(KSV_CLASSIC_CHARACTER_ITEM_IDS)) {
    map.set(id, driverId);
  }
  const chars = characterColorTable && characterColorTable.characters;
  if (!chars || typeof chars !== "object") return map;
  for (const [driverId, entry] of Object.entries(chars)) {
    const id = entry && entry.itemId;
    if (Number.isInteger(id) && id > 0 && !map.has(id)) {
      map.set(id, driverId);
    }
  }
  return map;
}

/** Reverse map `driverId` -> numeric character `itemId` (case-insensitive, with classic 8-driver fallback; 0 if unknown). */
export function resolveCharacterItemId(driverId, characterColorTable) {
  if (typeof driverId !== "string" || !driverId) return 0;
  const clean = driverId.trim();
  if (!clean) return 0;
  const low = clean.toLowerCase();
  const chars = characterColorTable && characterColorTable.characters;
  if (chars && typeof chars === "object") {
    const direct = chars[clean];
    if (direct && Number.isInteger(direct.itemId) && direct.itemId > 0) {
      return direct.itemId;
    }
    for (const [key, entry] of Object.entries(chars)) {
      if (key.toLowerCase() === low && entry && Number.isInteger(entry.itemId) && entry.itemId > 0) {
        return entry.itemId;
      }
    }
  }
  return KSV_CLASSIC_CHARACTER_ITEM_IDS[low] || 0;
}

/**
 * UTF-16LE string hash using Adler-32(seed=0),
 * remapping `0 -> 1` and `0xffffffff -> 2` (empty string -> `0`).
 */
export function ksvHashWstr(str) {
  if (typeof str !== "string" || str.length === 0) return 0;
  const bytes = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >>> 8) & 0xff;
  }
  const h = rekartPhysAdler32(bytes, 0) >>> 0;
  if (h === 0) return 1;
  if (h === 0xffffffff) return 2;
  return h;
}

/** Sum of `ksvHashWstr(player.name)` across all header players. */
export function computeKsvHeaderHash(players) {
  let sum = 0;
  if (!Array.isArray(players)) return 0;
  for (let i = 0; i < players.length; i += 1) {
    const name = players[i] && typeof players[i].name === "string" ? players[i].name : "";
    sum = (sum + ksvHashWstr(name)) >>> 0;
  }
  return sum;
}

/**
 * Integrity hash over all racers' `RecordStamp.status` words.
 * Even stamp index adds `status`, odd stamp index adds `(status << 16)`.
 */
export function computeKsvDataHash(racers) {
  let sum = 0;
  if (!Array.isArray(racers)) return 0;
  for (let i = 0; i < racers.length; i += 1) {
    const stamps = Array.isArray(racers[i]) ? racers[i] : (racers[i] && racers[i].stamps);
    if (!Array.isArray(stamps)) continue;
    for (let j = 0; j < stamps.length; j += 1) {
      const s = (stamps[j] && Number(stamps[j].status) || 0) & 0xffff;
      sum = (sum + ((j & 1) ? ((s << 16) >>> 0) : s)) >>> 0;
    }
  }
  return sum;
}

/** Adler-32 with initial seed `0` (NOT zlib's default `1`). */
export function rekartPhysAdler32(bytes, seed = 0) {
  const MOD = 65521;
  let a = seed & 0xffff;
  let b = (seed >>> 16) & 0xffff;
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    let chunk = Math.min(len - i, 5552);
    while (chunk-- > 0) {
      a += bytes[i++];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

/** Expand 4-byte KSV key into the 64-byte repeating XOR mask. */
export function expandKsvXorMask(key) {
  const mask = new Uint8Array(64);
  const view = new DataView(mask.buffer);
  let cur = ((key >>> 0) ^ KSV_XOR_SEED) >>> 0;
  view.setUint32(0, cur, true);
  for (let i = 1; i < 16; i += 1) {
    cur = (cur - KSV_XOR_STEP) >>> 0;
    view.setUint32(i * 4, cur, true);
  }
  return mask;
}

/** Quick magic check for distinguishing `.ksv` binary payloads from JSON tapes. */
export function isKsvBytes(input) {
  const bytes = toUint8Array(input);
  if (bytes.length < 18) return false;
  if (bytes[4] !== KSV_ENVELOPE_MAGIC) return false;
  const flags = bytes[5];
  if ((flags & ~0x03) !== 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pktLen = view.getUint32(0, true);
  return pktLen > 0 && pktLen <= bytes.length - 4;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error("ksv-codec: expected ArrayBuffer or TypedArray");
}

/**
 * Decode and inflate replay stream from a REKART_PHYS `.ksv` binary envelope.
 * Verifies exact uncompressed size and Adler-32 checksum (fail-closed).
 */
export function decryptKsvEnvelope(input) {
  const bytes = toUint8Array(input);
  if (bytes.length < 10) {
    throw new Error(`ksv-codec: file too short (${bytes.length} bytes)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pktLen = view.getUint32(0, true);
  if (pktLen < 6 || pktLen > bytes.length - 4) {
    throw new Error(`ksv-codec: invalid packet length ${pktLen} (file ${bytes.length} bytes)`);
  }
  const magic = bytes[4];
  if (magic !== KSV_ENVELOPE_MAGIC) {
    throw new Error(`ksv-codec: unexpected envelope magic 0x${magic.toString(16)} (expected 0x53)`);
  }
  const flags = bytes[5];
  if ((flags & ~0x03) !== 0) {
    throw new Error(`ksv-codec: unsupported envelope flags 0x${flags.toString(16)}`);
  }
  const expectedChecksum = view.getUint32(6, true);
  let off = 10;
  const end = 4 + pktLen;
  let key = null;
  if (flags & 0x02) {
    if (off + 4 > end) throw new Error("ksv-codec: truncated encryption key");
    key = view.getUint32(off, true);
    off += 4;
  }
  let expectedRawLen = null;
  if (flags & 0x01) {
    if (off + 4 > end) throw new Error("ksv-codec: truncated uncompressed size");
    expectedRawLen = view.getUint32(off, true);
    off += 4;
  }
  let payload = bytes.subarray(off, end);
  if (flags & 0x02) {
    const mask = expandKsvXorMask(key);
    const dec = new Uint8Array(payload.length);
    for (let i = 0; i < payload.length; i += 1) {
      dec[i] = payload[i] ^ mask[i & 63];
    }
    payload = dec;
  }
  let raw = payload;
  if (flags & 0x01) {
    try {
      raw = unzlibSync(payload);
    } catch (err) {
      throw new Error(`ksv-codec: zlib inflate failed (${err && err.message ? err.message : err})`);
    }
    if (raw.length !== expectedRawLen) {
      throw new Error(`ksv-codec: inflated length ${raw.length} != header ${expectedRawLen}`);
    }
    if (payload.length >= 6) {
      const zView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const zTrailer = zView.getUint32(payload.length - 4, false);
      const zActual = rekartPhysAdler32(raw, 1);
      if (zTrailer !== zActual) {
        throw new Error(
          `ksv-codec: zlib trailer Adler-32 mismatch 0x${zActual.toString(16)} != 0x${zTrailer.toString(16)}`,
        );
      }
    }
  }
  const actualChecksum = rekartPhysAdler32(raw, 0);
  if (actualChecksum !== expectedChecksum) {
    throw new Error(
      `ksv-codec: Adler-32 mismatch 0x${actualChecksum.toString(16)} != 0x${expectedChecksum.toString(16)}`,
    );
  }
  return {
    raw,
    envelope: {
      pktLen,
      magic,
      flags,
      checksum: expectedChecksum,
      key,
      rawLen: raw.length,
    },
  };
}

class BinaryReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  _need(n) {
    if (this.offset + n > this.bytes.length) {
      throw new Error(`ksv-codec: unexpected EOF at 0x${this.offset.toString(16)} (need ${n}, rem ${this.remaining})`);
    }
  }

  u8() {
    this._need(1);
    return this.bytes[this.offset++];
  }

  u16() {
    this._need(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16() {
    this._need(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32() {
    this._need(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32() {
    this._need(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  bytesSlice(n) {
    this._need(n);
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  wstr() {
    const charLen = this.u32();
    if (charLen > 4096) {
      throw new Error(`ksv-codec: unreasonable UTF-16 string length ${charLen} at 0x${(this.offset - 4).toString(16)}`);
    }
    const byteLen = charLen * 2;
    this._need(byteLen);
    let out = "";
    for (let i = 0; i < charLen; i += 1) {
      out += String.fromCharCode(this.view.getUint16(this.offset + i * 2, true));
    }
    this.offset += byteLen;
    return out;
  }
}

/** Status unpacker LUT: `.ksv` `status & 7` -> `actionState`. */
const KSV_BOOST_CODE_TO_ACTION_STATE = Object.freeze([0, 3, 4, 2, 18, 13, 14, 1]);

const KSV_DEFAULT_STEER_KART_META = Object.freeze({
  core: Object.freeze({ maxSteer: 10.0, steerConstraint: 24.61 }),
});
const KSV_YAW_FALLBACK_GAIN = 0.12;
const KSV_YAW_FALLBACK_MAX_RAD = (10.0 * Math.PI) / 180;

/**
 * Decode `.ksv` `statusFlags` bits 3..6 (`((animState - 3) & 0xF) << 3`) into
 * signed REKART_PHYS steering input: `+1` left (`animState` 4/6/8), `-1` right
 * (`animState` 5/7/9), or `0` when straight or masked by a higher-priority
 * animation state (e.g. `14` boost crouch).
 */
export function ksvStatusToSteerDir(status) {
  const code = ((Number(status) >>> 0) >> 3) & 0x0f;
  if (code === 0) return 0;
  const animState = code + 3;
  if (animState === 4 || animState === 6 || animState === 8) return 1;
  if (animState === 5 || animState === 7 || animState === 9) return -1;
  return 0;
}

/**
 * Decode `.ksv` `statusFlags` into the corresponding `actionState`.
 */
export function ksvStatusToActionState(status) {
  const s = Number(status) >>> 0;
  if ((s & 0x0700) === 0 && (s & 0x2000) !== 0) {
    return 10;
  }
  return KSV_BOOST_CODE_TO_ACTION_STATE[s & 0x07];
}

/**
 * Decode `.ksv` `statusFlags` into `rekart-ghost-lap` v1 flags.
 *
 * `bits 0..2` boost code mapping:
 *   0 = idle
 *   1 = normal/item/super boost (`actionState` 3/5..8)
 *   2 = team boost (`actionState` 4)
 *   3 = drift-exit mini-boost (`actionState` 2)
 *   4 = stage/perfect boost (`actionState` 18)
 *   5 = boost pad (`actionState` 13)
 *   6 = boost pad / impulse (`actionState` 14)
 *   7 = start/after boost (`actionState` 1)
 */
export function ksvStatusToGhostFlags(status) {
  const s = Number(status) >>> 0;
  let flags = GHOST_FLAGS.grounded;
  const boostCode = s & 0x07;
  if (boostCode === 3) {
    // `actionState === 2`: drift-exit mini-boost.
    flags |= GHOST_FLAGS.instantBoostActive;
  } else if (boostCode === 5 || boostCode === 6) {
    // `actionState === 13/14`: surface boost pad.
    flags |= GHOST_FLAGS.padBoost;
  } else if (boostCode === 7) {
    // `actionState === 1`: start/after boost (no transform wings).
    flags |= GHOST_FLAGS.boostActive;
  } else if (boostCode === 1 || boostCode === 2 || boostCode === 4) {
    // `actionState` 3/4/18: active nitro/team/stage boost.
    // `.ksv` has no dedicated transformActive bit; transform karts derive wings from boost actionState.
    flags |= GHOST_FLAGS.boostActive | GHOST_FLAGS.transformActive | GHOST_FLAGS.transformVisual;
  }
  if (s & 0x0080) {
    flags |= GHOST_FLAGS.driftSlip | GHOST_FLAGS.driftInput;
  }
  const steerDir = ksvStatusToSteerDir(s);
  if (steerDir > 0) {
    flags |= GHOST_FLAGS.inputLeft;
  } else if (steerDir < 0) {
    flags |= GHOST_FLAGS.inputRight;
  }
  // When bits 8..10 are zero (no item-slot event),
  // bits 12, 13, 15 carry speed-mode dual/Exceed flags.
  if ((s & 0x0700) === 0) {
    if (s & 0x1000) {
      // dual booster primed/firing.
      flags |= GHOST_FLAGS.dualBurst;
    }
    if (s & 0x2000) {
      // `actionState === 10`: dual booster active.
      flags |= GHOST_FLAGS.boostActive | GHOST_FLAGS.dualBurst | GHOST_FLAGS.transformActive | GHOST_FLAGS.transformVisual;
    }
    if (s & 0x8000) {
      // V1/X Exceed (`instAccel`) active.
      flags |= GHOST_FLAGS.dualBurst | GHOST_FLAGS.transformActive | GHOST_FLAGS.transformVisual;
    }
  }
  return flags;
}

/**
 * Inverse of `ksvStatusToGhostFlags`:
 * Pack `rekart-ghost-lap` flags (or snapshot fields) into `u16 status`.
 */
export function ghostFlagsToKsvStatus(flagsOrFrame) {
  let boost = false;
  let inst = false;
  let drift = false;
  let dual = false;
  let transform = false;
  let padBoost = false;
  let exceed = false;
  let explicitAction = null;
  let steerDir = 0; // -1 = left, +1 = right
  if (typeof flagsOrFrame === "number") {
    const f = flagsOrFrame >>> 0;
    boost = !!(f & GHOST_FLAGS.boostActive);
    inst = !!(f & GHOST_FLAGS.instantBoostActive);
    drift = !!(f & (GHOST_FLAGS.driftSlip | GHOST_FLAGS.driftInput | GHOST_FLAGS.driftTrigger));
    dual = !!(f & GHOST_FLAGS.dualBurst);
    transform = !!(f & (GHOST_FLAGS.transformActive | GHOST_FLAGS.transformVisual));
    padBoost = !!(f & GHOST_FLAGS.padBoost);
    const leftKey = !!(f & GHOST_FLAGS.inputLeft);
    const rightKey = !!(f & GHOST_FLAGS.inputRight);
    if (leftKey && !rightKey) steerDir = -1;
    else if (rightKey && !leftKey) steerDir = 1;
  } else if (flagsOrFrame && typeof flagsOrFrame === "object") {
    boost = Boolean(flagsOrFrame.boostActive);
    inst = Boolean(flagsOrFrame.instantBoostActive);
    drift = Boolean(flagsOrFrame.driftSlip || flagsOrFrame.driftInput || flagsOrFrame.driftTrigger);
    dual = Boolean(flagsOrFrame.dualBurst);
    transform = Boolean(flagsOrFrame.transformActive || flagsOrFrame.transformVisual);
    padBoost = Boolean(flagsOrFrame.padBoost);
    exceed = Boolean(flagsOrFrame.exceedActive);
    if (Number.isInteger(flagsOrFrame.actionState)) {
      explicitAction = flagsOrFrame.actionState;
    }
    const leftKey = Boolean(flagsOrFrame.inputLeft);
    const rightKey = Boolean(flagsOrFrame.inputRight);
    if (leftKey && !rightKey) steerDir = -1;
    else if (rightKey && !leftKey) steerDir = 1;
    else if (Number.isFinite(Number(flagsOrFrame.steerAngle))) {
      const sa = Number(flagsOrFrame.steerAngle);
      if (sa < -0.08) steerDir = -1;
      else if (sa > 0.08) steerDir = 1;
    }
  }
  let status = 0;
  if (explicitAction !== null && explicitAction !== 0) {
    if (explicitAction === 1) status |= 7;
    else if (explicitAction === 2) status |= 3;
    else if (explicitAction === 3 || (explicitAction >= 5 && explicitAction <= 8)) status |= 1;
    else if (explicitAction === 4) status |= 2;
    else if (explicitAction === 10) status |= 0x2000;
    else if (explicitAction === 13) status |= 5;
    else if (explicitAction === 14) status |= 6;
    else if (explicitAction === 18) status |= 4;
  } else if (padBoost) {
    status |= 5;      // `actionState === 13` boost pad
  } else if (boost && dual) {
    status |= 0x2000; // `actionState === 10` dual booster
  } else if (boost && transform) {
    status |= 1;      // `actionState === 3` normal/transform boost
  } else if (boost) {
    status |= 7;      // `actionState === 1` non-transform/start boost
  } else if (inst) {
    status |= 3;      // `actionState === 2` drift mini-boost
  }
  if (steerDir !== 0) {
    // bits 3..6 = ((animState - 3) & 0xF) << 3
    // animState: 4=steer-left, 5=steer-right, 6=drift-left, 7=drift-right
    const animState = drift ? (steerDir < 0 ? 6 : 7) : (steerDir < 0 ? 4 : 5);
    status |= ((animState - 3) & 0x0f) << 3;
  }
  if (drift) status |= 0x0080;
  if (exceed || (dual && !boost && transform)) {
    status |= 0x8000; // V1/X Exceed active
  } else if (dual && !boost) {
    status |= 0x1000; // dual primed
  }
  return status & 0xffff;
}

function readPlayerInfo(r) {
  const name = r.wstr();
  const club = r.wstr();
  const equip = [];
  for (let i = 0; i < 14; i += 1) equip.push(r.u16());
  const extraStr = r.wstr();
  const flagsByte0 = r.u8();
  const flagsByte1 = r.u8();
  const parts = [];
  for (let i = 0; i < 6; i += 1) parts.push(r.u16());
  const tail0 = r.u16();
  const tail1 = r.u16();
  return {
    name,
    club,
    characterItemId: equip[0],
    paintItemId: equip[1],
    characterColorItemId: equip[2],
    kartItemId: equip[3],
    equip,
    extraStr,
    flagsBytes: [flagsByte0, flagsByte1],
    parts,
    tail: [tail0, tail1],
  };
}

function detectStampStride(rawBytes, startOffset, racerCount) {
  // Each racer block is `u32 stampCount` followed by `stampCount * stride` bytes.
  // Uses 18 bytes (`i16 z`) when trackMaxZ <= 1500, or 20 bytes (`i32 z`) when > 1500.
  for (const stride of [18, 20]) {
    let off = startOffset;
    let ok = true;
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    for (let i = 0; i < racerCount; i += 1) {
      if (off + 4 > rawBytes.length) { ok = false; break; }
      const count = view.getUint32(off, true);
      off += 4;
      const bytesNeeded = count * stride;
      if (count > 200000 || off + bytesNeeded > rawBytes.length) { ok = false; break; }
      off += bytesNeeded;
    }
    if (ok && off === rawBytes.length) return stride;
  }
  return null;
}

/**
 * Parse a decoded, inflated REKART_PHYS KSV payload into structured header, players,
 * and decoded per-racer 3D stamp arrays.
 */
export function parseKsvRaw(rawBytes) {
  const bytes = toUint8Array(rawBytes);
  const r = new BinaryReader(bytes);
  const headerHash = r.u32();
  const verInfo = KSV_HEADER_VERSIONS[headerHash] || null;
  if (!verInfo) {
    throw new Error(`ksv-codec: unsupported KSV header hash 0x${headerHash.toString(16)}`);
  }

  const title = r.wstr();
  const regionCode = r.u16();
  const modeByte0 = r.u8();
  const modeByte1 = r.u8();
  const contestId = r.u32();
  const recordId = r.u32();
  const accountId = r.wstr();
  const recorderName = r.wstr();
  const tsLo = r.u32();
  const tsHi = r.u32();
  // Proven official KsvFormat9..12Header order:
  //   u8 isOfficial -> wstr description -> wstr trackId -> u32 headerFlags -> u32 bestTimeMs -> wstr contestImg
  const isOfficial = r.u8();
  const description = r.wstr();
  const trackId = r.wstr();
  const headerFlags = r.u32();
  const bestTimeMs = r.u32();
  const contestImg = r.wstr();
  const blobLen = r.u32();
  const blob = r.bytesSlice(blobLen);
  const extraBytes = [];
  for (let i = 0; i < verInfo.extraBytes; i += 1) extraBytes.push(r.u8());

  const playerCount = r.u32();
  if (playerCount > 16) {
    throw new Error(`ksv-codec: unreasonable playerCount ${playerCount}`);
  }
  const players = [];
  for (let i = 0; i < playerCount; i += 1) {
    players.push(readPlayerInfo(r));
  }

  const dataHash = r.u32();
  const dataVersion = KSV_DATA_HASHES[dataHash] || null;
  if (dataVersion === null) {
    throw new Error(`ksv-codec: unsupported KSV data hash 0x${dataHash.toString(16)}`);
  }
  const racerCount = r.u32();
  if (racerCount < 1 || racerCount > 16) {
    throw new Error(`ksv-codec: invalid racerCount ${racerCount}`);
  }
  const stampStride = detectStampStride(bytes, r.offset, racerCount);
  if (stampStride === null) {
    throw new Error("ksv-codec: unable to match 18B/20B RecordStamp layout to payload length");
  }
  const wideZ = stampStride === 20;

  const racers = [];
  for (let idx = 0; idx < racerCount; idx += 1) {
    const count = r.u32();
    const stamps = new Array(count);
    for (let f = 0; f < count; f += 1) {
      const tick = r.u16();
      const xRaw = r.i16();
      const yRaw = r.i16();
      const zRaw = wideZ ? r.i32() : r.i16();
      const qwRaw = r.i16();
      const qxRaw = r.i16();
      const qyRaw = r.i16();
      const qzRaw = r.i16();
      const status = r.u16();
      const qw = qwRaw / KSV_QUAT_SCALE;
      const qx = qxRaw / KSV_QUAT_SCALE;
      const qy = qyRaw / KSV_QUAT_SCALE;
      const qz = qzRaw / KSV_QUAT_SCALE;
      const qLen = Math.hypot(qw, qx, qy, qz) || 1;
      stamps[f] = {
        tick,
        tMs: tick * KSV_TICK_MS,
        xRaw,
        yRaw,
        zRaw,
        qwRaw,
        qxRaw,
        qyRaw,
        qzRaw,
        position: [
          xRaw / KSV_XY_SCALE,
          yRaw / KSV_XY_SCALE,
          zRaw / KSV_Z_SCALE + KSV_Z_OFFSET,
        ],
        orientation: [qw / qLen, qx / qLen, qy / qLen, qz / qLen],
        status,
      };
    }
    racers.push({
      racerIndex: idx,
      player: players[idx] || null,
      stamps,
    });
  }

  return {
    version: verInfo.version,
    headerHash,
    dataHash,
    stampStride,
    title,
    regionCode,
    modeBytes: [modeByte0, modeByte1],
    contestId,
    headerPlayerHash: contestId,
    recordId,
    accountId,
    recorderName,
    timestampRaw: [tsLo, tsHi],
    dataIntegrityHash: tsHi,
    isOfficial,
    unknownU8: isOfficial,
    description,
    trackId,
    unknownU32: headerFlags,
    headerFlags,
    bestTimeMs,
    contestImg,
    blob: new Uint8Array(blob),
    blobLength: blob.length,
    extraBytes,
    players,
    racers,
  };
}

/** Full binary `.ksv` parser: decode + inflate + verify Adler-32 + parse records. */
export function parseKsvFile(input) {
  const { raw, envelope } = decryptKsvEnvelope(input);
  const parsed = parseKsvRaw(raw);
  return { ...parsed, envelope };
}

function yawFromQuat(q) {
  const [w, x, y, z] = q;
  // Forward in REKART_PHYS Z-up: [-2(xy - wz), -(1 - 2(x^2 + z^2))]
  const fx = -2 * (x * y - w * z);
  const fy = -(1 - 2 * (x * x + z * z));
  return Math.atan2(fy, fx);
}

function wrapAngle(rad) {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function isOriginSentinel(stamp) {
  if (!stamp) return false;
  const [x, y, z] = stamp.position;
  return stamp.tMs === 0 && Math.abs(x) < 1e-4 && Math.abs(y) < 1e-4 && Math.abs(z) < 1e-4;
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function normalizeTrackTransform(tf) {
  if (!tf || typeof tf !== "object") return null;
  const centerX = Number(tf.centerX);
  const centerY = Number(tf.centerY);
  const groundZ = Number.isFinite(Number(tf.groundZ)) ? Number(tf.groundZ) : 0;
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) return null;
  return {
    centerX,
    centerY,
    groundZ,
    mirrorX: tf.mirrorX !== false,
  };
}

/**
 * Resolve the exact KTRK/KTKZ -> Web world transform matching
 * `RaceStage.computeTrackTransform` (`race-stage.js`) and `parseKtrk`
 * (`ktkz-parser.js`) from an explicit transform, track metadata, or tracks map.
 * Returns `null` when track metadata is unavailable (e.g., unknown post-REKART_PHYS track).
 */
export function resolveKsvTrackTransform(trackId, {
  trackTransform = null,
  trackMeta = null,
  tracksMap = null,
} = {}) {
  const direct = normalizeTrackTransform(trackTransform);
  if (direct) return direct;
  let meta = trackMeta;
  if (!meta && tracksMap && typeof tracksMap === "object" && trackId) {
    const table = (tracksMap.tracks && typeof tracksMap.tracks === "object")
      ? tracksMap.tracks
      : tracksMap;
    meta = table[trackId] || null;
  }
  if (!meta || typeof meta !== "object") return null;
  const min = meta.cMin || (meta.bounds && meta.bounds.min) || null;
  const max = meta.cMax || (meta.bounds && meta.bounds.max) || null;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 3 || max.length < 3) {
    return null;
  }
  const minX = Number(min[0]);
  const minY = Number(min[1]);
  const maxX = Number(max[0]);
  const maxY = Number(max[1]);
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }
  return {
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
    groundZ: Number.isFinite(Number(meta.cGroundZ)) ? Number(meta.cGroundZ) : 0,
    mirrorX: meta.mirrorX !== false,
  };
}

/**
 * Transform a raw REKART_PHYS KTRK `.ksv` pose (`position`, `orientation [w,x,y,z]`)
 * into Web `RaceStage` centered/mirrored world coordinates.
 *
 * Under `mirrorX: true` (`M = diag(-1, 1, 1)`), the right-handed kart basis
 * conjugates as `R_web = M * R_raw * M`, which is exact quaternion conjugation
 * `[w, x, -y, -z]` (self-inverse).
 */
export function rawKsvPoseToWeb(position, orientation, transform) {
  const x = Number(position[0]) || 0;
  const y = Number(position[1]) || 0;
  const z = Number(position[2]) || 0;
  const qw = Number(orientation[0]) || 0;
  const qx = Number(orientation[1]) || 0;
  const qy = Number(orientation[2]) || 0;
  const qz = Number(orientation[3]) || 0;
  const qLen = Math.hypot(qw, qx, qy, qz) || 1;
  const nw = qw / qLen;
  const nx = qx / qLen;
  const ny = qy / qLen;
  const nz = qz / qLen;
  if (!transform) {
    return {
      position: [x, y, z],
      orientation: [nw, nx, ny, nz],
    };
  }
  const mirrorX = transform.mirrorX !== false;
  return {
    position: [
      mirrorX ? (transform.centerX - x) : (x - transform.centerX),
      y - transform.centerY,
      z - transform.groundZ,
    ],
    orientation: mirrorX ? [nw, nx, -ny, -nz] : [nw, nx, ny, nz],
  };
}

/**
 * Exact inverse of `rawKsvPoseToWeb`: transform a Web `RaceStage` world pose
 * back to raw REKART_PHYS KTRK world coordinates for authentic `.ksv` export.
 */
export function webPoseToRawKsv(position, orientation, transform) {
  const x = Number(position[0]) || 0;
  const y = Number(position[1]) || 0;
  const z = Number(position[2]) || 0;
  const qw = Number(orientation[0]) || 0;
  const qx = Number(orientation[1]) || 0;
  const qy = Number(orientation[2]) || 0;
  const qz = Number(orientation[3]) || 0;
  const qLen = Math.hypot(qw, qx, qy, qz) || 1;
  const nw = qw / qLen;
  const nx = qx / qLen;
  const ny = qy / qLen;
  const nz = qz / qLen;
  if (!transform) {
    return {
      position: [x, y, z],
      orientation: [nw, nx, ny, nz],
    };
  }
  const mirrorX = transform.mirrorX !== false;
  return {
    position: [
      mirrorX ? (transform.centerX - x) : (x + transform.centerX),
      y + transform.centerY,
      z + transform.groundZ,
    ],
    orientation: mirrorX ? [nw, nx, -ny, -nz] : [nw, nx, ny, nz],
  };
}

/**
 * Upgrade a raw-space KSV `rekart-ghost-lap` record (e.g., decoded without
 * `tracksMap` or loaded from a pre-fix saved JSON) into Web track coordinates.
 * No-op if already transformed (`ksvMeta.coordinateSpace === "web-track"`) or
 * if no track transform is available.
 */
export function transformKsvRecordToWeb(record, transformOrOpts) {
  if (!record || !(record.frameBuffer instanceof ArrayBuffer)) return record;
  const ksvMeta = record.ksvMeta || null;
  if (ksvMeta && ksvMeta.coordinateSpace === "web-track") return record;
  const tf = normalizeTrackTransform(transformOrOpts)
    || resolveKsvTrackTransform(record.trackId, transformOrOpts || {});
  if (!tf) return record;
  const count = frameCount(record.frameBuffer);
  if (count < 2) return record;
  const mirrorX = tf.mirrorX !== false;
  const samples = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const f = readFrame(record.frameBuffer, i);
    const posed = rawKsvPoseToWeb(f.position, f.orientation, tf);
    const vx = mirrorX ? -(Number(f.velocity[0]) || 0) : (Number(f.velocity[0]) || 0);
    const vy = Number(f.velocity[1]) || 0;
    const vz = Number(f.velocity[2]) || 0;
    samples[i] = {
      tMs: f.tMs,
      position: posed.position,
      orientation: posed.orientation,
      velocity: [vx, vy, vz],
      speed: Math.hypot(vx, vy, vz),
      steerAngle: f.steerAngle,
      flags: f.flags,
      reserved: f.reserved || 0,
    };
  }
  return {
    ...record,
    coordinateFrame: "web-mirrored",
    frameBuffer: encodeFrames(samples),
    ksvMeta: {
      ...(ksvMeta || { format: "rekart-phys-ksv" }),
      coordinateSpace: "web-track",
      trackTransform: { ...tf },
    },
  };
}

/**
 * Convert a parsed `.ksv` file (or raw `.ksv` bytes) into one or more validated
 * `rekart-ghost-lap` v1 tape records (one per racer in the `.ksv`).
 *
 * When `tracksMap`, `trackMeta`, or `trackTransform` is supplied, transforms
 * raw REKART_PHYS KTRK coordinates and orientations into Web `RaceStage` track space
 * (`centerX`, `centerY`, `groundZ`, `mirrorX`).
 *
 * When `trimCountdown` is true (default), aligns `tMs = 0` to race GO (the
 * earliest movement across all racers in the file so multi-racer KSVs remain
 * perfectly synchronized with each other and with our AI/Player tapes!).
 */
/**
 * Infer airborne frames on `.ksv` 10 Hz samples where the 16-bit status mask
 * lacks a dedicated `grounded` bit.
 *
 * Uses REKART_PHYS world gravity (`-58.8 m/s²`, or `-29.4 m/s²` half-gravity):
 * clears `GHOST_FLAGS.grounded` only on confirmed ballistic free-fall arcs
 * (`az <= -18 m/s²` across >= 2 consecutive ticks reaching `maxDropAz <= -36 m/s²`
 * and actual descent `minSz < -2.5 m/s`, or a sharp jump apex `az <= -36 m/s²`
 * with `sz0 > 2.5 && sz1 < -2.5`), leaving flat roads, smooth grounded convex
 * hill crests, normal slopes, and touchdown frames grounded.
 */
export function inferKsvAirborneGroundedFlags(samples) {
  if (!Array.isArray(samples) || samples.length < 3) return 0;
  const n = samples.length;
  const az = new Float64Array(n);
  const szPrev = new Float64Array(n);
  const szNext = new Float64Array(n);
  const valid = new Uint8Array(n);

  for (let i = 1; i < n - 1; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    const next = samples[i + 1];
    const dt0 = (cur.tMs - prev.tMs) / 1000;
    const dt1 = (next.tMs - cur.tMs) / 1000;
    if (dt0 <= 0.01 || dt0 > 0.25 || dt1 <= 0.01 || dt1 > 0.25) continue;
    const d0 = Math.hypot(
      cur.position[0] - prev.position[0],
      cur.position[1] - prev.position[1],
      cur.position[2] - prev.position[2],
    );
    const d1 = Math.hypot(
      next.position[0] - cur.position[0],
      next.position[1] - cur.position[1],
      next.position[2] - cur.position[2],
    );
    if (d0 / dt0 > 140 || d1 / dt1 > 140) continue;
    const s0 = (cur.position[2] - prev.position[2]) / dt0;
    const s1 = (next.position[2] - cur.position[2]) / dt1;
    szPrev[i] = s0;
    szNext[i] = s1;
    az[i] = (s1 - s0) / (0.5 * (dt0 + dt1));
    valid[i] = 1;
  }

  // Group contiguous downward-acceleration candidates (`az <= -18 m/s²`) and only
  // mark a run airborne if the kart actually descends (`minSz < -2.5 m/s`) rather
  // than merely leveling off from an uphill ramp onto a flat upper deck.
  let cleared = 0;
  let i = 1;
  while (i < n - 1) {
    if (!valid[i] || az[i] > -18.0) {
      i += 1;
      continue;
    }
    let j = i;
    let minSz = Infinity;
    let maxDropAz = 0;
    while (j < n - 1 && valid[j] && az[j] <= -18.0) {
      if (szNext[j] < minSz) minSz = szNext[j];
      if (az[j] < maxDropAz) maxDropAz = az[j];
      j += 1;
    }
    const runLen = j - i;
    const isRealJump =
      (runLen >= 2 && maxDropAz <= -36.0 && minSz < -2.5) ||
      (runLen === 1 && maxDropAz <= -36.0 && szPrev[i] > 2.5 && szNext[i] < -2.5);
    if (isRealJump) {
      for (let k = i; k < j; k += 1) {
        samples[k].flags &= ~GHOST_FLAGS.grounded;
        cleared += 1;
      }
    }
    i = j;
  }
  return cleared;
}

export function ksvToGhostTapes(input, options = {}) {
  const parsed = (input && typeof input === "object" && Array.isArray(input.racers))
    ? input
    : parseKsvFile(input);
  const {
    fileName = "",
    fallbackKartId = "demo_kart",
    fallbackDriverId = "demo_driver",
    kartsMap = null,
    charactersMap = null,
    characterColorTable = null,
    tracksMap = null,
    trackMeta = null,
    trackTransform = null,
    trimCountdown = true,
  } = options;

  const resolvedTransform = resolveKsvTrackTransform(parsed.trackId, {
    trackTransform,
    trackMeta,
    tracksMap,
  });
  const steerYawSign = resolvedTransform && resolvedTransform.mirrorX ? 1 : -1;

  const charItemMap = buildCharacterItemMap(characterColorTable);

  // Clean each racer's stamp stream (strip leading (0,0,0) sentinel & enforce monotonic tMs).
  const cleanedRacers = parsed.racers.map((racer) => {
    let list = racer.stamps.slice();
    if (list.length >= 2 && isOriginSentinel(list[0]) && dist3(list[0].position, list[1].position) > 1.0) {
      list = list.slice(1);
    }
    // Deduplicate identical timestamps keeping the later entry (e.g., if sentinel had t=0 too).
    const dedup = [];
    for (const st of list) {
      if (dedup.length > 0 && st.tMs === dedup[dedup.length - 1].tMs) {
        dedup[dedup.length - 1] = st;
      } else if (dedup.length === 0 || st.tMs > dedup[dedup.length - 1].tMs) {
        dedup.push(st);
      }
    }
    return { ...racer, stamps: dedup };
  });

  // Compute shared GO tick across all racers so multiplayer KSV racers stay lockstepped.
  let sharedGoMs = 0;
  if (trimCountdown) {
    let earliestMoveMs = Infinity;
    for (const racer of cleanedRacers) {
      const sts = racer.stamps;
      if (sts.length < 3) continue;
      const p0 = sts[0].position;
      for (let i = 1; i < sts.length; i += 1) {
        if (dist3(sts[i].position, p0) > 0.15) {
          // Start 1 tick (100 ms) before first visible displacement so GO aligns cleanly at t=0.
          const goCandidate = sts[Math.max(0, i - 1)].tMs;
          if (goCandidate < earliestMoveMs) earliestMoveMs = goCandidate;
          break;
        }
      }
    }
    if (Number.isFinite(earliestMoveMs) && earliestMoveMs > 0) {
      sharedGoMs = earliestMoveMs;
    }
  }

  const tapes = [];
  for (const racer of cleanedRacers) {
    const sts = racer.stamps;
    if (sts.length < 2) continue;

    // Slice from sharedGoMs onwards (keep at least 2 frames).
    let startIdx = 0;
    if (sharedGoMs > 0) {
      while (startIdx + 2 < sts.length && sts[startIdx].tMs < sharedGoMs) {
        startIdx += 1;
      }
    }
    let slice = sts.slice(startIdx);
    // Trim long motionless tail (> 3 consecutive identical rest frames at the end), keeping 2 rest frames.
    if (slice.length > 5) {
      const pLast = slice[slice.length - 1].position;
      let idleTail = 0;
      for (let i = slice.length - 2; i >= 1; i -= 1) {
        if (dist3(slice[i].position, pLast) < 0.05) idleTail += 1;
        else break;
      }
      if (idleTail > 2) {
        slice = slice.slice(0, slice.length - (idleTail - 2));
      }
    }
    if (slice.length < 2) continue;

    // Transform stamps into Web RaceStage coordinates when track metadata is available.
    const posedSlice = resolvedTransform
      ? slice.map((st) => {
        const posed = rawKsvPoseToWeb(st.position, st.orientation, resolvedTransform);
        return {
          ...st,
          position: posed.position,
          orientation: posed.orientation,
        };
      })
      : slice;

    const player = racer.player;
    const rawKartItemId = player ? player.kartItemId : 0;
    const mappedKart = resolveKartIdByItemId(rawKartItemId);
    const kartAvailable = mappedKart && (!kartsMap || Boolean(kartsMap[mappedKart]));
    const kartId = kartAvailable ? mappedKart : fallbackKartId;
    const kartFallback = !kartAvailable;
    const resolvedKartEntry = (kartsMap && kartsMap[kartId]) || null;
    const kartSteerMeta = (
      resolvedKartEntry &&
      resolvedKartEntry.core &&
      Number.isFinite(Number(resolvedKartEntry.core.maxSteer)) &&
      Number(resolvedKartEntry.core.maxSteer) > 0 &&
      Number.isFinite(Number(resolvedKartEntry.core.steerConstraint)) &&
      Number(resolvedKartEntry.core.steerConstraint) > 0
    )
      ? resolvedKartEntry
      : KSV_DEFAULT_STEER_KART_META;

    const hasStatusSteer = posedSlice.some((st) => ksvStatusToSteerDir(st.status) !== 0);

    const baseT = posedSlice[0].tMs;
    const samples = new Array(posedSlice.length);
    const rawStatuses = new Array(posedSlice.length);
    const exceedFlags = new Uint8Array(posedSlice.length);
    let hasExceed = false;
    for (let i = 0; i < posedSlice.length; i += 1) {
      const cur = posedSlice[i];
      const prev = posedSlice[Math.max(0, i - 1)];
      const next = posedSlice[Math.min(posedSlice.length - 1, i + 1)];
      const dtSec = Math.max(0.001, (next.tMs - prev.tMs) / 1000);
      let vx = (next.position[0] - prev.position[0]) / dtSec;
      let vy = (next.position[1] - prev.position[1]) / dtSec;
      let vz = (next.position[2] - prev.position[2]) / dtSec;
      let speed = Math.hypot(vx, vy, vz);
      // Guard against respawn teleport spikes (> 140 m/s = 504 km/h).
      if (speed > 140) {
        vx = 0;
        vy = 0;
        vz = 0;
        speed = 0;
      }
      let steerAngle;
      const animCode = ((cur.status >>> 0) >> 3) & 0x0f;
      const steerDir = ksvStatusToSteerDir(cur.status);
      if (steerDir !== 0) {
        // Explicit recorded REKART_PHYS steering animation state (4/5/6/7/8/9):
        // compute speed-attenuated official f_AA4 (web-mirrored sign: < 0 = left).
        const fAA4 = buildRekartPhysVisualSteerModel(kartSteerMeta, steerDir, speed).fAA4;
        steerAngle = -fAA4;
      } else if (hasStatusSteer && animCode === 0) {
        // Explicit straight driving state (animState = 3, f40): wheels centered.
        steerAngle = 0;
      } else {
        // Either steering bits were masked by a higher-priority animation
        // (e.g. animState = 14 boost crouch) or the KSV lacks bits 3..6:
        // estimate from yaw rate, bounded strictly to physical maxSteer.
        const dYaw = wrapAngle(yawFromQuat(next.orientation) - yawFromQuat(prev.orientation));
        const yawRate = dYaw / dtSec;
        const maxAtSpeed = hasStatusSteer
          ? Math.min(
              KSV_YAW_FALLBACK_MAX_RAD,
              Math.max(0.035, buildRekartPhysVisualSteerModel(kartSteerMeta, 1, speed).fAA4 * 1.4),
            )
          : KSV_YAW_FALLBACK_MAX_RAD;
        steerAngle = Math.max(
          -maxAtSpeed,
          Math.min(maxAtSpeed, steerYawSign * yawRate * KSV_YAW_FALLBACK_GAIN),
        );
      }
      rawStatuses[i] = cur.status & 0xffff;
      if ((cur.status & 0x0700) === 0 && (cur.status & 0x8000) !== 0) {
        exceedFlags[i] = 1;
        hasExceed = true;
      }
      samples[i] = {
        tMs: Math.round(cur.tMs - baseT),
        position: cur.position,
        orientation: cur.orientation,
        velocity: [vx, vy, vz],
        speed,
        steerAngle,
        flags: ksvStatusToGhostFlags(cur.status),
        reserved: 0, // KSV does not carry HUD gauge/nitro-slot telemetry
      };
    }

    inferKsvAirborneGroundedFlags(samples);

    const lapTimeMs = samples[samples.length - 1].tMs;
    if (lapTimeMs <= 0) continue;

    const rawCharItemId = player ? player.characterItemId : 0;
    const mappedDriver = charItemMap.get(rawCharItemId) || null;
    const driverAvailable = mappedDriver && (!charactersMap || Boolean(charactersMap[mappedDriver]));
    const driverId = driverAvailable ? mappedDriver : fallbackDriverId;
    const driverFallback = !driverAvailable;

    const rawPaintId = player ? player.paintItemId : 0;
    const officialColorId = Number.isInteger(rawPaintId) && rawPaintId >= 0 ? rawPaintId : 0;

    const riderName = (player && player.name && player.name.trim())
      || (parsed.recorderName && parsed.recorderName.trim())
      || `Racer #${racer.racerIndex + 1}`;
    const displayTimeS = ((parsed.bestTimeMs > 0 && cleanedRacers.length === 1)
      ? parsed.bestTimeMs
      : lapTimeMs) / 1000;
    const label = cleanedRacers.length > 1
      ? `[KSV] ${riderName} · #${racer.racerIndex + 1} (${displayTimeS.toFixed(2)}s)`
      : `[KSV] ${riderName} · ${parsed.trackId} (${displayTimeS.toFixed(2)}s)`;

    const record = createGhostRecord({
      trackId: parsed.trackId || "unknown_track",
      kartId,
      driverId,
      officialColorId,
      physicsBackend: "ksv-original",
      coordinateFrame: resolvedTransform ? "web-mirrored" : "native",
      lapTimeMs,
      sampleIntervalMs: KSV_TICK_MS,
      standingStart: true,
    }, samples, {
      source: "file",
      label,
      ...(hasExceed ? { exceedFlags } : {}),
      ksvMeta: {
        format: "rekart-phys-ksv",
        version: parsed.version,
        headerHash: `0x${parsed.headerHash.toString(16)}`,
        dataHash: `0x${parsed.dataHash.toString(16)}`,
        stampStride: parsed.stampStride,
        fileName: fileName || null,
        title: parsed.title || null,
        riderName,
        club: (player && player.club) || "",
        originalTrackId: parsed.trackId || "",
        originalKartItemId: rawKartItemId,
        mappedKartId: mappedKart || null,
        kartFallback,
        originalCharacterItemId: rawCharItemId,
        mappedDriverId: mappedDriver || null,
        driverFallback,
        originalPaintId: rawPaintId,
        bestTimeMs: parsed.bestTimeMs || null,
        racerIndex: racer.racerIndex,
        racerCount: cleanedRacers.length,
        countdownTrimmedMs: sharedGoMs,
        hasStatusSteer,
        coordinateSpace: resolvedTransform ? "web-track" : "raw-ksv",
        trackTransform: resolvedTransform ? { ...resolvedTransform } : null,
        header: {
          version: parsed.version,
          title: parsed.title,
          regionCode: parsed.regionCode,
          modeBytes: parsed.modeBytes.slice(0, 2),
          recordId: parsed.recordId,
          accountId: parsed.accountId,
          recorderName: parsed.recorderName,
          timestampSec: parsed.timestampRaw[0] >>> 0,
          isOfficial: parsed.isOfficial & 0xff,
          unknownU8: parsed.isOfficial & 0xff,
          description: parsed.description,
          unknownU32: parsed.headerFlags >>> 0,
          headerFlags: parsed.headerFlags >>> 0,
          bestTimeMs: parsed.bestTimeMs >>> 0,
          contestImg: parsed.contestImg,
          blobBase64: bytesToBase64(parsed.blob),
          extraBytes: parsed.extraBytes.slice(),
        },
        playerInfo: player
          ? {
            characterColorItemId: player.characterColorItemId,
            equip: player.equip.slice(0, 14),
            extraStr: player.extraStr,
            flagsBytes: player.flagsBytes.slice(0, 2),
            parts: player.parts.slice(0, 6),
            tail: player.tail.slice(0, 2),
          }
          : null,
        statusStreamBase64: encodeU16ArrayBase64(rawStatuses),
      },
    });
    tapes.push(record);
  }

  if (tapes.length === 0) {
    throw new Error("ksv-codec: KSV contained no playable racer trajectories");
  }
  return {
    parsed,
    tapes,
  };
}

class BinaryWriter {
  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(Math.max(256, initialCapacity));
    this.view = new DataView(this.buf.buffer);
    this.offset = 0;
  }

  _grow(need) {
    if (this.offset + need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.offset + need) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v) {
    this._grow(1);
    this.buf[this.offset++] = v & 0xff;
  }

  u16(v) {
    this._grow(2);
    this.view.setUint16(this.offset, v & 0xffff, true);
    this.offset += 2;
  }

  i16(v) {
    this._grow(2);
    this.view.setInt16(this.offset, Math.max(-32768, Math.min(32767, Math.round(v))), true);
    this.offset += 2;
  }

  u32(v) {
    this._grow(4);
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
  }

  i32(v) {
    this._grow(4);
    this.view.setInt32(this.offset, Math.max(-2147483648, Math.min(2147483647, Math.round(v))), true);
    this.offset += 4;
  }

  bytes(arr) {
    const src = toUint8Array(arr);
    this._grow(src.length);
    this.buf.set(src, this.offset);
    this.offset += src.length;
  }

  wstr(str) {
    const s = typeof str === "string" ? str : "";
    this.u32(s.length);
    this._grow(s.length * 2);
    for (let i = 0; i < s.length; i += 1) {
      this.view.setUint16(this.offset + i * 2, s.charCodeAt(i), true);
    }
    this.offset += s.length * 2;
  }

  toUint8Array() {
    return this.buf.slice(0, this.offset);
  }
}

/**
 * Wrap a raw `KSV v12` payload in the `.ksv` outer envelope:
 * Adler-32(seed=0) + zlib + 64B XOR-framed replay container header.
 */
export function encryptKsvEnvelope(rawInput, {
  key = KSV_DEFAULT_KEY,
  compress = true,
  encrypt = true,
  zlibLevel = 6,
} = {}) {
  const raw = toUint8Array(rawInput);
  const checksum = rekartPhysAdler32(raw, 0);
  const flags = (compress ? 0x01 : 0) | (encrypt ? 0x02 : 0);
  let body = raw;
  if (compress) {
    body = zlibSync(raw, { level: zlibLevel });
  }
  if (encrypt) {
    const mask = expandKsvXorMask(key);
    const enc = new Uint8Array(body.length);
    for (let i = 0; i < body.length; i += 1) {
      enc[i] = body[i] ^ mask[i & 63];
    }
    body = enc;
  }
  const headerOverhead = 6 + (encrypt ? 4 : 0) + (compress ? 4 : 0);
  const w = new BinaryWriter(4 + headerOverhead + body.length);
  w.u32(headerOverhead + body.length);
  w.u8(KSV_ENVELOPE_MAGIC);
  w.u8(flags);
  w.u32(checksum);
  if (encrypt) w.u32(key >>> 0);
  if (compress) w.u32(raw.length >>> 0);
  w.bytes(body);
  return w.toUint8Array();
}

function clampI16(v) {
  const n = Math.round(Number(v) || 0);
  return n < -32768 ? -32768 : (n > 32767 ? 32767 : n);
}

function clampI32(v) {
  const n = Math.round(Number(v) || 0);
  return n < -2147483648 ? -2147483648 : (n > 2147483647 ? 2147483647 : n);
}

/**
 * Serialize a structured parsed KSV object (from `parseKsvRaw` / `parseKsvFile`)
 * back into the exact inner binary `KSV v9..12` payload.
 *
 * Byte-for-byte inverse of `parseKsvRaw` (`diff = 0`) for all supported
 * versions (v9..v12), 18B & 20B wideZ strides, and 1..16 racers.
 */
export function serializeKsvRaw(parsed) {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("ksv-codec: parsed KSV object required");
  }
  const version = Number.isInteger(parsed.version) ? parsed.version : 12;
  const verInfo = KSV_VERSION_INFO[version];
  if (!verInfo) {
    throw new Error(`ksv-codec: unsupported KSV version ${version}`);
  }
  const players = Array.isArray(parsed.players) ? parsed.players : [];
  const racers = Array.isArray(parsed.racers) ? parsed.racers : [];
  if (racers.length < 1 || racers.length > 16) {
    throw new Error(`ksv-codec: invalid racerCount ${racers.length}`);
  }

  let wideZ = parsed.stampStride === 20 || Boolean(parsed.wideZ);
  if (!wideZ) {
    for (const r of racers) {
      const sts = Array.isArray(r) ? r : (r && r.stamps);
      if (!Array.isArray(sts)) continue;
      for (const st of sts) {
        const zRaw = Number.isInteger(st.zRaw)
          ? st.zRaw
          : Math.round(((Number(st.position && st.position[2]) || 0) - KSV_Z_OFFSET) * KSV_Z_SCALE);
        if (zRaw < -32768 || zRaw > 32767) {
          wideZ = true;
          break;
        }
      }
      if (wideZ) break;
    }
  }

  const headerHash = Number.isInteger(parsed.headerHash) ? (parsed.headerHash >>> 0) : verInfo.headerHash;
  const dataHash = Number.isInteger(parsed.dataHash) ? (parsed.dataHash >>> 0) : verInfo.dataHash;
  const headerPlayerHash = Number.isInteger(parsed.headerPlayerHash)
    ? (parsed.headerPlayerHash >>> 0)
    : computeKsvHeaderHash(players);
  const dataIntegrityHash = Number.isInteger(parsed.dataIntegrityHash)
    ? (parsed.dataIntegrityHash >>> 0)
    : computeKsvDataHash(racers);
  const tsLo = Array.isArray(parsed.timestampRaw) && Number.isInteger(parsed.timestampRaw[0])
    ? (parsed.timestampRaw[0] >>> 0)
    : (Number.isInteger(parsed.timestampSec) ? (parsed.timestampSec >>> 0) : 0);
  const modeByte0 = Array.isArray(parsed.modeBytes) && Number.isInteger(parsed.modeBytes[0])
    ? (parsed.modeBytes[0] & 0xff) : 0xff;
  const modeByte1 = Array.isArray(parsed.modeBytes) && Number.isInteger(parsed.modeBytes[1])
    ? (parsed.modeBytes[1] & 0xff)
    : (racers.length > 1 ? KSV_CONTEST_TYPES.SPEED_INDIVIDUAL : KSV_CONTEST_TYPES.TIME_ATTACK);
  const blobBytes = parsed.blob instanceof Uint8Array
    ? parsed.blob
    : (ArrayBuffer.isView(parsed.blob)
      ? new Uint8Array(parsed.blob.buffer, parsed.blob.byteOffset, parsed.blob.byteLength)
      : (typeof parsed.blobBase64 === "string" ? base64ToBytes(parsed.blobBase64) : new Uint8Array([0, 0, 0, 0])));
  const extraBytes = Array.isArray(parsed.extraBytes) ? parsed.extraBytes : [];

  const totalStamps = racers.reduce((acc, r) => {
    const sts = Array.isArray(r) ? r : (r && r.stamps);
    return acc + (Array.isArray(sts) ? sts.length : 0);
  }, 0);
  const w = new BinaryWriter(2048 + totalStamps * (wideZ ? 20 : 18));

  w.u32(headerHash);
  w.wstr(typeof parsed.title === "string" ? parsed.title : "");
  w.u16(Number.isInteger(parsed.regionCode) ? (parsed.regionCode & 0xffff) : 0x002f);
  w.u8(modeByte0);
  w.u8(modeByte1);
  w.u32(headerPlayerHash);
  w.u32(Number.isInteger(parsed.recordId) ? (parsed.recordId >>> 0) : 1);
  w.wstr(typeof parsed.accountId === "string" ? parsed.accountId : "10001");
  w.wstr(typeof parsed.recorderName === "string" ? parsed.recorderName : (players[0] && players[0].name ? players[0].name : ""));
  w.u32(tsLo);
  w.u32(dataIntegrityHash);
  const isOfficialByte = Number.isInteger(parsed.isOfficial)
    ? (parsed.isOfficial & 0xff)
    : (typeof parsed.isOfficial === "boolean"
      ? (parsed.isOfficial ? 1 : 0)
      : (Number.isInteger(parsed.unknownU8) ? (parsed.unknownU8 & 0xff) : 0));
  const headerFlagsU32 = Number.isInteger(parsed.headerFlags)
    ? (parsed.headerFlags >>> 0)
    : (Number.isInteger(parsed.unknownU32) ? (parsed.unknownU32 >>> 0) : 0);
  w.u8(isOfficialByte);
  w.wstr(typeof parsed.description === "string" ? parsed.description : "");
  w.wstr(typeof parsed.trackId === "string" ? parsed.trackId : "unknown_track");
  w.u32(headerFlagsU32);
  w.u32(Number.isInteger(parsed.bestTimeMs) ? (parsed.bestTimeMs >>> 0) : 0);
  w.wstr(typeof parsed.contestImg === "string" ? parsed.contestImg : "");
  w.u32(blobBytes.length);
  if (blobBytes.length > 0) w.bytes(blobBytes);
  for (let k = 0; k < verInfo.extraBytes; k += 1) {
    w.u8(Number.isInteger(extraBytes[k]) ? (extraBytes[k] & 0xff) : 0);
  }

  w.u32(players.length);
  for (const p of players) {
    w.wstr(typeof p.name === "string" ? p.name : "");
    w.wstr(typeof p.club === "string" ? p.club : "");
    const equip = new Uint16Array(14);
    if (Array.isArray(p.equip)) {
      for (let k = 0; k < 14 && k < p.equip.length; k += 1) {
        equip[k] = (Number(p.equip[k]) || 0) & 0xffff;
      }
    }
    if (Number.isInteger(p.characterItemId)) equip[0] = p.characterItemId & 0xffff;
    if (Number.isInteger(p.paintItemId)) equip[1] = p.paintItemId & 0xffff;
    if (Number.isInteger(p.characterColorItemId)) {
      equip[2] = p.characterColorItemId & 0xffff;
    } else if (Number.isInteger(p.paintItemId) && !Array.isArray(p.equip)) {
      equip[2] = p.paintItemId & 0xffff;
    }
    if (Number.isInteger(p.kartItemId)) equip[3] = p.kartItemId & 0xffff;
    for (let k = 0; k < 14; k += 1) w.u16(equip[k]);
    w.wstr(typeof p.extraStr === "string" ? p.extraStr : "");
    const fb = Array.isArray(p.flagsBytes) ? p.flagsBytes : [0, 0];
    w.u8((Number(fb[0]) || 0) & 0xff);
    w.u8((Number(fb[1]) || 0) & 0xff);
    const parts = Array.isArray(p.parts) ? p.parts : [];
    for (let k = 0; k < 6; k += 1) w.u16((Number(parts[k]) || 0) & 0xffff);
    const tail = Array.isArray(p.tail) ? p.tail : [0, 0];
    w.u16((Number(tail[0]) || 0) & 0xffff);
    w.u16((Number(tail[1]) || 0) & 0xffff);
  }

  w.u32(dataHash);
  w.u32(racers.length);
  for (const r of racers) {
    const sts = Array.isArray(r) ? r : (r && r.stamps ? r.stamps : []);
    w.u32(sts.length);
    for (const st of sts) {
      const pos = Array.isArray(st.position) ? st.position : [0, 0, 0];
      const q = Array.isArray(st.orientation) ? st.orientation : [1, 0, 0, 0];
      const qLen = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
      const xRaw = Number.isInteger(st.xRaw) ? st.xRaw : clampI16((Number(pos[0]) || 0) * KSV_XY_SCALE);
      const yRaw = Number.isInteger(st.yRaw) ? st.yRaw : clampI16((Number(pos[1]) || 0) * KSV_XY_SCALE);
      const zRaw = Number.isInteger(st.zRaw)
        ? st.zRaw
        : clampI32(Math.round(((Number(pos[2]) || 0) - KSV_Z_OFFSET) * KSV_Z_SCALE));
      const qwRaw = Number.isInteger(st.qwRaw) ? st.qwRaw : clampI16((q[0] / qLen) * KSV_QUAT_SCALE);
      const qxRaw = Number.isInteger(st.qxRaw) ? st.qxRaw : clampI16((q[1] / qLen) * KSV_QUAT_SCALE);
      const qyRaw = Number.isInteger(st.qyRaw) ? st.qyRaw : clampI16((q[2] / qLen) * KSV_QUAT_SCALE);
      const qzRaw = Number.isInteger(st.qzRaw) ? st.qzRaw : clampI16((q[3] / qLen) * KSV_QUAT_SCALE);
      w.u16((Number(st.tick) || 0) & 0xffff);
      w.i16(xRaw);
      w.i16(yRaw);
      if (wideZ) w.i32(zRaw);
      else w.i16(zRaw);
      w.i16(qwRaw);
      w.i16(qxRaw);
      w.i16(qyRaw);
      w.i16(qzRaw);
      w.u16((Number(st.status) || 0) & 0xffff);
    }
  }

  return w.toUint8Array();
}

/**
 * Full binary `.ksv` serializer (`serializeKsvRaw` + `encryptKsvEnvelope`).
 * Preserves envelope key/flags from `parsed.envelope` when not overridden.
 */
export function serializeKsvFile(parsed, options = {}) {
  const raw = serializeKsvRaw(parsed);
  const env = parsed && parsed.envelope ? parsed.envelope : null;
  const key = options.key !== undefined
    ? options.key
    : (env && Number.isInteger(env.key) ? env.key : KSV_DEFAULT_KEY);
  const compress = options.compress !== undefined
    ? Boolean(options.compress)
    : (env ? Boolean(env.flags & 0x01) : true);
  const encrypt = options.encrypt !== undefined
    ? Boolean(options.encrypt)
    : (env ? Boolean(env.flags & 0x02) : true);
  const bytes = encryptKsvEnvelope(raw, {
    key,
    compress,
    encrypt,
    zlibLevel: options.zlibLevel !== undefined ? options.zlibLevel : 6,
  });
  return { raw, bytes };
}

/**
 * Encode one or more validated `rekart-ghost-lap` v1 tape records into a
 * `KSV v9..12` `.ksv` binary file (supports 1..8 racers).
 *
 * Computes exact `HeaderHash` and `DataHash`,
 * resamples to 10Hz (`100 ms` ticks), preserves original `.ksv` header, player
 * equipment, and 16-bit status words when re-exporting imported KSV tapes,
 * auto-selects 18B (`i16 z`) vs 20B (`i32 z`), and seals with
 * Adler-32(seed=0) + zlib + 64B XOR-framed replay container header (`0x36699336`).
 */
export function encodeGhostTapesToKsv(recordsInput, options = {}) {
  const list = Array.isArray(recordsInput) ? recordsInput : (recordsInput ? [recordsInput] : []);
  if (list.length === 0) {
    throw new Error("ksv-codec: at least one ghost tape record is required to export .ksv");
  }
  if (list.length > 8) {
    throw new Error(`ksv-codec: REKART_PHYS .ksv supports at most 8 racers (got ${list.length})`);
  }

  const {
    characterColorTable = null,
    tracksMap = null,
    trackMeta = null,
    trackTransform = null,
    title,
    description,
    contestImg,
    isOfficial,
    accountId,
    regionCode,
    modeBytes,
    contestType,
    recordId,
    recordedAt,
    recordedAtUtc = false,
    startSlots = null,
    teamIds = null,
    kartItemIds = null,
    characterItemIds = null,
    key = KSV_DEFAULT_KEY,
    playerNames = null,
    version: explicitVersion,
    bestTimeMs: explicitBestTimeMs,
    countdownMs: explicitCountdownMs,
  } = options;

  const firstMeta = list[0] && list[0].ksvMeta ? list[0].ksvMeta : null;
  const firstHeader = firstMeta && firstMeta.header ? firstMeta.header : null;
  let resolvedCountdownMs = 0;
  if (explicitCountdownMs !== undefined && explicitCountdownMs !== null) {
    const n = Number(explicitCountdownMs);
    resolvedCountdownMs = Number.isFinite(n) && n > 0 ? n : 0;
  } else if (options.ensureRekartPhysCompatible) {
    // Authentic `.ksv` files record the pre-GO countdown (7000 ms = 70 ticks) before
    // GO. ReKart native tapes and countdown-trimmed KSV imports start at t=0 (GO),
    // while untrimmed KSV imports (`countdownTrimmedMs === 0`) already contain it.
    if (firstMeta && firstMeta.countdownTrimmedMs === 0) {
      resolvedCountdownMs = 0;
    } else if (
      firstMeta &&
      Number.isFinite(Number(firstMeta.countdownTrimmedMs)) &&
      Number(firstMeta.countdownTrimmedMs) > 0
    ) {
      resolvedCountdownMs = Number(firstMeta.countdownTrimmedMs);
    } else {
      resolvedCountdownMs = KSV_COUNTDOWN_MS;
    }
  }
  const countdownTicks = Math.max(0, Math.min(600, Math.round(resolvedCountdownMs / KSV_TICK_MS)));
  const countdownMs = countdownTicks * KSV_TICK_MS;
  const resolvedVersion = (Number.isInteger(explicitVersion) && KSV_VERSION_INFO[explicitVersion])
    ? explicitVersion
    : ((firstHeader && Number.isInteger(firstHeader.version) && KSV_VERSION_INFO[firstHeader.version])
      ? firstHeader.version
      : 12);

  const trackId = String(options.trackId || list[0].trackId || "unknown_track");
  const explicitTransform = resolveKsvTrackTransform(trackId, {
    trackTransform,
    trackMeta,
    tracksMap,
  });
  let minDurationMs = Infinity;
  const wideZTrackIds = Array.isArray(options.wideZTrackIds)
    ? options.wideZTrackIds
    : KSV_WIDE_Z_TRACK_IDS;
  let wideZ = Boolean(options.wideZ) || wideZTrackIds.includes(trackId);

  const players = [];
  const racersStamps = [];

  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i];
    if (!rec || !rec.frameBuffer) {
      throw new Error(`ksv-codec: record #${i + 1} missing frameBuffer`);
    }
    const recKsvMeta = rec.ksvMeta || null;
    const isRawKsvRecord = Boolean(
      (recKsvMeta && recKsvMeta.coordinateSpace === "raw-ksv") ||
      rec.coordinateFrame === "native",
    );
    const recTransform = isRawKsvRecord
      ? null
      : (explicitTransform || (
        recKsvMeta && recKsvMeta.coordinateSpace === "web-track"
          ? normalizeTrackTransform(recKsvMeta.trackTransform)
          : (rec.ksvxTransform ? normalizeTrackTransform(rec.ksvxTransform) : null)
      ));
    const playback = new GhostPlayback(rec);
    const rawStatuses = recKsvMeta && typeof recKsvMeta.statusStreamBase64 === "string"
      ? decodeU16ArrayBase64(recKsvMeta.statusStreamBase64)
      : null;
    const hasStatusStream = Boolean(rawStatuses && rawStatuses.length === playback.count);
    let statusCursor = 0;
    const durationMs = Math.max(
      KSV_TICK_MS,
      Math.round(playback.times[playback.count - 1] || rec.lapTimeMs || KSV_TICK_MS),
    );
    if (durationMs < minDurationMs) minDurationMs = durationMs;

    const maxTick = Math.min(65534 - countdownTicks, Math.floor(durationMs / KSV_TICK_MS));
    const stamps = [];
    const pushSampleAt = (tick, sampleMs, forcedStatus = null) => {
      const f = playback.sample(sampleMs);
      const rawPose = webPoseToRawKsv(
        Array.isArray(f.position) ? f.position : [0, 0, 0],
        Array.isArray(f.orientation) ? f.orientation : [1, 0, 0, 0],
        recTransform,
      );
      const pos = rawPose.position;
      const q = rawPose.orientation;
      const z = Number(pos[2]) || 0;
      const zRaw = Math.round((z - KSV_Z_OFFSET) * KSV_Z_SCALE);
      if (z > 1500.0 || zRaw < -32768 || zRaw > 32767) {
        wideZ = true;
      }
      let statusWord = forcedStatus !== null ? forcedStatus : null;
      if (statusWord === null && hasStatusStream) {
        while (statusCursor + 1 < playback.count && playback.times[statusCursor] < sampleMs) {
          statusCursor += 1;
        }
        if (Math.abs(playback.times[statusCursor] - sampleMs) <= 1) {
          statusWord = rawStatuses[statusCursor];
        } else if (statusCursor > 0 && Math.abs(playback.times[statusCursor - 1] - sampleMs) <= 1) {
          statusWord = rawStatuses[statusCursor - 1];
        }
      }
      stamps.push({
        tick,
        xRaw: clampI16((Number(pos[0]) || 0) * KSV_XY_SCALE),
        yRaw: clampI16((Number(pos[1]) || 0) * KSV_XY_SCALE),
        zRaw: clampI32(zRaw),
        qwRaw: clampI16(q[0] * KSV_QUAT_SCALE),
        qxRaw: clampI16(q[1] * KSV_QUAT_SCALE),
        qyRaw: clampI16(q[2] * KSV_QUAT_SCALE),
        qzRaw: clampI16(q[3] * KSV_QUAT_SCALE),
        status: statusWord !== null ? statusWord : ghostFlagsToKsvStatus(f),
      });
    };

    for (let cdTick = 0; cdTick < countdownTicks; cdTick += 1) {
      pushSampleAt(cdTick, 0, 0);
    }
    for (let tick = 0; tick <= maxTick; tick += 1) {
      pushSampleAt(countdownTicks + tick, tick * KSV_TICK_MS);
    }
    if (durationMs - maxTick * KSV_TICK_MS >= 25 && countdownTicks + maxTick < 65535) {
      pushSampleAt(countdownTicks + maxTick + 1, durationMs);
    }
    if (stamps.length < 2) {
      pushSampleAt(countdownTicks + 1, durationMs);
    }

    const ksvMeta = rec.ksvMeta || null;
    const pInfo = ksvMeta && ksvMeta.playerInfo ? ksvMeta.playerInfo : null;
    const explicitName = Array.isArray(playerNames) && typeof playerNames[i] === "string"
      ? playerNames[i].trim()
      : "";
    const riderName = explicitName
      || (ksvMeta && typeof ksvMeta.riderName === "string" && ksvMeta.riderName.trim())
      || (rec.source === "ai" ? `ReKart_AI_${i + 1}` : `ReKart_${i + 1}`);
    const club = (ksvMeta && typeof ksvMeta.club === "string") ? ksvMeta.club : "ReKart";

    const explicitKartItemId =
      Array.isArray(kartItemIds) && Number.isInteger(kartItemIds[i]) && kartItemIds[i] > 0
        ? kartItemIds[i]
        : (Number.isInteger(rec.kartItemId) && rec.kartItemId > 0 ? rec.kartItemId : 0);
    let kartItemId = explicitKartItemId || (
      ksvMeta &&
      (ksvMeta.mappedKartId === rec.kartId || ksvMeta.kartFallback) &&
      Number.isInteger(ksvMeta.originalKartItemId) &&
      ksvMeta.originalKartItemId > 0
        ? ksvMeta.originalKartItemId
        : resolveKartItemId(rec.kartId)
    );
    if (!kartItemId && rec.customKartRecipe?.parts?.chassisId) {
      kartItemId = resolveKartItemId(rec.customKartRecipe.parts.chassisId);
    }
    if (!kartItemId && options.ensureRekartPhysCompatible) {
      kartItemId =
        Number.isInteger(options.fallbackKartItemId) && options.fallbackKartItemId > 0
          ? options.fallbackKartItemId
          : 1336;
    }

    const explicitCharItemId =
      Array.isArray(characterItemIds) && Number.isInteger(characterItemIds[i]) && characterItemIds[i] > 0
        ? characterItemIds[i]
        : (Number.isInteger(rec.characterItemId) && rec.characterItemId > 0 ? rec.characterItemId : 0);
    const charItemId = explicitCharItemId || (
      ksvMeta &&
      (ksvMeta.mappedDriverId === rec.driverId || ksvMeta.driverFallback) &&
      Number.isInteger(ksvMeta.originalCharacterItemId) &&
      ksvMeta.originalCharacterItemId > 0
        ? ksvMeta.originalCharacterItemId
        : (resolveCharacterItemId(rec.driverId, characterColorTable) || 1)
    );

    const paintItemId = Number.isInteger(rec.officialColorId) && rec.officialColorId >= 0
      ? rec.officialColorId
      : 0;
    const characterColorItemId = pInfo && Number.isInteger(pInfo.characterColorItemId)
      ? pInfo.characterColorItemId
      : paintItemId;

    const resolvedStartSlot = (Array.isArray(startSlots) && Number.isInteger(startSlots[i]))
      ? (startSlots[i] & 0xff)
      : ((pInfo && Array.isArray(pInfo.flagsBytes) && Number.isInteger(pInfo.flagsBytes[0]))
        ? (pInfo.flagsBytes[0] & 0xff)
        : (Number.isInteger(ksvMeta && ksvMeta.startSlot) ? (ksvMeta.startSlot & 0xff) : (i & 0xff)));
    const resolvedTeamId = (Array.isArray(teamIds) && Number.isInteger(teamIds[i]))
      ? (teamIds[i] & 0xff)
      : ((pInfo && Array.isArray(pInfo.flagsBytes) && Number.isInteger(pInfo.flagsBytes[1]))
        ? (pInfo.flagsBytes[1] & 0xff)
        : 0);

    players.push({
      name: riderName,
      club,
      characterItemId: charItemId & 0xffff,
      paintItemId: paintItemId & 0xffff,
      characterColorItemId: characterColorItemId & 0xffff,
      kartItemId: kartItemId & 0xffff,
      equip: pInfo && Array.isArray(pInfo.equip) ? pInfo.equip.slice(0, 14) : undefined,
      extraStr: pInfo && typeof pInfo.extraStr === "string" ? pInfo.extraStr : "",
      flagsBytes: [resolvedStartSlot, resolvedTeamId],
      parts: pInfo && Array.isArray(pInfo.parts) ? pInfo.parts.slice(0, 6) : [0, 0, 0, 0, 0, 0],
      tail: pInfo && Array.isArray(pInfo.tail) ? pInfo.tail.slice(0, 2) : [0, 0],
    });
    racersStamps.push({ stamps });
  }

  const finalBestTimeMs = Number.isInteger(explicitBestTimeMs)
    ? (explicitBestTimeMs >>> 0)
    : ((list.length === 1 && firstHeader && Number.isInteger(firstHeader.bestTimeMs) && firstHeader.bestTimeMs > 0)
      ? (firstHeader.bestTimeMs >>> 0)
      : (Number.isFinite(minDurationMs) ? (minDurationMs >>> 0) : 0));
  const headerPlayerHash = computeKsvHeaderHash(players);
  const dataIntegrityHash = computeKsvDataHash(racersStamps);
  const resolvedTitle = title !== undefined
    ? String(title)
    : ((firstHeader && typeof firstHeader.title === "string")
      ? firstHeader.title
      : ((firstMeta && typeof firstMeta.title === "string")
        ? firstMeta.title
        : (list.length > 1 ? `ReKart 多车回放 (${list.length}人)` : "ReKart 计时赛回放")));
  let resolvedRegionCode = Number.isInteger(regionCode)
    ? regionCode
    : (firstHeader && Number.isInteger(firstHeader.regionCode) ? firstHeader.regionCode : 0x002f);
  if (options.ensureRekartPhysCompatible && !KSV_REKART_PHYS_ALLOWED_REGION_CODES.includes(resolvedRegionCode)) {
    resolvedRegionCode = 0x002f;
  }
  const resolvedAccountId = accountId !== undefined
    ? String(accountId)
    : (firstHeader && typeof firstHeader.accountId === "string" ? firstHeader.accountId : "10001");
  const resolvedDescription = description !== undefined
    ? String(description)
    : (firstHeader && typeof firstHeader.description === "string" ? firstHeader.description : "");
  const resolvedContestImg = contestImg !== undefined
    ? String(contestImg)
    : (firstHeader && typeof firstHeader.contestImg === "string" ? firstHeader.contestImg : "");
  const resolvedIsOfficial = (isOfficial !== undefined && isOfficial !== null)
    ? (typeof isOfficial === "boolean" ? (isOfficial ? 1 : 0) : (Number(isOfficial) & 0xff))
    : (firstHeader && typeof firstHeader.isOfficial === "boolean"
      ? (firstHeader.isOfficial ? 1 : 0)
      : (firstHeader && Number.isInteger(firstHeader.isOfficial)
        ? (firstHeader.isOfficial & 0xff)
        : (firstHeader && Number.isInteger(firstHeader.unknownU8) ? (firstHeader.unknownU8 & 0xff) : 0)));
  const recorderName = (firstHeader && typeof firstHeader.recorderName === "string" && list.length === 1 && !playerNames)
    ? firstHeader.recorderName
    : players[0].name;
  const packedDateTime = (recordedAt !== undefined && recordedAt !== null)
    ? encodeKsvDateTime(recordedAt, { utc: Boolean(recordedAtUtc) })
    : ((firstHeader && Number.isInteger(firstHeader.timestampSec))
      ? (firstHeader.timestampSec >>> 0)
      : encodeKsvDateTime(new Date(), { utc: Boolean(recordedAtUtc) }));
  const resolvedModeBytes = Array.isArray(modeBytes) && modeBytes.length >= 2
    ? [modeBytes[0] & 0xff, modeBytes[1] & 0xff]
    : (Number.isInteger(contestType)
      ? [0xff, contestType & 0xff]
      : (firstHeader && Array.isArray(firstHeader.modeBytes)
        ? firstHeader.modeBytes
        : [0xff, list.length > 1 ? KSV_CONTEST_TYPES.SPEED_INDIVIDUAL : KSV_CONTEST_TYPES.TIME_ATTACK]));
  const resolvedRecordId = Number.isInteger(recordId)
    ? (recordId >>> 0)
    : (firstHeader && Number.isInteger(firstHeader.recordId) ? (firstHeader.recordId >>> 0) : 1);

  const raw = serializeKsvRaw({
    version: resolvedVersion,
    stampStride: wideZ ? 20 : 18,
    wideZ,
    title: resolvedTitle,
    regionCode: resolvedRegionCode,
    modeBytes: resolvedModeBytes,
    headerPlayerHash,
    recordId: resolvedRecordId,
    accountId: resolvedAccountId,
    recorderName,
    timestampRaw: [packedDateTime, dataIntegrityHash],
    dataIntegrityHash,
    isOfficial: resolvedIsOfficial,
    description: resolvedDescription,
    trackId,
    headerFlags: firstHeader && Number.isInteger(firstHeader.headerFlags)
      ? firstHeader.headerFlags
      : (firstHeader && Number.isInteger(firstHeader.unknownU32) ? firstHeader.unknownU32 : 0),
    bestTimeMs: finalBestTimeMs,
    contestImg: resolvedContestImg,
    blob: firstHeader && typeof firstHeader.blobBase64 === "string"
      ? base64ToBytes(firstHeader.blobBase64)
      : new Uint8Array([0, 0, 0, 0]),
    extraBytes: firstHeader && Array.isArray(firstHeader.extraBytes)
      ? firstHeader.extraBytes
      : [0, 7, 0],
    players,
    racers: racersStamps,
  });

  const bytes = encryptKsvEnvelope(raw, { key });
  return {
    bytes,
    rawLen: raw.length,
    version: resolvedVersion,
    stampStride: wideZ ? 20 : 18,
    headerPlayerHash,
    dataIntegrityHash,
    racerCount: racersStamps.length,
    trackId,
    bestTimeMs: finalBestTimeMs,
    countdownMs,
  };
}
