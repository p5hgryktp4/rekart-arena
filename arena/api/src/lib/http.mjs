export function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, X-Arena-Nonce, X-Chunk-Sha256",
    "Access-Control-Expose-Headers":
      "Content-Range, Accept-Ranges, X-Package-Sha256, X-Envelope-Header-Base64, X-Ciphertext-Sha256, X-Storage-Backend, X-Submission-Id, X-Blob-Id",
    "Cache-Control": "no-store",
    ...extra,
  };
}

export function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2) + "\n", {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

export function safeDecodePathParam(raw) {
  try {
    return decodeURIComponent(String(raw || ""));
  } catch {
    return null;
  }
}

export async function kvReadJson(store, key) {
  if (!store) return null;
  const raw = await store.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function readBoundedBinaryBody(req, maxBytes) {
  const rawLen = req.headers.get("content-length");
  if (rawLen !== null && rawLen !== "") {
    const cl = Number(rawLen);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, overflow: true, bytes: null };
    }
  }
  if (!req.body) {
    const ab = await req.arrayBuffer();
    if (ab.byteLength > maxBytes) return { ok: false, overflow: true, bytes: null };
    return { ok: true, overflow: false, bytes: new Uint8Array(ab) };
  }
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, overflow: true, bytes: null };
      }
      chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  if (chunks.length === 0) return { ok: true, overflow: false, bytes: new Uint8Array(0) };
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return { ok: true, overflow: false, bytes: chunks[0] };
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { ok: true, overflow: false, bytes: out };
}

export async function readBoundedTextBody(req, maxBytes) {
  const res = await readBoundedBinaryBody(req, maxBytes);
  if (!res.ok) return { ok: false, overflow: res.overflow, text: "" };
  return { ok: true, overflow: false, text: new TextDecoder("utf-8").decode(res.bytes) };
}

export function parseSingleByteRangeHeader(rangeHdr, total) {
  const clean = String(rangeHdr || "").trim();
  if (!clean) return { kind: "none" };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(clean);
  if (!m || (m[1] === "" && m[2] === "")) return { kind: "none" };
  let start = m[1] === "" ? 0 : Number.parseInt(m[1], 10);
  let end = m[2] === "" ? total - 1 : Number.parseInt(m[2], 10);
  if (m[1] === "" && m[2] !== "") {
    const suffix = Number.parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "invalid" };
    start = Math.max(0, total - suffix);
    end = total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return { kind: "invalid" };
  }
  end = Math.min(total - 1, end);
  return { kind: "range", start, end, length: end - start + 1 };
}

export function buildRangedBinaryResponse(req, bytes, headers) {
  const total = bytes.byteLength;
  const parsed = parseSingleByteRangeHeader(req.headers.get("Range"), total);
  const baseHeaders = corsHeaders({
    "Accept-Ranges": "bytes",
    ...headers,
  });
  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }
  if (parsed.kind === "invalid") {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
    });
  }
  if (parsed.kind === "range") {
    const slice = bytes.subarray(parsed.start, parsed.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
        "Content-Length": String(slice.byteLength),
      },
    });
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(total),
    },
  });
}

/**
 * Zero-RAM R2 streaming response for GET/HEAD public replay assets (including HTTP 206 Range).
 * Never calls `.arrayBuffer()` on large MP4 objects, avoiding Cloudflare's 128 MiB isolate OOM limit.
 */
export async function buildStreamingR2MediaResponse(req, mediaR2, r2Key, headers, { ranged = false } = {}) {
  if (!mediaR2 || !r2Key) return null;
  const headObj = typeof mediaR2.head === "function" ? await mediaR2.head(r2Key) : null;
  if (!headObj) return null;
  const total = Math.max(0, Number(headObj.size) || 0);
  const baseHeaders = corsHeaders({
    ...(ranged ? { "Accept-Ranges": "bytes" } : {}),
    ...headers,
  });

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(total),
      },
    });
  }

  if (ranged) {
    const parsed = parseSingleByteRangeHeader(req.headers.get("Range"), total);
    if (parsed.kind === "invalid") {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
      });
    }
    if (parsed.kind === "range") {
      const obj = await mediaR2.get(r2Key, { range: { offset: parsed.start, length: parsed.length } });
      if (!obj || !obj.body) return null;
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
          "Content-Length": String(parsed.length),
        },
      });
    }
  }

  const obj = await mediaR2.get(r2Key);
  if (!obj || !obj.body) return null;
  return new Response(obj.body, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(total),
    },
  });
}
