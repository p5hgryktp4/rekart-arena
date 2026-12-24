import {
  HEX_64_RX,
  MAX_PACKAGE_BYTES,
  R2_PRESIGNED_TTL_SECONDS,
} from "../config/constants.mjs";

export const textEncoder = new TextEncoder();

export function constantTimeStrEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(String(message)));
  return bytesToHex(new Uint8Array(sig));
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    bin += String.fromCharCode(...arr.subarray(i, i + step));
  }
  return btoa(bin);
}

export async function sha256Hex(input) {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

export function hexToBytes(hex) {
  const clean = String(hex || "").trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function hmacSha256Raw(keyBytes, message) {
  const rawKey = typeof keyBytes === "string" ? textEncoder.encode(keyBytes) : keyBytes;
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = typeof message === "string" ? textEncoder.encode(message) : message;
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(sig);
}

// Pure-JS FIPS 180-4 incremental SHA-256 (O(1) RAM, zero Node imports — fallback when crypto.DigestStream is absent)
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return new Uint8Array(chunk);
}

export function createStreamingSha256() {
  if (typeof crypto !== "undefined" && typeof crypto.DigestStream === "function") {
    const stream = new crypto.DigestStream("SHA-256");
    // Prevent unhandled rejection in workerd if stream is aborted before digest is awaited
    stream.digest.catch(() => {});
    const writer = stream.getWriter();
    let finalized = false;
    return {
      async update(chunk) {
        if (finalized) throw new Error("Streaming SHA-256 already finalized");
        if (!chunk) return;
        const view = toUint8Array(chunk);
        if (view.byteLength > 0) {
          await writer.write(view);
        }
      },
      async abort() {
        if (finalized) return;
        finalized = true;
        await writer.abort().catch(() => {});
      },
      async digestHex() {
        if (finalized) throw new Error("Streaming SHA-256 already finalized");
        finalized = true;
        await writer.close();
        const buf = await stream.digest;
        return bytesToHex(new Uint8Array(buf));
      },
    };
  }

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const block = new Uint8Array(64);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;
  let finalized = false;

  function compress(buf, off) {
    for (let i = 0; i < 16; i += 1) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const v0 = w[i - 15];
      const s0 = ((v0 >>> 7) | (v0 << 25)) ^ ((v0 >>> 18) | (v0 << 14)) ^ (v0 >>> 3);
      const v1 = w[i - 2];
      const s1 = ((v1 >>> 17) | (v1 << 15)) ^ ((v1 >>> 19) | (v1 << 13)) ^ (v1 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return {
    async update(chunk) {
      if (finalized) throw new Error("Streaming SHA-256 already finalized");
      if (!chunk) return;
      const data = toUint8Array(chunk);
      let off = 0;
      const len = data.byteLength;
      totalBytes += len;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, len);
        block.set(data.subarray(0, take), blockLen);
        blockLen += take;
        off += take;
        if (blockLen === 64) {
          compress(block, 0);
          blockLen = 0;
        }
      }
      while (off + 64 <= len) {
        compress(data, off);
        off += 64;
      }
      if (off < len) {
        block.set(data.subarray(off), 0);
        blockLen = len - off;
      }
    },
    async abort() {
      finalized = true;
    },
    async digestHex() {
      if (finalized) throw new Error("Streaming SHA-256 already finalized");
      finalized = true;
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        block.fill(0, blockLen, 64);
        compress(block, 0);
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);
      const bitLenHi = Math.floor(totalBytes / 0x20000000) >>> 0;
      const bitLenLo = (totalBytes * 8) >>> 0;
      const dv = new DataView(block.buffer, block.byteOffset, 64);
      dv.setUint32(56, bitLenHi, false);
      dv.setUint32(60, bitLenLo, false);
      compress(block, 0);
      const out = new Uint8Array(32);
      const odv = new DataView(out.buffer);
      odv.setUint32(0, h0, false);
      odv.setUint32(4, h1, false);
      odv.setUint32(8, h2, false);
      odv.setUint32(12, h3, false);
      odv.setUint32(16, h4, false);
      odv.setUint32(20, h5, false);
      odv.setUint32(24, h6, false);
      odv.setUint32(28, h7, false);
      return bytesToHex(out);
    },
  };
}

export async function hashReadableStreamSha256Hex(readable) {
  if (typeof crypto !== "undefined" && typeof crypto.DigestStream === "function") {
    const digestStream = new crypto.DigestStream("SHA-256");
    digestStream.digest.catch(() => {});
    await readable.pipeTo(digestStream);
    return bytesToHex(new Uint8Array(await digestStream.digest));
  }
  const hasher = createStreamingSha256();
  const reader = readable.getReader();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) await hasher.update(value);
    }
    completed = true;
    return await hasher.digestHex();
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
      await hasher.abort().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function encodeS3PathSegments(keyPath) {
  return String(keyPath || "")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => rfc3986Encode(seg))
    .join("/");
}

/**
 * Pure WebCrypto AWS Signature Version 4 presigned PUT URL signer for Cloudflare R2 S3 API.
 * Signs `content-length`, `content-type`, `host`, and `x-amz-checksum-sha256` (so R2 enforces
 * exact byte length <= 64 MiB and exact ciphertext SHA-256 during ingress with ZERO Worker RAM/CPU).
 */
export async function createR2PresignedPutUrl({
  accountId,
  bucketName,
  objectKey,
  accessKeyId,
  secretAccessKey,
  contentLength,
  sha256HexDigest,
  contentType = "application/octet-stream",
  expiresSec = R2_PRESIGNED_TTL_SECONDS,
  nowMs = Date.now(),
  s3Endpoint = "",
}) {
  const cleanAccount = String(accountId || "").trim();
  const cleanEndpoint = String(s3Endpoint || "").trim().replace(/\/+$/, "");
  const cleanBucket = String(bucketName || "").trim();
  const cleanKey = String(objectKey || "").replace(/^\/+/, "");
  const cleanAccess = String(accessKeyId || "").trim();
  const cleanSecret = String(secretAccessKey || "").trim();
  const cleanSha = String(sha256HexDigest || "").trim().toLowerCase();
  const exactLen = typeof contentLength === "number" ? contentLength : Number.NaN;
  if (
    (!cleanAccount && !cleanEndpoint) ||
    !cleanBucket ||
    !cleanKey ||
    !cleanAccess ||
    !cleanSecret ||
    !HEX_64_RX.test(cleanSha) ||
    !Number.isSafeInteger(exactLen) ||
    exactLen <= 0 ||
    exactLen > MAX_PACKAGE_BYTES
  ) {
    throw new Error("Invalid parameters for R2 presigned PUT URL");
  }
  const rawExp = Number(expiresSec);
  const clampedExpiresSec = Number.isFinite(rawExp)
    ? Math.max(60, Math.min(3600, Math.trunc(rawExp)))
    : R2_PRESIGNED_TTL_SECONDS;

  const endpointRaw = cleanEndpoint || `https://${cleanAccount}.r2.cloudflarestorage.com`;
  const parsedOrigin = new URL(endpointRaw);
  const host = parsedOrigin.host;
  const canonicalUri = `/${encodeS3PathSegments(cleanBucket)}/${encodeS3PathSegments(cleanKey)}`;
  const sha256B64 = bytesToBase64(hexToBytes(cleanSha));

  const d = new Date(nowMs);
  const dateStamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(
    d.getUTCDate()
  ).padStart(2, "0")}`;
  const amzDate = `${dateStamp}T${String(d.getUTCHours()).padStart(2, "0")}${String(
    d.getUTCMinutes()
  ).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}Z`;
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeaders = "content-length;content-type;host;x-amz-checksum-sha256";

  const queryPairs = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cleanAccess}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(clampedExpiresSec)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join("&");

  const canonicalHeaders =
    `content-length:${exactLen}\n` +
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-checksum-sha256:${sha256B64}\n`;

  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256Raw(`AWS4${cleanSecret}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, "aws4_request");
  const sigHex = bytesToHex(await hmacSha256Raw(kSigning, stringToSign));

  return {
    putUrl: `${parsedOrigin.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sigHex}`,
    putHeaders: {
      "Content-Type": contentType,
      "Content-Length": String(exactLen),
      "x-amz-checksum-sha256": sha256B64,
    },
    expiresAt: new Date(nowMs + clampedExpiresSec * 1000).toISOString(),
    amzDate,
    signedHeaders,
  };
}

export function isRawZipMagicBytes(bytes) {
  return (
    bytes &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export function randomHex(byteLen = 16) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function constantTimeHexEqual(a, b) {
  const sa = String(a || "").trim().toLowerCase();
  const sb = String(b || "").trim().toLowerCase();
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

export function base64UrlToBytes(b64url) {
  const clean = String(b64url || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  return base64ToBytes(clean + pad);
}
