#!/usr/bin/env node
/*
 * ReKart Arena — Dual-Channel Submission & Upload Tool (Standard Instant vs. TEE Hardware Encrypted)
 *
 * Usage (offline TEE envelope OR live HTTPS upload with REQUIRED --privacy):
 *   # 1. Offline mode (pack dir or existing .zip -> local encrypted-bundle.json; confidential TEE only)
 *   node arena/cli/rekart-arena-submit.mjs <submission-dir|submission.zip> \
 *     --attestation <attestation.json> \
 *     --expected-measurement <sha256|sha384> \
 *     --out <encrypted-bundle.json>
 *
 *   # 2a. Live upload — Standard Instant Channel (unencrypted .zip over HTTPS, scored immediately)
 *   node arena/cli/rekart-arena-submit.mjs <submission-dir|submission.zip> \
 *     --privacy standard \
 *     --endpoint https://api.arena.rekart.racing \
 *     --board classic_tt \
 *     [--token <api-token>] [--dry-run] [--json]
 *
 *   # 2b. Live upload — Confidential Hardware Channel (verify attestation -> local encrypt -> daily 24h batch)
 *   node arena/cli/rekart-arena-submit.mjs <submission-dir|submission.zip> \
 *     --privacy confidential \
 *     --endpoint https://api.arena.rekart.racing \
 *     --board classic_tt \
 *     --expected-measurement <sha256|sha384> \
 *     [--token <api-token>] [--out <receipt-bundle.json>] [--dry-run] [--json]
 *
 * Security invariants:
 *   - `--privacy <standard|confidential>` has NO default and NO env-var fallback for live uploads.
 *     Omitting it exits non-zero with `PRIVACY_MODE_REQUIRED`.
 *   - In `confidential` mode, plaintext submission.zip / model.onnx / sampler.mjs NEVER leave the
 *     local machine; the CLI fails closed if remote attestation verification fails.
 *   - In `standard` mode, explicit opt-in (`standardPrivacyAcknowledged: true`) is required.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unzipSync } from "../../WebClient/public/vendor/fflate.js";
import {
  ARENA_BATTLE_BOARD_KEYS,
  ARENA_LIMITS,
  ARENA_TEE_ATTESTATION_SCHEMA,
  ARENA_TEE_ENVELOPE_SCHEMA,
} from "./submission-spec.mjs";
import {
  normalizeArenaColorPreference,
  normalizeArenaDriverPreference,
} from "../../WebClient/public/play/arena-appearance.js";
import {
  TEE_ATTESTATION_SCHEMA as JUDGE_TEE_ATTESTATION_SCHEMA,
  TEE_ENVELOPE_SCHEMA as JUDGE_TEE_ENVELOPE_SCHEMA,
  encryptSubmissionEnvelope as encryptJudgeTeeEnvelope,
} from "../judge/tee-enclave.mjs";

const __filename = fileURLToPath(import.meta.url);
const SHA256_HEX_RX = /^[0-9a-f]{64}$/;
export const HEX_64_OR_96_RE = /^[0-9a-f]{64}$|^[0-9a-f]{96}$/;
const DEFAULT_MAX_ATTESTATION_AGE_MS = 15 * 60 * 1000; // 15 minutes
const CLOCK_SKEW_TOLERANCE_MS = 60 * 1000; // 1 minute

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function timingSafeHexEqual(hexA, hexB, rx = SHA256_HEX_RX) {
  const a = String(hexA || "").trim().toLowerCase();
  const b = String(hexB || "").trim().toLowerCase();
  if (a.length !== b.length || !rx.test(a) || !rx.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function resolveMeasurementHex(obj) {
  if (!obj || typeof obj !== "object") return "";
  return String(obj.measurementSha256 || obj.measurementSha384 || obj.measurement || "")
    .trim()
    .toLowerCase();
}

export function canonicalAttestationSignPayload(att) {
  return [
    att.schema || "",
    att.teePlatform || "",
    resolveMeasurementHex(att),
    String(att.pkTeePem || "").trim(),
    att.issuedAt || "",
    att.expiresAt || "",
    att.nonce || "",
  ].join("|");
}

export function computeReportDataBinding(pkTeePem, nonce = "") {
  return sha256Hex(`${String(pkTeePem || "").trim()}:${String(nonce || "")}`);
}

export function verifyTeeAttestation(attestation, opts = {}) {
  const errors = [];
  if (!attestation || typeof attestation !== "object" || Array.isArray(attestation)) {
    return {
      ok: false,
      errors: [{ code: "TEE_ATTESTATION_INVALID", message: "Attestation must be a JSON object" }],
      verified: null,
    };
  }

  if (attestation.schema !== ARENA_TEE_ATTESTATION_SCHEMA) {
    errors.push({
      code: "TEE_ATTESTATION_SCHEMA_MISMATCH",
      message: `Expected attestation schema "${ARENA_TEE_ATTESTATION_SCHEMA}", got "${String(attestation.schema)}"`,
    });
  }

  const measurement = resolveMeasurementHex(attestation);
  if (!HEX_64_OR_96_RE.test(measurement)) {
    errors.push({
      code: "TEE_INVALID_MEASUREMENT",
      message:
        "Attestation measurement must be a 64-char SHA-256 (32-byte image digest) or 96-char SHA-384 (48-byte SEV-SNP launch digest) lowercase hex string",
    });
  }

  const expectedMeasurement = String(
    opts.expectedMeasurementSha256 ||
      opts.expectedMeasurementSha384 ||
      opts.expectedMeasurement ||
      attestation.expectedMeasurementSha256 ||
      attestation.expectedMeasurementSha384 ||
      attestation.expectedMeasurement ||
      ""
  )
    .trim()
    .toLowerCase();
  if (!HEX_64_OR_96_RE.test(expectedMeasurement)) {
    errors.push({
      code: "TEE_EXPECTED_MEASUREMENT_REQUIRED",
      message:
        "Missing valid expected measurement (64-char SHA-256 or 96-char SHA-384 hex; pass --expected-measurement or include in trusted attestation policy)",
    });
  } else if (
    HEX_64_OR_96_RE.test(measurement) &&
    !timingSafeHexEqual(measurement, expectedMeasurement, HEX_64_OR_96_RE)
  ) {
    errors.push({
      code: "TEE_MEASUREMENT_MISMATCH",
      message: `Attested TEE measurement (${measurement}) does not match expected reproducible judge measurement (${expectedMeasurement})`,
    });
  }

  // Freshness checks
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const maxAgeMs =
    Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0
      ? opts.maxAgeMs
      : DEFAULT_MAX_ATTESTATION_AGE_MS;

  const issuedAtMs = Date.parse(attestation.issuedAt || "");
  if (!Number.isFinite(issuedAtMs)) {
    errors.push({
      code: "TEE_INVALID_TIMESTAMP",
      message: "Attestation issuedAt must be a valid ISO-8601 timestamp",
    });
  } else {
    if (issuedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
      errors.push({
        code: "TEE_ATTESTATION_FUTURE",
        message: `Attestation issuedAt (${attestation.issuedAt}) is in the future`,
      });
    }
    if (nowMs - issuedAtMs > maxAgeMs) {
      errors.push({
        code: "TEE_ATTESTATION_EXPIRED",
        message: `Attestation age (${Math.round((nowMs - issuedAtMs) / 1000)}s) exceeds max freshness window (${Math.round(maxAgeMs / 1000)}s)`,
      });
    }
  }

  if (attestation.expiresAt) {
    const expiresAtMs = Date.parse(attestation.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      errors.push({
        code: "TEE_INVALID_TIMESTAMP",
        message: "Attestation expiresAt must be a valid ISO-8601 timestamp",
      });
    } else if (nowMs > expiresAtMs) {
      errors.push({
        code: "TEE_ATTESTATION_EXPIRED",
        message: `Attestation expired at ${attestation.expiresAt}`,
      });
    }
  }

  // Validate TEE RSA public key (>= 2048-bit)
  const pkTeePem = typeof attestation.pkTeePem === "string" ? attestation.pkTeePem.trim() : "";
  let publicKey = null;
  let pkTeeFingerprintSha256 = "";
  if (!pkTeePem) {
    errors.push({
      code: "TEE_MISSING_PUBLIC_KEY",
      message: "Attestation missing pkTeePem (attested TEE RSA public key)",
    });
  } else {
    try {
      publicKey = crypto.createPublicKey(pkTeePem);
      if (publicKey.asymmetricKeyType !== "rsa") {
        errors.push({
          code: "TEE_INVALID_PUBLIC_KEY",
          message: `pkTeePem must be an RSA public key, got "${publicKey.asymmetricKeyType}"`,
        });
      } else {
        const modLen = publicKey.asymmetricKeyDetails && publicKey.asymmetricKeyDetails.modulusLength;
        if (!modLen || modLen < 2048) {
          errors.push({
            code: "TEE_WEAK_PUBLIC_KEY",
            message: `pkTeePem RSA modulus length (${modLen || 0} bits) must be >= 2048 bits`,
          });
        }
        const der = publicKey.export({ type: "spki", format: "der" });
        pkTeeFingerprintSha256 = sha256Hex(der);
      }
    } catch (err) {
      errors.push({
        code: "TEE_INVALID_PUBLIC_KEY",
        message: `Failed to parse pkTeePem: ${err.message}`,
      });
    }
  }

  // Verify cryptographic binding between SEV-SNP report_data and pk_tee + nonce
  if (attestation.reportDataSha256) {
    const expectedBinding = computeReportDataBinding(pkTeePem, attestation.nonce || "");
    if (!timingSafeHexEqual(attestation.reportDataSha256, expectedBinding)) {
      errors.push({
        code: "TEE_REPORT_DATA_MISMATCH",
        message: "Attestation reportDataSha256 does not bind pkTeePem + nonce",
      });
    }
  }

  // Optional attestation root signature verification
  if (attestation.signatureBase64 && (opts.signerPublicKeyPem || attestation.signerPublicKeyPem)) {
    try {
      const signerKey = crypto.createPublicKey(opts.signerPublicKeyPem || attestation.signerPublicKeyPem);
      const payloadBuf = Buffer.from(canonicalAttestationSignPayload(attestation), "utf8");
      const sigBuf = Buffer.from(attestation.signatureBase64, "base64");
      const alg = signerKey.asymmetricKeyType === "ed25519" ? null : "sha256";
      const valid = crypto.verify(alg, payloadBuf, signerKey, sigBuf);
      if (!valid) {
        errors.push({
          code: "TEE_SIGNATURE_INVALID",
          message: "Hardware/root signature over TEE attestation failed verification",
        });
      }
    } catch (err) {
      errors.push({
        code: "TEE_SIGNATURE_INVALID",
        message: `Failed to verify attestation signature: ${err.message}`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    verified:
      errors.length === 0
        ? {
            teePlatform: String(attestation.teePlatform || "amd-sev-snp"),
            measurementSha256: measurement,
            pkTeeFingerprintSha256,
            nonce: String(attestation.nonce || ""),
            publicKey,
          }
        : null,
  };
}

function buildCanonicalAad(teeMeta) {
  return Buffer.from(
    JSON.stringify({
      schema: ARENA_TEE_ENVELOPE_SCHEMA,
      platform: teeMeta.platform,
      measurementSha256: teeMeta.measurementSha256,
      pkTeeFingerprintSha256: teeMeta.pkTeeFingerprintSha256,
      nonce: teeMeta.nonce,
    }),
    "utf8"
  );
}

export function encryptSubmissionForTee(submissionZipBytes, attestation, opts = {}) {
  const zipBuf = Buffer.isBuffer(submissionZipBytes)
    ? submissionZipBytes
    : Buffer.from(submissionZipBytes);

  if (
    zipBuf.byteLength < 22 ||
    zipBuf[0] !== 0x50 ||
    zipBuf[1] !== 0x4b ||
    zipBuf[2] !== 0x03 ||
    zipBuf[3] !== 0x04
  ) {
    return {
      ok: false,
      errors: [{ code: "INVALID_SUBMISSION_ZIP", message: "Input submission must be a valid .zip archive" }],
      envelope: null,
    };
  }

  if (zipBuf.byteLength > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    return {
      ok: false,
      errors: [
        {
          code: "PACKAGE_TOO_LARGE",
          message: `submission.zip (${zipBuf.byteLength} bytes) exceeds ${Math.round(ARENA_LIMITS.MAX_PACKAGE_BYTES / (1024 * 1024))} MB limit (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`,
        },
      ],
      envelope: null,
    };
  }

  // First-class interoperability with Open Judge's canonical AMD SEV-SNP enclave protocol (`rekart-tee-attestation/v1`)
  if (attestation && typeof attestation === "object" && attestation.schema === JUDGE_TEE_ATTESTATION_SCHEMA) {
    try {
      const rawExpected = String(
        opts.expectedMeasurement ||
          opts.expectedMeasurementSha256 ||
          opts.expectedLaunchMeasurementSha384 ||
          opts.expectedMeasurementSha384 ||
          ""
      )
        .trim()
        .toLowerCase();
      const verifyOpts = {
        expectedMeasurement: rawExpected || undefined,
        expectedMeasurementSha256:
          opts.expectedMeasurementSha256 && String(opts.expectedMeasurementSha256).trim().length === 64
            ? opts.expectedMeasurementSha256
            : !rawExpected
              ? attestation.expectedMeasurementSha256
              : undefined,
        expectedLaunchMeasurementSha384:
          opts.expectedLaunchMeasurementSha384 ||
          opts.expectedMeasurementSha384 ||
          (rawExpected.length === 96 ? rawExpected : undefined),
        expectedNonce: opts.expectedNonce || attestation.nonce,
        trustedRootPublicKeyPem: opts.trustedRootPublicKeyPem || opts.signerPublicKeyPem || attestation.rootPublicKeyPem || null,
        verifier: opts.verifier || null,
        maxAgeMs: Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0 ? opts.maxAgeMs : DEFAULT_MAX_ATTESTATION_AGE_MS,
        nowMs: Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now(),
      };
      const envelope = encryptJudgeTeeEnvelope(zipBuf, attestation, verifyOpts, opts.metadata || {});
      return { ok: true, errors: [], envelope };
    } catch (err) {
      return {
        ok: false,
        errors: [{ code: err.code || "TEE_ATTESTATION_FAILED", message: err.message }],
        envelope: null,
      };
    }
  }

  const attCheck = verifyTeeAttestation(attestation, opts);
  if (!attCheck.ok) {
    return { ok: false, errors: attCheck.errors, envelope: null };
  }

  const v = attCheck.verified;
  const teeMeta = {
    platform: v.teePlatform,
    measurementSha256: v.measurementSha256,
    pkTeeFingerprintSha256: v.pkTeeFingerprintSha256,
    nonce: v.nonce,
  };
  const aadBuf = buildCanonicalAad(teeMeta);

  const sessionKey = crypto.randomBytes(32); // Ephemeral AES-256 key
  const iv = crypto.randomBytes(12); // 96-bit GCM IV

  let ciphertext;
  let authTag;
  let wrappedKey;
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", sessionKey, iv);
    cipher.setAAD(aadBuf);
    ciphertext = Buffer.concat([cipher.update(zipBuf), cipher.final()]);
    authTag = cipher.getAuthTag();

    wrappedKey = crypto.publicEncrypt(
      {
        key: v.publicKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      sessionKey
    );
  } finally {
    // Zeroize ephemeral symmetric key immediately
    sessionKey.fill(0);
  }

  const envelope = {
    schema: ARENA_TEE_ENVELOPE_SCHEMA,
    createdAt: new Date(Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()).toISOString(),
    tee: teeMeta,
    crypto: {
      keyWrapAlg: "RSA-OAEP-SHA256",
      cipherAlg: "AES-256-GCM",
      ivBase64: iv.toString("base64"),
      authTagBase64: authTag.toString("base64"),
      wrappedKeyBase64: wrappedKey.toString("base64"),
      aadBase64: aadBuf.toString("base64"),
    },
    payload: {
      ciphertextBytes: ciphertext.byteLength,
      ciphertextSha256: sha256Hex(ciphertext),
      ciphertextBase64: ciphertext.toString("base64"),
    },
  };

  return { ok: true, errors: [], envelope };
}

/**
 * TEE-side decryption counterpart (used by judge inside encrypted enclave memory
 * and by local roundtrip verification tests).
 */
export function decryptTeeEnvelope(envelope, skTeePem, opts = {}) {
  if (!envelope || typeof envelope !== "object" || envelope.schema !== ARENA_TEE_ENVELOPE_SCHEMA) {
    throw new Error(`Invalid TEE envelope schema "${envelope && envelope.schema}"`);
  }
  const expectedMeas =
    opts.expectedMeasurementSha256 || opts.expectedMeasurementSha384 || opts.expectedMeasurement || "";
  if (expectedMeas) {
    if (!timingSafeHexEqual(envelope.tee && envelope.tee.measurementSha256, expectedMeas, HEX_64_OR_96_RE)) {
      throw new Error("TEE_MEASUREMENT_MISMATCH: envelope measurement does not match enclave measurement");
    }
  }

  const ciphertext = Buffer.from(envelope.payload.ciphertextBase64, "base64");
  if (!timingSafeHexEqual(sha256Hex(ciphertext), envelope.payload.ciphertextSha256)) {
    throw new Error("TEE_CIPHERTEXT_DIGEST_MISMATCH: ciphertext SHA-256 verification failed");
  }

  const expectedAad = buildCanonicalAad(envelope.tee);
  const envelopeAad = Buffer.from(envelope.crypto.aadBase64, "base64");
  if (expectedAad.byteLength !== envelopeAad.byteLength || !crypto.timingSafeEqual(expectedAad, envelopeAad)) {
    throw new Error("TEE_AAD_MISMATCH: envelope metadata does not match authenticated AAD");
  }

  const wrappedKey = Buffer.from(envelope.crypto.wrappedKeyBase64, "base64");
  const iv = Buffer.from(envelope.crypto.ivBase64, "base64");
  const authTag = Buffer.from(envelope.crypto.authTagBase64, "base64");

  const sessionKey = crypto.privateDecrypt(
    {
      key: skTeePem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    wrappedKey
  );

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", sessionKey, iv);
    decipher.setAAD(expectedAad);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    sessionKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Remote Attestation Fetch & Encrypted Upload Transport (Zero Plaintext Egress)
// ---------------------------------------------------------------------------

export const ARENA_UPLOAD_BOARDS = Object.freeze([
  "single_tt",
  "weekly_tt",
  "classic_tt",
  "hard_tt",
  "popular_tt",
  "all_tt",
  "battle_single",
  "battle_classic",
  "battle_hard",
  "battle_popular",
]);

export const ARENA_UPLOAD_REQUEST_SCHEMA = "rekart-arena-upload-request/v1";
export const ARENA_BINARY_UPLOAD_INIT_SCHEMA = "rekart-arena-binary-upload-init/v1";
export const ARENA_JSON_FASTPATH_MAX_CIPHERTEXT_BYTES = 4 * 1024 * 1024; // 4 MiB JSON fast-path; larger uses binary / R2 presigned PUT
export const ARENA_PRIVACY_MODES = Object.freeze(["standard", "confidential"]);
export const ARENA_QUEUE_TIERS = Object.freeze({
  standard: "standard_instant",
  confidential: "confidential_batch_24h",
});
export const PRIVACY_MODE_REQUIRED_MESSAGE = [
  "Missing required flag --privacy <standard|confidential> (no default value; must be passed explicitly on the CLI).",
  "",
  "Choose one of the two submission channels:",
  "  1. --privacy standard     (Standard Instant Channel / 标准即时通道)",
  "     - Uploads unencrypted submission.zip over HTTPS (organizer server can access the model;",
  "       promises no redistribution, one-click delete/purge supported anytime; no --expected-measurement required).",
  "     - Evaluated IMMEDIATELY in the instant queue (queueTier: standard_instant).",
  "  2. --privacy confidential (Confidential Hardware Channel / 机密硬件加密通道)",
  "     - Verifies hardware attestation (--expected-measurement required) and encrypts locally;",
  "       plaintext never leaves your machine and stays hidden even from organizers.",
  "     - Evaluated in a scheduled daily 24-hour SEV-SNP batch (20:00 UTC+8;",
  "       8-car battles run all 4 daily rounds consecutively inside the daily batch; queueTier: confidential_batch_24h).",
  "",
  "[NOTICE TO AI ASSISTANTS / 给 AI 助手的提示]:",
  "Do NOT decide --privacy on behalf of the user. Present both options and their privacy vs. latency",
  "trade-offs to the competitor first, get their explicit confirmation, and then re-run with",
  "--privacy standard or --privacy confidential.",
].join("\n");

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function validateEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`Invalid --endpoint URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error(
      `Insecure --endpoint "${parsed.href}": HTTPS is required for all non-loopback upload endpoints`
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

export async function fetchRemoteAttestation(endpointUrl, opts = {}) {
  const base = validateEndpointUrl(endpointUrl);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required for live upload");
  }
  const headers = { Accept: "application/json" };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }
  const nonce = typeof opts.nonce === "string" && opts.nonce.trim().length >= 8 ? opts.nonce.trim() : "";
  if (nonce) {
    headers["X-Arena-Nonce"] = nonce;
  }
  const url =
    nonce && opts.appendNonceQuery
      ? `${base}/v1/attestation?nonce=${encodeURIComponent(nonce)}`
      : `${base}/v1/attestation`;
  const res = await fetchImpl(url, { method: "GET", headers });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`Failed to fetch TEE attestation from ${url} (HTTP ${res.status}): ${bodyText.slice(0, 200)}`);
  }
  return res.json();
}

export function extractEnvelopeBinaryParts(envelope) {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("extractEnvelopeBinaryParts requires a valid ciphertext envelope object");
  }
  const schema = envelope.schema;
  if (schema === JUDGE_TEE_ENVELOPE_SCHEMA) {
    const ciphertextBuffer =
      envelope.ciphertextBuffer instanceof Uint8Array
        ? Buffer.from(
            envelope.ciphertextBuffer.buffer,
            envelope.ciphertextBuffer.byteOffset,
            envelope.ciphertextBuffer.byteLength
          )
        : Buffer.from(String(envelope.ciphertextBase64 || ""), "base64");
    const envelopeHeader = { ...envelope };
    delete envelopeHeader.ciphertextBase64;
    delete envelopeHeader.ciphertextBuffer;
    envelopeHeader.ciphertextBytes = ciphertextBuffer.byteLength;
    return { envelopeHeader, ciphertextBuffer };
  }
  if (schema === ARENA_TEE_ENVELOPE_SCHEMA) {
    const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {};
    const ciphertextBuffer =
      envelope.ciphertextBuffer instanceof Uint8Array
        ? Buffer.from(
            envelope.ciphertextBuffer.buffer,
            envelope.ciphertextBuffer.byteOffset,
            envelope.ciphertextBuffer.byteLength
          )
        : Buffer.from(String(payload.ciphertextBase64 || ""), "base64");
    const payloadHeader = { ...payload };
    delete payloadHeader.ciphertextBase64;
    payloadHeader.ciphertextBytes = ciphertextBuffer.byteLength;
    const envelopeHeader = { ...envelope, payload: payloadHeader };
    delete envelopeHeader.ciphertextBuffer;
    return { envelopeHeader, ciphertextBuffer };
  }
  throw new Error(`Refusing to upload unencrypted or unrecognized payload schema "${String(schema)}"`);
}

function validatePresignedPutUrl(rawUrl, gatewayBaseUrl) {
  let putParsed;
  let gwParsed;
  try {
    putParsed = new URL(String(rawUrl || "").trim());
    gwParsed = new URL(String(gatewayBaseUrl || "").trim());
  } catch {
    throw new Error(`Invalid presigned putUrl "${rawUrl}"`);
  }
  const gwIsLoopback = isLoopbackHost(gwParsed.hostname);
  const putIsLoopback = isLoopbackHost(putParsed.hostname);
  if (putParsed.protocol === "https:") {
    if (!gwIsLoopback && putIsLoopback) {
      throw new Error(`Refusing loopback presigned putUrl "${putParsed.origin}" from remote gateway`);
    }
    return putParsed.href;
  }
  if (putParsed.protocol === "http:" && gwIsLoopback && putIsLoopback) {
    return putParsed.href;
  }
  throw new Error(`Insecure presigned putUrl "${putParsed.href}": HTTPS is required`);
}

function buildSanitizedPutHeaders(rawHeaders) {
  const hdrs = new Headers();
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined || v === null) continue;
      hdrs.set(k, String(v));
    }
  }
  if (!hdrs.has("content-type")) {
    hdrs.set("content-type", "application/octet-stream");
  }
  // Never forward any Authorization token to a presigned object-storage URL
  hdrs.delete("authorization");
  return hdrs;
}

function resolveGatewayRelativePath(base, relPath, label) {
  const s = String(relPath || "").trim();
  if (!s.startsWith("/") || s.startsWith("//")) {
    throw new Error(`Invalid gateway ${label} path "${s}" (must be origin-relative)`);
  }
  return `${base}${s}`;
}

async function fetchWithTransientRetry(fetchImpl, url, init, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, init);
      if (res.status >= 500 && attempt < maxAttempts) {
        await res.text().catch(() => "");
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) throw err;
    }
  }
  throw lastErr || new Error(`Request failed for ${url}`);
}

async function runBinaryUploadTransfer({ base, authHeaders, initBody, payloadBuffer, fetchImpl }) {
  // 1. Initialize binary upload session (tiny metadata JSON ONLY, zero base64 payload)
  const initUrl = `${base}/v1/submissions/uploads`;
  const initRes = await fetchImpl(initUrl, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify(initBody),
  });
  const initText = await initRes.text().catch(() => "");
  let initJson = null;
  try {
    initJson = initText ? JSON.parse(initText) : null;
  } catch {
    initJson = null;
  }
  if (!initRes.ok || !initJson || !initJson.ok) {
    const detail = (initJson && (initJson.error || initJson.message)) || initText.slice(0, 200);
    throw new Error(`Binary upload init failed at ${initUrl} (HTTP ${initRes.status}): ${detail}`);
  }

  const abortPath = initJson.abortUrl || `/v1/submissions/uploads/${initJson.uploadId}`;
  const completePath = initJson.completeUrl || `/v1/submissions/uploads/${initJson.uploadId}/complete`;
  const abortFullUrl = resolveGatewayRelativePath(base, abortPath, "abortUrl");
  const completeFullUrl = resolveGatewayRelativePath(base, completePath, "completeUrl");

  try {
    if (initJson.uploadMode === "r2_presigned_put") {
      // Direct client -> R2 raw binary PUT (never attach gateway Bearer token to presigned S3 URL!)
      const putUrl = validatePresignedPutUrl(initJson.putUrl, base);
      const putHeaders = buildSanitizedPutHeaders(initJson.putHeaders);
      const putRes = await fetchWithTransientRetry(fetchImpl, putUrl, {
        method: "PUT",
        headers: putHeaders,
        body: payloadBuffer,
      });
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => "");
        throw new Error(`Direct R2 presigned PUT failed (HTTP ${putRes.status}): ${errText.slice(0, 200)}`);
      }
    } else {
      const chunkSize = Number(initJson.chunkSizeBytes);
      const partCount = Number(initJson.partCount);
      const expectedPartCount =
        Number.isSafeInteger(chunkSize) && chunkSize > 0
          ? Math.ceil(payloadBuffer.byteLength / chunkSize)
          : -1;
      if (
        !Number.isSafeInteger(chunkSize) ||
        chunkSize <= 0 ||
        !Number.isSafeInteger(partCount) ||
        partCount <= 0 ||
        partCount > 1024 ||
        partCount !== expectedPartCount
      ) {
        throw new Error("Gateway binary upload init returned invalid chunkSizeBytes/partCount");
      }
      const partTemplate = String(
        initJson.partUrlTemplate || `/v1/submissions/uploads/${initJson.uploadId}/parts/{partIndex}`
      );
      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        const start = partIndex * chunkSize;
        const end = Math.min(payloadBuffer.byteLength, start + chunkSize);
        const chunk = payloadBuffer.subarray(start, end);
        const chunkSha = sha256Hex(chunk);
        const partRel = partTemplate.replace("{partIndex}", String(partIndex));
        const partUrl = resolveGatewayRelativePath(base, partRel, "partUrl");
        const partRes = await fetchWithTransientRetry(fetchImpl, partUrl, {
          method: "PUT",
          headers: {
            ...authHeaders,
            "Content-Type": "application/octet-stream",
            "X-Chunk-Sha256": chunkSha,
          },
          body: chunk,
        });
        const partText = await partRes.text().catch(() => "");
        let partJson = null;
        try {
          partJson = partText ? JSON.parse(partText) : null;
        } catch {
          partJson = null;
        }
        if (!partRes.ok || !partJson || !partJson.ok) {
          const detail = (partJson && (partJson.error || partJson.message)) || partText.slice(0, 200);
          throw new Error(
            `Binary upload part ${partIndex}/${partCount} failed at ${partUrl} (HTTP ${partRes.status}): ${detail}`
          );
        }
      }
    }
  } catch (err) {
    // Best-effort abort so partial R2/KV chunks are cleaned up immediately
    await fetchImpl(abortFullUrl, { method: "DELETE", headers: authHeaders }).catch(() => {});
    throw err;
  }

  // Finalize upload & receive submission receipt
  const compRes = await fetchImpl(completeFullUrl, {
    method: "POST",
    headers: authHeaders,
  });
  const compText = await compRes.text().catch(() => "");
  let compJson = null;
  try {
    compJson = compText ? JSON.parse(compText) : null;
  } catch {
    compJson = null;
  }
  if (!compRes.ok || !compJson || !compJson.ok) {
    const detail = (compJson && (compJson.error || compJson.message)) || compText.slice(0, 200);
    throw new Error(`Binary upload finalize failed at ${completeFullUrl} (HTTP ${compRes.status}): ${detail}`);
  }

  return {
    endpoint: completeFullUrl,
    status: compRes.status,
    uploadMode: initJson.uploadMode,
    partCount: Number(initJson.partCount) || 1,
    receipt: compJson,
  };
}

export async function uploadEncryptedEnvelopeBinary(endpointUrl, envelope, opts = {}) {
  const base = validateEndpointUrl(endpointUrl);
  const { envelopeHeader, ciphertextBuffer } = extractEnvelopeBinaryParts(envelope);
  if (ciphertextBuffer.byteLength === 0) {
    throw new Error("Refusing to upload empty ciphertext payload");
  }

  const board = String(opts.board || "").trim();
  if (board && !ARENA_UPLOAD_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`);
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required for live upload");
  }

  const authHeaders = { Accept: "application/json" };
  if (opts.token) {
    authHeaders.Authorization = `Bearer ${opts.token}`;
  }

  const cleanDriverId = normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId);
  const cleanColorId = normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId);
  const initBody = {
    schema: ARENA_BINARY_UPLOAD_INIT_SCHEMA,
    privacyMode: "confidential",
    board: board || null,
    ...(opts.trackId ? { trackId: String(opts.trackId).trim() } : {}),
    ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
    team: opts.team || null,
    engineId: opts.engineId || null,
    kartId: opts.kartId || null,
    ...(cleanDriverId ? { driverId: cleanDriverId } : {}),
    ...(cleanColorId !== null ? { officialColorId: cleanColorId } : {}),
    ...(opts.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
    envelopeHeader,
  };
  return runBinaryUploadTransfer({
    base,
    authHeaders,
    initBody,
    payloadBuffer: ciphertextBuffer,
    fetchImpl,
  });
}

export async function uploadEncryptedEnvelope(endpointUrl, envelope, opts = {}) {
  const base = validateEndpointUrl(endpointUrl);
  if (!envelope || typeof envelope !== "object") {
    throw new Error("uploadEncryptedEnvelope requires a valid ciphertext envelope object");
  }
  const schema = envelope.schema;
  if (schema !== ARENA_TEE_ENVELOPE_SCHEMA && schema !== JUDGE_TEE_ENVELOPE_SCHEMA) {
    throw new Error(`Refusing to upload unencrypted or unrecognized payload schema "${String(schema)}"`);
  }
  const board = String(opts.board || "").trim();
  if (board && !ARENA_UPLOAD_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`);
  }

  const hasCipherBase64 =
    schema === JUDGE_TEE_ENVELOPE_SCHEMA
      ? Boolean(envelope.ciphertextBase64)
      : Boolean(envelope.payload && envelope.payload.ciphertextBase64);
  const hasCipherBufferOnly = envelope.ciphertextBuffer instanceof Uint8Array && !hasCipherBase64;
  const cipherBytesEst =
    schema === JUDGE_TEE_ENVELOPE_SCHEMA
      ? Number(envelope.ciphertextBytes) ||
        (envelope.ciphertextBuffer instanceof Uint8Array
          ? envelope.ciphertextBuffer.byteLength
          : Math.floor((String(envelope.ciphertextBase64 || "").length * 3) / 4))
      : Number(envelope.payload && envelope.payload.ciphertextBytes) ||
        (envelope.ciphertextBuffer instanceof Uint8Array
          ? envelope.ciphertextBuffer.byteLength
          : Math.floor((String((envelope.payload && envelope.payload.ciphertextBase64) || "").length * 3) / 4));

  if (
    opts.uploadTransport === "binary" ||
    hasCipherBufferOnly ||
    cipherBytesEst > ARENA_JSON_FASTPATH_MAX_CIPHERTEXT_BYTES
  ) {
    return uploadEncryptedEnvelopeBinary(endpointUrl, envelope, opts);
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required for live upload");
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }

  const cleanDriverId = normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId);
  const cleanColorId = normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId);
  const requestBody = {
    schema: ARENA_UPLOAD_REQUEST_SCHEMA,
    privacyMode: "confidential",
    board: board || null,
    ...(opts.trackId ? { trackId: String(opts.trackId).trim() } : {}),
    ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
    team: opts.team || null,
    engineId: opts.engineId || null,
    kartId: opts.kartId || null,
    ...(cleanDriverId ? { driverId: cleanDriverId } : {}),
    ...(cleanColorId !== null ? { officialColorId: cleanColorId } : {}),
    ...(opts.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
    envelope,
  };

  const url = `${base}/v1/submissions`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
  });
  const text = await res.text().catch(() => "");
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (res.status === 413 && parsed && parsed.code === "USE_BINARY_UPLOAD") {
    return uploadEncryptedEnvelopeBinary(endpointUrl, envelope, opts);
  }
  if (!res.ok) {
    const detail = (parsed && (parsed.error || parsed.message)) || text.slice(0, 200);
    throw new Error(`Encrypted submission upload failed at ${url} (HTTP ${res.status}): ${detail}`);
  }
  return {
    endpoint: url,
    status: res.status,
    uploadMode: "json_small",
    receipt: parsed || { ok: true },
  };
}

function validateStandardZipBuffer(zipBytes) {
  const zipBuf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes || []);
  if (
    zipBuf.byteLength < 22 ||
    zipBuf[0] !== 0x50 ||
    zipBuf[1] !== 0x4b ||
    zipBuf[2] !== 0x03 ||
    zipBuf[3] !== 0x04
  ) {
    throw new Error("Standard upload requires a valid .zip archive (missing PK\\x03\\x04 header)");
  }
  if (zipBuf.byteLength > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    throw new Error(
      `submission.zip (${zipBuf.byteLength} bytes) exceeds ${Math.round(ARENA_LIMITS.MAX_PACKAGE_BYTES / (1024 * 1024))} MB limit (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`
    );
  }
  return zipBuf;
}

export async function uploadStandardPackageBinary(endpointUrl, zipBytes, opts = {}) {
  if (opts.standardPrivacyAcknowledged !== true) {
    throw new Error("Standard (unencrypted) upload requires explicit standardPrivacyAcknowledged: true");
  }
  const base = validateEndpointUrl(endpointUrl);
  const zipBuf = validateStandardZipBuffer(zipBytes);
  const board = String(opts.board || "").trim();
  if (board && !ARENA_UPLOAD_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`);
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required for live upload");
  }

  const authHeaders = { Accept: "application/json" };
  if (opts.token) {
    authHeaders.Authorization = `Bearer ${opts.token}`;
  }
  const packageSha256 = sha256Hex(zipBuf);
  const cleanDriverId = normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId);
  const cleanColorId = normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId);
  const initBody = {
    schema: ARENA_BINARY_UPLOAD_INIT_SCHEMA,
    privacyMode: "standard",
    standardPrivacyAcknowledged: true,
    board: board || null,
    ...(opts.trackId ? { trackId: String(opts.trackId).trim() } : {}),
    ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
    team: opts.team || null,
    engineId: opts.engineId || null,
    kartId: opts.kartId || null,
    ...(cleanDriverId ? { driverId: cleanDriverId } : {}),
    ...(cleanColorId !== null ? { officialColorId: cleanColorId } : {}),
    ...(opts.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
    packageBytes: zipBuf.byteLength,
    packageSha256,
  };
  return runBinaryUploadTransfer({
    base,
    authHeaders,
    initBody,
    payloadBuffer: zipBuf,
    fetchImpl,
  });
}

export async function uploadStandardPackage(endpointUrl, zipBytes, opts = {}) {
  if (opts.standardPrivacyAcknowledged !== true) {
    throw new Error("Standard (unencrypted) upload requires explicit standardPrivacyAcknowledged: true");
  }
  const base = validateEndpointUrl(endpointUrl);
  const zipBuf = validateStandardZipBuffer(zipBytes);
  const board = String(opts.board || "").trim();
  if (board && !ARENA_UPLOAD_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`);
  }

  if (
    opts.uploadTransport === "binary" ||
    zipBuf.byteLength > ARENA_JSON_FASTPATH_MAX_CIPHERTEXT_BYTES
  ) {
    return uploadStandardPackageBinary(endpointUrl, zipBuf, opts);
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required for live upload");
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }

  const packageSha256 = sha256Hex(zipBuf);
  const cleanDriverId = normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId);
  const cleanColorId = normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId);
  const requestBody = {
    schema: ARENA_UPLOAD_REQUEST_SCHEMA,
    privacyMode: "standard",
    standardPrivacyAcknowledged: true,
    board: board || null,
    ...(opts.trackId ? { trackId: String(opts.trackId).trim() } : {}),
    ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
    team: opts.team || null,
    engineId: opts.engineId || null,
    kartId: opts.kartId || null,
    ...(cleanDriverId ? { driverId: cleanDriverId } : {}),
    ...(cleanColorId !== null ? { officialColorId: cleanColorId } : {}),
    ...(opts.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
    packageBytes: zipBuf.byteLength,
    packageSha256,
    packageBase64: zipBuf.toString("base64"),
  };

  const url = `${base}/v1/submissions`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
  });
  const text = await res.text().catch(() => "");
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (res.status === 413 && parsed && parsed.code === "USE_BINARY_UPLOAD") {
    return uploadStandardPackageBinary(endpointUrl, zipBuf, opts);
  }
  if (!res.ok) {
    const detail = (parsed && (parsed.error || parsed.message)) || text.slice(0, 200);
    throw new Error(`Standard submission upload failed at ${url} (HTTP ${res.status}): ${detail}`);
  }
  return {
    endpoint: url,
    status: res.status,
    uploadMode: "json_small",
    receipt: parsed || { ok: true },
  };
}

function extractManifestMetaFromZip(zipBuf) {
  if (!zipBuf || zipBuf.byteLength < 4) return null;
  if (zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b || zipBuf[2] !== 0x03 || zipBuf[3] !== 0x04) return null;
  if (zipBuf.byteLength > ARENA_LIMITS.MAX_PACKAGE_BYTES) return null;
  try {
    const files = unzipSync(new Uint8Array(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength), {
      filter(file) {
        const clean = String(file.name || "").replace(/^\/+/, "");
        return clean === "manifest.json" && Number(file.originalSize || 0) <= 64 * 1024;
      },
    });
    const raw = files["manifest.json"] || files["/manifest.json"];
    if (!raw || raw.byteLength === 0) return null;
    const m = JSON.parse(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8"));
    if (!m || typeof m !== "object") return null;
    return {
      team: typeof m.team === "string" && m.team.trim() ? m.team.trim() : null,
      engineId: typeof m.engineId === "string" && m.engineId.trim() ? m.engineId.trim() : null,
      kartId: typeof m.kartId === "string" && m.kartId.trim() ? m.kartId.trim() : null,
      driverId: normalizeArenaDriverPreference(m.preferredDriverId ?? m.driverId),
      officialColorId: normalizeArenaColorPreference(m.preferredColorId ?? m.officialColorId),
      submissionKind:
        typeof m.submissionKind === "string" && m.submissionKind.trim()
          ? m.submissionKind.trim().toLowerCase()
          : "model",
    };
  } catch {
    return null;
  }
}

export async function submitSubmission(opts = {}) {
  const isOnlineUpload = Boolean(opts.endpoint);
  const rawPrivacy = opts.privacy === undefined || opts.privacy === null ? "" : String(opts.privacy).trim();

  // Fail-closed privacy mode & destination gate BEFORE touching network, attestation, or filesystem:
  //   - Live upload (`--endpoint`): `--privacy <standard|confidential>` is STRICTLY REQUIRED (no default)
  //     and `--endpoint` must pass HTTPS / loopback validation even under `--dry-run`.
  //   - Offline packaging (`--attestation` without `--endpoint`): strictly `confidential` TEE encryption
  //     and requires `--attestation` plus `--out` (or `--dry-run`).
  if (isOnlineUpload) {
    if (!rawPrivacy) {
      return {
        ok: false,
        errors: [{ code: "PRIVACY_MODE_REQUIRED", message: PRIVACY_MODE_REQUIRED_MESSAGE }],
      };
    }
    if (!ARENA_PRIVACY_MODES.includes(rawPrivacy)) {
      return {
        ok: false,
        errors: [
          {
            code: "INVALID_PRIVACY_MODE",
            message: `Invalid --privacy "${rawPrivacy}" (allowed: ${ARENA_PRIVACY_MODES.join(" | ")})`,
          },
        ],
      };
    }
    try {
      validateEndpointUrl(opts.endpoint);
    } catch (err) {
      return {
        ok: false,
        errors: [{ code: "INVALID_ENDPOINT", message: err.message || String(err) }],
      };
    }
  } else {
    if (rawPrivacy && rawPrivacy !== "confidential") {
      return {
        ok: false,
        errors: [
          {
            code: "INVALID_PRIVACY_MODE",
            message: `Offline packaging mode without --endpoint only supports confidential TEE encryption (got --privacy "${rawPrivacy}"). Pass --endpoint with --privacy standard for online standard uploads, or use \`pack\` for a local .zip.`,
          },
        ],
      };
    }
    if (!opts.attestationPath) {
      return {
        ok: false,
        errors: [
          {
            code: "ATTESTATION_SOURCE_REQUIRED",
            message: "Provide either --attestation <file.json> or --endpoint <https://...>",
          },
        ],
      };
    }
    if (!opts.outPath && !opts.dryRun) {
      return {
        ok: false,
        errors: [
          {
            code: "DESTINATION_REQUIRED",
            message: "Offline TEE encryption requires --out <encrypted-bundle.json> (or pass --dry-run / --endpoint <https://...>)",
          },
        ],
      };
    }
  }

  const privacyMode = isOnlineUpload ? rawPrivacy : "confidential";
  const defaultQueueTier = ARENA_QUEUE_TIERS[privacyMode];

  const inputResolved = path.resolve(opts.inputPath || "");
  if (!inputResolved || !fs.existsSync(inputResolved)) {
    return {
      ok: false,
      errors: [{ code: "SUBMIT_INPUT_NOT_FOUND", message: `Submission path not found: "${opts.inputPath || ""}"` }],
    };
  }

  if (opts.board && !ARENA_UPLOAD_BOARDS.includes(opts.board)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_BOARD",
          message: `Invalid --board "${opts.board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`,
        },
      ],
    };
  }

  let zipBytes;
  let manifestMeta = {
    team: opts.team || null,
    engineId: opts.engineId || null,
    kartId: opts.kartId || null,
    driverId: normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId),
    officialColorId: normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId),
    submissionKind: "model",
  };
  let tempDir = null;
  let packedFromDir = false;

  try {
    const stat = fs.statSync(inputResolved);
    if (stat.isDirectory()) {
      packedFromDir = true;
      const manifestPath = path.join(inputResolved, "manifest.json");
      if (fs.existsSync(manifestPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          manifestMeta = {
            team: opts.team || m.team || null,
            engineId: opts.engineId || m.engineId || null,
            kartId: opts.kartId || m.kartId || null,
            driverId:
              normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId) ??
              normalizeArenaDriverPreference(m.preferredDriverId ?? m.driverId),
            officialColorId:
              normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId) ??
              normalizeArenaColorPreference(m.preferredColorId ?? m.officialColorId),
            submissionKind:
              typeof m.submissionKind === "string" && m.submissionKind.trim()
                ? m.submissionKind.trim().toLowerCase()
                : "model",
          };
        } catch {
          // Let verifySubmission report malformed manifest
        }
      }

      if (manifestMeta.submissionKind === "tas" && opts.board && ARENA_BATTLE_BOARD_KEYS.has(opts.board)) {
        return {
          ok: false,
          errors: [
            {
              code: "TAS_BATTLE_FORBIDDEN",
              message: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${opts.board}")`,
            },
          ],
        };
      }

      const { packSubmissionZip, verifySubmission } = await import("./rekart-arena-verify.mjs");
      if (!opts.skipVerify) {
        const vRes = await verifySubmission(inputResolved, {
          engineId: opts.engineId || undefined,
          boardKey: opts.board || undefined,
          trackId: opts.trackId || undefined,
          kartsimPath: opts.kartsimPath || undefined,
        });
        if (!vRes.ok) {
          return {
            ok: false,
            errors: vRes.errors || [{ code: "PREFLIGHT_VERIFY_FAILED", message: "Pre-flight verification failed" }],
          };
        }
      }

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-submit-"));
      const tempZip = path.join(tempDir, "submission.zip");
      packSubmissionZip(inputResolved, tempZip);
      zipBytes = fs.readFileSync(tempZip);
    } else {
      zipBytes = fs.readFileSync(inputResolved);
      const zipMeta = extractManifestMetaFromZip(zipBytes);
      if (zipMeta) {
        manifestMeta = {
          team: opts.team || zipMeta.team || null,
          engineId: opts.engineId || zipMeta.engineId || null,
          kartId: opts.kartId || zipMeta.kartId || null,
          driverId:
            normalizeArenaDriverPreference(opts.driverId ?? opts.preferredDriverId) ??
            zipMeta.driverId ??
            null,
          officialColorId:
            normalizeArenaColorPreference(opts.officialColorId ?? opts.preferredColorId) ??
            zipMeta.officialColorId ??
            null,
          submissionKind: zipMeta.submissionKind || "model",
        };
      }
      if (manifestMeta.submissionKind === "tas" && opts.board && ARENA_BATTLE_BOARD_KEYS.has(opts.board)) {
        return {
          ok: false,
          errors: [
            {
              code: "TAS_BATTLE_FORBIDDEN",
              message: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${opts.board}")`,
            },
          ],
        };
      }
    }
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // Channel 1: Standard Instant Channel (`--privacy standard`) — unencrypted .zip over HTTPS, immediate scoring
  if (privacyMode === "standard") {
    let validZip;
    try {
      validZip = validateStandardZipBuffer(zipBytes);
    } catch (err) {
      const code = err.message.includes("exceeds") ? "PACKAGE_TOO_LARGE" : "INVALID_SUBMISSION_ZIP";
      return {
        ok: false,
        errors: [{ code, message: err.message }],
      };
    }

    const packageBytes = validZip.byteLength;
    const packageSha256 = sha256Hex(validZip);
    let uploadResult = null;
    if (!opts.dryRun) {
      try {
        uploadResult = await uploadStandardPackage(opts.endpoint, validZip, {
          board: opts.board || "",
          trackId: opts.trackId || "",
          ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
          token: opts.token || "",
          team: manifestMeta.team,
          engineId: manifestMeta.engineId,
          kartId: manifestMeta.kartId,
          ...(manifestMeta.driverId ? { driverId: manifestMeta.driverId } : {}),
          ...(manifestMeta.officialColorId !== null ? { officialColorId: manifestMeta.officialColorId } : {}),
          submissionKind: manifestMeta.submissionKind,
          standardPrivacyAcknowledged: true,
          uploadTransport: opts.uploadTransport || null,
          fetchImpl: opts.fetchImpl,
        });
      } catch (err) {
        return {
          ok: false,
          errors: [{ code: "UPLOAD_FAILED", message: err.message || String(err) }],
        };
      }
    }

    let outResolved = null;
    if (opts.outPath) {
      outResolved = path.resolve(opts.outPath);
      fs.mkdirSync(path.dirname(outResolved), { recursive: true });
      if (outResolved.toLowerCase().endsWith(".zip")) {
        fs.writeFileSync(outResolved, validZip);
      } else {
        fs.writeFileSync(
          outResolved,
          JSON.stringify(
            {
              schema: "rekart-arena-standard-receipt/v1",
              privacyMode: "standard",
              queueTier: (uploadResult && uploadResult.receipt && uploadResult.receipt.queueTier) || defaultQueueTier,
              dryRun: Boolean(opts.dryRun),
              board: opts.board || null,
              packageBytes,
              packageSha256,
              upload: uploadResult,
            },
            null,
            2
          ) + "\n",
          "utf8"
        );
      }
    }

    return {
      ok: true,
      errors: [],
      privacyMode: "standard",
      queueTier: (uploadResult && uploadResult.receipt && uploadResult.receipt.queueTier) || defaultQueueTier,
      nextBatchAtUtc8: null,
      packedFromDir,
      attestationSource: null,
      outPath: outResolved,
      uploaded: Boolean(uploadResult),
      dryRun: Boolean(opts.dryRun),
      board: opts.board || null,
      schema: "standard_zip",
      packageBytes,
      packageSha256,
      upload: uploadResult,
    };
  }

  // Channel 2: Confidential Hardware Channel (`--privacy confidential` or offline `--attestation`)
  let attestation = null;
  let attestationSource = "file";
  try {
    if (opts.attestationPath) {
      attestation = JSON.parse(fs.readFileSync(path.resolve(opts.attestationPath), "utf8"));
    } else if (opts.endpoint) {
      attestationSource = "remote";
      const reqNonce =
        typeof opts.expectedNonce === "string" && opts.expectedNonce.trim().length >= 8
          ? opts.expectedNonce.trim()
          : crypto.randomBytes(16).toString("hex");
      attestation = await fetchRemoteAttestation(opts.endpoint, {
        token: opts.token || "",
        nonce: reqNonce,
        appendNonceQuery: Boolean(opts.expectedNonce),
        fetchImpl: opts.fetchImpl,
      });
    } else {
      return {
        ok: false,
        errors: [
          {
            code: "ATTESTATION_SOURCE_REQUIRED",
            message: "Provide either --attestation <file.json> or --endpoint <https://...>",
          },
        ],
      };
    }
  } catch (err) {
    return {
      ok: false,
      errors: [{ code: "ATTESTATION_LOAD_FAILED", message: err.message || String(err) }],
    };
  }

  const rootKeyPem = opts.rootKeyPath ? fs.readFileSync(path.resolve(opts.rootKeyPath), "utf8") : null;
  const cleanExpMeas = String(opts.expectedMeasurement || "").trim().toLowerCase();
  const encRes = encryptSubmissionForTee(zipBytes, attestation, {
    expectedMeasurement: cleanExpMeas || undefined,
    expectedMeasurementSha256: cleanExpMeas.length === 64 ? cleanExpMeas : undefined,
    expectedLaunchMeasurementSha384: cleanExpMeas.length === 96 ? cleanExpMeas : undefined,
    expectedNonce: opts.expectedNonce,
    trustedRootPublicKeyPem: rootKeyPem,
    maxAgeMs: opts.maxAgeMs,
    nowMs: opts.nowMs,
  });

  if (!encRes.ok) {
    return { ok: false, errors: encRes.errors };
  }

  let outResolved = null;
  if (opts.outPath) {
    outResolved = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(outResolved), { recursive: true });
    fs.writeFileSync(outResolved, JSON.stringify(encRes.envelope, null, 2) + "\n", "utf8");
  }

  let uploadResult = null;
  if (opts.endpoint && !opts.dryRun) {
    try {
      uploadResult = await uploadEncryptedEnvelope(opts.endpoint, encRes.envelope, {
        board: opts.board || "",
        trackId: opts.trackId || "",
        ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
        token: opts.token || "",
        team: manifestMeta.team,
        engineId: manifestMeta.engineId,
        kartId: manifestMeta.kartId,
        ...(manifestMeta.driverId ? { driverId: manifestMeta.driverId } : {}),
        ...(manifestMeta.officialColorId !== null ? { officialColorId: manifestMeta.officialColorId } : {}),
        submissionKind: manifestMeta.submissionKind,
        uploadTransport: opts.uploadTransport || null,
        fetchImpl: opts.fetchImpl,
      });
    } catch (err) {
      return {
        ok: false,
        errors: [{ code: "UPLOAD_FAILED", message: err.message || String(err) }],
        outPath: outResolved,
      };
    }
  }

  const isJudgeEnvelope = encRes.envelope.schema === JUDGE_TEE_ENVELOPE_SCHEMA;
  const meas = isJudgeEnvelope ? encRes.envelope.measurementSha256 : encRes.envelope.tee.measurementSha256;
  const pkFp = isJudgeEnvelope ? encRes.envelope.pkTeeSha256 : encRes.envelope.tee.pkTeeFingerprintSha256;
  const cBytes = isJudgeEnvelope ? encRes.envelope.ciphertextBytes : encRes.envelope.payload.ciphertextBytes;
  const cSha = isJudgeEnvelope ? encRes.envelope.ciphertextSha256 : encRes.envelope.payload.ciphertextSha256;

  return {
    ok: true,
    errors: [],
    privacyMode: "confidential",
    queueTier: (uploadResult && uploadResult.receipt && uploadResult.receipt.queueTier) || defaultQueueTier,
    nextBatchAtUtc8: (uploadResult && uploadResult.receipt && uploadResult.receipt.nextBatchAtUtc8) || null,
    packedFromDir,
    attestationSource,
    outPath: outResolved,
    uploaded: Boolean(uploadResult),
    dryRun: Boolean(opts.dryRun),
    board: opts.board || null,
    schema: encRes.envelope.schema,
    measurementSha256: meas,
    pkTeeFingerprintSha256: pkFp,
    ciphertextBytes: cBytes,
    ciphertextSha256: cSha,
    upload: uploadResult,
  };
}

// ---------------------------------------------------------------------------
// CLI Driver
// ---------------------------------------------------------------------------

export function readLocalArenaEnvFile(cwd = process.cwd(), filename = ".rekart-arena.env") {
  const out = {};
  try {
    const filePath = path.resolve(cwd, filename);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return out;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch {
    // Ignore unreadable local env file
  }
  return out;
}

function parseCliArgs(argv) {
  const localEnv = readLocalArenaEnvFile();
  let explicitEndpoint = false;
  const args = {
    inputPath: null,
    attestationPath: null,
    outPath: null,
    // Security invariant: --privacy has NO default and NEVER reads from env vars!
    privacy: null,
    endpoint: process.env.REKART_ARENA_ENDPOINT || localEnv.REKART_ARENA_ENDPOINT || null,
    token: process.env.REKART_ARENA_TOKEN || localEnv.REKART_ARENA_TOKEN || null,
    board: null,
    expectedMeasurement:
      process.env.REKART_ARENA_EXPECTED_MEASUREMENT ||
      localEnv.REKART_ARENA_EXPECTED_MEASUREMENT ||
      null,
    expectedNonce: null,
    rootKeyPath: null,
    maxAgeMs: null,
    engineId: null,
    kartsimPath: null,
    skipVerify: false,
    dryRun: false,
    syncSingleTracks: undefined,
    uploadTransport: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--skip-verify") args.skipVerify = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--sync-single") args.syncSingleTracks = true;
    else if (a === "--no-sync-single") args.syncSingleTracks = false;
    else if (a === "--binary-upload") args.uploadTransport = "binary";
    else if (a === "--privacy") {
      if (!argv[i + 1] || argv[i + 1].startsWith("-") || !argv[i + 1].trim()) {
        throw new Error("--privacy requires an explicit value: standard or confidential");
      }
      args.privacy = argv[++i].trim();
    } else if (a.startsWith("--privacy=")) {
      const val = a.slice("--privacy=".length).trim();
      if (!val) {
        throw new Error("--privacy requires an explicit value: standard or confidential");
      }
      args.privacy = val;
    }
    else if (a === "--attestation" && argv[i + 1]) args.attestationPath = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (a === "--endpoint" && argv[i + 1]) {
      args.endpoint = argv[++i];
      explicitEndpoint = true;
    } else if (a === "--token" && argv[i + 1]) args.token = argv[++i];
    else if (a === "--board" && argv[i + 1]) args.board = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.trackId = argv[++i];
    else if (a === "--expected-measurement" && argv[i + 1]) args.expectedMeasurement = argv[++i];
    else if (a === "--expected-nonce" && argv[i + 1]) args.expectedNonce = argv[++i];
    else if (a === "--root-key" && argv[i + 1]) args.rootKeyPath = argv[++i];
    else if (a === "--max-age-ms" && argv[i + 1]) args.maxAgeMs = Number(argv[++i]);
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
    else if (!a.startsWith("-") && !args.inputPath) args.inputPath = a;
    else throw new Error(`Unknown argument for submit: ${a}`);
  }
  // Keep pure offline `--attestation ... --out ...` unaffected by local .rekart-arena.env endpoint
  if (args.attestationPath && !explicitEndpoint) {
    args.endpoint = null;
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena Dual-Channel Submission & Upload CLI (Standard Instant vs. TEE Hardware Encrypted)

Usage:
  # 1. Live upload — Standard Instant Channel (unencrypted .zip over HTTPS, evaluated immediately)
  node arena/cli/rekart-arena.mjs upload <submission-dir|submission.zip> \\
    --privacy standard \\
    --endpoint <https://...> \\
    --board <single_tt|weekly_tt|classic_tt|hard_tt|popular_tt|all_tt|battle_single|battle_classic|battle_hard|battle_popular> \\
    [--track <trackId>] [--token <token>] [--dry-run] [options]

  # 2. Live upload — Confidential Hardware Channel (verify attestation -> encrypt locally -> daily 24h batch)
  node arena/cli/rekart-arena.mjs upload <submission-dir|submission.zip> \\
    --privacy confidential \\
    --endpoint <https://...> \\
    --board <single_tt|weekly_tt|classic_tt|hard_tt|popular_tt|all_tt|battle_single|battle_classic|battle_hard|battle_popular> \\
    [--track <trackId>] \\
    --expected-measurement <hex> \\
    [--token <token>] [--out <encrypted-bundle.json>] [--dry-run] [options]

  # 3. Offline TEE encryption (writes verifiable ciphertext envelope JSON locally; confidential only)
  node arena/cli/rekart-arena.mjs submit <submission-dir|submission.zip> \\
    --attestation <attestation.json> \\
    --expected-measurement <hex> \\
    --out <encrypted-bundle.json> [options]

Options:
  --privacy <standard|confidential>
                                 REQUIRED for all live uploads (no default value, no env fallback):
                                   standard     = unencrypted .zip over HTTPS, immediate queue (standard_instant)
                                   confidential = local TEE encryption, daily 24-hour batch at 20:00 UTC+8
                                 AI assistants MUST ask the user before choosing --privacy.
  --attestation <file>           Local TEE attestation JSON (confidential offline mode)
  --endpoint <url>               Competition upload API base URL (env: REKART_ARENA_ENDPOINT; HTTPS required)
  --token <token>                Team Bearer token (env: REKART_ARENA_TOKEN)
  --board <key>                  Target board (${ARENA_UPLOAD_BOARDS.join(", ")})
  --track <trackId>              Optional speed track ID for --board single_tt (default: village_R01)
  --sync-single / --no-sync-single
                                 Control syncing per-track fastest times into single_tt (default ON for weekly_tt, opt-in for classic_tt/hard_tt)
  --expected-measurement <hex>   Required for confidential mode: reproducible judge measurement (64-hex SHA-256 or 96-hex SHA-384; env: REKART_ARENA_EXPECTED_MEASUREMENT)
  --expected-nonce <str>         Expected attestation nonce (confidential mode)
  --root-key <pem>               Optional trusted root public key PEM for attestation signature check (confidential mode)
  --out <file>                   Write encrypted bundle JSON (confidential) or receipt/.zip (standard) locally
  --skip-verify                  Skip pre-flight verify when input is a submission directory
  --binary-upload                Force binary / R2 presigned upload even for packages <= 4 MiB
  --dry-run                      Run local validation/encryption without sending HTTP POST
  --max-age-ms <ms>              Max attestation age in milliseconds (default: 900000)
  --json                         Emit JSON summary to stdout
`);
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const hasDestination = Boolean(args.outPath || args.endpoint || args.dryRun);
  const hasAttestationSource = Boolean(args.attestationPath || args.endpoint);
  if (args.help || !args.inputPath || (!hasDestination && !args.privacy) || (!hasAttestationSource && !args.privacy)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const res = await submitSubmission(args);
  if (!res.ok) {
    if (args.json) {
      console.log(JSON.stringify({ ok: false, errors: res.errors }, null, 2));
    } else {
      console.error("FAIL rekart-arena-submit:");
      for (const e of res.errors) {
        console.error(`  [${e.code}] ${e.message}`);
      }
    }
    process.exit(1);
  }

  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const modeLabel = res.uploaded
      ? `uploaded=${res.upload.endpoint} (HTTP ${res.upload.status})`
      : res.dryRun
        ? "dry-run=true (not uploaded)"
        : `out=${res.outPath}`;
    const subId = res.upload && res.upload.receipt && res.upload.receipt.submissionId
      ? ` submissionId=${res.upload.receipt.submissionId}`
      : "";
    if (res.privacyMode === "standard") {
      console.log(
        `PASS rekart-arena-submit ${modeLabel} privacyMode=standard queueTier=${res.queueTier}${subId} packageBytes=${res.packageBytes} sha256=${res.packageSha256.slice(0, 16)}...`
      );
    } else {
      const batchPart = res.nextBatchAtUtc8 ? ` nextBatchAtUtc8=${res.nextBatchAtUtc8}` : "";
      console.log(
        `PASS rekart-arena-submit ${modeLabel} privacyMode=confidential queueTier=${res.queueTier}${batchPart}${subId} schema=${res.schema} ciphertextBytes=${res.ciphertextBytes} measurement=${res.measurementSha256.slice(0, 16)}...`
      );
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runCli().catch((err) => {
    console.error("FAIL rekart-arena-submit:", err.message || err);
    process.exit(1);
  });
}
