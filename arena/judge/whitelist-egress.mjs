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
  isValidArenaModelStepDtMs,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  isKsvBytes,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import {
  validateKsvxDoc,
} from "../../WebClient/public/play/ksvx-codec.js";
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
  "ksvxDoc",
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
  "decisionStepDtMs",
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

const ALLOWED_KSVX_TOP_KEYS = new Set([
  "schema",
  "replayId",
  "mode",
  "source",
  "createdAt",
  "engineId",
  "engineSha256",
  "trackId",
  "laps",
  "timingMode",
  "stepDtMs",
  "sampleRateHz",
  "durationMs",
  "coordinateSpace",
  "coordinateFrame",
  "transform",
  "frameFields",
  "cars",
  "meta",
]);

const ALLOWED_KSVX_CAR_KEYS = new Set([
  "carIndex",
  "label",
  "team",
  "kartId",
  "driverId",
  "driverSource",
  "officialColorId",
  "color",
  "finished",
  "finishMs",
  "status",
  "rank",
  "finalLap",
  "finalLapProgress",
  "totalDistance",
  "maxSpeedKmh",
  "avgSpeedKmh",
  "meta",
  "frames",
  "frameEvents",
  "debugPrimitives",
]);

const ALLOWED_KSVX_ACTION_EVENT_KEYS = new Set([
  "action",
  "down",
  "timeMs",
]);

const ALLOWED_KSVX_CAR_META_KEYS = new Set([
  "gaugeCap",
  "webVisualStates",
]);

const ALLOWED_KSVX_META_KEYS = new Set([
  "standingStart",
  "collisionEvents",
  "draftSteps",
  "boardKey",
  "tasTag",
  "dualBoostAuto",
  "preGoSettleMs",
  "sceneClockAtGoMs",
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
const SAFE_ASSET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_REPLAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const STRICT_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function assertSafeIdentifier(value, fieldName, rx = SAFE_ASSET_ID_RE, maxLen = 64) {
  const clean = assertSafeShortString(value, fieldName, maxLen);
  if (clean.includes("..") || clean.includes("/") || clean.includes("\\") || !rx.test(clean)) {
    throw new Error(`whitelist-egress: ${fieldName} failed strict identifier validation (blocked)`);
  }
  return clean;
}

function sanitizeStrictIsoTimestamp(value) {
  if (value === null || value === undefined || value === "") {
    return new Date().toISOString();
  }
  if (typeof value !== "string" || value.length > 32 || !STRICT_ISO_UTC_RE.test(value.trim())) {
    throw new Error("whitelist-egress: ksvxDoc.createdAt must be a strict ISO-8601 UTC timestamp (blocked)");
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) {
    throw new Error("whitelist-egress: ksvxDoc.createdAt is not a valid timestamp");
  }
  return new Date(ms).toISOString();
}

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
  if (rawResult.ksvxDoc !== null && rawResult.ksvxDoc !== undefined) {
    if (typeof rawResult.ksvxDoc !== "object" || Array.isArray(rawResult.ksvxDoc)) {
      strippedKeys.push("ksvxDoc");
    } else {
      collectExtraKeys(rawResult.ksvxDoc, ALLOWED_KSVX_TOP_KEYS, "ksvxDoc", strippedKeys);
      if (rawResult.ksvxDoc.meta && typeof rawResult.ksvxDoc.meta === "object" && !Array.isArray(rawResult.ksvxDoc.meta)) {
        collectExtraKeys(rawResult.ksvxDoc.meta, ALLOWED_KSVX_META_KEYS, "ksvxDoc.meta", strippedKeys);
      }
      if (Array.isArray(rawResult.ksvxDoc.cars)) {
        for (let i = 0; i < rawResult.ksvxDoc.cars.length; i += 1) {
          const car = rawResult.ksvxDoc.cars[i];
          collectExtraKeys(car, ALLOWED_KSVX_CAR_KEYS, `ksvxDoc.cars[${i}]`, strippedKeys);
          if (car && car.meta !== undefined && car.meta !== null) {
            if (typeof car.meta !== "object" || Array.isArray(car.meta)) {
              strippedKeys.push(`ksvxDoc.cars[${i}].meta`);
            } else {
              collectExtraKeys(car.meta, ALLOWED_KSVX_CAR_META_KEYS, `ksvxDoc.cars[${i}].meta`, strippedKeys);
            }
          }
          if (car && Array.isArray(car.debugPrimitives) && car.debugPrimitives.length > 0) {
            strippedKeys.push(`ksvxDoc.cars[${i}].debugPrimitives`);
          }
          if (car && car.frameEvents !== undefined) {
            if (!Array.isArray(car.frameEvents)) {
              strippedKeys.push(`ksvxDoc.cars[${i}].frameEvents`);
            } else {
              for (let sIdx = 0; sIdx < car.frameEvents.length; sIdx += 1) {
                const stepEvs = car.frameEvents[sIdx];
                if (!Array.isArray(stepEvs)) {
                  strippedKeys.push(`ksvxDoc.cars[${i}].frameEvents[${sIdx}]`);
                  break;
                }
                for (let eIdx = 0; eIdx < stepEvs.length; eIdx += 1) {
                  const ev = stepEvs[eIdx];
                  if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
                    strippedKeys.push(`ksvxDoc.cars[${i}].frameEvents[${sIdx}][${eIdx}]`);
                    break;
                  }
                  collectExtraKeys(
                    ev,
                    ALLOWED_KSVX_ACTION_EVENT_KEYS,
                    `ksvxDoc.cars[${i}].frameEvents[${sIdx}][${eIdx}]`,
                    strippedKeys
                  );
                }
              }
            }
          }
        }
      }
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
    const decisionStepDtMs = isValidArenaModelStepDtMs(row.decisionStepDtMs)
      ? Math.trunc(Number(row.decisionStepDtMs))
      : null;
    return {
      rank,
      racerId,
      teamId,
      slotIndex,
      finishTimeMs,
      dnf,
      lapsCompleted,
      distanceMeters,
      ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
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
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pktLen = view.getUint32(0, true);
  if (4 + pktLen !== bytes.byteLength) {
    throw new Error("whitelist-egress: ksvBytes contains trailing bytes past KSV packet envelope (blocked)");
  }
  let parsedKsv;
  try {
    parsedKsv = parseKsvFile(bytes);
  } catch (err) {
    throw new Error(`whitelist-egress: ksvBytes failed full KSV structural/Adler-32 check: ${err && err.message ? err.message : err}`);
  }
  if (
    parsedKsv &&
    parsedKsv.blob &&
    (parsedKsv.blob.length > 4 || parsedKsv.blob.some((b) => b !== 0))
  ) {
    throw new Error("whitelist-egress: ksvBytes contains non-zero or oversized header blob (blocked)");
  }
  return bytes;
}

/**
 * Strictly sanitize a `.ksvx` replay document for TEE/Judge egress (`X-108` M2):
 *   - Validates schema (`ksvx/v1.0`/`ksvx/v1.1`), finite 24-column tuples, and 7-bit `mask`
 *     via single-source `validateKsvxDoc`.
 *   - Strips all non-whitelisted keys, per-car `meta`, and forces `debugPrimitives = []`
 *     so model weights, hidden states, stack traces, or arbitrary text can NEVER exfiltrate.
 *   - Enforces strict identifier regexes (no `..` or path separators) and strict ISO-8601 UTC `createdAt`.
 *   - Preserves complete 7-bit `mask` uniformly across standard & confidential channels
 *     per `D-REKART-ARENA-REPLAY-ROUTE-A` user confirmation (2026-12-13).
 */
export function sanitizeKsvxEgressDoc(rawKsvx) {
  if (rawKsvx === null || rawKsvx === undefined) return null;
  if (typeof rawKsvx !== "object" || Array.isArray(rawKsvx)) {
    throw new Error("whitelist-egress: ksvxDoc must be an object or null");
  }
  const checked = validateKsvxDoc(rawKsvx);
  if (!checked.ok || !checked.normalized) {
    throw new Error(`whitelist-egress: ksvxDoc failed validation (${(checked.errors || []).join("; ")})`);
  }
  const doc = checked.normalized;
  const replayId = assertSafeIdentifier(doc.replayId, "ksvxDoc.replayId", SAFE_REPLAY_ID_RE, 120);
  const engineId = assertSafeIdentifier(doc.engineId, "ksvxDoc.engineId", SAFE_ASSET_ID_RE, 32);
  assertSupportedArenaEngineId(engineId);
  const trackId = assertSafeIdentifier(doc.trackId, "ksvxDoc.trackId", SAFE_ASSET_ID_RE, 64);
  const createdAt = sanitizeStrictIsoTimestamp(rawKsvx.createdAt);

  let engineSha256 = "";
  if (doc.engineSha256) {
    const cleanSha = String(doc.engineSha256).trim().toLowerCase();
    if (cleanSha.length !== MAX_SHA256_LEN || !HEX_64_RE.test(cleanSha)) {
      throw new Error("whitelist-egress: ksvxDoc.engineSha256 must be a 64-char lowercase hex SHA-256");
    }
    engineSha256 = cleanSha;
  }

  const cleanMeta = {};
  if (rawKsvx.meta && typeof rawKsvx.meta === "object" && !Array.isArray(rawKsvx.meta)) {
    if (typeof rawKsvx.meta.standingStart === "boolean") {
      cleanMeta.standingStart = rawKsvx.meta.standingStart;
    }
    if (Number.isFinite(Number(rawKsvx.meta.collisionEvents)) && Number(rawKsvx.meta.collisionEvents) >= 0) {
      cleanMeta.collisionEvents = Math.trunc(Number(rawKsvx.meta.collisionEvents));
    }
    if (Number.isFinite(Number(rawKsvx.meta.draftSteps)) && Number(rawKsvx.meta.draftSteps) >= 0) {
      cleanMeta.draftSteps = Math.trunc(Number(rawKsvx.meta.draftSteps));
    }
    if (typeof rawKsvx.meta.boardKey === "string" && rawKsvx.meta.boardKey.trim()) {
      cleanMeta.boardKey = assertSafeIdentifier(rawKsvx.meta.boardKey, "ksvxDoc.meta.boardKey", SAFE_ASSET_ID_RE, 64);
    }
    if (rawKsvx.meta.tasTag === "AI" || rawKsvx.meta.tasTag === "TAS") {
      cleanMeta.tasTag = rawKsvx.meta.tasTag;
    }
    if (typeof rawKsvx.meta.dualBoostAuto === "boolean") {
      cleanMeta.dualBoostAuto = rawKsvx.meta.dualBoostAuto;
    }
    if (
      typeof rawKsvx.meta.preGoSettleMs === "number" &&
      Number.isInteger(rawKsvx.meta.preGoSettleMs) &&
      rawKsvx.meta.preGoSettleMs >= 2000 &&
      rawKsvx.meta.preGoSettleMs <= 10_000
    ) {
      cleanMeta.preGoSettleMs = rawKsvx.meta.preGoSettleMs;
    }
    if (
      typeof rawKsvx.meta.sceneClockAtGoMs === "number" &&
      Number.isInteger(rawKsvx.meta.sceneClockAtGoMs) &&
      rawKsvx.meta.sceneClockAtGoMs >= 0 &&
      rawKsvx.meta.sceneClockAtGoMs <= 10_000
    ) {
      cleanMeta.sceneClockAtGoMs = rawKsvx.meta.sceneClockAtGoMs;
    }
  }

  const cleanCars = doc.cars.map((car, idx) => {
    const cleanCar = {
      carIndex: idx,
      label: assertSafeIdentifier(car.label || car.team || `car_${idx}`, `ksvxDoc.cars[${idx}].label`, SAFE_ASSET_ID_RE, 64),
      team: assertSafeIdentifier(car.team || car.label || `team_${idx}`, `ksvxDoc.cars[${idx}].team`, SAFE_ASSET_ID_RE, 64),
      kartId: assertSafeIdentifier(car.kartId || "demo_kart", `ksvxDoc.cars[${idx}].kartId`, SAFE_ASSET_ID_RE, 64),
      color: typeof car.color === "string" && /^#[0-9a-fA-F]{6}$/.test(car.color) ? car.color : "#3b82f6",
      finished: Boolean(car.finished),
      finishMs: car.finished && Number.isFinite(Number(car.finishMs)) ? Math.round(Number(car.finishMs)) : null,
      finalLap: Number.isFinite(Number(car.finalLap)) ? Math.max(0, Math.trunc(Number(car.finalLap))) : 0,
      finalLapProgress: Number.isFinite(Number(car.finalLapProgress))
        ? Math.max(0, Math.min(1, Number(car.finalLapProgress)))
        : 0,
      totalDistance: Number.isFinite(Number(car.totalDistance)) ? Number(car.totalDistance) : 0,
      maxSpeedKmh: Number.isFinite(Number(car.maxSpeedKmh)) ? Number(car.maxSpeedKmh) : 0,
      avgSpeedKmh: Number.isFinite(Number(car.avgSpeedKmh)) ? Number(car.avgSpeedKmh) : 0,
      frames: car.frames,
      debugPrimitives: [],
    };
    if (car.status === "finished" || car.status === "retired" || car.status === "dnf") {
      cleanCar.status = car.status;
    }
    if (Number.isInteger(car.rank) && car.rank >= 1 && car.rank <= 64) {
      cleanCar.rank = car.rank;
    }
    if (typeof car.driverId === "string" && car.driverId.trim()) {
      cleanCar.driverId = assertSafeIdentifier(car.driverId, `ksvxDoc.cars[${idx}].driverId`, SAFE_ASSET_ID_RE, 64);
    }
    if (
      car.driverSource === "kart-link" ||
      car.driverSource === "preference" ||
      car.driverSource === "team-hash" ||
      car.driverSource === "match-dedup"
    ) {
      cleanCar.driverSource = car.driverSource;
    }
    if (Number.isInteger(car.officialColorId) && car.officialColorId >= 0 && car.officialColorId <= 999) {
      cleanCar.officialColorId = car.officialColorId;
    }
    const cleanCarMeta = {};
    const carGaugeCap = Number(car.meta && car.meta.gaugeCap);
    if (Number.isFinite(carGaugeCap) && carGaugeCap >= 100 && carGaugeCap <= 100_000) {
      cleanCarMeta.gaugeCap = Math.round(carGaugeCap * 1000) / 1000;
    }
    if (
      Array.isArray(car.meta && car.meta.webVisualStates) &&
      car.meta.webVisualStates.length === car.frames.length
    ) {
      cleanCarMeta.webVisualStates = car.meta.webVisualStates.map(
        (w) => (Number(w) >>> 0) & 0xffff,
      );
    }
    if (Object.keys(cleanCarMeta).length > 0) {
      cleanCar.meta = cleanCarMeta;
    }
    if (Array.isArray(car.frameEvents)) {
      cleanCar.frameEvents = car.frameEvents.map((stepEvs) =>
        stepEvs.map((ev) => {
          const outEv = {
            action: Number(ev.action),
            down: Boolean(ev.down),
          };
          if (ev.timeMs !== undefined && ev.timeMs !== null) {
            outEv.timeMs = Number(ev.timeMs) >>> 0;
          }
          return outEv;
        })
      );
    }
    return cleanCar;
  });

  const cleanTransform =
    doc.transform && typeof doc.transform === "object"
      ? {
          centerX: Number(doc.transform.centerX) || 0,
          centerY: Number(doc.transform.centerY) || 0,
          groundZ: Number(doc.transform.groundZ) || 0,
          mirrorX: Boolean(doc.transform.mirrorX),
        }
      : null;

  return {
    schema: doc.schema,
    replayId,
    mode: doc.mode,
    source: "recorded",
    createdAt,
    engineId,
    engineSha256,
    trackId,
    laps: doc.laps,
    timingMode: doc.timingMode,
    stepDtMs: doc.stepDtMs,
    sampleRateHz: doc.sampleRateHz,
    durationMs: doc.durationMs,
    coordinateSpace: doc.coordinateSpace,
    coordinateFrame: doc.coordinateFrame,
    transform: cleanTransform,
    frameFields: doc.frameFields.slice(),
    cars: cleanCars,
    meta: cleanMeta,
  };
}

/**
 * Hardcoded TEE whitelist egress filter.
 *
 * Emits ONLY:
 *   `{ runId, engineId, engineSha256, leaderboardId, finishTimesMs, standings, ratingDeltas, ksvBytes, ksvxDoc, tasClassification }`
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
  const ksvxDoc = sanitizeKsvxEgressDoc(rawResult.ksvxDoc);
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
    ksvxDoc,
    tasClassification,
  };
}
