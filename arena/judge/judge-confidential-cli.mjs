#!/usr/bin/env node
/*
 * ReKart Arena — Confidential Channel Judge Queue Consumer & In-RAM TEE Evaluator CLI.
 *
 * Connects the Cloudflare submission gateway's isolated confidential endpoints
 * (`POST /v1/judge/confidential/claim`,
 *  `GET  /v1/judge/confidential/submissions/:id/envelope`,
 *  `POST /v1/judge/confidential/submissions/:id/result`,
 *  `POST /v1/judge/confidential/attestation/publish`)
 * to the deterministic `rekart_phys.wasm` + `runTimeTrialEvent` judge core inside an
 * AMD SEV-SNP Confidential VM (or local-sim TEE harness for CI verification).
 *
 * Security invariants:
 *   1. Strict secret separation & URL pinning: authenticates ONLY with
 *      `CONFIDENTIAL_JUDGE_SECRET`, requires HTTPS for non-loopback endpoints (zero
 *      userinfo/query/hash), and enforces exact `job.submissionId` binding on URLs.
 *   2. Zero plaintext on persistent disk (`diskWrites = 0`):
 *      - Ciphertext envelopes (`kv-json`, `kv-binary`, `r2`) are downloaded into RAM
 *        with 30 s fetch timeouts and verified against `job.ciphertextSha256` BEFORE
 *        unwrapping any key.
 *      - Both outer envelope headers AND authenticated GCM AAD JSON are independently
 *        checked against BOTH configured SHA-256 and SHA-384 measurements (AND logic)
 *        plus the active KMS/Vault public key digest BEFORE any unwrap occurs.
 *      - Pre-decompression ZIP-bomb filter caps entries (<= 256) and total uncompressed
 *        bytes (<= 128 MiB) prior to inflating into RAM; all buffers are unconditionally
 *        zeroized via `.fill(0)` in `finally`.
 *      - Optional `--docker-image` air-gapped container mode validates an anchored
 *        `@sha256:` image ref, verifies symlink-free RAM-backed `tmpfs` (`/run/submission`),
 *        enforces `--network=none --read-only --cap-drop=ALL --ulimit core=0
 *        --tmpfs /tmp:rw,nosuid,nodev,noexec,size=512m`, uses per-invocation random
 *        frame nonces on stdout, and zero-overwrites tmpfs files before unlinking.
 *   3. Hardware-attested Cloud KMS key release:
 *      - `--mode gcp-sev-snp`: requires HSM-backed RSA-OAEP-SHA256 Cloud KMS keys
 *        (`protectionLevel === "HSM"`), supports GCP Confidential Space Workload Identity
 *        Pool STS token exchange (`GCP_WIP_AUDIENCE`) for organizer-blind Stage 1
 *        decryption (with GCE metadata token for staging/bring-up), and supports pure-Node
 *        authenticated GCS pack download (`--pack-gcs-uri`, zero host `gcloud`/`gsutil`).
 *      - `--mode local-sim`: wires `createSimulatedSevSnpSigner` +
 *        `createAttestedSeasonKeyVault` + `createTeeEnclave` for deterministic E2E tests.
 *
 * Zero external npm dependencies; Node.js 22+ built-ins only.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unzipSync } from "../../WebClient/public/vendor/fflate.js";
import {
  resolveOfficialKartRuntimeSpec,
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
} from "../byoa/official-hashes.mjs";
import { loadByoaTrackRuntime } from "../byoa/track-runtime.mjs";
import { auditOnnxModel } from "../cli/onnx-static-audit.mjs";
import {
  ARENA_BATTLE_BOARD_KEYS,
  ARENA_LIMITS,
  arenaDurationMsToSteps,
  normalizeArenaCoordinateFrame,
  normalizeArenaModelStepDtMs,
  normalizeRelPath,
  scanSamplerSource,
  scanSubmissionEntries,
  validateManifest,
  validateTasReplayBytes,
} from "../cli/submission-spec.mjs";
import { validateWasmSamplerModule } from "../cli/wasi-sampler-runtime.mjs";
import {
  detectJudgeEvaluationAnomaly,
  emitJudgeAnomalyAlert,
  resolveBoardTrackIds,
  safeReadNoFollowJson,
} from "./judge-runner-cli.mjs";
import { runDailyBattleBoardBatch } from "./battle-runner-cli.mjs";
import { DAILY_BATTLE_ROUNDS } from "./matchmaker.mjs";
import {
  OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  buildSyntheticArenaTrack,
  loadDefaultRekartPhysAssets,
  runTimeTrialEvent,
} from "./race-runner.mjs";
import {
  MAX_REPLAY_FRAME_BYTES,
  formatReplayArtifactFrame,
  packJudgeTrackReplays,
  parseReplayArtifactFrame,
  uploadJudgeTrackReplays,
} from "./replay-artifacts.mjs";
import {
  SUPPORTED_TEE_PLATFORMS,
  TEE_ENVELOPE_SCHEMA,
  TEE_PLATFORM_AMD_SEV,
  TEE_PLATFORM_AMD_SEV_SNP,
  TEE_PLATFORM_INTEL_TDX,
  TEE_SEASON_KEY_MODE,
  createAttestedSeasonKeyVault,
  createSimulatedSevSnpSigner,
  createTeeEnclave,
} from "./tee-enclave.mjs";

function mapConfidentialSpaceHwmodelToPlatform(hwmodel) {
  const clean = String(hwmodel || "").trim();
  if (clean === "GCP_INTEL_TDX") return TEE_PLATFORM_INTEL_TDX;
  if (clean === "GCP_AMD_SEV_SNP") return TEE_PLATFORM_AMD_SEV_SNP;
  if (clean === "GCP_AMD_SEV" || clean === "GCP_AMD_SEV_ES") return TEE_PLATFORM_AMD_SEV;
  return null;
}

function chooseWritablePackRootDir(minFreeBytes = 1200 * 1024 * 1024) {
  const candidates = ["/dev/shm", "/run/pack", os.tmpdir()];
  for (const dir of candidates) {
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      if (typeof fs.statfsSync === "function") {
        const st = fs.statfsSync(dir);
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(freeBytes) && freeBytes < minFreeBytes) {
          continue;
        }
      }
      return dir;
    } catch {
      // Try next candidate
    }
  }
  return os.tmpdir();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function loadSeasonHistoricalTeeMeasurements() {
  try {
    const rawPath = path.join(__dirname, "historical-tee-measurements.json");
    if (!fs.existsSync(rawPath)) return Object.freeze([]);
    const parsed = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    const list = Array.isArray(parsed && parsed.measurementsSha256) ? parsed.measurementsSha256 : [];
    const cleaned = [
      ...new Set(
        list
          .map((item) => String(item || "").trim().toLowerCase())
          .filter((item) => /^[0-9a-f]{64}$/.test(item))
      ),
    ];
    return Object.freeze(cleaned);
  } catch {
    return Object.freeze([]);
  }
}

/**
 * Audited open-source GHCR Confidential Judge SHA-256 digests retired during
 * in-season upgrades under the same Cloud KMS HSM season key (`Option A`).
 * Used strictly when unwrapping retained cross-day `battle_pool` confidential slots.
 */
export const SEASON_HISTORICAL_TEE_MEASUREMENTS_SHA256 = loadSeasonHistoricalTeeMeasurements();

export const SAFE_CONFIDENTIAL_ENVELOPE_URL_RX =
  /^\/v1\/judge\/confidential\/submissions\/(sub_[a-z0-9_-]{8,64})\/envelope$/;
export const SAFE_CONFIDENTIAL_RESULT_URL_RX =
  /^\/v1\/judge\/confidential\/submissions\/(sub_[a-z0-9_-]{8,64})\/result$/;
export const SAFE_CONFIDENTIAL_REPLAYS_URL_RX =
  /^\/v1\/judge\/confidential\/submissions\/(sub_[a-z0-9_-]{8,64})\/replays$/;
export const GCP_KMS_KEY_VERSION_RX =
  /^projects\/[a-z0-9-]{4,63}\/locations\/[a-z0-9-]{2,64}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}\/cryptoKeyVersions\/[1-9]\d{0,9}$/;
export const DOCKER_IMAGE_DIGEST_RX = /^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/;
export const PACK_GCS_URI_RX = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,62})(?:\/([^\s,]*))?$/;
export const ALLOWED_KMS_ALGORITHMS_RX = /^RSA_DECRYPT_OAEP_(2048|3072|4096)_SHA256$/;
export const CONFIDENTIAL_TMPFS_DEFAULT_DIR = "/run/submission";

const DEFAULT_OFFICIAL_MAX_DURATION_MS = 288_000; // 288 s official TT ceiling
const DEFAULT_OFFICIAL_MAX_STEPS = arenaDurationMsToSteps(
  DEFAULT_OFFICIAL_MAX_DURATION_MS,
  ARENA_LIMITS.PHYSICS_STEP_DT_MS
); // 36,000 physics steps @ 8 ms (125 Hz)
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const HEX_64_RX = /^[0-9a-f]{64}$/;
const HEX_96_RX = /^[0-9a-f]{96}$/;
const VALID_SUB_ID_RX = /^sub_[a-z0-9_-]{8,64}$/;
const VALID_ASSET_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const FRAME_NONCE_RX = /^[0-9a-f]{16,64}$/;
const MAX_RESULT_JSON_BYTES = 256 * 1024;
const MAX_ENVELOPE_DOWNLOAD_BYTES = ARENA_LIMITS.MAX_PACKAGE_BYTES + 2 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
const MAX_ZIP_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB pre-decompression bomb cap
const LEGACY_TEE_ENVELOPE_SCHEMA = "rekart-arena-tee-envelope/v1";

// Host/infrastructure misconfiguration error codes that must bubble up (NEVER permanently fail a competitor submission).
const HOST_INFRA_ERROR_CODES = new Set([
  "NON_TMPFS_FORBIDDEN",
  "SYMLINK_FORBIDDEN",
  "INVALID_DOCKER_IMAGE",
  "SNPGUEST_BINARY_MISSING",
  "SEV_SNP_DEVICE_UNAVAILABLE",
  "ENOENT",
  "EACCES",
]);

// AMD SEV-SNP ATT_REPORT fixed binary field offsets (AMD SEV-SNP ABI specification).
const SNP_REPORT_MIN_BYTES = 1184;
const SNP_REPORT_POLICY_OFFSET = 8;
const SNP_REPORT_DATA_OFFSET = 80;
const SNP_REPORT_DATA_LENGTH = 64;
const SNP_REPORT_MEASUREMENT_OFFSET = 144;
const SNP_REPORT_MEASUREMENT_LENGTH = 48;

const DOCKER_ALLOWED_CODE_SUBDIRS = Object.freeze([
  "arena/byoa",
  "arena/cli",
  "arena/judge",
  "arena/registry",
  "WebClient/public",
]);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function timingSafeHexEqual(a, b) {
  const sa = String(a || "").trim().toLowerCase();
  const sb = String(b || "").trim().toLowerCase();
  if (!sa || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sa, "utf8"), Buffer.from(sb, "utf8"));
}

function isZipMagic(buf) {
  return (
    buf &&
    buf.byteLength >= 22 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  );
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/**
 * Validate gateway endpoint URL (requires HTTPS for all non-loopback hosts,
 * rejects embedded credentials, query strings, and fragments).
 */
export function validateEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    const err = new Error(`confidential-judge: invalid --endpoint URL "${String(rawUrl || "")}"`);
    err.code = "INVALID_ENDPOINT_URL";
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error("confidential-judge: --endpoint URL must not contain credentials");
    err.code = "INVALID_ENDPOINT_URL";
    throw err;
  }
  if (parsed.search || parsed.hash) {
    const err = new Error("confidential-judge: --endpoint URL must not contain query or fragment");
    err.code = "INVALID_ENDPOINT_URL";
    throw err;
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    const err = new Error(
      `confidential-judge: insecure --endpoint "${parsed.href}" (HTTPS is required for all non-loopback hosts)`
    );
    err.code = "INSECURE_ENDPOINT_URL";
    throw err;
  }
  return parsed.href.replace(/\/+$/, "");
}

/**
 * Validate an anchored digest-pinned Docker image reference (`<repo>@sha256:<64-hex>`).
 */
export function validateDockerImageDigestRef(rawRef) {
  const clean = String(rawRef || "").trim();
  if (!DOCKER_IMAGE_DIGEST_RX.test(clean)) {
    const err = new Error(
      `confidential-judge: --docker-image must be digest-pinned matching ${DOCKER_IMAGE_DIGEST_RX} (got "${clean}")`
    );
    err.code = "INVALID_DOCKER_IMAGE";
    throw err;
  }
  return clean;
}

function withFetchTimeout(init = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  if (init && init.signal) return init;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { ...init, signal: AbortSignal.timeout(timeoutMs) };
  }
  return init;
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function resolveContainedFile(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

function findExecutableInPath(binName) {
  const clean = String(binName || "").trim();
  if (!clean) return null;
  if (clean.includes("/") || clean.includes(path.sep)) {
    try {
      fs.accessSync(clean, fs.constants.X_OK);
      return clean;
    } catch {
      return null;
    }
  }
  const pathEnv = String(process.env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, clean);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch {
      // continue
    }
  }
  return null;
}

function buildFrameMarkers(nonceHex) {
  const clean = String(nonceHex || "").trim().toLowerCase();
  if (!FRAME_NONCE_RX.test(clean)) {
    throw new Error("confidential-judge: invalid frame nonce");
  }
  return {
    start: `___REKART_CONF_RESULT_START_${clean}___`,
    end: `___REKART_CONF_RESULT_END_${clean}___`,
  };
}

function loadKartSpecFromPack({ packDir = null, kartId = "demo_kart" } = {}) {
  const cleanId = String(kartId || "demo_kart").trim() || "demo_kart";
  if (!VALID_ASSET_ID_RX.test(cleanId) || cleanId.includes("..")) {
    throw new Error(`Invalid kartId "${cleanId}"`);
  }
  const defaults = loadDefaultRekartPhysAssets();
  if (packDir) {
    const resolvedPack = path.resolve(packDir);
    for (const candidate of [cleanId, cleanId.toLowerCase()]) {
      const p = resolveContainedFile(resolvedPack, `karts/${candidate}.json`);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return {
          kartId: candidate,
          spec: { id: candidate, ...resolveOfficialKartRuntimeSpec(candidate, readJsonFile(p)).kart },
        };
      }
    }
    if (cleanId !== "demo_kart") {
      throw new Error(`Kart "${cleanId}" not found in physics pack: ${path.join(resolvedPack, "karts")}`);
    }
  }
  return { kartId: "demo_kart", spec: defaults.demoKart };
}

function loadTracksForBoard({ board, trackId = null, packDir = null, allowSynthetic = false, nativeCoordinates = true } = {}) {
  const trackIds = resolveBoardTrackIds(board, trackId);
  if (trackIds.length === 0) {
    throw new Error(`Empty track pool resolved for board "${board}"`);
  }
  const loaded = [];
  for (const tid of trackIds) {
    if (packDir) {
      const runtime = loadByoaTrackRuntime({
        packDir,
        trackId: tid,
        strictTrackLookup: !allowSynthetic,
        nativeCoordinates,
      });
      if (runtime) {
        loaded.push(runtime);
        continue;
      }
    }
    if (!allowSynthetic) {
      throw new Error(`Missing official track "${tid}" in pack "${packDir || "(none)"}"`);
    }
    loaded.push(buildSyntheticArenaTrack({ trackId: tid }));
  }
  return loaded;
}

/**
 * Pure-Node authenticated GCS pack downloader (`gs://<bucket>/<prefix>` -> local RAM/tmpfs dir)
 * so `cos-stable` CVMs NEVER depend on host `gcloud` / `gsutil` binaries.
 */
export async function downloadGcsPackToDir({
  packGcsUri,
  destDir,
  accessTokenProvider = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanUri = String(packGcsUri || "").trim().replace(/\/+$/, "");
  const m = cleanUri.match(PACK_GCS_URI_RX);
  if (!m) {
    const err = new Error(`confidential-judge: invalid --pack-gcs-uri "${cleanUri}"`);
    err.code = "INVALID_GCS_URI";
    throw err;
  }
  const bucket = m[1];
  const rawPrefix = (m[2] || "").replace(/^\/+/, "").replace(/\/+$/, "");
  const listPrefix = rawPrefix ? `${rawPrefix}/` : "";
  const getToken =
    typeof accessTokenProvider === "function"
      ? accessTokenProvider
      : () => fetchGcpAccessToken({ fetchImpl });

  const token = await getToken();
  const rootDest = path.resolve(destDir);
  fs.mkdirSync(rootDest, { recursive: true });

  const itemsToDownload = [];
  let pageToken = "";
  do {
    const qs = new URLSearchParams();
    if (listPrefix) qs.set("prefix", listPrefix);
    if (pageToken) qs.set("pageToken", pageToken);
    const listUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?${qs.toString()}`;
    const listRes = await fetchImpl(
      listUrl,
      withFetchTimeout({
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      })
    );
    if (!listRes.ok) {
      const txt = await listRes.text().catch(() => "");
      const err = new Error(`GCS pack list failed (HTTP ${listRes.status}): ${txt.slice(0, 160)}`);
      if (listRes.status >= 500 || listRes.status === 429) err.transient = true;
      throw err;
    }
    const listDoc = await listRes.json();
    const items = Array.isArray(listDoc.items) ? listDoc.items : [];
    for (const item of items) {
      const name = String((item && item.name) || "");
      if (!name || name.endsWith("/")) continue;
      const rel = listPrefix && name.startsWith(listPrefix) ? name.slice(listPrefix.length) : name;
      const norm = normalizeRelPath(rel);
      if (!norm.ok) {
        throw new Error(`GCS pack object path rejected: ${name}`);
      }
      itemsToDownload.push({ name, targetPath: resolveContainedFile(rootDest, norm.path) });
    }
    pageToken = typeof listDoc.nextPageToken === "string" ? listDoc.nextPageToken : "";
  } while (pageToken);

  const parallelLimit = Math.max(1, Math.min(12, itemsToDownload.length || 1));
  let cursor = 0;
  let downloadedCount = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= itemsToDownload.length) return;
      const { name, targetPath } = itemsToDownload[idx];
      const objUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`;
      const objRes = await fetchImpl(
        objUrl,
        withFetchTimeout({
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        })
      );
      if (!objRes.ok) {
        const err = new Error(`GCS pack object download failed for "${name}" (HTTP ${objRes.status})`);
        if (objRes.status >= 500 || objRes.status === 429) err.transient = true;
        throw err;
      }
      const ab = await objRes.arrayBuffer();
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, Buffer.from(ab), { mode: 0o444 });
      downloadedCount += 1;
    }
  }
  await Promise.all(Array.from({ length: parallelLimit }, () => worker()));

  return { ok: true, destDir: rootDest, downloadedCount };
}

/**
 * Parse a raw 1184-byte AMD SEV-SNP hardware attestation report (`ATT_REPORT`).
 * Extracts guest policy flags (`debugDisabled`, `migrateDisabled`, `smtAllowed`),
 * 64-byte `report_data`, and 48-byte SHA-384 `launchMeasurementSha384`.
 */
export function parseRawSnpReport(rawInput) {
  const buf = Buffer.isBuffer(rawInput)
    ? rawInput
    : rawInput instanceof Uint8Array
      ? Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength)
      : Buffer.from(String(rawInput || ""), "base64");
  if (buf.byteLength < SNP_REPORT_MIN_BYTES) {
    throw new Error(
      `confidential-judge: invalid AMD SEV-SNP report length (${buf.byteLength} < ${SNP_REPORT_MIN_BYTES} bytes)`
    );
  }
  const version = buf.readUInt32LE(0);
  const policyLo = buf.readUInt32LE(SNP_REPORT_POLICY_OFFSET);
  const smtAllowed = ((policyLo >>> 16) & 1) === 1;
  const migrateDisabled = ((policyLo >>> 18) & 1) === 0;
  const debugDisabled = ((policyLo >>> 19) & 1) === 0;
  const reportDataHex = buf
    .subarray(SNP_REPORT_DATA_OFFSET, SNP_REPORT_DATA_OFFSET + SNP_REPORT_DATA_LENGTH)
    .toString("hex");
  const launchMeasurementSha384 = buf
    .subarray(SNP_REPORT_MEASUREMENT_OFFSET, SNP_REPORT_MEASUREMENT_OFFSET + SNP_REPORT_MEASUREMENT_LENGTH)
    .toString("hex");

  return {
    version,
    launchMeasurementSha384,
    reportDataHex,
    policyFlags: {
      debugDisabled,
      migrateDisabled,
      smtAllowed,
    },
    reportBytes: buf.byteLength,
  };
}

function decodeJwtPayloadBestEffort(tokenStr) {
  try {
    const parts = String(tokenStr || "").trim().split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    if (!json || typeof json !== "object") return null;
    return {
      hwmodel: json.hwmodel || null,
      swname: json.swname || null,
      secboot: json.secboot === true,
      dbgstat: json.dbgstat || null,
      imageDigest:
        (json.submods &&
          json.submods.container &&
          typeof json.submods.container.image_digest === "string" &&
          json.submods.container.image_digest) ||
        null,
    };
  } catch {
    return null;
  }
}

/**
 * Collect real AMD SEV-SNP hardware attestation evidence on a GCP Confidential VM:
 *   1. Reads raw hardware report from `reportFilePath` (`SEV_SNP_REPORT_PATH`), OR
 *      invokes `snpguest report` against `/dev/sev-guest` (failing closed with explicit
 *      `SNPGUEST_BINARY_MISSING` if `snpguest` is absent — zero silent crashes!).
 *   2. Enforces `policyFlags.debugDisabled === true` (fail-closed).
 *   3. Reads VCEK/ASK/ARK certificate chain PEM and optional GCP Confidential Space
 *      OIDC verifier claims token when present.
 */
export function collectGcpSevSnpEvidence({
  sevGuestDevice = "/dev/sev-guest",
  snpguestBin = process.env.SNPGUEST_BIN || "snpguest",
  sevReportBin = process.env.SEV_SNP_REPORT_BIN || "/usr/local/bin/sev-snp-report",
  requestDataHex = null,
  reportFilePath = process.env.SEV_SNP_REPORT_PATH || null,
  vcekCertChainPath = process.env.SEV_SNP_VCEK_CERT_CHAIN_PATH || null,
  csTokenPath = "/run/container_launcher/attestation_verifier_claims_token",
} = {}) {
  let rawReportBuf = null;
  let vcekCertChainPem = null;

  if (vcekCertChainPath && fs.existsSync(vcekCertChainPath)) {
    vcekCertChainPem = fs.readFileSync(vcekCertChainPath, "utf8").trim() || null;
  }

  let confidentialSpaceJwt = null;
  let confidentialSpaceClaims = null;
  if (csTokenPath && fs.existsSync(csTokenPath)) {
    const rawJwt = fs.readFileSync(csTokenPath, "utf8").trim();
    if (rawJwt) {
      confidentialSpaceJwt = rawJwt;
      confidentialSpaceClaims = decodeJwtPayloadBestEffort(rawJwt);
    }
  }

  let rawReportError = null;
  if (reportFilePath && fs.existsSync(reportFilePath)) {
    rawReportBuf = fs.readFileSync(reportFilePath);
  } else if (fs.existsSync(sevGuestDevice)) {
    const resolvedHelper =
      sevReportBin && fs.existsSync(sevReportBin) ? sevReportBin : findExecutableInPath("sev-snp-report");
    const resolvedSnpguest = findExecutableInPath(snpguestBin);
    if (!resolvedHelper && !resolvedSnpguest) {
      const err = new Error(
        `confidential-judge: neither "${sevReportBin}" nor "${snpguestBin}" binary found to query ${sevGuestDevice}; bake sev-snp-report/snpguest into the image, supply SEV_SNP_REPORT_PATH, or run on GCP Confidential Space`
      );
      err.code = "SNPGUEST_BINARY_MISSING";
      rawReportError = err;
    } else {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-snp-"));
      try {
        const reqBuf = Buffer.alloc(64, 0);
        if (requestDataHex && /^[0-9a-f]{1,128}$/i.test(String(requestDataHex).trim())) {
          const parsed = Buffer.from(String(requestDataHex).trim(), "hex");
          parsed.copy(reqBuf, 0, 0, Math.min(64, parsed.length));
        } else {
          crypto.randomBytes(32).copy(reqBuf, 0);
        }
        const reqPath = path.join(workDir, "request-data.bin");
        const repPath = path.join(workDir, "report.bin");
        fs.writeFileSync(reqPath, reqBuf, { mode: 0o600 });

        if (resolvedHelper) {
          try {
            execFileSync(resolvedHelper, [repPath, reqPath], {
              stdio: ["ignore", "pipe", "pipe"],
              timeout: 15_000,
            });
            rawReportBuf = fs.readFileSync(repPath);
          } catch (helperErr) {
            rawReportError = helperErr;
          }
        }
        if (!rawReportBuf && resolvedSnpguest) {
          execFileSync(resolvedSnpguest, ["report", repPath, reqPath], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 15_000,
          });
          rawReportBuf = fs.readFileSync(repPath);
          rawReportError = null;
        }

        if (rawReportBuf && !vcekCertChainPem && resolvedSnpguest) {
          const certDir = path.join(workDir, "certs");
          fs.mkdirSync(certDir, { recursive: true });
          try {
            execFileSync(resolvedSnpguest, ["certificates", "PEM", certDir], {
              stdio: ["ignore", "pipe", "pipe"],
              timeout: 15_000,
            });
            const pems = [];
            for (const fname of ["vcek.pem", "ask.pem", "ark.pem"]) {
              const p = path.join(certDir, fname);
              if (fs.existsSync(p)) {
                pems.push(fs.readFileSync(p, "utf8").trim());
              }
            }
            if (pems.length > 0) {
              vcekCertChainPem = pems.join("\n");
            }
          } catch {
            // Optional if operator supplies VCEK chain separately
          }
        }
      } catch (execErr) {
        rawReportError = execErr;
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  } else {
    const err = new Error(
      `confidential-judge: AMD SEV-SNP hardware device "${sevGuestDevice}" not found and no SEV_SNP_REPORT_PATH provided`
    );
    err.code = "SEV_SNP_DEVICE_UNAVAILABLE";
    rawReportError = err;
  }

  if (rawReportBuf) {
    const parsed = parseRawSnpReport(rawReportBuf);
    if (!parsed.policyFlags.debugDisabled) {
      const err = new Error("confidential-judge: refusing SEV-SNP hardware report with debug enabled");
      err.code = "DEBUG_ENABLED";
      throw err;
    }
    return {
      platform: TEE_PLATFORM_AMD_SEV_SNP,
      attestationSource: confidentialSpaceJwt ? "sev_snp_raw_and_confidential_space_oidc" : "sev_snp_raw",
      snpReportBase64: rawReportBuf.toString("base64"),
      launchMeasurementSha384: parsed.launchMeasurementSha384,
      reportDataHex: parsed.reportDataHex,
      policyFlags: parsed.policyFlags,
      vcekCertChainPem,
      confidentialSpaceJwt,
      confidentialSpaceClaims,
      collectedAt: new Date().toISOString(),
    };
  }

  // On hardened GCP Confidential Space production images, `/dev/sev-guest` is held
  // exclusively by the Confidential Space container launcher, which provides a
  // Google-signed hardware attestation JWT at `/run/container_launcher/attestation_verifier_claims_token`.
  if (confidentialSpaceJwt && confidentialSpaceClaims && typeof confidentialSpaceClaims === "object") {
    const hwmodel = String(confidentialSpaceClaims.hwmodel || "").trim();
    const dbgstat = String(confidentialSpaceClaims.dbgstat || "").trim();
    const secboot = confidentialSpaceClaims.secboot === true;
    if (dbgstat !== "disabled-since-boot") {
      const err = new Error(
        `confidential-judge: refusing Confidential Space token with dbgstat="${dbgstat}" (must be "disabled-since-boot")`
      );
      err.code = "DEBUG_ENABLED";
      throw err;
    }
    const csPlatform = mapConfidentialSpaceHwmodelToPlatform(hwmodel);
    if (!secboot || !csPlatform) {
      const err = new Error(
        `confidential-judge: refusing Confidential Space token (hwmodel="${hwmodel}", secboot=${secboot})`
      );
      err.code = "INVALID_CONFIDENTIAL_SPACE_CLAIMS";
      throw err;
    }
    return {
      platform: csPlatform,
      attestationSource: "gcp_confidential_space_oidc",
      snpReportBase64: null,
      launchMeasurementSha384: null,
      reportDataHex: null,
      policyFlags: {
        debugDisabled: true,
        migrateDisabled: true,
        smtAllowed: false,
        secboot: true,
        hwmodel,
      },
      vcekCertChainPem,
      confidentialSpaceJwt,
      confidentialSpaceClaims,
      collectedAt: new Date().toISOString(),
    };
  }

  throw rawReportError || new Error("confidential-judge: no AMD SEV-SNP hardware attestation evidence available");
}

/**
 * Exchange a GCP Confidential Space hardware-attested OIDC JWT
 * (`/run/container_launcher/attestation_verifier_claims_token`) for a scoped
 * federated GCP access token via STS (`https://sts.googleapis.com/v1/token`).
 *
 * This is the Stage 1 production organizer-blind key release mechanism: Cloud KMS
 * IAM conditions (`hwmodel == "GCP_AMD_SEV_SNP" && dbgstat == "disabled-since-boot"
 * && image_digest == "<pinned>"`) verify the hardware-signed token directly.
 */
export async function exchangeConfidentialSpaceTokenForGcpAccessToken({
  wipAudience,
  csTokenPath = "/run/container_launcher/attestation_verifier_claims_token",
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanAudience = String(wipAudience || "").trim();
  if (!cleanAudience || !/^\/\/iam\.googleapis\.com\/projects\/[^/\s]+\/locations\/global\/workloadIdentityPools\/[^/\s]+\/providers\/[^/\s]+$/.test(cleanAudience)) {
    throw new Error(`confidential-judge: invalid GCP Workload Identity Pool audience "${cleanAudience}"`);
  }
  if (!fs.existsSync(csTokenPath)) {
    const err = new Error(`confidential-judge: Confidential Space attestation token not found at ${csTokenPath}`);
    err.code = "CS_TOKEN_MISSING";
    throw err;
  }
  const subjectToken = fs.readFileSync(csTokenPath, "utf8").trim();
  if (!subjectToken) {
    const err = new Error("confidential-judge: Confidential Space attestation token file is empty");
    err.code = "CS_TOKEN_MISSING";
    throw err;
  }
  let res;
  try {
    res = await fetchImpl(
      "https://sts.googleapis.com/v1/token",
      withFetchTimeout({
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          audience: cleanAudience,
          grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
          requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
          scope: "https://www.googleapis.com/auth/cloud-platform",
          subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
          subjectToken,
        }),
      })
    );
  } catch (netErr) {
    const err = new Error(`GCP STS token exchange network error: ${(netErr && netErr.message) || netErr}`);
    err.transient = true;
    throw err;
  }
  const doc = await res.json().catch(() => null);
  if (!res.ok || !doc || typeof doc.access_token !== "string" || !doc.access_token) {
    const err = new Error(
      `GCP STS Confidential Space token exchange failed (HTTP ${res.status}): ${JSON.stringify(doc || {}).slice(0, 160)}`
    );
    if (res.status >= 500 || res.status === 429) err.transient = true;
    throw err;
  }
  return doc.access_token;
}

/**
 * Fetch a short-lived GCP OAuth2 access token:
 *   1. If `wipAudience` / `GCP_WIP_AUDIENCE` is set -> exchanges hardware-attested
 *      Confidential Space JWT via GCP STS (Stage 1 organizer-blind production path).
 *   2. Else if `GCP_KMS_ACCESS_TOKEN` is set -> uses injected federated token.
 *   3. Else -> fetches GCE instance metadata SA token (staging / bring-up mode).
 */
export async function fetchGcpInstanceMetadataToken({ fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      withFetchTimeout({
        method: "GET",
        headers: { "Metadata-Flavor": "Google" },
      })
    );
  } catch (netErr) {
    const err = new Error(`GCP metadata token network error: ${(netErr && netErr.message) || netErr}`);
    err.transient = true;
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`GCP metadata token fetch failed (HTTP ${res.status}): ${text.slice(0, 160)}`);
    if (res.status >= 500 || res.status === 429) err.transient = true;
    throw err;
  }
  const doc = await res.json();
  if (!doc || typeof doc.access_token !== "string" || !doc.access_token) {
    throw new Error("GCP metadata server returned no access_token");
  }
  return doc.access_token;
}

export async function fetchGcpSecretManagerSecret({
  projectId = process.env.GCP_PROJECT || "",
  secretName,
  accessTokenProvider = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanSecret = String(secretName || "").trim();
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(cleanSecret)) {
    throw new Error(`confidential-judge: invalid Secret Manager secret name "${cleanSecret}"`);
  }
  let cleanProject = String(projectId || "").trim();
  if (!cleanProject) {
    const pRes = await fetchImpl(
      "http://metadata.google.internal/computeMetadata/v1/project/project-id",
      withFetchTimeout({ method: "GET", headers: { "Metadata-Flavor": "Google" } })
    );
    if (!pRes.ok) {
      throw new Error(`confidential-judge: failed to read GCP project ID from metadata (HTTP ${pRes.status})`);
    }
    cleanProject = (await pRes.text()).trim();
  }
  if (!/^[a-z][a-z0-9-]{4,62}$/.test(cleanProject)) {
    throw new Error(`confidential-judge: invalid GCP project ID "${cleanProject}"`);
  }
  const token =
    typeof accessTokenProvider === "function"
      ? await accessTokenProvider()
      : await fetchGcpInstanceMetadataToken({ fetchImpl });
  const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(cleanProject)}/secrets/${encodeURIComponent(cleanSecret)}/versions/latest:access`;
  const res = await fetchImpl(
    url,
    withFetchTimeout({
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    })
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    const err = new Error(`GCP Secret Manager access failed (HTTP ${res.status}): ${txt.slice(0, 160)}`);
    if (res.status >= 500 || res.status === 429) err.transient = true;
    throw err;
  }
  const doc = await res.json();
  const dataB64 = String((doc && doc.payload && doc.payload.data) || "").trim();
  if (!dataB64) {
    throw new Error("GCP Secret Manager returned empty secret payload");
  }
  return Buffer.from(dataB64, "base64").toString("utf8").trim();
}

export async function fetchGcpAccessToken({
  wipAudience = process.env.GCP_WIP_AUDIENCE || "",
  csTokenPath = "/run/container_launcher/attestation_verifier_claims_token",
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanWip = String(wipAudience || "").trim();
  if (cleanWip) {
    return exchangeConfidentialSpaceTokenForGcpAccessToken({
      wipAudience: cleanWip,
      csTokenPath,
      fetchImpl,
    });
  }
  const envTok = String(process.env.GCP_KMS_ACCESS_TOKEN || "").trim();
  if (envTok) return envTok;
  return fetchGcpInstanceMetadataToken({ fetchImpl });
}

export const fetchGcpMetadataAccessToken = (fetchImpl = globalThis.fetch) =>
  fetchGcpAccessToken({ fetchImpl });

/**
 * Create a GCP Cloud KMS HSM Asymmetric Decrypt unwrapper (`RSA_DECRYPT_OAEP_{2048,3072,4096}_SHA256`,
 * strictly failing closed unless `protectionLevel === "HSM"`).
 */
export function createGcpCloudKmsUnwrapper({
  kmsKeyVersion,
  wipAudience = process.env.GCP_WIP_AUDIENCE || "",
  csTokenPath = "/run/container_launcher/attestation_verifier_claims_token",
  accessTokenProvider = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanResource = String(kmsKeyVersion || "").trim();
  if (!GCP_KMS_KEY_VERSION_RX.test(cleanResource)) {
    throw new Error(
      `confidential-judge: invalid GCP Cloud KMS cryptoKeyVersion resource "${cleanResource}"`
    );
  }
  const getToken =
    typeof accessTokenProvider === "function"
      ? accessTokenProvider
      : () => fetchGcpAccessToken({ wipAudience, csTokenPath, fetchImpl });
  let cachedPublicKeyInfo = null;

  async function getPublicKeyInfo() {
    if (cachedPublicKeyInfo) return cachedPublicKeyInfo;
    const token = await getToken();
    let res;
    try {
      res = await fetchImpl(
        `https://cloudkms.googleapis.com/v1/${cleanResource}/publicKey`,
        withFetchTimeout({
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        })
      );
    } catch (netErr) {
      const err = new Error(`Cloud KMS getPublicKey network error: ${(netErr && netErr.message) || netErr}`);
      err.transient = true;
      throw err;
    }
    const doc = await res.json().catch(() => null);
    if (!res.ok || !doc || typeof doc.pem !== "string") {
      const err = new Error(
        `Cloud KMS getPublicKey failed (HTTP ${res.status}): ${JSON.stringify(doc || {}).slice(0, 180)}`
      );
      if (res.status >= 500 || res.status === 429) err.transient = true;
      throw err;
    }
    // Fail-closed HSM & algorithm enforcement (NEVER default missing protectionLevel to HSM!)
    if (doc.protectionLevel !== "HSM") {
      const err = new Error(
        `Cloud KMS key MUST use protectionLevel="HSM" (got "${String(doc.protectionLevel || "(missing)")}")`
      );
      err.code = "KMS_NOT_HSM_BACKED";
      throw err;
    }
    if (!ALLOWED_KMS_ALGORITHMS_RX.test(String(doc.algorithm || ""))) {
      const err = new Error(
        `Cloud KMS key algorithm "${String(doc.algorithm || "(missing)")}" is not allowed (expected RSA_DECRYPT_OAEP_{2048,3072,4096}_SHA256)`
      );
      err.code = "KMS_UNSUPPORTED_ALGORITHM";
      throw err;
    }

    const pemRaw = String(doc.pem);
    const pemTrim = pemRaw.trim();
    const pubObj = crypto.createPublicKey(pemTrim);
    const modLen = pubObj.asymmetricKeyDetails && pubObj.asymmetricKeyDetails.modulusLength;
    if (pubObj.asymmetricKeyType !== "rsa" || !modLen || modLen < 2048) {
      throw new Error(`Cloud KMS key must be RSA >= 2048 bits (got ${pubObj.asymmetricKeyType}/${modLen || 0})`);
    }
    const spkiDerSha256 = sha256Hex(pubObj.export({ type: "spki", format: "der" }));
    cachedPublicKeyInfo = Object.freeze({
      kmsKeyVersion: cleanResource,
      publicKeyPem: pemTrim,
      publicKeySha256: sha256Hex(pemTrim),
      publicKeyRawSha256: sha256Hex(pemRaw),
      spkiDerSha256,
      algorithm: String(doc.algorithm),
      protectionLevel: "HSM",
      modulusLength: modLen,
    });
    return cachedPublicKeyInfo;
  }

  async function unwrapAesKey(wrappedKeyBuffer) {
    const wrappedBuf = Buffer.isBuffer(wrappedKeyBuffer)
      ? wrappedKeyBuffer
      : Buffer.from(wrappedKeyBuffer);
    if (wrappedBuf.byteLength === 0) {
      throw new Error("Cloud KMS unwrapAesKey requires non-empty wrappedKeyBuffer");
    }
    const token = await getToken();
    let res;
    try {
      res = await fetchImpl(
        `https://cloudkms.googleapis.com/v1/${cleanResource}:asymmetricDecrypt`,
        withFetchTimeout({
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            ciphertext: wrappedBuf.toString("base64"),
          }),
        })
      );
    } catch (netErr) {
      const err = new Error(`Cloud KMS asymmetricDecrypt network error: ${(netErr && netErr.message) || netErr}`);
      err.transient = true;
      throw err;
    }
    const doc = await res.json().catch(() => null);
    if (!res.ok || !doc || typeof doc.plaintext !== "string") {
      const err = new Error(
        `Cloud KMS asymmetricDecrypt denied (HTTP ${res.status}): ${JSON.stringify(doc || {}).slice(0, 180)}`
      );
      err.code = "KMS_UNWRAP_FAILED";
      if (res.status >= 500 || res.status === 429) err.transient = true;
      throw err;
    }
    const aesKey = Buffer.from(doc.plaintext, "base64");
    if (aesKey.byteLength !== 32) {
      aesKey.fill(0);
      const err = new Error(`Cloud KMS returned invalid AES key length (${aesKey.byteLength})`);
      err.code = "KMS_INVALID_WRAPPED_KEY";
      throw err;
    }
    return aesKey;
  }

  return {
    kmsKeyVersion: cleanResource,
    getPublicKeyInfo,
    unwrapAesKey,
  };
}

/**
 * Publish a verified active AMD SEV-SNP attestation snapshot + public encryption key
 * to `POST /v1/judge/confidential/attestation/publish`.
 */
export async function publishConfidentialAttestation({
  endpoint,
  secret,
  attestationPayload,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("confidential-judge: CONFIDENTIAL_JUDGE_SECRET (>= 16 chars) is required");
  }
  const res = await fetchImpl(
    `${base}/v1/judge/confidential/attestation/publish`,
    withFetchTimeout({
      method: "POST",
      headers: {
        Authorization: `Bearer ${String(secret).trim()}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(attestationPayload),
    })
  );
  const doc = await res.json().catch(() => null);
  if (!res.ok || !doc || !doc.ok) {
    throw new Error(
      `Attestation publish failed (HTTP ${res.status}): ${JSON.stringify(doc || {}).slice(0, 200)}`
    );
  }
  return doc;
}

async function readBoundedResponseBytes(res, maxBytes) {
  const cl = Number(res.headers && res.headers.get ? res.headers.get("content-length") : NaN);
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, overflow: true, bytes: null };
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) return { ok: false, overflow: true, bytes: null };
    return { ok: true, overflow: false, bytes: Buffer.from(ab) };
  }
  const reader = res.body.getReader();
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
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return { ok: true, overflow: false, bytes: Buffer.concat(chunks, total) };
}

function assertSafeConfidentialJobUrls(job) {
  const subId = String((job && job.submissionId) || "");
  if (!VALID_SUB_ID_RX.test(subId)) {
    throw new Error(`Refusing untrusted confidential job submissionId "${subId || "unknown"}"`);
  }
  const envMatch = SAFE_CONFIDENTIAL_ENVELOPE_URL_RX.exec(String(job.envelopeUrl || ""));
  const resMatch = SAFE_CONFIDENTIAL_RESULT_URL_RX.exec(String(job.resultUrl || ""));
  if (!envMatch || !resMatch || envMatch[1] !== subId || resMatch[1] !== subId) {
    throw new Error(`Refusing untrusted confidential job URLs for ${subId}`);
  }
  if (job.replaysUrl) {
    const repMatch = SAFE_CONFIDENTIAL_REPLAYS_URL_RX.exec(String(job.replaysUrl));
    if (!repMatch || repMatch[1] !== subId) {
      throw new Error(`Refusing untrusted confidential job replaysUrl for ${subId}`);
    }
  }
}

/**
 * Download a claimed confidential ciphertext envelope strictly into RAM across all 3
 * gateway storage backends (`kv-json`, `kv-binary`, `r2`), fail-closed verifying
 * `ciphertextSha256` before returning.
 */
export async function downloadConfidentialEnvelopeInMemory({
  endpoint,
  secret,
  job,
  allowEnvelopeHeaderShaFallback = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateEndpointUrl(endpoint);
  assertSafeConfidentialJobUrls(job);

  const expectedSha = String(job.ciphertextSha256 || "").trim().toLowerCase();
  if (!HEX_64_RX.test(expectedSha) && !allowEnvelopeHeaderShaFallback) {
    return {
      ok: false,
      transient: false,
      failureCode: "CIPHERTEXT_SHA_MISSING",
      failureReason: "Claimed confidential job missing valid 64-hex ciphertextSha256",
    };
  }

  let envRes;
  try {
    envRes = await fetchImpl(
      `${base}${job.envelopeUrl}`,
      withFetchTimeout({
        method: "GET",
        headers: {
          Authorization: `Bearer ${String(secret).trim()}`,
          Accept: "application/octet-stream, application/json",
        },
      })
    );
  } catch (netErr) {
    const err = new Error(
      `Transient confidential envelope download error for ${job.submissionId}: ${(netErr && netErr.message) || netErr}`
    );
    err.transient = true;
    throw err;
  }

  if (envRes.status >= 500 || envRes.status === 429) {
    const err = new Error(
      `Transient confidential envelope download HTTP ${envRes.status} for ${job.submissionId}`
    );
    err.transient = true;
    throw err;
  }
  if (!envRes.ok) {
    return {
      ok: false,
      transient: false,
      failureCode: "ENVELOPE_DOWNLOAD_FAILED",
      failureReason: `Gateway returned HTTP ${envRes.status} when fetching confidential envelope`,
    };
  }

  const bounded = await readBoundedResponseBytes(envRes, MAX_ENVELOPE_DOWNLOAD_BYTES);
  if (!bounded.ok || !bounded.bytes) {
    return {
      ok: false,
      transient: false,
      failureCode: "ENVELOPE_TOO_LARGE",
      failureReason: "Downloaded confidential envelope exceeded maximum allowed byte limit",
    };
  }

  const contentType = String(envRes.headers.get("content-type") || "").toLowerCase();
  const storageBackend = String(envRes.headers.get("x-storage-backend") || job.storageBackend || "kv-json");
  const headerSha = String(envRes.headers.get("x-ciphertext-sha256") || "").trim().toLowerCase();

  let envelope;
  let ciphertextBuffer;

  if (contentType.includes("application/json")) {
    try {
      envelope = JSON.parse(bounded.bytes.toString("utf8"));
    } catch {
      bounded.bytes.fill(0);
      return {
        ok: false,
        transient: false,
        failureCode: "ENVELOPE_INVALID_JSON",
        failureReason: "Confidential kv-json envelope was not valid JSON",
      };
    }
    bounded.bytes.fill(0);
    const cipherB64 =
      envelope && envelope.schema === TEE_ENVELOPE_SCHEMA
        ? envelope.ciphertextBase64
        : envelope && envelope.payload && envelope.payload.ciphertextBase64;
    if (typeof cipherB64 !== "string" || !cipherB64) {
      return {
        ok: false,
        transient: false,
        failureCode: "ENVELOPE_MISSING_CIPHERTEXT",
        failureReason: "Confidential kv-json envelope missing ciphertextBase64",
      };
    }
    ciphertextBuffer = Buffer.from(cipherB64, "base64");
    envelope = { ...envelope, ciphertextBuffer };
    delete envelope.ciphertextBase64;
  } else {
    const hdrB64 = String(envRes.headers.get("x-envelope-header-base64") || "").trim();
    if (!hdrB64) {
      bounded.bytes.fill(0);
      return {
        ok: false,
        transient: false,
        failureCode: "ENVELOPE_HEADER_MISSING",
        failureReason: "Binary confidential envelope response missing X-Envelope-Header-Base64",
      };
    }
    let headerObj;
    try {
      headerObj = JSON.parse(Buffer.from(hdrB64, "base64").toString("utf8"));
    } catch {
      bounded.bytes.fill(0);
      return {
        ok: false,
        transient: false,
        failureCode: "ENVELOPE_HEADER_INVALID",
        failureReason: "Invalid base64/JSON in X-Envelope-Header-Base64",
      };
    }
    ciphertextBuffer = bounded.bytes;
    envelope = { ...headerObj, ciphertextBuffer };
  }

  const envelopeCipherSha = String(
    (envelope &&
      (envelope.ciphertextSha256 ||
        (envelope.payload && envelope.payload.ciphertextSha256))) ||
      ""
  )
    .trim()
    .toLowerCase();
  const effectiveExpectedSha = HEX_64_RX.test(expectedSha)
    ? expectedSha
    : HEX_64_RX.test(headerSha)
      ? headerSha
      : envelopeCipherSha;
  if (!HEX_64_RX.test(effectiveExpectedSha)) {
    ciphertextBuffer.fill(0);
    return {
      ok: false,
      transient: false,
      failureCode: "CIPHERTEXT_SHA_MISSING",
      failureReason: "Confidential envelope missing valid 64-hex ciphertextSha256",
    };
  }

  const actualSha = sha256Hex(ciphertextBuffer);
  if (
    !timingSafeHexEqual(actualSha, effectiveExpectedSha) ||
    (headerSha && !timingSafeHexEqual(actualSha, headerSha)) ||
    (envelopeCipherSha && !timingSafeHexEqual(actualSha, envelopeCipherSha))
  ) {
    ciphertextBuffer.fill(0);
    return {
      ok: false,
      transient: false,
      failureCode: "CIPHERTEXT_SHA_MISMATCH",
      failureReason: `Confidential ciphertext SHA-256 mismatch (${actualSha.slice(0, 12)} != ${effectiveExpectedSha.slice(0, 12)})`,
    };
  }

  let zeroized = false;
  return {
    ok: true,
    storageBackend,
    envelope,
    ciphertextBuffer,
    ciphertextSha256: actualSha,
    zeroize() {
      if (!zeroized) {
        ciphertextBuffer.fill(0);
        zeroized = true;
      }
    },
  };
}

function extractEnvelopeCryptoParts(envelope) {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("confidential-judge: envelope must be an object");
  }
  const ciphertext =
    envelope.ciphertextBuffer instanceof Uint8Array
      ? Buffer.from(
          envelope.ciphertextBuffer.buffer,
          envelope.ciphertextBuffer.byteOffset,
          envelope.ciphertextBuffer.byteLength
        )
      : Buffer.from(
          String(
            envelope.schema === TEE_ENVELOPE_SCHEMA
              ? envelope.ciphertextBase64 || ""
              : (envelope.payload && envelope.payload.ciphertextBase64) || ""
          ),
          "base64"
        );

  if (envelope.schema === TEE_ENVELOPE_SCHEMA) {
    return {
      schema: TEE_ENVELOPE_SCHEMA,
      isLegacy: false,
      keyWrapAlg: envelope.keyWrapAlg,
      cipherAlg: envelope.cipherAlg,
      measurementSha256: String(envelope.measurementSha256 || "").trim().toLowerCase(),
      launchMeasurementSha384: String(
        envelope.launchMeasurementSha384 || envelope.measurementSha384 || ""
      )
        .trim()
        .toLowerCase(),
      pkTeeSha256: String(envelope.pkTeeSha256 || "").trim().toLowerCase(),
      pkSeasonSha256: String(envelope.pkSeasonSha256 || "").trim().toLowerCase(),
      wrappedKey: Buffer.from(String(envelope.wrappedKeyBase64 || ""), "base64"),
      iv: Buffer.from(String(envelope.ivBase64 || ""), "base64"),
      authTag: Buffer.from(String(envelope.authTagBase64 || ""), "base64"),
      aadBuf: Buffer.from(String(envelope.aad || ""), "utf8"),
      ciphertext,
      ciphertextSha256: String(envelope.ciphertextSha256 || "").trim().toLowerCase(),
    };
  }
  if (envelope.schema === LEGACY_TEE_ENVELOPE_SCHEMA && envelope.crypto && envelope.tee && envelope.payload) {
    return {
      schema: LEGACY_TEE_ENVELOPE_SCHEMA,
      isLegacy: true,
      keyWrapAlg: envelope.crypto.keyWrapAlg,
      cipherAlg: envelope.crypto.cipherAlg,
      measurementSha256: String(envelope.tee.measurementSha256 || "").trim().toLowerCase(),
      launchMeasurementSha384: "",
      pkTeeSha256: String(envelope.tee.pkTeeFingerprintSha256 || "").trim().toLowerCase(),
      pkSeasonSha256: "",
      wrappedKey: Buffer.from(String(envelope.crypto.wrappedKeyBase64 || ""), "base64"),
      iv: Buffer.from(String(envelope.crypto.ivBase64 || ""), "base64"),
      authTag: Buffer.from(String(envelope.crypto.authTagBase64 || ""), "base64"),
      aadBuf: Buffer.from(String(envelope.crypto.aadBase64 || ""), "base64"),
      ciphertext,
      ciphertextSha256: String(envelope.payload.ciphertextSha256 || "").trim().toLowerCase(),
    };
  }
  throw new Error(`confidential-judge: unsupported envelope schema "${String(envelope.schema)}"`);
}

function assertIndependentMeasurements({
  isLegacy,
  meas256,
  meas384,
  target256,
  target384,
  acceptedHistorical256 = null,
  acceptedHistorical384 = null,
  label,
}) {
  const has256 = HEX_64_RX.test(target256);
  const has384 = HEX_96_RX.test(target384);
  if (!has256 && !has384) return;

  const matchesHist256 =
    HEX_64_RX.test(meas256) &&
    Array.isArray(acceptedHistorical256) &&
    acceptedHistorical256.some((cand) => HEX_64_RX.test(cand) && timingSafeHexEqual(meas256, cand));
  const matchesHist384 =
    HEX_96_RX.test(meas384) &&
    Array.isArray(acceptedHistorical384) &&
    acceptedHistorical384.some((cand) => HEX_96_RX.test(cand) && timingSafeHexEqual(meas384, cand));

  if (isLegacy) {
    if (HEX_96_RX.test(meas256)) {
      const ok384 =
        (has384 && timingSafeHexEqual(meas256, target384)) ||
        (Array.isArray(acceptedHistorical384) &&
          acceptedHistorical384.some((cand) => HEX_96_RX.test(cand) && timingSafeHexEqual(meas256, cand)));
      if (!ok384) {
        const err = new Error(`confidential-judge: ${label} legacy SHA-384 measurement mismatch`);
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
      return;
    }
    if (HEX_64_RX.test(meas256)) {
      const ok256 = (has256 && timingSafeHexEqual(meas256, target256)) || matchesHist256;
      if (!ok256) {
        const err = new Error(`confidential-judge: ${label} legacy SHA-256 measurement mismatch`);
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
      if (has384 && !matchesHist256) {
        const err = new Error(`confidential-judge: ${label} legacy envelope missing SHA-384 launch measurement`);
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
      return;
    }
    const err = new Error(`confidential-judge: ${label} legacy envelope missing valid measurement`);
    err.code = "MEASUREMENT_MISMATCH";
    throw err;
  }

  let matchedActive256 = false;
  if (has256) {
    matchedActive256 = HEX_64_RX.test(meas256) && timingSafeHexEqual(meas256, target256);
    if (!matchedActive256 && !matchesHist256) {
      const err = new Error(`confidential-judge: ${label} SHA-256 measurement does not match active TEE enclave`);
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
  }
  if (has384) {
    // When an envelope matched an audited historical OCI digest (e.g. uploaded against GCP
    // Confidential Space container OIDC where launchMeasurementSha384 is empty, or prior VM build),
    // verify meas384 if present in the envelope; keep strict active-384 requirement on active-256 envelopes.
    if (!matchedActive256 && matchesHist256 && !meas384) {
      return;
    }
    const ok384 = (HEX_96_RX.test(meas384) && timingSafeHexEqual(meas384, target384)) || matchesHist384;
    if (!ok384) {
      const err = new Error(`confidential-judge: ${label} SHA-384 launch measurement does not match active TEE enclave`);
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
  }
}

function parseAndVerifyAuthenticatedAad({
  parts,
  targetMeas256,
  targetMeas384,
  acceptedHistorical256 = null,
  acceptedHistorical384 = null,
  acceptedKeyDigests,
}) {
  let aadObj;
  try {
    aadObj = JSON.parse(parts.aadBuf.toString("utf8"));
  } catch {
    const err = new Error("confidential-judge: envelope GCM AAD is not valid JSON");
    err.code = "AAD_INVALID";
    throw err;
  }
  if (!aadObj || typeof aadObj !== "object" || Array.isArray(aadObj)) {
    const err = new Error("confidential-judge: envelope GCM AAD must be a JSON object");
    err.code = "AAD_INVALID";
    throw err;
  }

  const aadMeas256 = String(aadObj.measurementSha256 || aadObj.allowedMeasurementSha256 || "")
    .trim()
    .toLowerCase();
  const aadMeas384 = String(
    aadObj.launchMeasurementSha384 || aadObj.allowedLaunchMeasurementSha384 || aadObj.measurementSha384 || ""
  )
    .trim()
    .toLowerCase();

  assertIndependentMeasurements({
    isLegacy: parts.isLegacy,
    meas256: aadMeas256,
    meas384: aadMeas384,
    target256: targetMeas256,
    target384: targetMeas384,
    acceptedHistorical256,
    acceptedHistorical384,
    label: "authenticated AAD",
  });

  // Prevent an untrusted gateway from rewriting outer envelope measurement headers
  // to a different allowlisted historical digest than what GCM AAD authenticated.
  if (!parts.isLegacy) {
    if (HEX_64_RX.test(parts.measurementSha256) && HEX_64_RX.test(aadMeas256)) {
      if (!timingSafeHexEqual(parts.measurementSha256, aadMeas256)) {
        const err = new Error(
          "confidential-judge: outer envelope SHA-256 measurement disagrees with authenticated AAD"
        );
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
    }
    if (HEX_96_RX.test(parts.launchMeasurementSha384) && HEX_96_RX.test(aadMeas384)) {
      if (!timingSafeHexEqual(parts.launchMeasurementSha384, aadMeas384)) {
        const err = new Error(
          "confidential-judge: outer envelope SHA-384 launch measurement disagrees with authenticated AAD"
        );
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
    }
  }

  if (Array.isArray(acceptedKeyDigests) && acceptedKeyDigests.length > 0) {
    const aadKeySha = String(
      aadObj.pkSeasonSha256 || aadObj.pkTeeSha256 || aadObj.pkTeeFingerprintSha256 || ""
    )
      .trim()
      .toLowerCase();
    const okKey = acceptedKeyDigests.some((cand) => cand && timingSafeHexEqual(aadKeySha, cand));
    if (!okKey) {
      const err = new Error("confidential-judge: authenticated AAD public key digest does not match active key");
      err.code = "KEY_MISMATCH";
      throw err;
    }
  }
  return aadObj;
}

/**
 * Decrypt a confidential ciphertext envelope strictly inside encrypted RAM (`diskWrites === 0`).
 *
 * Enforces:
 *   - Independent SHA-256 AND SHA-384 measurement checks on BOTH outer envelope AND
 *     GCM-authenticated AAD JSON (untrusted gateway cannot rewrite outer headers!).
 *   - Public key digest verification on BOTH outer envelope AND authenticated AAD BEFORE
 *     invoking Cloud KMS `asymmetricDecrypt` or Season Key Vault unwrap.
 *   - Optional `allowHistoricalMeasurements` (enabled ONLY for cross-day retained `battle_pool`
 *     confidential models) accepts audited prior in-season GHCR judge digests under the same
 *     season key while still enforcing AAD===outer digest equality and KMS hardware attestation.
 */
export async function decryptConfidentialEnvelopeInMemory({
  envelope,
  enclave = null,
  seasonKeyVault = null,
  gcpKmsUnwrapper = null,
  teePlatform = TEE_PLATFORM_AMD_SEV_SNP,
  expectedMeasurementSha256 = null,
  expectedLaunchMeasurementSha384 = null,
  allowHistoricalMeasurements = false,
  acceptedHistoricalMeasurementsSha256 = null,
  acceptedHistoricalLaunchMeasurementsSha384 = null,
  nowMs = undefined,
} = {}) {
  const parts = extractEnvelopeCryptoParts(envelope);
  if (parts.keyWrapAlg !== "RSA-OAEP-SHA256" || parts.cipherAlg !== "AES-256-GCM") {
    throw new Error("confidential-judge: unsupported envelope cryptographic algorithms");
  }
  if (parts.iv.length !== 12 || parts.authTag.length !== 16 || parts.wrappedKey.length === 0) {
    throw new Error("confidential-judge: malformed envelope cryptographic parameters");
  }
  const actualCipherSha = sha256Hex(parts.ciphertext);
  if (!timingSafeHexEqual(actualCipherSha, parts.ciphertextSha256)) {
    const err = new Error("confidential-judge: ciphertext integrity hash mismatch");
    err.code = "CIPHERTEXT_CORRUPTED";
    throw err;
  }

  // Enforce expected SHA-256 AND SHA-384 independently (checked even if only SHA-384 is configured!)
  const targetMeas256 = String(
    expectedMeasurementSha256 || (enclave && enclave.measurementSha256) || ""
  )
    .trim()
    .toLowerCase();
  const targetMeas384 = String(
    expectedLaunchMeasurementSha384 || (enclave && enclave.launchMeasurementSha384) || ""
  )
    .trim()
    .toLowerCase();

  const acceptedHistorical256 = allowHistoricalMeasurements
    ? [
        ...SEASON_HISTORICAL_TEE_MEASUREMENTS_SHA256,
        ...(Array.isArray(acceptedHistoricalMeasurementsSha256)
          ? acceptedHistoricalMeasurementsSha256
          : []),
      ]
        .map((s) => String(s || "").trim().toLowerCase())
        .filter((s) => HEX_64_RX.test(s))
    : null;
  const acceptedHistorical384 = allowHistoricalMeasurements
    ? (Array.isArray(acceptedHistoricalLaunchMeasurementsSha384)
        ? acceptedHistoricalLaunchMeasurementsSha384
        : []
      )
        .map((s) => String(s || "").trim().toLowerCase())
        .filter((s) => HEX_96_RX.test(s))
    : null;

  assertIndependentMeasurements({
    isLegacy: parts.isLegacy,
    meas256: parts.measurementSha256,
    meas384: parts.launchMeasurementSha384,
    target256: targetMeas256,
    target384: targetMeas384,
    acceptedHistorical256,
    acceptedHistorical384,
    label: "outer envelope",
  });

  // Path 1: Production GCP Cloud KMS HSM Asymmetric Decrypt inside AMD SEV-SNP CVM RAM
  if (gcpKmsUnwrapper) {
    const kmsPub = await gcpKmsUnwrapper.getPublicKeyInfo();
    const acceptedKmsDigests = [kmsPub.publicKeySha256, kmsPub.publicKeyRawSha256, kmsPub.spkiDerSha256].filter(Boolean);
    const outerKeySha = parts.pkSeasonSha256 || parts.pkTeeSha256;
    if (!acceptedKmsDigests.some((d) => timingSafeHexEqual(outerKeySha, d))) {
      const err = new Error("confidential-judge: envelope public key digest does not match Cloud KMS key");
      err.code = "KEY_MISMATCH";
      throw err;
    }
    parseAndVerifyAuthenticatedAad({
      parts,
      targetMeas256,
      targetMeas384,
      acceptedHistorical256,
      acceptedHistorical384,
      acceptedKeyDigests: acceptedKmsDigests,
    });

    let aesKey = null;
    try {
      aesKey = await gcpKmsUnwrapper.unwrapAesKey(parts.wrappedKey);
      const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, parts.iv);
      decipher.setAAD(parts.aadBuf);
      decipher.setAuthTag(parts.authTag);
      const plaintextBuffer = Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
      let zeroized = false;
      return {
        plaintextBuffer,
        aad: parts.aadBuf.toString("utf8"),
        ciphertextSha256: actualCipherSha,
        byteLength: plaintextBuffer.byteLength,
        unwrapMode: "gcp-cloud-kms-sev-snp",
        diskWrites: 0,
        zeroize() {
          if (!zeroized) {
            plaintextBuffer.fill(0);
            zeroized = true;
          }
        },
      };
    } finally {
      if (aesKey) aesKey.fill(0);
    }
  }

  // Path 2: Attested Season Key Vault (enclave presents fresh SEV-SNP report -> HSM re-wraps AES key)
  if (enclave && seasonKeyVault && parts.schema === TEE_ENVELOPE_SCHEMA) {
    const vaultPemRawSha = seasonKeyVault.pkSeasonSha256;
    const vaultPemTrimSha = sha256Hex(String(seasonKeyVault.pkSeasonPem || "").trim());
    const acceptedVaultDigests = [vaultPemRawSha, vaultPemTrimSha];
    const envKeySha = parts.pkSeasonSha256 || parts.pkTeeSha256;
    const matchesVaultKey = acceptedVaultDigests.some((d) => timingSafeHexEqual(envKeySha, d));
    if (matchesVaultKey) {
      parseAndVerifyAuthenticatedAad({
        parts,
        targetMeas256,
        targetMeas384,
        acceptedHistorical256,
        acceptedHistorical384,
        acceptedKeyDigests: acceptedVaultDigests,
      });
      const normalizedForVault = {
        ...envelope,
        pkSeasonSha256: vaultPemRawSha,
        ciphertextBuffer: parts.ciphertext,
      };
      const handle = enclave.decryptWithSeasonKeyVault(normalizedForVault, seasonKeyVault, { nowMs });
      return {
        ...handle,
        unwrapMode: TEE_SEASON_KEY_MODE,
        diskWrites: enclave.stats.diskWrites,
      };
    }
  }

  // Path 3: Direct Ephemeral Enclave Key
  if (enclave && parts.schema === TEE_ENVELOPE_SCHEMA) {
    const encPemRawSha = enclave.pkTeeSha256;
    const encPemTrimSha = sha256Hex(String(enclave.pkTeePem || "").trim());
    const acceptedEnclaveDigests = [encPemRawSha, encPemTrimSha];
    const matchesEnclaveKey = acceptedEnclaveDigests.some((d) => timingSafeHexEqual(parts.pkTeeSha256, d));
    if (matchesEnclaveKey) {
      parseAndVerifyAuthenticatedAad({
        parts,
        targetMeas256,
        targetMeas384,
        acceptedHistorical256,
        acceptedHistorical384,
        acceptedKeyDigests: acceptedEnclaveDigests,
      });
      const handle = enclave.decryptSubmissionInMemory({
        ...envelope,
        pkTeeSha256: encPemRawSha,
        ciphertextBuffer: parts.ciphertext,
      });
      return {
        ...handle,
        unwrapMode: "ephemeral-enclave",
        diskWrites: enclave.stats.diskWrites,
      };
    }
  }

  const err = new Error("confidential-judge: no matching enclave or KMS key unwrapper available for envelope");
  err.code = "KEY_MISMATCH";
  throw err;
}

function buildNormalizedZipEntries(rawEntries) {
  const entries = new Map();
  for (const [rawName, u8] of Object.entries(rawEntries)) {
    if (rawName.endsWith("/")) continue;
    const normRes = normalizeRelPath(rawName);
    const key = normRes.ok ? normRes.path : String(rawName);
    entries.set(key, u8 instanceof Uint8Array ? u8 : new Uint8Array(u8));
  }
  if (!entries.has("manifest.json")) {
    const manifestKeys = [...entries.keys()].filter(
      (k) => k.endsWith("/manifest.json") && k.split("/").length === 2
    );
    if (manifestKeys.length === 1) {
      const prefix = `${manifestKeys[0].split("/")[0]}/`;
      const stripped = new Map();
      for (const [k, v] of entries.entries()) {
        if (k.startsWith(prefix)) stripped.set(k.slice(prefix.length), v);
      }
      return stripped;
    }
  }
  return entries;
}

/**
 * Pure in-RAM static compliance & ONNX security pre-flight audit (ZERO disk writes!).
 * Uses a pre-decompression filter to prevent ZIP-bomb OOM and unconditionally zeroizes
 * all extracted buffers in `finally`.
 */
export async function auditPlaintextSubmissionInMemory(zipBuffer) {
  if (!isZipMagic(zipBuffer)) {
    return {
      ok: false,
      failureCode: "INVALID_SUBMISSION_ZIP",
      failureReason: "Decrypted payload is not a valid .zip archive (missing PK\\x03\\x04 header)",
      normalizedManifest: {},
      metrics: {},
    };
  }
  if (zipBuffer.byteLength > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    return {
      ok: false,
      failureCode: "PACKAGE_TOO_LARGE",
      failureReason: `Decrypted submission.zip (${zipBuffer.byteLength} bytes) exceeds 64 MiB limit`,
      normalizedManifest: {},
      metrics: {},
    };
  }

  let rawEntries = null;
  let entries = null;
  try {
    const view = new Uint8Array(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);
    let entryCount = 0;
    let totalDeclaredUncompressed = 0;
    try {
      rawEntries = unzipSync(view, {
        filter(file) {
          entryCount += 1;
          if (entryCount > MAX_ZIP_ENTRIES) {
            const err = new Error(`ZIP archive exceeds max entry count (${MAX_ZIP_ENTRIES})`);
            err.code = "ZIP_BOMB_REJECTED";
            throw err;
          }
          const origSz = Number(file && file.originalSize);
          if (!Number.isFinite(origSz) || origSz < 0 || origSz > MAX_ZIP_UNCOMPRESSED_BYTES) {
            const err = new Error("ZIP entry declared size out of bounds");
            err.code = "ZIP_BOMB_REJECTED";
            throw err;
          }
          totalDeclaredUncompressed += origSz;
          if (totalDeclaredUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
            const err = new Error(
              `ZIP archive total uncompressed size exceeds ${Math.round(MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MiB cap`
            );
            err.code = "ZIP_BOMB_REJECTED";
            throw err;
          }
          return true;
        },
      });
    } catch (err) {
      return {
        ok: false,
        failureCode: (err && err.code) || "ZIP_EXTRACT_FAILED",
        failureReason: `Failed to unzip decrypted submission in RAM: ${(err && err.message) || err}`.slice(0, 220),
        normalizedManifest: {},
        metrics: {},
      };
    }

    entries = buildNormalizedZipEntries(rawEntries);
    const scan = scanSubmissionEntries(entries, { archiveBytes: zipBuffer.byteLength });
    if (!scan.ok) {
      const first = scan.errors[0];
      return {
        ok: false,
        failureCode: (first && first.code) || "PACKAGE_SCAN_FAILED",
        failureReason: ((first && first.message) || "Submission archive scan failed").slice(0, 240),
        normalizedManifest: {},
        metrics: {},
      };
    }

    const manifestBytes = scan.files.get("manifest.json");
    if (!manifestBytes) {
      return {
        ok: false,
        failureCode: "MISSING_MANIFEST",
        failureReason: "Submission archive missing manifest.json",
        normalizedManifest: {},
        metrics: {},
      };
    }
    let manifestObj;
    try {
      manifestObj = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    } catch {
      return {
        ok: false,
        failureCode: "MANIFEST_INVALID_JSON",
        failureReason: "manifest.json is not valid JSON",
        normalizedManifest: {},
        metrics: {},
      };
    }

    const blacklist = loadDefaultBlacklist();
    const officialHashes = loadDefaultOfficialHashes();
    const manifestCheck = validateManifest(manifestObj, {
      blacklist,
      officialHashes,
      boardKey: "confidential",
    });
    if (!manifestCheck.ok) {
      const first = manifestCheck.errors[0];
      return {
        ok: false,
        failureCode: (first && first.code) || "INVALID_MANIFEST",
        failureReason: ((first && first.message) || "manifest.json validation failed").slice(0, 240),
        normalizedManifest: {},
        metrics: {},
      };
    }

    const norm = manifestCheck.normalized;

    // Native open-loop TAS submission branch in confidential enclave (zero ONNX/sampler required)
    if (norm.submissionKind === "tas") {
      const tasRefs = [];
      if (norm.tasReplayPath) tasRefs.push({ relPath: norm.tasReplayPath, expectedTrackId: norm.tasTrackId || null });
      if (norm.tasTracks) {
        for (const [tid, rel] of Object.entries(norm.tasTracks)) {
          if (!tasRefs.some((x) => x.relPath === rel && x.expectedTrackId === tid)) {
            tasRefs.push({ relPath: rel, expectedTrackId: tid });
          }
        }
      }
      let primaryTiming = null;
      for (const ref of tasRefs) {
        const fileBytes = scan.files.get(ref.relPath);
        if (!fileBytes) {
          return {
            ok: false,
            failureCode: "MISSING_TAS_REPLAY_FILE",
            failureReason: `Missing TAS replay file "${ref.relPath}"`,
            normalizedManifest: norm,
            metrics: {},
          };
        }
        const check = validateTasReplayBytes(fileBytes, {
          relPath: ref.relPath,
          expectedTrackId: ref.expectedTrackId || undefined,
        });
        if (!check.ok) {
          const first = check.errors[0];
          return {
            ok: false,
            failureCode: (first && first.code) || "TAS_INVALID_KSVX",
            failureReason: ((first && first.message) || "Invalid TAS .ksvx replay").slice(0, 240),
            normalizedManifest: norm,
            metrics: {},
          };
        }
        if (!primaryTiming) primaryTiming = check.timingSummary;
      }
      const metrics = {
        submissionKind: "tas",
        ...(primaryTiming
          ? {
              timingMode: primaryTiming.timingMode,
              ...(Number.isFinite(Number(primaryTiming.stepDtMs)) ? { stepDtMs: Math.trunc(Number(primaryTiming.stepDtMs)) } : { stepDtMs: null }),
              ...(Number.isFinite(Number(primaryTiming.sampleRateHz)) ? { sampleRateHz: Number(primaryTiming.sampleRateHz) } : {}),
              ...(Number.isFinite(Number(primaryTiming.effectiveSampleRateHz)) ? { effectiveSampleRateHz: Number(primaryTiming.effectiveSampleRateHz) } : {}),
              hasActionEvents: Boolean(primaryTiming.hasActionEvents),
            }
          : {}),
      };
      return { ok: true, normalizedManifest: norm, metrics };
    }

    const samplerBytes = scan.files.get(norm.samplerPath);
    const modelBytes = scan.files.get(norm.modelPath);
    const precomputeBytes = norm.precomputeModelPath ? scan.files.get(norm.precomputeModelPath) : null;
    if (!samplerBytes) {
      return {
        ok: false,
        failureCode: "MISSING_SAMPLER_FILE",
        failureReason: `Missing sampler file "${norm.samplerPath}"`,
        normalizedManifest: norm,
        metrics: {},
      };
    }
    if (!modelBytes) {
      return {
        ok: false,
        failureCode: "MISSING_MODEL_FILE",
        failureReason: `Missing model file "${norm.modelPath}"`,
        normalizedManifest: norm,
        metrics: {},
      };
    }
    if (norm.precomputeModelPath && !precomputeBytes) {
      return {
        ok: false,
        failureCode: "MISSING_PRECOMPUTE_MODEL_FILE",
        failureReason: `Missing declared precomputeModel "${norm.precomputeModelPath}"`,
        normalizedManifest: norm,
        metrics: {},
      };
    }

    for (const [entryRel, entryBytes] of scan.files.entries()) {
      const low = entryRel.toLowerCase();
      if (low.endsWith(".mjs") || low.endsWith(".js") || low.endsWith(".cjs")) {
        const srcScan = scanSamplerSource(Buffer.from(entryBytes).toString("utf8"), entryRel);
        if (!srcScan.ok) {
          const first = srcScan.errors[0];
          return {
            ok: false,
            failureCode: (first && first.code) || "FORBIDDEN_SAMPLER_IMPORT",
            failureReason: ((first && first.message) || "Forbidden sampler source").slice(0, 240),
            normalizedManifest: norm,
            metrics: {},
          };
        }
      }
    }
    if (norm.samplerPath.toLowerCase().endsWith(".wasm")) {
      const wasmCheck = await validateWasmSamplerModule(samplerBytes);
      if (!wasmCheck.ok) {
        return {
          ok: false,
          failureCode: wasmCheck.code || "INVALID_WASM_SAMPLER",
          failureReason: String(wasmCheck.message || "WASM sampler validation failed").slice(0, 240),
          normalizedManifest: norm,
          metrics: {},
        };
      }
    }

    const onnxAudit = auditOnnxModel(modelBytes, { mode: "policy", ioHints: norm.modelIoHints });
    if (!onnxAudit.ok) {
      const first = onnxAudit.errors[0];
      return {
        ok: false,
        failureCode: (first && first.code) || "ONNX_AUDIT_FAILED",
        failureReason: ((first && first.message) || "ONNX policy model audit failed").slice(0, 240),
        normalizedManifest: norm,
        metrics: {},
      };
    }
    if (precomputeBytes) {
      const preAudit = auditOnnxModel(precomputeBytes, { mode: "precompute" });
      if (!preAudit.ok) {
        const first = preAudit.errors[0];
        return {
          ok: false,
          failureCode: (first && first.code) || "ONNX_AUDIT_FAILED",
          failureReason: ((first && first.message) || "precompute.onnx audit failed").slice(0, 240),
          normalizedManifest: norm,
          metrics: {},
        };
      }
    }

    const metrics = {
      decisionStepDtMs: normalizeArenaModelStepDtMs(norm.stepDtMs, ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS),
      ...(onnxAudit.summary && Number.isFinite(onnxAudit.summary.totalMacs)
        ? { macs: onnxAudit.summary.totalMacs }
        : {}),
      ...(Number.isFinite(norm.obsBytes) ? { obsBytes: norm.obsBytes } : {}),
    };
    return { ok: true, normalizedManifest: norm, metrics };
  } finally {
    if (rawEntries) {
      for (const arr of Object.values(rawEntries)) {
        if (arr && typeof arr.fill === "function") arr.fill(0);
      }
    }
    if (entries) {
      for (const arr of entries.values()) {
        if (arr && typeof arr.fill === "function") arr.fill(0);
      }
    }
  }
}

/**
 * Evaluate a decrypted confidential submission ZIP Buffer strictly in RAM (`diskWrites === 0`)
 * via the deterministic `rekart_phys.wasm` + `runTimeTrialEvent` judge core.
 */
export async function evaluateConfidentialPlaintextInMemory({
  job,
  plaintextBuffer,
  packDir = null,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 2,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  runnerId = "confidential-sev-snp-runner",
  teeAttestationSummary = null,
  exportReplays = true,
} = {}) {
  if (!job || typeof job !== "object" || !job.submissionId) {
    throw new Error("evaluateConfidentialPlaintextInMemory requires a valid job object");
  }
  const zipBuf = Buffer.isBuffer(plaintextBuffer)
    ? plaintextBuffer
    : Buffer.from(plaintextBuffer);

  const audit = await auditPlaintextSubmissionInMemory(zipBuf);
  if (!audit.ok) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: audit.normalizedManifest && audit.normalizedManifest.declaredTas ? "TAS" : "AI",
      failureCode: audit.failureCode,
      failureReason: audit.failureReason,
      runnerId,
      trackResults: [],
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    };
  }

  const normalizedManifest = audit.normalizedManifest || {};
  const isNativeTas = normalizedManifest.submissionKind === "tas";
  const kartId = String(normalizedManifest.kartId || job.kartId || "demo_kart");
  const declaredTas = isNativeTas || Boolean(normalizedManifest.declaredTas === true);
  const effectiveCoordinateFrame = isNativeTas
    ? "native"
    : (
        normalizeArenaCoordinateFrame(normalizedManifest.coordinateFrame, null) ||
        normalizeArenaCoordinateFrame(job.coordinateFrame, null) ||
        "native"
      );
  const useNativeCoordinates = effectiveCoordinateFrame !== "web-mirrored";

  if (isNativeTas && ARENA_BATTLE_BOARD_KEYS.has(String(job.board || ""))) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "TAS",
      failureCode: "TAS_BATTLE_FORBIDDEN",
      failureReason: `Native TAS submissions are disallowed on battle board "${job.board}"`,
      runnerId,
      trackResults: [],
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    };
  }

  let tracks;
  let kartLoaded;
  try {
    tracks = loadTracksForBoard({
      board: job.board,
      trackId: job.trackId || null,
      packDir,
      allowSynthetic,
      nativeCoordinates: useNativeCoordinates,
    });
    kartLoaded = loadKartSpecFromPack({ packDir, kartId });
  } catch (err) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: declaredTas ? "TAS" : "AI",
      failureCode: "TRACK_OR_KART_LOAD_FAILED",
      failureReason: String((err && err.message) || err).slice(0, 240),
      runnerId,
      trackResults: [],
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    };
  }

  let ttRes;
  try {
    ttRes = await runTimeTrialEvent({
      runId: job.submissionId,
      boardKey: job.board,
      tracks,
      racer: {
        racerId: job.team,
        teamId: job.team,
        kartId,
        declaredTas,
        ...((job.driverId || normalizedManifest.driverId)
          ? { driverId: job.driverId || normalizedManifest.driverId }
          : {}),
        ...((Number.isInteger(job.officialColorId) && job.officialColorId >= 1)
          ? { officialColorId: job.officialColorId }
          : (Number.isInteger(normalizedManifest.officialColorId) && normalizedManifest.officialColorId >= 1
            ? { officialColorId: normalizedManifest.officialColorId }
            : {})),
        ...(!isNativeTas
          ? { decisionStepDtMs: normalizeArenaModelStepDtMs(normalizedManifest.stepDtMs, ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS) }
          : {}),
        ...(typeof normalizedManifest.dualBoostAuto === "boolean"
          ? { dualBoostAuto: normalizedManifest.dualBoostAuto }
          : {}),
        botSpec: {
          kind: isNativeTas ? "tas-submission-zip" : "submission-zip",
          zipBytes: zipBuf,
        },
      },
      attemptsPerTrack: isNativeTas ? 1 : attemptsPerTrack,
      concurrency,
      maxSteps,
      kart: kartLoaded.spec,
      exportKsv: Boolean(exportReplays) && !ARENA_BATTLE_BOARD_KEYS.has(String(job.board || "")),
      exportKsvx: Boolean(exportReplays) && !ARENA_BATTLE_BOARD_KEYS.has(String(job.board || "")),
    });
  } catch (err) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: declaredTas ? "TAS" : "AI",
      failureCode: (err && err.code) || "TIME_TRIAL_RUNTIME_ERROR",
      failureReason: String((err && err.message) || err).slice(0, 240),
      runnerId,
      trackResults: [],
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    };
  }

  const schedule = ttRes.schedule || {};
  const passed = Boolean(
    schedule.passed === true &&
      Number.isFinite(Number(schedule.totalTimeMs)) &&
      Number(schedule.totalTimeMs) > 0
  );
  const finishTimeMs = passed ? Math.round(Number(schedule.totalTimeMs)) : null;
  const tasTag =
    ttRes.tasAnalysis && ttRes.tasAnalysis.tag === "TAS"
      ? "TAS"
      : declaredTas
        ? "TAS"
        : "AI";
  const trackResults = (schedule.trackResults || []).map((tr) => ({
    trackId: tr.trackId,
    finished: Boolean(tr.finished),
    finishTimeMs:
      tr.finished && Number.isFinite(Number(tr.finishTimeMs))
        ? Math.round(Number(tr.finishTimeMs))
        : null,
    attempts: Number.isFinite(Number(tr.rawResult && tr.rawResult.attempts))
      ? Number(tr.rawResult.attempts)
      : attemptsPerTrack,
    ...(tr.reason ? { reason: String(tr.reason).slice(0, 160) } : {}),
    ...(tr.rawResult && tr.rawResult.telemetry ? { telemetry: tr.rawResult.telemetry } : {}),
  }));

  const evalOut = {
    passed,
    finishTimeMs,
    tasTag,
    failureCode: passed ? null : String(schedule.failureReason || "DNF").slice(0, 80),
    failureReason: passed
      ? null
      : `Did not finish on ${schedule.failedTrackId || "track"}: ${schedule.failureReason || "DNF"}`,
    runnerId,
    trackResults,
    metrics: {
      ...(audit.metrics && typeof audit.metrics === "object" ? audit.metrics : {}),
      ...(!isNativeTas ? { coordinateFrame: effectiveCoordinateFrame } : {}),
    },
    ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
  };
  const anomaly = detectJudgeEvaluationAnomaly(job, evalOut);
  if (anomaly) {
    evalOut.judgeAnomaly = {
      anomalous: Boolean(anomaly.anomalous),
      severity: anomaly.severity,
      code: anomaly.code,
      summary: anomaly.summary,
    };
  }
  const packedReplays =
    passed && exportReplays && !ARENA_BATTLE_BOARD_KEYS.has(String(job.board || ""))
      ? packJudgeTrackReplays(ttRes.trackReplays || [])
      : [];
  if (Array.isArray(ttRes.trackReplays)) ttRes.trackReplays.length = 0;
  Object.defineProperty(evalOut, "_packedReplays", {
    value: packedReplays,
    enumerable: false,
    configurable: true,
  });
  return evalOut;
}

/**
 * Verify that `dirPath` contains NO symlinks in its path components AND (on Linux)
 * resolves via `fs.realpathSync` to a RAM-backed `tmpfs` / `ramfs` mount so decrypted
 * weights NEVER touch any persistent block storage.
 */
export function assertTmpfsBackedDir(dirPath, { allowNonTmpfs = false } = {}) {
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  const relParts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (const part of relParts) {
    cur = path.join(cur, part);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const err = new Error(`confidential-judge: symlink forbidden in tmpfs staging path "${cur}"`);
        err.code = "SYMLINK_FORBIDDEN";
        throw err;
      }
    }
  }
  if (allowNonTmpfs) return { ok: true, fsType: "override" };
  if (process.platform !== "linux") {
    const err = new Error(
      `confidential-judge: --docker-image tmpfs staging requires Linux tmpfs mount at ${resolved}`
    );
    err.code = "NON_TMPFS_FORBIDDEN";
    throw err;
  }
  const canonical = fs.realpathSync(resolved);
  const mountsText = fs.readFileSync("/proc/mounts", "utf8");
  let bestMount = null;
  for (const line of mountsText.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const mountPoint = parts[1].replace(/\\040/g, " ");
    const fsType = parts[2];
    if (canonical === mountPoint || canonical.startsWith(mountPoint === "/" ? "/" : `${mountPoint}/`)) {
      if (!bestMount || mountPoint.length > bestMount.mountPoint.length) {
        bestMount = { mountPoint, fsType };
      }
    }
  }
  if (!bestMount || (bestMount.fsType !== "tmpfs" && bestMount.fsType !== "ramfs")) {
    const err = new Error(
      `confidential-judge: refusing to stage plaintext on non-tmpfs filesystem "${bestMount ? bestMount.fsType : "unknown"}" at ${canonical}`
    );
    err.code = "NON_TMPFS_FORBIDDEN";
    throw err;
  }
  return { ok: true, fsType: bestMount.fsType, mountPoint: bestMount.mountPoint, canonical };
}

function scrubFileBeforeUnlink(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.isFile() && st.size > 0) {
      const fd = fs.openSync(filePath, "r+");
      try {
        const zeroChunk = Buffer.alloc(Math.min(st.size, 64 * 1024), 0);
        let remaining = st.size;
        let pos = 0;
        while (remaining > 0) {
          const n = Math.min(remaining, zeroChunk.length);
          fs.writeSync(fd, zeroChunk, 0, n, pos);
          pos += n;
          remaining -= n;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Best-effort scrub before unlink
  }
}

function parseFramedConfidentialStdout(stdoutStr, frameNonce, runnerId, teeAttestationSummary) {
  const markers = buildFrameMarkers(frameNonce);
  const startIdx = stdoutStr.lastIndexOf(markers.start);
  const endIdx =
    startIdx >= 0 ? stdoutStr.indexOf(markers.end, startIdx + markers.start.length) : -1;
  if (startIdx < 0 || endIdx < 0) {
    throw new Error("Confidential container did not emit framed evaluation result");
  }
  const jsonBody = stdoutStr.slice(startIdx + markers.start.length, endIdx).trim();
  if (Buffer.byteLength(jsonBody, "utf8") > MAX_RESULT_JSON_BYTES) {
    throw new Error("Confidential container result exceeded size limit");
  }
  const raw = JSON.parse(jsonBody);
  if (!raw || typeof raw !== "object" || typeof raw.passed !== "boolean") {
    throw new Error("Invalid confidential container evaluation result schema");
  }
  const passed = raw.passed === true;
  const finishTimeMs =
    passed && Number.isFinite(Number(raw.finishTimeMs)) && Number(raw.finishTimeMs) > 0
      ? Math.round(Number(raw.finishTimeMs))
      : null;
  if (passed && finishTimeMs === null) {
    throw new Error("Passed confidential container result missing positive finishTimeMs");
  }
  const tasTag = String(raw.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
  return {
    passed,
    finishTimeMs,
    tasTag,
    failureCode: passed ? null : String(raw.failureCode || "EVALUATION_FAILED").slice(0, 80),
    failureReason: passed ? null : String(raw.failureReason || "Evaluation failed").slice(0, 240),
    runnerId,
    trackResults: Array.isArray(raw.trackResults) ? raw.trackResults.slice(0, 160) : [],
    ...(raw.metrics && typeof raw.metrics === "object" ? { metrics: raw.metrics } : {}),
    ...(raw.judgeAnomaly && typeof raw.judgeAnomaly === "object" ? { judgeAnomaly: raw.judgeAnomaly } : {}),
    ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
  };
}

/**
 * Run decrypted confidential submission inside an air-gapped `--network=none` Docker
 * container with plaintext staged ONLY inside symlink-free RAM-backed `tmpfs`
 * (`/run/submission`), per-invocation random stdout frame nonce, and zero-overwritten
 * before unlinking in `finally`.
 */
function runConfidentialInAirGappedDocker({
  dockerImage,
  dockerBin = "docker",
  job,
  plaintextBuffer,
  tmpfsDir = CONFIDENTIAL_TMPFS_DEFAULT_DIR,
  allowNonTmpfs = false,
  packDir = null,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 4,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  memoryLimit = "4g",
  cpusLimit = "4",
  timeoutMs = 12 * 60 * 1000,
  runnerId = "confidential-sev-snp-runner",
  teeAttestationSummary = null,
}) {
  const verifiedImageRef = validateDockerImageDigestRef(dockerImage);
  assertTmpfsBackedDir(tmpfsDir, { allowNonTmpfs });
  fs.mkdirSync(tmpfsDir, { recursive: true });
  const jobTmpfsDir = fs.mkdtempSync(path.join(tmpfsDir, "job-"));
  const zipTmpfsPath = path.join(jobTmpfsDir, "submission.zip");
  const jobTmpfsPath = path.join(jobTmpfsDir, "job.json");
  const containerName = `rekart-conf-judge-${crypto.randomBytes(6).toString("hex")}`;
  const frameNonce = crypto.randomBytes(16).toString("hex");

  try {
    try {
      fs.chmodSync(jobTmpfsDir, 0o755);
    } catch {
      // ignore
    }
    fs.writeFileSync(zipTmpfsPath, plaintextBuffer, { mode: 0o644 });
    fs.writeFileSync(jobTmpfsPath, JSON.stringify(job, null, 2), { encoding: "utf8", mode: 0o644 });

    const args = [
      "run",
      "--rm",
      "--name",
      containerName,
      "--user",
      "65532:65532",
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=512m",
      "--memory",
      String(memoryLimit),
      "--memory-swap",
      String(memoryLimit),
      "--cpus",
      String(cpusLimit),
      "--pids-limit",
      "256",
      "--ulimit",
      "core=0",
      "--entrypoint",
      "node",
      "-e",
      "HOME=/tmp",
      "-v",
      `${jobTmpfsDir}:/run/submission:ro`,
    ];

    for (const relSubdir of DOCKER_ALLOWED_CODE_SUBDIRS) {
      const absSubdir = path.join(REPO_ROOT, relSubdir);
      if (fs.existsSync(absSubdir)) {
        args.push("-v", `${absSubdir}:/app/${relSubdir}:ro`);
      }
    }
    if (packDir) {
      args.push("-v", `${path.resolve(packDir)}:/pack:ro`);
    }

    args.push(
      verifiedImageRef,
      "/app/arena/judge/judge-confidential-cli.mjs",
      "--eval-local-tmpfs",
      "/run/submission/job.json",
      "--zip",
      "/run/submission/submission.zip",
      "--out",
      "-",
      "--frame-nonce",
      frameNonce,
      "--attempts",
      String(attemptsPerTrack),
      "--concurrency",
      String(concurrency),
      "--max-steps",
      String(maxSteps)
    );
    if (packDir) {
      args.push("--pack", "/pack");
    }
    if (allowSynthetic) {
      args.push("--allow-synthetic");
    }

    const stdout = execFileSync(dockerBin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      maxBuffer: MAX_REPLAY_FRAME_BYTES + 2 * 1024 * 1024,
    });
    const parsed = parseFramedConfidentialStdout(stdout, frameNonce, runnerId, teeAttestationSummary);
    let expectedTrackIds = null;
    try {
      expectedTrackIds = new Set(resolveBoardTrackIds(job.board, job.trackId || null));
    } catch {
      expectedTrackIds = null;
    }
    let packedReplays = [];
    if (parsed.passed) {
      try {
        packedReplays = parseReplayArtifactFrame(stdout, frameNonce, { expectedTrackIds });
      } catch (err) {
        console.error(
          `[confidential-judge] parseReplayArtifactFrame failed: ${String((err && err.message) || "parse error").slice(0, 180)}`
        );
        packedReplays = [];
      }
    }
    Object.defineProperty(parsed, "_packedReplays", {
      value: packedReplays,
      enumerable: false,
      configurable: true,
    });
    return parsed;
  } finally {
    try {
      execFileSync(dockerBin, ["rm", "-f", containerName], {
        stdio: "ignore",
        timeout: 10_000,
      });
    } catch {
      // Already exited
    }
    scrubFileBeforeUnlink(zipTmpfsPath);
    scrubFileBeforeUnlink(jobTmpfsPath);
    fs.rmSync(jobTmpfsDir, { recursive: true, force: true });
  }
}

/**
 * Drain up to `maxJobs` queued confidential submissions from `judge_queue:confidential`:
 *   claim -> download ciphertext into RAM -> verify SHA-256 -> unwrap AES key via
 *   SEV-SNP / Cloud KMS HSM / Season Key Vault -> decrypt strictly in RAM -> evaluate ->
 *   zeroize all plaintext & ciphertext buffers -> post result to shared leaderboard.
 */
export async function runConfidentialJudgeCycle({
  mode = "gcp-sev-snp",
  endpoint,
  secret,
  runnerId = `sev-snp-${os.hostname() || "cvm"}`,
  enclave = null,
  seasonKeyVault = null,
  gcpKmsUnwrapper = null,
  teePlatform = TEE_PLATFORM_AMD_SEV_SNP,
  expectedMeasurementSha256 = null,
  expectedLaunchMeasurementSha384 = null,
  packDir = null,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 2,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  maxJobs = 20,
  boards = null,
  leaseMs = 15 * 60 * 1000,
  containerTimeoutMs = 12 * 60 * 1000,
  dockerImage = null,
  dockerBin = "docker",
  tmpfsDir = CONFIDENTIAL_TMPFS_DEFAULT_DIR,
  allowNonTmpfs = false,
  batchId = null,
  nowMs = undefined,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("confidential-judge: --secret / CONFIDENTIAL_JUDGE_SECRET (>= 16 chars) is required");
  }
  if (dockerImage) {
    validateDockerImageDigestRef(dockerImage);
  }
  const effectiveLeaseMs = Math.max(
    120_000,
    Math.min(30 * 60 * 1000, Math.trunc(Number(leaseMs) || 15 * 60 * 1000))
  );
  const effectiveContainerTimeoutMs = Math.min(
    Math.max(30_000, Math.trunc(Number(containerTimeoutMs) || 12 * 60 * 1000)),
    Math.max(30_000, effectiveLeaseMs - 60_000)
  );

  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };

  const processed = [];
  const anomalies = [];
  let totalDiskWrites = 0;

  for (let i = 0; i < maxJobs; i += 1) {
    const claimRes = await fetchImpl(
      `${base}/v1/judge/confidential/claim`,
      withFetchTimeout({
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          runnerId,
          leaseMs: effectiveLeaseMs,
          ...(Array.isArray(boards) && boards.length > 0 ? { boards } : {}),
        }),
      })
    );
    if (!claimRes.ok) {
      const errText = await claimRes.text().catch(() => "");
      throw new Error(`Confidential claim failed (HTTP ${claimRes.status}): ${errText.slice(0, 200)}`);
    }
    const claimDoc = await claimRes.json();
    if (!claimDoc || !claimDoc.job) {
      break;
    }

    const job = claimDoc.job;
    assertSafeConfidentialJobUrls(job);

    let dl = null;
    let decrypted = null;
    let evalResult = null;
    try {
      dl = await downloadConfidentialEnvelopeInMemory({
        endpoint: base,
        secret,
        job,
        fetchImpl,
      });

      if (!dl.ok) {
        evalResult = {
          passed: false,
          finishTimeMs: null,
          tasTag: "AI",
          failureCode: dl.failureCode || "ENVELOPE_DOWNLOAD_FAILED",
          failureReason: dl.failureReason || "Failed to fetch confidential ciphertext envelope",
          runnerId,
          trackResults: [],
        };
      } else {
        try {
          decrypted = await decryptConfidentialEnvelopeInMemory({
            envelope: dl.envelope,
            enclave,
            seasonKeyVault,
            gcpKmsUnwrapper,
            expectedMeasurementSha256,
            expectedLaunchMeasurementSha384,
            nowMs,
          });
        } catch (decErr) {
          // NEVER permanently fail a competitor submission on transient KMS/network or host misconfig!
          if (decErr && (decErr.transient === true || HOST_INFRA_ERROR_CODES.has(decErr.code))) {
            throw decErr;
          }
          evalResult = {
            passed: false,
            finishTimeMs: null,
            tasTag: "AI",
            failureCode: (decErr && decErr.code) || "TEE_DECRYPT_FAILED",
            failureReason: "Confidential enclave failed to verify or decrypt submission envelope",
            runnerId,
            trackResults: [],
          };
        }

        if (decrypted && !evalResult) {
          totalDiskWrites += Number(decrypted.diskWrites) || 0;
          const resolvedTeePlatform = SUPPORTED_TEE_PLATFORMS.includes(teePlatform)
            ? teePlatform
            : TEE_PLATFORM_AMD_SEV_SNP;
          const teeAttestationSummary = {
            platform: resolvedTeePlatform,
            ...(expectedMeasurementSha256 || (enclave && enclave.measurementSha256)
              ? { measurementSha256: expectedMeasurementSha256 || enclave.measurementSha256 }
              : {}),
            ...(expectedLaunchMeasurementSha384 || (enclave && enclave.launchMeasurementSha384)
              ? {
                  launchMeasurementSha384:
                    expectedLaunchMeasurementSha384 || enclave.launchMeasurementSha384,
                }
              : {}),
            unwrapMode: decrypted.unwrapMode,
            attestedAt: new Date(nowMs || Date.now()).toISOString(),
            ...(batchId ? { batchId } : {}),
          };

          if (dockerImage) {
            try {
              evalResult = runConfidentialInAirGappedDocker({
                dockerImage,
                dockerBin,
                job,
                plaintextBuffer: decrypted.plaintextBuffer,
                tmpfsDir,
                allowNonTmpfs,
                packDir,
                allowSynthetic,
                attemptsPerTrack,
                concurrency,
                maxSteps,
                timeoutMs: effectiveContainerTimeoutMs,
                runnerId,
                teeAttestationSummary,
              });
            } catch (dockerErr) {
              // Rethrow host/tmpfs misconfiguration so lease retries cleanly instead of penalizing competitor
              if (dockerErr && (dockerErr.transient === true || HOST_INFRA_ERROR_CODES.has(dockerErr.code))) {
                throw dockerErr;
              }
              evalResult = {
                passed: false,
                finishTimeMs: null,
                tasTag: "AI",
                failureCode: "CONFIDENTIAL_CONTAINER_EVAL_FAILED",
                failureReason: "Isolated confidential judge container failed or timed out during evaluation",
                runnerId,
                trackResults: [],
                teeAttestationSummary,
              };
            }
          } else {
            evalResult = await evaluateConfidentialPlaintextInMemory({
              job,
              plaintextBuffer: decrypted.plaintextBuffer,
              packDir,
              allowSynthetic,
              attemptsPerTrack,
              concurrency,
              maxSteps,
              runnerId,
              teeAttestationSummary,
            });
          }
        }
      }
    } finally {
      if (decrypted && typeof decrypted.zeroize === "function") {
        decrypted.zeroize();
      }
      if (dl && typeof dl.zeroize === "function") {
        dl.zeroize();
      }
    }

    const detectedAnomaly = detectJudgeEvaluationAnomaly(job, evalResult);
    if (detectedAnomaly) {
      if (!evalResult.judgeAnomaly) {
        evalResult = {
          ...evalResult,
          judgeAnomaly: {
            anomalous: Boolean(detectedAnomaly.anomalous),
            severity: detectedAnomaly.severity,
            code: detectedAnomaly.code,
            summary: detectedAnomaly.summary,
          },
        };
      }
      anomalies.push(detectedAnomaly);
      await emitJudgeAnomalyAlert(detectedAnomaly, { sendLocalWebhook: false });
    }

    let replayArtifacts = [];
    const packedReplays = Array.isArray(evalResult._packedReplays) ? evalResult._packedReplays : [];
    if (evalResult.passed && job.replaysUrl && packedReplays.length > 0) {
      replayArtifacts = await uploadJudgeTrackReplays({
        baseUrl: base,
        replaysUrl: job.replaysUrl,
        authHeaders,
        packedReplays,
        fetchImpl,
        withRequestInit: withFetchTimeout,
      });
    }

    const resultPayload =
      replayArtifacts.length > 0
        ? { ...evalResult, replayArtifacts }
        : evalResult;

    const postRes = await fetchImpl(
      `${base}${job.resultUrl}`,
      withFetchTimeout({
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(resultPayload),
      })
    );
    const postBody = await postRes.json().catch(() => null);
    if (!postRes.ok) {
      throw new Error(
        `Confidential result report failed for ${job.submissionId} (HTTP ${postRes.status}): ${JSON.stringify(postBody)}`
      );
    }

    processed.push({
      submissionId: job.submissionId,
      blobId: job.blobId || job.submissionId,
      storageBackend: (dl && dl.storageBackend) || job.storageBackend,
      board: job.board,
      trackId: job.trackId || null,
      team: job.team,
      passed: evalResult.passed,
      finishTimeMs: evalResult.finishTimeMs,
      tasTag: evalResult.tasTag,
      failureCode: evalResult.failureCode || null,
      ...(evalResult.judgeAnomaly ? { judgeAnomaly: evalResult.judgeAnomaly } : {}),
      unwrapMode:
        (evalResult.teeAttestationSummary && evalResult.teeAttestationSummary.unwrapMode) || null,
      leaderboard: postBody && postBody.leaderboard ? postBody.leaderboard : null,
      battleSlot: postBody && postBody.battleSlot ? postBody.battleSlot : null,
    });
  }

  return {
    ok: true,
    mode,
    processedCount: processed.length,
    diskWrites: totalDiskWrites,
    processed,
    anomalies,
  };
}

/**
 * Run all 8-car battle pools containing >= 1 `confidential` entrant strictly inside
 * encrypted TEE RAM (`diskWrites === 0`) right after `judge_queue:confidential` drains.
 *
 * - Purely `standard` battle pools (0 confidential entrants) skip cleanly with
 *   `NO_CONFIDENTIAL_MODELS_IN_POOL` so they continue to run on the standard CPU runner.
 * - Mixed `standard` + `confidential` pools load standard opponents via `/package` into RAM
 *   and unwrap confidential entrants via Cloud KMS / Season Key Vault in RAM (honoring
 *   `SEASON_HISTORICAL_TEE_MEASUREMENTS_SHA256` for retained cross-day battle slots).
 */
export async function runConfidentialBattlePools({
  endpoint,
  secret,
  runnerId = "confidential-sev-snp-runner",
  enclave = null,
  seasonKeyVault = null,
  gcpKmsUnwrapper = null,
  teePlatform = TEE_PLATFORM_AMD_SEV_SNP,
  expectedMeasurementSha256 = null,
  expectedLaunchMeasurementSha384 = null,
  acceptedHistoricalMeasurementsSha256 = null,
  acceptedHistoricalLaunchMeasurementsSha384 = null,
  packDir = null,
  allowSynthetic = false,
  roundsPerDay = DAILY_BATTLE_ROUNDS,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  maxReplayMatches = 16,
  exportReplays = true,
  force = false,
  boards = null,
  batchId = null,
  fetchImpl = globalThis.fetch,
  runMatchImpl = null,
} = {}) {
  const targetBoards =
    Array.isArray(boards) && boards.length > 0
      ? boards.filter((b) => ARENA_BATTLE_BOARD_KEYS.has(b))
      : [...ARENA_BATTLE_BOARD_KEYS];

  const resolveConfidentialPackage = async (slotInfo) => {
    const subId = String((slotInfo && slotInfo.submissionId) || "");
    const job = {
      submissionId: subId,
      ciphertextSha256: String((slotInfo && slotInfo.ciphertextSha256) || ""),
      storageBackend: (slotInfo && slotInfo.storageBackend) || undefined,
      envelopeUrl: String((slotInfo && slotInfo.envelopeUrl) || ""),
      resultUrl: `/v1/judge/confidential/submissions/${subId}/result`,
    };
    const dl = await downloadConfidentialEnvelopeInMemory({
      endpoint,
      secret,
      job,
      allowEnvelopeHeaderShaFallback: true,
      fetchImpl,
    });
    if (!dl || !dl.ok) {
      throw new Error(
        `confidential-battle: failed to download envelope for ${subId} (${(dl && dl.failureCode) || "DOWNLOAD_FAILED"})`
      );
    }
    let decrypted = null;
    try {
      decrypted = await decryptConfidentialEnvelopeInMemory({
        envelope: dl.envelope,
        enclave,
        seasonKeyVault,
        gcpKmsUnwrapper,
        teePlatform,
        expectedMeasurementSha256,
        expectedLaunchMeasurementSha384,
        allowHistoricalMeasurements: true,
        acceptedHistoricalMeasurementsSha256,
        acceptedHistoricalLaunchMeasurementsSha384,
      });
    } finally {
      dl.zeroize();
    }

    const audit = await auditPlaintextSubmissionInMemory(decrypted.plaintextBuffer);
    if (!audit.ok) {
      decrypted.zeroize();
      throw new Error(
        `confidential-battle: in-RAM audit failed for ${subId} (${audit.failureCode || "AUDIT_FAILED"})`
      );
    }
    const norm = audit.normalizedManifest || {};
    if (norm.submissionKind === "tas") {
      decrypted.zeroize();
      throw new Error(`confidential-battle: TAS submission ${subId} is forbidden in battle pool`);
    }
    const hints = {
      dualBoostAuto: typeof norm.dualBoostAuto === "boolean" ? norm.dualBoostAuto : null,
      ...(typeof norm.coordinateFrame === "string" && norm.coordinateFrame
        ? { coordinateFrame: norm.coordinateFrame }
        : {}),
      ...(typeof norm.driverId === "string" && norm.driverId ? { driverId: norm.driverId } : {}),
      ...(Number.isInteger(norm.officialColorId) && norm.officialColorId >= 1
        ? { officialColorId: norm.officialColorId }
        : {}),
    };
    return {
      zipBytes: decrypted.plaintextBuffer,
      hints,
      diskWrites: Number(decrypted.diskWrites) || 0,
      zeroize: () => decrypted.zeroize(),
    };
  };

  const results = [];
  const errors = [];
  let totalDiskWrites = 0;
  let executedBoards = 0;

  for (const board of targetBoards) {
    try {
      const boardBatchId = batchId ? `${batchId}-${board}` : "";
      const bRes = await runDailyBattleBoardBatch({
        endpoint,
        secret,
        channel: "confidential",
        board,
        packDir,
        allowSynthetic,
        roundsPerDay,
        maxSteps,
        maxReplayMatches,
        batchId: boardBatchId,
        runnerId,
        exportReplays,
        force,
        skipPureStandardInConfidential: true,
        resolveConfidentialPackage,
        fetchImpl,
        runMatchImpl,
      });
      totalDiskWrites += Number(bRes.diskWrites) || 0;
      if (!bRes.skipped) executedBoards += 1;
      results.push({
        board,
        ok: true,
        skipped: Boolean(bRes.skipped),
        skipReason: bRes.skipReason || null,
        batchId: bRes.batchId || null,
        rounds: bRes.rounds || 0,
        matchesExecuted: bRes.matchesExecuted || 0,
        diskWrites: Number(bRes.diskWrites) || 0,
        uploadedReplays: bRes.uploadedReplays || [],
        queuedReplays: bRes.queuedReplays || [],
      });
    } catch (err) {
      const msg = String((err && err.message) || err);
      errors.push(`${board}: ${msg}`);
      results.push({
        board,
        ok: false,
        error: msg,
      });
    }
  }

  if (errors.length > 0) {
    const agg = new Error(`confidential-battle: ${errors.join("; ")}`);
    agg.battleResults = results;
    throw agg;
  }

  return {
    ok: true,
    executedBoards,
    diskWrites: totalDiskWrites,
    results,
  };
}

function buildSimulatedSnpReportBase64(launchMeasurementSha384) {
  const simSnpReport = Buffer.alloc(SNP_REPORT_MIN_BYTES, 0);
  simSnpReport.writeUInt32LE(2, 0);
  simSnpReport.writeUInt32LE(0x30000, SNP_REPORT_POLICY_OFFSET); // debugDisabled=true
  Buffer.from(launchMeasurementSha384, "hex").copy(simSnpReport, SNP_REPORT_MEASUREMENT_OFFSET);
  return simSnpReport.toString("base64");
}

/**
 * Self-contained `--mode local-sim` E2E verification driver wiring
 * `createSimulatedSevSnpSigner` + `createAttestedSeasonKeyVault` + `createTeeEnclave`
 * directly against an in-memory `handleArenaApiRequest` gateway.
 */
export async function runLocalSimConfidentialSelfTest({
  inputPath = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot"),
  board = "single_tt",
  trackId = "village_R01",
  team = "confidential-team",
  attemptsPerTrack = 1,
  maxSteps = 180,
} = {}) {
  const { handleArenaApiRequest, mintTeamApiToken } = await import("../api/worker.mjs");
  const { submitSubmission } = await import("../cli/rekart-arena-submit.mjs");

  const kvMap = new Map();
  const memKv = {
    async get(k, type = "text") {
      if (!kvMap.has(k)) return null;
      const v = kvMap.get(k);
      if (type === "arrayBuffer") {
        if (v instanceof ArrayBuffer) return v.slice(0);
        if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
        const enc = new TextEncoder().encode(String(v));
        return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
      }
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    },
    async put(k, v) {
      kvMap.set(k, v);
    },
    async delete(k) {
      kvMap.delete(k);
    },
  };

  const allowedSha256 = crypto
    .createHash("sha256")
    .update("rekart-confidential-local-sim-image")
    .digest("hex");
  const allowedSha384 = crypto
    .createHash("sha384")
    .update("rekart-confidential-local-sim-snp-launch")
    .digest("hex");
  const hwSigner = createSimulatedSevSnpSigner({ keyId: "amd-sev-snp-local-sim-v1" });
  const seasonVault = createAttestedSeasonKeyVault({
    seasonId: "rekart-season-local-sim",
    allowedMeasurementSha256: allowedSha256,
    allowedLaunchMeasurementSha384: allowedSha384,
    trustedRootPublicKeyPem: hwSigner.rootPublicKeyPem,
  });
  const enclave = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: hwSigner,
  });

  const gwEd = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const confSecret = "local-sim-confidential-judge-secret-0123456789";
  const signSecret = "local-sim-team-token-signing-secret-0123456789";
  const apiEnv = {
    ARENA_STORE: memKv,
    SEASON_PHASE: "phase1_live",
    ENCLAVE_MODE: "sev_snp_live",
    CONFIDENTIAL_JUDGE_SECRET: confSecret,
    JUDGE_RUNNER_SECRET: "local-sim-standard-judge-secret-9999999999",
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(gwEd.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: gwEd.publicKey,
    API_TOKEN_SIGNING_SECRET: signSecret,
  };
  const apiFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), apiEnv);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-conf-sim-"));
  try {
    await publishConfidentialAttestation({
      endpoint: "https://api.arena.rekart.racing",
      secret: confSecret,
      attestationPayload: {
        platform: TEE_PLATFORM_AMD_SEV_SNP,
        measurementSha256: allowedSha256,
        launchMeasurementSha384: allowedSha384,
        publicKeyPem: seasonVault.pkSeasonPem,
        snpReportBase64: buildSimulatedSnpReportBase64(allowedSha384),
        seasonId: seasonVault.seasonId,
        keyMode: TEE_SEASON_KEY_MODE,
        keyAttestation: {
          provider: "local-sim-season-vault",
          exportable: false,
          releasePolicyImmutable: true,
        },
        policyFlags: { debugDisabled: true, migrateDisabled: true, smtAllowed: false },
      },
      fetchImpl: apiFetch,
    });

    const rootPemPath = path.join(tmpDir, "gw-root.pem");
    fs.writeFileSync(rootPemPath, gwEd.publicKey, "utf8");
    const teamToken = await mintTeamApiToken({
      team,
      secret: signSecret,
      expUnixSec: Math.floor(Date.now() / 1000) + 3600,
    });
    const upRes = await submitSubmission({
      inputPath,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board,
      trackId,
      team,
      token: teamToken,
      expectedMeasurement: allowedSha384,
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl: apiFetch,
    });
    if (!upRes.ok) {
      throw new Error(`local-sim confidential upload failed: ${JSON.stringify(upRes.errors)}`);
    }

    const cycleRes = await runConfidentialJudgeCycle({
      mode: "local-sim",
      endpoint: "https://api.arena.rekart.racing",
      secret: confSecret,
      runnerId: "local-sim-sev-snp-cvm",
      enclave,
      seasonKeyVault: seasonVault,
      allowSynthetic: true,
      attemptsPerTrack,
      concurrency: 1,
      maxSteps,
      fetchImpl: apiFetch,
    });

    const lbRes = await (
      await apiFetch(
        `https://api.arena.rekart.racing/v1/leaderboard?board=${encodeURIComponent(board)}&track=${encodeURIComponent(trackId)}`
      )
    ).json();

    return {
      ok: true,
      submissionId: upRes.upload.receipt.submissionId,
      cycle: cycleRes,
      leaderboard: lbRes,
      enclaveStats: enclave.stats,
      vaultStats: seasonVault.stats,
    };
  } finally {
    enclave.destroy();
    seasonVault.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const args = {
    mode: process.env.CONFIDENTIAL_JUDGE_MODE || "gcp-sev-snp",
    action: "once",
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.CONFIDENTIAL_JUDGE_SECRET || "",
    secretName: process.env.CONFIDENTIAL_SECRET_NAME || "",
    gcpProject: process.env.GCP_PROJECT || "",
    runnerId: process.env.CONFIDENTIAL_RUNNER_ID || process.env.CONFIDENTIAL_JUDGE_RUNNER_ID || `sev-snp-${os.hostname() || "cvm"}`,
    kmsKeyVersion: process.env.GCP_KMS_KEY_VERSION || "",
    wipAudience: process.env.GCP_WIP_AUDIENCE || "",
    measurementSha256: process.env.TEE_MEASUREMENT_SHA256 || "",
    launchMeasurementSha384: process.env.TEE_LAUNCH_MEASUREMENT_SHA384 || "",
    seasonId: process.env.TEE_SEASON_ID || "rekart-arena-season-v1",
    batchId: process.env.CONFIDENTIAL_BATCH_ID || null,
    packDir: process.env.REKART_ARENA_PACK_DIR || null,
    packGcsUri: process.env.REKART_ARENA_PACK_GCS_URI || "",
    allowSynthetic: false,
    attemptsPerTrack: OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
    concurrency: Number(process.env.CONFIDENTIAL_CONCURRENCY) > 0
      ? Math.max(1, Math.trunc(Number(process.env.CONFIDENTIAL_CONCURRENCY)))
      : Math.max(1, Math.min(8, Math.max(1, os.cpus().length - 1))),
    maxSteps: DEFAULT_OFFICIAL_MAX_STEPS,
    maxJobs: Number(process.env.CONFIDENTIAL_MAX_JOBS) > 0
      ? Math.max(1, Math.trunc(Number(process.env.CONFIDENTIAL_MAX_JOBS)))
      : 50,
    pollMs: 10_000,
    dockerImage: process.env.CONFIDENTIAL_JUDGE_DOCKER_IMAGE || null,
    dockerBin: process.env.JUDGE_DOCKER_BIN || "docker",
    tmpfsDir: process.env.CONFIDENTIAL_TMPFS_DIR || CONFIDENTIAL_TMPFS_DEFAULT_DIR,
    allowNonTmpfs: false,
    publishAttestation: String(process.env.CONFIDENTIAL_PUBLISH_ATTESTATION || "").trim() === "1",
    publishAttestationOnly: false,
    selfTest: false,
    evalLocalTmpfsPath: null,
    zipPath: null,
    outPath: null,
    frameNonce: null,
    boards: null,
    skipBattlePools: false,
    battleRounds: DAILY_BATTLE_ROUNDS,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--once") args.action = "once";
    else if (a === "--loop") args.action = "loop";
    else if (a === "--self-test") args.selfTest = true;
    else if (a === "--publish-attestation") args.publishAttestation = true;
    else if (a === "--publish-attestation-only") {
      args.publishAttestation = true;
      args.publishAttestationOnly = true;
    } else if (a === "--allow-synthetic") args.allowSynthetic = true;
    else if (a === "--allow-non-tmpfs") args.allowNonTmpfs = true;
    else if (a === "--skip-battle-pools") args.skipBattlePools = true;
    else if (a === "--battle-rounds" && argv[i + 1]) {
      args.battleRounds = Math.max(1, Math.min(64, Math.trunc(Number(argv[++i]))));
    }
    else if (a === "--json") args.json = true;
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--eval-local-tmpfs" && argv[i + 1]) {
      args.action = "eval-local-tmpfs";
      args.evalLocalTmpfsPath = argv[++i];
    } else if (a === "--zip" && argv[i + 1]) args.zipPath = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (a === "--frame-nonce" && argv[i + 1]) args.frameNonce = argv[++i];
    else if (a === "--endpoint" && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.secret = argv[++i];
    else if (a === "--secret-name" && argv[i + 1]) args.secretName = argv[++i];
    else if (a === "--gcp-project" && argv[i + 1]) args.gcpProject = argv[++i];
    else if (a === "--runner-id" && argv[i + 1]) args.runnerId = argv[++i];
    else if (a === "--kms-key-version" && argv[i + 1]) args.kmsKeyVersion = argv[++i];
    else if (a === "--gcp-wip-audience" && argv[i + 1]) args.wipAudience = argv[++i];
    else if (a === "--measurement-sha256" && argv[i + 1]) args.measurementSha256 = argv[++i];
    else if (a === "--launch-measurement-sha384" && argv[i + 1]) {
      args.launchMeasurementSha384 = argv[++i];
    } else if (a === "--season-id" && argv[i + 1]) args.seasonId = argv[++i];
    else if (a === "--batch-id" && argv[i + 1]) args.batchId = argv[++i];
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--pack-gcs-uri" && argv[i + 1]) args.packGcsUri = argv[++i];
    else if (a === "--attempts" && argv[i + 1]) {
      args.attemptsPerTrack = Math.max(1, Math.trunc(Number(argv[++i])));
    } else if (a === "--concurrency" && argv[i + 1]) {
      args.concurrency = Math.max(1, Math.trunc(Number(argv[++i])));
    } else if (a === "--max-steps" && argv[i + 1]) {
      args.maxSteps = Math.max(128, Math.trunc(Number(argv[++i])));
    } else if (a === "--max-jobs" && argv[i + 1]) {
      args.maxJobs = Math.max(1, Math.trunc(Number(argv[++i])));
    } else if (a === "--poll-ms" && argv[i + 1]) {
      args.pollMs = Math.max(1000, Math.trunc(Number(argv[++i])));
    } else if (a === "--docker-image" && argv[i + 1]) args.dockerImage = argv[++i];
    else if (a === "--docker-bin" && argv[i + 1]) args.dockerBin = argv[++i];
    else if (a === "--tmpfs-dir" && argv[i + 1]) args.tmpfsDir = argv[++i];
    else if (a === "--boards" && argv[i + 1]) {
      args.boards = String(argv[++i])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument for judge-confidential-cli: ${a}`);
    }
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena — Confidential Channel Judge Queue Consumer (AMD SEV-SNP + Cloud KMS HSM)

Usage:
  # Production GCP AMD SEV-SNP CVM daily batch drain (runs inside digest-pinned judge container):
  CONFIDENTIAL_JUDGE_SECRET=<secret> GCP_KMS_KEY_VERSION=projects/.../cryptoKeyVersions/1 \\
  TEE_MEASUREMENT_SHA256=<hex64> node arena/judge/judge-confidential-cli.mjs \\
    --mode gcp-sev-snp --once --endpoint https://api.arena.rekart.racing \\
    [--gcp-wip-audience //iam.googleapis.com/projects/.../providers/...] \\
    [--pack /run/pack | --pack-gcs-uri gs://bucket/pack] \\
    [--publish-attestation] [--json]

  # Local simulated SEV-SNP + Season Key Vault full E2E self-test (CI / offline verification):
  node arena/judge/judge-confidential-cli.mjs --mode local-sim --self-test [--json]

  # Offline air-gapped tmpfs container worker:
  node arena/judge/judge-confidential-cli.mjs \\
    --eval-local-tmpfs /run/submission/job.json --zip /run/submission/submission.zip \\
    --pack /pack --frame-nonce <hex> --out -
`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (args.action === "eval-local-tmpfs") {
    if (!args.evalLocalTmpfsPath || !args.outPath) {
      throw new Error("--eval-local-tmpfs requires --eval-local-tmpfs <job.json> and --out <result.json | ->");
    }
    const job = safeReadNoFollowJson(path.resolve(args.evalLocalTmpfsPath));
    const zipPath =
      args.zipPath || path.join(path.dirname(path.resolve(args.evalLocalTmpfsPath)), "submission.zip");
    const zipBuf = fs.readFileSync(path.resolve(zipPath));
    let result;
    try {
      result = await evaluateConfidentialPlaintextInMemory({
        job,
        plaintextBuffer: zipBuf,
        packDir: args.packDir,
        allowSynthetic: args.allowSynthetic,
        attemptsPerTrack: args.attemptsPerTrack,
        concurrency: args.concurrency,
        maxSteps: args.maxSteps,
        runnerId: args.runnerId,
      });
    } finally {
      zipBuf.fill(0);
    }
    if (args.outPath === "-") {
      const nonce = args.frameNonce || crypto.randomBytes(16).toString("hex");
      const markers = buildFrameMarkers(nonce);
      process.stdout.write(`\n${markers.start}\n${JSON.stringify(result)}\n${markers.end}\n`);
      if (result.passed && Array.isArray(result._packedReplays) && result._packedReplays.length > 0) {
        process.stdout.write(formatReplayArtifactFrame(result._packedReplays, nonce));
      }
    } else {
      const resolvedOut = path.resolve(args.outPath);
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, JSON.stringify(result, null, 2) + "\n", "utf8");
    }
    return;
  }

  if (args.mode === "local-sim" && args.selfTest) {
    const simRes = await runLocalSimConfidentialSelfTest({
      attemptsPerTrack: Math.min(args.attemptsPerTrack, 2),
      maxSteps: Math.min(args.maxSteps, 240),
    });
    if (args.json) {
      console.log(JSON.stringify(simRes, null, 2));
    } else {
      console.log(
        `[confidential-sim] PASS submission=${simRes.submissionId} processed=${simRes.cycle.processedCount} diskWrites=${simRes.cycle.diskWrites} leaderboardEntries=${simRes.leaderboard.count}`
      );
    }
    return;
  }

  if (args.mode !== "gcp-sev-snp" && args.mode !== "local-sim") {
    throw new Error(`Invalid --mode "${args.mode}" (expected "gcp-sev-snp" or "local-sim")`);
  }

  let gcpKmsUnwrapper = null;
  let enclave = null;
  let seasonKeyVault = null;
  let effectiveMeas256 = String(args.measurementSha256 || "").trim().toLowerCase();
  let effectiveMeas384 = String(args.launchMeasurementSha384 || "").trim().toLowerCase();
  let effectiveTeePlatform = TEE_PLATFORM_AMD_SEV_SNP;
  let effectivePackDir = args.packDir;
  let createdShmPackDir = null;
  let effectiveSecret = String(args.secret || "").trim();

  try {
    if (args.mode === "gcp-sev-snp") {
      if (!effectiveSecret && args.secretName) {
        effectiveSecret = await fetchGcpSecretManagerSecret({
          projectId: args.gcpProject,
          secretName: args.secretName,
        });
      }
      gcpKmsUnwrapper = createGcpCloudKmsUnwrapper({
        kmsKeyVersion: args.kmsKeyVersion,
        wipAudience: args.wipAudience,
      });
      const pubInfo = await gcpKmsUnwrapper.getPublicKeyInfo();
      const hwEvidence = collectGcpSevSnpEvidence({
        requestDataHex: pubInfo.publicKeySha256,
      });
      effectiveTeePlatform = hwEvidence.platform || TEE_PLATFORM_AMD_SEV_SNP;
      console.log(
        `[confidential-judge] attested hardware platform=${effectiveTeePlatform} source=${hwEvidence.attestationSource} hwmodel=${(hwEvidence.policyFlags && hwEvidence.policyFlags.hwmodel) || "raw-snp"} kmsKey=${pubInfo.protectionLevel}/${pubInfo.algorithm} pkSha256=${pubInfo.publicKeySha256.slice(0, 16)}`
      );
      if (effectiveMeas384) {
        if (
          !hwEvidence.launchMeasurementSha384 ||
          !HEX_96_RX.test(effectiveMeas384) ||
          !timingSafeHexEqual(effectiveMeas384, hwEvidence.launchMeasurementSha384)
        ) {
          const err = new Error(
            "confidential-judge: configured --launch-measurement-sha384 does not match live AMD SEV-SNP hardware report"
          );
          err.code = "LAUNCH_MEASUREMENT_MISMATCH";
          throw err;
        }
      } else if (hwEvidence.launchMeasurementSha384) {
        effectiveMeas384 = hwEvidence.launchMeasurementSha384;
      }
      if (!HEX_64_RX.test(effectiveMeas256)) {
        throw new Error("confidential-judge: --measurement-sha256 / TEE_MEASUREMENT_SHA256 (64-hex) is required");
      }

      if (args.packGcsUri) {
        let targetPackDir = effectivePackDir;
        if (!targetPackDir) {
          const packRoot = chooseWritablePackRootDir();
          targetPackDir = path.join(packRoot, `rekart-pack-${process.pid}`);
          createdShmPackDir = targetPackDir;
        }
        const dlPack = await downloadGcsPackToDir({
          packGcsUri: args.packGcsUri,
          destDir: targetPackDir,
          accessTokenProvider: () => fetchGcpInstanceMetadataToken(),
        });
        console.log(
          `[confidential-judge] downloaded official physics pack files=${dlPack.downloadedCount} dest=${dlPack.destDir}`
        );
        effectivePackDir = targetPackDir;
      }

      if (args.publishAttestation) {
        await publishConfidentialAttestation({
          endpoint: args.endpoint,
          secret: effectiveSecret,
          attestationPayload: {
            platform: effectiveTeePlatform,
            attestationSource: hwEvidence.attestationSource || "sev_snp_raw",
            measurementSha256: effectiveMeas256,
            ...(effectiveMeas384 ? { launchMeasurementSha384: effectiveMeas384 } : {}),
            publicKeyPem: pubInfo.publicKeyPem,
            ...(hwEvidence.snpReportBase64 ? { snpReportBase64: hwEvidence.snpReportBase64 } : {}),
            ...(hwEvidence.confidentialSpaceJwt ? { confidentialSpaceJwt: hwEvidence.confidentialSpaceJwt } : {}),
            vcekCertChainPem: hwEvidence.vcekCertChainPem,
            seasonId: args.seasonId,
            keyMode: TEE_SEASON_KEY_MODE,
            policyFlags: hwEvidence.policyFlags,
            keyAttestation: {
              provider: "gcp-cloud-kms",
              kmsKeyVersion: pubInfo.kmsKeyVersion,
              algorithm: pubInfo.algorithm,
              protectionLevel: pubInfo.protectionLevel,
              exportable: false,
              ...(hwEvidence.confidentialSpaceClaims
                ? { confidentialSpace: hwEvidence.confidentialSpaceClaims }
                : {}),
            },
            publishedAt: hwEvidence.collectedAt,
          },
        });
        if (args.publishAttestationOnly) {
          console.log(
            JSON.stringify({
              ok: true,
              published: true,
              attestationSource: hwEvidence.attestationSource,
              measurementSha256: effectiveMeas256,
              launchMeasurementSha384: effectiveMeas384 || null,
            })
          );
          console.log("REKART_CONFIDENTIAL_BATCH_STATUS=OK");
          return;
        }
      }
    } else {
      const meas256 = HEX_64_RX.test(effectiveMeas256)
        ? effectiveMeas256
        : crypto.createHash("sha256").update("rekart-local-sim-judge").digest("hex");
      const meas384 = HEX_96_RX.test(effectiveMeas384)
        ? effectiveMeas384
        : crypto.createHash("sha384").update("rekart-local-sim-snp").digest("hex");
      effectiveMeas256 = meas256;
      effectiveMeas384 = meas384;
      const hwSigner = createSimulatedSevSnpSigner();
      seasonKeyVault = createAttestedSeasonKeyVault({
        seasonId: args.seasonId,
        allowedMeasurementSha256: meas256,
        allowedLaunchMeasurementSha384: meas384,
        trustedRootPublicKeyPem: hwSigner.rootPublicKeyPem,
      });
      enclave = createTeeEnclave({
        measurementSha256: meas256,
        launchMeasurementSha384: meas384,
        attestationSigner: hwSigner,
      });
      if (args.publishAttestation) {
        await publishConfidentialAttestation({
          endpoint: args.endpoint,
          secret: args.secret,
          attestationPayload: {
            platform: TEE_PLATFORM_AMD_SEV_SNP,
            measurementSha256: meas256,
            launchMeasurementSha384: meas384,
            publicKeyPem: seasonKeyVault.pkSeasonPem,
            snpReportBase64: buildSimulatedSnpReportBase64(meas384),
            seasonId: args.seasonId,
            keyMode: TEE_SEASON_KEY_MODE,
            policyFlags: { debugDisabled: true, migrateDisabled: true, smtAllowed: false },
          },
        });
        if (args.publishAttestationOnly) return;
      }
    }

    const runOneCycle = () =>
      runConfidentialJudgeCycle({
        mode: args.mode,
        endpoint: args.endpoint,
        secret: effectiveSecret,
        runnerId: args.runnerId,
        enclave,
        seasonKeyVault,
        gcpKmsUnwrapper,
        teePlatform: effectiveTeePlatform,
        expectedMeasurementSha256: effectiveMeas256 || null,
        expectedLaunchMeasurementSha384: effectiveMeas384 || null,
        packDir: effectivePackDir,
        allowSynthetic: args.allowSynthetic,
        attemptsPerTrack: args.attemptsPerTrack,
        concurrency: args.concurrency,
        maxSteps: args.maxSteps,
        maxJobs: args.maxJobs,
        boards: args.boards,
        dockerImage: args.dockerImage,
        dockerBin: args.dockerBin,
        tmpfsDir: args.tmpfsDir,
        allowNonTmpfs: args.allowNonTmpfs,
        batchId: args.batchId,
      });

    if (args.action === "once") {
      const res = await runOneCycle();
      if (!args.skipBattlePools) {
        const battleSummary = await runConfidentialBattlePools({
          endpoint: args.endpoint,
          secret: effectiveSecret,
          runnerId: args.runnerId,
          enclave,
          seasonKeyVault,
          gcpKmsUnwrapper,
          teePlatform: effectiveTeePlatform,
          expectedMeasurementSha256: effectiveMeas256 || null,
          expectedLaunchMeasurementSha384: effectiveMeas384 || null,
          packDir: effectivePackDir,
          allowSynthetic: args.allowSynthetic,
          roundsPerDay: args.battleRounds,
          maxSteps: args.maxSteps,
          boards: args.boards,
          batchId: args.batchId,
        });
        res.diskWrites += battleSummary.diskWrites;
        res.battlePools = battleSummary;
      }
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[confidential-judge] drained ${res.processedCount} job(s) from ${args.endpoint} (mode=${res.mode}, diskWrites=${res.diskWrites})`
        );
        for (const item of res.processed) {
          console.log(
            `  - ${item.submissionId} team=${item.team} board=${item.board} backend=${item.storageBackend} passed=${item.passed} timeMs=${item.finishTimeMs ?? "-"} tas=${item.tasTag}`
          );
        }
        if (res.battlePools && Array.isArray(res.battlePools.results)) {
          for (const b of res.battlePools.results) {
            console.log(
              `  - [battle:${b.board}] skipped=${b.skipped}${b.skipReason ? ` (${b.skipReason})` : ` matches=${b.matchesExecuted} replays=${(b.uploadedReplays || []).length}`}`
            );
          }
        }
      }
      const hasCriticalAnomaly =
        Array.isArray(res.anomalies) && res.anomalies.some((a) => a && a.severity === "critical");
      if (hasCriticalAnomaly) {
        process.exitCode = 2;
      }
      if (args.mode === "gcp-sev-snp") {
        console.log(
          hasCriticalAnomaly
            ? "REKART_CONFIDENTIAL_BATCH_STATUS=ANOMALY"
            : "REKART_CONFIDENTIAL_BATCH_STATUS=OK"
        );
      }
      return;
    }

    let stopping = false;
    process.on("SIGINT", () => {
      stopping = true;
    });
    process.on("SIGTERM", () => {
      stopping = true;
    });
    while (!stopping) {
      try {
        const res = await runOneCycle();
        if (res.processedCount > 0) {
          console.log(`[confidential-judge] processed ${res.processedCount} job(s) (diskWrites=${res.diskWrites})`);
        }
      } catch (err) {
        console.error(`[confidential-judge] cycle error: ${(err && err.message) || err}`);
      }
      if (!stopping) {
        await new Promise((resolve) => setTimeout(resolve, args.pollMs));
      }
    }
  } finally {
    effectiveSecret = "";
    if (createdShmPackDir) {
      try {
        fs.rmSync(createdShmPackDir, { recursive: true, force: true });
      } catch {
        // Best-effort tmpfs cleanup
      }
    }
    if (enclave) enclave.destroy();
    if (seasonKeyVault) seasonKeyVault.destroy();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error("FAIL judge-confidential-cli:", err.message || err);
    console.log("REKART_CONFIDENTIAL_BATCH_STATUS=FAIL");
    process.exit(1);
  });
}
