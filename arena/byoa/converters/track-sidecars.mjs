/**
 * ReKart Arena — Zero-Key, Zero-Dependency Track Physics Sidecar Converter
 *
 * Pure clean-room ESM module extracting physics-only track sidecars from
 * already-unpacked binary `.1s` 3D scene files and optional unpacked common
 * track metadata (`track@zz.{xml,bml}` / `trackLocale@*.{xml,bml}`).
 *
 * Compliance & architecture invariants:
 *   - Zero external npm dependencies (Node.js built-ins + local engine rules only).
 *   - Zero archive decryption keys, zero archive unpackers, zero commercial
 *     asset tables, and zero hardcoded track-name overrides.
 *   - Deterministic IEEE-754 float32 (`Math.fround`) world-frame math.
 *   - All numeric arrays emitted in JSON objects are plain JS Arrays.
 */

import fs from "node:fs";
import path from "node:path";
import { collectUnpackedSearchRoots } from "./unpacked-layout.mjs";
import {
  EXPLICIT_DEFERRED_WARP_CONFIG,
  countGraphWarpnextElements,
} from "../canonical-hash.mjs";

import {
  parseSurfaceEvent,
  surfaceCodeFromName,
  surfaceEventPayloadValid,
} from "../../../WebClient/public/engine/rekart-phys-rules.js";

const f32 = Math.fround;

// ---------------------------------------------------------------------------
// Binary Scene Format Record Markers (16-bit LE tags)
// ---------------------------------------------------------------------------

const TAG_DEF = 0x47aa;
const TAG_REF = 0x47bb;
const SHARED_DEF = 0x27aa;
const SHARED_REF = 0x27bb;

const REC_ROAD_GEO = 0x249;
const REC_CAMERA = 0x300;
const REC_NODE = 0x33c;
const REC_TRILIST = 0x382;
const REC_TRISTRIP = 0x3f8;
const REC_BILLBOARD = 0x442;
const REC_MESH_INDEXED = 0x446;
const REC_COURSE_META = 0x44c;
const REC_MAT_A = 0x481;
const REC_MAT_B = 0x492;
const REC_MAT_TEX = 0x496;
const REC_DEPTH = 0x4dc;
const REC_ATTR_A = 0x4fc;
const REC_ATTR_B = 0x505;
const REC_ANIM_TRS = 0x52a;
const REC_ALPHA = 0x54b;
const REC_ANIM_VIS = 0x567;
const REC_DYNAMIC_OBJ = 0x5e0;
const REC_ANIM_FLOAT = 0x62b;
const REC_ANIM_COLOR = 0x634;
const REC_ANIM_MORPH = 0x63b;
const REC_CULL = 0x645;

// Course graph & rail polyline wire limits (aligned with engine blob reader)
const DEFAULT_LAP_COUNT = 3;
const START_BACKWARD_OFFSET_M = 0.05;
const RAIL_NAME = "rail";
const RAIL_BBOX_TOLERANCE = 2.0;
const RAIL_MERGE_TOLERANCE = 0.5;
const RAIL_MAX_POINTS = 512;
const SURFACE_POINT_TOLERANCE = 1e-5;

const GRAPH_MAX_ELEMENTS = 512;
const GRAPH_MAX_POINTS = 4096;
const GRAPH_MAX_EDGES = 1024;
const GRAPH_MAX_NAME_BYTES = 2048;
const GRAPH_MAX_CHILDREN = 4096;
const GRAPH_MAX_NAME = 200;

const MAX_BML_ITEMS = 10000;
const MAX_BML_DEPTH = 8;

const COURSE_KEY_UTF16 = Buffer.from("course", "utf16le");
const COURSE_REVERSE_KEY_UTF16 = Buffer.from("courseReverse", "utf16le");
const CHECKPOINT_KEY_UTF16 = Buffer.from("checkPoint", "utf16le");
const RAIL_KEY_UTF16 = Buffer.from(RAIL_NAME, "utf16le");
const WARPNEXT_CAMERA_NAME = "warpnextcamera_cam";
const TAG_DEF_BYTES = Buffer.from([0xaa, 0x47]);
const DYNAMIC_OBJ_SIG = Buffer.from([0xaa, 0x47, 0xe0, 0x05]);

// Exact Unicode printability rule matching standard string printability:
// excludes Other (C*), line/paragraph separators (Zl/Zp), and non-ASCII spaces.
const RX_NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

const IDENTITY_MAT4 = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

const IDENTITY_RTS = {
  r: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  t: [0, 0, 0],
  s: [1, 1, 1],
};

// ---------------------------------------------------------------------------
// Generic Buffer / Numeric / Math Helpers
// ---------------------------------------------------------------------------

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  throw new TypeError("Expected Buffer, TypedArray, or ArrayBuffer");
}

function cleanZero(v) {
  return Object.is(v, -0) || v === 0 ? 0 : v;
}

function cleanF32(v) {
  const r = f32(v);
  return r === 0 ? 0 : r;
}

const _F64_BUF = new ArrayBuffer(8);
const _F64_VIEW = new DataView(_F64_BUF);
const _POW10_BIG = [
  1n,
  10n,
  100n,
  1000n,
  10000n,
  100000n,
  1000000n,
  10000000n,
  100000000n,
];

// Exact IEEE-754 round-half-to-even decimal rounding (matches Python round(x, n))
function roundN(value, digits) {
  if (!Number.isFinite(value)) return 0;
  if (value === 0) return 0;
  _F64_VIEW.setFloat64(0, value, true);
  const bits = _F64_VIEW.getBigUint64(0, true);
  const neg = (bits >> 63n) !== 0n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  let mantissa;
  let exp2;
  if (expBits === 0) {
    mantissa = frac;
    exp2 = -1074;
  } else {
    mantissa = (1n << 52n) | frac;
    exp2 = expBits - 1075;
  }
  const scale10 = digits < _POW10_BIG.length ? _POW10_BIG[digits] : 10n ** BigInt(digits);
  let q;
  if (exp2 >= 0) {
    q = (mantissa * scale10) << BigInt(exp2);
  } else {
    const shift = BigInt(-exp2);
    const num = mantissa * scale10;
    q = num >> shift;
    const half = 1n << (shift - 1n);
    const rem = num & ((1n << shift) - 1n);
    if (rem > half || (rem === half && (q & 1n) === 1n)) {
      q += 1n;
    }
  }
  if (q === 0n) return 0;
  const numStr = `${neg ? "-" : ""}${q.toString()}e-${digits}`;
  const out = Number(numStr);
  return Object.is(out, -0) || out === 0 ? 0 : out;
}

function finiteOrZero(v) {
  return Number.isFinite(v) ? cleanZero(v) : 0;
}

function dist3(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function vec3Sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vec3Add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vec3Scale(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function vec3Normalize(a) {
  const len = Math.hypot(a[0], a[1], a[2]);
  if (len < 1e-9) return [0, 0, 0];
  return [a[0] / len, a[1] / len, a[2] / len];
}

function isPrintable(str) {
  return typeof str === "string" && str.length > 0 && !RX_NOT_PRINTABLE.test(str);
}

function isValidUtf16Range(buf, start, end) {
  if (start < 0 || end > buf.length || ((end - start) & 1) !== 0) return false;
  for (let i = start; i < end; i += 2) {
    const code = buf.readUInt16LE(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 2 >= end) return false;
      const next = buf.readUInt16LE(i + 2);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 2;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function countNonOverlapping(buf, needle) {
  if (!needle.length || buf.length < needle.length) return 0;
  let count = 0;
  let idx = 0;
  while (idx <= buf.length - needle.length) {
    const pos = buf.indexOf(needle, idx);
    if (pos < 0) break;
    count += 1;
    idx = pos + needle.length;
  }
  return count;
}

function parsePropertyBool(value, defaultValue = false) {
  if (value === null || value === undefined) return defaultValue;
  const text = String(value).trim().toLowerCase();
  if (text === "1" || text === "true" || text === "on") return true;
  if (text === "0" || text === "false" || text === "off") return false;
  return defaultValue;
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// 1. Common Track Metadata Loader (XML + BML)
// ---------------------------------------------------------------------------

function decodeTextBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  // Heuristic for BOM-less UTF-16LE XML (`<\0` or many NUL bytes in prefix)
  if (buf.length >= 2 && buf[0] === 0x3c && buf[1] === 0x00) {
    return buf.toString("utf16le");
  }
  let nuls = 0;
  const sampleLen = Math.min(64, buf.length);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) nuls += 1;
  }
  if (nuls > 8) return buf.toString("utf16le");
  return buf.toString("utf8");
}

function unescapeXmlEntities(str) {
  if (!str || !str.includes("&")) return str;
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function parseXmlTrackList(buf) {
  const raw = decodeTextBuffer(toBuffer(buf));
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "");
  const records = [];
  const tagRx = /<(track|track_rvs|track_crz)\b([^>]*?)\/?\s*>/g;
  const attrRx = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m; (m = tagRx.exec(cleaned)) !== null; ) {
    const node = m[1];
    const attrText = m[2] || "";
    const attrs = {};
    attrRx.lastIndex = 0;
    for (let am; (am = attrRx.exec(attrText)) !== null; ) {
      const val = am[2] !== undefined ? am[2] : am[3];
      attrs[am[1]] = unescapeXmlEntities(val);
    }
    records.push({ node, attrs });
  }
  return records;
}

export function parseBmlTrackList(buf) {
  const data = toBuffer(buf);
  const size = data.length;
  let offset = 0;

  function readU32() {
    if (offset + 4 > size) {
      throw new Error(`Truncated BML u32 at ${offset} of ${size}`);
    }
    const val = data.readUInt32LE(offset);
    offset += 4;
    return val;
  }

  function readStr(len) {
    if (len > 1_000_000) {
      throw new Error(`Implausible BML string length ${len} at ${offset}`);
    }
    const end = offset + len * 2;
    if (end > size) {
      throw new Error(`Truncated BML string at ${offset}`);
    }
    const str = data.subarray(offset, end).toString("utf16le");
    offset = end;
    return str;
  }

  function readNode(depth) {
    if (depth > MAX_BML_DEPTH) {
      throw new Error(`BML nesting exceeds ${MAX_BML_DEPTH}`);
    }
    const name = readStr(readU32());
    const reserved = readU32();
    // Standard trackList BML uses reserved=0; if non-zero and valid UTF-16 value
    // is absent, standard layout treats it purely as a 4-byte reserved field.
    void reserved;
    const attrCount = readU32();
    if (attrCount > MAX_BML_ITEMS) {
      throw new Error(`Implausible BML attrCount ${attrCount} on ${name}`);
    }
    const attrs = {};
    for (let i = 0; i < attrCount; i += 1) {
      const key = readStr(readU32());
      attrs[key] = readStr(readU32());
    }
    const childCount = readU32();
    if (childCount > MAX_BML_ITEMS) {
      throw new Error(`Implausible BML childCount ${childCount} on ${name}`);
    }
    const children = [];
    for (let i = 0; i < childCount; i += 1) {
      children.push(readNode(depth + 1));
    }
    return { name, attrs, children };
  }

  const root = readNode(0);
  if (offset !== size) {
    throw new Error(`BML consumed ${offset} of ${size} bytes`);
  }
  if (root.name !== "trackList") {
    throw new Error(`BML root "${root.name}" is not trackList`);
  }
  return root.children.map((ch) => ({ node: ch.name, attrs: ch.attrs }));
}

function parseTrackMetadataFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".bml") {
    return parseBmlTrackList(buf);
  }
  if (ext === ".xml") {
    return parseXmlTrackList(buf);
  }
  // Sniff XML vs binary BML
  if (
    (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) ||
    (buf.length >= 1 && buf[0] === 0x3c)
  ) {
    return parseXmlTrackList(buf);
  }
  return parseBmlTrackList(buf);
}

function normalizeTrackWarpAttrs(attrs) {
  if (!attrs || typeof attrs !== "object") return null;
  const inType = typeof attrs.inType === "string" ? attrs.inType.trim() : "";
  const outType = typeof attrs.outType === "string" ? attrs.outType.trim() : "";
  const rawOutTime = Number(attrs.outTime);
  const outTime = Number.isFinite(rawOutTime) && rawOutTime > 0 ? Math.trunc(rawOutTime) : 0;
  const outFovAdjust = parsePropertyBool(attrs.outFovAdjust, false);
  const rawOutFovBase = Number(attrs.outFovBase);
  const outFovBase =
    Number.isFinite(rawOutFovBase) && rawOutFovBase > 0 ? cleanZero(rawOutFovBase) : 0;
  if (!inType && !outType && outTime === 0 && !outFovAdjust && outFovBase === 0) {
    return null;
  }
  return {
    inType,
    outType,
    outTime,
    outFovAdjust,
    outFovBase,
  };
}

/**
 * Parse a per-track `track.bml` binary tree and extract its `<warp ...>` config, if any.
 */
export function parseTrackWarpConfigFromBml(buf) {
  const data = toBuffer(buf);
  const size = data.length;
  let offset = 0;

  function readU32() {
    if (offset + 4 > size) {
      throw new Error(`Truncated track.bml u32 at ${offset} of ${size}`);
    }
    const val = data.readUInt32LE(offset);
    offset += 4;
    return val;
  }

  function readStr() {
    const len = readU32();
    if (len > 1_000_000) {
      throw new Error(`Implausible track.bml string length ${len} at ${offset}`);
    }
    const end = offset + len * 2;
    if (end > size) {
      throw new Error(`Truncated track.bml string at ${offset}`);
    }
    const str = len === 0 ? "" : data.subarray(offset, end).toString("utf16le");
    offset = end;
    return str;
  }

  function readNode(depth) {
    if (depth > MAX_BML_DEPTH) {
      throw new Error(`track.bml nesting exceeds ${MAX_BML_DEPTH}`);
    }
    const name = readStr();
    const val = readStr();
    void val;
    const attrCount = readU32();
    if (attrCount > MAX_BML_ITEMS) {
      throw new Error(`Implausible track.bml attrCount ${attrCount} on ${name}`);
    }
    const attrs = {};
    for (let i = 0; i < attrCount; i += 1) {
      const key = readStr();
      attrs[key] = readStr();
    }
    const childCount = readU32();
    if (childCount > MAX_BML_ITEMS) {
      throw new Error(`Implausible track.bml childCount ${childCount} on ${name}`);
    }
    const children = [];
    for (let i = 0; i < childCount; i += 1) {
      children.push(readNode(depth + 1));
    }
    return { name, attrs, children };
  }

  const root = readNode(0);
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.name === "warp") {
      const cfg = normalizeTrackWarpAttrs(node.attrs);
      if (cfg) return cfg;
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push(node.children[i]);
      }
    }
  }
  return null;
}

/**
 * Parse a per-track `track.xml` (UTF-16LE/BE or UTF-8) and extract its `<warp ...>` config, if any.
 */
export function parseTrackWarpConfigFromXml(buf) {
  const raw = decodeTextBuffer(toBuffer(buf));
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "");
  const tagRx = /<warp\b([^>]*?)\/?\s*>/g;
  const attrRx = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m; (m = tagRx.exec(cleaned)) !== null; ) {
    const attrText = m[1] || "";
    const attrs = {};
    attrRx.lastIndex = 0;
    for (let am; (am = attrRx.exec(attrText)) !== null; ) {
      const val = am[2] !== undefined ? am[2] : am[3];
      attrs[am[1]] = unescapeXmlEntities(val);
    }
    const cfg = normalizeTrackWarpAttrs(attrs);
    if (cfg) return cfg;
  }
  return null;
}

/**
 * Inspect per-track `<warp>` metadata in `<trackDir>/track.bml` or `<trackDir>/track.xml`
 * with explicit tri-state provenance so callers never confuse an authored
 * non-`<warp>` cutaway track with a missing or corrupt `track.{bml,xml}` file:
 *   - `status: "found"`         -> `<warp ...>` node present with non-empty attributes
 *   - `status: "authored-none"` -> `track.{bml,xml}` parsed cleanly and has no `<warp>` node
 *   - `status: "parse-error"`   -> candidate file(s) exist but failed to parse
 *   - `status: "missing-file"`  -> neither `track.bml` nor `track.xml` exists in `trackDir`
 */
export function inspectTrackWarpConfigFromDir(trackDir) {
  if (!trackDir || typeof trackDir !== "string") {
    return { status: "missing-file", warpConfig: null, sourceFile: null };
  }
  const resolved = path.resolve(trackDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { status: "missing-file", warpConfig: null, sourceFile: null };
  }

  let sawFile = false;
  let parsedCleanFile = null;
  let lastErrorFile = null;
  let lastErrorMsg = null;

  for (const cand of ["track.bml", "track.xml"]) {
    const full = path.join(resolved, cand);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    sawFile = true;
    try {
      const buf = fs.readFileSync(full);
      const isXml =
        cand.endsWith(".xml") ||
        (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) ||
        (buf.length >= 1 && buf[0] === 0x3c);
      const cfg = isXml
        ? parseTrackWarpConfigFromXml(buf)
        : parseTrackWarpConfigFromBml(buf);
      if (cfg) {
        return { status: "found", warpConfig: cfg, sourceFile: full };
      }
      if (!parsedCleanFile) parsedCleanFile = full;
    } catch (err) {
      lastErrorFile = full;
      lastErrorMsg = err && err.message ? err.message : String(err);
    }
  }

  if (parsedCleanFile) {
    return { status: "authored-none", warpConfig: null, sourceFile: parsedCleanFile };
  }
  if (sawFile) {
    return {
      status: "parse-error",
      warpConfig: null,
      sourceFile: lastErrorFile,
      error: lastErrorMsg,
    };
  }
  return { status: "missing-file", warpConfig: null, sourceFile: null };
}

/**
 * Load per-track `<warp>` config from `<trackDir>/track.bml` or `<trackDir>/track.xml`.
 * Returns `null` if neither file exists or contains a `<warp>` node.
 */
export function loadTrackWarpConfigFromDir(trackDir) {
  return inspectTrackWarpConfigFromDir(trackDir).warpConfig;
}

function normalizeGameTypeToMode(gameType) {
  if (typeof gameType !== "string" || !gameType.trim()) return undefined;
  const g = gameType.trim().toLowerCase();
  if (g === "speed") return "speed";
  if (g === "item") return "item";
  if (g === "bossgame" || g === "boss") return "boss";
  if (g === "flag" || g === "bigtrack" || g === "death") return "special";
  return undefined;
}

function findFirstExisting(dir, candidates) {
  for (const name of candidates) {
    const full = path.join(dir, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

/**
 * Gracefully loads unpacked common track metadata (`track@zz.{xml,bml}`
 * overlaid by `trackLocale@cn.{xml,bml}` with fallback to `@kr`/`@tw`).
 *
 * Returns `Map<trackId, { lapCount, lapSource: "authored", mode? }>`.
 * Returns an empty `Map` if no common metadata exists under `inDir`.
 */
export function loadCommonTrackMetadata(inDir) {
  const result = new Map();
  if (!inDir || typeof inDir !== "string") return result;

  const resolved = path.resolve(inDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return result;
  }

  const searchDirs = [];
  const seenDirs = new Set();
  for (const rootDir of collectUnpackedSearchRoots(resolved)) {
    for (const cand of [
      path.join(rootDir, "track", "common"),
      path.join(rootDir, "common"),
      path.join(rootDir, "track_common"),
      rootDir,
    ]) {
      if (seenDirs.has(cand)) continue;
      seenDirs.add(cand);
      searchDirs.push(cand);
    }
  }

  let baseFile = null;
  let localeFile = null;
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    if (!baseFile) {
      baseFile = findFirstExisting(dir, ["track@zz.xml", "track@zz.bml"]);
    }
    if (!localeFile) {
      localeFile = findFirstExisting(dir, [
        "trackLocale@cn.xml",
        "trackLocale@cn.bml",
        "trackLocale@kr.xml",
        "trackLocale@kr.bml",
        "trackLocale@tw.xml",
        "trackLocale@tw.bml",
      ]);
    }
    if (baseFile && localeFile) break;
  }

  const orderedFiles = [baseFile, localeFile].filter(Boolean);
  if (orderedFiles.length === 0) return result;

  // Track mode & folder remapping metadata separately so locale overlays preserve base values
  const modeById = new Map();
  const folderById = new Map();
  const allBaseIds = new Set();

  for (const filePath of orderedFiles) {
    let records;
    try {
      records = parseTrackMetadataFile(filePath);
    } catch {
      continue;
    }
    for (const rec of records) {
      const attrs = rec.attrs || {};
      const isVariant = rec.node !== "track";
      let trackId = attrs.id;
      if (!trackId && isVariant) {
        trackId = attrs.refId;
      }
      if (!trackId) continue;
      if (!isVariant) {
        allBaseIds.add(trackId);
      }

      const mode = normalizeGameTypeToMode(attrs.gameType);
      if (mode && (!isVariant || !modeById.has(trackId))) {
        modeById.set(trackId, mode);
      }

      if (!isVariant && typeof attrs.folder === "string" && attrs.folder.trim()) {
        folderById.set(trackId, attrs.folder.trim());
      }

      if (attrs.laps === undefined) continue;
      const parsedLaps = Number.parseInt(String(attrs.laps).trim(), 10);
      if (!Number.isInteger(parsedLaps) || parsedLaps <= 0) {
        // Non-positive laps (e.g. battle/flag/death arenas) are not race lap counts
        continue;
      }
      if (isVariant && result.has(trackId)) {
        // Variant entries (track_rvs / track_crz) never overwrite an authored base record
        continue;
      }
      const entry = {
        lapCount: parsedLaps,
        lapSource: "authored",
      };
      const resolvedMode = mode || modeById.get(trackId);
      if (resolvedMode) {
        entry.mode = resolvedMode;
      }
      if (folderById.has(trackId)) {
        entry.folder = folderById.get(trackId);
      }
      result.set(trackId, entry);
    }
  }

  // Backfill mode/folder and ensure base entries without authored laps still carry mode/folder
  for (const trackId of allBaseIds) {
    if (!result.has(trackId)) {
      const entry = { lapCount: null, lapSource: "default" };
      if (modeById.has(trackId)) entry.mode = modeById.get(trackId);
      if (folderById.has(trackId)) entry.folder = folderById.get(trackId);
      if (entry.mode || entry.folder) {
        result.set(trackId, entry);
      }
    }
  }
  for (const [trackId, entry] of result.entries()) {
    if (!entry.mode && modeById.has(trackId)) {
      entry.mode = modeById.get(trackId);
    }
    if (!entry.folder && folderById.has(trackId)) {
      entry.folder = folderById.get(trackId);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 2. Binary Object Record Scanner & BML Property Tree Parser
// ---------------------------------------------------------------------------

class GraphParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "GraphParseError";
  }
}

function scanObjectRecords(buf) {
  const len = buf.length;
  const records = [];
  let idx = 0;
  while (idx < len) {
    const pos = buf.indexOf(TAG_DEF_BYTES, idx);
    if (pos < 0) break;
    idx = pos + 1;
    if (pos + 12 > len) continue;
    const ver = buf.readUInt16LE(pos + 2);
    const recIdx = buf.readUInt16LE(pos + 6);
    const nl = buf.readUInt32LE(pos + 8);
    if (nl < 1 || nl > 96 || pos + 12 + 2 * nl > len) continue;
    const nameStart = pos + 12;
    const nameEnd = nameStart + 2 * nl;
    if (!isValidUtf16Range(buf, nameStart, nameEnd)) continue;
    const name = buf.subarray(nameStart, nameEnd).toString("utf16le");
    if (!isPrintable(name)) continue;
    records.push({ offset: pos, version: ver, index: recIdx, name, end: len });
  }
  records.sort((a, b) => a.offset - b.offset);
  for (let i = 0; i < records.length; i += 1) {
    records[i].end = i + 1 < records.length ? records[i + 1].offset : len;
  }
  return records;
}

function findObjectRecord(records, version, name) {
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (r.version === version && r.name === name) return r;
  }
  return null;
}

class PropertyTreeNode {
  constructor(key, nameOffset, value = "", children = [], attrs = {}) {
    this.key = key;
    this.nameOffset = nameOffset;
    this.value = value;
    this.children = children;
    this.attrs = attrs;
  }

  child(key) {
    for (let i = 0; i < this.children.length; i += 1) {
      if (this.children[i].key === key) return this.children[i];
    }
    return null;
  }

  valueOf(key) {
    if (Object.prototype.hasOwnProperty.call(this.attrs, key)) {
      return this.attrs[key];
    }
    const ch = this.child(key);
    return ch !== null ? ch.value : null;
  }
}

class PropertyTreeParser {
  constructor(buf, offset, end) {
    this.buf = buf;
    this.offset = offset;
    this.end = end;
  }

  u32() {
    if (this.offset + 4 > this.end) {
      throw new GraphParseError(`Property tree truncated at ${this.offset}`);
    }
    const val = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return val;
  }

  string(label) {
    const start = this.offset;
    const len = this.u32();
    if (len > GRAPH_MAX_NAME) {
      throw new GraphParseError(`${label} length ${len} at ${start}`);
    }
    const end = this.offset + 2 * len;
    if (end > this.end) {
      throw new GraphParseError(`${label} truncated at ${start}`);
    }
    if (!isValidUtf16Range(this.buf, this.offset, end)) {
      throw new GraphParseError(`${label} invalid UTF-16 at ${start}`);
    }
    const text = this.buf.subarray(this.offset, end).toString("utf16le");
    this.offset = end;
    return { text, nameOffset: start + 4 };
  }

  node() {
    const { text: key, nameOffset } = this.string("property key");
    const { text: value } = this.string("property value");
    const attrCount = this.u32();
    if (attrCount > GRAPH_MAX_CHILDREN) {
      throw new GraphParseError(`Property node "${key}" attr count ${attrCount}`);
    }
    const attrs = {};
    for (let i = 0; i < attrCount; i += 1) {
      const { text: attrKey } = this.string("property attr key");
      const { text: attrVal } = this.string("property attr value");
      if (!Object.prototype.hasOwnProperty.call(attrs, attrKey)) {
        attrs[attrKey] = attrVal;
      }
    }
    const childCount = this.u32();
    if (childCount > GRAPH_MAX_CHILDREN) {
      throw new GraphParseError(`Property node "${key}" child count ${childCount}`);
    }
    const children = [];
    for (let i = 0; i < childCount; i += 1) {
      children.push(this.node());
    }
    return new PropertyTreeNode(key, nameOffset, value, children, attrs);
  }

  root() {
    const node = this.node();
    if (this.offset !== this.end) {
      throw new GraphParseError(`Property tree consumed ${this.offset}, record end ${this.end}`);
    }
    return node;
  }
}

// ---------------------------------------------------------------------------
// 3. Road Geometry Structural Parser & Fallback Course Scanners
// ---------------------------------------------------------------------------

function parseGeometryRecord(buf, recordOffset, recordEnd, recordName) {
  if (recordEnd <= recordOffset + 12) {
    throw new GraphParseError(`Geometry record "${recordName}" too short`);
  }
  const nameLen = buf.readUInt32LE(recordOffset + 8);
  let offset = recordOffset + 12 + 2 * nameLen;
  if (offset + 6 > recordEnd) {
    throw new GraphParseError(`Geometry record "${recordName}" payload truncated`);
  }
  offset += 2; // 16-bit format field
  const count = buf.readUInt32LE(offset);
  offset += 4;
  if (count > GRAPH_MAX_CHILDREN) {
    throw new GraphParseError(`Geometry "${recordName}" child count ${count}`);
  }

  const children = [];
  for (let child = 0; child < count; child += 1) {
    if (offset + 4 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} truncated`);
    }
    const meshLen = buf.readUInt32LE(offset);
    offset += 4;
    if (meshLen > GRAPH_MAX_NAME || offset + 2 * meshLen > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} mesh name`);
    }
    if (!isValidUtf16Range(buf, offset, offset + 2 * meshLen)) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} invalid UTF-16 mesh name`);
    }
    const meshName = buf.subarray(offset, offset + 2 * meshLen).toString("utf16le");
    offset += 2 * meshLen;

    if (offset + 4 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} vertex count`);
    }
    const vertexCount = buf.readUInt32LE(offset);
    offset += 4;
    if (vertexCount > 65535 || offset + vertexCount * 12 + 4 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} vertices`);
    }
    const vertices = [];
    for (let v = 0; v < vertexCount; v += 1) {
      const base = offset + v * 12;
      const vx = buf.readFloatLE(base);
      const vy = buf.readFloatLE(base + 4);
      const vz = buf.readFloatLE(base + 8);
      if (
        !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz) ||
        Math.abs(vx) >= 1e6 || Math.abs(vy) >= 1e6 || Math.abs(vz) >= 1e6
      ) {
        throw new GraphParseError(`Geometry "${recordName}" child ${child} non-finite vertex`);
      }
      vertices.push([vx, vy, vz]);
    }
    offset += vertexCount * 12;

    const indexCount = buf.readUInt32LE(offset);
    offset += 4;
    if (indexCount > 65535 * 3 || offset + indexCount * 6 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} indices`);
    }
    const indices = [];
    for (let idx = 0; idx < indexCount; idx += 1) {
      const base = offset + idx * 6;
      const i0 = buf.readUInt16LE(base);
      const i1 = buf.readUInt16LE(base + 2);
      const i2 = buf.readUInt16LE(base + 4);
      if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
        throw new GraphParseError(`Geometry "${recordName}" child ${child} index out of range`);
      }
      indices.push([i0, i1, i2]);
    }
    offset += indexCount * 6;

    if (offset + 4 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} path name len`);
    }
    const pathLen = buf.readUInt32LE(offset);
    offset += 4;
    if (pathLen > GRAPH_MAX_NAME || offset + 2 * pathLen > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} path name`);
    }
    if (!isValidUtf16Range(buf, offset, offset + 2 * pathLen)) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} invalid UTF-16 path name`);
    }
    const pathName = buf.subarray(offset, offset + 2 * pathLen).toString("utf16le");
    offset += 2 * pathLen;

    if (offset + 8 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} path header`);
    }
    const auxIndexCount = buf.readUInt32LE(offset);
    let pathHeader = offset + 4;
    const auxIndices = [];
    if (auxIndexCount !== 0) {
      if (auxIndexCount > 4096 || pathHeader + auxIndexCount * 6 + 4 > recordEnd) {
        throw new GraphParseError(
          `Geometry "${recordName}" child ${child} aux index count ${auxIndexCount}`
        );
      }
      for (let a = 0; a < auxIndexCount; a += 1) {
        const base = pathHeader + a * 6;
        const i0 = buf.readUInt16LE(base);
        const i1 = buf.readUInt16LE(base + 2);
        const i2 = buf.readUInt16LE(base + 4);
        if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
          throw new GraphParseError(`Geometry "${recordName}" child ${child} aux index out of range`);
        }
        auxIndices.push([i0, i1, i2]);
      }
      pathHeader += auxIndexCount * 6;
    }

    const pathCount = buf.readUInt32LE(pathHeader);
    offset = pathHeader + 4;
    if (pathCount > GRAPH_MAX_POINTS || offset + pathCount * 36 > recordEnd) {
      throw new GraphParseError(`Geometry "${recordName}" child ${child} path records`);
    }
    const points = [];
    for (let p = 0; p < pathCount; p += 1) {
      const base = offset + p * 36;
      const vals = new Array(9);
      for (let q = 0; q < 9; q += 1) {
        const v = buf.readFloatLE(base + q * 4);
        if (!Number.isFinite(v) || Math.abs(v) >= 1e6) {
          throw new GraphParseError(`Geometry "${recordName}" child ${child} non-finite point`);
        }
        vals[q] = cleanZero(v);
      }
      points.push(vals);
    }
    offset += pathCount * 36;

    children.push({
      meshName,
      vertexCount,
      indexCount,
      vertices,
      indices,
      auxIndices,
      pathName,
      pathCount,
      points,
    });
  }

  // Some road geometry records carry a small opaque trailing footer (<= 64 bytes)
  if (offset > recordEnd || recordEnd - offset > 64) {
    throw new GraphParseError(
      `Geometry "${recordName}" consumed ${offset}, record end ${recordEnd}`
    );
  }
  return children;
}

// Fallback scanner for tracks whose course metadata differs from standard record layout
function isPrintableRoadName(str) {
  if (!str) return false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 32 || code >= 0x3000) return false;
  }
  return true;
}

function scanRoadObjectsFallback(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const j = buf.indexOf(TAG_DEF_BYTES, i);
    if (j < 0) break;
    i = j + 1;
    if (j + 12 > buf.length) continue;
    const len = buf.readInt32LE(j + 8);
    if (len <= 0 || len > 64) continue;
    const end = j + 12 + 2 * len;
    if (end + 4 > buf.length) continue;
    if (!isValidUtf16Range(buf, j + 12, end)) continue;
    const name = buf.subarray(j + 12, end).toString("utf16le");
    if (!name.startsWith("RoadObj") || name.includes("@")) continue;
    out.push({ name, offset: end });
  }
  return out;
}

function readPointBlockFallback(buf, off) {
  if (off + 4 > buf.length) return null;
  const count = buf.readUInt32LE(off);
  if (count < 4 || count > 3000) return null;
  if (off + 4 + 12 * count > buf.length) return null;
  for (let k = 0; k < 4; k += 1) {
    const base = off + 4 + 12 * k;
    for (let axis = 0; axis < 3; axis += 1) {
      const v = buf.readFloatLE(base + axis * 4);
      if (!Number.isFinite(v) || Math.abs(v) > 6000) return null;
    }
  }
  return count;
}

function recordBlockOkFallback(buf, off, count, end) {
  const p = off + 4;
  if (p + 36 * count > end) return false;
  for (let k = 0; k < count; k += 1) {
    const base = p + 36 * k;
    let d2 = 0;
    let u2 = 0;
    for (let q = 0; q < 9; q += 1) {
      const v = buf.readFloatLE(base + q * 4);
      if (!Number.isFinite(v)) return false;
      if (q < 3 && Math.abs(v) > 5000) return false;
      if (q >= 3 && q < 6) d2 += v * v;
      if (q >= 6) u2 += v * v;
    }
    if (d2 < 0.9 || d2 > 1.1 || u2 < 0.9 || u2 > 1.1) return false;
  }
  return true;
}

function findRecordAfterFallback(buf, start, end) {
  for (let off = start; off < end - 4; off += 1) {
    const count = buf.readUInt32LE(off);
    if (count < 1 || count > 200) continue;
    if (recordBlockOkFallback(buf, off, count, end)) return { off, count };
  }
  return null;
}

function extractElementsFallback(buf, start, end, elementCount) {
  const elements = [];
  let o = start;
  for (let e = 0; e < elementCount; e += 1) {
    if (o + 4 > end) break;
    if (buf.readUInt32LE(o) === 0) o += 4;
    if (o + 4 > end) break;
    let name = "";
    const len = buf.readUInt32LE(o);
    if (len >= 1 && len <= 64) {
      const nameEnd = o + 4 + 2 * len;
      if (nameEnd + 4 <= end && readPointBlockFallback(buf, nameEnd) !== null) {
        if (isValidUtf16Range(buf, o + 4, nameEnd)) {
          const cand = buf.subarray(o + 4, nameEnd).toString("utf16le");
          if (isPrintableRoadName(cand)) {
            name = cand;
            o = nameEnd;
          }
        }
      }
    }
    const count = readPointBlockFallback(buf, o);
    if (count === null) break;
    const pointsEnd = o + 4 + 12 * count;
    const rec = findRecordAfterFallback(buf, pointsEnd, end);
    if (!rec) break;
    const points = [];
    for (let k = 0; k < rec.count; k += 1) {
      const base = rec.off + 4 + 36 * k;
      const vals = new Array(9);
      for (let q = 0; q < 9; q += 1) vals[q] = cleanZero(buf.readFloatLE(base + q * 4));
      points.push(vals);
    }
    elements.push({ meshName: name, points });
    o = rec.off + 4 + 36 * rec.count;
  }
  return elements;
}

function parseCourseMetadataFallback(buf) {
  const pos = buf.indexOf(COURSE_KEY_UTF16);
  if (pos < 4) return null;

  function readStr(o) {
    if (o + 4 > buf.length) return { str: null, off: o };
    const len = buf.readUInt32LE(o);
    o += 4;
    if (len > 200 || o + 2 * len > buf.length) return { str: null, off: o };
    if (!isValidUtf16Range(buf, o, o + 2 * len)) return { str: null, off: o + 2 * len };
    const str = buf.subarray(o, o + 2 * len).toString("utf16le");
    return { str, off: o + 2 * len };
  }

  function parseCourse(o) {
    const nRes = readStr(o);
    if (nRes.str !== "course") return null;
    o = nRes.off;
    if (o + 8 > buf.length) return null;
    o += 4; // reserved / value len
    const attrN = buf.readUInt32LE(o);
    o += 4;
    if (attrN > 1024) return null;
    for (let i = 0; i < attrN; i += 1) {
      const k = readStr(o);
      if (k.str === null) return null;
      const v = readStr(k.off);
      if (v.str === null) return null;
      o = v.off;
    }
    if (o + 4 > buf.length) return null;
    const count = buf.readUInt32LE(o);
    o += 4;
    if (count > 1024) return null;
    const sections = [];
    for (let i = 0; i < count; i += 1) {
      const kRes = readStr(o);
      const kind = kRes.str;
      o = kRes.off;
      if (o + 4 > buf.length) return null;
      o += 4; // flag
      if (kind === "road") {
        if (o + 4 > buf.length) return null;
        const pairsN = buf.readUInt32LE(o);
        o += 4;
        if (pairsN > 128) return null;
        const pairs = {};
        for (let p = 0; p < pairsN; p += 1) {
          const pk = readStr(o);
          if (pk.str === null) return null;
          const pv = readStr(pk.off);
          if (pv.str === null) return null;
          pairs[pk.str] = pv.str;
          o = pv.off;
        }
        if (o + 4 > buf.length) return null;
        o += 4; // childCount / terminator
        sections.push({ kind: "road", pairs });
      } else if (kind === "branch") {
        if (o + 8 > buf.length) return null;
        o += 4; // attrCount
        const altN = buf.readUInt32LE(o);
        o += 4;
        if (altN > 64) return null;
        const alternatives = [];
        for (let a = 0; a < altN; a += 1) {
          const parsed = parseCourse(o);
          if (!parsed) return null;
          alternatives.push(parsed.course);
          o = parsed.off;
        }
        sections.push({ kind: "branch", alternatives });
      } else {
        return null;
      }
    }
    return { course: { sections }, off: o };
  }

  const parsed = parseCourse(pos - 4);
  return parsed ? parsed.course : null;
}

// ---------------------------------------------------------------------------
// 4. Start Pose Extraction & IEEE-754 Float32 World Frame Math
// ---------------------------------------------------------------------------

function f32Add(a, b) {
  return [f32(a[0] + b[0]), f32(a[1] + b[1]), f32(a[2] + b[2])];
}

function f32Scale(a, s) {
  return [f32(a[0] * s), f32(a[1] * s), f32(a[2] * s)];
}

function f32Cross(a, b) {
  return [
    f32(f32(a[1] * b[2]) - f32(a[2] * b[1])),
    f32(f32(a[2] * b[0]) - f32(a[0] * b[2])),
    f32(f32(a[0] * b[1]) - f32(a[1] * b[0])),
  ];
}

function f32Dot(a, b) {
  return f32(f32(f32(a[0] * b[0]) + f32(a[1] * b[1])) + f32(a[2] * b[2]));
}

function f32Normalize(a) {
  const len = f32(Math.sqrt(f32(f32Dot(a, a))));
  if (len <= 0) return [0, 0, 0];
  return [f32(a[0] / len), f32(a[1] / len), f32(a[2] / len)];
}

function quaternionFromBasisF32(m) {
  const trace = f32(f32(m[0][0] + m[1][1]) + m[2][2]);
  let w;
  let x;
  let y;
  let z;
  if (trace > 0) {
    const s = f32(Math.sqrt(f32(trace + 1.0)) * 2.0);
    w = f32(0.25 * s);
    x = f32(f32(m[2][1] - m[1][2]) / s);
    y = f32(f32(m[0][2] - m[2][0]) / s);
    z = f32(f32(m[1][0] - m[0][1]) / s);
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[0][0]) - m[1][1]) - m[2][2])) * 2.0);
    w = f32(f32(m[2][1] - m[1][2]) / s);
    x = f32(0.25 * s);
    y = f32(f32(m[0][1] + m[1][0]) / s);
    z = f32(f32(m[0][2] + m[2][0]) / s);
  } else if (m[1][1] > m[2][2]) {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[1][1]) - m[0][0]) - m[2][2])) * 2.0);
    w = f32(f32(m[0][2] - m[2][0]) / s);
    x = f32(f32(m[0][1] + m[1][0]) / s);
    y = f32(0.25 * s);
    z = f32(f32(m[1][2] + m[2][1]) / s);
  } else {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[2][2]) - m[0][0]) - m[1][1])) * 2.0);
    w = f32(f32(m[1][0] - m[0][1]) / s);
    x = f32(f32(m[0][2] + m[2][0]) / s);
    y = f32(f32(m[1][2] + m[2][1]) / s);
    z = f32(0.25 * s);
  }
  return [cleanF32(w), cleanF32(x), cleanF32(y), cleanF32(z)];
}

function computeWorldBounds(center, cMin, cMax, mirrorX) {
  const [cx, cy, gz] = center;
  if (mirrorX) {
    return {
      min: [f32(cx - cMax[0]), f32(cMin[1] - cy), f32(cMin[2] - gz)],
      max: [f32(cx - cMin[0]), f32(cMax[1] - cy), f32(cMax[2] - gz)],
    };
  }
  return {
    min: [f32(cMin[0] - cx), f32(cMin[1] - cy), f32(cMin[2] - gz)],
    max: [f32(cMax[0] - cx), f32(cMax[1] - cy), f32(cMax[2] - gz)],
  };
}

function isPointInsideBounds(bounds, pt, tol = 1e-3) {
  for (let axis = 0; axis < 3; axis += 1) {
    if (pt[axis] < bounds.min[axis] - tol || pt[axis] > bounds.max[axis] + tol) {
      return false;
    }
  }
  return true;
}

function startPointFromRoadChildren(children, startName, reverse) {
  if (!Array.isArray(children) || children.length === 0) return null;
  let startIndex = 0;
  if (startName) {
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].meshName === startName) {
        startIndex = i;
        break;
      }
    }
  }
  if (reverse) {
    const sourceIndex = (startIndex === 0 ? children.length : startIndex) - 1;
    const elem = children[sourceIndex];
    if (!elem || !elem.points || elem.points.length === 0) return null;
    const rec = elem.points[elem.points.length - 1];
    return {
      point: [rec[0], rec[1], rec[2]],
      direction: [-rec[3], -rec[4], -rec[5]],
    };
  }
  const elem = children[startIndex];
  if (!elem || !elem.points || elem.points.length === 0) return null;
  const rec = elem.points[0];
  return {
    point: [rec[0], rec[1], rec[2]],
    direction: [rec[3], rec[4], rec[5]],
  };
}

function findFirstRoadInTreeNode(section) {
  if (!section) return null;
  if (section.key === "road") return section;
  if (section.key === "branch") {
    for (const alt of section.children || []) {
      if (alt && alt.children && alt.children.length > 0) {
        const found = findFirstRoadInTreeNode(alt.children[0]);
        if (found) return found;
      }
    }
  }
  return null;
}

function findFirstRoadInFallbackSection(section) {
  if (!section) return null;
  if (section.kind === "road") return section;
  for (const alt of section.alternatives || []) {
    const secs = alt && alt.sections ? alt.sections : [];
    if (secs.length > 0) {
      const found = findFirstRoadInFallbackSection(secs[0]);
      if (found) return found;
    }
  }
  return null;
}

function extractRawStartPointAndDir(buf, records, geoCache) {
  // Primary: structural course metadata record + road geometry record
  try {
    const trackRec = findObjectRecord(records, REC_COURSE_META, "track");
    if (trackRec) {
      const payload = trackRec.offset + 12 + 2 * buf.readUInt32LE(trackRec.offset + 8);
      if (
        payload + 5 <= trackRec.end &&
        buf[payload] === 1 &&
        buf.readUInt16LE(payload + 1) === SHARED_DEF
      ) {
        const tree = new PropertyTreeParser(buf, payload + 5, trackRec.end).root();
        const course = tree.key === "property" ? tree.child("course") : null;
        if (course && course.children.length > 0) {
          const road = findFirstRoadInTreeNode(course.children[0]);
          if (road) {
            const roadName = road.valueOf("name");
            const startName = road.valueOf("start");
            const reverse = parsePropertyBool(road.valueOf("reverse"), false);
            if (roadName) {
              let children = geoCache.get(roadName);
              if (!children) {
                const geoRec = findObjectRecord(records, REC_ROAD_GEO, roadName);
                if (geoRec) {
                  children = parseGeometryRecord(buf, geoRec.offset, geoRec.end, roadName);
                  geoCache.set(roadName, children);
                }
              }
              if (children) {
                const startInfo = startPointFromRoadChildren(children, startName, reverse);
                if (startInfo) return startInfo;
              }
            }
          }
        }
      }
    }
  } catch {
    // Fall through to scanner fallback
  }

  // Fallback: direct course metadata & RoadObj scanner
  try {
    const meta = parseCourseMetadataFallback(buf);
    if (!meta || !meta.sections || meta.sections.length === 0) return null;
    const road = findFirstRoadInFallbackSection(meta.sections[0]);
    if (!road || !road.pairs || !road.pairs.name) return null;
    const roadName = road.pairs.name;
    const startName = road.pairs.start || null;
    const reverse = parsePropertyBool(road.pairs.reverse, false);
    const objs = scanRoadObjectsFallback(buf);
    for (let i = 0; i < objs.length; i += 1) {
      if (objs[i].name !== roadName) continue;
      const start = objs[i].offset;
      const end = i + 1 < objs.length ? objs[i + 1].offset : buf.length;
      if (start + 4 > buf.length) break;
      let elemCount = buf.readUInt16LE(start + 2);
      if (elemCount > 3000) elemCount = 0;
      const elems = extractElementsFallback(buf, start + 6, end, elemCount);
      if (elems.length > 0) {
        const startInfo = startPointFromRoadChildren(elems, startName, reverse);
        if (startInfo) return startInfo;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function buildStartPoseRecord(startInfo, cMin, cMax, cGroundZ, mirrorX) {
  if (!startInfo) return null;
  const center = [
    (cMin[0] + cMax[0]) * 0.5,
    (cMin[1] + cMax[1]) * 0.5,
    cGroundZ,
  ];
  const { point, direction } = startInfo;
  const worldPoint = mirrorX
    ? [f32(center[0] - point[0]), f32(point[1] - center[1]), f32(point[2] - center[2])]
    : [f32(point[0] - center[0]), f32(point[1] - center[1]), f32(point[2] - center[2])];
  const worldDir = mirrorX
    ? [f32(-direction[0]), f32(direction[1]), f32(direction[2])]
    : [f32(direction[0]), f32(direction[1]), f32(direction[2])];

  const backward = f32Scale(worldDir, -1.0);
  const right = f32Normalize(f32Cross(backward, [0.0, 0.0, 1.0]));
  const up = f32Normalize(f32Cross(right, backward));
  const position = f32Add(worldPoint, f32Scale(backward, f32(START_BACKWARD_OFFSET_M)));
  const basis = [
    [right[0], backward[0], up[0]],
    [right[1], backward[1], up[1]],
    [right[2], backward[2], up[2]],
  ];
  const orientation = quaternionFromBasisF32(basis);
  const bounds = computeWorldBounds(center, cMin, cMax, mirrorX);
  const insideBounds = isPointInsideBounds(bounds, position, 1e-3);

  const nativeDir = [f32(direction[0]), f32(direction[1]), f32(direction[2])];
  const nativeBackward = f32Scale(nativeDir, -1.0);
  const nativeRight = f32Normalize(f32Cross(nativeBackward, [0.0, 0.0, 1.0]));
  const nativeUp = f32Normalize(f32Cross(nativeRight, nativeBackward));
  const nativePos = f32Add(
    [f32(point[0]), f32(point[1]), f32(point[2])],
    f32Scale(nativeBackward, f32(START_BACKWARD_OFFSET_M))
  );
  const nativeBasis = [
    [nativeRight[0], nativeBackward[0], nativeUp[0]],
    [nativeRight[1], nativeBackward[1], nativeUp[1]],
    [nativeRight[2], nativeBackward[2], nativeUp[2]],
  ];
  const nativeOrientation = quaternionFromBasisF32(nativeBasis);

  return {
    status: insideBounds ? "official" : "partial",
    mirrorX: Boolean(mirrorX),
    position: [cleanF32(position[0]), cleanF32(position[1]), cleanF32(position[2])],
    forward: [cleanF32(worldDir[0]), cleanF32(worldDir[1]), cleanF32(worldDir[2])],
    right: [cleanF32(right[0]), cleanF32(right[1]), cleanF32(right[2])],
    up: [cleanF32(up[0]), cleanF32(up[1]), cleanF32(up[2])],
    orientation,
    native: {
      position: [cleanF32(nativePos[0]), cleanF32(nativePos[1]), cleanF32(nativePos[2])],
      forward: [cleanF32(nativeDir[0]), cleanF32(nativeDir[1]), cleanF32(nativeDir[2])],
      right: [cleanF32(nativeRight[0]), cleanF32(nativeRight[1]), cleanF32(nativeRight[2])],
      up: [cleanF32(nativeUp[0]), cleanF32(nativeUp[1]), cleanF32(nativeUp[2])],
      orientation: nativeOrientation,
      groundZ: cleanF32(nativePos[2]),
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Surfaces & Rail Surfaces Extraction
// ---------------------------------------------------------------------------

function extractRoadNodesFromProp(prop) {
  const out = [];
  if (!prop || typeof prop !== "object") return out;

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.name === "road") {
      const attrs = node.attrs || {};
      let surface = Object.prototype.hasOwnProperty.call(attrs, "surface") && attrs.surface !== ""
        ? attrs.surface
        : null;
      let movable = Object.prototype.hasOwnProperty.call(attrs, "movable")
        ? attrs.movable === "true"
        : null;
      let rail = attrs.rail ? attrs.rail : null;
      for (const child of node.children || []) {
        if (!child || typeof child !== "object") continue;
        if (child.name === "surface") {
          surface = child.val !== "" && child.val !== undefined ? child.val : null;
        } else if (child.name === "movable") {
          movable = child.val === "true";
        } else if (child.name === "rail" && child.val) {
          rail = child.val;
        }
      }
      out.push({ surface, movable, rail });
    }
    for (const child of node.children || []) {
      walk(child);
    }
  }

  walk(prop);
  return out;
}

function extractSurfacesAndRails(parsedRoot, ktkzMeshes) {
  const records = [];
  const entries = [];

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.kind === "mesh") {
      const seqId = records.length;
      const name = String(node.name || "");
      records.push({ seqId, ver: node.ver, name });
      for (const prop of node.rawProps || []) {
        for (const road of extractRoadNodesFromProp(prop)) {
          entries.push({
            ownerOffset: seqId,
            ownerVersion: node.ver,
            owner: name,
            surface: road.surface,
            movable: road.movable,
            rail: road.rail,
          });
        }
      }
    }
    for (const child of node.children || []) {
      walk(child);
    }
  }

  walk(parsedRoot);

  // Align static mesh nodes to KTKZ meshes: 1-to-1 when counts equal,
  // else greedy monotonic name alignment.
  const normalizedKtkz = (ktkzMeshes || []).map((m, i) => ({
    index: Number.isInteger(m.index) ? m.index : i,
    name: String(m.name || ""),
    flags: Number(m.flags) >>> 0,
  }));

  const seqToKtkz = new Map();
  if (records.length === normalizedKtkz.length) {
    for (let i = 0; i < records.length; i += 1) {
      seqToKtkz.set(records[i].seqId, normalizedKtkz[i]);
    }
  } else {
    let cursor = 0;
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (cursor < normalizedKtkz.length && normalizedKtkz[cursor].name === rec.name) {
        seqToKtkz.set(rec.seqId, normalizedKtkz[cursor]);
        cursor += 1;
      }
    }
  }

  // Group road entries by owner sequence ID & collect rail surface map
  const groupsByOwner = new Map();
  const railMap = {};
  for (const e of entries) {
    let list = groupsByOwner.get(e.ownerOffset);
    if (!list) {
      list = [];
      groupsByOwner.set(e.ownerOffset, list);
    }
    list.push(e);
    if (e.rail) {
      railMap[e.owner] = e.rail;
    }
  }

  const byMeshIndex = new Map();
  for (const [ownerOffset, groups] of groupsByOwner.entries()) {
    const km = seqToKtkz.get(ownerOffset);
    if (!km) continue;
    const movable = groups.some((g) => g.movable === true);
    const surfaceValues = [];
    for (const g of groups) {
      if (typeof g.surface === "string") {
        surfaceValues.push(g.surface);
      }
    }
    const codeValues = surfaceValues.filter((s) => surfaceCodeFromName(s) !== 0);

    let chosenSurface = null;
    let surfaceCode = null;
    let descriptorKind = "absent";
    if (codeValues.length > 0) {
      chosenSurface = codeValues[0];
      descriptorKind = "code";
      surfaceCode = surfaceCodeFromName(chosenSurface);
    } else if (surfaceValues.length > 0) {
      chosenSurface = surfaceValues[0];
      descriptorKind = "non-code";
      surfaceCode = null;
    }

    const meshRec = {
      index: km.index,
      name: km.name,
      surface: chosenSurface,
      surfaceCode,
      descriptorKind,
    };

    if (typeof chosenSurface === "string") {
      const effectiveCode = Number.isInteger(surfaceCode)
        ? surfaceCode
        : surfaceCodeFromName(chosenSurface);
      const ev = parseSurfaceEvent(chosenSurface);
      if (!surfaceEventPayloadValid(ev.kind, ev.params, effectiveCode)) {
        throw new Error(
          `Invalid surface event payload for mesh ${km.index} (${chosenSurface}): ` +
            `kind=${ev.kind} code=${effectiveCode}`
        );
      }
      meshRec.eventKind = ev.kind;
      meshRec.eventV = [
        cleanZero(ev.params[0]),
        cleanZero(ev.params[1]),
        cleanZero(ev.params[2]),
        cleanZero(ev.params[3]),
      ];
    }

    meshRec.collidableOverride = (km.flags & 1) === 0;
    meshRec.movable = movable;
    byMeshIndex.set(km.index, meshRec);
  }

  const sortedMeshIndices = Array.from(byMeshIndex.keys()).sort((a, b) => a - b);
  const meshes = sortedMeshIndices.map((idx) => byMeshIndex.get(idx));

  const railKeys = Object.keys(railMap).sort(compareAscii);
  let railSurfaces = null;
  if (railKeys.length > 0) {
    railSurfaces = {};
    for (const k of railKeys) {
      railSurfaces[k] = railMap[k];
    }
  }

  return {
    surfaces: { meshes },
    railSurfaces,
  };
}

// ---------------------------------------------------------------------------
// 6. Rail Polylines Extraction & Mesh Association
// ---------------------------------------------------------------------------

function isOrthogonalUnitBasis(vals) {
  const na = Math.hypot(vals[3], vals[4], vals[5]);
  const nb = Math.hypot(vals[6], vals[7], vals[8]);
  if (Math.abs(na - 1.0) > 3e-2 || Math.abs(nb - 1.0) > 3e-2) return false;
  const dot = vals[3] * vals[6] + vals[4] * vals[7] + vals[5] * vals[8];
  return Math.abs(dot) < 3e-2;
}

function extractRailPolylineChunks(buf) {
  const chunks = [];
  let idx = 0;
  while (idx < buf.length) {
    const pos = buf.indexOf(RAIL_KEY_UTF16, idx);
    if (pos < 0) break;
    idx = pos + 2;
    const payload = pos + RAIL_KEY_UTF16.length;
    if (payload + 8 > buf.length) continue;
    const zero = buf.readUInt32LE(payload);
    const count = buf.readUInt32LE(payload + 4);
    if (zero !== 0 || count < 2 || count > RAIL_MAX_POINTS) continue;
    const start = payload + 8;
    if (start + count * 36 > buf.length) continue;
    const verts = [];
    let ok = true;
    for (let k = 0; k < count; k += 1) {
      const base = start + k * 36;
      const vals = new Array(9);
      for (let q = 0; q < 9; q += 1) {
        const v = buf.readFloatLE(base + q * 4);
        if (!Number.isFinite(v) || Math.abs(v) >= 1e6) {
          ok = false;
          break;
        }
        vals[q] = cleanZero(v);
      }
      if (!ok || !isOrthogonalUnitBasis(vals)) {
        ok = false;
        break;
      }
      verts.push(vals);
    }
    if (ok) {
      chunks.push({ offset: pos, verts });
    }
  }
  return chunks;
}

function extractAllPolylineRuns(buf, records) {
  const runs = [];
  for (let r = 0; r < records.length; r += 1) {
    const rec = records[r];
    if (rec.version !== REC_ROAD_GEO) continue;
    const nl = buf.readUInt32LE(rec.offset + 8);
    let o = rec.offset + 12 + 2 * nl;
    const recEnd = rec.end;
    while (o < recEnd - 40) {
      const count = buf.readUInt32LE(o);
      if (count >= 2 && count <= RAIL_MAX_POINTS && o + 4 + count * 36 <= recEnd) {
        const verts = [];
        let ok = true;
        for (let k = 0; k < count; k += 1) {
          const base = o + 4 + k * 36;
          const vals = new Array(9);
          for (let q = 0; q < 9; q += 1) {
            const v = buf.readFloatLE(base + q * 4);
            if (!Number.isFinite(v) || Math.abs(v) >= 1e6) {
              ok = false;
              break;
            }
            vals[q] = cleanZero(v);
          }
          if (!ok || !isOrthogonalUnitBasis(vals)) {
            ok = false;
            break;
          }
          verts.push(vals);
        }
        if (ok) {
          runs.push({
            offset: o,
            verts,
            owner: {
              version: REC_ROAD_GEO,
              index: rec.index,
              name: rec.name,
              recordOffset: rec.offset,
            },
          });
          o += 4 + count * 36;
          continue;
        }
      }
      o += 1;
    }
  }
  return runs;
}

function pointInBbox(pt, lo, hi, tol) {
  return (
    pt[0] >= lo[0] - tol && pt[0] <= hi[0] + tol &&
    pt[1] >= lo[1] - tol && pt[1] <= hi[1] + tol &&
    pt[2] >= lo[2] - tol && pt[2] <= hi[2] + tol
  );
}

function allPointsInBbox(verts, lo, hi, tol) {
  for (let i = 0; i < verts.length; i += 1) {
    if (!pointInBbox(verts[i], lo, hi, tol)) return false;
  }
  return verts.length > 0;
}

function anyPointInBbox(verts, lo, hi, tol) {
  for (let i = 0; i < verts.length; i += 1) {
    if (pointInBbox(verts[i], lo, hi, tol)) return true;
  }
  return false;
}

function polylineLength(verts) {
  let total = 0;
  for (let i = 0; i + 1 < verts.length; i += 1) {
    total += dist3(verts[i], verts[i + 1]);
  }
  return total;
}

function mergePolylineChunks(chunks, tolerance = RAIL_MERGE_TOLERANCE) {
  const polylines = [];
  let current = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const verts = chunks[i].verts;
    if (!current) {
      current = verts.map((v) => v.slice());
      continue;
    }
    const gap = dist3(current[current.length - 1], verts[0]);
    if (gap <= tolerance) {
      for (let k = 1; k < verts.length; k += 1) {
        current.push(verts[k].slice());
      }
    } else {
      polylines.push(current);
      current = verts.map((v) => v.slice());
    }
  }
  if (current) polylines.push(current);
  return polylines;
}

function deriveMeshCenterline(meshVerts) {
  const pts = [];
  const n = meshVerts.length;
  let q = 0;
  while (q + 6 <= n) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let k = 0; k < 6; k += 1) {
      sx += meshVerts[q + k][0];
      sy += meshVerts[q + k][1];
      sz += meshVerts[q + k][2];
    }
    pts.push([sx / 6, sy / 6, sz / 6]);
    q += 6;
  }
  if (n - q >= 3) {
    const rem = n - q;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let k = q; k < n; k += 1) {
      sx += meshVerts[k][0];
      sy += meshVerts[k][1];
      sz += meshVerts[k][2];
    }
    pts.push([sx / rem, sy / rem, sz / rem]);
  }
  if (pts.length >= 2) return pts;

  let bestDist = -1;
  let bestI = -1;
  let bestJ = -1;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const d = dist3(meshVerts[i], meshVerts[j]);
      if (d > bestDist) {
        bestDist = d;
        bestI = i;
        bestJ = j;
      }
    }
  }
  if (bestI >= 0) {
    return [meshVerts[bestI].slice(), meshVerts[bestJ].slice()];
  }
  return [];
}

function centerlineToPolyline(pts) {
  const n = pts.length;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    let tx;
    let ty;
    let tz;
    if (i < n - 1) {
      tx = pts[i + 1][0] - pts[i][0];
      ty = pts[i + 1][1] - pts[i][1];
      tz = pts[i + 1][2] - pts[i][2];
    } else if (n >= 2) {
      tx = pts[i][0] - pts[i - 1][0];
      ty = pts[i][1] - pts[i - 1][1];
      tz = pts[i][2] - pts[i - 1][2];
    } else {
      tx = 1;
      ty = 0;
      tz = 0;
    }
    const nt = Math.hypot(tx, ty, tz) || 1;
    tx /= nt;
    ty /= nt;
    tz /= nt;

    // Project Z up orthogonal to tangent; fall back to Y for vertical tangent
    let ux = 0;
    let uy = 0;
    let uz = 1;
    let d = ux * tx + uy * ty + uz * tz;
    ux -= d * tx;
    uy -= d * ty;
    uz -= d * tz;
    let nu = Math.hypot(ux, uy, uz);
    if (nu < 1e-6) {
      ux = 0;
      uy = 1;
      uz = 0;
      d = ux * tx + uy * ty + uz * tz;
      ux -= d * tx;
      uy -= d * ty;
      uz -= d * tz;
      nu = Math.hypot(ux, uy, uz) || 1;
    }
    ux /= nu;
    uy /= nu;
    uz /= nu;
    out.push([pts[i][0], pts[i][1], pts[i][2], tx, ty, tz, ux, uy, uz]);
  }
  return out;
}

function buildKtkzMeshBoxes(ktkzMeshes) {
  const boxes = new Map();
  for (const m of ktkzMeshes || []) {
    const name = String(m.name || "");
    if (!name) continue;
    const lo = [1e9, 1e9, 1e9];
    const hi = [-1e9, -1e9, -1e9];
    const verts = [];
    if (m.verts && m.verts.length >= 5) {
      const vc = Number.isInteger(m.vertCount) ? m.vertCount : Math.floor(m.verts.length / 5);
      for (let i = 0; i < vc; i += 1) {
        const x = m.verts[i * 5];
        const y = m.verts[i * 5 + 1];
        const z = m.verts[i * 5 + 2];
        verts.push([x, y, z]);
        if (x < lo[0]) lo[0] = x;
        if (y < lo[1]) lo[1] = y;
        if (z < lo[2]) lo[2] = z;
        if (x > hi[0]) hi[0] = x;
        if (y > hi[1]) hi[1] = y;
        if (z > hi[2]) hi[2] = z;
      }
    } else if (Array.isArray(m.vertices)) {
      for (const pt of m.vertices) {
        const x = Number(pt[0]) || 0;
        const y = Number(pt[1]) || 0;
        const z = Number(pt[2]) || 0;
        verts.push([x, y, z]);
        if (x < lo[0]) lo[0] = x;
        if (y < lo[1]) lo[1] = y;
        if (z < lo[2]) lo[2] = z;
        if (x > hi[0]) hi[0] = x;
        if (y > hi[1]) hi[1] = y;
        if (z > hi[2]) hi[2] = z;
      }
    }
    if (!boxes.has(name)) {
      boxes.set(name, { lo, hi, verts });
    } else {
      const prev = boxes.get(name);
      if (lo[0] < prev.lo[0]) prev.lo[0] = lo[0];
      if (lo[1] < prev.lo[1]) prev.lo[1] = lo[1];
      if (lo[2] < prev.lo[2]) prev.lo[2] = lo[2];
      if (hi[0] > prev.hi[0]) prev.hi[0] = hi[0];
      if (hi[1] > prev.hi[1]) prev.hi[1] = hi[1];
      if (hi[2] > prev.hi[2]) prev.hi[2] = hi[2];
      for (let i = 0; i < verts.length; i += 1) prev.verts.push(verts[i]);
    }
  }
  return boxes;
}

function buildRailPolylines(buf, records, ktkzMeshes, railSurfaces) {
  if (!railSurfaces) return null;
  const meshNames = Object.keys(railSurfaces).sort(compareAscii);
  if (meshNames.length === 0) return null;

  const boxes = buildKtkzMeshBoxes(ktkzMeshes);
  const chunks = extractRailPolylineChunks(buf);
  let unnamedRuns = null;
  const entries = {};

  for (const meshName of meshNames) {
    const box = boxes.get(meshName);
    if (!box) continue;
    const { lo, hi, verts: meshVerts } = box;

    let selected = chunks.filter((c) => allPointsInBbox(c.verts, lo, hi, RAIL_BBOX_TOLERANCE));
    let extraction = "named-rail";
    let mode = "contained";
    if (selected.length === 0) {
      selected = chunks.filter((c) => anyPointInBbox(c.verts, lo, hi, RAIL_BBOX_TOLERANCE));
      mode = "touching";
    }

    let usedUnnamed = false;
    if (selected.length === 0) {
      if (unnamedRuns === null) {
        unnamedRuns = extractAllPolylineRuns(buf, records);
      }
      extraction = "unnamed-36byte";
      selected = unnamedRuns.filter((r) => allPointsInBbox(r.verts, lo, hi, RAIL_BBOX_TOLERANCE));
      mode = "contained";
      if (selected.length === 0) {
        selected = unnamedRuns.filter((r) => anyPointInBbox(r.verts, lo, hi, RAIL_BBOX_TOLERANCE));
        mode = "touching";
      }
      usedUnnamed = selected.length > 0;
    }

    if (selected.length === 0) {
      const centerline = deriveMeshCenterline(meshVerts);
      if (centerline.length >= 2) {
        const poly = centerlineToPolyline(centerline);
        entries[meshName] = {
          association: "mesh-derived",
          extraction: "mesh-triangle-strip",
          gate: false,
          gateSource: "mesh-only",
          polylines: [poly.map((v) => v.map((x) => roundN(x, 6)))],
          chunks: 1,
          gaps: 0,
          length: roundN(polylineLength(poly), 3),
          meshVertices: meshVerts.length,
          centerlinePoints: centerline.length,
        };
      }
      continue;
    }

    selected.sort((a, b) => a.offset - b.offset);
    const polylines = mergePolylineChunks(selected, RAIL_MERGE_TOLERANCE);
    let totalLen = 0;
    for (const line of polylines) totalLen += polylineLength(line);

    const rec = {
      association: mode,
      extraction,
      gate: true,
      gateSource: "authored-36byte",
      polylines,
      chunks: selected.length,
      gaps: polylines.length - 1,
      length: roundN(totalLen, 3),
    };
    if (usedUnnamed) {
      rec.runs = selected.map((r) => ({
        offset: r.offset,
        count: r.verts.length,
        owner: r.owner,
      }));
    }
    entries[meshName] = rec;
  }

  return Object.keys(entries).length > 0 ? entries : null;
}

// ---------------------------------------------------------------------------
// 7. Canonical Course Element Graph Builder
// ---------------------------------------------------------------------------

function childRange(children, startName, endName, reverse = false) {
  const count = children.length;
  if (count === 0) return [];
  let start = 0;
  let end = count - 1;
  if (startName) {
    for (let i = 0; i < count; i += 1) {
      if (children[i].meshName === startName) {
        start = i;
        break;
      }
    }
  }
  if (endName) {
    for (let i = 0; i < count; i += 1) {
      if (children[i].meshName === endName) {
        end = i;
        break;
      }
    }
  } else if (reverse && count > 1) {
    end = (start + 1) % count;
  }

  const indices = [];
  let cur = start;
  for (let step = 0; step < count; step += 1) {
    indices.push(cur);
    if (cur === end) break;
    if (reverse) {
      cur = cur > 0 ? cur - 1 : count - 1;
    } else {
      cur = cur + 1 < count ? cur + 1 : 0;
    }
  }
  return indices;
}

function buildGateTriangles(vertices, indices, reverse) {
  if (vertices.length < 3 || indices.length < 2) {
    throw new GraphParseError("Graph gate requires >= 3 vertices and >= 2 triangles");
  }
  const first = indices[0];
  const second = indices[1];
  for (const tri of [first, second]) {
    for (let k = 0; k < 3; k += 1) {
      if (tri[k] >= vertices.length) {
        throw new GraphParseError("Graph gate index out of range");
      }
    }
  }

  let triA;
  let triB;
  if (reverse) {
    triA = [
      vertices[first[1]],
      vertices[first[0]],
      vec3Add(
        vertices[first[2]],
        vec3Scale(vec3Normalize(vec3Sub(vertices[first[0]], vertices[first[1]])), 0.5)
      ),
    ];
    triB = [
      vertices[second[2]],
      vertices[second[1]],
      vec3Add(
        vertices[second[0]],
        vec3Scale(vec3Normalize(vec3Sub(vertices[second[1]], vertices[second[2]])), 0.5)
      ),
    ];
  } else {
    triA = [
      vertices[first[0]],
      vertices[first[2]],
      vec3Add(
        vertices[first[1]],
        vec3Scale(vec3Normalize(vec3Sub(vertices[first[2]], vertices[first[0]])), 0.5)
      ),
    ];
    triB = [
      vertices[second[1]],
      vertices[second[2]],
      vec3Add(
        vertices[second[0]],
        vec3Scale(vec3Normalize(vec3Sub(vertices[second[2]], vertices[second[1]])), 0.5)
      ),
    ];
  }
  return {
    triA: triA.map((v) => [roundN(v[0], 6), roundN(v[1], 6), roundN(v[2], 6)]),
    triB: triB.map((v) => [roundN(v[0], 6), roundN(v[1], 6), roundN(v[2], 6)]),
  };
}

function buildElementGate(pathPoints, vertices, indices, reverse) {
  if (!pathPoints || pathPoints.length === 0) {
    throw new GraphParseError("Graph gate requires an authored path tangent");
  }
  let tx = pathPoints[0][3];
  let ty = pathPoints[0][4];
  let tz = pathPoints[0][5];
  if (
    !Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) ||
    Math.abs(tx) >= 1e6 || Math.abs(ty) >= 1e6 || Math.abs(tz) >= 1e6
  ) {
    throw new GraphParseError("Graph gate non-finite tangent");
  }
  if (reverse) {
    tx = -tx;
    ty = -ty;
    tz = -tz;
  }
  const { triA, triB } = buildGateTriangles(vertices, indices, reverse);
  return {
    triA,
    triB,
    tangent: [roundN(tx, 6), roundN(ty, 6), roundN(tz, 6)],
  };
}

function graphExactMeshEntry(element, railEntries) {
  if (!railEntries || !element.path || element.path.length === 0) return null;
  const meshNames = Object.keys(railEntries).sort(compareAscii);
  for (const meshName of meshNames) {
    const entry = railEntries[meshName];
    const polylines = (entry && entry.polylines) || [];
    for (const polyline of polylines) {
      if (polyline.length !== element.path.length) continue;
      let worst = 0;
      for (let i = 0; i < element.path.length; i += 1) {
        const pt = element.path[i];
        const exp = polyline[i];
        for (let axis = 0; axis < 9; axis += 1) {
          const diff = Math.abs(pt[axis] - exp[axis]);
          if (diff > worst) worst = diff;
        }
      }
      if (worst <= SURFACE_POINT_TOLERANCE) return meshName;
    }
  }
  return null;
}

function contiguousMeshEntries(element, railEntries) {
  const pts = element.path;
  if (!railEntries || !pts || pts.length < 2) return [];
  const matched = [];
  const meshNames = Object.keys(railEntries).sort(compareAscii);
  for (const meshName of meshNames) {
    const entry = railEntries[meshName];
    if (!entry || entry.gate !== true || entry.gateSource !== "authored-36byte") continue;
    for (const polyline of entry.polylines || []) {
      if (polyline.length < pts.length) continue;
      let found = false;
      for (let start = 0; start <= polyline.length - pts.length; start += 1) {
        let worst = 0;
        for (let i = 0; i < pts.length; i += 1) {
          const pt = pts[i];
          const exp = polyline[start + i];
          for (let axis = 0; axis < 9; axis += 1) {
            const diff = Math.abs(pt[axis] - exp[axis]);
            if (diff > worst) worst = diff;
          }
          if (worst > SURFACE_POINT_TOLERANCE) break;
        }
        if (worst <= SURFACE_POINT_TOLERANCE) {
          if (!matched.includes(meshName)) matched.push(meshName);
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }
  matched.sort(compareAscii);
  return matched;
}

function resolveGraphElementSurface(element, railEntries, surfaceMap) {
  const meshEntry = graphExactMeshEntry(element, railEntries);
  if (meshEntry !== null) {
    const surface = Object.prototype.hasOwnProperty.call(surfaceMap, meshEntry)
      ? surfaceMap[meshEntry]
      : null;
    return {
      meshEntry,
      surface,
      surfaceBinding: surface !== null ? "mesh-entry-full" : "mesh-entry-no-rail-surface",
    };
  }
  const matched = contiguousMeshEntries(element, railEntries);
  if (matched.length > 0) {
    const values = matched.map((nm) =>
      Object.prototype.hasOwnProperty.call(surfaceMap, nm) ? surfaceMap[nm] : null
    );
    if (values.every((v) => v !== null) && new Set(values).size === 1) {
      return {
        meshEntry: null,
        surface: values[0],
        surfaceBinding: "v6-point-subsequence",
      };
    }
  }
  return { meshEntry: null, surface: null, surfaceBinding: null };
}

function buildCourseElementGraph(buf, records, geoCache, railEntries, railSurfaces) {
  const trackRec = findObjectRecord(records, REC_COURSE_META, "track");
  if (!trackRec) {
    throw new GraphParseError("Missing course metadata record");
  }
  const payload = trackRec.offset + 12 + 2 * buf.readUInt32LE(trackRec.offset + 8);
  if (payload + 5 > trackRec.end || buf[payload] !== 1) {
    throw new GraphParseError("Invalid course payload marker");
  }
  if (buf.readUInt16LE(payload + 1) !== SHARED_DEF) {
    throw new GraphParseError("Invalid course property marker");
  }
  const tree = new PropertyTreeParser(buf, payload + 5, trackRec.end).root();
  if (tree.key !== "property") {
    throw new GraphParseError(`Unexpected course root key "${tree.key}"`);
  }
  const course = tree.child("course");
  if (!course) {
    throw new GraphParseError("Course property missing course child");
  }

  const roadRecords = [];
  const elements = [];
  const resetTriangles = [];
  const nextLists = new Map();

  function addEdge(src, dst) {
    let list = nextLists.get(src);
    if (!list) {
      list = [];
      nextLists.set(src, list);
    }
    list.push(dst);
  }

  function roadInfo(roadNode, branchGroup, branchAlt) {
    const name = roadNode.valueOf("name");
    if (!name) throw new GraphParseError("Road node missing name");
    let children = geoCache.get(name);
    if (!children) {
      const geoRec = findObjectRecord(records, REC_ROAD_GEO, name);
      if (!geoRec) throw new GraphParseError(`Geometry record "${name}" missing`);
      children = parseGeometryRecord(buf, geoRec.offset, geoRec.end, name);
      geoCache.set(name, children);
    }
    const reverse = parsePropertyBool(roadNode.valueOf("reverse"), false);
    const indices = childRange(children, roadNode.valueOf("start"), roadNode.valueOf("end"), reverse);
    const finalName = roadNode.valueOf("final");
    let finalIndex = -1;
    if (finalName) {
      for (let i = 0; i < children.length; i += 1) {
        if (children[i].meshName === finalName) {
          finalIndex = i;
          break;
        }
      }
    }
    return {
      name,
      branchGroup,
      branchAlt,
      reverse,
      startIndex: indices.length > 0 ? indices[0] : -1,
      childIndices: indices,
      finalIndex,
      children,
    };
  }

  const state = {
    tail: null,
    pendingMerge: [],
  };

  function addRoad(roadNode, group, alt) {
    const info = roadInfo(roadNode, group, alt);
    const roadIndex = roadRecords.length;
    roadRecords.push(info);
    const { reverse, children } = info;
    const childCount = children.length;
    let firstId = null;
    let lastId = null;
    let previousId = null;

    for (const childIndex of info.childIndices) {
      const child = children[childIndex];
      for (const tri of child.auxIndices || []) {
        resetTriangles.push([
          [
            roundN(child.vertices[tri[0]][0], 6),
            roundN(child.vertices[tri[0]][1], 6),
            roundN(child.vertices[tri[0]][2], 6),
          ],
          [
            roundN(child.vertices[tri[1]][0], 6),
            roundN(child.vertices[tri[1]][1], 6),
            roundN(child.vertices[tri[1]][2], 6),
          ],
          [
            roundN(child.vertices[tri[2]][0], 6),
            roundN(child.vertices[tri[2]][1], 6),
            roundN(child.vertices[tri[2]][2], 6),
          ],
        ]);
      }

      let elemPath;
      let elemName;
      if (reverse) {
        const nextIndex = childIndex > 0 ? childIndex - 1 : childCount - 1;
        const pathChild = children[nextIndex];
        elemPath = [];
        if (childIndex === info.startIndex && child.points.length > 0) {
          const p0 = child.points[0];
          elemPath.push([
            p0[0], p0[1], p0[2],
            cleanZero(-p0[3]), cleanZero(-p0[4]), cleanZero(-p0[5]),
            p0[6], p0[7], p0[8],
          ]);
        }
        for (let pi = pathChild.points.length - 1; pi >= 0; pi -= 1) {
          const pt = pathChild.points[pi];
          elemPath.push([
            pt[0], pt[1], pt[2],
            cleanZero(-pt[3]), cleanZero(-pt[4]), cleanZero(-pt[5]),
            pt[6], pt[7], pt[8],
          ]);
        }
        elemName = pathChild.pathName;
      } else {
        elemPath = child.points.map((pt) => pt.slice());
        elemName = child.pathName;
      }

      const len = polylineLength(elemPath);
      const element = {
        id: elements.length,
        roadIndex,
        branchPath: group !== null ? [group, alt] : null,
        childIndex,
        nodeName: child.meshName,
        name: elemName,
        path: elemPath,
        pathLength: len,
        length: len,
        finishGate: childIndex === info.finalIndex,
        gate: buildElementGate(child.points, child.vertices, child.indices, reverse),
        next: [],
        prev: [],
        parent: null,
        surface: null,
        surfaceBinding: null,
        meshEntry: null,
      };
      elements.push(element);
      if (previousId !== null) addEdge(previousId, element.id);
      previousId = element.id;
      if (firstId === null) firstId = element.id;
      lastId = element.id;
      if (elements.length > GRAPH_MAX_ELEMENTS) {
        throw new GraphParseError(`Element graph exceeds ${GRAPH_MAX_ELEMENTS} elements`);
      }
    }

    if (firstId === null) return null;
    for (const src of state.pendingMerge) addEdge(src, firstId);
    state.pendingMerge = [];
    if (state.tail !== null) addEdge(state.tail, firstId);
    state.tail = lastId;
    return [firstId, lastId];
  }

  let branchGroup = 0;
  for (const child of course.children) {
    if (child.key === "road") {
      addRoad(child, null, null);
    } else if (child.key === "branch") {
      const fork = state.tail;
      const group = branchGroup;
      branchGroup += 1;
      const altTails = [];
      for (let altIndex = 0; altIndex < child.children.length; altIndex += 1) {
        const alt = child.children[altIndex];
        if (alt.key !== "course") {
          throw new GraphParseError("Branch alternative is not course");
        }
        state.tail = null;
        let altFirst = null;
        let altLast = null;
        for (const road of alt.children) {
          if (road.key !== "road") continue;
          const added = addRoad(road, group, altIndex);
          if (!added) continue;
          if (altFirst === null) altFirst = added[0];
          altLast = added[1];
        }
        if (altFirst === null) continue;
        if (fork !== null) {
          addEdge(fork, altFirst);
          elements[altFirst].parent = fork;
        }
        altTails.push(altLast);
      }
      state.pendingMerge = altTails;
      state.tail = null;
    } else {
      throw new GraphParseError(`Unknown course child "${child.key}"`);
    }
  }

  if (elements.length === 0) {
    throw new GraphParseError("Course graph contains zero elements");
  }

  // Inverse prev lists from ordered next lists
  const prevLists = new Map();
  for (const [src, targets] of nextLists.entries()) {
    for (const target of targets) {
      let list = prevLists.get(target);
      if (!list) {
        list = [];
        prevLists.set(target, list);
      }
      list.push(src);
    }
  }

  const surfaceMap = railSurfaces || {};
  const entriesObj = railEntries || {};
  const nameTable = [];
  let railElementCount = 0;
  let surfaceElementCount = 0;
  let totalPoints = 0;
  let totalEdges = 0;

  for (const element of elements) {
    element.next = nextLists.get(element.id) || [];
    element.prev = prevLists.get(element.id) || [];
    const hasRail = element.name.includes(RAIL_NAME);
    element.flags = {
      official: true,
      hasRail,
      branchFork: element.next.length > 1,
    };
    const resolved = resolveGraphElementSurface(element, entriesObj, surfaceMap);
    element.meshEntry = resolved.meshEntry;
    element.surface = resolved.surface;
    element.surfaceBinding = resolved.surfaceBinding;

    if (hasRail) railElementCount += 1;
    if (element.surface !== null) surfaceElementCount += 1;
    if (!nameTable.includes(element.name)) nameTable.push(element.name);
    totalPoints += element.path.length;
    totalEdges += element.next.length + element.prev.length;
  }

  let nameBytes = 0;
  for (const nm of nameTable) {
    nameBytes += Buffer.byteLength(nm, "utf8");
  }
  if (totalPoints > GRAPH_MAX_POINTS) {
    throw new GraphParseError(`Element graph exceeds ${GRAPH_MAX_POINTS} points`);
  }
  if (totalEdges > GRAPH_MAX_EDGES) {
    throw new GraphParseError(`Element graph exceeds ${GRAPH_MAX_EDGES} edges`);
  }
  if (nameBytes > GRAPH_MAX_NAME_BYTES) {
    throw new GraphParseError(`Element graph exceeds ${GRAPH_MAX_NAME_BYTES} name bytes`);
  }

  const branchCount = course.children.filter((c) => c.key === "branch").length;
  const graph = {
    graphFlags: 1,
    graphVersion: 8,
    edgeBinding: "target-gate",
    startElementId: elements[0].id,
    finishElementId: elements[elements.length - 1].id,
    courseCount: course.children.length,
    roadCount: roadRecords.length,
    branchCount,
    elementCount: elements.length,
    railElementCount,
    surfaceElementCount,
    nameTable,
    elements,
  };
  if (resetTriangles.length > 0) {
    graph.resetTriangles = resetTriangles;
  }
  return graph;
}

// ---------------------------------------------------------------------------
// 8. Full Scene & Dynamic Obstacle/Event Binary Reader (Physics-Only)
// ---------------------------------------------------------------------------

class FullSceneReader {
  constructor(buf) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.len = buf.byteLength;
    this.sharedTex = new Map();
    this.sharedProp = new Map();
    this.sharedGeo = new Map();
    this.sharedGeoIndexed = new Map();
    this.sharedChan = new Map();
    this.sharedFloatChan = new Map();
    this.sharedMorph = new Map();
    this.visById = new Map();
    this.floatCtrlsById = new Map();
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
    const r = new Array(9);
    const t = new Array(3);
    const s = new Array(3);
    for (let i = 0; i < 9; i += 1) r[i] = cleanZero(this.f32(off + i * 4));
    for (let i = 0; i < 3; i += 1) t[i] = cleanZero(this.f32(off + 36 + i * 4));
    for (let i = 0; i < 3; i += 1) s[i] = cleanZero(this.f32(off + 48 + i * 4));
    return { val: { r, t, s }, off: off + 60 };
  }

  _prescanSharedTables() {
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

  _readControllerHeader(off) {
    const cycleType = this.u32(off + 4);
    const rawSpeed = this.f32(off + 16);
    const speed = Number.isFinite(rawSpeed) ? cleanZero(rawSpeed) : 1.0;
    const phase = this.u32(off + 20);
    const startMs = this.u32(off + 24);
    const endMs = this.u32(off + 28);
    return {
      val: { cycleType, speed, phase, startMs, endMs, durationMs: endMs },
      off: off + 32,
    };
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

  _readAnimChannel(off, parseFn) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_DEF) {
      const res = parseFn(off + 4);
      this.sharedChan.set(sid, res.val);
      return res;
    }
    if (tag === SHARED_REF) {
      if (!this.sharedChan.has(sid)) {
        throw new Error(`Unresolved shared anim channel ref ${sid} at offset ${off}`);
      }
      return { val: this.sharedChan.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected animation channel tag ${tag} at offset ${off}`);
  }

  _parseVecChannel(off) {
    const kind = this.u32(off);
    const cnt = this.u32(off + 4);
    off += 8;
    const keys = [];
    if (kind === 0) {
      for (let i = 0; i < cnt; i += 1) {
        keys.push(this.u32(off));
        for (let q = 0; q < 9; q += 1) {
          keys.push(cleanZero(this.f32(off + 4 + q * 4)));
        }
        off += 40;
      }
      return { val: { kind: 0, keys }, off };
    }
    if (kind === 1 || kind === 3) {
      for (let i = 0; i < cnt; i += 1) {
        keys.push(
          this.u32(off),
          cleanZero(this.f32(off + 4)),
          cleanZero(this.f32(off + 8)),
          cleanZero(this.f32(off + 12))
        );
        off += 16;
      }
      return { val: { kind, keys }, off };
    }
    throw new Error(`Unsupported vector channel kind ${kind} at offset ${off - 8}`);
  }

  _parseRotChannel(off) {
    const kind = this.u32(off);
    off += 4;
    if (kind === 1) {
      const cnt = this.u32(off);
      off += 4;
      const keys = [];
      for (let i = 0; i < cnt; i += 1) {
        keys.push(
          this.u32(off),
          cleanZero(this.f32(off + 4)),
          cleanZero(this.f32(off + 8)),
          cleanZero(this.f32(off + 12)),
          cleanZero(this.f32(off + 16))
        );
        off += 20;
      }
      return { val: { kind: 1, keys }, off };
    }
    if (kind === 4) {
      const order = this.u32(off);
      off += 4;
      if (order !== 2) throw new Error(`Unsupported euler channel order ${order}`);
      off += 20;
      const axes = [];
      for (let ax = 0; ax < 3; ax += 1) {
        const chKind = this.u32(off);
        const cnt = this.u32(off + 4);
        off += 8;
        const subkeys = [];
        if (chKind === 0) {
          for (let i = 0; i < cnt; i += 1) {
            subkeys.push(
              this.u32(off),
              cleanZero(this.f32(off + 4)),
              cleanZero(this.f32(off + 8)),
              cleanZero(this.f32(off + 12))
            );
            off += 16;
          }
        } else if (chKind === 1 || chKind === 3) {
          for (let i = 0; i < cnt; i += 1) {
            subkeys.push(this.u32(off), cleanZero(this.f32(off + 4)));
            off += 8;
          }
        } else {
          throw new Error(`Unsupported euler sub-channel kind ${chKind}`);
        }
        axes.push({ kind: chKind, keys: subkeys });
      }
      return { val: { kind: 4, order, axes }, off };
    }
    throw new Error(`Unsupported rotation channel kind ${kind}`);
  }

  _readFloatChannel(off) {
    const tag = this.u16(off);
    const sid = this.u16(off + 2);
    if (tag === SHARED_REF) {
      if (!this.sharedFloatChan.has(sid)) {
        throw new Error(`Unresolved shared float channel ref ${sid}`);
      }
      return { val: this.sharedFloatChan.get(sid), off: off + 4 };
    }
    if (tag !== SHARED_DEF) {
      throw new Error(`Unexpected float channel tag ${tag} at offset ${off}`);
    }
    off += 4;
    const chKind = this.u32(off);
    const cnt = this.u32(off + 4);
    off += 8;
    const keys = [];
    let v0 = 0;
    if (chKind === 0) {
      for (let k = 0; k < cnt; k += 1) {
        const t = this.u32(off);
        const val = this.f32(off + 4);
        const inTan = this.f32(off + 8);
        const outTan = this.f32(off + 12);
        off += 16;
        if (k === 0) v0 = finiteOrZero(val);
        keys.push(t, cleanZero(val), cleanZero(inTan), cleanZero(outTan));
      }
    } else if (chKind === 1 || chKind === 3) {
      for (let k = 0; k < cnt; k += 1) {
        const t = this.u32(off);
        const val = this.f32(off + 4);
        off += 8;
        if (k === 0) v0 = finiteOrZero(val);
        keys.push(t, cleanZero(val));
      }
    } else if (chKind === 2) {
      for (let k = 0; k < cnt; k += 1) {
        const t = this.u32(off);
        const val = this.f32(off + 4);
        off += 28;
        if (k === 0) v0 = finiteOrZero(val);
        keys.push(t, cleanZero(val));
      }
    } else {
      throw new Error(`Unsupported float channel kind ${chKind}`);
    }
    const chan = { kind: chKind, v0, keys };
    this.sharedFloatChan.set(sid, chan);
    return { val: chan, off };
  }

  _readVisAnim(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) {
      const id = this.u16(off + 2);
      return { val: this.visById.get(id) || null, off: off + 4 };
    }
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_VIS) {
      throw new Error(`Expected visibility animation record at offset ${off}`);
    }
    const id = this.u16(off + 6);
    const hdrRes = this._readControllerHeader(off + 8);
    const hdr = hdrRes.val;
    off = hdrRes.off;

    const chTag = this.u16(off);
    const sid = this.u16(off + 2);
    let chan;
    if (chTag === SHARED_REF) {
      if (!this.sharedChan.has(sid)) {
        throw new Error(`Unresolved shared visibility channel ref ${sid}`);
      }
      chan = this.sharedChan.get(sid);
      off += 4;
    } else if (chTag === SHARED_DEF) {
      off += 4;
      const kind = this.u32(off);
      const cnt = this.u32(off + 4);
      off += 8;
      const keys = [];
      for (let i = 0; i < cnt; i += 1) {
        keys.push(this.u32(off), this.u8(off + 4));
        off += 5;
      }
      chan = { kind, keys };
      this.sharedChan.set(sid, chan);
    } else {
      throw new Error(`Unexpected visibility channel tag ${chTag} at offset ${off}`);
    }

    const keys = chan.keys;
    const startMs = keys.length >= 4 ? keys[0] : 0;
    const endMs = keys.length >= 4 ? keys[keys.length - 2] : 0;
    const res = {
      speed: hdr.speed,
      cycleType: hdr.cycleType,
      phase: hdr.phase,
      startMs,
      endMs,
      durationMs: endMs,
      keys: keys.slice(),
    };
    this.visById.set(id, res);
    return { val: res, off };
  }

  _readFloatAnim(off) {
    const tag = this.u16(off);
    if (tag === TAG_REF) {
      const id = this.u16(off + 2);
      return { val: this.floatCtrlsById.get(id) || null, off: off + 4 };
    }
    if (tag !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_FLOAT) {
      throw new Error(`Expected float animation record at offset ${off}`);
    }
    const id = this.u16(off + 6);
    const hdrRes = this._readControllerHeader(off + 8);
    const chRes = this._readFloatChannel(hdrRes.off);
    const chan = chRes.val;
    const stride = chan.kind === 0 ? 4 : 2;
    const startMs = chan.keys.length >= stride * 2 ? chan.keys[0] : 0;
    const endMs = chan.keys.length >= stride * 2 ? chan.keys[chan.keys.length - stride] : 0;
    const ctrl = {
      speed: hdrRes.val.speed,
      cycleType: hdrRes.val.cycleType,
      phase: hdrRes.val.phase,
      startMs,
      endMs,
      durationMs: endMs,
      kind: chan.kind,
      v0: chan.v0,
      keys: chan.keys,
    };
    this.floatCtrlsById.set(id, ctrl);
    return { val: ctrl, off: chRes.off };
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
      if (this.u8(off++)) off = this._skipColorAnim(off);
    }
    return off;
  }

  static _channelKeyRange(ch, chType) {
    if (!ch) return [0, 0];
    if (chType === "rot" && ch.kind === 4) {
      let minT = Infinity;
      let maxT = -Infinity;
      for (const ax of ch.axes || []) {
        const ks = ax.keys || [];
        const st = ax.kind === 0 ? 4 : 2;
        if (ks.length >= st) {
          if (ks[0] < minT) minT = ks[0];
          if (ks[ks.length - st] > maxT) maxT = ks[ks.length - st];
        }
      }
      if (!Number.isFinite(minT)) return [0, 0];
      return [minT, maxT];
    }
    const ks = ch.keys || [];
    const st = chType === "rot" ? 5 : ch.kind === 0 ? 10 : 4;
    if (ks.length >= st * 2) {
      return [ks[0], ks[ks.length - st]];
    }
    return [0, 0];
  }

  _readTrsAnim(off) {
    if (this.u16(off) !== TAG_DEF || this.u16(off + 2) !== REC_ANIM_TRS) {
      throw new Error(`Expected TRS animation record at offset ${off}`);
    }
    const hdrRes = this._readControllerHeader(off + 8);
    const hdr = hdrRes.val;
    off = hdrRes.off;

    let trans = null;
    if (this.u8(off++)) {
      const r = this._readAnimChannel(off, (o) => this._parseVecChannel(o));
      trans = r.val;
      off = r.off;
    }
    let rot = null;
    if (this.u8(off++)) {
      const r = this._readAnimChannel(off, (o) => this._parseRotChannel(o));
      rot = r.val;
      off = r.off;
    }
    let scale = null;
    if (this.u8(off++)) {
      const r = this._readAnimChannel(off, (o) => this._parseVecChannel(o));
      scale = r.val;
      off = r.off;
    }
    off += 25;

    const [t0, t1] = FullSceneReader._channelKeyRange(trans, "trans");
    const [r0, r1] = FullSceneReader._channelKeyRange(rot, "rot");
    const [s0, s1] = FullSceneReader._channelKeyRange(scale, "scale");

    const transOut = trans ? { kind: trans.kind, keys: trans.keys.slice(), startMs: t0, endMs: t1 } : null;
    const rotOut = rot
      ? (rot.kind === 4
        ? {
            kind: 4,
            order: rot.order,
            axes: rot.axes.map((ax) => ({ kind: ax.kind, keys: ax.keys.slice() })),
            startMs: r0,
            endMs: r1,
          }
        : { kind: rot.kind, keys: rot.keys.slice(), startMs: r0, endMs: r1 })
      : null;
    const scaleOut = scale ? { kind: scale.kind, keys: scale.keys.slice(), startMs: s0, endMs: s1 } : null;

    const maxEnd = Math.max(hdr.endMs, t1, r1, s1);
    return {
      val: {
        speed: hdr.speed,
        cycleType: hdr.cycleType,
        phase: hdr.phase,
        startMs: hdr.startMs,
        endMs: hdr.endMs,
        start0: hdr.phase,
        start1: hdr.startMs,
        durationMs: maxEnd,
        trans: transOut,
        rot: rotOut,
        scale: scaleOut,
      },
      off,
    };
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
      return { texture: cached.texture, prop: cached.prop, off: off + 4 };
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
    for (let i = 0; i < 5; i += 1) {
      if (this.u8(off++)) off = this._readFloatAnim(off).off;
    }
    off += 4; // baseAlpha
    if (this.u8(off++)) off = this._readFloatAnim(off).off;
    let prop = null;
    if (this.u8(off++)) {
      const pRes = this.readSharedProp(off);
      prop = pRes.val;
      off = pRes.off;
    }
    this.texPropsById.set(id, { texture, prop });
    return { texture, prop, off };
  }

  _readElementProps(off) {
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_ALPHA, 15);
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_CULL, 4);
    if (this.u8(off++)) off = this._skipFixedRecord(off, REC_MAT_A, 24);
    if (this.u8(off++)) off = this._skipMatB(off);

    let texture = null;
    const rawProps = [];
    if (this.u8(off++)) {
      const tRes = this._readTexProp(off);
      texture = tRes.texture;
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
    } else if (this.u8(off++)) {
      const eRes = this.readSharedProp(off);
      if (eRes.val) rawProps.push(eRes.val);
      off = eRes.off;
    }

    return { texture, rawProps, off };
  }

  _readInlineGeo(off) {
    const vc = this.u16(off);
    off += 2;
    const hasPos = this.u8(off++);
    const positions = [];
    if (hasPos) {
      for (let i = 0; i < vc * 3; i += 1) {
        positions.push(cleanZero(this.f32(off + i * 4)));
      }
      off += vc * 12;
    }
    if (this.u8(off++)) off += vc * 12; // normals
    if (this.u8(off++)) off += vc * 4; // colors
    const hasUv = this.u8(off++);
    const hasUv2 = this.u8(off++);
    if (hasUv) off += vc * 8;
    if (hasUv2) off += vc * 8;

    let morph = null;
    let gmode;
    if (
      off + 5 <= this.len &&
      this.u8(off) === 1 &&
      this.u16(off + 1) === TAG_DEF &&
      this.u16(off + 3) === REC_ANIM_MORPH
    ) {
      const mhdrRes = this._readControllerHeader(off + 9);
      const mhdr = mhdrRes.val;
      off = mhdrRes.off;
      const mtag = this.u16(off);
      const sid = this.u16(off + 2);
      let targets;
      if (mtag === SHARED_REF) {
        if (!this.sharedMorph.has(sid)) {
          throw new Error(`Unresolved shared morph ref ${sid}`);
        }
        targets = this.sharedMorph.get(sid);
        off += 4;
      } else if (mtag === SHARED_DEF) {
        off += 4;
        const nTargets = this.u32(off);
        off += 4;
        targets = [];
        for (let t = 0; t < nTargets; t += 1) {
          const tVc = this.u16(off);
          off += 2;
          let tPos = null;
          if (this.u8(off++)) {
            tPos = new Array(tVc * 3);
            for (let i = 0; i < tVc * 3; i += 1) {
              tPos[i] = cleanZero(this.f32(off + i * 4));
            }
            off += tVc * 12;
          }
          if (this.u8(off++)) off += tVc * 12; // normals
          if (this.u8(off++)) off += tVc * 4; // colors
          off += 1;
          const wRes = this._readFloatChannel(off);
          off = wRes.off;
          targets.push({
            vc: tVc,
            positions: tPos,
            weightKind: wRes.val.kind,
            weightKeys: wRes.val.keys,
          });
        }
        this.sharedMorph.set(sid, targets);
      } else {
        throw new Error(`Unexpected morph target tag ${mtag} at offset ${off}`);
      }

      let minT = Infinity;
      let maxT = -Infinity;
      for (const tgt of targets) {
        const wks = tgt.weightKeys;
        const wst = tgt.weightKind === 0 ? 4 : 2;
        if (wks.length >= wst) {
          if (wks[0] < minT) minT = wks[0];
          if (wks[wks.length - wst] > maxT) maxT = wks[wks.length - wst];
        }
      }
      const mStart = Number.isFinite(minT) ? minT : 0;
      const mEnd = Number.isFinite(maxT) ? maxT : 0;
      morph = {
        speed: mhdr.speed,
        cycleType: mhdr.cycleType,
        phase: mhdr.phase,
        startMs: mStart,
        endMs: mEnd,
        durationMs: mEnd,
        targets,
      };
      gmode = 1;
    } else {
      gmode = this.u8(off++);
    }

    const ic = this.u16(off);
    off += 2;
    const indices = new Array(ic);
    for (let i = 0; i < ic; i += 1) {
      indices[i] = this.u16(off + i * 2);
    }
    off += ic * 2;

    const geo = { vc, positions, gmode, indices };
    if (morph !== null) geo.morph = morph;
    return { val: geo, off };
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
      if (!this.sharedGeo.has(sid)) throw new Error(`Unresolved shared geo ref ${sid}`);
      return { val: this.sharedGeo.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected shared geo tag ${tag} at offset ${off}`);
  }

  _readInlineGeoIndexed(off) {
    const nPos = this.u32(off);
    off += 4;
    const posTable = new Array(nPos * 3);
    for (let i = 0; i < nPos * 3; i += 1) {
      posTable[i] = cleanZero(this.f32(off + i * 4));
    }
    off += nPos * 12;

    const nNrm = this.u32(off);
    off += 4 + nNrm * 12;

    const nVerts = this.u32(off);
    off += 4;
    const positions = new Array(nVerts * 3);
    for (let i = 0; i < nVerts; i += 1) {
      const pIdx = this.u16(off);
      off += 12;
      if (pIdx >= nPos) throw new Error(`Indexed mesh vertex index ${pIdx} >= ${nPos}`);
      positions[i * 3] = posTable[pIdx * 3];
      positions[i * 3 + 1] = posTable[pIdx * 3 + 1];
      positions[i * 3 + 2] = posTable[pIdx * 3 + 2];
    }

    const nFaces = this.u32(off);
    off += 4;
    const indices = new Array(nFaces * 3);
    for (let i = 0; i < nFaces; i += 1) {
      indices[i * 3] = this.u16(off);
      indices[i * 3 + 1] = this.u16(off + 2);
      indices[i * 3 + 2] = this.u16(off + 4);
      off += 20;
    }

    return { val: { vc: nVerts, positions, gmode: 0, indices }, off };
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
      if (!this.sharedGeoIndexed.has(sid)) {
        throw new Error(`Unresolved indexed geo ref ${sid}`);
      }
      return { val: this.sharedGeoIndexed.get(sid), off: off + 4 };
    }
    throw new Error(`Unexpected indexed geo tag ${tag} at offset ${off}`);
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
    let vis = null;
    if (this.u8(off++)) {
      const vRes = this._readVisAnim(off);
      vis = vRes.val;
      off = vRes.off;
    }
    let anim = null;
    if (this.u8(off++)) {
      const aRes = this._readTrsAnim(off);
      anim = aRes.val;
      off = aRes.off;
    } else {
      off += 1;
    }
    const props = this._readElementProps(off);
    off = props.off;
    let billboardMode = null;
    if (extraTail === 4) {
      billboardMode = this.u32(off);
    }
    off += extraTail;

    const node = {
      kind: "node",
      ver: recVer,
      name: nameRes.val,
      transform: trRes.val,
      vis,
      anim,
      rawProps: props.rawProps,
      children,
    };
    if (billboardMode !== null) node.billboardMode = billboardMode;
    return { val: node, off };
  }

  _readCameraNode(off) {
    const res = this._readGroupNode(off, 0);
    off = res.off + 1;
    for (let i = 0; i < 3; i += 1) {
      off += 4;
      if (this.u8(off++)) off = this._readFloatAnim(off).off;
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

  readDynamicObject(off) {
    if (this.u16(off) !== TAG_DEF || this.u16(off + 2) !== REC_DYNAMIC_OBJ) {
      throw new Error(`Expected dynamic object record at offset ${off}`);
    }
    off += 8;
    const nameRes = this.readWstr(off);
    off = nameRes.off;
    let rawProp = null;
    if (this.u8(off++)) {
      const pRes = this.readSharedProp(off);
      rawProp = pRes.val;
      off = pRes.off;
    }
    off += 60; // object root RTS (ignored; node hierarchy carries transforms)
    const rootRes = this.readSceneNode(off);
    return {
      val: {
        name: nameRes.val,
        rawProp,
        root: rootRes.val,
      },
      off: rootRes.off,
    };
  }
}

// ---------------------------------------------------------------------------
// 9. Physics-Only Obstacle & Event Extractor
// ---------------------------------------------------------------------------

function propHasObjectType(prop, expected) {
  if (!prop) return false;
  for (const child of prop.children || []) {
    if (child.name === "object") {
      if (child.attrs && child.attrs.type === expected) return true;
      for (const sub of child.children || []) {
        if (sub.name === "type" && sub.val === expected) return true;
      }
    }
  }
  return false;
}

function propHasDirectChild(prop, childName) {
  if (!prop || !Array.isArray(prop.children)) return false;
  for (let i = 0; i < prop.children.length; i += 1) {
    if (prop.children[i].name === childName) return true;
  }
  return false;
}

function extractObstacleVelFactor(prop) {
  if (!prop) return 1.0;
  for (const child of prop.children || []) {
    if (child.name === "object" && child.attrs && child.attrs.velFactor !== undefined) {
      const val = Number(child.attrs.velFactor);
      return Number.isFinite(val) ? cleanZero(val) : 1.0;
    }
  }
  return 1.0;
}

function extractEventProps(prop, out = null) {
  const target = out || { hasGravity: false, gravity: 1.0, hasScale: false, scale: 100.0 };
  if (!prop) return target;
  for (const ch of prop.children || []) {
    const attrs = ch.attrs || {};
    if (ch.name === "gravity") {
      target.hasGravity = true;
      const val = Number(attrs.value !== undefined ? attrs.value : "1.0");
      target.gravity = Number.isFinite(val) ? cleanZero(val) : 1.0;
    } else if (ch.name === "scale") {
      target.hasScale = true;
      const val = Number(attrs.value !== undefined ? attrs.value : "100.0");
      target.scale = Number.isFinite(val) ? cleanZero(val) : 100.0;
    }
  }
  return target;
}

function collectSubtreeEventProps(node, out) {
  for (const prop of node.rawProps || []) {
    extractEventProps(prop, out);
  }
  for (const ch of node.children || []) {
    collectSubtreeEventProps(ch, out);
  }
  return out;
}

function extractFlagOverrides(prop) {
  const flags = {};
  if (!prop) return flags;

  function walk(node) {
    const name = node.name;
    const val = node.val || "";
    const attrs = node.attrs || {};
    if (name === "ob" || name === "inv" || name === "press" || name === "press100") {
      flags[name] = !(val === "0" || attrs.value === "0");
    }
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "ob" || k === "inv" || k === "press" || k === "press100") {
        flags[k] = v !== "0";
      }
    }
    for (const ch of node.children || []) walk(ch);
  }

  walk(prop);
  return flags;
}

function expandObstacleTriIndices(geo, ver) {
  const raw = geo.indices;
  const gmode = geo.gmode;
  if (!raw || raw.length < 3) return [];
  if (gmode === 1 || ver === REC_TRISTRIP) {
    const tris = [];
    for (let i = 0; i < raw.length - 2; i += 1) {
      const a = raw[i];
      const b = raw[i + 1];
      const c = raw[i + 2];
      if (a === b || b === c || c === a) continue;
      if ((i & 1) === 0) {
        tris.push(a, b, c);
      } else {
        tris.push(b, a, c);
      }
    }
    return tris;
  }
  if (gmode === 0 && (ver === REC_TRILIST || ver === REC_MESH_INDEXED)) {
    if (raw.length % 3 !== 0) return [];
    return raw.slice();
  }
  if (gmode === 2) {
    const tris = [];
    const root = raw[0];
    for (let i = 1; i < raw.length - 1; i += 1) {
      const a = root;
      const b = raw[i];
      const c = raw[i + 1];
      if (a !== b && b !== c && c !== a) {
        tris.push(a, b, c);
      }
    }
    return tris;
  }
  throw new Error(`Unsupported obstacle geometry mode ${gmode} for record ${ver}`);
}

function compactMorph(morph) {
  if (!morph || !Array.isArray(morph.targets) || morph.targets.length === 0) {
    return null;
  }
  const targetsOut = [];
  for (const tgt of morph.targets) {
    if (!tgt.positions || tgt.positions.length === 0) continue;
    const stride = tgt.weightKind === 0 ? 4 : 2;
    const weightKeys = tgt.weightKeys.map((v, i) =>
      i % stride !== 0 ? roundN(v, 6) : Math.trunc(v)
    );
    targetsOut.push({
      positions: tgt.positions.map((v) => roundN(v, 5)),
      weightKind: tgt.weightKind,
      weightKeys,
    });
  }
  if (targetsOut.length === 0) return null;
  const out = {
    startMs: Math.trunc(morph.startMs || 0),
    endMs: Math.trunc(morph.endMs !== undefined ? morph.endMs : (morph.durationMs || 0)),
    targets: targetsOut,
  };
  const cyc = Math.trunc(morph.cycleType || 0);
  if (cyc === 1 || cyc === 2) out.cycleType = cyc;
  const phase = Math.trunc(morph.phase || 0);
  if (phase !== 0) out.phase = phase;
  const spd = Number(morph.speed !== undefined ? morph.speed : 1.0);
  if (Number.isFinite(spd) && Math.abs(spd - 1.0) > 1e-5) {
    out.speed = roundN(spd, 6);
  }
  return out;
}

function hasNonFiniteValue(val) {
  if (typeof val === "number") return !Number.isFinite(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      if (hasNonFiniteValue(val[i])) return true;
    }
    return false;
  }
  if (val && typeof val === "object") {
    for (const v of Object.values(val)) {
      if (hasNonFiniteValue(v)) return true;
    }
  }
  return false;
}

function rtsToMat4F64(tr) {
  const { r, t, s } = tr;
  return [
    r[0] * s[0], r[1] * s[1], r[2] * s[2], t[0],
    r[3] * s[0], r[4] * s[1], r[5] * s[2], t[1],
    r[6] * s[0], r[7] * s[1], r[8] * s[2], t[2],
    0, 0, 0, 1,
  ];
}

function mulMat4F64(a, b) {
  const out = new Array(16);
  for (let row = 0; row < 4; row += 1) {
    const r4 = row * 4;
    const a0 = a[r4];
    const a1 = a[r4 + 1];
    const a2 = a[r4 + 2];
    const a3 = a[r4 + 3];
    out[r4] = a0 * b[0] + a1 * b[4] + a2 * b[8] + a3 * b[12];
    out[r4 + 1] = a0 * b[1] + a1 * b[5] + a2 * b[9] + a3 * b[13];
    out[r4 + 2] = a0 * b[2] + a1 * b[6] + a2 * b[10] + a3 * b[14];
    out[r4 + 3] = a0 * b[3] + a1 * b[7] + a2 * b[11] + a3 * b[15];
  }
  return out;
}

function isIdentityMat4(m, eps = 1e-6) {
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(m[i] - IDENTITY_MAT4[i]) > eps) return false;
  }
  return true;
}

function keysVary(keys, stride, valOffsets) {
  const cnt = Math.floor(keys.length / stride);
  if (cnt < 2) return false;
  for (let k = 1; k < cnt; k += 1) {
    const base = k * stride;
    for (let oi = 0; oi < valOffsets.length; oi += 1) {
      const vo = valOffsets[oi];
      if (Math.abs(keys[base + vo] - keys[vo]) > 1e-6) return true;
    }
  }
  if ((stride === 4 || stride === 10) && valOffsets.length > 0) {
    const lastVo = valOffsets[valOffsets.length - 1];
    for (let i = 0; i < keys.length; i += 1) {
      if (i % stride > lastVo && Math.abs(keys[i]) > 1e-6) return true;
    }
  }
  return false;
}

function morphIsEffective(geo) {
  const morph = geo && geo.morph;
  if (!morph || !Array.isArray(morph.targets) || morph.targets.length === 0) return false;
  return (morph.endMs || 0) > (morph.startMs || 0);
}

function meshIsExportedToKtkz(node) {
  if (!node || node.kind !== "mesh" || !node.geo) return false;
  return Boolean(
    node.geo.positions &&
    node.geo.positions.length > 0 &&
    node.geo.indices &&
    node.geo.indices.length > 0 &&
    expandObstacleTriIndices(node.geo, node.ver).length > 0
  );
}

function nodeHasEffectivePhysicsAnim(node) {
  const vis = node.vis;
  if (vis && (vis.endMs || vis.durationMs || 0) > (vis.startMs || 0)) {
    const ks = vis.keys || [];
    if (ks.length >= 4) {
      const first = ks[1];
      for (let i = 3; i < ks.length; i += 2) {
        if (ks[i] !== first) return true;
      }
    }
  }
  if (node.kind === "mesh" && morphIsEffective(node.geo)) {
    return true;
  }
  const anim = node.anim;
  if (!anim) return false;
  const tr = anim.trans;
  if (tr && (tr.endMs !== undefined ? tr.endMs : (anim.durationMs || 0)) > (tr.startMs || 0)) {
    const stride = tr.kind === 0 ? 10 : 4;
    if (keysVary(tr.keys || [], stride, [1, 2, 3])) return true;
  }
  const rot = anim.rot;
  if (rot && (rot.endMs !== undefined ? rot.endMs : (anim.durationMs || 0)) > (rot.startMs || 0)) {
    if (rot.kind === 1) {
      if (keysVary(rot.keys || [], 5, [1, 2, 3, 4])) return true;
    } else if (rot.kind === 4) {
      for (const ax of rot.axes || []) {
        if (ax && typeof ax === "object" && !Array.isArray(ax)) {
          const stride = ax.kind === 0 ? 4 : 2;
          if (keysVary(ax.keys || [], stride, [1])) return true;
        } else if (Array.isArray(ax) && keysVary(ax, 4, [1])) {
          return true;
        }
      }
    }
  }
  const sc = anim.scale;
  if (sc && (sc.endMs !== undefined ? sc.endMs : (anim.durationMs || 0)) > (sc.startMs || 0)) {
    const stride = sc.kind === 0 ? 10 : 4;
    if (keysVary(sc.keys || [], stride, [1, 2, 3])) return true;
  }
  return false;
}

function stripAndPropagatePhysicsNode(
  node,
  parentFlags,
  geoIntern,
  geoTable,
  { forceNonCollidable = false, flagMode = "inherit", obsPressState = null } = {}
) {
  let flags;
  let childFlags;
  if (flagMode === "single_level") {
    // 1-level parent propagation: each mesh consumes (ob, inv) from its direct
    // parent, while this node's own trailing property overwrites (ob, inv) for
    // its direct children and updates obstacle-wide press/press100 flags.
    flags = {
      ob: Boolean(parentFlags.ob),
      inv: Boolean(parentFlags.inv),
      press: false,
      press100: false,
    };
    const rawProps = node.rawProps || [];
    const ownProp = rawProps.length > 0 ? rawProps[rawProps.length - 1] : null;
    let childOb = false;
    let childInv = false;
    if (ownProp) {
      childOb = propHasDirectChild(ownProp, "ob");
      childInv = propHasDirectChild(ownProp, "inv");
      if (obsPressState) {
        if (propHasDirectChild(ownProp, "press")) {
          obsPressState.press = true;
          obsPressState.press100 = false;
        } else if (propHasDirectChild(ownProp, "press100")) {
          obsPressState.press = true;
          obsPressState.press100 = true;
        }
      }
    }
    childFlags = { ob: childOb, inv: childInv, press: false, press100: false };
  } else {
    flags = { ...parentFlags };
    for (const prop of node.rawProps || []) {
      Object.assign(flags, extractFlagOverrides(prop));
    }
    childFlags = flags;
  }

  const outChildren = (node.children || []).map((ch) =>
    stripAndPropagatePhysicsNode(ch, childFlags, geoIntern, geoTable, {
      forceNonCollidable,
      flagMode,
      obsPressState,
    })
  );

  const transform = {
    r: node.transform.r.map(finiteOrZero),
    t: node.transform.t.map(finiteOrZero),
    s: node.transform.s.map(finiteOrZero),
  };

  if (node.kind === "node") {
    const out = {
      kind: "node",
      name: node.name,
      transform,
      ob: forceNonCollidable ? false : Boolean(flags.ob),
      inv: Boolean(flags.inv),
      press: Boolean(flags.press),
      press100: Boolean(flags.press100),
      children: outChildren,
    };
    if (node.anim !== null && node.anim !== undefined) out.anim = node.anim;
    if (node.vis !== null && node.vis !== undefined) out.vis = node.vis;
    return out;
  }

  const geo = node.geo;
  let geoId = null;
  let triCount = 0;
  if (geo) {
    const triIndices = expandObstacleTriIndices(geo, node.ver);
    triCount = Math.floor(triIndices.length / 3);
    const geoType = geo.gmode === 1 || node.ver === REC_TRISTRIP ? "tristrip" : "trilist";
    let byType = geoIntern.get(geo);
    if (!byType) {
      byType = new Map();
      geoIntern.set(geo, byType);
    }
    if (byType.has(geoType)) {
      geoId = byType.get(geoType);
    } else {
      geoId = geoTable.length;
      byType.set(geoType, geoId);
      const geoEntry = {
        geoType,
        positions: geo.positions.map(finiteOrZero),
        indices: triIndices,
      };
      const cm = compactMorph(geo.morph);
      if (cm !== null) geoEntry.morph = cm;
      geoTable.push(geoEntry);
    }
  }

  const inv = Boolean(flags.inv);
  const ob = forceNonCollidable ? false : Boolean(flags.ob);
  return {
    kind: "mesh",
    name: node.name,
    transform,
    ob,
    inv,
    press: Boolean(flags.press),
    press100: Boolean(flags.press100),
    visible: !inv,
    collidable: ob,
    geoId,
    triCount,
    children: outChildren,
  };
}

function collectAnimStats(node, geoTable) {
  let maxDur = 0;
  let animated = false;
  let collidableTris = 0;
  let visualTris = 0;

  function walk(n) {
    if (n.anim) {
      animated = true;
      let d = Math.trunc(n.anim.durationMs || 0);
      for (const chKey of ["trans", "rot", "scale"]) {
        const ch = n.anim[chKey];
        if (ch && ch.endMs !== undefined) {
          d = Math.max(d, Math.trunc(ch.endMs || 0));
        }
      }
      if (d > maxDur) maxDur = d;
    }
    if (n.vis) {
      animated = true;
      const d = Math.trunc(n.vis.endMs !== undefined ? n.vis.endMs : (n.vis.durationMs || 0));
      if (d > maxDur) maxDur = d;
    }
    if (n.kind === "mesh") {
      if (n.geoId !== null && n.geoId !== undefined && geoTable[n.geoId] && geoTable[n.geoId].morph) {
        animated = true;
        const d = Math.trunc(geoTable[n.geoId].morph.endMs || 0);
        if (d > maxDur) maxDur = d;
      }
      const tc = n.triCount || 0;
      if (n.collidable) collidableTris += tc;
      if (n.visible) visualTris += tc;
    }
    for (const ch of n.children || []) walk(ch);
  }

  walk(node);
  return { maxDur, animated, collidableTris, visualTris };
}

function extractTrackObstacles(buf, trackId) {
  const reader = new FullSceneReader(buf);
  const { val: root, off: rootEndOff } = reader.readSceneNode(12);

  const obstacles = [];
  const events = [];
  const geoTable = [];
  const geoIntern = new Map();
  const sceneAnims = [];
  const staticMeshIndicesSet = new Set();

  let nextMeshIdx = 0;
  function collectMeshIndices(node) {
    const out = [];
    if (meshIsExportedToKtkz(node)) {
      out.push(nextMeshIdx);
      nextMeshIdx += 1;
    }
    for (const ch of node.children || []) {
      const sub = collectMeshIndices(ch);
      for (let i = 0; i < sub.length; i += 1) out.push(sub[i]);
    }
    return out;
  }

  function walkRootForSceneAnims(node, parentMat, parentFlags) {
    const flags = { ...parentFlags };
    for (const prop of node.rawProps || []) {
      Object.assign(flags, extractFlagOverrides(prop));
    }

    if (nodeHasEffectivePhysicsAnim(node)) {
      const subtreeIndices = collectMeshIndices(node);
      if (!flags.inv && subtreeIndices.length > 0) {
        const stripped = stripAndPropagatePhysicsNode(node, parentFlags, geoIntern, geoTable, {
          forceNonCollidable: true,
          flagMode: "inherit",
        });
        const stats = collectAnimStats(stripped, geoTable);
        if (stats.animated && stats.visualTris > 0) {
          const wrappedRoot = isIdentityMat4(parentMat)
            ? stripped
            : {
                kind: "node",
                name: "__scene_parent__",
                matrix: parentMat.map((v) => roundN(v, 7)),
                transform: {
                  r: IDENTITY_RTS.r.slice(),
                  t: IDENTITY_RTS.t.slice(),
                  s: IDENTITY_RTS.s.slice(),
                },
                ob: false,
                inv: false,
                press: false,
                press100: false,
                children: [stripped],
              };
          for (const idx of subtreeIndices) staticMeshIndicesSet.add(idx);
          if (!hasNonFiniteValue(wrappedRoot)) {
            sceneAnims.push({
              name: node.name || `scene_${sceneAnims.length}`,
              source: "scene",
              ob: false,
              inv: false,
              press: false,
              press100: false,
              animated: true,
              durationMs: stats.maxDur,
              collidableTriangles: 0,
              visualTriangles: stats.visualTris,
              root: wrappedRoot,
            });
          }
        }
      }
      return;
    }

    if (meshIsExportedToKtkz(node)) {
      nextMeshIdx += 1;
    }
    const curMat = mulMat4F64(parentMat, rtsToMat4F64(node.transform));
    for (const ch of node.children || []) {
      walkRootForSceneAnims(ch, curMat, flags);
    }
  }

  const initFlags = { ob: false, inv: false, press: false, press100: false };
  walkRootForSceneAnims(root, IDENTITY_MAT4.slice(), initFlags);

  // Scan dynamic obstacle/event records after root scene graph
  let scanIdx = rootEndOff;
  while (scanIdx < buf.length) {
    const pos = buf.indexOf(DYNAMIC_OBJ_SIG, scanIdx);
    if (pos < 0 || pos + 12 > buf.length) break;
    const nlen = buf.readUInt32LE(pos + 8);
    if (nlen < 1 || nlen > 128 || pos + 12 + 2 * nlen > buf.length) {
      scanIdx = pos + 2;
      continue;
    }
    let parsed;
    try {
      parsed = reader.readDynamicObject(pos);
    } catch {
      scanIdx = pos + 2;
      continue;
    }
    scanIdx = parsed.off;
    const obsRaw = parsed.val;
    const isObstacle = propHasObjectType(obsRaw.rawProp, "obstacle");
    const isEvent = !isObstacle && propHasObjectType(obsRaw.rawProp, "event");
    if (!isObstacle && !isEvent) continue;

    if (isEvent) {
      const evProps = extractEventProps(obsRaw.rawProp);
      collectSubtreeEventProps(obsRaw.root, evProps);
      const evRootFlags = { ob: true, inv: true, press: false, press100: false };
      const evRoot = stripAndPropagatePhysicsNode(obsRaw.root, evRootFlags, geoIntern, geoTable, {
        flagMode: "inherit",
      });
      const stats = collectAnimStats(evRoot, geoTable);
      events.push({
        name: obsRaw.name,
        source: "event",
        hasGravity: Boolean(evProps.hasGravity),
        gravity: evProps.gravity,
        hasScale: Boolean(evProps.hasScale),
        scale: evProps.scale,
        animated: stats.animated,
        durationMs: stats.maxDur,
        eventTriangles: stats.collidableTris,
        root: evRoot,
      });
      continue;
    }

    const rootProp = obsRaw.rawProp;
    const obsPressState = { press: false, press100: false };
    const entryFlags = { ob: false, inv: false, press: false, press100: false };
    const strippedRoot = stripAndPropagatePhysicsNode(obsRaw.root, entryFlags, geoIntern, geoTable, {
      flagMode: "single_level",
      obsPressState,
    });
    const stats = collectAnimStats(strippedRoot, geoTable);
    const velFactor = extractObstacleVelFactor(rootProp);
    const obsEntry = {
      name: obsRaw.name,
      source: "obstacle",
      ob: propHasDirectChild(rootProp, "ob"),
      inv: propHasDirectChild(rootProp, "inv"),
      press: Boolean(obsPressState.press),
      press100: Boolean(obsPressState.press100),
      animated: stats.animated,
      durationMs: stats.maxDur,
      collidableTriangles: stats.collidableTris,
      visualTriangles: stats.visualTris,
      root: strippedRoot,
    };
    if (velFactor !== 1.0) {
      obsEntry.velFactor = velFactor;
    }
    obstacles.push(obsEntry);
  }

  for (const sa of sceneAnims) obstacles.push(sa);

  const staticMeshIndices = Array.from(staticMeshIndicesSet).sort((a, b) => a - b);
  if (obstacles.length === 0 && events.length === 0) {
    return { obs: null, parsedRoot: root };
  }

  const obsDoc = {
    version: 3,
    trackId: String(trackId || ""),
    staticMeshIndices,
    geometries: geoTable,
    obstacles,
  };
  if (events.length > 0) {
    obsDoc.events = events;
  }
  return { obs: obsDoc, parsedRoot: root };
}

// ---------------------------------------------------------------------------
// 10. Main Public API: extractTrackSidecarsFrom1s
// ---------------------------------------------------------------------------

/**
 * Deterministically extract all physics sidecars for one track from its
 * unpacked `.1s` scene binary, parsed scene root, KTKZ mesh list, and bounds.
 */
export function extractTrackSidecarsFrom1s({
  raw1s,
  trackId,
  trackDir = null,
  parsedRoot = null,
  ktkzMeshes = null,
  ktkzStats = null,
  mirrorX = true,
  commonMeta = null,
} = {}) {
  const buf = toBuffer(raw1s);
  const tid = String(trackId || "");

  // 1. Obstacles, events, and animated scene subtrees (also supplies root if caller omitted it)
  let obs = null;
  let effectiveRoot = parsedRoot;
  try {
    const obsRes = extractTrackObstacles(buf, tid);
    obs = obsRes.obs;
    if (!effectiveRoot) effectiveRoot = obsRes.parsedRoot;
  } catch {
    obs = null;
  }

  // 2. Scan top-level binary object records once & share geometry parse cache
  const records = scanObjectRecords(buf);
  const geoCache = new Map();

  // 3. Derive raw start point + bounds -> manifestPatch + startPose
  const rawBounds =
    ktkzStats && ktkzStats.bounds && Array.isArray(ktkzStats.bounds.min) && Array.isArray(ktkzStats.bounds.max)
      ? ktkzStats.bounds
      : { min: [0, 0, 0], max: [0, 0, 0] };
  const cMin = [rawBounds.min[0], rawBounds.min[1], rawBounds.min[2]];
  const cMax = [rawBounds.max[0], rawBounds.max[1], rawBounds.max[2]];

  const startInfo = extractRawStartPointAndDir(buf, records, geoCache);
  const cGroundZ = startInfo
    ? roundN(startInfo.point[2], 7)
    : roundN(cMin[2], 7);

  const manifestPatch = {
    cMin,
    cMax,
    cGroundZ,
    legacyCourse: false,
  };

  const startPose = buildStartPoseRecord(startInfo, cMin, cMax, cGroundZ, Boolean(mirrorX));

  // 4. Track properties (lap count + marker counts)
  let metaEntry = null;
  if (commonMeta instanceof Map) {
    metaEntry = commonMeta.get(tid) || null;
  } else if (commonMeta && typeof commonMeta === "object" && Object.prototype.hasOwnProperty.call(commonMeta, tid)) {
    metaEntry = commonMeta[tid];
  }
  const hasAuthoredLaps =
    metaEntry !== null &&
    Number.isInteger(metaEntry.lapCount) &&
    metaEntry.lapCount > 0 &&
    metaEntry.lapSource === "authored";

  const properties = {
    lapCount: hasAuthoredLaps ? metaEntry.lapCount : DEFAULT_LAP_COUNT,
    lapSource: hasAuthoredLaps ? "authored" : "default",
    courseMarkers: countNonOverlapping(buf, COURSE_KEY_UTF16),
    courseReverseMarkers: countNonOverlapping(buf, COURSE_REVERSE_KEY_UTF16),
    checkPointMarkers: countNonOverlapping(buf, CHECKPOINT_KEY_UTF16),
    courseGates: false,
  };

  // 5. Surfaces + railSurfaces from static scene root
  const { surfaces, railSurfaces } = effectiveRoot
    ? extractSurfacesAndRails(effectiveRoot, ktkzMeshes || [])
    : { surfaces: { meshes: [] }, railSurfaces: null };

  // 6. Rail polylines associated with railSurfaces
  const railPolyline = buildRailPolylines(buf, records, ktkzMeshes || [], railSurfaces);

  // 7. Canonical course element graph (fail closed -> null on parse error)
  let graph = null;
  try {
    graph = buildCourseElementGraph(buf, records, geoCache, railPolyline, railSurfaces);
  } catch {
    graph = null;
  }

  // 8. Per-track `<warp>` config from adjacent `track.bml` / `track.xml`, or
  //    explicit deferred cutaway fallback when `track.{bml,xml}` is natively
  //    absent (`missing-file`) and `track.1s` defines a `REC_CAMERA`
  //    `"warpnextcamera_cam"` record (camera-cutaway portal tracks ship without
  //    `track.{bml,xml}`, whereas `<warp>` fairy portal tracks never carry
  //    `"warpnextcamera_cam"`).
  const warpEdgeCount = countGraphWarpnextElements(graph);
  const hasWarpnextCamera =
    findObjectRecord(records, REC_CAMERA, WARPNEXT_CAMERA_NAME) !== null;
  const warpInspect = trackDir
    ? inspectTrackWarpConfigFromDir(trackDir)
    : { status: "missing-file", warpConfig: null, sourceFile: null };
  const warpConfig =
    warpInspect.status === "found"
      ? warpInspect.warpConfig
      : warpEdgeCount > 0 &&
          (warpInspect.status === "authored-none" ||
            (warpInspect.status === "missing-file" && hasWarpnextCamera))
        ? { ...EXPLICIT_DEFERRED_WARP_CONFIG }
        : null;

  return {
    manifestPatch,
    startPose,
    properties,
    surfaces,
    railSurfaces,
    railPolyline,
    graph,
    obs,
    warpConfig,
    warpConfigStatus: warpInspect.status,
    warpEdgeCount,
    hasWarpnextCamera,
  };
}
