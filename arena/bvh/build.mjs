#!/usr/bin/env node
/*
 * Reproducible Zig WASM SIMD128 builder for `WebClient/public/assets/arena_bvh.wasm`.
 *
 * Usage:
 *   node arena/bvh/build.mjs
 *   node arena/bvh/build.mjs --check-only
 */

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SRC_FILE = path.join(__dirname, "arena_bvh.c");
const OUT_FILE = path.join(REPO_ROOT, "WebClient", "public", "assets", "arena_bvh.wasm");

const checkOnly = process.argv.includes("--check-only");
const zig = process.env.ZIG || "zig";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-bvh-"));
const tmpOut = path.join(tmpDir, "arena_bvh.wasm");

try {
  execFileSync(
    zig,
    [
      "cc",
      "-target",
      "wasm32-freestanding",
      "-msimd128",
      "-std=c11",
      "-O3",
      "-g0",
      "-ffp-contract=off",
      "-fno-fast-math",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-nostdlib",
      "-Wl,--no-entry",
      "-Wl,--export-dynamic",
      "-Wl,--strip-debug",
      "-Wl,--initial-memory=2097152",
      "-o",
      tmpOut,
      path.relative(__dirname, SRC_FILE),
    ],
    { cwd: __dirname, stdio: "inherit" }
  );

  const builtBytes = fs.readFileSync(tmpOut);
  const builtSha = crypto.createHash("sha256").update(builtBytes).digest("hex");

  if (checkOnly) {
    if (!fs.existsSync(OUT_FILE)) {
      console.error(`FAIL: missing ${OUT_FILE}`);
      process.exit(1);
    }
    const existingSha = crypto.createHash("sha256").update(fs.readFileSync(OUT_FILE)).digest("hex");
    if (existingSha !== builtSha) {
      console.error(`FAIL: arena_bvh.wasm SHA mismatch (built=${builtSha}, disk=${existingSha})`);
      process.exit(1);
    }
    console.log(`OK arena_bvh.wasm reproducible (${builtBytes.byteLength} B, sha256=${builtSha.slice(0, 16)}...)`);
  } else {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, builtBytes);
    console.log(`BUILT ${OUT_FILE} (${builtBytes.byteLength} B, sha256=${builtSha})`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
