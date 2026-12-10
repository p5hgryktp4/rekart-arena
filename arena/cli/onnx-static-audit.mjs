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
 *        - Computes static MACs across Gemm / MatMul / Conv / GRU / LSTM / RNN (<= 150M)
 *        - Computes recurrent hidden state h_state byte budget (<= 64 KB)
 *   3. Minimal pure-JS ONNX forward runner for live verification rollouts
 *   4. Minimal spec-compliant ONNX binary builders for starter kits & automated tests
 */

import {
  ARENA_LIMITS,
  ONNX_ALLOWED_DOMAINS,
  ONNX_ALLOWED_OPS,
  detectForbiddenBinaryMagic,
} from "./submission-spec.mjs";

// ONNX TensorProto.DataType enum -> byte size & ONNX Runtime type name
export const ONNX_DTYPE_INFO = Object.freeze({
  1: { name: "FLOAT", ortType: "float32", bytes: 4 },
  2: { name: "UINT8", ortType: "uint8", bytes: 1 },
  3: { name: "INT8", ortType: "int8", bytes: 1 },
  4: { name: "UINT16", ortType: "uint16", bytes: 2 },
  5: { name: "INT16", ortType: "int16", bytes: 2 },
  6: { name: "INT32", ortType: "int32", bytes: 4 },
  7: { name: "INT64", ortType: "int64", bytes: 8 },
  8: { name: "STRING", ortType: "string", bytes: 0 },
  9: { name: "BOOL", ortType: "bool", bytes: 1 },
  10: { name: "FLOAT16", ortType: "float16", bytes: 2 },
  11: { name: "DOUBLE", ortType: "float64", bytes: 8 },
  12: { name: "UINT32", ortType: "uint32", bytes: 4 },
  13: { name: "UINT64", ortType: "uint64", bytes: 8 },
  16: { name: "BFLOAT16", ortType: "bfloat16", bytes: 2 },
});

export function float16BitsToFloat32(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 31) {
    return f ? Number.NaN : s ? -Infinity : Infinity;
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);

export function float32ToFloat16Bits(val) {
  _f32Scratch[0] = Number(val);
  const x = _u32Scratch[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  if (exp === 0xff - 127 + 15) {
    if (mant === 0) return sign | 0x7c00;
    return sign | 0x7c00 | (mant >>> 13) | 1;
  }
  if (exp > 30) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x00001000) >>> 13);
}

const PRIMARY_OBS_NAME_RX = /^(?:obs|observation|input|x)$/i;
const PRIMARY_OUT_NAME_RX = /^(?:action_logits|policy_logits|logits|actions?|output|y)$/i;
const HIDDEN_STATE_NAME_RX =
  /^(?:h_state|h_in|h_out|c_in|c_out|hx|cx|hy|cy|h0|c0|h1|c1|hidden(?:_state|_in|_out)?|state(?:_in|_out)?|rnn_state|cell(?:_state|_in|_out)?)(?:[_.\-]\w+)?$/i;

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
    if (t.dataType === 10) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = float16BitsToFloat32(view.getUint16(i * 2, true));
      return out;
    }
    if (t.dataType === 16) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        _u32Scratch[0] = view.getUint16(i * 2, true) << 16;
        out[i] = _f32Scratch[0];
      }
      return out;
    }
    if (t.dataType === 4) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getUint16(i * 2, true);
      return out;
    }
    if (t.dataType === 5) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true);
      return out;
    }
    if (t.dataType === 9) {
      const out = new Float32Array(t.rawData.byteLength);
      for (let i = 0; i < t.rawData.byteLength; i += 1) out[i] = t.rawData[i] ? 1 : 0;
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
    if (t.dataType === 10) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = float16BitsToFloat32(view.getUint16(i * 2, true));
      return out;
    }
    if (t.dataType === 16) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        _u32Scratch[0] = view.getUint16(i * 2, true) << 16;
        out[i] = _f32Scratch[0];
      }
      return out;
    }
    if (t.dataType === 4) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getUint16(i * 2, true);
      return out;
    }
    if (t.dataType === 5) {
      const count = Math.floor(t.rawData.byteLength / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true);
      return out;
    }
    if (t.dataType === 9) {
      const out = new Float32Array(t.rawData.byteLength);
      for (let i = 0; i < t.rawData.byteLength; i += 1) out[i] = t.rawData[i] ? 1 : 0;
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

function dimsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeStateStem(rawName) {
  const s = String(rawName || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "hx" || s === "hy" || s === "hn" || s === "h0" || s === "h1") return "h";
  if (s === "cx" || s === "cy" || s === "cn" || s === "c0" || s === "c1") return "c";
  return s
    .replace(/^(?:prev|next|in|out)[_.-]/, "")
    .replace(/[_.-](?:in|out|prev|next|0|1)$/, "")
    .replace(/(?:in|out)$/i, (m, off) => (off > 0 ? "" : m));
}

function isStatePairNameMatch(inName, outName) {
  const a = String(inName || "").trim().toLowerCase();
  const b = String(outName || "").trim().toLowerCase();
  if (!a || !b || a === b) return false;
  const directPairs = [
    ["hx", "hy"],
    ["hx", "hn"],
    ["cx", "cy"],
    ["cx", "cn"],
    ["h0", "h1"],
    ["h0", "hn"],
    ["c0", "c1"],
    ["c0", "cn"],
    ["h_0", "h_1"],
    ["c_0", "c_1"],
  ];
  for (const [pIn, pOut] of directPairs) {
    if (a === pIn && b === pOut) return true;
  }
  const stemA = normalizeStateStem(a);
  const stemB = normalizeStateStem(b);
  if (!stemA || stemA !== stemB) return false;
  const looksIn =
    /(?:^|[_.-])(?:in|prev|0)$/.test(a) ||
    /^(?:in|prev)[_.-]/.test(a) ||
    /(?:^|[_.-])(?:hx|cx)$/.test(a);
  const looksOut =
    /(?:^|[_.-])(?:out|next|1|n)$/.test(b) ||
    /^(?:out|next)[_.-]/.test(b) ||
    /(?:^|[_.-])(?:hy|cy|hn|cn)$/.test(b);
  return looksIn || looksOut || HIDDEN_STATE_NAME_RX.test(a) || HIDDEN_STATE_NAME_RX.test(b);
}

/**
 * Classify ONNX graph inputs/outputs into observation inputs vs recurrent state pairs.
 * Supports:
 *   - Multi-input named observations (`img`, `ego`, `opp`; `bev`, `vec`, `global_ctx`, etc.)
 *   - Single or multi-tensor recurrent hidden states (GRU `h_in/h_out`, LSTM `(h, c)`, etc.)
 *   - Explicit manifest hints (`ioHints.statePairs`, `ioHints.obsInputs`, `ioHints.hiddenInputs`)
 *   - Anti-smuggling: every extra policy output beyond action logits counts against hiddenStateBytes
 *   - `mode: "precompute"` for one-shot per-track `precompute.onnx` encoders
 */
export function classifyOnnxModelIo(model, opts = {}) {
  const mode = opts.mode === "precompute" ? "precompute" : "policy";
  const ioHints = opts.ioHints && typeof opts.ioHints === "object" ? opts.ioHints : null;
  const graph = model && model.graph ? model.graph : null;
  if (!graph) {
    return {
      mode,
      errors: [],
      inputs: [],
      outputs: [],
      obsInputs: [],
      hiddenInputs: [],
      statePairs: [],
      primaryOutput: null,
      auxOutputs: [],
      obsInputBytes: 0,
      hiddenInputBytes: 0,
      auxOutputBytes: 0,
      hiddenStateBytes: 0,
      outputTotalBytes: 0,
    };
  }

  const initNames = new Set((graph.initializers || []).map((init) => init.name));
  const rawInputs = [];
  for (const inp of graph.inputs || []) {
    if (initNames.has(inp.name)) continue;
    const tt = inp.type && inp.type.tensorType;
    const dimInfo = tt ? analyzeRawDims(tt.dims) : { dims: null, hasDynamic: true, reason: "missing tensorType" };
    const elemType = tt ? tt.elemType || 1 : 1;
    const dtypeInfo = ONNX_DTYPE_INFO[elemType] || ONNX_DTYPE_INFO[1];
    const dims = dimInfo.dims || [];
    const byteSize = dimInfo.dims ? tensorByteSize(dimInfo.dims, elemType) : 0;
    rawInputs.push({
      name: inp.name,
      dims,
      elemType,
      ortType: dtypeInfo.ortType,
      dtypeName: dtypeInfo.name,
      byteSize,
      hasDynamic: dimInfo.hasDynamic,
      dynamicReason: dimInfo.reason,
    });
  }

  const rawOutputs = [];
  for (const out of graph.outputs || []) {
    const tt = out.type && out.type.tensorType;
    const dimInfo = tt ? analyzeRawDims(tt.dims) : { dims: null, hasDynamic: true, reason: "missing tensorType" };
    const elemType = tt ? tt.elemType || 1 : 1;
    const dtypeInfo = ONNX_DTYPE_INFO[elemType] || ONNX_DTYPE_INFO[1];
    const dims = dimInfo.dims || [];
    const byteSize = dimInfo.dims ? tensorByteSize(dimInfo.dims, elemType) : 0;
    rawOutputs.push({
      name: out.name,
      dims,
      elemType,
      ortType: dtypeInfo.ortType,
      dtypeName: dtypeInfo.name,
      byteSize,
      hasDynamic: dimInfo.hasDynamic,
      dynamicReason: dimInfo.reason,
    });
  }

  const outputTotalBytes = rawOutputs.reduce((acc, o) => acc + o.byteSize, 0);

  if (mode === "precompute") {
    const inputs = rawInputs.map((item) => ({ ...item, isHidden: false, isAuxiliary: false }));
    const outputs = rawOutputs.map((item) => ({ ...item, isHidden: false, isAuxiliary: false }));
    const obsInputBytes = inputs.reduce((acc, x) => acc + x.byteSize, 0);
    return {
      mode,
      errors: [],
      inputs,
      outputs,
      obsInputs: inputs,
      hiddenInputs: [],
      statePairs: [],
      primaryOutput: outputs[0] || null,
      auxOutputs: [],
      obsInputBytes,
      hiddenInputBytes: 0,
      auxOutputBytes: 0,
      hiddenStateBytes: 0,
      outputTotalBytes,
    };
  }

  const errors = [];
  const declaredOutSet = new Set(
    ioHints && Array.isArray(ioHints.statePairs) ? ioHints.statePairs.map((p) => p.out) : []
  );

  // Pick primary action output (never a declared state output).
  let primaryOutputIdx = -1;
  if (rawOutputs.length > 0) {
    primaryOutputIdx = rawOutputs.findIndex(
      (o) => !declaredOutSet.has(o.name) && PRIMARY_OUT_NAME_RX.test(o.name)
    );
    if (primaryOutputIdx < 0) {
      primaryOutputIdx = rawOutputs.findIndex(
        (o) => !declaredOutSet.has(o.name) && !HIDDEN_STATE_NAME_RX.test(o.name)
      );
    }
    if (primaryOutputIdx < 0) primaryOutputIdx = 0;
  }

  const matchedInputIdxs = new Set();
  const matchedOutputIdxs = new Set();
  const statePairs = [];

  // Step A: Honor explicit manifest.model.statePairs
  if (ioHints && Array.isArray(ioHints.statePairs)) {
    for (const pair of ioHints.statePairs) {
      const inIdx = rawInputs.findIndex((x) => x.name === pair.in);
      const outIdx = rawOutputs.findIndex((x) => x.name === pair.out);
      if (inIdx < 0) {
        errors.push({
          code: "MANIFEST_MODEL_IO_MISMATCH",
          message: `Declared statePair input "${pair.in}" not found in ONNX graph inputs`,
        });
        continue;
      }
      if (outIdx < 0) {
        errors.push({
          code: "MANIFEST_MODEL_IO_MISMATCH",
          message: `Declared statePair output "${pair.out}" not found in ONNX graph outputs`,
        });
        continue;
      }
      const inItem = rawInputs[inIdx];
      const outItem = rawOutputs[outIdx];
      if (!inItem.hasDynamic && !outItem.hasDynamic && (!dimsEqual(inItem.dims, outItem.dims) || inItem.elemType !== outItem.elemType)) {
        errors.push({
          code: "MANIFEST_MODEL_IO_MISMATCH",
          message: `Declared statePair "${pair.in}" -> "${pair.out}" has mismatched shape/dtype`,
        });
        continue;
      }
      matchedInputIdxs.add(inIdx);
      matchedOutputIdxs.add(outIdx);
      statePairs.push({
        inName: inItem.name,
        outName: outItem.name,
        dims: inItem.dims,
        elemType: inItem.elemType,
        ortType: inItem.ortType,
        byteSize: Math.max(inItem.byteSize, outItem.byteSize),
      });
    }
  }

  // Step B: Stem-pair auxiliary outputs with matching inputs (e.g. h_in/h_out, c_in/c_out, hx/hy, ctx_in/ctx_out)
  for (let oi = 0; oi < rawOutputs.length; oi += 1) {
    if (oi === primaryOutputIdx || matchedOutputIdxs.has(oi)) continue;
    const outItem = rawOutputs[oi];
    let bestInIdx = -1;
    for (let ii = 0; ii < rawInputs.length; ii += 1) {
      if (matchedInputIdxs.has(ii)) continue;
      const inItem = rawInputs[ii];
      if (!isStatePairNameMatch(inItem.name, outItem.name)) continue;
      if (dimsEqual(inItem.dims, outItem.dims) && inItem.elemType === outItem.elemType) {
        bestInIdx = ii;
        break;
      }
      if (bestInIdx < 0) bestInIdx = ii;
    }
    if (bestInIdx >= 0) {
      const inItem = rawInputs[bestInIdx];
      matchedInputIdxs.add(bestInIdx);
      matchedOutputIdxs.add(oi);
      statePairs.push({
        inName: inItem.name,
        outName: outItem.name,
        dims: inItem.dims,
        elemType: inItem.elemType,
        ortType: inItem.ortType,
        byteSize: Math.max(inItem.byteSize, outItem.byteSize),
      });
    }
  }

  // Step C: Explicit hiddenInputs or inputs matching HIDDEN_STATE_NAME_RX
  const explicitHiddenSet = new Set(
    ioHints && Array.isArray(ioHints.hiddenInputs) ? ioHints.hiddenInputs : []
  );
  const explicitObsSet = new Set(
    ioHints && Array.isArray(ioHints.obsInputs) ? ioHints.obsInputs : []
  );
  for (let ii = 0; ii < rawInputs.length; ii += 1) {
    if (matchedInputIdxs.has(ii)) continue;
    const inItem = rawInputs[ii];
    const isMarkedHidden =
      explicitHiddenSet.has(inItem.name) ||
      (!explicitObsSet.has(inItem.name) && HIDDEN_STATE_NAME_RX.test(inItem.name));
    if (!isMarkedHidden) continue;
    // Try pairing with an unmatched aux output of matching shape & dtype
    let matchOutIdx = -1;
    for (let oi = 0; oi < rawOutputs.length; oi += 1) {
      if (oi === primaryOutputIdx || matchedOutputIdxs.has(oi)) continue;
      const outItem = rawOutputs[oi];
      if (dimsEqual(inItem.dims, outItem.dims) && inItem.elemType === outItem.elemType) {
        matchOutIdx = oi;
        break;
      }
    }
    matchedInputIdxs.add(ii);
    if (matchOutIdx >= 0) {
      const outItem = rawOutputs[matchOutIdx];
      matchedOutputIdxs.add(matchOutIdx);
      statePairs.push({
        inName: inItem.name,
        outName: outItem.name,
        dims: inItem.dims,
        elemType: inItem.elemType,
        ortType: inItem.ortType,
        byteSize: Math.max(inItem.byteSize, outItem.byteSize),
      });
    } else {
      statePairs.push({
        inName: inItem.name,
        outName: null,
        dims: inItem.dims,
        elemType: inItem.elemType,
        ortType: inItem.ortType,
        byteSize: inItem.byteSize,
      });
    }
  }

  // Step D: Anti-smuggling fallback — pair any remaining unmatched auxiliary output with an
  // unmatched non-sole input of identical shape & dtype (catches renamed recurrent state tensors).
  for (let oi = 0; oi < rawOutputs.length; oi += 1) {
    if (oi === primaryOutputIdx || matchedOutputIdxs.has(oi)) continue;
    const outItem = rawOutputs[oi];
    const remainingUnmatchedInputs = rawInputs.length - matchedInputIdxs.size;
    if (remainingUnmatchedInputs <= 1) continue;
    for (let ii = 0; ii < rawInputs.length; ii += 1) {
      if (matchedInputIdxs.has(ii)) continue;
      const inItem = rawInputs[ii];
      if (explicitObsSet.has(inItem.name)) continue;
      if (PRIMARY_OBS_NAME_RX.test(inItem.name)) continue;
      if (dimsEqual(inItem.dims, outItem.dims) && inItem.elemType === outItem.elemType) {
        matchedInputIdxs.add(ii);
        matchedOutputIdxs.add(oi);
        statePairs.push({
          inName: inItem.name,
          outName: outItem.name,
          dims: inItem.dims,
          elemType: inItem.elemType,
          ortType: inItem.ortType,
          byteSize: Math.max(inItem.byteSize, outItem.byteSize),
        });
        break;
      }
    }
  }

  // Validate explicit obsInputs if declared
  if (ioHints && Array.isArray(ioHints.obsInputs)) {
    const inputNameSet = new Set(rawInputs.map((x) => x.name));
    for (const obsName of ioHints.obsInputs) {
      if (!inputNameSet.has(obsName)) {
        errors.push({
          code: "MANIFEST_MODEL_IO_MISMATCH",
          message: `Declared obsInput "${obsName}" not found in ONNX graph inputs`,
        });
      }
    }
  }

  const inputs = [];
  const obsInputs = [];
  const hiddenInputs = [];
  let obsInputBytes = 0;
  let hiddenInputBytes = 0;
  for (let i = 0; i < rawInputs.length; i += 1) {
    const item = rawInputs[i];
    const isHidden = matchedInputIdxs.has(i);
    const enriched = {
      ...item,
      isHidden,
      isAuxiliary: isHidden,
    };
    inputs.push(enriched);
    if (isHidden) {
      hiddenInputs.push(enriched);
      hiddenInputBytes += item.byteSize;
    } else {
      obsInputs.push(enriched);
      obsInputBytes += item.byteSize;
    }
  }

  const outputs = [];
  const auxOutputs = [];
  let auxOutputBytes = 0;
  for (let i = 0; i < rawOutputs.length; i += 1) {
    const item = rawOutputs[i];
    const isAux = i !== primaryOutputIdx;
    const enriched = {
      ...item,
      isHidden: isAux,
      isAuxiliary: isAux,
    };
    outputs.push(enriched);
    if (isAux) {
      auxOutputs.push(enriched);
      auxOutputBytes += item.byteSize;
    }
  }

  const hiddenStateBytes = Math.max(hiddenInputBytes, auxOutputBytes);

  return {
    mode,
    errors,
    inputs,
    outputs,
    obsInputs,
    hiddenInputs,
    statePairs,
    primaryOutput: primaryOutputIdx >= 0 ? outputs[primaryOutputIdx] : null,
    auxOutputs,
    obsInputBytes,
    hiddenInputBytes,
    auxOutputBytes,
    hiddenStateBytes,
    outputTotalBytes,
  };
}

// ---------------------------------------------------------------------------
// Static Auditor
// ---------------------------------------------------------------------------

export function auditOnnxModel(bytes, opts = {}) {
  const errors = [];
  const warnings = [];
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const mode = opts.mode === "precompute" ? "precompute" : "policy";
  const maxMacs = Number.isFinite(opts.maxMacs)
    ? opts.maxMacs
    : mode === "precompute"
      ? ARENA_LIMITS.MAX_PRECOMPUTE_MODEL_MACS
      : ARENA_LIMITS.MAX_MODEL_MACS;
  const maxHiddenBytes = Number.isFinite(opts.maxHiddenStateBytes)
    ? opts.maxHiddenStateBytes
    : ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES;
  const maxObsBytes = Number.isFinite(opts.maxObsBytes)
    ? opts.maxObsBytes
    : mode === "precompute"
      ? ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES
      : ARENA_LIMITS.MAX_OBS_BYTES;
  const maxPrecomputeOutBytes = Number.isFinite(opts.maxPrecomputeOutputBytes)
    ? opts.maxPrecomputeOutputBytes
    : ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES;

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
  const constFloats = new Map();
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
    } else if (init.dataType === 1 || init.dataType === 10 || init.dataType === 11 || init.dataType === 16) {
      constFloats.set(init.name, tensorToFloat32Array(init));
    }
  }

  const io = classifyOnnxModelIo(model, { mode, ioHints: opts.ioHints || null });
  if (io.errors.length > 0) {
    errors.push(...io.errors);
  }

  for (const item of io.inputs) {
    if (item.hasDynamic) {
      dynamicTensors.set(item.name, item.dynamicReason || "dynamic graph input");
      errors.push({
        code: "DYNAMIC_SHAPE_FORBIDDEN",
        message: `Graph input "${item.name}" has dynamic/unresolved shape (${item.dynamicReason})`,
      });
    } else {
      tensorShapes.set(item.name, item.dims);
    }
    tensorTypes.set(item.name, item.elemType);
  }

  const realInputs = io.inputs;
  const obsInputBytes = io.obsInputBytes;
  if (realInputs.length === 0) {
    errors.push({ code: "ONNX_MISSING_INPUTS", message: "ONNX graph has zero runtime inputs" });
  } else if (mode === "policy" && io.obsInputs.length === 0) {
    errors.push({
      code: "ONNX_MISSING_OBS_INPUTS",
      message: "ONNX policy graph must have at least one observation input tensor",
    });
  }

  // Never seed trusted compute shapes from untrusted graph.valueInfos (a hostile model could
  // forge small intermediate value_info dims to mask shape-expanding ops). Only record explicit
  // dynamic markers and types; every internal tensor shape is derived deterministically from inputs/ops.
  for (const vi of graph.valueInfos) {
    const tt = vi.type && vi.type.tensorType;
    if (tt) {
      const dimInfo = analyzeRawDims(tt.dims);
      if (!dimInfo.dims || dimInfo.hasDynamic) {
        dynamicTensors.set(vi.name, dimInfo.reason || "dynamic value_info");
      }
      if (!tensorTypes.has(vi.name)) {
        tensorTypes.set(vi.name, tt.elemType || 1);
      }
    }
  }

  const realOutputs = io.outputs;
  for (const item of realOutputs) {
    if ((item.isAuxiliary || mode === "precompute") && item.hasDynamic) {
      errors.push({
        code: "DYNAMIC_SHAPE_FORBIDDEN",
        message: `${mode === "precompute" ? "Precompute" : "Auxiliary"} graph output "${item.name}" has dynamic/unresolved shape (${item.dynamicReason})`,
      });
    }
  }

  const hiddenStateBytes = io.hiddenStateBytes;
  if (mode === "policy") {
    if (hiddenStateBytes > maxHiddenBytes) {
      errors.push({
        code: "HIDDEN_STATE_TOO_LARGE",
        message: `ONNX auxiliary/recurrent state (${hiddenStateBytes} bytes; hiddenInputs=${io.hiddenInputBytes} B, auxOutputs=${io.auxOutputBytes} B) exceeds ${Math.round(maxHiddenBytes / 1024)} KB limit (${maxHiddenBytes} bytes)`,
      });
    }
    if (obsInputBytes > maxObsBytes) {
      errors.push({
        code: "OBS_BYTES_EXCEEDED",
        message: `ONNX observation input size (${obsInputBytes} bytes across ${io.obsInputs.length} input(s)) exceeds ${Math.round(maxObsBytes / 1024)} KB limit (${maxObsBytes} bytes)`,
      });
    }
  } else {
    if (obsInputBytes > maxObsBytes) {
      errors.push({
        code: "PRECOMPUTE_INPUT_TOO_LARGE",
        message: `precompute.onnx input size (${obsInputBytes} bytes) exceeds ${Math.round(maxObsBytes / (1024 * 1024))} MB cache limit`,
      });
    }
    if (io.outputTotalBytes > maxPrecomputeOutBytes) {
      errors.push({
        code: "SAMPLER_STATIC_CACHE_EXCEEDED",
        message: `precompute.onnx static output size (${io.outputTotalBytes} bytes) exceeds ${Math.round(maxPrecomputeOutBytes / (1024 * 1024))} MB limit`,
      });
    }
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

      // Fail-closed dynamic propagation for non-compute ops (compute ops emit explicit DYNAMIC_SHAPE_FORBIDDEN below)
      const isComputeMacOp =
        node.opType === "Gemm" ||
        node.opType === "MatMul" ||
        node.opType === "MatMulInteger" ||
        node.opType === "QLinearMatMul" ||
        node.opType === "Conv" ||
        node.opType === "ConvInteger" ||
        node.opType === "QLinearConv" ||
        node.opType === "ConvTranspose" ||
        node.opType === "GRU" ||
        node.opType === "LSTM" ||
        node.opType === "RNN";
      if (!isComputeMacOp && node.opType !== "Constant") {
        // Resize commonly takes empty [0] initializers for optional roi / scales / sizes;
        // Resize validates scales/sizes fail-closed in its own handler below.
        const inputsToCheck = node.opType === "Resize" ? [node.inputs[0]] : node.inputs;
        const dynIn = inputsToCheck.find((name) => name && dynamicTensors.has(name));
        if (dynIn) {
          for (const o of node.outputs) {
            if (o) dynamicTensors.set(o, `propagated dynamic input "${dynIn}" through ${node.opType}`);
          }
          continue;
        }
      }

      if (node.opType === "Constant") {
        const val = attrs.get("value");
        if (val && val.t) {
          const dimInfo = analyzeRawDims(val.t.dims, { allowScalarEmpty: true });
          if (outName && dimInfo.dims && !dimInfo.hasDynamic) {
            tensorShapes.set(outName, dimInfo.dims);
            if (val.t.dataType === 6 || val.t.dataType === 7) {
              constInts.set(outName, tensorToInt64Array(val.t));
            } else if (val.t.dataType === 1 || val.t.dataType === 10 || val.t.dataType === 11 || val.t.dataType === 16) {
              constFloats.set(outName, tensorToFloat32Array(val.t));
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
        if (node.opType === "LSTM" && node.outputs[2]) {
          tensorShapes.set(node.outputs[2], [numDirs, batch, hiddenSize]);
        }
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
        } else {
          dynamicTensors.set(outName, "non-constant Reshape shape");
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

      if (
        (node.opType === "ReduceMean" ||
          node.opType === "ReduceSum" ||
          node.opType === "ReduceMax" ||
          node.opType === "ReduceMin") &&
        inShapes[0] &&
        outName
      ) {
        const s = inShapes[0];
        const keepdims = attrs.has("keepdims") ? attrs.get("keepdims").i : 1;
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : Array.from({ length: s.length }, (_, idx) => idx);
        const axSet = new Set(axes.map((a) => (a < 0 ? a + s.length : a)));
        const outDims = [];
        for (let idx = 0; idx < s.length; idx += 1) {
          if (axSet.has(idx)) {
            if (keepdims) outDims.push(1);
          } else {
            outDims.push(s[idx]);
          }
        }
        tensorShapes.set(outName, outDims.length > 0 ? outDims : [1]);
        continue;
      }

      if (node.opType === "Slice" && inShapes[0] && outName) {
        const s = [...inShapes[0]];
        const starts = attrs.has("starts")
          ? attrs.get("starts").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : null;
        const ends = attrs.has("ends")
          ? attrs.get("ends").ints
          : node.inputs[2] && constInts.has(node.inputs[2])
            ? constInts.get(node.inputs[2])
            : null;
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[3] && constInts.has(node.inputs[3])
            ? constInts.get(node.inputs[3])
            : starts
              ? starts.map((_, i) => i)
              : null;
        const steps = node.inputs[4] && constInts.has(node.inputs[4]) ? constInts.get(node.inputs[4]) : null;
        if (starts && ends && axes) {
          for (let i = 0; i < axes.length; i += 1) {
            let ax = axes[i];
            if (ax < 0) ax += s.length;
            const dim = s[ax];
            if (!Number.isInteger(dim)) continue;
            const st = steps ? steps[i] || 1 : 1;
            let a = starts[i] < 0 ? starts[i] + dim : starts[i];
            let b = ends[i] < 0 ? ends[i] + dim : ends[i];
            a = Math.max(0, Math.min(dim, a));
            b = Math.max(0, Math.min(dim, b));
            s[ax] = st > 0 ? Math.max(1, Math.ceil((b - a) / st)) : Math.max(1, Math.ceil((a - b) / -st));
          }
          tensorShapes.set(outName, s);
        } else {
          tensorShapes.set(outName, s);
        }
        continue;
      }

      if (node.opType === "Split" && inShapes[0]) {
        const s = inShapes[0];
        let axis = attrs.has("axis") ? attrs.get("axis").i : 0;
        if (axis < 0) axis += s.length;
        const splitSizes = attrs.has("split")
          ? attrs.get("split").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : null;
        const nOut = node.outputs.length;
        for (let oi = 0; oi < nOut; oi += 1) {
          if (!node.outputs[oi]) continue;
          const outDims = [...s];
          outDims[axis] = splitSizes
            ? splitSizes[oi] || 1
            : Math.max(1, Math.floor((s[axis] || 1) / Math.max(1, nOut)));
          tensorShapes.set(node.outputs[oi], outDims);
        }
        continue;
      }

      if (node.opType === "Gather" && outName) {
        const dataShape = inShapes[0];
        const idxShape = inShapes[1];
        if (!dataShape || !idxShape) {
          dynamicTensors.set(outName, "unresolved Gather data or indices shape");
        } else {
          let axis = attrs.has("axis") ? attrs.get("axis").i : 0;
          if (axis < 0) axis += dataShape.length;
          if (axis < 0 || axis >= dataShape.length) {
            dynamicTensors.set(outName, "out-of-range Gather axis");
          } else {
            tensorShapes.set(outName, [...dataShape.slice(0, axis), ...idxShape, ...dataShape.slice(axis + 1)]);
          }
        }
        continue;
      }

      if (node.opType === "GatherElements" && outName) {
        if (inShapes[1]) {
          tensorShapes.set(outName, [...inShapes[1]]);
        } else {
          dynamicTensors.set(outName, "unresolved GatherElements indices shape");
        }
        continue;
      }

      if (node.opType === "GatherND" && outName) {
        const dataShape = inShapes[0];
        const idxShape = inShapes[1];
        const batchDims = attrs.has("batch_dims") ? attrs.get("batch_dims").i : 0;
        if (dataShape && idxShape && idxShape.length >= 1) {
          const k = idxShape[idxShape.length - 1];
          if (Number.isInteger(k) && batchDims >= 0 && batchDims + k <= dataShape.length) {
            tensorShapes.set(outName, [...idxShape.slice(0, -1), ...dataShape.slice(batchDims + k)]);
          } else {
            dynamicTensors.set(outName, "invalid GatherND dims");
          }
        } else {
          dynamicTensors.set(outName, "unresolved GatherND shape");
        }
        continue;
      }

      if (node.opType === "TopK" && outName) {
        const dataShape = inShapes[0];
        const kVals = node.inputs[1] && constInts.has(node.inputs[1]) ? constInts.get(node.inputs[1]) : null;
        if (dataShape && kVals && kVals.length >= 1 && Number.isInteger(kVals[0]) && kVals[0] > 0) {
          let axis = attrs.has("axis") ? attrs.get("axis").i : -1;
          if (axis < 0) axis += dataShape.length;
          const outDims = [...dataShape];
          if (axis >= 0 && axis < outDims.length) {
            outDims[axis] = kVals[0];
            for (const o of node.outputs) if (o) tensorShapes.set(o, [...outDims]);
          } else {
            for (const o of node.outputs) if (o) dynamicTensors.set(o, "invalid TopK axis");
          }
        } else {
          for (const o of node.outputs) if (o) dynamicTensors.set(o, "non-constant TopK K");
        }
        continue;
      }

      if (node.opType === "Pad" && outName) {
        const pads = attrs.has("pads")
          ? attrs.get("pads").ints
          : node.inputs[1] && constInts.has(node.inputs[1])
            ? constInts.get(node.inputs[1])
            : null;
        if (inShapes[0] && pads && pads.length === inShapes[0].length * 2) {
          const s = [...inShapes[0]];
          let valid = true;
          for (let i = 0; i < s.length; i += 1) {
            s[i] += (pads[i] || 0) + (pads[s.length + i] || 0);
            if (!Number.isInteger(s[i]) || s[i] <= 0) valid = false;
          }
          if (valid) tensorShapes.set(outName, s);
          else dynamicTensors.set(outName, "invalid Pad resulting shape");
        } else {
          dynamicTensors.set(outName, "non-constant or invalid Pad pads");
        }
        continue;
      }

      if (node.opType === "Tile" && inShapes[0] && outName) {
        const reps = node.inputs[1] && constInts.has(node.inputs[1]) ? constInts.get(node.inputs[1]) : null;
        if (reps && reps.length === inShapes[0].length && reps.every((r) => Number.isInteger(r) && r > 0)) {
          tensorShapes.set(outName, inShapes[0].map((d, i) => d * reps[i]));
        } else {
          dynamicTensors.set(outName, "non-constant or invalid Tile repeats");
        }
        continue;
      }

      if (node.opType === "Expand" && inShapes[0] && outName) {
        const target = node.inputs[1] && constInts.has(node.inputs[1]) ? constInts.get(node.inputs[1]) : null;
        if (target && target.length > 0 && target.every((d) => Number.isInteger(d) && d > 0)) {
          tensorShapes.set(outName, broadcastShape(inShapes[0], target));
        } else {
          dynamicTensors.set(outName, "non-constant or invalid Expand shape");
        }
        continue;
      }

      if (node.opType === "Resize" && inShapes[0] && outName) {
        const sizes = node.inputs[3] && constInts.has(node.inputs[3]) ? constInts.get(node.inputs[3]) : null;
        if (sizes && sizes.length === inShapes[0].length && sizes.every((d) => Number.isInteger(d) && d > 0)) {
          tensorShapes.set(outName, [...sizes]);
        } else {
          const sc = node.inputs[2] && constFloats.has(node.inputs[2]) ? constFloats.get(node.inputs[2]) : null;
          if (sc && sc.length === inShapes[0].length && sc.every((v) => Number.isFinite(v) && v > 0)) {
            tensorShapes.set(outName, inShapes[0].map((d, i) => Math.max(1, Math.floor(d * sc[i]))));
            continue;
          }
          dynamicTensors.set(outName, "non-constant Resize scales/sizes");
        }
        continue;
      }

      if ((node.opType === "DepthToSpace" || node.opType === "SpaceToDepth") && inShapes[0] && outName) {
        const s = inShapes[0];
        const bs = attrs.has("blocksize") ? attrs.get("blocksize").i : 0;
        if (s.length === 4 && Number.isInteger(bs) && bs > 0) {
          if (node.opType === "DepthToSpace" && s[1] % (bs * bs) === 0) {
            tensorShapes.set(outName, [s[0], Math.floor(s[1] / (bs * bs)), s[2] * bs, s[3] * bs]);
          } else if (node.opType === "SpaceToDepth" && s[2] % bs === 0 && s[3] % bs === 0) {
            tensorShapes.set(outName, [s[0], s[1] * bs * bs, Math.floor(s[2] / bs), Math.floor(s[3] / bs)]);
          } else {
            dynamicTensors.set(outName, `invalid ${node.opType} blocksize`);
          }
        } else {
          dynamicTensors.set(outName, `invalid ${node.opType} rank/blocksize`);
        }
        continue;
      }

      if (node.opType === "OneHot" && inShapes[0] && outName) {
        const depthVals = node.inputs[1] && constInts.has(node.inputs[1]) ? constInts.get(node.inputs[1]) : null;
        if (depthVals && depthVals.length >= 1 && Number.isInteger(depthVals[0]) && depthVals[0] > 0) {
          const depth = depthVals[0];
          const s = inShapes[0];
          let axis = attrs.has("axis") ? attrs.get("axis").i : -1;
          if (axis < 0) axis += s.length + 1;
          const outDims = [...s];
          outDims.splice(Math.max(0, Math.min(outDims.length, axis)), 0, depth);
          tensorShapes.set(outName, outDims);
        } else {
          dynamicTensors.set(outName, "non-constant OneHot depth");
        }
        continue;
      }

      // Default elementwise / broadcast / activation / norm propagation
      if (outName) {
        const BROADCAST_ALL_OPS = new Set([
          "Add", "Sub", "Mul", "Div", "Min", "Max", "Pow",
          "Where", "Sum", "Mean",
          "Equal", "Greater", "GreaterOrEqual", "Less", "LessOrEqual",
          "And", "Or", "BitShift",
        ]);
        if (node.opType === "Shape" || node.opType === "NonZero" || node.opType === "Range" || node.opType === "ConstantOfShape") {
          // Do not guess unknown/data-dependent output shapes; downstream compute ops must fail closed.
          dynamicTensors.set(outName, `data-dependent shape from ${node.opType}`);
        } else if (BROADCAST_ALL_OPS.has(node.opType)) {
          let accShape = null;
          let missing = false;
          for (let i = 0; i < node.inputs.length; i += 1) {
            if (!node.inputs[i]) continue;
            const sh = inShapes[i];
            if (!sh) {
              missing = true;
              break;
            }
            accShape = accShape ? broadcastShape(accShape, sh) : [...sh];
          }
          if (missing || !accShape) {
            dynamicTensors.set(outName, `unresolved broadcast input shape in ${node.opType}`);
          } else {
            tensorShapes.set(outName, accShape);
          }
        } else if (inShapes[0]) {
          tensorShapes.set(outName, [...inShapes[0]]);
        } else {
          dynamicTensors.set(outName, `unresolved input shape in ${node.opType}`);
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
      mode,
      irVersion: model.irVersion,
      producerName: model.producerName,
      opsetImports: model.opsetImports,
      graphName: graph.name,
      nodeCount: graph.nodes.length,
      opTypes: [...opTypeSet].sort(),
      inputs: realInputs,
      outputs: realOutputs,
      obsInputs: io.obsInputs,
      statePairs: io.statePairs,
      primaryOutput: io.primaryOutput,
      initializerCount: graph.initializers.length,
      parameterCount,
      totalMacs,
      obsInputBytes,
      hiddenStateBytes,
      outputTotalBytes: io.outputTotalBytes,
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
  "GlobalMaxPool",
  "Identity",
  "Cast",
  "Constant",
  "Squeeze",
  "Unsqueeze",
  "Abs",
  "Neg",
  "Sqrt",
  "Exp",
  "Log",
  "Pow",
  "Elu",
  "Gelu",
  "LayerNormalization",
  "GroupNormalization",
  "ReduceMean",
  "ReduceMax",
  "ReduceSum",
  "ReduceMin",
  "Slice",
  "Split",
  "Gather",
  "GRU",
  "LSTM",
]);

function nativeTypedArrayToFloat32(arr, elemType) {
  if (arr instanceof Float32Array) return arr;
  const n = arr.length;
  const out = new Float32Array(n);
  if (elemType === 10 && arr instanceof Uint16Array) {
    for (let i = 0; i < n; i += 1) out[i] = float16BitsToFloat32(arr[i]);
    return out;
  }
  for (let i = 0; i < n; i += 1) out[i] = Number(arr[i]);
  return out;
}

function float32ToNativeTypedArray(f32, elemType) {
  const n = f32.length;
  if (elemType === 1 || !elemType) return f32 instanceof Float32Array ? f32 : Float32Array.from(f32);
  if (elemType === 2) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = Math.max(0, Math.min(255, Math.round(f32[i])));
    return out;
  }
  if (elemType === 3) {
    const out = new Int8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = Math.max(-128, Math.min(127, Math.round(f32[i])));
    return out;
  }
  if (elemType === 10) {
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i += 1) out[i] = float32ToFloat16Bits(f32[i]);
    return out;
  }
  if (elemType === 6) {
    const out = new Int32Array(n);
    for (let i = 0; i < n; i += 1) out[i] = Math.trunc(f32[i]);
    return out;
  }
  if (elemType === 7) {
    const out = new BigInt64Array(n);
    for (let i = 0; i < n; i += 1) out[i] = BigInt(Math.trunc(f32[i]));
    return out;
  }
  return f32 instanceof Float32Array ? f32 : Float32Array.from(f32);
}

function computeStrides(dims) {
  const rank = dims.length;
  const strides = new Array(rank);
  let s = 1;
  for (let i = rank - 1; i >= 0; i -= 1) {
    strides[i] = s;
    s *= dims[i] || 1;
  }
  return strides;
}

function sigmoidScalar(x) {
  return 1 / (1 + Math.exp(-x));
}

export function createSimpleOnnxRunner(model, opts = {}) {
  if (!model || !model.graph) {
    throw new Error("createSimpleOnnxRunner requires a parsed ONNX model with a graph");
  }
  const graph = model.graph;
  const unsupported = [];
  for (const n of graph.nodes) {
    if (!LIGHT_RUNNER_SUPPORTED_OPS.has(n.opType)) {
      unsupported.push(n.opType);
      continue;
    }
    if (n.opType === "Conv") {
      const a = new Map((n.attributes || []).map((x) => [x.name, x]));
      const grp = a.has("group") ? a.get("group").i : 1;
      const dil = a.has("dilations") ? a.get("dilations").ints : null;
      const ap = a.has("auto_pad") ? a.get("auto_pad").s : "NOTSET";
      if (grp > 1 || (dil && dil.some((d) => d !== 1)) || (ap && ap !== "NOTSET")) {
        unsupported.push(`Conv(group=${grp},auto_pad=${ap})`);
      }
    }
  }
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
  for (const init of graph.initializers) {
    const dims = resolveConcreteDims(init.dims);
    initTensors.set(init.name, { data: tensorToFloat32Array(init), dims, elemType: init.dataType || 1 });
    if (init.dataType === 6 || init.dataType === 7) {
      initInts.set(init.name, tensorToInt64Array(init));
    }
  }

  const io = classifyOnnxModelIo(model, opts);
  const primaryInput = io.obsInputs[0] || io.inputs[0] || null;
  const hiddenInput = io.statePairs.length > 0 ? io.inputs.find((x) => x.name === io.statePairs[0].inName) || null : null;
  const primaryOutput = io.primaryOutput || io.outputs[0] || null;
  const hiddenOutput = io.statePairs.length > 0 && io.statePairs[0].outName
    ? io.outputs.find((x) => x.name === io.statePairs[0].outName) || null
    : null;

  function evalBinary(a, b, fn) {
    const outDims = broadcastShape(a.dims, b.dims);
    const outLen = outDims.length > 0 ? outDims.reduce((p, d) => p * d, 1) : 1;
    const out = new Float32Array(outLen);
    if (a.data.length === outLen && b.data.length === outLen) {
      for (let i = 0; i < outLen; i += 1) out[i] = fn(a.data[i], b.data[i]);
      return { data: out, dims: outDims };
    }
    if (b.data.length === 1) {
      const bv = b.data[0];
      for (let i = 0; i < outLen; i += 1) out[i] = fn(a.data[i % a.data.length], bv);
      return { data: out, dims: outDims };
    }
    if (a.data.length === 1) {
      const av = a.data[0];
      for (let i = 0; i < outLen; i += 1) out[i] = fn(av, b.data[i % b.data.length]);
      return { data: out, dims: outDims };
    }
    const rank = outDims.length;
    const padA = new Array(rank).fill(1);
    const padB = new Array(rank).fill(1);
    for (let i = 0; i < a.dims.length; i += 1) padA[rank - 1 - i] = a.dims[a.dims.length - 1 - i];
    for (let i = 0; i < b.dims.length; i += 1) padB[rank - 1 - i] = b.dims[b.dims.length - 1 - i];
    const strOut = computeStrides(outDims);
    const strA = computeStrides(padA);
    const strB = computeStrides(padB);
    for (let idx = 0; idx < outLen; idx += 1) {
      let rem = idx;
      let ia = 0;
      let ib = 0;
      for (let d = 0; d < rank; d += 1) {
        const coord = Math.floor(rem / strOut[d]);
        rem -= coord * strOut[d];
        if (padA[d] > 1) ia += coord * strA[d];
        if (padB[d] > 1) ib += coord * strB[d];
      }
      out[idx] = fn(a.data[ia], b.data[ib]);
    }
    return { data: out, dims: outDims };
  }

  function run(obsInput, hiddenStateInput = null) {
    const env = new Map(initTensors);
    const ints = new Map(initInts);

    // 1. Bind observation / precompute inputs (supports single TypedArray OR named map `{ name: TypedArray }`)
    const isNamedMap =
      obsInput &&
      typeof obsInput === "object" &&
      !ArrayBuffer.isView(obsInput) &&
      !Array.isArray(obsInput);

    if (isNamedMap) {
      for (const inp of io.obsInputs) {
        const raw = obsInput[inp.name];
        if (!raw) {
          throw new Error(`Missing required ONNX input "${inp.name}"`);
        }
        const f32 = nativeTypedArrayToFloat32(raw, inp.elemType);
        const dims = inp.dims.length > 0 ? [...inp.dims] : [1, f32.length];
        env.set(inp.name, { data: f32, dims, elemType: inp.elemType });
        if (inp.elemType === 6 || inp.elemType === 7) {
          ints.set(inp.name, Array.from(raw, (v) => Number(v)));
        }
      }
    } else if (io.obsInputs.length === 1) {
      const inp = io.obsInputs[0];
      const f32 = nativeTypedArrayToFloat32(obsInput, inp.elemType);
      const dims = inp.dims.length > 0 ? [...inp.dims] : [1, f32.length];
      env.set(inp.name, { data: f32, dims, elemType: inp.elemType });
      if (inp.elemType === 6 || inp.elemType === 7) {
        ints.set(inp.name, Array.from(obsInput, (v) => Number(v)));
      }
    } else if (io.obsInputs.length > 1 && ArrayBuffer.isView(obsInput)) {
      // Packed byte buffer fallback (used by WASI samplers emitting concatenated native-dtype inputs)
      const rawU8 = new Uint8Array(obsInput.buffer, obsInput.byteOffset, obsInput.byteLength);
      let byteCursor = 0;
      for (const inp of io.obsInputs) {
        const slice = rawU8.subarray(byteCursor, byteCursor + inp.byteSize);
        if (slice.byteLength < inp.byteSize) {
          throw new Error(`Packed observation buffer too short for input "${inp.name}"`);
        }
        byteCursor += inp.byteSize;
        const aligned = new Uint8Array(inp.byteSize);
        aligned.set(slice);
        let typed;
        if (inp.elemType === 2 || inp.elemType === 9) typed = aligned;
        else if (inp.elemType === 3) typed = new Int8Array(aligned.buffer);
        else if (inp.elemType === 4 || inp.elemType === 10) typed = new Uint16Array(aligned.buffer);
        else if (inp.elemType === 5) typed = new Int16Array(aligned.buffer);
        else if (inp.elemType === 6) typed = new Int32Array(aligned.buffer);
        else if (inp.elemType === 7) typed = new BigInt64Array(aligned.buffer);
        else typed = new Float32Array(aligned.buffer);
        const f32 = nativeTypedArrayToFloat32(typed, inp.elemType);
        env.set(inp.name, { data: f32, dims: [...inp.dims], elemType: inp.elemType });
        if (inp.elemType === 6 || inp.elemType === 7) {
          ints.set(inp.name, Array.from(typed, (v) => Number(v)));
        }
      }
    } else if (primaryInput) {
      const f32 = nativeTypedArrayToFloat32(obsInput, primaryInput.elemType);
      const dims = primaryInput.dims.length > 0 ? [...primaryInput.dims] : [1, f32.length];
      env.set(primaryInput.name, { data: f32, dims, elemType: primaryInput.elemType });
    }

    // 2. Bind ALL recurrent hidden-state inputs (auto zero-init on step 0!)
    const isHiddenMap =
      hiddenStateInput &&
      typeof hiddenStateInput === "object" &&
      !ArrayBuffer.isView(hiddenStateInput) &&
      !Array.isArray(hiddenStateInput);

    for (let si = 0; si < io.statePairs.length; si += 1) {
      const pair = io.statePairs[si];
      const hSize = pair.dims.reduce((p, d) => p * Math.max(1, d), 1);
      let rawH = null;
      if (isHiddenMap) {
        rawH = hiddenStateInput[pair.inName] || (pair.outName ? hiddenStateInput[pair.outName] : null) || null;
      } else if (si === 0 && hiddenStateInput && ArrayBuffer.isView(hiddenStateInput)) {
        rawH = hiddenStateInput;
      }
      const hData =
        rawH && rawH.length === hSize
          ? nativeTypedArrayToFloat32(rawH, pair.elemType)
          : new Float32Array(hSize);
      env.set(pair.inName, { data: hData, dims: [...pair.dims], elemType: pair.elemType });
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
        if (A.dims.length > 2 || B.dims.length > 2) {
          throw new Error(`Pure-JS MatMul only supports <= 2D operands (got ${JSON.stringify(A.dims)} x ${JSON.stringify(B.dims)}); use onnxruntime-node`);
        }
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
        env.set(outName, { data: out, dims: A.dims.length === 1 && B.dims.length === 1 ? [1] : (A.dims.length === 1 ? [N] : (B.dims.length === 1 ? [M] : [M, N])) });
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
        const dims = x.dims;
        let axis = attrs.has("axis") ? attrs.get("axis").i : -1;
        if (axis < 0) axis += dims.length;
        const outer = dims.slice(0, axis).reduce((p, d) => p * d, 1);
        const axisDim = dims[axis] || 1;
        const inner = dims.slice(axis + 1).reduce((p, d) => p * d, 1);
        const out = new Float32Array(x.data.length);
        for (let o = 0; o < outer; o += 1) {
          for (let inn = 0; inn < inner; inn += 1) {
            let maxV = -Infinity;
            for (let k = 0; k < axisDim; k += 1) {
              const v = x.data[(o * axisDim + k) * inner + inn];
              if (v > maxV) maxV = v;
            }
            let sum = 0;
            for (let k = 0; k < axisDim; k += 1) {
              const idx = (o * axisDim + k) * inner + inn;
              const e = Math.exp(x.data[idx] - maxV);
              out[idx] = e;
              sum += e;
            }
            const inv = sum > 0 ? 1 / sum : 1;
            for (let k = 0; k < axisDim; k += 1) {
              out[(o * axisDim + k) * inner + inn] *= inv;
            }
          }
        }
        env.set(outName, { data: out, dims: [...dims] });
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
        const rank = tensors[0].dims.length;
        let axis = attrs.has("axis") ? attrs.get("axis").i : 1;
        if (axis < 0) axis += rank;
        const outDims = [...tensors[0].dims];
        for (let k = 1; k < tensors.length; k += 1) {
          outDims[axis] += tensors[k].dims[axis] || 0;
        }
        const total = outDims.reduce((p, d) => p * d, 1);
        const out = new Float32Array(total);
        const outerSize = outDims.slice(0, axis).reduce((p, d) => p * d, 1);
        const innerSize = outDims.slice(axis + 1).reduce((p, d) => p * d, 1);
        const outAxisStride = outDims[axis] * innerSize;
        for (let o = 0; o < outerSize; o += 1) {
          let axisOff = 0;
          for (const t of tensors) {
            const chunk = t.dims[axis] * innerSize;
            const srcBase = o * chunk;
            const dstBase = o * outAxisStride + axisOff;
            out.set(t.data.subarray(srcBase, srcBase + chunk), dstBase);
            axisOff += chunk;
          }
        }
        env.set(outName, { data: out, dims: outDims });
        continue;
      }

      if (node.opType === "GlobalMaxPool") {
        const x = env.get(node.inputs[0]);
        const N = x.dims[0];
        const C = x.dims[1];
        const spatial = x.data.length / (N * C);
        const out = new Float32Array(N * C);
        for (let nc = 0; nc < N * C; nc += 1) {
          let mv = -Infinity;
          const base = nc * spatial;
          for (let s = 0; s < spatial; s += 1) {
            if (x.data[base + s] > mv) mv = x.data[base + s];
          }
          out[nc] = mv;
        }
        env.set(outName, { data: out, dims: [N, C, ...new Array(Math.max(0, x.dims.length - 2)).fill(1)] });
        continue;
      }

      if (node.opType === "Exp") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.exp(x.data[i]);
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }
      if (node.opType === "Log") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = Math.log(Math.max(1e-12, x.data[i]));
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }
      if (node.opType === "Pow") {
        env.set(outName, evalBinary(env.get(node.inputs[0]), env.get(node.inputs[1]), (a, b) => Math.pow(a, b)));
        continue;
      }
      if (node.opType === "Elu") {
        const x = env.get(node.inputs[0]);
        const alpha = attrs.has("alpha") ? attrs.get("alpha").f : 1.0;
        const out = new Float32Array(x.data.length);
        for (let i = 0; i < x.data.length; i += 1) out[i] = x.data[i] >= 0 ? x.data[i] : alpha * (Math.exp(x.data[i]) - 1);
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }
      if (node.opType === "Gelu") {
        const x = env.get(node.inputs[0]);
        const out = new Float32Array(x.data.length);
        const c = Math.sqrt(2 / Math.PI);
        for (let i = 0; i < x.data.length; i += 1) {
          const v = x.data[i];
          out[i] = 0.5 * v * (1 + Math.tanh(c * (v + 0.044715 * v * v * v)));
        }
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "LayerNormalization") {
        const x = env.get(node.inputs[0]);
        const scale = env.get(node.inputs[1]);
        const bias = node.inputs[2] ? env.get(node.inputs[2]) : null;
        let axis = attrs.has("axis") ? attrs.get("axis").i : -1;
        if (axis < 0) axis += x.dims.length;
        const eps = attrs.has("epsilon") ? attrs.get("epsilon").f : 1e-5;
        const outer = x.dims.slice(0, axis).reduce((p, d) => p * d, 1);
        const inner = x.dims.slice(axis).reduce((p, d) => p * d, 1);
        const out = new Float32Array(x.data.length);
        for (let o = 0; o < outer; o += 1) {
          const base = o * inner;
          let mean = 0;
          for (let i = 0; i < inner; i += 1) mean += x.data[base + i];
          mean /= inner;
          let varSum = 0;
          for (let i = 0; i < inner; i += 1) {
            const d = x.data[base + i] - mean;
            varSum += d * d;
          }
          const invStd = 1 / Math.sqrt(varSum / inner + eps);
          for (let i = 0; i < inner; i += 1) {
            const norm = (x.data[base + i] - mean) * invStd;
            const sc = scale ? scale.data[i % scale.data.length] : 1;
            const bi = bias ? bias.data[i % bias.data.length] : 0;
            out[base + i] = norm * sc + bi;
          }
        }
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (node.opType === "GroupNormalization") {
        const x = env.get(node.inputs[0]);
        const scale = env.get(node.inputs[1]);
        const bias = env.get(node.inputs[2]);
        const numGroups = attrs.has("num_groups") ? attrs.get("num_groups").i : 1;
        const eps = attrs.has("epsilon") ? attrs.get("epsilon").f : 1e-5;
        const N = x.dims[0];
        const C = x.dims[1];
        const spatial = x.data.length / (N * C);
        const chPerGroup = Math.max(1, Math.floor(C / numGroups));
        const groupSize = chPerGroup * spatial;
        const out = new Float32Array(x.data.length);
        for (let n = 0; n < N; n += 1) {
          for (let g = 0; g < numGroups; g += 1) {
            const cStart = g * chPerGroup;
            let mean = 0;
            for (let c = 0; c < chPerGroup; c += 1) {
              const base = (n * C + cStart + c) * spatial;
              for (let s = 0; s < spatial; s += 1) mean += x.data[base + s];
            }
            mean /= groupSize;
            let varSum = 0;
            for (let c = 0; c < chPerGroup; c += 1) {
              const base = (n * C + cStart + c) * spatial;
              for (let s = 0; s < spatial; s += 1) {
                const d = x.data[base + s] - mean;
                varSum += d * d;
              }
            }
            const invStd = 1 / Math.sqrt(varSum / groupSize + eps);
            for (let c = 0; c < chPerGroup; c += 1) {
              const chIdx = cStart + c;
              const base = (n * C + chIdx) * spatial;
              const sc = scale ? scale.data[scale.data.length === C ? chIdx : g] : 1;
              const bi = bias ? bias.data[bias.data.length === C ? chIdx : g] : 0;
              for (let s = 0; s < spatial; s += 1) {
                out[base + s] = (x.data[base + s] - mean) * invStd * sc + bi;
              }
            }
          }
        }
        env.set(outName, { data: out, dims: [...x.dims] });
        continue;
      }

      if (
        node.opType === "ReduceMean" ||
        node.opType === "ReduceMax" ||
        node.opType === "ReduceSum" ||
        node.opType === "ReduceMin"
      ) {
        const x = env.get(node.inputs[0]);
        const keepdims = attrs.has("keepdims") ? attrs.get("keepdims").i : 1;
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[1] && ints.has(node.inputs[1])
            ? ints.get(node.inputs[1])
            : Array.from({ length: x.dims.length }, (_, idx) => idx);
        const axSet = new Set(axes.map((a) => (a < 0 ? a + x.dims.length : a)));
        const outDims = [];
        const keptDims = [];
        let redCount = 1;
        for (let d = 0; d < x.dims.length; d += 1) {
          if (axSet.has(d)) {
            redCount *= x.dims[d];
            if (keepdims) outDims.push(1);
          } else {
            outDims.push(x.dims[d]);
            keptDims.push(x.dims[d]);
          }
        }
        const outLen = Math.max(1, outDims.reduce((p, d) => p * d, 1));
        const initVal =
          node.opType === "ReduceMax" ? -Infinity : node.opType === "ReduceMin" ? Infinity : 0;
        const out = new Float32Array(outLen).fill(initVal);
        const inStrides = computeStrides(x.dims);
        const keptStrides = computeStrides(keptDims.length > 0 ? keptDims : [1]);
        for (let idx = 0; idx < x.data.length; idx += 1) {
          let rem = idx;
          let oIdx = 0;
          let kPtr = 0;
          for (let d = 0; d < x.dims.length; d += 1) {
            const coord = Math.floor(rem / inStrides[d]);
            rem -= coord * inStrides[d];
            if (!axSet.has(d)) {
              oIdx += coord * keptStrides[kPtr++];
            }
          }
          const v = x.data[idx];
          if (node.opType === "ReduceMax") {
            if (v > out[oIdx]) out[oIdx] = v;
          } else if (node.opType === "ReduceMin") {
            if (v < out[oIdx]) out[oIdx] = v;
          } else {
            out[oIdx] += v;
          }
        }
        if (node.opType === "ReduceMean" && redCount > 0) {
          for (let i = 0; i < outLen; i += 1) out[i] /= redCount;
        }
        env.set(outName, { data: out, dims: outDims.length > 0 ? outDims : [1] });
        continue;
      }

      if (node.opType === "Slice") {
        const x = env.get(node.inputs[0]);
        const starts = attrs.has("starts") ? attrs.get("starts").ints : ints.get(node.inputs[1]) || [];
        const ends = attrs.has("ends") ? attrs.get("ends").ints : ints.get(node.inputs[2]) || [];
        const axes = attrs.has("axes")
          ? attrs.get("axes").ints
          : node.inputs[3] && ints.has(node.inputs[3])
            ? ints.get(node.inputs[3])
            : starts.map((_, i) => i);
        const steps = node.inputs[4] && ints.has(node.inputs[4]) ? ints.get(node.inputs[4]) : starts.map(() => 1);
        const rank = x.dims.length;
        const axStart = new Array(rank).fill(0);
        const axStep = new Array(rank).fill(1);
        const outDims = [...x.dims];
        for (let i = 0; i < axes.length; i += 1) {
          let ax = axes[i];
          if (ax < 0) ax += rank;
          const dim = x.dims[ax];
          const st = steps[i] || 1;
          let a = starts[i] < 0 ? starts[i] + dim : starts[i];
          let b = ends[i] < 0 ? ends[i] + dim : ends[i];
          a = Math.max(0, Math.min(dim, a));
          b = Math.max(0, Math.min(dim, b));
          axStart[ax] = a;
          axStep[ax] = st;
          outDims[ax] = st > 0 ? Math.max(0, Math.ceil((b - a) / st)) : Math.max(0, Math.ceil((a - b) / -st));
        }
        const total = outDims.reduce((p, d) => p * d, 1);
        const out = new Float32Array(total);
        const inStrides = computeStrides(x.dims);
        const outStrides = computeStrides(outDims);
        for (let oIdx = 0; oIdx < total; oIdx += 1) {
          let rem = oIdx;
          let iIdx = 0;
          for (let d = 0; d < rank; d += 1) {
            const coord = Math.floor(rem / outStrides[d]);
            rem -= coord * outStrides[d];
            iIdx += (axStart[d] + coord * axStep[d]) * inStrides[d];
          }
          out[oIdx] = x.data[iIdx];
        }
        env.set(outName, { data: out, dims: outDims });
        continue;
      }

      if (node.opType === "Split") {
        const x = env.get(node.inputs[0]);
        let axis = attrs.has("axis") ? attrs.get("axis").i : 0;
        if (axis < 0) axis += x.dims.length;
        const splitSizes = attrs.has("split")
          ? attrs.get("split").ints
          : node.inputs[1] && ints.has(node.inputs[1])
            ? ints.get(node.inputs[1])
            : null;
        const nOut = node.outputs.length;
        const outer = x.dims.slice(0, axis).reduce((p, d) => p * d, 1);
        const inner = x.dims.slice(axis + 1).reduce((p, d) => p * d, 1);
        const totalAxis = x.dims[axis];
        let cursor = 0;
        for (let oi = 0; oi < nOut; oi += 1) {
          const sz = splitSizes ? splitSizes[oi] : Math.floor(totalAxis / nOut);
          const outDims = [...x.dims];
          outDims[axis] = sz;
          const out = new Float32Array(outer * sz * inner);
          for (let o = 0; o < outer; o += 1) {
            const srcBase = (o * totalAxis + cursor) * inner;
            const dstBase = o * sz * inner;
            out.set(x.data.subarray(srcBase, srcBase + sz * inner), dstBase);
          }
          if (node.outputs[oi]) env.set(node.outputs[oi], { data: out, dims: outDims });
          cursor += sz;
        }
        continue;
      }

      if (node.opType === "Gather") {
        const data = env.get(node.inputs[0]);
        const idxTensor = env.get(node.inputs[1]);
        const idxInts = ints.get(node.inputs[1]) || Array.from(idxTensor.data, (v) => Math.trunc(v));
        let axis = attrs.has("axis") ? attrs.get("axis").i : 0;
        if (axis < 0) axis += data.dims.length;
        const outer = data.dims.slice(0, axis).reduce((p, d) => p * d, 1);
        const inner = data.dims.slice(axis + 1).reduce((p, d) => p * d, 1);
        const axisDim = data.dims[axis];
        const outDims = [...data.dims.slice(0, axis), ...idxTensor.dims, ...data.dims.slice(axis + 1)];
        const out = new Float32Array(Math.max(1, outDims.reduce((p, d) => p * d, 1)));
        const nIdx = idxInts.length;
        for (let o = 0; o < outer; o += 1) {
          for (let ii = 0; ii < nIdx; ii += 1) {
            let pick = idxInts[ii];
            if (pick < 0) pick += axisDim;
            pick = Math.max(0, Math.min(axisDim - 1, pick));
            const srcBase = (o * axisDim + pick) * inner;
            const dstBase = (o * nIdx + ii) * inner;
            out.set(data.data.subarray(srcBase, srcBase + inner), dstBase);
          }
        }
        env.set(outName, { data: out, dims: outDims });
        continue;
      }

      if (node.opType === "GRU") {
        // ONNX GRU: X [seq, batch, in], W [dir, 3H, in], R [dir, 3H, H], B [dir, 6H], seq_lens, initial_h [dir, batch, H]
        // Gate order in ONNX GRU: z (update), r (reset), h (hidden)
        const X = env.get(node.inputs[0]);
        const W = env.get(node.inputs[1]);
        const R = env.get(node.inputs[2]);
        const B = node.inputs[3] ? env.get(node.inputs[3]) : null;
        const initH = node.inputs[5] ? env.get(node.inputs[5]) : null;
        const linearBeforeReset = attrs.has("linear_before_reset") ? attrs.get("linear_before_reset").i : 0;
        const seqLen = X.dims[0];
        const batch = X.dims[1];
        const inSize = X.dims[2];
        const numDirs = W.dims[0];
        const H = Math.floor(W.dims[1] / 3);
        const Y = new Float32Array(seqLen * numDirs * batch * H);
        const Yh = new Float32Array(numDirs * batch * H);
        const hCur = new Float32Array(H);
        const zGate = new Float32Array(H);
        const rGate = new Float32Array(H);
        const rhBuf = new Float32Array(H);

        for (let dir = 0; dir < numDirs; dir += 1) {
          const wDirOff = dir * 3 * H * inSize;
          const rDirOff = dir * 3 * H * H;
          const bDirOff = dir * 6 * H;
          for (let b = 0; b < batch; b += 1) {
            if (initH) {
              const base = (dir * batch + b) * H;
              hCur.set(initH.data.subarray(base, base + H));
            } else {
              hCur.fill(0);
            }
            for (let sIdx = 0; sIdx < seqLen; sIdx += 1) {
              const t = dir === 1 ? seqLen - 1 - sIdx : sIdx;
              const xBase = (t * batch + b) * inSize;
              // z and r gates
              for (let h = 0; h < H; h += 1) {
                let vz = B ? B.data[bDirOff + h] + B.data[bDirOff + 3 * H + h] : 0;
                let vr = B ? B.data[bDirOff + H + h] + B.data[bDirOff + 4 * H + h] : 0;
                const wzOff = wDirOff + h * inSize;
                const wrOff = wDirOff + (H + h) * inSize;
                for (let k = 0; k < inSize; k += 1) {
                  const xv = X.data[xBase + k];
                  vz += W.data[wzOff + k] * xv;
                  vr += W.data[wrOff + k] * xv;
                }
                const rzOff = rDirOff + h * H;
                const rrOff = rDirOff + (H + h) * H;
                for (let k = 0; k < H; k += 1) {
                  const hv = hCur[k];
                  vz += R.data[rzOff + k] * hv;
                  vr += R.data[rrOff + k] * hv;
                }
                zGate[h] = sigmoidScalar(vz);
                rGate[h] = sigmoidScalar(vr);
              }
              // candidate hidden h_tilde
              for (let h = 0; h < H; h += 1) {
                let wx = B ? B.data[bDirOff + 2 * H + h] : 0;
                const whOff = wDirOff + (2 * H + h) * inSize;
                for (let k = 0; k < inSize; k += 1) wx += W.data[whOff + k] * X.data[xBase + k];
                const rhOff = rDirOff + (2 * H + h) * H;
                let rec = 0;
                if (linearBeforeReset) {
                  let rLin = B ? B.data[bDirOff + 5 * H + h] : 0;
                  for (let k = 0; k < H; k += 1) rLin += R.data[rhOff + k] * hCur[k];
                  rec = rGate[h] * rLin;
                } else {
                  let rLin = B ? B.data[bDirOff + 5 * H + h] : 0;
                  for (let k = 0; k < H; k += 1) rLin += R.data[rhOff + k] * (rGate[k] * hCur[k]);
                  rec = rLin;
                }
                const hCand = Math.tanh(wx + rec);
                rhBuf[h] = (1 - zGate[h]) * hCand + zGate[h] * hCur[h];
              }
              hCur.set(rhBuf);
              const yBase = ((t * numDirs + dir) * batch + b) * H;
              Y.set(hCur, yBase);
            }
            Yh.set(hCur, (dir * batch + b) * H);
          }
        }
        if (node.outputs[0]) env.set(node.outputs[0], { data: Y, dims: [seqLen, numDirs, batch, H] });
        if (node.outputs[1]) env.set(node.outputs[1], { data: Yh, dims: [numDirs, batch, H] });
        continue;
      }

      if (node.opType === "LSTM") {
        // ONNX LSTM: X [seq, batch, in], W [dir, 4H, in], R [dir, 4H, H], B [dir, 8H], seq_lens, initial_h, initial_c
        // Gate order in ONNX LSTM: i (input), o (output), f (forget), c (cell)
        const X = env.get(node.inputs[0]);
        const W = env.get(node.inputs[1]);
        const R = env.get(node.inputs[2]);
        const B = node.inputs[3] ? env.get(node.inputs[3]) : null;
        const initH = node.inputs[5] ? env.get(node.inputs[5]) : null;
        const initC = node.inputs[6] ? env.get(node.inputs[6]) : null;
        const seqLen = X.dims[0];
        const batch = X.dims[1];
        const inSize = X.dims[2];
        const numDirs = W.dims[0];
        const H = Math.floor(W.dims[1] / 4);
        const Y = new Float32Array(seqLen * numDirs * batch * H);
        const Yh = new Float32Array(numDirs * batch * H);
        const Yc = new Float32Array(numDirs * batch * H);
        const hCur = new Float32Array(H);
        const cCur = new Float32Array(H);
        const nextH = new Float32Array(H);

        for (let dir = 0; dir < numDirs; dir += 1) {
          const wDirOff = dir * 4 * H * inSize;
          const rDirOff = dir * 4 * H * H;
          const bDirOff = dir * 8 * H;
          for (let b = 0; b < batch; b += 1) {
            if (initH) {
              const base = (dir * batch + b) * H;
              hCur.set(initH.data.subarray(base, base + H));
            } else {
              hCur.fill(0);
            }
            if (initC) {
              const base = (dir * batch + b) * H;
              cCur.set(initC.data.subarray(base, base + H));
            } else {
              cCur.fill(0);
            }
            for (let sIdx = 0; sIdx < seqLen; sIdx += 1) {
              const t = dir === 1 ? seqLen - 1 - sIdx : sIdx;
              const xBase = (t * batch + b) * inSize;
              for (let h = 0; h < H; h += 1) {
                let vi = B ? B.data[bDirOff + h] + B.data[bDirOff + 4 * H + h] : 0;
                let vo = B ? B.data[bDirOff + H + h] + B.data[bDirOff + 5 * H + h] : 0;
                let vf = B ? B.data[bDirOff + 2 * H + h] + B.data[bDirOff + 6 * H + h] : 0;
                let vc = B ? B.data[bDirOff + 3 * H + h] + B.data[bDirOff + 7 * H + h] : 0;
                const wiOff = wDirOff + h * inSize;
                const woOff = wDirOff + (H + h) * inSize;
                const wfOff = wDirOff + (2 * H + h) * inSize;
                const wcOff = wDirOff + (3 * H + h) * inSize;
                for (let k = 0; k < inSize; k += 1) {
                  const xv = X.data[xBase + k];
                  vi += W.data[wiOff + k] * xv;
                  vo += W.data[woOff + k] * xv;
                  vf += W.data[wfOff + k] * xv;
                  vc += W.data[wcOff + k] * xv;
                }
                const riOff = rDirOff + h * H;
                const roOff = rDirOff + (H + h) * H;
                const rfOff = rDirOff + (2 * H + h) * H;
                const rcOff = rDirOff + (3 * H + h) * H;
                for (let k = 0; k < H; k += 1) {
                  const hv = hCur[k];
                  vi += R.data[riOff + k] * hv;
                  vo += R.data[roOff + k] * hv;
                  vf += R.data[rfOff + k] * hv;
                  vc += R.data[rcOff + k] * hv;
                }
                const ig = sigmoidScalar(vi);
                const og = sigmoidScalar(vo);
                const fg = sigmoidScalar(vf);
                const cg = Math.tanh(vc);
                const newC = fg * cCur[h] + ig * cg;
                cCur[h] = newC;
                nextH[h] = og * Math.tanh(newC);
              }
              hCur.set(nextH);
              const yBase = ((t * numDirs + dir) * batch + b) * H;
              Y.set(hCur, yBase);
            }
            Yh.set(hCur, (dir * batch + b) * H);
            Yc.set(cCur, (dir * batch + b) * H);
          }
        }
        if (node.outputs[0]) env.set(node.outputs[0], { data: Y, dims: [seqLen, numDirs, batch, H] });
        if (node.outputs[1]) env.set(node.outputs[1], { data: Yh, dims: [numDirs, batch, H] });
        if (node.outputs[2]) env.set(node.outputs[2], { data: Yc, dims: [numDirs, batch, H] });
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

    const outputsMap = {};
    for (const o of io.outputs) {
      const t = env.get(o.name);
      if (t) {
        outputsMap[o.name] = float32ToNativeTypedArray(t.data, o.elemType);
      }
    }

    if (io.mode === "precompute") {
      return {
        logits: null,
        hiddenState: null,
        hiddenStates: null,
        outputs: outputsMap,
      };
    }

    const logitsTensor = primaryOutput ? env.get(primaryOutput.name) : null;
    let hiddenStates = null;
    if (io.statePairs.length > 0) {
      hiddenStates = {};
      for (const pair of io.statePairs) {
        if (!pair.outName) continue;
        const hOut = env.get(pair.outName);
        if (hOut) {
          hiddenStates[pair.inName] = float32ToNativeTypedArray(hOut.data, pair.elemType);
        }
      }
    }
    const firstHidden =
      io.statePairs.length > 0 && hiddenStates ? hiddenStates[io.statePairs[0].inName] || null : null;

    return {
      logits: logitsTensor ? logitsTensor.data : new Float32Array(7),
      hiddenState: firstHidden,
      hiddenStates,
      outputs: outputsMap,
    };
  }

  return {
    supported: true,
    unsupportedOps: [],
    io,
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
 * Useful for testing exact Conv2d MAC accounting (including >150M MACs with tiny disk size).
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

function encodeValueInfoTyped(name, dims, elemType = 1) {
  const shapeW = new ProtoWriter();
  for (const d of dims) {
    const dimW = new ProtoWriter();
    if (typeof d === "string") {
      dimW.writeStringField(2, d);
    } else {
      dimW.writeInt64Field(1, d);
    }
    shapeW.writeBytesField(1, dimW.finish());
  }
  const tensorTypeW = new ProtoWriter();
  tensorTypeW.writeInt64Field(1, elemType);
  tensorTypeW.writeBytesField(2, shapeW.finish());

  const typeW = new ProtoWriter();
  typeW.writeBytesField(1, tensorTypeW.finish());

  const viW = new ProtoWriter();
  viW.writeStringField(1, name);
  viW.writeBytesField(2, typeW.finish());
  return viW.finish();
}

function encodeTypedTensorProto(name, dims, elemType, values) {
  const w = new ProtoWriter();
  for (const d of dims) w.writeInt64Field(1, d);
  w.writeInt64Field(2, elemType);
  w.writeStringField(8, name);
  if (elemType === 7) {
    // INT64
    const arr = values instanceof BigInt64Array ? values : BigInt64Array.from(values, (v) => BigInt(Math.trunc(Number(v))));
    const raw = new Uint8Array(arr.length * 8);
    const dv = new DataView(raw.buffer);
    for (let i = 0; i < arr.length; i += 1) dv.setBigInt64(i * 8, arr[i], true);
    w.writeBytesField(9, raw);
  } else if (elemType === 6) {
    // INT32
    const arr = values instanceof Int32Array ? values : Int32Array.from(values, (v) => Math.trunc(Number(v)));
    const raw = new Uint8Array(arr.length * 4);
    const dv = new DataView(raw.buffer);
    for (let i = 0; i < arr.length; i += 1) dv.setInt32(i * 4, arr[i], true);
    w.writeBytesField(9, raw);
  } else if (elemType === 2) {
    // UINT8
    const arr = values instanceof Uint8Array ? values : Uint8Array.from(values, (v) => Math.trunc(Number(v)) & 0xff);
    w.writeBytesField(9, arr);
  } else if (elemType === 10) {
    // FLOAT16
    const arr = values instanceof Uint16Array
      ? values
      : Uint16Array.from(values, (v) => float32ToFloat16Bits(Number(v)));
    const raw = new Uint8Array(arr.length * 2);
    const dv = new DataView(raw.buffer);
    for (let i = 0; i < arr.length; i += 1) dv.setUint16(i * 2, arr[i], true);
    w.writeBytesField(9, raw);
  } else {
    const f32 = values instanceof Float32Array ? values : Float32Array.from(values);
    const raw = new Uint8Array(f32.length * 4);
    const dv = new DataView(raw.buffer);
    for (let i = 0; i < f32.length; i += 1) dv.setFloat32(i * 4, f32[i], true);
    w.writeBytesField(9, raw);
  }
  return w.finish();
}

function encodeFloatAttr(name, value) {
  const w = new ProtoWriter();
  w.writeStringField(1, name);
  w.writeFloatField(2, value);
  w.writeInt64Field(20, 1); // FLOAT
  return w.finish();
}

function encodeStringAttr(name, value) {
  const w = new ProtoWriter();
  w.writeStringField(1, name);
  w.writeStringField(4, value);
  w.writeInt64Field(20, 3); // STRING
  return w.finish();
}

/**
 * Build an arbitrary spec-compliant ONNX binary graph for testing multi-input,
 * native dtypes, GRU/LSTM, GroupNorm, Conv2d, and precompute.onnx pipelines.
 */
export function buildCustomOnnxModel({
  graphName = "rekart_custom_graph",
  opset = 17,
  irVersion = 9,
  inputs = [],
  outputs = [],
  initializers = [],
  nodes = [],
} = {}) {
  const graphW = new ProtoWriter();
  for (const n of nodes) {
    const encodedAttrs = [];
    for (const a of n.attributes || []) {
      if (a.type === "int") encodedAttrs.push(encodeIntAttr(a.name, a.value));
      else if (a.type === "ints") encodedAttrs.push(encodeIntsAttr(a.name, a.value));
      else if (a.type === "float") encodedAttrs.push(encodeFloatAttr(a.name, a.value));
      else if (a.type === "string") encodedAttrs.push(encodeStringAttr(a.name, a.value));
    }
    graphW.writeBytesField(
      1,
      encodeNodeProto({
        name: n.name || n.opType,
        opType: n.opType,
        domain: n.domain || "",
        inputs: n.inputs || [],
        outputs: n.outputs || [],
        attributes: encodedAttrs,
      })
    );
  }
  graphW.writeStringField(2, graphName);
  for (const init of initializers) {
    graphW.writeBytesField(
      5,
      encodeTypedTensorProto(init.name, init.dims, init.elemType || 1, init.values)
    );
  }
  for (const inp of inputs) {
    graphW.writeBytesField(11, encodeValueInfoTyped(inp.name, inp.dims, inp.elemType || 1));
  }
  for (const out of outputs) {
    graphW.writeBytesField(12, encodeValueInfoTyped(out.name, out.dims, out.elemType || 1));
  }

  const modelW = new ProtoWriter();
  modelW.writeInt64Field(1, irVersion);
  modelW.writeStringField(2, "rekart-arena-test");
  modelW.writeStringField(3, "2.0.0");
  modelW.writeBytesField(7, graphW.finish());
  modelW.writeBytesField(8, encodeOpsetImport("", opset));
  return modelW.finish();
}
