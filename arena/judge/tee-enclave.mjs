/*
 * ReKart Arena — Confidential Cloud TEE Enclave & Remote Attestation (`D-REKART-ARENA-V2`).
 *
 * Implements hardware-level model anti-theft (Principle P2):
 *   1. Ephemeral in-memory RSA-OAEP-SHA256 keypair inside the TEE enclave
 *      (private key NEVER touches disk and is destroyed on enclave teardown).
 *   2. Persistent Attested Season Key Vault (`createAttestedSeasonKeyVault`) modeling
 *      Cloud Confidential Computing Attested KMS Key Release (GCP Confidential Space +
 *      Cloud KMS / Azure Confidential Compute + Managed HSM), allowing asynchronous
 *      multi-day ciphertext retention for 8-car online battles across Scale-to-Zero
 *      Spot VM stop/start cycles while denying any unattested or modified VM.
 *   3. Simulated / pluggable AMD SEV-SNP Attestation Report builder & verifier
 *      cryptographically binding `{ measurementSha256, launchMeasurementSha384?,
 *      imageDigest, nonce, pkTeePem, timestamp }` (supporting both 64-hex SHA-256
 *      OCI image digests and 96-hex SHA-384 AMD SEV-SNP 48-byte launch digests).
 *   4. Hybrid RSA-OAEP-SHA256 + AES-256-GCM envelope encryption (client-side)
 *      and strictly-in-RAM decryption (enclave-side, zero disk writes, deterministic
 *      zeroization of session keys and plaintext buffers).
 *   5. Re-exports hardcoded `whitelistEgress` so only approved race outputs leave the enclave.
 *
 * Zero external dependencies; uses only Node.js `node:crypto`.
 */

import crypto from "node:crypto";
import {
  EGRESS_ALLOWED_KEYS,
  assertNoForbiddenEgress,
  inspectEgressCandidate,
  whitelistEgress,
} from "./whitelist-egress.mjs";

export {
  EGRESS_ALLOWED_KEYS,
  assertNoForbiddenEgress,
  inspectEgressCandidate,
  whitelistEgress,
};

export const TEE_ATTESTATION_SCHEMA = "rekart-tee-attestation/v1";
export const TEE_ENVELOPE_SCHEMA = "rekart-tee-envelope/v1";
export const TEE_PLATFORM_AMD_SEV_SNP = "amd-sev-snp";
export const TEE_PLATFORM_INTEL_TDX = "intel-tdx";
export const TEE_PLATFORM_AMD_SEV = "amd-sev";
export const SUPPORTED_TEE_PLATFORMS = Object.freeze([
  TEE_PLATFORM_AMD_SEV_SNP,
  TEE_PLATFORM_INTEL_TDX,
  TEE_PLATFORM_AMD_SEV,
]);
export const TEE_SEASON_KEY_MODE = "attested-season-kms";

const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_96_RE = /^[0-9a-f]{96}$/;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Validate a lowercase hex digest as 64-char SHA-256 (OCI image digest) and/or
 * 96-char SHA-384 (AMD SEV-SNP 48-byte launch measurement).
 */
export function assertDigestHex(
  value,
  label,
  { allowSha256 = true, allowSha384 = true } = {}
) {
  const s = String(value || "").trim().toLowerCase();
  if (allowSha256 && HEX_64_RE.test(s)) return s;
  if (allowSha384 && HEX_96_RE.test(s)) return s;
  const expected =
    allowSha256 && allowSha384
      ? "a 64-character SHA-256 or 96-character SHA-384 lowercase hex digest"
      : allowSha384
        ? "a 96-character lowercase hex SHA-384 digest"
        : "a 64-character lowercase hex SHA-256 digest";
  throw new Error(`tee-enclave: ${label} must be ${expected}`);
}

function canonicalAttestationPayload(fields) {
  const payload = {
    schema: fields.schema,
    platform: fields.platform,
    reportVersion: fields.reportVersion,
    measurementSha256: fields.measurementSha256,
    ...(fields.launchMeasurementSha384
      ? { launchMeasurementSha384: fields.launchMeasurementSha384 }
      : {}),
    imageDigest: fields.imageDigest,
    tcbVersion: fields.tcbVersion,
    policyFlags: fields.policyFlags,
    nonce: fields.nonce,
    pkTeeSha256: fields.pkTeeSha256,
    reportDataSha256: fields.reportDataSha256,
    timestamp: fields.timestamp,
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}

function computeReportDataSha256({
  measurementSha256,
  launchMeasurementSha384 = "",
  nonce,
  pkTeeSha256,
  imageDigest,
  timestamp,
}) {
  return sha256Hex(
    JSON.stringify({
      measurementSha256,
      ...(launchMeasurementSha384 ? { launchMeasurementSha384 } : {}),
      nonce,
      pkTeeSha256,
      imageDigest,
      timestamp,
    })
  );
}

/**
 * Create a simulated AMD SEV-SNP VCEK/ARK attestation signer backed by Ed25519.
 * In production Cloud CVM deployments, pass a hardware-backed signer that invokes
 * `/dev/sev-guest` SNP_GET_REPORT and returns the signed VCEK certificate chain.
 */
export function createSimulatedSevSnpSigner({ keyId = "amd-sev-snp-vcek-sim-v1" } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const rootPublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return {
    keyId,
    algorithm: "ed25519",
    rootPublicKeyPem,
    sign(payloadBuffer) {
      return crypto.sign(null, payloadBuffer, privateKey);
    },
    verify(payloadBuffer, signatureBuffer) {
      return crypto.verify(null, payloadBuffer, publicKey, signatureBuffer);
    },
  };
}

/**
 * Create an ephemeral in-memory TEE Enclave instance.
 *
 * - Generates an RSA-OAEP-SHA256 keypair strictly in RAM (`modulusLength` defaults to 2048).
 * - Private key is captured inside closure scope, never serialized to disk, and
 *   cleared when `destroy()` is called.
 */
export function createTeeEnclave({
  measurementSha256,
  launchMeasurementSha384 = "",
  measurementSha384 = "",
  imageDigest = "",
  tcbVersion = "1.55.0",
  policyFlags = { debugDisabled: true, migrateDisabled: true, smtAllowed: false },
  modulusLength = 2048,
  attestationSigner = null,
} = {}) {
  let cleanLaunchSha384 = null;
  if (launchMeasurementSha384 && measurementSha384) {
    const a = assertDigestHex(launchMeasurementSha384, "launchMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    const b = assertDigestHex(measurementSha384, "measurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    if (!timingSafeHexEqual(a, b)) {
      throw new Error(
        "tee-enclave: launchMeasurementSha384 and measurementSha384 must match when both are provided"
      );
    }
    cleanLaunchSha384 = a;
  } else if (launchMeasurementSha384 || measurementSha384) {
    const label = launchMeasurementSha384 ? "launchMeasurementSha384" : "measurementSha384";
    cleanLaunchSha384 = assertDigestHex(launchMeasurementSha384 || measurementSha384, label, {
      allowSha256: false,
      allowSha384: true,
    });
  }

  const defaultSha256 = cleanLaunchSha384
    ? sha256Hex(cleanLaunchSha384)
    : sha256Hex("rekart-judge-default-reproducible-image");
  const cleanMeasurement = assertDigestHex(
    measurementSha256 || defaultSha256,
    "measurementSha256",
    { allowSha256: true, allowSha384: false }
  );
  const cleanImageDigest = imageDigest
    ? assertDigestHex(imageDigest, "imageDigest", { allowSha256: true, allowSha384: true })
    : cleanMeasurement;

  const signer = attestationSigner || createSimulatedSevSnpSigner();
  let { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const pkTeePem = String(publicKey);
  const pkTeeSha256 = sha256Hex(pkTeePem);
  let destroyed = false;
  let decryptedCount = 0;

  // Keep private key as a Buffer so destroy() can overwrite its bytes in RAM.
  let privateKeyBuf = Buffer.from(privateKey, "utf8");
  privateKey = "";

  function assertAlive() {
    if (destroyed || !privateKeyBuf) {
      const err = new Error("tee-enclave: enclave has been destroyed");
      err.code = "ENCLAVE_DESTROYED";
      throw err;
    }
  }

  /**
   * Build a signed AMD SEV-SNP Attestation Report binding the enclave's
   * open-source reproducible build measurement, fresh client nonce, and
   * ephemeral in-memory public key `pkTeePem`.
   */
  function getAttestationReport({ nonce, timestamp = Date.now() } = {}) {
    assertAlive();
    const cleanNonce = String(nonce || "").trim();
    if (cleanNonce.length < 8) {
      throw new Error("tee-enclave: attestation nonce must be at least 8 characters");
    }
    const ts = Math.trunc(Number(timestamp));
    if (!Number.isFinite(ts) || ts <= 0) {
      throw new Error("tee-enclave: invalid attestation timestamp");
    }
    const reportDataSha256 = computeReportDataSha256({
      measurementSha256: cleanMeasurement,
      launchMeasurementSha384: cleanLaunchSha384 || "",
      nonce: cleanNonce,
      pkTeeSha256,
      imageDigest: cleanImageDigest,
      timestamp: ts,
    });
    const body = {
      schema: TEE_ATTESTATION_SCHEMA,
      platform: TEE_PLATFORM_AMD_SEV_SNP,
      reportVersion: 2,
      measurementSha256: cleanMeasurement,
      ...(cleanLaunchSha384
        ? {
            launchMeasurementSha384: cleanLaunchSha384,
            measurementSha384: cleanLaunchSha384,
          }
        : {}),
      imageDigest: cleanImageDigest,
      tcbVersion: String(tcbVersion),
      policyFlags: {
        debugDisabled: Boolean(policyFlags && policyFlags.debugDisabled !== false),
        migrateDisabled: Boolean(policyFlags && policyFlags.migrateDisabled !== false),
        smtAllowed: Boolean(policyFlags && policyFlags.smtAllowed === true),
      },
      nonce: cleanNonce,
      pkTeePem,
      pkTeeSha256,
      reportDataSha256,
      timestamp: ts,
    };
    const payloadBuf = canonicalAttestationPayload(body);
    const sigBuf = signer.sign(payloadBuf);
    return {
      ...body,
      signatureAlg: signer.algorithm || "ed25519",
      signerKeyId: signer.keyId || "custom-attestation-signer",
      signatureBase64: Buffer.from(sigBuf).toString("base64"),
    };
  }

  /**
   * Decrypt a client-encrypted submission envelope strictly in RAM.
   * NEVER writes decrypted weights or session keys to disk.
   */
  function decryptSubmissionInMemory(envelope) {
    assertAlive();
    if (!envelope || typeof envelope !== "object") {
      throw new Error("tee-enclave: envelope must be an object");
    }
    if (envelope.schema !== TEE_ENVELOPE_SCHEMA) {
      throw new Error(`tee-enclave: unsupported envelope schema "${envelope.schema}"`);
    }
    if (envelope.keyWrapAlg !== "RSA-OAEP-SHA256" || envelope.cipherAlg !== "AES-256-GCM") {
      throw new Error("tee-enclave: unsupported envelope cryptographic algorithms");
    }
    if (!timingSafeHexEqual(String(envelope.measurementSha256 || ""), cleanMeasurement)) {
      const err = new Error("tee-enclave: envelope measurementSha256 does not match this enclave");
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
    const envLaunchSha384 = String(
      envelope.launchMeasurementSha384 || envelope.measurementSha384 || ""
    )
      .trim()
      .toLowerCase();
    if (cleanLaunchSha384 || envLaunchSha384) {
      if (!cleanLaunchSha384 || !timingSafeHexEqual(envLaunchSha384, cleanLaunchSha384)) {
        const err = new Error(
          "tee-enclave: envelope launchMeasurementSha384 does not match this enclave"
        );
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
    }
    if (!timingSafeHexEqual(String(envelope.pkTeeSha256 || ""), pkTeeSha256)) {
      const err = new Error("tee-enclave: envelope pkTeeSha256 does not match this enclave key");
      err.code = "KEY_MISMATCH";
      throw err;
    }

    const wrappedKey = Buffer.from(String(envelope.wrappedKeyBase64 || ""), "base64");
    const iv = Buffer.from(String(envelope.ivBase64 || ""), "base64");
    const authTag = Buffer.from(String(envelope.authTagBase64 || ""), "base64");
    const ciphertext =
      envelope.ciphertextBuffer instanceof Uint8Array
        ? Buffer.from(
            envelope.ciphertextBuffer.buffer,
            envelope.ciphertextBuffer.byteOffset,
            envelope.ciphertextBuffer.byteLength
          )
        : Buffer.from(String(envelope.ciphertextBase64 || ""), "base64");
    if (iv.length !== 12 || authTag.length !== 16 || wrappedKey.length === 0) {
      throw new Error("tee-enclave: malformed envelope cryptographic parameters");
    }

    const actualCipherSha = sha256Hex(ciphertext);
    if (!timingSafeHexEqual(actualCipherSha, String(envelope.ciphertextSha256 || ""))) {
      const err = new Error("tee-enclave: ciphertext integrity hash mismatch");
      err.code = "CIPHERTEXT_CORRUPTED";
      throw err;
    }

    const aadStr = String(envelope.aad || "");
    const privateKeyObj = crypto.createPrivateKey({
      key: privateKeyBuf,
      format: "pem",
      type: "pkcs8",
    });

    let aesKey = null;
    try {
      aesKey = crypto.privateDecrypt(
        {
          key: privateKeyObj,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        wrappedKey
      );
      if (aesKey.length !== 32) {
        throw new Error(`tee-enclave: unwrapped AES key has invalid length ${aesKey.length}`);
      }
      const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
      decipher.setAAD(Buffer.from(aadStr, "utf8"));
      decipher.setAuthTag(authTag);
      const plaintextBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      decryptedCount += 1;
      let zeroized = false;
      return {
        plaintextBuffer,
        aad: aadStr,
        ciphertextSha256: actualCipherSha,
        byteLength: plaintextBuffer.length,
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

  /**
   * Decrypt a submission envelope into RAM, execute `fn(plaintextBuffer, meta)`,
   * and unconditionally zeroize the decrypted plaintext buffer before returning.
   */
  async function withDecryptedSubmission(envelope, fn) {
    if (typeof fn !== "function") {
      throw new Error("tee-enclave: withDecryptedSubmission requires a callback function");
    }
    const handle = decryptSubmissionInMemory(envelope);
    try {
      return await fn(handle.plaintextBuffer, {
        aad: handle.aad,
        ciphertextSha256: handle.ciphertextSha256,
        byteLength: handle.byteLength,
      });
    } finally {
      handle.zeroize();
    }
  }

  /**
   * Decrypt a retained season ciphertext envelope strictly in RAM by presenting
   * a fresh hardware-signed AMD SEV-SNP attestation report to the persistent
   * Attested Season Key Vault (Cloud KMS / Managed HSM Key Release).
   *
   * - KMS verifies this enclave's live measurement against its pinned policy;
   *   any unattested or modified VM fails closed with `KMS_ATTESTATION_DENIED`.
   * - KMS re-wraps the 32-byte AES-GCM session key specifically to this enclave's
   *   attested ephemeral `pkTeePem`, so neither host OS nor network can observe it.
   * - Decrypted plaintext stays strictly in RAM (`diskWrites === 0`) and exposes
   *   `zeroize()` for deterministic scrubbing.
   */
  function decryptWithSeasonKeyVault(
    envelope,
    seasonKeyVault,
    { attestationNonce = null, nowMs = undefined, maxAgeMs = 300_000 } = {}
  ) {
    assertAlive();
    if (!envelope || typeof envelope !== "object") {
      throw new Error("tee-enclave: envelope must be an object");
    }
    if (envelope.schema !== TEE_ENVELOPE_SCHEMA) {
      throw new Error(`tee-enclave: unsupported envelope schema "${envelope.schema}"`);
    }
    if (envelope.keyWrapAlg !== "RSA-OAEP-SHA256" || envelope.cipherAlg !== "AES-256-GCM") {
      throw new Error("tee-enclave: unsupported envelope cryptographic algorithms");
    }
    if (
      !seasonKeyVault ||
      typeof seasonKeyVault.getPublicKeyInfo !== "function" ||
      typeof seasonKeyVault.authorizeEnclaveUnwrap !== "function"
    ) {
      throw new Error("tee-enclave: valid seasonKeyVault is required");
    }

    const seasonInfo = seasonKeyVault.getPublicKeyInfo();
    if (envelope.seasonId !== undefined && envelope.seasonId !== null && envelope.seasonId !== "") {
      if (String(envelope.seasonId) !== String(seasonInfo.seasonId)) {
        const err = new Error(
          `tee-enclave: envelope seasonId "${envelope.seasonId}" does not match vault season "${seasonInfo.seasonId}"`
        );
        err.code = "SEASON_MISMATCH";
        throw err;
      }
    }
    const envPkSeasonSha = String(envelope.pkSeasonSha256 || "");
    if (!timingSafeHexEqual(envPkSeasonSha, String(seasonInfo.pkSeasonSha256 || ""))) {
      const err = new Error(
        "tee-enclave: envelope pkSeasonSha256 does not match season key vault public key"
      );
      err.code = "KEY_MISMATCH";
      throw err;
    }

    const wrappedKey = Buffer.from(String(envelope.wrappedKeyBase64 || ""), "base64");
    const iv = Buffer.from(String(envelope.ivBase64 || ""), "base64");
    const authTag = Buffer.from(String(envelope.authTagBase64 || ""), "base64");
    const ciphertext =
      envelope.ciphertextBuffer instanceof Uint8Array
        ? Buffer.from(
            envelope.ciphertextBuffer.buffer,
            envelope.ciphertextBuffer.byteOffset,
            envelope.ciphertextBuffer.byteLength
          )
        : Buffer.from(String(envelope.ciphertextBase64 || ""), "base64");
    if (iv.length !== 12 || authTag.length !== 16 || wrappedKey.length === 0) {
      throw new Error("tee-enclave: malformed envelope cryptographic parameters");
    }

    const actualCipherSha = sha256Hex(ciphertext);
    if (!timingSafeHexEqual(actualCipherSha, String(envelope.ciphertextSha256 || ""))) {
      const err = new Error("tee-enclave: ciphertext integrity hash mismatch");
      err.code = "CIPHERTEXT_CORRUPTED";
      throw err;
    }

    const nonce =
      attestationNonce !== null && attestationNonce !== undefined
        ? String(attestationNonce).trim()
        : crypto.randomBytes(16).toString("hex");
    const ts =
      nowMs !== undefined && nowMs !== null ? Math.trunc(Number(nowMs)) : Date.now();
    const report = getAttestationReport({ nonce, timestamp: ts });

    const release = seasonKeyVault.authorizeEnclaveUnwrap(report, wrappedKey, {
      expectedNonce: nonce,
      nowMs: ts,
      maxAgeMs,
    });
    if (
      !release ||
      release.ok !== true ||
      !Buffer.isBuffer(release.rewrappedAesKeyBuffer) ||
      release.rewrappedAesKeyBuffer.length === 0
    ) {
      const err = new Error("tee-enclave: season key vault did not return a valid rewrapped key");
      err.code = "KMS_ATTESTATION_DENIED";
      throw err;
    }
    if (!timingSafeHexEqual(String(release.recipientPkTeeSha256 || ""), pkTeeSha256)) {
      const err = new Error(
        "tee-enclave: season key release recipient key does not match this enclave"
      );
      err.code = "KEY_MISMATCH";
      throw err;
    }

    const aadStr = String(envelope.aad || "");
    const privateKeyObj = crypto.createPrivateKey({
      key: privateKeyBuf,
      format: "pem",
      type: "pkcs8",
    });

    let aesKey = null;
    try {
      aesKey = crypto.privateDecrypt(
        {
          key: privateKeyObj,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        release.rewrappedAesKeyBuffer
      );
      if (aesKey.length !== 32) {
        throw new Error(`tee-enclave: unwrapped AES key has invalid length ${aesKey.length}`);
      }
      const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
      decipher.setAAD(Buffer.from(aadStr, "utf8"));
      decipher.setAuthTag(authTag);
      const plaintextBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      decryptedCount += 1;
      let zeroized = false;
      return {
        plaintextBuffer,
        aad: aadStr,
        ciphertextSha256: actualCipherSha,
        seasonId: seasonInfo.seasonId,
        byteLength: plaintextBuffer.length,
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

  /**
   * Decrypt a retained season ciphertext envelope into RAM via `seasonKeyVault`,
   * execute `fn(plaintextBuffer, meta)`, and unconditionally zeroize the plaintext
   * buffer before returning.
   */
  async function withDecryptedSeasonSubmission(envelope, seasonKeyVault, fn, opts = {}) {
    if (typeof fn !== "function") {
      throw new Error("tee-enclave: withDecryptedSeasonSubmission requires a callback function");
    }
    const handle = decryptWithSeasonKeyVault(envelope, seasonKeyVault, opts);
    try {
      return await fn(handle.plaintextBuffer, {
        aad: handle.aad,
        ciphertextSha256: handle.ciphertextSha256,
        seasonId: handle.seasonId,
        byteLength: handle.byteLength,
      });
    } finally {
      handle.zeroize();
    }
  }

  function destroy() {
    if (privateKeyBuf) {
      privateKeyBuf.fill(0);
      privateKeyBuf = null;
    }
    destroyed = true;
  }

  return {
    get measurementSha256() {
      return cleanMeasurement;
    },
    get launchMeasurementSha384() {
      return cleanLaunchSha384;
    },
    get measurementSha384() {
      return cleanLaunchSha384;
    },
    get imageDigest() {
      return cleanImageDigest;
    },
    get pkTeePem() {
      return pkTeePem;
    },
    get pkTeeSha256() {
      return pkTeeSha256;
    },
    get rootPublicKeyPem() {
      return signer.rootPublicKeyPem || null;
    },
    get destroyed() {
      return destroyed;
    },
    get stats() {
      return { decryptedCount, destroyed, diskWrites: 0 };
    },
    getAttestationReport,
    decryptSubmissionInMemory,
    withDecryptedSubmission,
    decryptWithSeasonKeyVault,
    withDecryptedSeasonSubmission,
    whitelistEgress,
    destroy,
  };
}

/**
 * Verify an AMD SEV-SNP Attestation Report before encrypting any submission.
 * Fail-closed on any measurement mismatch, nonce mismatch, stale timestamp,
 * unbound public key, debug-enabled policy, or invalid hardware signature.
 */
export function verifyAttestationReport(
  report,
  {
    expectedMeasurementSha256 = null,
    expectedLaunchMeasurementSha384 = null,
    expectedMeasurementSha384 = null,
    expectedMeasurement = null,
    expectedNonce,
    trustedRootPublicKeyPem = null,
    verifier = null,
    maxAgeMs = 300_000,
    nowMs = Date.now(),
  } = {}
) {
  if (!report || typeof report !== "object") {
    throw new Error("tee-attestation: report must be an object");
  }
  if (report.schema !== TEE_ATTESTATION_SCHEMA) {
    throw new Error(`tee-attestation: unsupported schema "${report.schema}"`);
  }
  if (!SUPPORTED_TEE_PLATFORMS.includes(report.platform)) {
    throw new Error(`tee-attestation: unsupported platform "${report.platform}"`);
  }
  if (!report.policyFlags || report.policyFlags.debugDisabled !== true) {
    const err = new Error("tee-attestation: enclave debug mode MUST be disabled");
    err.code = "DEBUG_ENABLED";
    throw err;
  }

  let targetSha256 = expectedMeasurementSha256;
  let targetSha384 = expectedLaunchMeasurementSha384 || expectedMeasurementSha384;
  if (expectedLaunchMeasurementSha384 && expectedMeasurementSha384) {
    const a = assertDigestHex(expectedLaunchMeasurementSha384, "expectedLaunchMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    const b = assertDigestHex(expectedMeasurementSha384, "expectedMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    if (!timingSafeHexEqual(a, b)) {
      const err = new Error(
        "tee-attestation: expectedLaunchMeasurementSha384 and expectedMeasurementSha384 disagree"
      );
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
    targetSha384 = a;
  }
  if (expectedMeasurement) {
    const cleanGeneric = assertDigestHex(expectedMeasurement, "expectedMeasurement", {
      allowSha256: true,
      allowSha384: true,
    });
    if (cleanGeneric.length === 96) {
      if (targetSha384 && !timingSafeHexEqual(String(targetSha384).trim().toLowerCase(), cleanGeneric)) {
        const err = new Error("tee-attestation: conflicting expected SHA-384 measurements");
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
      targetSha384 = cleanGeneric;
    } else {
      if (targetSha256 && !timingSafeHexEqual(String(targetSha256).trim().toLowerCase(), cleanGeneric)) {
        const err = new Error("tee-attestation: conflicting expected SHA-256 measurements");
        err.code = "MEASUREMENT_MISMATCH";
        throw err;
      }
      targetSha256 = cleanGeneric;
    }
  }

  if (!targetSha256 && !targetSha384) {
    throw new Error(
      "tee-attestation: expectedMeasurementSha256, expectedLaunchMeasurementSha384, or expectedMeasurement is required"
    );
  }

  const actualMeas = assertDigestHex(report.measurementSha256, "report.measurementSha256", {
    allowSha256: true,
    allowSha384: false,
  });

  if (report.imageDigest) {
    assertDigestHex(report.imageDigest, "report.imageDigest", {
      allowSha256: true,
      allowSha384: true,
    });
  }

  let actualLaunchSha384 = null;
  if (report.launchMeasurementSha384 && report.measurementSha384) {
    const a = assertDigestHex(report.launchMeasurementSha384, "report.launchMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    const b = assertDigestHex(report.measurementSha384, "report.measurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    if (!timingSafeHexEqual(a, b)) {
      const err = new Error(
        "tee-attestation: report launchMeasurementSha384 and measurementSha384 disagree"
      );
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
    actualLaunchSha384 = a;
  } else if (report.launchMeasurementSha384 || report.measurementSha384) {
    const label = report.launchMeasurementSha384
      ? "report.launchMeasurementSha384"
      : "report.measurementSha384";
    actualLaunchSha384 = assertDigestHex(
      report.launchMeasurementSha384 || report.measurementSha384,
      label,
      { allowSha256: false, allowSha384: true }
    );
  }

  if (targetSha256) {
    const expectedMeas256 = assertDigestHex(targetSha256, "expectedMeasurementSha256", {
      allowSha256: true,
      allowSha384: false,
    });
    if (!timingSafeHexEqual(actualMeas, expectedMeas256)) {
      const err = new Error(
        `tee-attestation: measurement mismatch (got ${actualMeas.slice(0, 12)}..., expected ${expectedMeas256.slice(0, 12)}...)`
      );
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
  }

  if (targetSha384) {
    const expectedMeas384 = assertDigestHex(targetSha384, "expectedLaunchMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    if (!actualLaunchSha384 || !timingSafeHexEqual(actualLaunchSha384, expectedMeas384)) {
      const err = new Error(
        `tee-attestation: launch SHA-384 measurement mismatch (got ${actualLaunchSha384 ? actualLaunchSha384.slice(0, 12) : "missing"}..., expected ${expectedMeas384.slice(0, 12)}...)`
      );
      err.code = "MEASUREMENT_MISMATCH";
      throw err;
    }
  }

  if (typeof expectedNonce !== "string" || expectedNonce.length < 8) {
    throw new Error("tee-attestation: expectedNonce must be at least 8 characters");
  }
  if (report.nonce !== expectedNonce) {
    const err = new Error("tee-attestation: attestation nonce mismatch (possible replay)");
    err.code = "NONCE_MISMATCH";
    throw err;
  }

  const ts = Number(report.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > maxAgeMs) {
    const err = new Error("tee-attestation: attestation report expired or clock skew exceeded");
    err.code = "ATTESTATION_EXPIRED";
    throw err;
  }

  if (typeof report.pkTeePem !== "string" || !report.pkTeePem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("tee-attestation: invalid pkTeePem");
  }
  const actualPkSha = sha256Hex(report.pkTeePem);
  if (!timingSafeHexEqual(actualPkSha, String(report.pkTeeSha256 || ""))) {
    const err = new Error("tee-attestation: pkTeePem does not match attested pkTeeSha256");
    err.code = "KEY_BINDING_MISMATCH";
    throw err;
  }

  const recomputedReportData = computeReportDataSha256({
    measurementSha256: actualMeas,
    launchMeasurementSha384: actualLaunchSha384 || "",
    nonce: report.nonce,
    pkTeeSha256: actualPkSha,
    imageDigest: String(report.imageDigest || ""),
    timestamp: ts,
  });
  if (!timingSafeHexEqual(recomputedReportData, String(report.reportDataSha256 || ""))) {
    const err = new Error("tee-attestation: reportDataSha256 binding check failed");
    err.code = "REPORT_DATA_TAMPERED";
    throw err;
  }

  const payloadBuf = canonicalAttestationPayload({
    ...report,
    measurementSha256: actualMeas,
    ...(actualLaunchSha384 ? { launchMeasurementSha384: actualLaunchSha384 } : {}),
  });
  const sigBuf = Buffer.from(String(report.signatureBase64 || ""), "base64");
  if (sigBuf.length === 0) {
    throw new Error("tee-attestation: missing signature");
  }

  let sigOk = false;
  if (typeof verifier === "function") {
    sigOk = Boolean(verifier(payloadBuf, sigBuf, report));
  } else if (trustedRootPublicKeyPem) {
    const pubKeyObj = crypto.createPublicKey(trustedRootPublicKeyPem);
    sigOk = crypto.verify(null, payloadBuf, pubKeyObj, sigBuf);
  } else {
    throw new Error(
      "tee-attestation: trustedRootPublicKeyPem or custom verifier is required"
    );
  }

  if (!sigOk) {
    const err = new Error("tee-attestation: hardware attestation signature verification failed");
    err.code = "SIGNATURE_INVALID";
    throw err;
  }

  return {
    ok: true,
    platform: report.platform,
    measurementSha256: actualMeas,
    ...(actualLaunchSha384
      ? {
          launchMeasurementSha384: actualLaunchSha384,
          measurementSha384: actualLaunchSha384,
        }
      : {}),
    pkTeeSha256: actualPkSha,
    pkTeePem: report.pkTeePem,
    timestamp: ts,
  };
}

/**
 * Client-side zero-knowledge envelope encryption (`submission.zip` -> pure ciphertext).
 *
 * 1. Verifies the TEE attestation report against expected open-source measurement & nonce.
 * 2. Generates a fresh 256-bit AES-GCM key and 96-bit IV.
 * 3. Encrypts the submission payload with AAD binding measurement + nonce + metadata.
 * 4. Wraps the AES key with `report.pkTeePem` using RSA-OAEP-SHA256.
 * 5. Zeroizes the ephemeral AES key immediately in memory.
 */
export function encryptSubmissionEnvelope(plaintextInput, report, verifyOptions, metadata = {}) {
  const verified = verifyAttestationReport(report, verifyOptions);
  const plaintext = Buffer.isBuffer(plaintextInput)
    ? plaintextInput
    : (plaintextInput instanceof Uint8Array
      ? Buffer.from(plaintextInput.buffer, plaintextInput.byteOffset, plaintextInput.byteLength)
      : Buffer.from(String(plaintextInput), "utf8"));

  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = JSON.stringify({
    measurementSha256: verified.measurementSha256,
    ...(verified.launchMeasurementSha384
      ? { launchMeasurementSha384: verified.launchMeasurementSha384 }
      : {}),
    pkTeeSha256: verified.pkTeeSha256,
    nonce: report.nonce,
    teamId: metadata.teamId ? String(metadata.teamId) : "",
    submissionId: metadata.submissionId ? String(metadata.submissionId) : "",
    kartId: metadata.kartId ? String(metadata.kartId) : "",
  });

  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const wrappedKey = crypto.publicEncrypt(
      {
        key: verified.pkTeePem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      aesKey
    );

    return {
      schema: TEE_ENVELOPE_SCHEMA,
      keyWrapAlg: "RSA-OAEP-SHA256",
      cipherAlg: "AES-256-GCM",
      measurementSha256: verified.measurementSha256,
      ...(verified.launchMeasurementSha384
        ? {
            launchMeasurementSha384: verified.launchMeasurementSha384,
            measurementSha384: verified.launchMeasurementSha384,
          }
        : {}),
      pkTeeSha256: verified.pkTeeSha256,
      nonce: report.nonce,
      aad,
      wrappedKeyBase64: wrappedKey.toString("base64"),
      ivBase64: iv.toString("base64"),
      authTagBase64: authTag.toString("base64"),
      ciphertextBase64: ciphertext.toString("base64"),
      ciphertextSha256: sha256Hex(ciphertext),
      ciphertextBytes: ciphertext.length,
    };
  } finally {
    aesKey.fill(0);
  }
}

/**
 * Create a persistent Attested Season Key Vault modeling Cloud Confidential Computing
 * Attested KMS Key Release (GCP Confidential Space + Cloud KMS / Azure Confidential
 * Compute + Managed HSM).
 *
 * Enables asynchronous multi-day model ciphertext retention for online 8-car battles
 * across Scale-to-Zero Spot VM restarts:
 *   - Competitors encrypt `submission.zip` to the published season public key `pkSeasonPem`
 *     even when zero judge Spot VMs are online.
 *   - Private key `skSeason` lives strictly inside the HSM closure and is NEVER exported.
 *   - Any fresh Spot VM booting for a scheduled battle round MUST present a valid,
 *     freshly signed AMD SEV-SNP Attestation Report matching the vault's pinned
 *     `allowedMeasurementSha256` / `allowedLaunchMeasurementSha384` and trusted root key.
 *   - Fail-closed (`KMS_ATTESTATION_DENIED`): modified/unattested VMs, host root callers,
 *     replayed/stale reports, or mismatched measurements are unconditionally rejected.
 *   - On valid hardware attestation, the vault unwraps the 32-byte AES-256-GCM session key
 *     and immediately re-wraps it to the live enclave's attested ephemeral `pkTeePem`
 *     (zeroizing the HSM buffer immediately), ensuring the key only exists in plaintext
 *     inside the attested enclave's encrypted RAM.
 */
export function createAttestedSeasonKeyVault({
  seasonId = "rekart-arena-season-v1",
  allowedMeasurementSha256 = null,
  allowedLaunchMeasurementSha384 = null,
  allowedMeasurementSha384 = null,
  trustedRootPublicKeyPem = null,
  verifier = null,
  modulusLength = 2048,
} = {}) {
  const cleanSeasonId = String(seasonId || "").trim();
  if (!cleanSeasonId) {
    throw new Error("tee-kms: seasonId must be a non-empty string");
  }

  let cleanAllowedSha256 = null;
  if (allowedMeasurementSha256) {
    cleanAllowedSha256 = assertDigestHex(allowedMeasurementSha256, "allowedMeasurementSha256", {
      allowSha256: true,
      allowSha384: false,
    });
  }

  let cleanAllowedSha384 = null;
  if (allowedLaunchMeasurementSha384 && allowedMeasurementSha384) {
    const a = assertDigestHex(allowedLaunchMeasurementSha384, "allowedLaunchMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    const b = assertDigestHex(allowedMeasurementSha384, "allowedMeasurementSha384", {
      allowSha256: false,
      allowSha384: true,
    });
    if (!timingSafeHexEqual(a, b)) {
      throw new Error(
        "tee-kms: allowedLaunchMeasurementSha384 and allowedMeasurementSha384 must match when both are provided"
      );
    }
    cleanAllowedSha384 = a;
  } else if (allowedLaunchMeasurementSha384 || allowedMeasurementSha384) {
    const label = allowedLaunchMeasurementSha384
      ? "allowedLaunchMeasurementSha384"
      : "allowedMeasurementSha384";
    cleanAllowedSha384 = assertDigestHex(
      allowedLaunchMeasurementSha384 || allowedMeasurementSha384,
      label,
      { allowSha256: false, allowSha384: true }
    );
  }

  if (!cleanAllowedSha256 && !cleanAllowedSha384) {
    throw new Error(
      "tee-kms: allowedMeasurementSha256 or allowedLaunchMeasurementSha384 is required"
    );
  }
  if (!trustedRootPublicKeyPem && typeof verifier !== "function") {
    throw new Error("tee-kms: trustedRootPublicKeyPem or custom verifier is required");
  }

  const modLen = Math.trunc(Number(modulusLength));
  if (!Number.isFinite(modLen) || modLen < 2048) {
    throw new Error("tee-kms: modulusLength must be an integer >= 2048");
  }

  let { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: modLen,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const pkSeasonPem = String(publicKey);
  const pkSeasonSha256 = sha256Hex(pkSeasonPem);

  // Keep non-exportable HSM private key inside closure scope as a zeroizable Buffer.
  let skSeasonBuf = Buffer.from(privateKey, "utf8");
  privateKey = "";

  let destroyed = false;
  let unwrapCount = 0;
  let deniedCount = 0;

  function denyAttestation(reasonMsg, reasonCode = "ATTESTATION_INVALID", cause = null) {
    deniedCount += 1;
    const err = new Error(`tee-kms: attestation denied (${reasonMsg})`);
    err.code = "KMS_ATTESTATION_DENIED";
    err.reasonCode = reasonCode;
    if (cause) err.cause = cause;
    throw err;
  }

  function getPublicKeyInfo() {
    return Object.freeze({
      seasonId: cleanSeasonId,
      pkSeasonPem,
      pkSeasonSha256,
      exportable: false,
      releasePolicyImmutable: true,
      allowedMeasurementSha256: cleanAllowedSha256,
      allowedLaunchMeasurementSha384: cleanAllowedSha384,
    });
  }

  /**
   * Verify a live TEE enclave's AMD SEV-SNP Attestation Report against this vault's
   * pinned open-source judge measurements and trusted root key. Only on valid
   * hardware attestation does the HSM unwrap the 32-byte ephemeral AES-GCM key and
   * immediately re-wrap it under the attested enclave's `pkTeePem`.
   */
  function authorizeEnclaveUnwrap(
    attestationReport,
    wrappedAesKeyBuffer,
    { expectedNonce, nowMs = Date.now(), maxAgeMs = 300_000 } = {}
  ) {
    if (destroyed || !skSeasonBuf) {
      deniedCount += 1;
      const err = new Error("tee-kms: season key vault has been destroyed");
      err.code = "KMS_VAULT_DESTROYED";
      throw err;
    }

    if (!attestationReport || typeof attestationReport !== "object") {
      denyAttestation("missing or invalid AMD SEV-SNP attestation report", "MISSING_ATTESTATION");
    }
    if (typeof expectedNonce !== "string" || expectedNonce.trim().length < 8) {
      denyAttestation("expectedNonce must be at least 8 characters", "INVALID_NONCE");
    }

    let verified;
    try {
      verified = verifyAttestationReport(attestationReport, {
        expectedMeasurementSha256: cleanAllowedSha256,
        expectedLaunchMeasurementSha384: cleanAllowedSha384,
        expectedNonce: expectedNonce.trim(),
        trustedRootPublicKeyPem,
        verifier,
        nowMs,
        maxAgeMs,
      });
    } catch (innerErr) {
      denyAttestation(
        innerErr && innerErr.message ? innerErr.message : "attestation verification failed",
        (innerErr && innerErr.code) || "ATTESTATION_INVALID",
        innerErr
      );
    }

    const wrappedBuf = Buffer.isBuffer(wrappedAesKeyBuffer)
      ? wrappedAesKeyBuffer
      : (wrappedAesKeyBuffer instanceof Uint8Array
        ? Buffer.from(
            wrappedAesKeyBuffer.buffer,
            wrappedAesKeyBuffer.byteOffset,
            wrappedAesKeyBuffer.byteLength
          )
        : null);
    if (!wrappedBuf || wrappedBuf.length === 0) {
      const err = new Error("tee-kms: wrappedAesKeyBuffer must be a non-empty Buffer or Uint8Array");
      err.code = "KMS_INVALID_WRAPPED_KEY";
      throw err;
    }

    const skSeasonObj = crypto.createPrivateKey({
      key: skSeasonBuf,
      format: "pem",
      type: "pkcs8",
    });

    let aesKey = null;
    try {
      try {
        aesKey = crypto.privateDecrypt(
          {
            key: skSeasonObj,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          wrappedBuf
        );
      } catch (unwrapErr) {
        const err = new Error(`tee-kms: failed to unwrap session key (${unwrapErr.message})`);
        err.code = "KMS_UNWRAP_FAILED";
        err.cause = unwrapErr;
        throw err;
      }

      if (aesKey.length !== 32) {
        const err = new Error(`tee-kms: unwrapped AES key has invalid length ${aesKey.length}`);
        err.code = "KMS_INVALID_WRAPPED_KEY";
        throw err;
      }

      // Verify attested enclave recipient key is RSA >= 2048 bits before re-wrapping.
      let recipientKeyObj;
      try {
        recipientKeyObj = crypto.createPublicKey(verified.pkTeePem);
      } catch (keyErr) {
        denyAttestation(`invalid enclave pkTeePem (${keyErr.message})`, "INVALID_RECIPIENT_KEY", keyErr);
      }
      const recipientModLen =
        recipientKeyObj.asymmetricKeyDetails && recipientKeyObj.asymmetricKeyDetails.modulusLength;
      if (recipientKeyObj.asymmetricKeyType !== "rsa" || !recipientModLen || recipientModLen < 2048) {
        denyAttestation(
          `enclave pkTeePem must be RSA >= 2048 bits (got ${recipientKeyObj.asymmetricKeyType}/${recipientModLen || 0})`,
          "WEAK_RECIPIENT_KEY"
        );
      }

      // Re-wrap directly to the verified enclave's hardware-attested ephemeral public key
      // so the host OS/network can never read the 32-byte session key in transit.
      const rewrappedAesKeyBuffer = crypto.publicEncrypt(
        {
          key: recipientKeyObj,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        aesKey
      );

      unwrapCount += 1;
      return {
        ok: true,
        seasonId: cleanSeasonId,
        pkSeasonSha256,
        keyWrapAlg: "RSA-OAEP-SHA256",
        recipientPkTeeSha256: verified.pkTeeSha256,
        rewrappedAesKeyBuffer,
        verifiedAttestation: {
          platform: verified.platform,
          measurementSha256: verified.measurementSha256,
          ...(verified.launchMeasurementSha384
            ? { launchMeasurementSha384: verified.launchMeasurementSha384 }
            : {}),
          pkTeeSha256: verified.pkTeeSha256,
          timestamp: verified.timestamp,
        },
      };
    } finally {
      if (aesKey) aesKey.fill(0);
    }
  }

  function destroy() {
    if (skSeasonBuf) {
      skSeasonBuf.fill(0);
      skSeasonBuf = null;
    }
    destroyed = true;
  }

  return {
    get seasonId() {
      return cleanSeasonId;
    },
    get pkSeasonPem() {
      return pkSeasonPem;
    },
    get pkSeasonSha256() {
      return pkSeasonSha256;
    },
    get allowedMeasurementSha256() {
      return cleanAllowedSha256;
    },
    get allowedLaunchMeasurementSha384() {
      return cleanAllowedSha384;
    },
    get destroyed() {
      return destroyed;
    },
    get stats() {
      return { unwrapCount, deniedCount, destroyed };
    },
    getPublicKeyInfo,
    authorizeEnclaveUnwrap,
    destroy,
  };
}

/**
 * Client-side asynchronous zero-knowledge envelope encryption targeting a persistent
 * Attested Season Key Vault (`pkSeasonPem`), allowing submissions uploaded on different
 * days (even when zero judge Spot VMs are running) to be retained as pure ciphertexts
 * and decrypted later inside any freshly attested judge TEE enclave.
 */
export function encryptSubmissionForSeasonVault(plaintextInput, seasonPublicKeyInfo, metadata = {}) {
  if (!seasonPublicKeyInfo || typeof seasonPublicKeyInfo !== "object") {
    throw new Error("tee-kms: seasonPublicKeyInfo must be an object");
  }
  const cleanSeasonId = String(seasonPublicKeyInfo.seasonId || "").trim();
  if (!cleanSeasonId) {
    throw new Error("tee-kms: seasonPublicKeyInfo.seasonId is required");
  }
  const pkSeasonPem = String(seasonPublicKeyInfo.pkSeasonPem || "");
  if (!pkSeasonPem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("tee-kms: seasonPublicKeyInfo.pkSeasonPem must be a valid PEM public key");
  }
  const pubKeyObj = crypto.createPublicKey(pkSeasonPem);
  if (pubKeyObj.asymmetricKeyType !== "rsa") {
    throw new Error(`tee-kms: pkSeasonPem must be RSA, got "${pubKeyObj.asymmetricKeyType}"`);
  }
  const modLen = pubKeyObj.asymmetricKeyDetails && pubKeyObj.asymmetricKeyDetails.modulusLength;
  if (!modLen || modLen < 2048) {
    throw new Error(`tee-kms: pkSeasonPem RSA key must be >= 2048 bits (got ${modLen || 0})`);
  }

  const actualPkSeasonSha256 = sha256Hex(pkSeasonPem);
  if (
    seasonPublicKeyInfo.pkSeasonSha256 &&
    !timingSafeHexEqual(String(seasonPublicKeyInfo.pkSeasonSha256), actualPkSeasonSha256)
  ) {
    const err = new Error("tee-kms: pkSeasonPem does not match seasonPublicKeyInfo.pkSeasonSha256");
    err.code = "KEY_BINDING_MISMATCH";
    throw err;
  }

  const cleanAllowedSha256 = seasonPublicKeyInfo.allowedMeasurementSha256
    ? assertDigestHex(seasonPublicKeyInfo.allowedMeasurementSha256, "allowedMeasurementSha256", {
        allowSha256: true,
        allowSha384: false,
      })
    : null;
  const cleanAllowedSha384 = seasonPublicKeyInfo.allowedLaunchMeasurementSha384
    ? assertDigestHex(
        seasonPublicKeyInfo.allowedLaunchMeasurementSha384,
        "allowedLaunchMeasurementSha384",
        { allowSha256: false, allowSha384: true }
      )
    : null;
  if (!cleanAllowedSha256 && !cleanAllowedSha384) {
    throw new Error(
      "tee-kms: seasonPublicKeyInfo must declare allowedMeasurementSha256 or allowedLaunchMeasurementSha384"
    );
  }

  const plaintext = Buffer.isBuffer(plaintextInput)
    ? plaintextInput
    : (plaintextInput instanceof Uint8Array
      ? Buffer.from(plaintextInput.buffer, plaintextInput.byteOffset, plaintextInput.byteLength)
      : Buffer.from(String(plaintextInput), "utf8"));

  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = JSON.stringify({
    keyMode: TEE_SEASON_KEY_MODE,
    seasonId: cleanSeasonId,
    pkSeasonSha256: actualPkSeasonSha256,
    ...(cleanAllowedSha256 ? { allowedMeasurementSha256: cleanAllowedSha256 } : {}),
    ...(cleanAllowedSha384 ? { allowedLaunchMeasurementSha384: cleanAllowedSha384 } : {}),
    teamId: metadata.teamId ? String(metadata.teamId) : "",
    submissionId: metadata.submissionId ? String(metadata.submissionId) : "",
    kartId: metadata.kartId ? String(metadata.kartId) : "",
    ...(metadata.submittedAtMs !== undefined && Number.isFinite(Number(metadata.submittedAtMs))
      ? { submittedAtMs: Math.trunc(Number(metadata.submittedAtMs)) }
      : {}),
  });

  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const wrappedKey = crypto.publicEncrypt(
      {
        key: pubKeyObj,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      aesKey
    );

    return {
      schema: TEE_ENVELOPE_SCHEMA,
      keyMode: TEE_SEASON_KEY_MODE,
      seasonId: cleanSeasonId,
      keyWrapAlg: "RSA-OAEP-SHA256",
      cipherAlg: "AES-256-GCM",
      pkSeasonSha256: actualPkSeasonSha256,
      ...(cleanAllowedSha256
        ? {
            allowedMeasurementSha256: cleanAllowedSha256,
            measurementSha256: cleanAllowedSha256,
          }
        : {}),
      ...(cleanAllowedSha384
        ? {
            allowedLaunchMeasurementSha384: cleanAllowedSha384,
            launchMeasurementSha384: cleanAllowedSha384,
          }
        : {}),
      aad,
      wrappedKeyBase64: wrappedKey.toString("base64"),
      ivBase64: iv.toString("base64"),
      authTagBase64: authTag.toString("base64"),
      ciphertextBase64: ciphertext.toString("base64"),
      ciphertextSha256: sha256Hex(ciphertext),
      ciphertextBytes: ciphertext.length,
    };
  } finally {
    aesKey.fill(0);
  }
}
