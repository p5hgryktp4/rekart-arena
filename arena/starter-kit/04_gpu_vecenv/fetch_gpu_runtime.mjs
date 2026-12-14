#!/usr/bin/env node
/*
 * ReKart Arena — Prebuilt GPU Accelerator Runtime Installer (`rekart-arena gpu-install`).
 *
 * Downloads (or installs offline via `--from-archive <tar.gz>`) the stripped,
 * closed-source Metal / CUDA runtime libraries published on GitHub Releases,
 * enforces strict SHA-256 and `rekart_phys.wasm` binding verification before
 * extraction, and installs into `~/.cache/rekart-arena/gpu/<version>/<platform>/`.
 *
 * Zero external npm dependencies; Node.js built-ins + system `tar` only.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const DEFAULT_MANIFEST_PATH = path.join(REPO_ROOT, "arena", "portal", "gpu-releases.json");
const DEFAULT_WASM_PATH = path.join(REPO_ROOT, "WebClient", "public", "assets", "rekart_phys.wasm");
const HEX64_RX = /^[0-9a-f]{64}$/;
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export function detectPlatformId(plat = process.platform, arch = process.arch) {
  if (plat === "darwin" && arch === "arm64") return "darwin-arm64-metal";
  if (plat === "linux" && (arch === "x64" || arch === "x86_64")) return "linux-x86_64-cuda";
  return null;
}

export function defaultCacheRoot() {
  const override = (process.env.REKART_ARENA_GPU_CACHE || "").trim();
  if (override) return path.resolve(override);
  const xdg = (process.env.XDG_CACHE_HOME || "").trim();
  if (xdg) return path.join(path.resolve(xdg), "rekart-arena", "gpu");
  return path.join(os.homedir(), ".cache", "rekart-arena", "gpu");
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function loadGpuReleaseManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const full = path.resolve(manifestPath);
  const doc = JSON.parse(fs.readFileSync(full, "utf8"));
  if (!doc || doc.schema !== "rekart-gpu-releases/v1" || typeof doc.platforms !== "object") {
    throw new Error(`Invalid gpu-releases.json schema at ${full}`);
  }
  return doc;
}

export function verifyWasmBinding(manifest, wasmPath = DEFAULT_WASM_PATH) {
  const expected = String(manifest.wasmSha256 || "").toLowerCase();
  if (!HEX64_RX.test(expected)) {
    throw new Error(`gpu-releases.json has invalid wasmSha256: ${manifest.wasmSha256}`);
  }
  const actual = sha256File(wasmPath);
  if (actual !== expected) {
    throw new Error(
      `GPU manifest wasmSha256 mismatch (fail-closed): manifest=${expected} vs local rekart_phys.wasm=${actual}`
    );
  }
  return actual;
}

function downloadHttpsToFile(rawUrl, destPath, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      reject(new Error(`Unsupported download protocol: ${parsed.protocol}`));
      return;
    }
    if (parsed.protocol === "http:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      reject(new Error(`Refusing insecure non-localhost HTTP download: ${rawUrl}`));
      return;
    }
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(
      parsed,
      {
        headers: {
          "User-Agent": "rekart-arena-gpu-install/1",
          Accept: "application/octet-stream",
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects downloading ${rawUrl}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          downloadHttpsToFile(nextUrl, destPath, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} downloading ${rawUrl}`));
          return;
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const out = fs.createWriteStream(destPath);
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          out.destroy();
          try { fs.unlinkSync(destPath); } catch { /* ignore */ }
          reject(err);
        };
        res.on("error", fail);
        out.on("error", fail);
        out.on("finish", () => {
          out.close((err) => {
            if (settled) return;
            settled = true;
            if (err) {
              try { fs.unlinkSync(destPath); } catch { /* ignore */ }
              reject(err);
            } else {
              resolve(destPath);
            }
          });
        });
        res.pipe(out);
      }
    );
    req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
      req.destroy(new Error(`Timed out after ${DOWNLOAD_TIMEOUT_MS}ms downloading ${rawUrl}`));
    });
    req.on("error", reject);
  });
}

function readTarString(buf, offset, len) {
  let end = offset;
  const max = offset + len;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.subarray(offset, end).toString("utf8");
}

function parseTarOctal(buf, offset, len) {
  const s = readTarString(buf, offset, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) {
    throw new Error(`Invalid tar header octal field: ${JSON.stringify(s)}`);
  }
  return parseInt(s, 8);
}

function parsePaxRecords(buf) {
  const rec = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(pos, sp).toString("ascii"), 10);
    if (!Number.isInteger(len) || len <= 0 || pos + len > buf.length) {
      throw new Error("Malformed PAX extended header in GPU release archive");
    }
    const line = buf.subarray(sp + 1, pos + len - 1).toString("utf8");
    const eq = line.indexOf("=");
    if (eq > 0) rec[line.slice(0, eq)] = line.slice(eq + 1);
    pos += len;
  }
  return rec;
}

function validateTarArchiveEntries(archivePath, allowedFiles) {
  const gz = fs.readFileSync(archivePath);
  const tar = zlib.gunzipSync(gz);
  if (tar.length < 1024 || tar.length % 512 !== 0) {
    throw new Error(`Invalid tar stream length: ${tar.length}`);
  }
  const allowedSet = new Set(allowedFiles);
  const found = new Set();
  let off = 0;
  let paxNext = null;
  let paxGlobal = {};
  let gnuLongName = null;

  while (off + 512 <= tar.length) {
    const hdr = tar.subarray(off, off + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (hdr[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const storedSum = parseTarOctal(hdr, 148, 8);
    let calcSum = 0;
    for (let i = 0; i < 512; i += 1) {
      calcSum += (i >= 148 && i < 156) ? 0x20 : hdr[i];
    }
    if (calcSum !== storedSum) {
      throw new Error(`Tar header checksum mismatch at offset ${off}`);
    }

    const typeByte = hdr[156];
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    let size = parseTarOctal(hdr, 124, 12);
    const pax = { ...paxGlobal, ...(paxNext || {}) };
    if (pax.size !== undefined && typeFlag !== "x" && typeFlag !== "g") {
      const ps = Number(pax.size);
      if (!Number.isInteger(ps) || ps < 0) {
        throw new Error(`Invalid PAX size in archive: ${pax.size}`);
      }
      size = ps;
    }
    const dataOff = off + 512;
    const dataEnd = dataOff + size;
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar entry at offset ${off}`);
    }
    const nextOff = dataOff + Math.ceil(size / 512) * 512;

    if (typeFlag === "x" || typeFlag === "g") {
      const rec = parsePaxRecords(tar.subarray(dataOff, dataEnd));
      if (rec.linkpath !== undefined) {
        throw new Error(`Archive PAX linkpath rejected: ${rec.linkpath}`);
      }
      if (typeFlag === "g") paxGlobal = { ...paxGlobal, ...rec };
      else paxNext = rec;
      off = nextOff;
      continue;
    }
    if (typeFlag === "L") {
      gnuLongName = tar.subarray(dataOff, dataEnd).toString("utf8").replace(/\0+$/, "");
      off = nextOff;
      continue;
    }

    const prefix = readTarString(hdr, 345, 155);
    const nameField = readTarString(hdr, 0, 100);
    const rawName = pax.path !== undefined
      ? pax.path
      : (gnuLongName !== null ? gnuLongName : (prefix ? `${prefix}/${nameField}` : nameField));
    const linkName = readTarString(hdr, 157, 100);
    paxNext = null;
    gnuLongName = null;

    if (rawName.includes("\0")) {
      throw new Error("Archive entry containing NUL byte rejected");
    }
    if (linkName) {
      throw new Error(`Archive link entry rejected (${rawName} -> ${linkName})`);
    }

    const clean = rawName.replace(/^\.\//, "");
    if (typeFlag === "5") {
      if (clean === "" || clean === "." || clean === "./") {
        off = nextOff;
        continue;
      }
      throw new Error(`Unexpected subdirectory in GPU release archive rejected: ${rawName}`);
    }
    if (typeFlag !== "0") {
      throw new Error(`Forbidden tar entry type "${typeFlag}" rejected: ${rawName}`);
    }
    if (!clean || clean === "." || clean.startsWith("/") || clean.includes("\\") || clean.split("/").includes("..")) {
      throw new Error(`Archive path traversal entry rejected: ${rawName}`);
    }
    if (clean.includes("/")) {
      throw new Error(`Unexpected nested archive entry rejected: ${rawName}`);
    }
    if (!allowedSet.has(clean) && clean !== "release-manifest.json") {
      throw new Error(`Unexpected file in GPU release archive rejected: ${clean}`);
    }
    if (found.has(clean)) {
      throw new Error(`Duplicate file entry in GPU release archive rejected: ${clean}`);
    }
    found.add(clean);
    off = nextOff;
  }

  for (const reqFile of allowedFiles) {
    if (!found.has(reqFile)) {
      throw new Error(`GPU release archive missing required file: ${reqFile}`);
    }
  }
  return [...found].sort();
}

function verifyRegularNoSymlink(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return null;
  }
  return st;
}

function verifyInstalledReceipt(targetDir, manifest, platId, entry, wasmSha, expectedArchiveSha = null) {
  const receiptPath = path.join(targetDir, "installed.json");
  if (!verifyRegularNoSymlink(receiptPath)) return null;
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    if (
      receipt.wasmSha256 !== wasmSha ||
      receipt.version !== manifest.version ||
      receipt.platform !== platId ||
      receipt.arenaAbiVersion !== manifest.arenaAbiVersion
    ) {
      return null;
    }
    if (expectedArchiveSha && receipt.archiveSha256 !== expectedArchiveSha) {
      return null;
    }
    const recFiles = receipt.files && typeof receipt.files === "object" ? receipt.files : null;
    if (!recFiles) return null;
    for (const rel of entry.files || []) {
      const fp = path.join(targetDir, rel);
      if (!verifyRegularNoSymlink(fp)) return null;
      const recordedSha = recFiles[rel]?.sha256;
      if (!HEX64_RX.test(String(recordedSha || ""))) return null;
      if (sha256File(fp) !== recordedSha) return null;
    }
    return receipt;
  } catch {
    return null;
  }
}

export async function installGpuRuntime({
  manifestPath = DEFAULT_MANIFEST_PATH,
  wasmPath = DEFAULT_WASM_PATH,
  platformId = null,
  cacheRoot = null,
  destDir = null,
  fromArchive = null,
  urlOverride = null,
  expectedSha256 = null,
  force = false,
} = {}) {
  const manifest = loadGpuReleaseManifest(manifestPath);
  const wasmSha = verifyWasmBinding(manifest, wasmPath);

  const platId = platformId || detectPlatformId();
  if (!platId || !manifest.platforms[platId]) {
    throw new Error(
      `Unsupported platform "${platId || `${process.platform}-${process.arch}`}". Supported: ${Object.keys(manifest.platforms).join(", ")}`
    );
  }
  const entry = manifest.platforms[platId];
  const targetDir = destDir
    ? path.resolve(destDir)
    : path.join(path.resolve(cacheRoot || defaultCacheRoot()), manifest.version, platId);

  let expectedHex = expectedSha256 ? String(expectedSha256).trim().toLowerCase() : null;
  if (!expectedHex && typeof entry.sha256 === "string" && HEX64_RX.test(entry.sha256.trim().toLowerCase())) {
    expectedHex = entry.sha256.trim().toLowerCase();
  }
  if (expectedSha256 && !HEX64_RX.test(expectedHex)) {
    throw new Error(`Invalid expected SHA-256 (must be 64 lowercase hex chars): ${expectedHex}`);
  }

  let localArchiveSha = null;
  let resolvedFromArchive = null;
  if (fromArchive) {
    resolvedFromArchive = path.resolve(fromArchive);
    if (!fs.existsSync(resolvedFromArchive) || !fs.statSync(resolvedFromArchive).isFile()) {
      throw new Error(`Archive not found: ${resolvedFromArchive}`);
    }
    localArchiveSha = sha256File(resolvedFromArchive);
    if (expectedHex && localArchiveSha !== expectedHex) {
      throw new Error(
        `GPU archive SHA-256 mismatch (fail-closed): expected=${expectedHex} actual=${localArchiveSha}`
      );
    }
  }

  if (!force) {
    const cacheExpectedSha = localArchiveSha || expectedHex;
    const existing = verifyInstalledReceipt(targetDir, manifest, platId, entry, wasmSha, cacheExpectedSha);
    if (existing && (!expectedHex || existing.archiveSha256 === expectedHex)) {
      return {
        ok: true,
        cached: true,
        platform: platId,
        version: manifest.version,
        installDir: targetDir,
        wasmSha256: wasmSha,
        archiveSha256: existing.archiveSha256 || null,
        files: existing.files || {},
      };
    }
  }

  if (!expectedHex) {
    throw new Error(
      `No verified SHA-256 recorded for ${platId} (status=${entry.status || "unknown"}). ` +
      `Wait for release tag "${manifest.releaseTag}" to publish or pass --from-archive <tar.gz> --expected-sha256 <64-hex>.`
    );
  }
  if (!HEX64_RX.test(expectedHex)) {
    throw new Error(`Invalid expected SHA-256 (must be 64 lowercase hex chars): ${expectedHex}`);
  }

  let tmpDlDir = null;
  let archivePath;
  if (resolvedFromArchive) {
    archivePath = resolvedFromArchive;
  } else {
    const dlUrl = urlOverride || entry.url;
    if (!dlUrl) {
      throw new Error(`No download URL configured for ${platId}`);
    }
    tmpDlDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-gpu-dl-"));
    archivePath = path.join(tmpDlDir, "runtime.tar.gz");
    await downloadHttpsToFile(dlUrl, archivePath);
  }

  try {
    const actualSha = localArchiveSha || sha256File(archivePath);
    if (actualSha !== expectedHex) {
      throw new Error(
        `GPU archive SHA-256 mismatch (fail-closed): expected=${expectedHex} actual=${actualSha}`
      );
    }

    const allowedFiles = Array.isArray(entry.files) ? entry.files : [];
    const allowedWithManifest = new Set([...allowedFiles, "release-manifest.json"]);
    validateTarArchiveEntries(archivePath, allowedFiles);

    const stageDir = `${targetDir}.stage-${process.pid}-${Date.now()}`;
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      execFileSync("tar", ["-xzf", archivePath, "-C", stageDir], { stdio: "pipe" });
      for (const name of fs.readdirSync(stageDir)) {
        if (!allowedWithManifest.has(name)) {
          throw new Error(`Unexpected extracted entry in stage directory rejected: ${name}`);
        }
        const fp = path.join(stageDir, name);
        if (!verifyRegularNoSymlink(fp)) {
          throw new Error(`Non-regular or symlinked extracted file rejected: ${name}`);
        }
      }
      const fileHashes = {};
      for (const rel of allowedFiles) {
        const fp = path.join(stageDir, rel);
        const st = verifyRegularNoSymlink(fp);
        if (!st) {
          throw new Error(`Extracted archive missing regular file: ${rel}`);
        }
        fileHashes[rel] = {
          sha256: sha256File(fp),
          bytes: st.size,
        };
      }
      const relManifestPath = path.join(stageDir, "release-manifest.json");
      if (fs.existsSync(relManifestPath)) {
        const rm = JSON.parse(fs.readFileSync(relManifestPath, "utf8"));
        if (rm.platform !== platId) {
          throw new Error(`release-manifest.json platform mismatch: ${rm.platform} != ${platId}`);
        }
        if (rm.arenaAbiVersion !== manifest.arenaAbiVersion) {
          throw new Error(`release-manifest.json ABI mismatch: ${rm.arenaAbiVersion} != ${manifest.arenaAbiVersion}`);
        }
        if (rm.wasmSha256 !== wasmSha) {
          throw new Error(`release-manifest.json wasmSha256 mismatch: ${rm.wasmSha256} != ${wasmSha}`);
        }
        if (Array.isArray(rm.files)) {
          for (const rf of rm.files) {
            const got = fileHashes[rf.name]?.sha256;
            if (!got || got !== rf.sha256) {
              throw new Error(`release-manifest.json digest mismatch for ${rf.name}`);
            }
          }
        } else if (rm.files && typeof rm.files === "object") {
          for (const [name, info] of Object.entries(rm.files)) {
            const got = fileHashes[name]?.sha256;
            if (!got || !info || got !== info.sha256) {
              throw new Error(`release-manifest.json digest mismatch for ${name}`);
            }
          }
        }
      }
      const receipt = {
        schema: "rekart-gpu-installed/v1",
        version: manifest.version,
        releaseTag: manifest.releaseTag,
        platform: platId,
        backend: entry.backend,
        arenaAbiVersion: manifest.arenaAbiVersion,
        wasmSha256: wasmSha,
        archiveSha256: actualSha,
        installedAtUtc: new Date().toISOString(),
        files: fileHashes,
      };
      fs.writeFileSync(path.join(stageDir, "installed.json"), `${JSON.stringify(receipt, null, 2)}\n`);

      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(stageDir, targetDir);

      return {
        ok: true,
        cached: false,
        platform: platId,
        version: manifest.version,
        installDir: targetDir,
        wasmSha256: wasmSha,
        archiveSha256: actualSha,
        files: fileHashes,
      };
    } catch (err) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  } finally {
    if (tmpDlDir) {
      fs.rmSync(tmpDlDir, { recursive: true, force: true });
    }
  }
}

export function checkGpuRuntime({
  manifestPath = DEFAULT_MANIFEST_PATH,
  wasmPath = DEFAULT_WASM_PATH,
  platformId = null,
  cacheRoot = null,
  destDir = null,
} = {}) {
  const manifest = loadGpuReleaseManifest(manifestPath);
  const wasmSha = verifyWasmBinding(manifest, wasmPath);
  const platId = platformId || detectPlatformId();
  const entry = platId ? manifest.platforms[platId] || null : null;
  const installDir = destDir
    ? path.resolve(destDir)
    : (platId ? path.join(path.resolve(cacheRoot || defaultCacheRoot()), manifest.version, platId) : null);

  let installed = false;
  let receipt = null;
  if (installDir && entry) {
    receipt = verifyInstalledReceipt(installDir, manifest, platId, entry, wasmSha);
    installed = Boolean(receipt);
  }

  return {
    ok: true,
    platform: platId,
    supported: Boolean(entry),
    version: manifest.version,
    arenaAbiVersion: manifest.arenaAbiVersion,
    wasmSha256: wasmSha,
    manifestStatus: entry ? entry.status : "unsupported",
    installDir,
    installed,
    receipt,
  };
}

function printHelp() {
  console.log(`ReKart Arena — Prebuilt GPU Accelerator Runtime Installer

Usage:
  node arena/cli/rekart-arena.mjs gpu-install [options]

Options:
  --check                     Check current platform, manifest binding, and cached installation
  --platform <id>             Target platform (darwin-arm64-metal | linux-x86_64-cuda)
  --from-archive <tar.gz>     Install offline from a local release tarball
  --expected-sha256 <64-hex>  Expected SHA-256 of archive (required if manifest sha256 is pending)
  --url <https-url>           Override release download URL
  --dest <dir>                Override installation directory
  --cache-root <dir>          Override cache root (default: ~/.cache/rekart-arena/gpu)
  --manifest <path>           Override gpu-releases.json path
  --force                     Reinstall even if matching version is already cached
  --json                      Print structured JSON output
  -h, --help                  Show this help`);
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = {
    check: false,
    platformId: null,
    fromArchive: null,
    expectedSha256: null,
    urlOverride: null,
    destDir: null,
    cacheRoot: null,
    manifestPath: DEFAULT_MANIFEST_PATH,
    force: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--check") opts.check = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--platform" && argv[i + 1]) opts.platformId = argv[++i];
    else if (a === "--from-archive" && argv[i + 1]) opts.fromArchive = argv[++i];
    else if (a === "--expected-sha256" && argv[i + 1]) opts.expectedSha256 = argv[++i];
    else if (a === "--url" && argv[i + 1]) opts.urlOverride = argv[++i];
    else if (a === "--dest" && argv[i + 1]) opts.destDir = argv[++i];
    else if (a === "--cache-root" && argv[i + 1]) opts.cacheRoot = argv[++i];
    else if (a === "--manifest" && argv[i + 1]) opts.manifestPath = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const result = opts.check ? checkGpuRuntime(opts) : await installGpuRuntime(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (opts.check) {
    console.log(
      `[gpu-install] platform=${result.platform || "unsupported"} version=${result.version} ` +
      `installed=${result.installed} dir=${result.installDir || "-"} wasm=${result.wasmSha256.slice(0, 12)}...`
    );
  } else {
    console.log(
      `[gpu-install] ${result.cached ? "CACHED" : "INSTALLED"} ${result.platform} (${result.version}) -> ${result.installDir} ` +
      `(sha256=${String(result.archiveSha256 || "").slice(0, 12)}...)`
    );
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL gpu-install: ${err.message || err}`);
    process.exit(1);
  });
}
