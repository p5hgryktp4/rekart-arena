#!/usr/bin/env node
/*
 * ReKart Arena — Unit & Integration Tests for `export-rkpack`, `gpu-releases.json`,
 * and `gpu-install` (`fetch_gpu_runtime.mjs`).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  RKPK_FLAG_ARENA_IMMEDIATE_RELEASE,
  RKPK_HEADER_BYTES,
  RKPK_MAGIC,
  RKPK_VERSION,
  exportRkpackBatch,
} from "./export-rkpack.mjs";
import {
  checkGpuRuntime,
  detectPlatformId,
  installGpuRuntime,
  loadGpuReleaseManifest,
  sha256File,
  verifyWasmBinding,
} from "../starter-kit/04_gpu_vecenv/fetch_gpu_runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WASM_PATH = path.join(REPO_ROOT, "WebClient", "public", "assets", "rekart_phys.wasm");
const ENGINE_RELEASES_PATH = path.join(REPO_ROOT, "arena", "portal", "engine-releases.json");

function createTarGz(srcDir, files, outArchive) {
  execFileSync("tar", ["-czf", outArchive, "-C", srcDir, ...files], {
    stdio: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
}

function buildRawUstarArchive(entries, outArchive) {
  const chunks = [];
  for (const { name, typeflag = "0", data = Buffer.alloc(0), linkname = "" } of entries) {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = typeflag.charCodeAt(0);
    if (linkname) {
      hdr.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname)), "utf8");
    }
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(hdr);
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  fs.writeFileSync(outArchive, zlib.gzipSync(Buffer.concat(chunks)));
}

async function testGpuReleasesManifestAlignment() {
  const manifest = loadGpuReleaseManifest();
  const engineRel = JSON.parse(fs.readFileSync(ENGINE_RELEASES_PATH, "utf8"));
  const liveWasmSha = sha256File(WASM_PATH);
  assert.equal(manifest.schema, "rekart-gpu-releases/v1");
  assert.equal(manifest.arenaAbiVersion, 1);
  assert.match(manifest.wasmSha256, /^[0-9a-f]{64}$/);
  assert.equal(liveWasmSha, engineRel.current.wasmSha256);
  if (manifest.wasmSha256 === liveWasmSha) {
    const wasmSha = verifyWasmBinding(manifest, WASM_PATH);
    assert.equal(wasmSha, engineRel.current.wasmSha256);
  } else {
    // Staged local WASM upgrade awaiting next GPU runtime release tag: must fail-closed on mismatch.
    assert.throws(
      () => verifyWasmBinding(manifest, WASM_PATH),
      /wasmSha256 mismatch \(fail-closed\)/
    );
    const alignedSha = verifyWasmBinding({ ...manifest, wasmSha256: liveWasmSha }, WASM_PATH);
    assert.equal(alignedSha, engineRel.current.wasmSha256);
  }
  assert.ok(manifest.platforms["darwin-arm64-metal"]);
  assert.ok(manifest.platforms["linux-x86_64-cuda"]);
  const cudaArchs = manifest.platforms["linux-x86_64-cuda"].cudaArchitectures || [];
  for (const reqSm of ["sm_75", "sm_80", "sm_86", "sm_89", "sm_90", "sm_100", "sm_103", "sm_120"]) {
    assert.ok(cudaArchs.includes(reqSm), `gpu-releases.json linux-x86_64-cuda missing ${reqSm}`);
  }
  assert.equal(detectPlatformId("darwin", "arm64"), "darwin-arm64-metal");
  assert.equal(detectPlatformId("linux", "x64"), "linux-x86_64-cuda");
  assert.equal(detectPlatformId("win32", "x64"), null);
}

async function testExportRkpackDemo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-export-rkpack-"));
  try {
    const res = await exportRkpackBatch({
      demo: true,
      outDir: tmpDir,
      goldenFrames: 32,
    });
    assert.equal(res.ok, true);
    assert.equal(res.tracks.length, 1);
    const t = res.tracks[0];
    assert.equal(t.id, "arena_verify_track");
    assert.equal(t.kartId, "demo_kart");
    assert.equal(t.resetMode, "immediate");
    assert.equal(t.goldenFrames, 32);
    assert.ok(t.coursePoints >= 7);
    assert.ok(t.goldenMaxKmh > 10.0);
    assert.ok(fs.existsSync(t.outPath));
    assert.ok(fs.existsSync(res.manifestPath));

    const buf = fs.readFileSync(t.outPath);
    assert.ok(buf.byteLength > RKPK_HEADER_BYTES);
    assert.equal(buf.readUInt32LE(0), RKPK_MAGIC);
    assert.equal(buf.readUInt32LE(4), RKPK_VERSION);
    assert.equal(buf.readUInt32LE(8), RKPK_HEADER_BYTES);
    const flags = buf.readUInt32LE(12);
    assert.ok((flags & RKPK_FLAG_ARENA_IMMEDIATE_RELEASE) !== 0);
    assert.equal((flags >>> 12) & 0xf, 2);

    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, "utf8"));
    assert.equal(manifest.schema, "rkpack-manifest");
    assert.equal(manifest.wasmSha256, sha256File(WASM_PATH));
    assert.equal(manifest.tracks[0].sha256, t.sha256);

    // Also test CLI `--help` exits cleanly without requiring `--demo` or `--pack`
    const helpOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "arena", "cli", "rekart-arena.mjs"), "export-rkpack", "--help"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    assert.match(helpOut, /Usage:/);

    // Also test CLI dispatch via `rekart-arena export-rkpack --demo --json`
    const cliOutDir = path.join(tmpDir, "cli_out");
    const stdout = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "arena", "cli", "rekart-arena.mjs"),
        "export-rkpack",
        "--demo",
        "--golden-frames",
        "8",
        "--out",
        cliOutDir,
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    const cliJson = JSON.parse(stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.tracks[0].goldenFrames, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testGpuInstallFailClosedAndValidOffline() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-gpu-install-"));
  try {
    const fakeFilesDir = path.join(tmpDir, "stage");
    fs.mkdirSync(fakeFilesDir, { recursive: true });
    const reqFiles = [
      "librekart_phys_rl.so",
      "librekart_gpu_metal.dylib",
      "rk_metal_megakernel.metallib",
    ];
    for (const f of reqFiles) {
      fs.writeFileSync(path.join(fakeFilesDir, f), Buffer.from(`dummy-binary:${f}\n`));
    }
    const validArchive = path.join(tmpDir, "valid.tar.gz");
    createTarGz(fakeFilesDir, reqFiles, validArchive);
    const validSha = sha256File(validArchive);

    const cacheRoot = path.join(tmpDir, "cache");
    const alignedManifestPath = path.join(tmpDir, "gpu-releases-aligned.json");
    fs.writeFileSync(
      alignedManifestPath,
      JSON.stringify({ ...loadGpuReleaseManifest(), wasmSha256: sha256File(WASM_PATH) }, null, 2)
    );

    // 1. Fail-closed on wrong SHA-256
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: validArchive,
          expectedSha256: "0".repeat(64),
          cacheRoot,
        }),
      /SHA-256 mismatch/
    );

    // 2. Fail-closed on archive missing a required file
    const incompleteArchive = path.join(tmpDir, "incomplete.tar.gz");
    createTarGz(fakeFilesDir, reqFiles.slice(0, 2), incompleteArchive);
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: incompleteArchive,
          expectedSha256: sha256File(incompleteArchive),
          cacheRoot,
        }),
      /missing required file/
    );

    // 3. Fail-closed on unexpected extra file inside archive
    fs.writeFileSync(path.join(fakeFilesDir, "evil.sh"), "#!/bin/sh\necho hi\n");
    const extraArchive = path.join(tmpDir, "extra.tar.gz");
    createTarGz(fakeFilesDir, [...reqFiles, "evil.sh"], extraArchive);
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: extraArchive,
          expectedSha256: sha256File(extraArchive),
          cacheRoot,
        }),
      /Unexpected file/
    );

    // 3b. Fail-closed on symlink entry inside archive
    const symlinkArchive = path.join(tmpDir, "symlink.tar.gz");
    buildRawUstarArchive(
      [
        { name: reqFiles[0], data: Buffer.from("a") },
        { name: reqFiles[1], data: Buffer.from("b") },
        { name: reqFiles[2], typeflag: "2", linkname: "/etc/passwd" },
      ],
      symlinkArchive
    );
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: symlinkArchive,
          expectedSha256: sha256File(symlinkArchive),
          cacheRoot,
        }),
      /link entry rejected|Forbidden tar entry type/
    );

    // 3c. Fail-closed on duplicate file entry inside archive
    const dupArchive = path.join(tmpDir, "dup.tar.gz");
    buildRawUstarArchive(
      [
        { name: reqFiles[0], data: Buffer.from("a") },
        { name: reqFiles[0], data: Buffer.from("a2") },
        { name: reqFiles[1], data: Buffer.from("b") },
        { name: reqFiles[2], data: Buffer.from("c") },
      ],
      dupArchive
    );
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: dupArchive,
          expectedSha256: sha256File(dupArchive),
          cacheRoot,
        }),
      /Duplicate file entry/
    );

    // 4. Valid offline archive succeeds, writes verified receipt, and caches on re-run
    const inst = await installGpuRuntime({
      manifestPath: alignedManifestPath,
      platformId: "darwin-arm64-metal",
      fromArchive: validArchive,
      expectedSha256: validSha,
      cacheRoot,
    });
    assert.equal(inst.ok, true);
    assert.equal(inst.cached, false);
    assert.equal(inst.archiveSha256, validSha);
    assert.equal(Object.keys(inst.files).length, 3);

    const chk = checkGpuRuntime({
      manifestPath: alignedManifestPath,
      platformId: "darwin-arm64-metal",
      cacheRoot,
    });
    assert.equal(chk.installed, true);
    assert.equal(chk.wasmSha256, sha256File(WASM_PATH));

    const instCached = await installGpuRuntime({
      manifestPath: alignedManifestPath,
      platformId: "darwin-arm64-metal",
      fromArchive: validArchive,
      expectedSha256: validSha,
      cacheRoot,
    });
    assert.equal(instCached.cached, true);

    // 4b. Cache-hit must NOT bypass mismatched --expected-sha256
    await assert.rejects(
      () =>
        installGpuRuntime({
          manifestPath: alignedManifestPath,
          platformId: "darwin-arm64-metal",
          fromArchive: validArchive,
          expectedSha256: "f".repeat(64),
          cacheRoot,
        }),
      /SHA-256 mismatch/
    );

    // 5. CLI `--check --json` runs cleanly
    const chkOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "arena", "cli", "rekart-arena.mjs"),
        "gpu-install",
        "--check",
        "--manifest",
        alignedManifestPath,
        "--platform",
        "darwin-arm64-metal",
        "--cache-root",
        cacheRoot,
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    const chkJson = JSON.parse(chkOut);
    assert.equal(chkJson.ok, true);
    assert.equal(chkJson.installed, true);

    // 6. Tampered cached binary is detected by checkGpuRuntime
    fs.writeFileSync(path.join(inst.installDir, reqFiles[0]), Buffer.from("tampered!"));
    const chkTampered = checkGpuRuntime({
      manifestPath: alignedManifestPath,
      platformId: "darwin-arm64-metal",
      cacheRoot,
    });
    assert.equal(chkTampered.installed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await testGpuReleasesManifestAlignment();
  await testExportRkpackDemo();
  await testGpuInstallFailClosedAndValidOffline();
  console.log("PASS test-export-rkpack (manifest alignment, Demo RKPK v1, gpu-install fail-closed + offline cache)");
}

main().catch((err) => {
  console.error("FAIL test-export-rkpack:", err);
  process.exit(1);
});
