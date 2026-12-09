/*
 * ReKart Arena — Zero-Dependency ONNX Protobuf Parser, Static Auditor & Lightweight Runner
 *
 * Implements:
 *   1. Pure JS Protobuf wire reader/writer for ONNX ModelProto (onnx.proto3)
 *   2. Static security & compute audit:
 *        - Rejects PyTorch/ZIP/Pickle magic and malformed protobuf
 *        - Enforces IR version & Opset 17..21 on standard domain ("" / "ai.onnx") only
 *        - Enforces official standard operator whitelist (ONNX_ALLOWED_OPS)
 *        - Rejects external tensor data_location references
 *        - Computes static MACs across Gemm / MatMul / Conv / GRU / LSTM / RNN (<= 36M)
 *        - Computes recurrent hidden state h_state byte budget (<= 16 KB)
 *   3. Minimal pure-JS ONNX forward runner for live verification rollouts
 *   4. Minimal spec-compliant ONNX binary builders for starter kits & automated tests
 */

import {
  ARENA_LIMITS,
  ONNX_ALLOWED_DOMAINS,
  ONNX_ALLOWED_OPS,
  detectForbiddenBinaryMagic,
} from "./submission-spec.mjs";

// ONNX TensorProto.DataType enum -> byte size
export const ONNX_DTYPE_INFO = Object.freeze({
  1: { name: "FLOAT", bytes: 4 },
  2: { name: "UINT8", bytes: 1 },
  3: { name: "INT8", bytes: 1 },
  4: { name: "UINT16", bytes: 2 },
  5: { name: "INT16", bytes: 2 },
  6: { name: "INT32", bytes: 4 },
  7: { name: "INT64", bytes: 8 },
  8: { name: "STRING", bytes: 0 },
  9: { name: "BOOL", bytes: 1 },
  10: { name: "FLOAT16", bytes: 2 },
  11: { name: "DOUBLE", bytes: 8 },
  12: { name: "UINT32", bytes: 4 },
  13: { name: "UINT64", bytes: 8 },
  16: { name: "BFLOAT16", bytes: 2 },
});

const PRIMARY_OBS_NAME_RX = /^(?:obs|observation|input|x)$/i;
const PRIMARY_OUT_NAME_RX = /^(?:action_logits|logits|actions?|output|y)$/i;
const HIDDEN_STATE_NAME_RX =
  /^(?:h_state|h_in|h_out|c_in|c_out|hx|cx|hy|cy|hidden(?:_state|_in|_out)?|state(?:_in|_out)?|rnn_state)(?:[_.\-]\w+)?$/i;

// ---------------------------------------------------------------------------
// Minimal Protobuf Wire Reader
// ---------------------------------------------------------------------------

class ProtoReader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.pos = start;
    this.end = end;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  eof() {
    return this.pos >= this.end;
  }

  readVarintBigInt() {
    let result = 0n;
    let shift = 0n;
    let count = 0;
    while (true) {
      if (this.pos >= this.end) {
        throw new Error("Protobuf truncated while reading varint");
      }
      if (count >= 10) {
        throw new Error("Protobuf varint exceeds 10 bytes");
      }
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      count += 1;
    }
    return result;
  }

  readInt64Number() {
    const u = this.readVarintBigInt();
    // Convert unsigned 64-bit two's complement to signed BigInt
    const signed = u >= (1n << 63n) ? u - (1n << 64n) : u;
    return Number(signed);
  }

  readUint32() {
    return Number(this.readVarintBigInt() & BigInt(0xffffffff));
  }

  readFloat32() {
    if (this.pos + 4 > this.end) {
      throw new Error("Protobuf truncated while reading fixed32/float");
    }
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat64() {
    if (this.pos + 8 > this.end) {
      throw new Error("Protobuf truncated while reading fixed64/double");
    }
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readBytes() {
    const lenBig = this.readVarintBigInt();
    const len = Number(lenBig);
    if (!Number.isSafeInteger(len) || len < 0 || this.pos + len > this.end) {
      throw new Error(`Protobuf invalid length-delimited field length: ${lenBig}`);
    }
    const sub = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return sub;
  }

  readString() {
    const b = this.readBytes();
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");
  }

  readTag() {
    const tag = this.readVarintBigInt();
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNumber <= 0) {
      throw new Error(`Protobuf invalid field number ${fieldNumber}`);
    }
    return { fieldNumber, wireType };
  }

  skipField(wireType) {
    if (wireType === 0) {
      this.readVarintBigInt();
    } else if (wireType === 1) {
      if (this.pos + 8 > this.end) throw new Error("Protobuf truncated skipping wireType 1");
      this.pos += 8;
    } else if (wireType === 2) {
      this.readBytes();
    } else if (wireType === 5) {
      if (this.pos + 4 > this.end) throw new Error("Protobuf truncated skipping wireType 5");
      this.pos += 4;
    } else {
      throw new Error(`Protobuf unsupported wireType ${wireType}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Minimal Protobuf Wire Writer
// ---------------------------------------------------------------------------

class ProtoWriter {
  constructor() {
    this.chunks = [];
  }

  writeByte(b) {
    this.chunks.push(Uint8Array.of(b & 0xff));
  }

  writeRaw(u8) {
    this.chunks.push(u8 instanceof Uint8Array ? u8 : new Uint8Array(u8));
  }

  writeVarint(value) {
    let v = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    if (v < 0n) {
      v = (1n << 64n) + v;
    }
    const bytes = [];
    while (v >= 0x80n) {
      bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    bytes.push(Number(v & 0x7fn));
    this.chunks.push(Uint8Array.from(bytes));
  }

  writeTag(fieldNumber, wireType) {
    this.writeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
  }

  writeInt64Field(fieldNumber, value) {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value);
  }

  writeFloatField(fieldNumber, value) {
    this.writeTag(fieldNumber, 5);
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, value, true);
    this.chunks.push(b);
  }

  writeBytesField(fieldNumber, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.writeTag(fieldNumber, 2);
    this.writeVarint(u8.byteLength);
    this.chunks.push(u8);
  }

  writeStringField(fieldNumber, str) {
    this.writeBytesField(fieldNumber, Buffer.from(String(str), "utf8"));
  }

  writePackedInt64Field(fieldNumber, values) {
    const sub = new ProtoWriter();
    for (const v of values) sub.writeVarint(v);
    this.writeBytesField(fieldNumber, sub.finish());
  }

  finish() {
    let total = 0;
    for (const c of this.chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// ONNX Protobuf Decoders
// ---------------------------------------------------------------------------

function parseDimension(bytes) {
  const r = new ProtoReader(bytes);
  const dim = { dimValue: null, dimParam: null };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 0) dim.dimValue = r.readInt64Number();
    else if (fieldNumber === 2 && wireType === 2) dim.dimParam = r.readString();
    else r.skipField(wireType);
  }
  return dim;
}

function parseTensorShape(bytes) {
  const r = new ProtoReader(bytes);
  const dims = [];
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) dims.push(parseDimension(r.readBytes()));
    else r.skipField(wireType);
  }
  return dims;
}

function parseTensorType(bytes) {
  const r = new ProtoReader(bytes);
  const info = { elemType: 0, dims: [] };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 0) info.elemType = r.readInt64Number();
    else if (fieldNumber === 2 && wireType === 2) info.dims = parseTensorShape(r.readBytes());
    else r.skipField(wireType);
  }
  return info;
}

function parseTypeProto(bytes) {
  const r = new ProtoReader(bytes);
  let tensorType = null;
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) tensorType = parseTensorType(r.readBytes());
    else r.skipField(wireType);
  }
  return { tensorType };
}

function parseValueInfo(bytes) {
  const r = new ProtoReader(bytes);
  const vi = { name: "", type: null };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) vi.name = r.readString();
    else if (fieldNumber === 2 && wireType === 2) vi.type = parseTypeProto(r.readBytes());
    else r.skipField(wireType);
  }
  return vi;
}

function parseTensorProto(bytes) {
  const r = new ProtoReader(bytes);
  const t = {
    name: "",
    dims: [],
    dataType: 0,
    floatData: [],
    int32Data: [],
    int64Data: [],
    rawData: null,
    dataLocation: 0,
  };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) {
      if (wireType === 0) {
        t.dims.push(r.readInt64Number());
      } else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) t.dims.push(sub.readInt64Number());
      } else {
        r.skipField(wireType);
      }
    } else if (fieldNumber === 2 && wireType === 0) {
      t.dataType = r.readInt64Number();
    } else if (fieldNumber === 4) {
      if (wireType === 5) {
        t.floatData.push(r.readFloat32());
      } else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) t.floatData.push(sub.readFloat32());
      } else {
        r.skipField(wireType);
      }
    } else if (fieldNumber === 5) {
      if (wireType === 0) {
        t.int32Data.push(r.readInt64Number());
      } else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) t.int32Data.push(sub.readInt64Number());
      } else {
        r.skipField(wireType);
      }
    } else if (fieldNumber === 7) {
      if (wireType === 0) {
        t.int64Data.push(r.readInt64Number());
      } else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) t.int64Data.push(sub.readInt64Number());
      } else {
        r.skipField(wireType);
      }
    } else if (fieldNumber === 8 && wireType === 2) {
      t.name = r.readString();
    } else if (fieldNumber === 9 && wireType === 2) {
      t.rawData = r.readBytes();
    } else if (fieldNumber === 14 && wireType === 0) {
      t.dataLocation = r.readInt64Number();
    } else {
      r.skipField(wireType);
    }
  }
  return t;
}

function parseAttribute(bytes) {
  const r = new ProtoReader(bytes);
  const attr = {
    name: "",
    type: 0,
    f: 0,
    i: 0,
    s: "",
    t: null,
    g: null,
    floats: [],
    ints: [],
    strings: [],
    tensors: [],
    graphs: [],
  };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) attr.name = r.readString();
    else if (fieldNumber === 2 && wireType === 5) attr.f = r.readFloat32();
    else if (fieldNumber === 3 && wireType === 0) attr.i = r.readInt64Number();
    else if (fieldNumber === 4 && wireType === 2) attr.s = r.readString();
    else if (fieldNumber === 5 && wireType === 2) attr.t = parseTensorProto(r.readBytes());
    else if (fieldNumber === 6 && wireType === 2) attr.g = parseGraphProto(r.readBytes());
    else if (fieldNumber === 7) {
      if (wireType === 5) attr.floats.push(r.readFloat32());
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) attr.floats.push(sub.readFloat32());
      } else r.skipField(wireType);
    } else if (fieldNumber === 8) {
      if (wireType === 0) attr.ints.push(r.readInt64Number());
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) attr.ints.push(sub.readInt64Number());
      } else r.skipField(wireType);
    } else if (fieldNumber === 9 && wireType === 2) attr.strings.push(r.readString());
    else if (fieldNumber === 10 && wireType === 2) attr.tensors.push(parseTensorProto(r.readBytes()));
    else if (fieldNumber === 11 && wireType === 2) attr.graphs.push(parseGraphProto(r.readBytes()));
    else if (fieldNumber === 20 && wireType === 0) attr.type = r.readInt64Number();
    else r.skipField(wireType);
  }
  return attr;
}

function parseNodeProto(bytes) {
  const r = new ProtoReader(bytes);
  const node = {
    inputs: [],
    outputs: [],
    name: "",
    opType: "",
    domain: "",
    attributes: [],
  };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) node.inputs.push(r.readString());
    else if (fieldNumber === 2 && wireType === 2) node.outputs.push(r.readString());
    else if (fieldNumber === 3 && wireType === 2) node.name = r.readString();
    else if (fieldNumber === 4 && wireType === 2) node.opType = r.readString();
    else if (fieldNumber === 5 && wireType === 2) node.attributes.push(parseAttribute(r.readBytes()));
    else if (fieldNumber === 7 && wireType === 2) node.domain = r.readString();
    else r.skipField(wireType);
  }
  return node;
}

function parseGraphProto(bytes) {
  const r = new ProtoReader(bytes);
  const g = {
    name: "",
    nodes: [],
    initializers: [],
    inputs: [],
    outputs: [],
    valueInfos: [],
  };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) g.nodes.push(parseNodeProto(r.readBytes()));
    else if (fieldNumber === 2 && wireType === 2) g.name = r.readString();
    else if (fieldNumber === 5 && wireType === 2) g.initializers.push(parseTensorProto(r.readBytes()));
    else if (fieldNumber === 11 && wireType === 2) g.inputs.push(parseValueInfo(r.readBytes()));
    else if (fieldNumber === 12 && wireType === 2) g.outputs.push(parseValueInfo(r.readBytes()));
    else if (fieldNumber === 13 && wireType === 2) g.valueInfos.push(parseValueInfo(r.readBytes()));
    else r.skipField(wireType);
  }
  return g;
}

function parseOpsetImport(bytes) {
  const r = new ProtoReader(bytes);
  const op = { domain: "", version: 0 };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) op.domain = r.readString();
    else if (fieldNumber === 2 && wireType === 0) op.version = r.readInt64Number();
    else r.skipField(wireType);
  }
  return op;
}

function parseFunctionProto(bytes) {
  const r = new ProtoReader(bytes);
  const fn = { name: "", domain: "", nodes: [] };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 2) fn.name = r.readString();
    else if (fieldNumber === 7 && wireType === 2) fn.nodes.push(parseNodeProto(r.readBytes()));
    else if (fieldNumber === 10 && wireType === 2) fn.domain = r.readString();
    else r.skipField(wireType);
  }
  return fn;
}

export function parseOnnxModelProto(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength === 0) {
    throw new Error("ONNX buffer is empty");
  }
  const r = new ProtoReader(u8);
  const model = {
    irVersion: 0,
    producerName: "",
    producerVersion: "",
    domain: "",
    modelVersion: 0,
    docString: "",
    graph: null,
    opsetImports: [],
    functions: [],
  };
  while (!r.eof()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === 0) model.irVersion = r.readInt64Number();
    else if (fieldNumber === 2 && wireType === 2) model.producerName = r.readString();
    else if (fieldNumber === 3 && wireType === 2) model.producerVersion = r.readString();
    else if (fieldNumber === 4 && wireType === 2) model.domain = r.readString();
    else if (fieldNumber === 5 && wireType === 0) model.modelVersion = r.readInt64Number();
    else if (fieldNumber === 6 && wireType === 2) model.docString = r.readString();
    else if (fieldNumber === 7 && wireType === 2) model.graph = parseGraphProto(r.readBytes());
    else if (fieldNumber === 8 && wireType === 2) model.opsetImports.push(parseOpsetImport(r.readBytes()));
    else if (fieldNumber === 20 && wireType === 2) model.functions.push(parseFunctionProto(r.readBytes()));
    else r.skipField(wireType);
  }
  return model;
}

// ---------------------------------------------------------------------------
// Tensor Data Extraction Helpers
// ---------------------------------------------------------------------------

function tensorToFloat32Array(t) {
  const numel = t.dims.length > 0 ? t.dims.reduce((a, b) => a * b, 1) : 1;
  if (t.floatData && t.floatData.length > 0) {
    return Float32Array.from(t.floatData);
  }
  if (t.rawData && t.rawData.byteLength > 0) {
    const view = new DataView(t.rawData.buffer, t.rawData.byteOffset, t.rawData.byteLength);
    if (t.dataType === 1) {
      const count = Math.floor(t.rawData.byteLength / 4);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getFloat32(i * 4, true);
      return out;
    }
    if (t.dataType === 11) {
      const count = Math.floor(t.rawData.byteLength / 8);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getFloat64(i * 8, true);
      return out;
    }
    if (t.dataType === 3) {
      const out = new Float32Array(t.rawData.byteLength);
      for (let i = 0; i < t.rawData.byteLength; i += 1) out[i] = view.getInt8(i);
      return out;
    }
    if (t.dataType === 2) {
      const out = new Float32Array(t.rawData.byteLength);
      for (let i = 0; i < t.rawData.byteLength; i += 1) out[i] = t.rawData[i];
      return out;
    }
    if (t.dataType === 6) {
      const count = Math.floor(t.rawData.byteLength / 4);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getInt32(i * 4, true);
      return out;
    }
    if (t.dataType === 7) {
      const count = Math.floor(t.rawData.byteLength / 8);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = Number(view.getBigInt64(i * 8, true));
      return out;
    }
  }
  if (t.int64Data && t.int64Data.length > 0) return Float32Array.from(t.int64Data);
  if (t.int32Data && t.int32Data.length > 0) return Float32Array.from(t.int32Data);
  return new Float32Array(Math.max(0, numel));
}

function tensorToInt64Array(t) {
  if (t.int64Data && t.int64Data.length > 0) return [...t.int64Data];
  if (t.int32Data && t.int32Data.length > 0) return [...t.int32Data];
  if (t.rawData && t.rawData.byteLength > 0) {
    const view = new DataView(t.rawData.buffer, t.rawData.byteOffset, t.rawData.byteLength);
    if (t.dataType === 7) {
      const count = Math.floor(t.rawData.byteLength / 8);
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(Number(view.getBigInt64(i * 8, true)));
      return out;
    }
    if (t.dataType === 6) {
      const count = Math.floor(t.rawData.byteLength / 4);
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(view.getInt32(i * 4, true));
      return out;
    }
  }
  return [];
}

function analyzeRawDims(dimsRaw, { allowScalarEmpty = false } = {}) {
  if (!Array.isArray(dimsRaw)) {
    return { dims: null, hasDynamic: true, reason: "missing tensor shape" };
  }
  if (dimsRaw.length === 0) {
    if (allowScalarEmpty) {
      return { dims: [], hasDynamic: false, reason: null };
    }
    return { dims: null, hasDynamic: true, reason: "empty tensor shape" };
  }
  const dims = [];
  for (let idx = 0; idx < dimsRaw.length; idx += 1) {
    const d = dimsRaw[idx];
    if (typeof d === "number") {
      if (!Number.isInteger(d) || d <= 0) {
        return { dims: null, hasDynamic: true, reason: `non-positive dim[${idx}]=${d}` };
      }
      dims.push(d);
    } else if (d && typeof d === "object") {
      if (typeof d.dimParam === "string" && d.dimParam.length > 0) {
        return { dims: null, hasDynamic: true, reason: `symbolic dim[${idx}]="${d.dimParam}"` };
      }
      if (typeof d.dimValue === "number" && Number.isInteger(d.dimValue) && d.dimValue > 0) {
        dims.push(d.dimValue);
      } else {
        return { dims: null, hasDynamic: true, reason: `unresolved dim[${idx}]=${String(d.dimValue)}` };
      }
    } else {
      return { dims: null, hasDynamic: true, reason: `invalid dim[${idx}]` };
    }
  }
  return { dims, hasDynamic: false, reason: null };
}

function isConcretePositiveShape(dims) {
  return Array.isArray(dims) && dims.length > 0 && dims.every((d) => Number.isInteger(d) && d > 0);
}

function resolveConcreteDims(dimsRaw) {
  const res = analyzeRawDims(dimsRaw, { allowScalarEmpty: true });
  return res.dims || [];
}

function selectPrimaryTensorIndex(list, preferredNameRx) {
  if (!Array.isArray(list) || list.length === 0) return -1;
  const byName = list.findIndex((item) => preferredNameRx.test(item.name));
  if (byName >= 0) return byName;
  const nonHidden = list.findIndex((item) => !HIDDEN_STATE_NAME_RX.test(item.name));
  return nonHidden >= 0 ? nonHidden : 0;
}

function tensorByteSize(dims, elemType) {
  const info = ONNX_DTYPE_INFO[elemType];
  const elemBytes = info && info.bytes > 0 ? info.bytes : 4;
  if (!Array.isArray(dims) || dims.length === 0) return 0;
  let numel = 1;
  for (const d of dims) {
    if (!Number.isFinite(d) || d <= 0) return 0;
    numel *= d;
  }
  return numel * elemBytes;
}

function getAttrMap(node) {
  const map = new Map();
  for (const a of node.attributes || []) {
    map.set(a.name, a);
  }
  return map;
}

function broadcastShape(a, b) {
  if (!a || a.length === 0) return b ? [...b] : [];
  if (!b || b.length === 0) return [...a];
  const len = Math.max(a.length, b.length);
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const da = a[a.length - 1 - i] ?? 1;
    const db = b[b.length - 1 - i] ?? 1;
    out[len - 1 - i] = Math.max(da, db);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Static Auditor
// ---------------------------------------------------------------------------

export function auditOnnxModel(bytes, opts = {}) {
  const errors = [];
  const warnings = [];
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const maxMacs = Number.isFinite(opts.maxMacs) ? opts.maxMacs : ARENA_LIMITS.MAX_MODEL_MACS;
  const maxHiddenBytes = Number.isFinite(opts.maxHiddenStateBytes)
    ? opts.maxHiddenStateBytes
    : ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES;
  const maxObsBytes = Number.isFinite(opts.maxObsBytes) ? opts.maxObsBytes : ARENA_LIMITS.MAX_OBS_BYTES;

  // 1. Magic byte check (PyTorch ZIP / Python Pickle)
  const magicErr = detectForbiddenBinaryMagic(u8);
  if (magicErr) {
    return {
      ok: false,
      errors: [magicErr],
      warnings,
      summary: null,
      model: null,
    };
  }

  // 2. Parse ModelProto strictly
  let model;
  try {
    model = parseOnnxModelProto(u8);
  } catch (err) {
    return {
      ok: false,
      errors: [{ code: "ONNX_INVALID_PROTOBUF", message: `Invalid ONNX protobuf: ${err.message}` }],
      warnings,
      summary: null,
      model: null,
    };
  }

  // 3. Validate IR version & opset imports
  if (
    !Number.isInteger(model.irVersion) ||
    model.irVersion < ARENA_LIMITS.ONNX_IR_VERSION_MIN ||
    model.irVersion > ARENA_LIMITS.ONNX_IR_VERSION_MAX
  ) {
    errors.push({
      code: "ONNX_INVALID_IR_VERSION",
      message: `ONNX ir_version ${model.irVersion} outside supported [${ARENA_LIMITS.ONNX_IR_VERSION_MIN}, ${ARENA_LIMITS.ONNX_IR_VERSION_MAX}]`,
    });
  }

  if (!Array.isArray(model.opsetImports) || model.opsetImports.length === 0) {
    errors.push({
      code: "ONNX_MISSING_OPSET",
      message: "ONNX model must declare opset_import",
    });
  } else {
    let sawStandardDomain = false;
    for (const op of model.opsetImports) {
      const dom = String(op.domain || "");
      if (!ONNX_ALLOWED_DOMAINS.has(dom)) {
        errors.push({
          code: "ONNX_CUSTOM_DOMAIN_FORBIDDEN",
          message: `Custom ONNX opset domain "${dom}" is forbidden (only standard ai.onnx allowed)`,
        });
      } else {
        sawStandardDomain = true;
        if (op.version < ARENA_LIMITS.ONNX_OPSET_MIN || op.version > ARENA_LIMITS.ONNX_OPSET_MAX) {
          errors.push({
            code: "ONNX_UNSUPPORTED_OPSET",
            message: `ONNX opset version ${op.version} outside required [${ARENA_LIMITS.ONNX_OPSET_MIN}, ${ARENA_LIMITS.ONNX_OPSET_MAX}]`,
          });
        }
      }
    }
    if (!sawStandardDomain) {
      errors.push({
        code: "ONNX_MISSING_STANDARD_OPSET",
        message: "ONNX model missing standard ai.onnx opset import",
      });
    }
  }

  // Reject local ModelProto.functions (FunctionProto subgraphs) fail-closed
  // so custom/hidden ops or uncounted compute cannot hide inside local functions.
  if (Array.isArray(model.functions) && model.functions.length > 0) {
    errors.push({
      code: "ONNX_LOCAL_FUNCTIONS_FORBIDDEN",
      message: `ONNX model defines ${model.functions.length} local FunctionProto subgraph(s), which are forbidden`,
    });
  }

  const graph = model.graph;
  if (!graph) {
    errors.push({ code: "ONNX_MISSING_GRAPH", message: "ONNX ModelProto contains no GraphProto" });
    return { ok: false, errors, warnings, summary: null, model };
  }

  if (graph.nodes.length === 0) {
    errors.push({ code: "ONNX_EMPTY_GRAPH", message: "ONNX graph contains zero nodes" });
  }
  if (graph.outputs.length === 0) {
    errors.push({ code: "ONNX_MISSING_OUTPUTS", message: "ONNX graph defines zero outputs" });
  }

  // 4. Register initializers, inputs, value_infos, outputs
  const tensorShapes = new Map();
  const tensorTypes = new Map();
  const dynamicTensors = new Map();
  const constInts = new Map();
  const initializerNames = new Set();
  let parameterCount = 0;

  for (const init of graph.initializers) {
    initializerNames.add(init.name);
    if (init.dataLocation === 1) {
      errors.push({
        code: "ONNX_EXTERNAL_DATA_FORBIDDEN",
        message: `Initializer "${init.name}" uses EXTERNAL data_location (forbidden)`,
      });
    }
    const dimInfo = analyzeRawDims(init.dims, { allowScalarEmpty: true });
    if (dimInfo.hasDynamic || !dimInfo.dims) {
      dynamicTensors.set(init.name, dimInfo.reason || "dynamic initializer shape");
    } else {
      tensorShapes.set(init.name, dimInfo.dims);
      const numel = dimInfo.dims.length > 0 ? dimInfo.dims.reduce((a, b) => a * b, 1) : 1;
      parameterCount += numel;
    }
    tensorTypes.set(init.name, init.dataType || 1);
    if (init.dataType === 6 || init.dataType === 7) {
      constInts.set(init.name, tensorToInt64Array(init));
    }
  }

  const rawRuntimeInputs = [];
  for (const inp of graph.inputs) {
    if (initializerNames.has(inp.name)) continue;
    const tt = inp.type && inp.type.tensorType;
    const dimInfo = tt ? analyzeRawDims(tt.dims) : { dims: null, hasDynamic: true, reason: "missing tensorType" };
    const elemType = tt ? tt.elemType : 1;
    const dims = dimInfo.dims || [];
    const byteSize = dimInfo.dims ? tensorByteSize(dimInfo.dims, elemType) : 0;
    if (dimInfo.hasDynamic || !dimInfo.dims) {
      dynamicTensors.set(inp.name, dimInfo.reason || "dynamic graph input");
    } else {
      tensorShapes.set(inp.name, dimInfo.dims);
    }
    tensorTypes.set(inp.name, elemType);
    rawRuntimeInputs.push({
      name: inp.name,
      dims,
      elemType,
      byteSize,
      hasDynamic: dimInfo.hasDynamic,
      dynamicReason: dimInfo.reason,
    });
  }

  const primaryInputIdx = selectPrimaryTensorIndex(rawRuntimeInputs, PRIMARY_OBS_NAME_RX);
  const realInputs = [];
  let auxInputBytes = 0;
  let obsInputBytes = 0;
  for (let i = 0; i < rawRuntimeInputs.length; i += 1) {
    const item = rawRuntimeInputs[i];
    const isAuxiliary = i !== primaryInputIdx;
    if (item.hasDynamic) {
      errors.push({
        code: "DYNAMIC_SHAPE_FORBIDDEN",
        message: `Graph input "${item.name}" has dynamic/unresolved shape (${item.dynamicReason})`,
      });
    }
    if (isAuxiliary) auxInputBytes += item.byteSize;
    else obsInputBytes += item.byteSize;
    realInputs.push({
      name: item.name,
      dims: item.dims,
      elemType: item.elemType,
      byteSize: item.byteSize,
      isHidden: isAuxiliary,
      isAuxiliary,
    });
  }

  if (realInputs.length === 0) {
    errors.push({ code: "ONNX_MISSING_INPUTS", message: "ONNX graph has zero runtime inputs" });
  }

  for (const vi of graph.valueInfos) {
    const tt = vi.type && vi.type.tensorType;
    if (tt) {
      const dimInfo = analyzeRawDims(tt.dims);
      if (dimInfo.dims && !dimInfo.hasDynamic) {
        tensorShapes.set(vi.name, dimInfo.dims);
      } else {
        dynamicTensors.set(vi.name, dimInfo.reason || "dynamic value_info");
      }
      tensorTypes.set(vi.name, tt.elemType || 1);
    }
  }

  const rawRuntimeOutputs = [];
  for (const out of graph.outputs) {
    const tt = out.type && out.type.tensorType;
    const dimInfo = tt ? analyzeRawDims(tt.dims) : { dims: null, hasDynamic: true, reason: "missing tensorType" };
    const elemType = tt ? tt.elemType : 1;
    const dims = dimInfo.dims || [];
    const byteSize = dimInfo.dims ? tensorByteSize(dimInfo.dims, elemType) : 0;
    rawRuntimeOutputs.push({
      name: out.name,
      dims,
      elemType,
      byteSize,
      hasDynamic: dimInfo.hasDynamic,
      dynamicReason: dimInfo.reason,
    });
  }

  const primaryOutputIdx = selectPrimaryTensorIndex(rawRuntimeOutputs, PRIMARY_OUT_NAME_RX);
  const realOutputs = [];
  let auxOutputBytes = 0;
  for (let i = 0; i < rawRuntimeOutputs.length; i += 1) {
    const item = rawRuntimeOutputs[i];
    const isAuxiliary = i !== primaryOutputIdx;
    if (isAuxiliary && item.hasDynamic) {
      errors.push({
        code: "DYNAMIC_SHAPE_FORBIDDEN",
        message: `Auxiliary graph output "${item.name}" has dynamic/unresolved shape (${item.dynamicReason})`,
      });
    }
    if (isAuxiliary) auxOutputBytes += item.byteSize;
    realOutputs.push({
      name: item.name,
      dims: item.dims,
      elemType: item.elemType,
      byteSize: item.byteSize,
      isHidden: isAuxiliary,
      isAuxiliary,
    });
  }

  const hiddenStateBytes = Math.max(auxInputBytes, auxOutputBytes);
  if (hiddenStateBytes > maxHiddenBytes) {
    errors.push({
      code: "HIDDEN_STATE_TOO_LARGE",
      message: `ONNX auxiliary/recurrent state (${hiddenStateBytes} bytes; auxInputs=${auxInputBytes} B, auxOutputs=${auxOutputBytes} B) exceeds 16 KB limit (${maxHiddenBytes} bytes)`,
    });
  }

  if (obsInputBytes > maxObsBytes) {
    errors.push({
      code: "OBS_BYTES_EXCEEDED",
      message: `ONNX observation input size (${obsInputBytes} bytes) exceeds 64 KB limit (${maxObsBytes} bytes)`,
    });
  }

  // 5. Audit all nodes (recursive over subgraphs) + propagate shapes & accumulate MACs
  const opTypeSet = new Set();
  const macsBreakdown = [];
  let totalMacs = 0;

  function auditGraphNodes(g) {
    for (const node of g.nodes) {
      opTypeSet.add(node.opType);

      if (node.domain && !ONNX_ALLOWED_DOMAINS.has(node.domain)) {
        errors.push({
          code: "ONNX_CUSTOM_DOMAIN_FORBIDDEN",
          message: `Node "${node.name || node.opType}" uses forbidden custom domain "${node.domain}"`,
        });
      }
      if (!ONNX_ALLOWED_OPS.has(node.opType)) {
        errors.push({
          code: "ONNX_DISALLOWED_OP",
          message: `Operator "${node.opType}" (node "${node.name || "<unnamed>"}") is not in the official ONNX whitelist`,
        });
      }

      const attrs = getAttrMap(node);
      for (const a of node.attributes || []) {
        if (a.g) auditGraphNodes(a.g);
        for (const sg of a.graphs || []) auditGraphNodes(sg);
      }

      const inShapes = node.inputs.map((name) => (name ? tensorShapes.get(name) || null : null));
      const outName = node.outputs[0];

      if (node.opType === "Constant") {
        const val = attrs.get("value");
        if (val && val.t) {
          const dimInfo = analyzeRawDims(val.t.dims, { allowScalarEmpty: true });
          if (outName && dimInfo.dims && !dimInfo.hasDynamic) {
            tensorShapes.set(outName, dimInfo.dims);
            if (val.t.dataType === 6 || val.t.dataType === 7) {
              constInts.set(outName, tensorToInt64Array(val.t));
            }
          }
        }
        continue;
      }

      if (node.opType === "Gemm") {
        const aShape = inShapes[0];
        const bShape = inShapes[1];
        const transA = attrs.get("transA") ? attrs.get("transA").i : 0;
        const transB = attrs.get("transB") ? attrs.get("transB").i : 0;
        if (
          !isConcretePositiveShape(aShape) ||
          aShape.length < 2 ||
          !isConcretePositiveShape(bShape) ||
          bShape.length < 2 ||
          dynamicTensors.has(node.inputs[0]) ||
          dynamicTensors.has(node.inputs[1])
        ) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `Gemm node "${node.name || "Gemm"}" has unresolved or dynamic input/weight shape`,
          });
          if (outName) dynamicTensors.set(outName, "unresolved Gemm output");
          continue;
        }
        const M = transA ? aShape[1] : aShape[0];
        const K = transA ? aShape[0] : aShape[1];
        const N = transB ? bShape[0] : bShape[1];
        const macs = M * K * N;
        totalMacs += macs;
        macsBreakdown.push({ node: node.name || "Gemm", opType: "Gemm", macs });
        if (outName) tensorShapes.set(outName, [M, N]);
        continue;
      }

      if (node.opType === "MatMul" || node.opType === "MatMulInteger" || node.opType === "QLinearMatMul") {
        const aName = node.inputs[0];
        const bName = node.opType === "QLinearMatMul" ? node.inputs[3] : node.inputs[1];
        const aShape = inShapes[0];
        const bShape = node.opType === "QLinearMatMul" ? inShapes[3] : inShapes[1];
        if (
          !isConcretePositiveShape(aShape) ||
          !isConcretePositiveShape(bShape) ||
          dynamicTensors.has(aName) ||
          dynamicTensors.has(bName)
        ) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `${node.opType} node "${node.name || node.opType}" has unresolved or dynamic input/weight shape`,
          });
          if (outName) dynamicTensors.set(outName, `unresolved ${node.opType} output`);
          continue;
        }
        const a2 = aShape.length === 1 ? [1, aShape[0]] : aShape;
        const b2 = bShape.length === 1 ? [bShape[0], 1] : bShape;
        const M = a2[a2.length - 2];
        const K = a2[a2.length - 1];
        const N = b2[b2.length - 1];
        const batchA = a2.slice(0, -2);
        const batchB = b2.slice(0, -2);
        const batchDims = broadcastShape(batchA, batchB);
        const batchProd = batchDims.reduce((p, d) => p * d, 1);
        const macs = batchProd * M * K * N;
        totalMacs += macs;
        macsBreakdown.push({ node: node.name || node.opType, opType: node.opType, macs });
        if (outName) tensorShapes.set(outName, [...batchDims, M, N]);
        continue;
      }

      if (node.opType === "Conv" || node.opType === "ConvInteger" || node.opType === "QLinearConv") {
        const xName = node.inputs[0];
        const wName = node.opType === "QLinearConv" ? node.inputs[3] : node.inputs[1];
        const xShape = inShapes[0];
        const wShape = node.opType === "QLinearConv" ? inShapes[3] : inShapes[1];
        if (
          !isConcretePositiveShape(xShape) ||
          !isConcretePositiveShape(wShape) ||
          xShape.length < 3 ||
          wShape.length !== xShape.length ||
          dynamicTensors.has(xName) ||
          dynamicTensors.has(wName)
        ) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `${node.opType} node "${node.name || node.opType}" has unresolved or dynamic input/kernel shape`,
          });
          if (outName) dynamicTensors.set(outName, `unresolved ${node.opType} output`);
          continue;
        }
        const N = xShape[0];
        const cOut = wShape[0];
        const cInPerGroup = wShape[1];
        const spatialRank = xShape.length - 2;
        const strides = attrs.get("strides") ? attrs.get("strides").ints : new Array(spatialRank).fill(1);
        const dilations = attrs.get("dilations") ? attrs.get("dilations").ints : new Array(spatialRank).fill(1);
        const pads = attrs.get("pads") ? attrs.get("pads").ints : new Array(spatialRank * 2).fill(0);
        const autoPad = attrs.get("auto_pad") ? attrs.get("auto_pad").s : "NOTSET";

        const outSpatial = [];
        let kernelProd = 1;
        let badSpatial = false;
        for (let i = 0; i < spatialRank; i += 1) {
          const inDim = xShape[2 + i];
          const kDim = wShape[2 + i];
          const st = strides[i] || 1;
          const dil = dilations[i] || 1;
          kernelProd *= kDim;
          let outDim;
          if (autoPad === "SAME_UPPER" || autoPad === "SAME_LOWER") {
            outDim = Math.ceil(inDim / st);
          } else {
            const p0 = pads[i] || 0;
            const p1 = pads[spatialRank + i] || 0;
            outDim = Math.floor((inDim + p0 + p1 - dil * (kDim - 1) - 1) / st) + 1;
          }
          if (!Number.isInteger(outDim) || outDim <= 0) {
            badSpatial = true;
            break;
          }
          outSpatial.push(outDim);
        }
        if (badSpatial) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `${node.opType} node "${node.name || node.opType}" produced invalid spatial output dimensions`,
          });
          if (outName) dynamicTensors.set(outName, `invalid ${node.opType} output`);
          continue;
        }
        const outSpatialProd = outSpatial.reduce((p, d) => p * d, 1);
        const macs = N * cOut * outSpatialProd * cInPerGroup * kernelProd;
        totalMacs += macs;
        macsBreakdown.push({ node: node.name || node.opType, opType: node.opType, macs });
        if (outName) tensorShapes.set(outName, [N, cOut, ...outSpatial]);
        continue;
      }

      if (node.opType === "ConvTranspose") {
        const xShape = inShapes[0];
        const wShape = inShapes[1];
        if (
          !isConcretePositiveShape(xShape) ||
          !isConcretePositiveShape(wShape) ||
          xShape.length < 3 ||
          wShape.length !== xShape.length ||
          dynamicTensors.has(node.inputs[0]) ||
          dynamicTensors.has(node.inputs[1])
        ) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `ConvTranspose node "${node.name || "ConvTranspose"}" has unresolved or dynamic input/kernel shape`,
          });
          if (outName) dynamicTensors.set(outName, "unresolved ConvTranspose output");
          continue;
        }
        const N = xShape[0];
        const cIn = xShape[1];
        const group = attrs.get("group") ? Math.max(1, attrs.get("group").i) : 1;
        const cOutPerGroup = wShape[1];
        const cOut = cOutPerGroup * group;
        const spatialRank = xShape.length - 2;
        const strides = attrs.get("strides") ? attrs.get("strides").ints : new Array(spatialRank).fill(1);
        const dilations = attrs.get("dilations") ? attrs.get("dilations").ints : new Array(spatialRank).fill(1);
        const pads = attrs.get("pads") ? attrs.get("pads").ints : new Array(spatialRank * 2).fill(0);
        const outputPadding = attrs.get("output_padding")
          ? attrs.get("output_padding").ints
          : new Array(spatialRank).fill(0);
        const outputShapeAttr = attrs.get("output_shape") ? attrs.get("output_shape").ints : null;
        const autoPad = attrs.get("auto_pad") ? attrs.get("auto_pad").s : "NOTSET";

        const outSpatial = [];
        let inSpatialProd = 1;
        let kernelProd = 1;
        let badSpatial = false;
        for (let i = 0; i < spatialRank; i += 1) {
          const inDim = xShape[2 + i];
          const kDim = wShape[2 + i];
          const st = strides[i] || 1;
          const dil = dilations[i] || 1;
          const opad = outputPadding[i] || 0;
          inSpatialProd *= inDim;
          kernelProd *= kDim;
          let outDim;
          if (outputShapeAttr && outputShapeAttr.length >= spatialRank) {
            outDim = outputShapeAttr[outputShapeAttr.length - spatialRank + i];
          } else if (autoPad === "SAME_UPPER" || autoPad === "SAME_LOWER") {
            outDim = inDim * st;
          } else {
            const p0 = pads[i] || 0;
            const p1 = pads[spatialRank + i] || 0;
            outDim = st * (inDim - 1) + opad + ((kDim - 1) * dil + 1) - p0 - p1;
          }
          if (!Number.isInteger(outDim) || outDim <= 0) {
            badSpatial = true;
            break;
          }
          outSpatial.push(outDim);
        }
        if (badSpatial) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `ConvTranspose node "${node.name || "ConvTranspose"}" produced invalid spatial output dimensions`,
          });
          if (outName) dynamicTensors.set(outName, "invalid ConvTranspose output");
          continue;
        }
        const macs = N * cIn * inSpatialProd * cOutPerGroup * kernelProd;
        totalMacs += macs;
        macsBreakdown.push({ node: node.name || "ConvTranspose", opType: "ConvTranspose", macs });
        if (outName) tensorShapes.set(outName, [N, cOut, ...outSpatial]);
        continue;
      }

      if (node.opType === "GRU" || node.opType === "LSTM" || node.opType === "RNN") {
        const xShape = inShapes[0];
        const wShape = inShapes[1];
        if (
          !isConcretePositiveShape(xShape) ||
          !isConcretePositiveShape(wShape) ||
          xShape.length !== 3 ||
          wShape.length !== 3 ||
          dynamicTensors.has(node.inputs[0]) ||
          dynamicTensors.has(node.inputs[1])
        ) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `${node.opType} node "${node.name || node.opType}" has unresolved or dynamic input/weight shape`,
          });
          if (node.outputs[0]) dynamicTensors.set(node.outputs[0], `unresolved ${node.opType} output`);
          if (node.outputs[1]) dynamicTensors.set(node.outputs[1], `unresolved ${node.opType} hidden output`);
          continue;
        }
        const seqLen = xShape[0];
        const batch = xShape[1];
        const inputSize = xShape[2];
        const numDirs = wShape[0];
        const gates = node.opType === "LSTM" ? 4 : node.opType === "GRU" ? 3 : 1;
        const hiddenSize = Math.floor(wShape[1] / gates);
        if (hiddenSize <= 0) {
          errors.push({
            code: "DYNAMIC_SHAPE_FORBIDDEN",
            message: `${node.opType} node "${node.name || node.opType}" has invalid hidden size`,
          });
          continue;
        }
        const macs = seqLen * batch * numDirs * gates * hiddenSize * (inputSize + hiddenSize);
        totalMacs += macs;
        macsBreakdown.push({ node: node.name || node.opType, opType: node.opType, macs });
        if (node.outputs[0]) tensorShapes.set(node.outputs[0], [seqLen, numDirs, batch, hiddenSize]);
        if (node.outputs[1]) tensorShapes.set(node.outputs[1], [numDirs, batch, hiddenSize]);
        continue;
      }

      if (node.opType === "Squeeze" && inShapes[0] && outName) {
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : null;
        const s = inShapes[0];
        if (axes) {
          const normAxes = new Set(axes.map((a) => (a < 0 ? a + s.length : a)));
          tensorShapes.set(outName, s.filter((_, idx) => !normAxes.has(idx)));
        } else {
          tensorShapes.set(outName, s.filter((d) => d !== 1));
        }
        continue;
      }

      if (node.opType === "Unsqueeze" && inShapes[0] && outName) {
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : null;
        if (axes) {
          const outRank = inShapes[0].length + axes.length;
          const normAxes = new Set(axes.map((a) => (a < 0 ? a + outRank : a)));
          const outDims = [];
          let inIdx = 0;
          for (let i = 0; i < outRank; i += 1) {
            outDims.push(normAxes.has(i) ? 1 : inShapes[0][inIdx++]);
          }
          tensorShapes.set(outName, outDims);
        }
        continue;
      }

      if (node.opType === "Flatten" && inShapes[0] && outName) {
        const s = inShapes[0];
        let axis = attrs.get("axis") ? attrs.get("axis").i : 1;
        if (axis < 0) axis += s.length;
        const d0 = s.slice(0, axis).reduce((a, b) => a * b, 1);
        const d1 = s.slice(axis).reduce((a, b) => a * b, 1);
        tensorShapes.set(outName, [d0, d1]);
        continue;
      }

      if (node.opType === "Reshape" && inShapes[0] && outName) {
        const target = node.inputs[1] ? constInts.get(node.inputs[1]) : null;
        if (target && target.length > 0) {
          const totalIn = inShapes[0].reduce((a, b) => a * b, 1);
          let known = 1;
          let negIdx = -1;
          const resolved = target.map((d, i) => {
            if (d === -1) {
              negIdx = i;
              return 1;
            }
            const val = d === 0 ? inShapes[0][i] || 1 : d;
            known *= val;
            return val;
          });
          if (negIdx >= 0 && known > 0) resolved[negIdx] = Math.max(1, Math.floor(totalIn / known));
          tensorShapes.set(outName, resolved);
        }
        continue;
      }

      if (node.opType === "Transpose" && inShapes[0] && outName) {
        const perm = attrs.get("perm") ? attrs.get("perm").ints : null;
        if (perm && perm.length === inShapes[0].length) {
          tensorShapes.set(outName, perm.map((p) => inShapes[0][p]));
        } else {
          tensorShapes.set(outName, [...inShapes[0]].reverse());
        }
        continue;
      }

      if ((node.opType === "GlobalAveragePool" || node.opType === "GlobalMaxPool") && inShapes[0] && outName) {
        const s = inShapes[0];
        tensorShapes.set(outName, [s[0], s[1], ...new Array(Math.max(0, s.length - 2)).fill(1)]);
        continue;
      }

      if ((node.opType === "MaxPool" || node.opType === "AveragePool") && inShapes[0] && outName) {
        const s = inShapes[0];
        const spatialRank = Math.max(0, s.length - 2);
        const ks = attrs.get("kernel_shape") ? attrs.get("kernel_shape").ints : new Array(spatialRank).fill(2);
        const st = attrs.get("strides") ? attrs.get("strides").ints : ks;
        const pads = attrs.get("pads") ? attrs.get("pads").ints : new Array(spatialRank * 2).fill(0);
        const outSp = [];
        for (let i = 0; i < spatialRank; i += 1) {
          const d = Math.floor((s[2 + i] + (pads[i] || 0) + (pads[spatialRank + i] || 0) - ks[i]) / (st[i] || 1)) + 1;
          outSp.push(Math.max(1, d));
        }
        tensorShapes.set(outName, [s[0], s[1], ...outSp]);
        continue;
      }

      if (node.opType === "Concat" && outName && inShapes.every(Boolean)) {
        let axis = attrs.get("axis") ? attrs.get("axis").i : 1;
        const base = [...inShapes[0]];
        if (axis < 0) axis += base.length;
        for (let k = 1; k < inShapes.length; k += 1) {
          base[axis] += inShapes[k][axis] || 0;
        }
        tensorShapes.set(outName, base);
        continue;
      }

      // Default elementwise / activation / norm propagation
      if (outName) {
        if (node.opType === "Shape" || node.opType === "NonZero" || node.opType === "Range" || node.opType === "ConstantOfShape") {
          // Do not guess unknown/data-dependent output shapes; downstream compute ops must fail closed.
          dynamicTensors.set(outName, `data-dependent shape from ${node.opType}`);
        } else if (inShapes[0]) {
          if (inShapes[1] && ["Add", "Sub", "Mul", "Div", "Min", "Max", "Pow"].includes(node.opType)) {
            tensorShapes.set(outName, broadcastShape(inShapes[0], inShapes[1]));
          } else {
            tensorShapes.set(outName, [...inShapes[0]]);
          }
        }
      }
    }
  }

  auditGraphNodes(graph);

  if (totalMacs > maxMacs) {
    errors.push({
      code: "MACS_BUDGET_EXCEEDED",
      message: `ONNX static compute (${totalMacs.toLocaleString()} MACs) exceeds budget (${maxMacs.toLocaleString()} MACs)`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      irVersion: model.irVersion,
      producerName: model.producerName,
      opsetImports: model.opsetImports,
      graphName: graph.name,
      nodeCount: graph.nodes.length,
      opTypes: [...opTypeSet].sort(),
      inputs: realInputs,
      outputs: realOutputs,
      initializerCount: graph.initializers.length,
      parameterCount,
      totalMacs,
      obsInputBytes,
      hiddenStateBytes,
      macsBreakdown,
    },
    model,
  };
}

// ---------------------------------------------------------------------------
// Minimal Pure-JS ONNX Forward Runner (for zero-dependency local verification)
// ---------------------------------------------------------------------------

const LIGHT_RUNNER_SUPPORTED_OPS = new Set([
  "Gemm",
  "MatMul",
  "Conv",
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Relu",
  "LeakyRelu",
  "Tanh",
  "Sigmoid",
  "HardSigmoid",
  "Clip",
  "Softmax",
  "Flatten",
  "Reshape",
  "Transpose",
  "Concat",
  "GlobalAveragePool",
  "Identity",
  "Cast",
  "Constant",
  "Squeeze",
  "Unsqueeze",
  "Abs",
  "Neg",
  "Sqrt",
]);

export function createSimpleOnnxRunner(model) {
  if (!model || !model.graph) {
    throw new Error("createSimpleOnnxRunner requires a parsed ONNX model with a graph");
  }
  const graph = model.graph;
  const unsupported = graph.nodes.filter((n) => !LIGHT_RUNNER_SUPPORTED_OPS.has(n.opType)).map((n) => n.opType);
  if (unsupported.length > 0) {
    return {
      supported: false,
      unsupportedOps: [...new Set(unsupported)],
      run() {
        throw new Error(`Pure-JS verification runner does not execute ops: ${[...new Set(unsupported)].join(", ")}`);
      },
    };
  }

  const initTensors = new Map();
  const initInts = new Map();
  const initNames = new Set();
  for (const init of graph.initializers) {
    initNames.add(init.name);
    const dims = resolveConcreteDims(init.dims);
    initTensors.set(init.name, { data: tensorToFloat32Array(init), dims });
    if (init.dataType === 6 || init.dataType === 7) {
      initInts.set(init.name, tensorToInt64Array(init));
    }
  }

  const runtimeInputs = graph.inputs
    .filter((i) => !initNames.has(i.name))
    .map((i) => ({
      name: i.name,
      dims: i.type && i.type.tensorType ? resolveConcreteDims(i.type.tensorType.dims) : [],
    }));

  const runtimeOutputs = graph.outputs.map((o) => ({
    name: o.name,
    dims: o.type && o.type.tensorType ? resolveConcreteDims(o.type.tensorType.dims) : [],
  }));

  const primaryInputIdx = selectPrimaryTensorIndex(runtimeInputs, PRIMARY_OBS_NAME_RX);
  const primaryOutputIdx = selectPrimaryTensorIndex(runtimeOutputs, PRIMARY_OUT_NAME_RX);
  const primaryInput = primaryInputIdx >= 0 ? runtimeInputs[primaryInputIdx] : runtimeInputs[0];
  const hiddenInput = runtimeInputs.find((_, idx) => idx !== primaryInputIdx) || null;
  const primaryOutput = primaryOutputIdx >= 0 ? runtimeOutputs[primaryOutputIdx] : runtimeOutputs[0];
  const hiddenOutput = runtimeOutputs.find((_, idx) => idx !== primaryOutputIdx) || null;

  function evalBinary(a, b, fn) {
    const aLen = a.data.length;
    const bLen = b.data.length;
    const outLen = Math.max(aLen, bLen);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      out[i] = fn(a.data[i % aLen], b.data[i % bLen]);
    }
    return { data: out, dims: broadcastShape(a.dims, b.dims) };
  }

  function run(obsTypedArray, hiddenStateArray = null) {
    const obsF32 =
      obsTypedArray instanceof Float32Array
        ? obsTypedArray
        : Float32Array.from(obsTypedArray);

    const env = new Map(initTensors);
    const ints = new Map(initInts);

    const inDims = primaryInput.dims.length > 0 ? primaryInput.dims : [1, obsF32.length];
    env.set(primaryInput.name, { data: obsF32, dims: inDims });

    if (hiddenInput) {
      const hSize = hiddenInput.dims.reduce((p, d) => p * Math.max(1, d), 1);
      const hData =
        hiddenStateArray instanceof Float32Array && hiddenStateArray.length === hSize
          ? hiddenStateArray
          : new Float32Array(hSize);
      env.set(hiddenInput.name, { data: hData, dims: hiddenInput.dims });
    }

    for (const node of graph.nodes) {
      const attrs = getAttrMap(node);
      const outName = node.outputs[0];

      if (node.opType === "Constant") {
        const val = attrs.get("value");
        if (val && val.t && outName) {
          const dims = resolveConcreteDims(val.t.dims);
          env.set(outName, { data: tensorToFloat32Array(val.t), dims });
          if (val.t.dataType === 6 || val.t.dataType === 7) ints.set(outName, tensorToInt64Array(val.t));
        }
        continue;
      }

      if (node.opType === "Identity" || node.opType === "Cast") {
        const x = env.get(node.inputs[0]);
        env.set(outName, { data: new Float32Array(x.data), dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Gemm") {
        const A = env.get(node.inputs[0]);
        const B = env.get(node.inputs[1]);
        const C = node.inputs[2] ? env.get(node.inputs[2]) : null;
        const alpha = attrs.has("alpha") ? attrs.get("alpha").f : 1.0;
        const beta = attrs.has("beta") ? attrs.get("beta").f : 1.0;
        const transA = attrs.has("transA") ? attrs.get("transA").i : 0;
        const transB = attrs.has("transB") ? attrs.get("transB").i : 0;

        const aRows = A.dims.length >= 2 ? A.dims[0] : 1;
        const aCols = A.dims.length >= 2 ? A.dims[1] : A.data.length;
        const bRows = B.dims[0];
        const bCols = B.dims[1];
        const M = transA ? aCols : aRows;
        const K = transA ? aRows : aCols;
        const N = transB ? bRows : bCols;

        const out = new Float32Array(M * N);
        for (let m = 0; m < M; m += 1) {
          for (let n = 0; n < N; n += 1) {
            let acc = 0;
            for (let k = 0; k < K; k += 1) {
              const av = transA ? A.data[k * M + m] : A.data[m * K + k];
              const bv = transB ? B.data[n * K + k] : B.data[k * N + n];
              acc += av * bv;
            }
            let y = alpha * acc;
            if (C) {
              const cVal = C.data.length === N ? C.data[n] : C.data.length === 1 ? C.data[0] : C.data[m * N + n];
              y += beta * cVal;
            }
            out[m * N + n] = y;
          }
        }
        env.set(outName, { data: out, dims: [M, N] });
        continue;
      }

      if (node.opType === "MatMul") {
        const A = env.get(node.inputs[0]);
        const B = env.get(node.inputs[1]);
        const M = A.dims.length >= 2 ? A.dims[A.dims.length - 2] : 1;
        const K = A.dims[A.dims.length - 1];
        const N = B.dims.length >= 2 ? B.dims[B.dims.length - 1] : 1;
        const out = new Float32Array(M * N);
        for (let m = 0; m < M; m += 1) {
          for (let n = 0; n < N; n += 1) {
            let acc = 0;
            for (let k = 0; k < K; k += 1) {
              acc += A.data[m * K + k] * B.data[k * N + n];
            }
            out[m * N + n] = acc;
          }
        }
        env.set(outName, { data: out, dims: [M, N] });
        continue;
      }

      if (node.opType === "Conv") {
        const X = env.get(node.inputs[0]);
        const W = env.get(node.inputs[1]);
        const B = node.inputs[2] ? env.get(node.inputs[2]) : null;
        const N = X.dims[0];
        const cIn = X.dims[1];
        const cOut = W.dims[0];
        const spatialRank = X.dims.length - 2;
        const strides = attrs.has("strides") ? attrs.get("strides").ints : new Array(spatialRank).fill(1);
        const pads = attrs.has("pads") ? attrs.get("pads").ints : new Array(spatialRank * 2).fill(0);
        if (spatialRank === 1) {
          const inW = X.dims[2];
          const kW = W.dims[2];
          const stW = strides[0] || 1;
          const p0 = pads[0] || 0;
          const p1 = pads[1] || 0;
          const outW = Math.floor((inW + p0 + p1 - kW) / stW) + 1;
          const out = new Float32Array(N * cOut * outW);
          for (let n = 0; n < N; n += 1) {
            for (let oc = 0; oc < cOut; oc += 1) {
              const biasVal = B ? B.data[oc] : 0;
              for (let ow = 0; ow < outW; ow += 1) {
                let acc = biasVal;
                for (let ic = 0; ic < cIn; ic += 1) {
                  for (let kw = 0; kw < kW; kw += 1) {
                    const iw = ow * stW - p0 + kw;
                    if (iw >= 0 && iw < inW) {
                      acc += X.data[(n * cIn + ic) * inW + iw] * W.data[(oc * cIn + ic) * kW + kw];
                    }
                  }
                }
                out[(n * cOut + oc) * outW + ow] = acc;
              }
            }
          }
          env.set(outName, { data: out, dims: [N, cOut, outW] });
        } else if (spatialRank === 2) {
          const inH = X.dims[2];
          const inW = X.dims[3];
          const kH = W.dims[2];
          const kW = W.dims[3];
          const stH = strides[0] || 1;
          const stW = strides[1] || 1;
          const pTop = pads[0] || 0;
          const pLeft = pads[1] || 0;
          const pBot = pads[2] || 0;
          const pRight = pads[3] || 0;
          const outH = Math.floor((inH + pTop + pBot - kH) / stH) + 1;
          const outW = Math.floor((inW + pLeft + pRight - kW) / stW) + 1;
          const out = new Float32Array(N * cOut * outH * outW);
          for (let n = 0; n < N; n += 1) {
            for (let oc = 0; oc < cOut; oc += 1) {
              const biasVal = B ? B.data[oc] : 0;
              for (let oh = 0; oh < outH; oh += 1) {
                for (let ow = 0; ow < outW; ow += 1) {
                  let acc = biasVal;
                  for (let ic = 0; ic < cIn; ic += 1) {
                    for (let kh = 0; kh < kH; kh += 1) {
                      const ih = oh * stH - pTop + kh;
                      if (ih < 0 || ih >= inH) continue;
                      for (let kw = 0; kw < kW; kw += 1) {
                        const iw = ow * stW - pLeft + kw;
                        if (iw < 0 || iw >= inW) continue;
                        acc +=
                          X.data[((n * cIn + ic) * inH + ih) * inW + iw] *
                          W.data[((oc * cIn + ic) * kH + kh) * kW + kw];
                      }
                    }
                  }
                  out[((n * cOut + oc) * outH + oh) * outW + ow] = acc;
                }
              }
            }
          }
          env.set(outName, { data: out, dims: [N, cOut, outH, outW] });
        }
        continue;
      }

      if (node.opType === "Relu") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = x.data[i] > 0 ? x.data[i] : 0;
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "LeakyRelu") {
        const x = env.get(node.inputs[0]);
        const alpha = attrs.has("alpha") ? attrs.get("alpha").f : 0.01;
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = x.data[i] >= 0 ? x.data[i] : alpha * x.data[i];
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Tanh") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.tanh(x.data[i]);
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Sigmoid") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = 1 / (1 + Math.exp(-x.data[i]));
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "HardSigmoid") {
        const x = env.get(node.inputs[0]);
        const alpha = attrs.has("alpha") ? attrs.get("alpha").f : 0.2;
        const beta = attrs.has("beta") ? attrs.get("beta").f : 0.5;
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.max(0, Math.min(1, alpha * x.data[i] + beta));
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Clip") {
        const x = env.get(node.inputs[0]);
        const minV = node.inputs[1] && env.has(node.inputs[1]) ? env.get(node.inputs[1]).data[0] : -Infinity;
        const maxV = node.inputs[2] && env.has(node.inputs[2]) ? env.get(node.inputs[2]).data[0] : Infinity;
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.max(minV, Math.min(maxV, x.data[i]));
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Softmax") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        let maxV = -Infinity;
        for (let i = 0; i < x.data.length; i += 1) if (x.data[i] > maxV) maxV = x.data[i];
        let sum = 0;
        for (let i = 0; i < x.data.length; i += 1) {
          out[i] = Math.exp(x.data[i] - maxV);
          sum += out[i];
        }
        const inv = sum > 0 ? 1 / sum : 1;
        for (let i = 0; i < out.length; i += 1) out[i] *= inv;
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Add") {
        env.set(outName, evalBinary(env.get(node.inputs[0]), env.get(node.inputs[1]), (a, b) => a + b));
        continue;
      }
      if (node.opType === "Sub") {
        env.set(outName, evalBinary(env.get(node.inputs[0]), env.get(node.inputs[1]), (a, b) => a - b));
        continue;
      }
      if (node.opType === "Mul") {
        env.set(outName, evalBinary(env.get(node.inputs[0]), env.get(node.inputs[1]), (a, b) => a * b));
        continue;
      }
      if (node.opType === "Div") {
        env.set(outName, evalBinary(env.get(node.inputs[0]), env.get(node.inputs[1]), (a, b) => a / b));
        continue;
      }
      if (node.opType === "Abs") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.abs(x.data[i]);
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }
      if (node.opType === "Neg") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = -x.data[i];
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }
      if (node.opType === "Sqrt") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.sqrt(Math.max(0, x.data[i]));
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "Flatten") {
        const x = env.get(node.inputs[0]);
        let axis = attrs.has("axis") ? attrs.get("axis").i : 1;
        if (axis < 0) axis += x.dims.length;
        const d0 = x.dims.slice(0, axis).reduce((a, b) => a * b, 1);
        const d1 = x.dims.slice(axis).reduce((a, b) => a * b, 1);
        env.set(outName, { data: x.data, dims: [d0, d1] });
        continue;
      }

      if (node.opType === "Reshape") {
        const x = env.get(node.inputs[0]);
        const shape = ints.get(node.inputs[1]) || [1, x.data.length];
        const total = x.data.length;
        let known = 1;
        let neg = -1;
        const resolved = shape.map((d, i) => {
          if (d === -1) {
            neg = i;
            return 1;
          }
          const v = d === 0 ? x.dims[i] || 1 : d;
          known *= v;
          return v;
        });
        if (neg >= 0 && known > 0) resolved[neg] = Math.max(1, Math.floor(total / known));
        env.set(outName, { data: x.data, dims: resolved });
        continue;
      }

      if (node.opType === "GlobalAveragePool") {
        const x = env.get(node.inputs[0]);
        const N = x.dims[0];
        const C = x.dims[1];
        const spatial = x.data.length / (N * C);
        const out = new Float32Array(N * C);
        for (let nc = 0; nc < N * C; nc += 1) {
          let sum = 0;
          const base = nc * spatial;
          for (let s = 0; s < spatial; s += 1) sum += x.data[base + s];
          out[nc] = sum / spatial;
        }
        env.set(outName, { data: out, dims: [N, C, ...new Array(Math.max(0, x.dims.length - 2)).fill(1)] });
        continue;
      }

      if (node.opType === "Concat") {
        const tensors = node.inputs.map((name) => env.get(name));
        let total = 0;
        for (const t of tensors) total += t.data.length;
        const out = new Float32Array(total);
        let offset = 0;
        for (const t of tensors) {
          out.set(t.data, offset);
          offset += t.data.length;
        }
        env.set(outName, { data: out, dims: [1, total] });
        continue;
      }

      if (node.opType === "Transpose") {
        const x = env.get(node.inputs[0]);
        const inDims = x.dims;
        const rank = inDims.length;
        const permAttr = attrs.has("perm") ? attrs.get("perm").ints : null;
        const perm =
          permAttr && permAttr.length === rank
            ? permAttr
            : Array.from({ length: rank }, (_, idx) => rank - 1 - idx);
        const outDims = perm.map((p) => inDims[p]);
        const total = x.data.length;
        const out = new Float32Array(total);
        if (rank <= 1 || total <= 1) {
          out.set(x.data);
          env.set(outName, { data: out, dims: outDims });
          continue;
        }
        const inStrides = new Array(rank);
        let sIn = 1;
        for (let k = rank - 1; k >= 0; k -= 1) {
          inStrides[k] = sIn;
          sIn *= inDims[k];
        }
        const outStrides = new Array(rank);
        let sOut = 1;
        for (let k = rank - 1; k >= 0; k -= 1) {
          outStrides[k] = sOut;
          sOut *= outDims[k];
        }
        const mappedInStrides = perm.map((p) => inStrides[p]);
        for (let outIdx = 0; outIdx < total; outIdx += 1) {
          let rem = outIdx;
          let inIdx = 0;
          for (let k = 0; k < rank; k += 1) {
            const stride = outStrides[k];
            const coord = Math.floor(rem / stride);
            rem -= coord * stride;
            inIdx += coord * mappedInStrides[k];
          }
          out[outIdx] = x.data[inIdx];
        }
        env.set(outName, { data: out, dims: outDims });
        continue;
      }

      if (node.opType === "Squeeze") {
        const x = env.get(node.inputs[0]);
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && ints.has(node.inputs[1])
            ? ints.get(node.inputs[1])
            : null;
        let outDims;
        if (axes) {
          const normAxes = new Set(axes.map((a) => (a < 0 ? a + x.dims.length : a)));
          outDims = x.dims.filter((_, idx) => !normAxes.has(idx));
        } else {
          outDims = x.dims.filter((d) => d !== 1);
        }
        env.set(outName, { data: x.data, dims: outDims });
        continue;
      }

      if (node.opType === "Unsqueeze") {
        const x = env.get(node.inputs[0]);
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && ints.has(node.inputs[1])
            ? ints.get(node.inputs[1])
            : null;
        if (axes) {
          const outRank = x.dims.length + axes.length;
          const normAxes = new Set(axes.map((a) => (a < 0 ? a + outRank : a)));
          const outDims = [];
          let inIdx = 0;
          for (let i = 0; i < outRank; i += 1) {
            outDims.push(normAxes.has(i) ? 1 : x.dims[inIdx++]);
          }
          env.set(outName, { data: x.data, dims: outDims });
        } else {
          env.set(outName, { data: x.data, dims: [...x.dims] });
        }
        continue;
      }
    }

    const logitsTensor = env.get(primaryOutput.name);
    const hOutTensor = hiddenOutput ? env.get(hiddenOutput.name) : null;
    return {
      logits: logitsTensor ? logitsTensor.data : new Float32Array(7),
      hiddenState: hOutTensor ? hOutTensor.data : null,
    };
  }

  return {
    supported: true,
    unsupportedOps: [],
    primaryInput,
    hiddenInput,
    primaryOutput,
    hiddenOutput,
    run,
  };
}

// ---------------------------------------------------------------------------
// Spec-Compliant ONNX Binary Builders (Zero Dependencies)
// ---------------------------------------------------------------------------

function encodeValueInfoFloat(name, dims) {
  const shapeW = new ProtoWriter();
  for (const d of dims) {
    const dimW = new ProtoWriter();
    if (typeof d === "string") {
      dimW.writeStringField(2, d); // dim_param
    } else {
      dimW.writeInt64Field(1, d); // dim_value
    }
    shapeW.writeBytesField(1, dimW.finish());
  }
  const tensorTypeW = new ProtoWriter();
  tensorTypeW.writeInt64Field(1, 1); // FLOAT
  tensorTypeW.writeBytesField(2, shapeW.finish());

  const typeW = new ProtoWriter();
  typeW.writeBytesField(1, tensorTypeW.finish());

  const viW = new ProtoWriter();
  viW.writeStringField(1, name);
  viW.writeBytesField(2, typeW.finish());
  return viW.finish();
}

function encodeFloatTensorProto(name, dims, values) {
  const f32 = values instanceof Float32Array ? values : Float32Array.from(values);
  const rawBytes = new Uint8Array(f32.length * 4);
  const view = new DataView(rawBytes.buffer);
  for (let i = 0; i < f32.length; i += 1) {
    view.setFloat32(i * 4, f32[i], true);
  }
  const w = new ProtoWriter();
  for (const d of dims) w.writeInt64Field(1, d);
  w.writeInt64Field(2, 1); // FLOAT
  w.writeStringField(8, name);
  w.writeBytesField(9, rawBytes);
  return w.finish();
}

function encodeIntAttr(name, value) {
  const w = new ProtoWriter();
  w.writeStringField(1, name);
  w.writeInt64Field(3, value);
  w.writeInt64Field(20, 2); // INT
  return w.finish();
}

function encodeIntsAttr(name, values) {
  const w = new ProtoWriter();
  w.writeStringField(1, name);
  w.writePackedInt64Field(8, values);
  w.writeInt64Field(20, 7); // INTS
  return w.finish();
}

function encodeNodeProto({ name, opType, inputs, outputs, domain = "", attributes = [] }) {
  const w = new ProtoWriter();
  for (const inp of inputs) w.writeStringField(1, inp);
  for (const out of outputs) w.writeStringField(2, out);
  if (name) w.writeStringField(3, name);
  w.writeStringField(4, opType);
  for (const attrBytes of attributes) w.writeBytesField(5, attrBytes);
  if (domain) w.writeStringField(7, domain);
  return w.finish();
}

function encodeOpsetImport(domain, version) {
  const w = new ProtoWriter();
  if (domain) w.writeStringField(1, domain);
  w.writeInt64Field(2, version);
  return w.finish();
}

/**
 * Build a genuine spec-compliant ONNX ModelProto binary (1-layer Gemm or 2-layer MLP).
 * Also supports optional hiddenStateDim, customOpDomain, and customOpType for testing.
 */
export function buildMinimalValidOnnxLinearModel({
  inDim = 16,
  outDim = 7,
  hiddenDim = 0,
  opset = 17,
  irVersion = 9,
  customOpDomain = "",
  customOpType = "",
  hiddenStateDim = 0,
  hiddenInputName = "h_in",
  hiddenOutputName = "h_out",
  inputDims = null,
  includeLocalFunction = false,
  weights = null,
  bias = null,
  weights2 = null,
  bias2 = null,
  inputName = "obs",
  outputName = "action_logits",
  producerName = "rekart-arena-starter",
} = {}) {
  const graphW = new ProtoWriter();
  const nodes = [];
  const initializers = [];

  if (customOpType) {
    nodes.push(
      encodeNodeProto({
        name: "custom_node_0",
        opType: customOpType,
        domain: customOpDomain || "",
        inputs: [inputName],
        outputs: [outputName],
      })
    );
  } else if (hiddenDim > 0) {
    const w1Data =
      weights ||
      (() => {
        const arr = new Float32Array(hiddenDim * inDim);
        for (let r = 0; r < hiddenDim; r += 1) {
          for (let c = 0; c < inDim; c += 1) {
            arr[r * inDim + c] = r === c ? 1.0 : 0.0;
          }
        }
        return arr;
      })();
    const b1Data = bias || new Float32Array(hiddenDim);
    const w2Data =
      weights2 ||
      (() => {
        const arr = new Float32Array(outDim * hiddenDim);
        for (let r = 0; r < outDim; r += 1) {
          for (let c = 0; c < hiddenDim; c += 1) {
            arr[r * hiddenDim + c] = r === c ? 1.0 : 0.0;
          }
        }
        return arr;
      })();
    const b2Data = bias2 || new Float32Array(outDim);

    initializers.push(encodeFloatTensorProto("W1", [hiddenDim, inDim], w1Data));
    initializers.push(encodeFloatTensorProto("B1", [hiddenDim], b1Data));
    initializers.push(encodeFloatTensorProto("W2", [outDim, hiddenDim], w2Data));
    initializers.push(encodeFloatTensorProto("B2", [outDim], b2Data));

    nodes.push(
      encodeNodeProto({
        name: "fc1",
        opType: "Gemm",
        domain: customOpDomain || "",
        inputs: [inputName, "W1", "B1"],
        outputs: ["h1_pre"],
        attributes: [encodeIntAttr("transB", 1)],
      })
    );
    nodes.push(
      encodeNodeProto({
        name: "relu1",
        opType: "Relu",
        inputs: ["h1_pre"],
        outputs: ["h1_act"],
      })
    );
    nodes.push(
      encodeNodeProto({
        name: "fc2",
        opType: "Gemm",
        inputs: ["h1_act", "W2", "B2"],
        outputs: [outputName],
        attributes: [encodeIntAttr("transB", 1)],
      })
    );
  } else {
    const w1Data =
      weights ||
      (() => {
        const arr = new Float32Array(outDim * inDim);
        for (let r = 0; r < outDim; r += 1) {
          if (r < inDim) arr[r * inDim + r] = 1.0;
        }
        return arr;
      })();
    const b1Data = bias || new Float32Array(outDim);

    initializers.push(encodeFloatTensorProto("W1", [outDim, inDim], w1Data));
    initializers.push(encodeFloatTensorProto("B1", [outDim], b1Data));

    nodes.push(
      encodeNodeProto({
        name: "linear_head",
        opType: "Gemm",
        domain: customOpDomain || "",
        inputs: [inputName, "W1", "B1"],
        outputs: [outputName],
        attributes: [encodeIntAttr("transB", 1)],
      })
    );
  }

  if (hiddenStateDim > 0) {
    nodes.push(
      encodeNodeProto({
        name: "h_state_passthrough",
        opType: "Identity",
        inputs: [hiddenInputName],
        outputs: [hiddenOutputName],
      })
    );
  }

  for (const n of nodes) graphW.writeBytesField(1, n);
  graphW.writeStringField(2, "rekart_policy_graph");
  for (const init of initializers) graphW.writeBytesField(5, init);
  graphW.writeBytesField(11, encodeValueInfoFloat(inputName, inputDims || [1, inDim]));
  if (hiddenStateDim > 0) {
    graphW.writeBytesField(11, encodeValueInfoFloat(hiddenInputName, [1, hiddenStateDim]));
  }
  graphW.writeBytesField(12, encodeValueInfoFloat(outputName, [1, outDim]));
  if (hiddenStateDim > 0) {
    graphW.writeBytesField(12, encodeValueInfoFloat(hiddenOutputName, [1, hiddenStateDim]));
  }

  const modelW = new ProtoWriter();
  modelW.writeInt64Field(1, irVersion);
  modelW.writeStringField(2, producerName);
  modelW.writeStringField(3, "2.0.0");
  modelW.writeBytesField(7, graphW.finish());
  modelW.writeBytesField(8, encodeOpsetImport("", opset));
  if (customOpDomain) {
    modelW.writeBytesField(8, encodeOpsetImport(customOpDomain, 1));
  }
  if (includeLocalFunction) {
    const fnW = new ProtoWriter();
    fnW.writeStringField(1, "hidden_local_fn");
    fnW.writeBytesField(
      7,
      encodeNodeProto({
        name: "fn_id",
        opType: "Identity",
        inputs: ["x"],
        outputs: ["y"],
      })
    );
    fnW.writeStringField(10, "ai.onnx");
    modelW.writeBytesField(20, fnW.finish());
  }
  return modelW.finish();
}

/**
 * Build a minimal ONNX model exercising genuine N-D Transpose + Flatten + Gemm.
 */
export function buildMinimalOnnxTransposeModel({
  inputDims = [1, 2, 3],
  perm = [0, 2, 1],
  outDim = 7,
  opset = 17,
  irVersion = 9,
} = {}) {
  const flatLen = inputDims.reduce((a, b) => a * b, 1);
  const wHead = new Float32Array(outDim * flatLen);
  for (let r = 0; r < outDim; r += 1) {
    if (r < flatLen) wHead[r * flatLen + r] = 1.0;
  }
  const bHead = new Float32Array(outDim);

  const graphW = new ProtoWriter();
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "tr0",
      opType: "Transpose",
      inputs: ["obs"],
      outputs: ["tr_out"],
      attributes: [encodeIntsAttr("perm", perm)],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "flat0",
      opType: "Flatten",
      inputs: ["tr_out"],
      outputs: ["flat_out"],
      attributes: [encodeIntAttr("axis", 1)],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "head",
      opType: "Gemm",
      inputs: ["flat_out", "W_head", "B_head"],
      outputs: ["action_logits"],
      attributes: [encodeIntAttr("transB", 1)],
    })
  );

  graphW.writeStringField(2, "rekart_transpose_graph");
  graphW.writeBytesField(5, encodeFloatTensorProto("W_head", [outDim, flatLen], wHead));
  graphW.writeBytesField(5, encodeFloatTensorProto("B_head", [outDim], bHead));
  graphW.writeBytesField(11, encodeValueInfoFloat("obs", inputDims));
  graphW.writeBytesField(12, encodeValueInfoFloat("action_logits", [1, outDim]));

  const modelW = new ProtoWriter();
  modelW.writeInt64Field(1, irVersion);
  modelW.writeStringField(2, "rekart-arena-test");
  modelW.writeStringField(3, "2.0.0");
  modelW.writeBytesField(7, graphW.finish());
  modelW.writeBytesField(8, encodeOpsetImport("", opset));
  return modelW.finish();
}

/**
 * Build a minimal ONNX ConvTranspose -> GlobalAveragePool -> Flatten -> Gemm model
 * for verifying exact ConvTranspose static MAC accounting.
 */
export function buildMinimalOnnxConvTransposeModel({
  inChannels = 32,
  height = 32,
  width = 32,
  outChannels = 64,
  kernelSize = 4,
  stride = 2,
  pad = 1,
  outDim = 7,
  opset = 17,
  irVersion = 9,
} = {}) {
  const wCt = new Float32Array(inChannels * outChannels * kernelSize * kernelSize);
  const bCt = new Float32Array(outChannels);
  const wHead = new Float32Array(outDim * outChannels);
  const bHead = new Float32Array(outDim);

  const graphW = new ProtoWriter();
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "deconv0",
      opType: "ConvTranspose",
      inputs: ["obs", "W_deconv", "B_deconv"],
      outputs: ["dc0"],
      attributes: [
        encodeIntsAttr("kernel_shape", [kernelSize, kernelSize]),
        encodeIntsAttr("strides", [stride, stride]),
        encodeIntsAttr("pads", [pad, pad, pad, pad]),
      ],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "gap",
      opType: "GlobalAveragePool",
      inputs: ["dc0"],
      outputs: ["pooled"],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "flat",
      opType: "Flatten",
      inputs: ["pooled"],
      outputs: ["flat_out"],
      attributes: [encodeIntAttr("axis", 1)],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "head",
      opType: "Gemm",
      inputs: ["flat_out", "W_head", "B_head"],
      outputs: ["action_logits"],
      attributes: [encodeIntAttr("transB", 1)],
    })
  );

  graphW.writeStringField(2, "rekart_conv_transpose_graph");
  graphW.writeBytesField(5, encodeFloatTensorProto("W_deconv", [inChannels, outChannels, kernelSize, kernelSize], wCt));
  graphW.writeBytesField(5, encodeFloatTensorProto("B_deconv", [outChannels], bCt));
  graphW.writeBytesField(5, encodeFloatTensorProto("W_head", [outDim, outChannels], wHead));
  graphW.writeBytesField(5, encodeFloatTensorProto("B_head", [outDim], bHead));
  graphW.writeBytesField(11, encodeValueInfoFloat("obs", [1, inChannels, height, width]));
  graphW.writeBytesField(12, encodeValueInfoFloat("action_logits", [1, outDim]));

  const modelW = new ProtoWriter();
  modelW.writeInt64Field(1, irVersion);
  modelW.writeStringField(2, "rekart-arena-test");
  modelW.writeStringField(3, "2.0.0");
  modelW.writeBytesField(7, graphW.finish());
  modelW.writeBytesField(8, encodeOpsetImport("", opset));
  return modelW.finish();
}

/**
 * Build a compact Conv2d -> GlobalAveragePool -> Flatten -> Gemm ONNX model.
 * Useful for testing exact Conv2d MAC accounting (including >36M MACs with tiny disk size).
 */
export function buildMinimalValidOnnxConvModel({
  inChannels = 8,
  height = 64,
  width = 64,
  outChannels = 16,
  kernelSize = 3,
  stride = 1,
  pad = 1,
  outDim = 7,
  opset = 17,
  irVersion = 9,
} = {}) {
  const wConv = new Float32Array(outChannels * inChannels * kernelSize * kernelSize);
  const bConv = new Float32Array(outChannels);
  const wHead = new Float32Array(outDim * outChannels);
  const bHead = new Float32Array(outDim);
  for (let i = 0; i < Math.min(outDim, outChannels); i += 1) {
    wHead[i * outChannels + i] = 1.0;
  }

  const graphW = new ProtoWriter();
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "conv0",
      opType: "Conv",
      inputs: ["obs", "W_conv", "B_conv"],
      outputs: ["c0"],
      attributes: [
        encodeIntsAttr("kernel_shape", [kernelSize, kernelSize]),
        encodeIntsAttr("strides", [stride, stride]),
        encodeIntsAttr("pads", [pad, pad, pad, pad]),
      ],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "relu0",
      opType: "Relu",
      inputs: ["c0"],
      outputs: ["c0_act"],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "gap",
      opType: "GlobalAveragePool",
      inputs: ["c0_act"],
      outputs: ["pooled"],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "flat",
      opType: "Flatten",
      inputs: ["pooled"],
      outputs: ["flat_out"],
      attributes: [encodeIntAttr("axis", 1)],
    })
  );
  graphW.writeBytesField(
    1,
    encodeNodeProto({
      name: "head",
      opType: "Gemm",
      inputs: ["flat_out", "W_head", "B_head"],
      outputs: ["action_logits"],
      attributes: [encodeIntAttr("transB", 1)],
    })
  );

  graphW.writeStringField(2, "rekart_conv_graph");
  graphW.writeBytesField(5, encodeFloatTensorProto("W_conv", [outChannels, inChannels, kernelSize, kernelSize], wConv));
  graphW.writeBytesField(5, encodeFloatTensorProto("B_conv", [outChannels], bConv));
  graphW.writeBytesField(5, encodeFloatTensorProto("W_head", [outDim, outChannels], wHead));
  graphW.writeBytesField(5, encodeFloatTensorProto("B_head", [outDim], bHead));

  graphW.writeBytesField(11, encodeValueInfoFloat("obs", [1, inChannels, height, width]));
  graphW.writeBytesField(12, encodeValueInfoFloat("action_logits", [1, outDim]));

  const modelW = new ProtoWriter();
  modelW.writeInt64Field(1, irVersion);
  modelW.writeStringField(2, "rekart-arena-starter");
  modelW.writeStringField(3, "2.0.0");
  modelW.writeBytesField(7, graphW.finish());
  modelW.writeBytesField(8, encodeOpsetImport("", opset));
  return modelW.finish();
}
