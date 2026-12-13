#!/usr/bin/env node
/**
 * ReKart Arena — Lossless `.ksvx` (`KXB1` Binary <-> UTF-8 JSON) Pack/Unpack & Verifier CLI.
 *
 * Usage:
 *   # Pack JSON .ksvx into 0-ULP bit-exact KXB1 binary .ksvx (with optional round-trip verify):
 *   node arena/verify-physics/ksvx-pack.mjs --in ./race.ksvx --out ./race.bin.ksvx --verify
 *
 *   # Unpack KXB1 binary .ksvx back to canonical UTF-8 JSON:
 *   node arena/verify-physics/ksvx-pack.mjs --unpack --in ./race.bin.ksvx --out ./race.json.ksvx [--pretty]
 *
 *   # Inspect any .ksvx (auto-detects KXB1 binary vs UTF-8 JSON):
 *   node arena/verify-physics/ksvx-pack.mjs --info --in ./race.ksvx
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  decodeKsvxBinary,
  encodeKsvxBinary,
  isKsvxBinary,
  parseKsvxBytes,
  serializeKsvxDoc,
  summarizeKsvxDoc,
} from "./ksvx-codec.mjs";

export function verifyExactKsvxDocParity(a, b) {
  if (!a || !b || !Array.isArray(a.cars) || !Array.isArray(b.cars) || a.cars.length !== b.cars.length) {
    return { ok: false, reason: "car count mismatch" };
  }
  for (let c = 0; c < a.cars.length; c += 1) {
    const fa = a.cars[c].frames;
    const fb = b.cars[c].frames;
    if (!Array.isArray(fa) || !Array.isArray(fb) || fa.length !== fb.length) {
      return { ok: false, reason: `car[${c}] frame count mismatch` };
    }
    for (let i = 0; i < fa.length; i += 1) {
      const ra = fa[i];
      const rb = fb[i];
      for (let k = 0; k < 24; k += 1) {
        if (ra[k] !== rb[k]) {
          return {
            ok: false,
            reason: `car[${c}].frames[${i}][${k}] mismatch: ${ra[k]} != ${rb[k]}`,
          };
        }
      }
    }
    if (a.cars[c].meta?.webFrames || b.cars[c].meta?.webFrames) {
      const wa = a.cars[c].meta?.webFrames || [];
      const wb = b.cars[c].meta?.webFrames || [];
      if (wa.length !== wb.length) return { ok: false, reason: `car[${c}].meta.webFrames length mismatch` };
      for (let i = 0; i < wa.length; i += 1) {
        for (let k = 0; k < 3; k += 1) {
          if (wa[i][k] !== wb[i][k]) {
            return { ok: false, reason: `car[${c}].meta.webFrames[${i}][${k}] mismatch` };
          }
        }
      }
    }
    if (a.cars[c].frameEvents || b.cars[c].frameEvents) {
      if (JSON.stringify(a.cars[c].frameEvents || null) !== JSON.stringify(b.cars[c].frameEvents || null)) {
        return { ok: false, reason: `car[${c}].frameEvents mismatch` };
      }
    }
    if (a.cars[c].inputLog || b.cars[c].inputLog) {
      if (JSON.stringify(a.cars[c].inputLog || null) !== JSON.stringify(b.cars[c].inputLog || null)) {
        return { ok: false, reason: `car[${c}].inputLog mismatch` };
      }
    }
  }
  return { ok: true, reason: "" };
}

export function packKsvxFile({
  inPath,
  outPath = null,
  unpack = false,
  pretty = false,
  compress = true,
  level = 6,
  verify = false,
} = {}) {
  const absIn = path.resolve(inPath);
  const rawBytes = fs.readFileSync(absIn);
  const parsed = parseKsvxBytes(rawBytes);
  if (!parsed.ok || !parsed.doc) {
    throw new Error(`Invalid .ksvx input ${absIn}: ${(parsed.errors || ["parse failed"]).join("; ")}`);
  }
  const doc = parsed.doc;
  const summary = summarizeKsvxDoc(doc);

  let outBytes;
  let outEncoding;
  if (unpack) {
    outEncoding = "json";
    outBytes = Buffer.from(serializeKsvxDoc(doc, { pretty: Boolean(pretty) }), "utf8");
  } else {
    outEncoding = "kxb1";
    outBytes = Buffer.from(encodeKsvxBinary(doc, { compress, level }));
  }

  let verified = false;
  if (verify) {
    const rt = parseKsvxBytes(outBytes);
    if (!rt.ok || !rt.doc) {
      throw new Error(`Verification decode failed: ${(rt.errors || []).join("; ")}`);
    }
    const parity = verifyExactKsvxDocParity(doc, rt.doc);
    if (!parity.ok) {
      throw new Error(`Verification 0-ULP parity failed: ${parity.reason}`);
    }
    verified = true;
  }

  let absOut = null;
  if (outPath) {
    absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    const tmpOut = `${absOut}.tmp.${process.pid}`;
    fs.writeFileSync(tmpOut, outBytes);
    fs.renameSync(tmpOut, absOut);
  }

  return {
    ok: true,
    inPath: absIn,
    outPath: absOut,
    inEncoding: parsed.encoding,
    outEncoding,
    inBytes: rawBytes.byteLength,
    outBytes: outBytes.byteLength,
    ratio: rawBytes.byteLength > 0 ? Number((rawBytes.byteLength / Math.max(1, outBytes.byteLength)).toFixed(2)) : 1,
    verified,
    summary,
  };
}

function parseCliArgs(argv) {
  const opts = {
    inPath: "",
    outPath: "",
    unpack: false,
    info: false,
    pretty: false,
    noCompress: false,
    level: 6,
    verify: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === "--in" || a === "-i") && argv[i + 1]) opts.inPath = argv[++i];
    else if ((a === "--out" || a === "-o") && argv[i + 1]) opts.outPath = argv[++i];
    else if (a === "--unpack" || a === "--json-out") opts.unpack = true;
    else if (a === "--info") opts.info = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--no-compress") opts.noCompress = true;
    else if (a === "--level" && argv[i + 1]) opts.level = Number.parseInt(argv[++i], 10);
    else if (a === "--verify") opts.verify = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (!a.startsWith("-") && !opts.inPath) opts.inPath = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.inPath) {
    console.log(
      [
        "ReKart Arena — Lossless .ksvx (KXB1 Binary <-> UTF-8 JSON) Pack/Unpack CLI",
        "",
        "Usage:",
        "  node arena/verify-physics/ksvx-pack.mjs --in <in.ksvx> --out <out.ksvx> [--verify] [--level 6]",
        "  node arena/verify-physics/ksvx-pack.mjs --unpack --in <in.ksvx> --out <out.ksvx> [--pretty] [--verify]",
        "  node arena/verify-physics/ksvx-pack.mjs --info --in <file.ksvx> [--json]",
        "",
        "Options:",
        "  --in, -i <path>   Input .ksvx file (auto-detects KXB1 binary vs UTF-8 JSON)",
        "  --out, -o <path>  Output .ksvx path (required unless --info)",
        "  --unpack          Output canonical UTF-8 JSON instead of KXB1 binary",
        "  --pretty          Pretty-print JSON when --unpack is set",
        "  --level <0..9>    Raw deflate compression level for KXB1 struct stream (default: 6)",
        "  --no-compress     Write uncompressed KXB1 binary (flags=0)",
        "  --verify          Decode output and assert strict 0-ULP bit-exact parity",
        "  --info            Inspect container format, header, and trajectory summary",
        "  --json            Emit machine-readable JSON output",
      ].join("\n"),
    );
    process.exit(opts.help ? 0 : 1);
  }

  if (opts.info) {
    const absIn = path.resolve(opts.inPath);
    const raw = fs.readFileSync(absIn);
    const isBin = isKsvxBinary(raw);
    const parsed = isBin ? decodeKsvxBinary(raw) : parseKsvxBytes(raw);
    if (!parsed.ok || !parsed.doc) {
      throw new Error(`Invalid .ksvx file: ${(parsed.errors || []).join("; ")}`);
    }
    const report = {
      ok: true,
      path: absIn,
      encoding: isBin ? "kxb1" : "json",
      bytes: raw.byteLength,
      ...(isBin && parsed.meta ? { container: parsed.meta } : {}),
      summary: summarizeKsvxDoc(parsed.doc),
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const s = report.summary;
      console.log(
        `KSVX ${report.encoding.toUpperCase()} | ${s.schema} | track=${s.trackId} | cars=${s.carCount} | frames=${s.totalFrames} | rate=${s.sampleRateHz || s.effectiveSampleRateHz}Hz | ${(report.bytes / 1024).toFixed(1)} KB (${(report.bytes / Math.max(1, s.totalFrames)).toFixed(2)} B/f)`,
      );
    }
    return;
  }

  if (!opts.outPath) {
    throw new Error("--out <path> is required (or pass --info to inspect)");
  }
  const res = packKsvxFile({
    inPath: opts.inPath,
    outPath: opts.outPath,
    unpack: opts.unpack,
    pretty: opts.pretty,
    compress: !opts.noCompress,
    level: opts.level,
    verify: opts.verify,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    console.log(
      `${opts.unpack ? "UNPACK" : "PACK"} ${res.inEncoding}->${res.outEncoding}: ${(res.inBytes / 1024).toFixed(1)} KB -> ${(res.outBytes / 1024).toFixed(1)} KB (${res.ratio}x, ${(res.outBytes / Math.max(1, res.summary.totalFrames)).toFixed(2)} B/f)${res.verified ? " [VERIFIED 0-ULP]" : ""}`,
    );
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
