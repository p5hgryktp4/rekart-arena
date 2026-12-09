/*
 * ReKart Arena — Hardcoded Whitelist Egress Channel (`D-REKART-ARENA-V2`).
 *
 * Enforces the sole permitted output schema leaving the confidential TEE judge:
 *   { runId, engineId, engineSha256, leaderboardId, finishTimesMs, standings, ratingDeltas, ksvBytes, tasClassification }
 *
 * Any attempt to emit model weights, observations, logits, hidden states,
 * decrypted submission payloads, environment variables, or error stack traces
 * is structurally stripped (or rejected when `strictReject: true`).
 *
 * Zero external dependencies; uses only Node built-ins + read-only engine/KSV contracts.
 */

import {
  assertSupportedArenaEngineId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  isKsvBytes,
} from "../../WebClient/public/play/ksv-codec.js";
import {
  sanitizeTasClassification,
} from "./tas-detector.mjs";

export const EGRESS_ALLOWED_KEYS = Object.freeze([
  "runId",
  "engineId",
  "engineSha256",
  "leaderboardId",
  "finishTimesMs",
  "standings",
  "ratingDeltas",
  "ksvBytes",
  "tasClassification",
]);

const ALLOWED_TOP_KEY_SET = new Set(EGRESS_ALLOWED_KEYS);

const ALLOWED_STANDING_KEYS = new Set([
  "rank",
  "racerId",
  "teamId",
  "slotIndex",
  "finishTimeMs",
  "dnf",
  "lapsCompleted",
  "distanceMeters",
]);

const ALLOWED_RATING_DELTA_KEYS = new Set([
  "teamId",
  "ratingBefore",
  "ratingAfter",
  "delta",
  "sigmaBefore",
  "sigmaAfter",
]);

const ALLOWED_TAS_CLASSIFICATION_KEYS = new Set([
  "isTas",
  "tag",
  "confidence",
  "reasons",
]);

export const FORBIDDEN_EGRESS_KEY_PATTERNS = Object.freeze([
  /weight/i,
  /tensor/i,
  /logit/i,
  /obs(?:ervation)?/i,
  /hidden[_-]?state/i,
  /raw[_-]?mask/i,
  /stack/i,
  /trace/i,
  /secret/i,
  /private[_-]?key/i,
  /plaintext/i,
  /decrypted/i,
  /onnx/i,
  /sampler/i,
  /submission/i,
  /env/i,
  /stdout/i,
  /stderr/i,
]);

const MAX_SHORT_ID_LEN = 128;
const MAX_SHA256_LEN = 64;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const STACK_TRACE_RE = /(?:^|\n)\s+at\s+\S+/;

function assertSafeShortString(value, fieldName, maxLen = MAX_SHORT_ID_LEN) {
  if (typeof value !== "string") {
    throw new Error(`whitelist-egress: ${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`whitelist-egress: ${fieldName} must be non-empty`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(
      `whitelist-egress: ${fieldName} exceeds max length ${maxLen} (possible exfiltration)`
    );
  }
  if (STACK_TRACE_RE.test(value) || value.includes("\n") || value.includes("\r")) {
    throw new Error(
      `whitelist-egress: ${fieldName} contains newline or stack-trace pattern (blocked)`
    );
  }
  return trimmed;
}

function isForbiddenKeyName(key) {
  for (const rx of FORBIDDEN_EGRESS_KEY_PATTERNS) {
    if (rx.test(key)) return true;
  }
  return false;
}

function collectExtraKeys(obj, allowedSet, prefix, out) {
  if (!obj || typeof obj !== "object") return;
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      out.push(prefix ? `${prefix}.${key}` : key);
    }
  }
}

/**
 * Inspect an egress candidate for non-whitelisted or explicitly forbidden keys.
 * Returns `{ clean: boolean, strippedKeys: string[], forbiddenKeys: string[] }`.
 */
export function inspectEgressCandidate(rawResult) {
  const strippedKeys = [];
  if (!rawResult || typeof rawResult !== "object") {
    return { clean: false, strippedKeys: ["<root>"], forbiddenKeys: ["<root>"] };
  }
  collectExtraKeys(rawResult, ALLOWED_TOP_KEY_SET, "", strippedKeys);
  if (Array.isArray(rawResult.standings)) {
    for (let i = 0; i < rawResult.standings.length; i += 1) {
      collectExtraKeys(rawResult.standings[i], ALLOWED_STANDING_KEYS, `standings[${i}]`, strippedKeys);
    }
  }
  if (Array.isArray(rawResult.ratingDeltas)) {
    for (let i = 0; i < rawResult.ratingDeltas.length; i += 1) {
      collectExtraKeys(
        rawResult.ratingDeltas[i],
        ALLOWED_RATING_DELTA_KEYS,
        `ratingDeltas[${i}]`,
        strippedKeys
      );
    }
  }
  if (rawResult.tasClassification !== null && rawResult.tasClassification !== undefined) {
    if (
      typeof rawResult.tasClassification !== "object" ||
      Array.isArray(rawResult.tasClassification)
    ) {
      strippedKeys.push("tasClassification");
    } else {
      collectExtraKeys(
        rawResult.tasClassification,
        ALLOWED_TAS_CLASSIFICATION_KEYS,
        "tasClassification",
        strippedKeys
      );
    }
  }
  const forbiddenKeys = strippedKeys.filter((k) => isForbiddenKeyName(k));
  return {
    clean: strippedKeys.length === 0,
    strippedKeys,
    forbiddenKeys,
  };
}

/**
 * Throw immediately if a raw result contains any extra or forbidden egress keys.
 */
export function assertNoForbiddenEgress(rawResult) {
  const audit = inspectEgressCandidate(rawResult);
  if (!audit.clean) {
    const err = new Error(
      `whitelist-egress: blocked non-whitelisted egress keys: ${audit.strippedKeys.join(", ")}`
    );
    err.code = "FORBIDDEN_EGRESS";
    err.strippedKeys = audit.strippedKeys;
    err.forbiddenKeys = audit.forbiddenKeys;
    throw err;
  }
  return true;
}

function sanitizeFinishTimesMs(rawMap) {
  const out = Object.create(null);
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
    return Object.assign({}, out);
  }
  const entries = Object.entries(rawMap);
  if (entries.length > 64) {
    throw new Error("whitelist-egress: finishTimesMs exceeds max 64 entries");
  }
  const clean = {};
  for (const [k, v] of entries) {
    const cleanKey = assertSafeShortString(k, "finishTimesMs key", 64);
    if (v === null || v === undefined) {
      clean[cleanKey] = null;
    } else if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      clean[cleanKey] = Math.round(v);
    } else {
      throw new Error(`whitelist-egress: invalid finishTimeMs for "${cleanKey}"`);
    }
  }
  return clean;
}

function sanitizeStandings(rawList) {
  if (!Array.isArray(rawList)) return [];
  if (rawList.length > 64) {
    throw new Error("whitelist-egress: standings exceeds max 64 entries");
  }
  return rawList.map((row, idx) => {
    if (!row || typeof row !== "object") {
      throw new Error(`whitelist-egress: standings[${idx}] must be an object`);
    }
    const rank = Number.isInteger(row.rank) && row.rank >= 1 ? row.rank : idx + 1;
    const racerId = assertSafeShortString(String(row.racerId || row.teamId || `slot_${idx}`), `standings[${idx}].racerId`, 64);
    const teamId = assertSafeShortString(String(row.teamId || racerId), `standings[${idx}].teamId`, 64);
    const slotIndex = Number.isInteger(row.slotIndex) && row.slotIndex >= 0 ? row.slotIndex : idx;
    const dnf = Boolean(row.dnf);
    const finishTimeMs =
      !dnf && typeof row.finishTimeMs === "number" && Number.isFinite(row.finishTimeMs) && row.finishTimeMs >= 0
        ? Math.round(row.finishTimeMs)
        : null;
    const lapsCompleted = Number.isFinite(Number(row.lapsCompleted)) ? Math.max(0, Math.floor(Number(row.lapsCompleted))) : 0;
    const distanceMeters = Number.isFinite(Number(row.distanceMeters))
      ? Number(Number(row.distanceMeters).toFixed(3))
      : 0;
    return {
      rank,
      racerId,
      teamId,
      slotIndex,
      finishTimeMs,
      dnf,
      lapsCompleted,
      distanceMeters,
    };
  });
}

function sanitizeRatingDeltas(rawList) {
  if (!Array.isArray(rawList)) return [];
  if (rawList.length > 64) {
    throw new Error("whitelist-egress: ratingDeltas exceeds max 64 entries");
  }
  return rawList.map((row, idx) => {
    if (!row || typeof row !== "object") {
      throw new Error(`whitelist-egress: ratingDeltas[${idx}] must be an object`);
    }
    const teamId = assertSafeShortString(String(row.teamId || ""), `ratingDeltas[${idx}].teamId`, 64);
    const ratingBefore = Number(row.ratingBefore);
    const ratingAfter = Number(row.ratingAfter);
    const hasDelta = row.delta !== null && row.delta !== undefined && Number.isFinite(Number(row.delta));
    const delta = hasDelta ? Number(row.delta) : ratingAfter - ratingBefore;
    if (!Number.isFinite(ratingBefore) || !Number.isFinite(ratingAfter) || !Number.isFinite(delta)) {
      throw new Error(`whitelist-egress: non-finite rating delta for "${teamId}"`);
    }
    const clean = {
      teamId,
      ratingBefore: Number(ratingBefore.toFixed(4)),
      ratingAfter: Number(ratingAfter.toFixed(4)),
      delta: Number(delta.toFixed(4)),
    };
    if (row.sigmaBefore !== null && row.sigmaBefore !== undefined && Number.isFinite(Number(row.sigmaBefore))) {
      clean.sigmaBefore = Number(Number(row.sigmaBefore).toFixed(4));
    }
    if (row.sigmaAfter !== null && row.sigmaAfter !== undefined && Number.isFinite(Number(row.sigmaAfter))) {
      clean.sigmaAfter = Number(Number(row.sigmaAfter).toFixed(4));
    }
    return clean;
  });
}

function sanitizeKsvBytes(rawKsv) {
  if (rawKsv === null || rawKsv === undefined) return null;
  let bytes;
  if (rawKsv instanceof Uint8Array) {
    bytes = new Uint8Array(rawKsv);
  } else if (rawKsv instanceof ArrayBuffer) {
    bytes = new Uint8Array(rawKsv.slice(0));
  } else if (ArrayBuffer.isView(rawKsv)) {
    bytes = new Uint8Array(rawKsv.buffer.slice(rawKsv.byteOffset, rawKsv.byteOffset + rawKsv.byteLength));
  } else {
    throw new Error("whitelist-egress: ksvBytes must be Uint8Array, ArrayBuffer, or null");
  }
  if (!isKsvBytes(bytes)) {
    throw new Error("whitelist-egress: ksvBytes failed KSV envelope magic/framing check (blocked)");
  }
  return bytes;
}

/**
 * Hardcoded TEE whitelist egress filter.
 *
 * Emits ONLY:
 *   `{ runId, engineId, engineSha256, leaderboardId, finishTimesMs, standings, ratingDeltas, ksvBytes, tasClassification }`
 *
 * Structurally strips any unauthorized fields (weights, observations, logits,
 * hidden states, raw action masks, stack traces, secrets). Set `{ strictReject: true }`
 * to throw instead of stripping when unauthorized keys are detected.
 */
export function whitelistEgress(rawResult, { strictReject = false, allowEmptySha = false } = {}) {
  if (!rawResult || typeof rawResult !== "object") {
    throw new Error("whitelist-egress: result payload must be an object");
  }
  if (strictReject) {
    assertNoForbiddenEgress(rawResult);
  }

  const runId = assertSafeShortString(rawResult.runId, "runId", MAX_SHORT_ID_LEN);
  const engineId = assertSafeShortString(rawResult.engineId, "engineId", 32);
  assertSupportedArenaEngineId(engineId);

  const engineSha256 = String(rawResult.engineSha256 || "").trim().toLowerCase();
  if (!allowEmptySha || engineSha256.length > 0) {
    if (engineSha256.length !== MAX_SHA256_LEN || !HEX_64_RE.test(engineSha256)) {
      throw new Error("whitelist-egress: engineSha256 must be a 64-char lowercase hex SHA-256");
    }
  }

  const leaderboardId = assertSafeShortString(rawResult.leaderboardId, "leaderboardId", MAX_SHORT_ID_LEN);
  if (!leaderboardId.startsWith(`${engineId}:`)) {
    throw new Error(
      `whitelist-egress: leaderboardId "${leaderboardId}" does not match engineId "${engineId}"`
    );
  }

  const finishTimesMs = sanitizeFinishTimesMs(rawResult.finishTimesMs);
  const standings = sanitizeStandings(rawResult.standings);
  const ratingDeltas = sanitizeRatingDeltas(rawResult.ratingDeltas);
  const ksvBytes = sanitizeKsvBytes(rawResult.ksvBytes);
  const tasClassification = sanitizeTasClassification(rawResult.tasClassification);

  return {
    runId,
    engineId,
    engineSha256,
    leaderboardId,
    finishTimesMs,
    standings,
    ratingDeltas,
    ksvBytes,
    tasClassification,
  };
}
