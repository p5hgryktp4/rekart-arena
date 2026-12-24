import {
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  HEX_64_RX,
  HEX_96_RX,
  LEGACY_TEE_ENVELOPE_SCHEMA,
  MAX_ENVELOPE_HEADER_BYTES,
  SNP_REPORT_MEASUREMENT_LENGTH,
  SNP_REPORT_MEASUREMENT_OFFSET,
  SNP_REPORT_MIN_BYTES,
  SNP_REPORT_POLICY_OFFSET,
  SUPPORTED_TEE_PLATFORMS,
  TEE_ATTESTATION_SCHEMA,
  TEE_ENVELOPE_SCHEMA,
  TEE_PLATFORM_AMD_SEV_SNP,
  mapConfidentialSpaceHwmodelToPlatform,
} from "../config/constants.mjs";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToHex,
  constantTimeHexEqual,
  randomHex,
  sha256Hex,
  textEncoder,
} from "../lib/crypto.mjs";
import { kvReadJson } from "../lib/http.mjs";
import { getEphemeralLockD1 } from "../storage/d1-queries.mjs";
import { getPrimaryD1, resolveD1Mode } from "../storage/d1-repository.mjs";

/**
 * Whitelist ONLY canonical cryptographic fields when persisting `cipher_hdr:<id>`
 * and enforce `<= MAX_ENVELOPE_HEADER_BYTES` (6144 bytes raw JSON -> <= 8192 bytes base64)
 * so attacker-controlled metadata cannot blow HTTP response header limits.
 */
export function canonicalizeEnvelopeHeader(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  if (envelope.schema === TEE_ENVELOPE_SCHEMA) {
    const out = {
      schema: TEE_ENVELOPE_SCHEMA,
      keyWrapAlg: String(envelope.keyWrapAlg || "RSA-OAEP-SHA256"),
      cipherAlg: String(envelope.cipherAlg || "AES-256-GCM"),
      wrappedKeyBase64: String(envelope.wrappedKeyBase64 || ""),
      ivBase64: String(envelope.ivBase64 || ""),
      authTagBase64: String(envelope.authTagBase64 || ""),
      ciphertextSha256: String(envelope.ciphertextSha256 || "").trim().toLowerCase(),
    };
    if (typeof envelope.ciphertextBytes === "number" && Number.isSafeInteger(envelope.ciphertextBytes)) {
      out.ciphertextBytes = envelope.ciphertextBytes;
    }
    for (const key of [
      "keyMode",
      "seasonId",
      "measurementSha256",
      "launchMeasurementSha384",
      "measurementSha384",
      "allowedMeasurementSha256",
      "allowedLaunchMeasurementSha384",
      "pkTeeSha256",
      "pkSeasonSha256",
      "nonce",
      "aad",
    ]) {
      if (envelope[key] !== undefined && envelope[key] !== null && envelope[key] !== "") {
        out[key] = String(envelope[key]);
      }
    }
    return out;
  }
  if (
    envelope.schema === LEGACY_TEE_ENVELOPE_SCHEMA &&
    envelope.tee &&
    typeof envelope.tee === "object" &&
    envelope.crypto &&
    typeof envelope.crypto === "object" &&
    envelope.payload &&
    typeof envelope.payload === "object"
  ) {
    return {
      schema: LEGACY_TEE_ENVELOPE_SCHEMA,
      ...(envelope.createdAt ? { createdAt: String(envelope.createdAt) } : {}),
      tee: {
        platform: String(envelope.tee.platform || TEE_PLATFORM_AMD_SEV_SNP),
        measurementSha256: String(envelope.tee.measurementSha256 || ""),
        pkTeeFingerprintSha256: String(envelope.tee.pkTeeFingerprintSha256 || ""),
        nonce: String(envelope.tee.nonce || ""),
      },
      crypto: {
        keyWrapAlg: String(envelope.crypto.keyWrapAlg || "RSA-OAEP-SHA256"),
        cipherAlg: String(envelope.crypto.cipherAlg || "AES-256-GCM"),
        ivBase64: String(envelope.crypto.ivBase64 || ""),
        authTagBase64: String(envelope.crypto.authTagBase64 || ""),
        wrappedKeyBase64: String(envelope.crypto.wrappedKeyBase64 || ""),
        aadBase64: String(envelope.crypto.aadBase64 || ""),
      },
      payload: {
        ...(typeof envelope.payload.ciphertextBytes === "number" &&
        Number.isSafeInteger(envelope.payload.ciphertextBytes)
          ? { ciphertextBytes: envelope.payload.ciphertextBytes }
          : {}),
        ciphertextSha256: String(envelope.payload.ciphertextSha256 || "").trim().toLowerCase(),
      },
    };
  }
  return null;
}

/**
 * Enforce active SHA-256 and SHA-384 measurements INDEPENDENTLY (AND semantics; never `ok256 || ok384`).
 * Checks `activeMeas384` even when `activeMeas256` is unset. Only allows 96-hex inside
 * `tee.measurementSha256` for `LEGACY_TEE_ENVELOPE_SCHEMA`.
 */
export function verifyEnvelopeMeasurements(hdr, activeMeas256 = "", activeMeas384 = "") {
  const cleanActive256 = String(activeMeas256 || "").trim().toLowerCase();
  const cleanActive384 = String(activeMeas384 || "").trim().toLowerCase();
  const hasActive256 = HEX_64_RX.test(cleanActive256);
  const hasActive384 = HEX_96_RX.test(cleanActive384);
  if (!hasActive256 && !hasActive384) return { ok: true };

  const env256 = String((hdr && hdr.envMeas256) || "").trim().toLowerCase();
  const env384 = String((hdr && hdr.envMeas384) || "").trim().toLowerCase();
  const isLegacy = hdr && hdr.isJudgeSchema === false;

  if (isLegacy) {
    if (HEX_96_RX.test(env256)) {
      if (!hasActive384 || !constantTimeHexEqual(env256, cleanActive384)) {
        return {
          ok: false,
          error: "Legacy envelope SHA-384 measurement does not match active judge enclave",
        };
      }
      return { ok: true };
    }
    if (HEX_64_RX.test(env256)) {
      if (!hasActive256 || !constantTimeHexEqual(env256, cleanActive256)) {
        return {
          ok: false,
          error: "Legacy envelope SHA-256 measurement does not match active judge enclave",
        };
      }
      if (hasActive384) {
        return {
          ok: false,
          error: "Legacy envelope missing required SHA-384 launch measurement",
        };
      }
      return { ok: true };
    }
    return { ok: false, error: "Legacy envelope missing valid measurement digest" };
  }

  if (hasActive256) {
    if (!HEX_64_RX.test(env256) || !constantTimeHexEqual(env256, cleanActive256)) {
      return {
        ok: false,
        error: "Envelope SHA-256 measurement does not match active judge enclave",
      };
    }
  }
  if (hasActive384) {
    if (!HEX_96_RX.test(env384) || !constantTimeHexEqual(env384, cleanActive384)) {
      return {
        ok: false,
        error: "Envelope SHA-384 launch measurement does not match active judge enclave",
      };
    }
  }
  return { ok: true };
}

/**
 * Shared fail-closed validator for TEE envelope cryptographic headers
 * (used by both legacy <= 4 MiB JSON upload and binary upload init).
 */
export function parseAndValidateEnvelopeHeader(envelope, { requireCipherBase64 = false, forbidCipherBase64 = false } = {}) {
  if (
    !envelope ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    (envelope.schema !== TEE_ENVELOPE_SCHEMA && envelope.schema !== LEGACY_TEE_ENVELOPE_SCHEMA)
  ) {
    return {
      ok: false,
      status: 400,
      code: "UNENCRYPTED_PAYLOAD_REJECTED",
      error: "Submission must contain a valid encrypted TEE envelope",
    };
  }

  const isJudgeSchema = envelope.schema === TEE_ENVELOPE_SCHEMA;
  const cipherB64 = isJudgeSchema
    ? envelope.ciphertextBase64
    : envelope.payload && envelope.payload.ciphertextBase64;
  if (forbidCipherBase64 && cipherB64) {
    return {
      ok: false,
      status: 400,
      code: "MALFORMED_ENVELOPE",
      error: "Binary upload init envelopeHeader must omit ciphertextBase64 (send raw binary ciphertext instead)",
    };
  }
  if (requireCipherBase64 && !cipherB64) {
    return {
      ok: false,
      status: 400,
      code: "MALFORMED_ENVELOPE",
      error: "Encrypted envelope missing ciphertextBase64",
    };
  }

  const cipherShaClaim = isJudgeSchema
    ? envelope.ciphertextSha256
    : envelope.payload && envelope.payload.ciphertextSha256;
  const cipherBytesClaim = isJudgeSchema
    ? envelope.ciphertextBytes
    : envelope.payload && envelope.payload.ciphertextBytes;
  const wrappedKeyB64 = isJudgeSchema
    ? envelope.wrappedKeyBase64
    : envelope.crypto && envelope.crypto.wrappedKeyBase64;
  const ivB64 = isJudgeSchema
    ? envelope.ivBase64
    : envelope.crypto && envelope.crypto.ivBase64;
  const tagB64 = isJudgeSchema
    ? envelope.authTagBase64
    : envelope.crypto && envelope.crypto.authTagBase64;
  const envMeas256 = isJudgeSchema
    ? envelope.measurementSha256
    : envelope.tee && envelope.tee.measurementSha256;
  const envMeas384 = isJudgeSchema
    ? envelope.launchMeasurementSha384 || envelope.measurementSha384 || ""
    : "";

  if (!wrappedKeyB64 || !ivB64 || !tagB64 || !HEX_64_RX.test(String(cipherShaClaim || ""))) {
    return {
      ok: false,
      status: 400,
      code: "MALFORMED_ENVELOPE",
      error: "Encrypted envelope missing required cryptographic fields",
    };
  }

  try {
    const wrappedBytes = base64ToBytes(wrappedKeyB64);
    const ivBytes = base64ToBytes(ivB64);
    const tagBytes = base64ToBytes(tagB64);
    if (wrappedBytes.byteLength === 0 || ivBytes.byteLength !== 12 || tagBytes.byteLength !== 16) {
      return {
        ok: false,
        status: 400,
        code: "MALFORMED_ENVELOPE",
        error: "Envelope wrappedKey must be non-empty, IV 12 bytes, and GCM tag 16 bytes",
      };
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: "MALFORMED_ENVELOPE",
      error: "Envelope contains invalid base64 fields",
    };
  }

  const canonicalHeader = canonicalizeEnvelopeHeader(envelope);
  if (!canonicalHeader) {
    return {
      ok: false,
      status: 400,
      code: "MALFORMED_ENVELOPE",
      error: "Unable to canonicalize encrypted envelope header",
    };
  }
  const canonicalHeaderBytes = textEncoder.encode(JSON.stringify(canonicalHeader)).byteLength;
  if (canonicalHeaderBytes > MAX_ENVELOPE_HEADER_BYTES) {
    return {
      ok: false,
      status: 400,
      code: "ENVELOPE_HEADER_TOO_LARGE",
      error: `Canonical envelope header (${canonicalHeaderBytes} bytes) exceeds ${MAX_ENVELOPE_HEADER_BYTES}-byte limit`,
    };
  }

  return {
    ok: true,
    isJudgeSchema,
    canonicalHeader,
    cipherB64: cipherB64 || null,
    cipherShaClaim: String(cipherShaClaim).toLowerCase(),
    cipherBytesClaim:
      typeof cipherBytesClaim === "number" && Number.isSafeInteger(cipherBytesClaim)
        ? cipherBytesClaim
        : null,
    envMeas256: String(envMeas256 || ""),
    envMeas384: String(envMeas384 || ""),
  };
}

export function normalizePem(raw) {
  return String(raw || "").replace(/\\n/g, "\n").trim();
}

export function canonicalAttestationPayloadString(fields) {
  return JSON.stringify({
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
  });
}

export async function signEd25519(pkcs8Base64, payloadUtf8) {
  const der = base64ToBytes(pkcs8Base64);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("Ed25519", key, textEncoder.encode(payloadUtf8));
  return bytesToBase64(new Uint8Array(sig));
}

export function extractClientNonce(req, url) {
  const raw =
    url.searchParams.get("nonce") ||
    req.headers.get("X-Arena-Nonce") ||
    "";
  const clean = String(raw).trim();
  if (clean.length >= 8 && clean.length <= 128 && /^[a-zA-Z0-9._:-]+$/.test(clean)) {
    return clean;
  }
  return randomHex(16);
}

export async function buildSignedAttestation(env, nonce, nowMs = Date.now()) {
  const pkTeePem = normalizePem(env.TEE_PUBLIC_KEY_PEM);
  const measurementSha256 = String(env.TEE_MEASUREMENT_SHA256 || "").trim().toLowerCase();
  const launchMeasurementSha384 = String(env.TEE_LAUNCH_MEASUREMENT_SHA384 || "").trim().toLowerCase();
  const signerPkcs8B64 = String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim();

  if (!pkTeePem || !HEX_64_RX.test(measurementSha256) || !signerPkcs8B64) {
    return null;
  }

  const pkTeeSha256 = await sha256Hex(pkTeePem);
  const ts = Math.trunc(nowMs);
  const imageDigest = measurementSha256;
  const reportDataSha256 = await sha256Hex(
    JSON.stringify({
      measurementSha256,
      ...(HEX_96_RX.test(launchMeasurementSha384) ? { launchMeasurementSha384 } : {}),
      nonce,
      pkTeeSha256,
      imageDigest,
      timestamp: ts,
    })
  );

  const body = {
    schema: TEE_ATTESTATION_SCHEMA,
    platform: TEE_PLATFORM_AMD_SEV_SNP,
    reportVersion: 2,
    measurementSha256,
    ...(HEX_96_RX.test(launchMeasurementSha384)
      ? {
          launchMeasurementSha384,
          measurementSha384: launchMeasurementSha384,
        }
      : {}),
    imageDigest,
    tcbVersion: String(env.TEE_TCB_VERSION || "1.55.0"),
    policyFlags: {
      debugDisabled: true,
      migrateDisabled: true,
      smtAllowed: false,
    },
    nonce,
    pkTeePem,
    pkTeeSha256,
    reportDataSha256,
    timestamp: ts,
  };

  const payloadStr = canonicalAttestationPayloadString(body);
  const signatureBase64 = await signEd25519(signerPkcs8B64, payloadStr);

  return {
    ...body,
    signatureAlg: "ed25519",
    signerKeyId: String(env.ATTESTATION_KEY_ID || "rekart-arena-gateway-v1"),
    signatureBase64,
    gatewayMode: String(env.ENCLAVE_MODE || "gateway_prep"),
  };
}

export async function validateRsaSpkiPem(rawPem) {
  const pem = normalizePem(rawPem);
  if (!pem.includes("-----BEGIN PUBLIC KEY-----") || !pem.includes("-----END PUBLIC KEY-----")) {
    return { ok: false, error: "publicKeyPem must be a valid SPKI PEM public key" };
  }
  const b64 = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) {
    return { ok: false, error: "publicKeyPem contains empty key body" };
  }
  let der;
  try {
    der = base64ToBytes(b64);
  } catch {
    return { ok: false, error: "publicKeyPem contains invalid base64" };
  }
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      der,
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["encrypt"]
    );
    const modLen = key && key.algorithm ? Number(key.algorithm.modulusLength) : 0;
    if (!Number.isFinite(modLen) || modLen < 2048) {
      return { ok: false, error: `publicKeyPem RSA modulusLength (${modLen || 0}) must be >= 2048 bits` };
    }
    return { ok: true, pem, modulusLength: modLen };
  } catch (err) {
    return {
      ok: false,
      error: `publicKeyPem must be a valid RSA-OAEP SPKI key: ${(err && err.message) || err}`,
    };
  }
}

export function validateActiveConfidentialAttestationRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!SUPPORTED_TEE_PLATFORMS.includes(raw.platform)) return null;
  if (!HEX_64_RX.test(String(raw.measurementSha256 || "").trim().toLowerCase())) return null;
  const pem = normalizePem(raw.publicKeyPem);
  if (!pem.includes("-----BEGIN PUBLIC KEY-----")) return null;
  if (raw.policyFlags && raw.policyFlags.debugDisabled !== true) return null;
  return raw;
}

export async function loadActiveConfidentialAttestation(store) {
  if (!store) return null;
  const raw = await kvReadJson(store, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY);
  return validateActiveConfidentialAttestationRecord(raw);
}

export async function resolveActiveConfidentialSnapshot(store, env, enclaveMode) {
  const allowLive =
    enclaveMode === "sev_snp_live" || String((env && env.ALLOW_PREP_CONFIDENTIAL) || "").trim() === "1";
  if (!allowLive) return null;
  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    const lockRec = await getEphemeralLockD1(primaryDb, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, 0);
    const validated = validateActiveConfidentialAttestationRecord(lockRec && lockRec.payload);
    if (validated || resolveD1Mode(env) === "d1_only") return validated;
  }
  if (!store) return null;
  return loadActiveConfidentialAttestation(store);
}

export function parseRawSnpReportBytes(repBytes) {
  if (!repBytes || repBytes.byteLength < SNP_REPORT_MIN_BYTES) {
    return {
      ok: false,
      code: "INVALID_SNP_REPORT",
      error: `snpReportBase64 must decode to >= ${SNP_REPORT_MIN_BYTES} bytes (got ${repBytes ? repBytes.byteLength : 0})`,
    };
  }
  const dv = new DataView(repBytes.buffer, repBytes.byteOffset, repBytes.byteLength);
  const policyLo = dv.getUint32(SNP_REPORT_POLICY_OFFSET, true);
  const debugDisabled = ((policyLo >>> 19) & 1) === 0;
  if (!debugDisabled) {
    return {
      ok: false,
      code: "DEBUG_ENABLED",
      error: "Raw AMD SEV-SNP report has debug bit enabled (policy bit 19 must be 0)",
    };
  }
  const smtAllowed = ((policyLo >>> 16) & 1) === 1;
  const migrateDisabled = ((policyLo >>> 18) & 1) === 0;
  const launchMeasurementSha384 = bytesToHex(
    repBytes.subarray(SNP_REPORT_MEASUREMENT_OFFSET, SNP_REPORT_MEASUREMENT_OFFSET + SNP_REPORT_MEASUREMENT_LENGTH)
  );
  return {
    ok: true,
    launchMeasurementSha384,
    policyFlags: { debugDisabled, migrateDisabled, smtAllowed },
  };
}

export async function verifyConfidentialSpaceJwt({
  jwt,
  expectedMeasurementSha256,
  env,
  nowMs = Date.now(),
}) {
  const cleanJwt = String(jwt || "").trim();
  if (!cleanJwt || cleanJwt.length > 32 * 1024) {
    return { ok: false, code: "INVALID_CS_JWT", error: "confidentialSpaceJwt must be a non-empty JWT (<= 32 KiB)" };
  }
  const parts = cleanJwt.split(".");
  if (parts.length !== 3) {
    return { ok: false, code: "INVALID_CS_JWT", error: "confidentialSpaceJwt must have 3 dot-separated segments" };
  }
  let header;
  let payload;
  let sigBytes;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
    sigBytes = base64UrlToBytes(parts[2]);
  } catch {
    return { ok: false, code: "INVALID_CS_JWT", error: "confidentialSpaceJwt segments are not valid base64url JSON" };
  }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    return { ok: false, code: "INVALID_CS_JWT", error: "confidentialSpaceJwt header must specify alg=RS256 and kid" };
  }
  if (!payload || typeof payload !== "object") {
    return { ok: false, code: "INVALID_CS_JWT", error: "confidentialSpaceJwt payload must be a JSON object" };
  }
  if (payload.iss !== "https://confidentialcomputing.googleapis.com") {
    return {
      ok: false,
      code: "INVALID_CS_ISSUER",
      error: `confidentialSpaceJwt iss must be https://confidentialcomputing.googleapis.com (got "${payload.iss}")`,
    };
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSec - 60) {
    return { ok: false, code: "CS_JWT_EXPIRED", error: "confidentialSpaceJwt is expired" };
  }
  if (payload.dbgstat !== "disabled-since-boot") {
    return {
      ok: false,
      code: "DEBUG_ENABLED",
      error: `Confidential Space dbgstat must be "disabled-since-boot" (got "${payload.dbgstat}")`,
    };
  }
  if (payload.secboot !== true) {
    return { ok: false, code: "SECBOOT_DISABLED", error: "Confidential Space secboot must be true" };
  }
  const hwmodel = String(payload.hwmodel || "").trim();
  const csPlatform = mapConfidentialSpaceHwmodelToPlatform(hwmodel);
  if (!csPlatform) {
    return {
      ok: false,
      code: "INVALID_HWMODEL",
      error: `Confidential Space hwmodel must be GCP_INTEL_TDX or GCP_AMD_SEV(_SNP|_ES) (got "${hwmodel}")`,
    };
  }
  const tokenImageDigest = String(
    (payload.submods && payload.submods.container && payload.submods.container.image_digest) || ""
  )
    .trim()
    .toLowerCase();
  const expectedPrefixed = `sha256:${String(expectedMeasurementSha256 || "").toLowerCase()}`;
  if (!tokenImageDigest || !constantTimeHexEqual(tokenImageDigest.replace(/^sha256:/, ""), expectedMeasurementSha256) || tokenImageDigest !== expectedPrefixed) {
    return {
      ok: false,
      code: "CS_IMAGE_DIGEST_MISMATCH",
      error: `Confidential Space image_digest "${tokenImageDigest}" does not match declared measurementSha256`,
    };
  }

  // Resolve Google Confidential Computing OIDC JWKS (with test override support)
  let jwksDoc = null;
  if (env && env.__TEST_CS_JWKS) {
    jwksDoc = typeof env.__TEST_CS_JWKS === "string" ? JSON.parse(env.__TEST_CS_JWKS) : env.__TEST_CS_JWKS;
  } else {
    try {
      const discRes = await fetch("https://confidentialcomputing.googleapis.com/.well-known/openid-configuration", {
        headers: { Accept: "application/json" },
      });
      if (!discRes.ok) {
        return { ok: false, code: "CS_JWKS_FETCH_FAILED", error: `OIDC discovery failed (HTTP ${discRes.status})` };
      }
      const disc = await discRes.json();
      const jwksUri = String((disc && disc.jwks_uri) || "").trim();
      if (!jwksUri.startsWith("https://")) {
        return { ok: false, code: "CS_JWKS_FETCH_FAILED", error: "OIDC discovery returned invalid jwks_uri" };
      }
      const jwksRes = await fetch(jwksUri, { headers: { Accept: "application/json" } });
      if (!jwksRes.ok) {
        return { ok: false, code: "CS_JWKS_FETCH_FAILED", error: `JWKS fetch failed (HTTP ${jwksRes.status})` };
      }
      jwksDoc = await jwksRes.json();
    } catch (err) {
      return {
        ok: false,
        code: "CS_JWKS_FETCH_FAILED",
        error: `Failed to fetch Confidential Space JWKS: ${(err && err.message) || err}`,
      };
    }
  }

  const keys = jwksDoc && Array.isArray(jwksDoc.keys) ? jwksDoc.keys : [];
  const jwk = keys.find((k) => k && k.kid === header.kid && k.kty === "RSA");
  if (!jwk) {
    return {
      ok: false,
      code: "CS_JWKS_KID_NOT_FOUND",
      error: `Signing key kid="${header.kid}" not found in Google Confidential Space JWKS`,
    };
  }

  try {
    const pubKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pubKey, sigBytes, signingInput);
    if (!valid) {
      return { ok: false, code: "CS_JWT_SIGNATURE_INVALID", error: "Confidential Space JWT RS256 signature verification failed" };
    }
  } catch (err) {
    return {
      ok: false,
      code: "CS_JWT_SIGNATURE_INVALID",
      error: `Confidential Space JWT verification error: ${(err && err.message) || err}`,
    };
  }

  return {
    ok: true,
    platform: csPlatform,
    claims: {
      iss: payload.iss,
      hwmodel,
      secboot: true,
      dbgstat: payload.dbgstat,
      swname: payload.swname || null,
      swversion: payload.swversion || null,
      imageDigest: tokenImageDigest,
      iat: payload.iat || null,
      exp: payload.exp || null,
    },
    policyFlags: {
      debugDisabled: true,
      migrateDisabled: true,
      smtAllowed: false,
      secboot: true,
      hwmodel,
    },
  };
}

export async function buildSignedAttestationFromLiveSnapshot(env, snapshot, nonce, nowMs = Date.now()) {
  const signerPkcs8B64 = String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim();
  if (!signerPkcs8B64 || !snapshot || typeof snapshot !== "object") {
    return null;
  }
  const pkTeePem = normalizePem(snapshot.publicKeyPem);
  const measurementSha256 = String(snapshot.measurementSha256 || "").trim().toLowerCase();
  const launchMeasurementSha384 = String(snapshot.launchMeasurementSha384 || "").trim().toLowerCase();
  if (!pkTeePem || !HEX_64_RX.test(measurementSha256)) {
    return null;
  }

  const pkTeeSha256 = await sha256Hex(pkTeePem);
  const ts = Math.trunc(nowMs);
  const imageDigest = measurementSha256;
  const reportDataSha256 = await sha256Hex(
    JSON.stringify({
      measurementSha256,
      ...(HEX_96_RX.test(launchMeasurementSha384) ? { launchMeasurementSha384 } : {}),
      nonce,
      pkTeeSha256,
      imageDigest,
      timestamp: ts,
    })
  );

  const policyFlags = {
    debugDisabled: true,
    migrateDisabled: snapshot.policyFlags ? snapshot.policyFlags.migrateDisabled !== false : true,
    smtAllowed: snapshot.policyFlags ? snapshot.policyFlags.smtAllowed === true : false,
    ...(snapshot.policyFlags && snapshot.policyFlags.secboot === true ? { secboot: true } : {}),
    ...(snapshot.policyFlags && typeof snapshot.policyFlags.hwmodel === "string"
      ? { hwmodel: snapshot.policyFlags.hwmodel }
      : {}),
  };

  const resolvedPlatform = SUPPORTED_TEE_PLATFORMS.includes(snapshot.platform)
    ? snapshot.platform
    : TEE_PLATFORM_AMD_SEV_SNP;

  const body = {
    schema: TEE_ATTESTATION_SCHEMA,
    platform: resolvedPlatform,
    reportVersion: 2,
    measurementSha256,
    ...(HEX_96_RX.test(launchMeasurementSha384)
      ? {
          launchMeasurementSha384,
          measurementSha384: launchMeasurementSha384,
        }
      : {}),
    imageDigest,
    tcbVersion: String(snapshot.tcbVersion || env.TEE_TCB_VERSION || "1.55.0"),
    policyFlags,
    nonce,
    pkTeePem,
    pkTeeSha256,
    reportDataSha256,
    timestamp: ts,
  };

  const payloadStr = canonicalAttestationPayloadString(body);
  const signatureBase64 = await signEd25519(signerPkcs8B64, payloadStr);

  return {
    ...body,
    publicKeyPem: pkTeePem,
    snpReportBase64: snapshot.snpReportBase64 || null,
    ...(snapshot.confidentialSpaceJwt ? { confidentialSpaceJwt: snapshot.confidentialSpaceJwt } : {}),
    ...(snapshot.confidentialSpaceClaims ? { confidentialSpaceClaims: snapshot.confidentialSpaceClaims } : {}),
    vcekCertChainPem: snapshot.vcekCertChainPem || null,
    keyAttestation: snapshot.keyAttestation || null,
    ...(snapshot.seasonId ? { seasonId: snapshot.seasonId } : {}),
    ...(snapshot.keyMode ? { keyMode: snapshot.keyMode } : {}),
    publishedAt: snapshot.publishedAt || null,
    attestationSource: snapshot.attestationSource || "kv_sev_snp_live",
    signatureAlg: "ed25519",
    signerKeyId: String(env.ATTESTATION_KEY_ID || "rekart-arena-gateway-v1"),
    signatureBase64,
    gatewayMode: String(env.ENCLAVE_MODE || "sev_snp_live"),
  };
}

export function sanitizeTeeAttestationSummary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.platform === "string" && raw.platform.trim()) {
    out.platform = raw.platform.trim().slice(0, 32);
  }
  const m256 = String(raw.measurementSha256 || "").trim().toLowerCase();
  if (HEX_64_RX.test(m256)) out.measurementSha256 = m256;
  const m384 = String(raw.launchMeasurementSha384 || "").trim().toLowerCase();
  if (HEX_96_RX.test(m384)) out.launchMeasurementSha384 = m384;
  if (typeof raw.attestedAt === "string" && raw.attestedAt.trim()) {
    out.attestedAt = raw.attestedAt.trim().slice(0, 48);
  }
  if (typeof raw.unwrapMode === "string" && raw.unwrapMode.trim()) {
    out.unwrapMode = raw.unwrapMode.trim().slice(0, 48);
  }
  if (typeof raw.batchId === "string" && raw.batchId.trim()) {
    out.batchId = raw.batchId.trim().slice(0, 64);
  }
  return Object.keys(out).length > 0 ? out : null;
}
