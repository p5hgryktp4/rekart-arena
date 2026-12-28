/*
 * ReKart Arena — Judge Replay Artifact Packing, Framing & Upload Helper (`X-108` M2).
 *
 * Single source of truth (`H7`) shared by:
 *   - `arena/judge/judge-runner-cli.mjs` (Standard channel, host + air-gapped Docker)
 *   - `arena/judge/judge-confidential-cli.mjs` (AMD SEV-SNP Confidential channel, RAM-only)
 *
 * Security invariants:
 *   1. Every `.ksvx` document passes through `sanitizeKsvxEgressDoc` (whitelist-egress.mjs)
 *      before compression AND again on the host side after container framing.
 *   2. Container replay frames NEVER transport untrusted binary `.ksv` blobs: on the host
 *      side `parseReplayArtifactFrame` deterministically reconstructs `.ksv` from the
 *      host-sanitized `.ksvx` document (eliminating binary/header exfiltration channels).
 *   3. Each track's decompressed `.ksvx` JSON is bounded independently
 *      (`MAX_REPLAY_KSVX_JSON_BYTES = 16 MiB` per track, `MAX_REPLAY_KSVX_GZIP_BYTES = 4 MiB`
 *      gzipped) and immediately re-compressed on the host so peak uncompressed host memory
 *      is strictly O(1 track) regardless of board track count (22-track `popular_tt` or
 *      141-track `all_tt`); `trackId`s are deduplicated and bound to the claimed job's
 *      official board track pool, and container stdout frames use a per-invocation nonce.
 *   4. Replay binaries NEVER enter the 256 KB result JSON frame (`MAX_RESULT_JSON_BYTES`).
 */

import crypto from "node:crypto";
import zlib from "node:zlib";

import {
  isKsvBytes,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import {
  buildGhostRecordFromFrames,
  exportRaceToKsv,
} from "./race-runner.mjs";
import { sanitizeKsvxEgressDoc } from "./whitelist-egress.mjs";

export const MAX_REPLAY_KSVX_GZIP_BYTES = 4 * 1024 * 1024; // 4 MiB gzipped per track (single-car TT)
export const MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES = 16 * 1024 * 1024; // 16 MiB gzipped per 8-car battle match
export const MAX_REPLAY_KSVX_JSON_BYTES = 16 * 1024 * 1024; // 16 MiB uncompressed per track (per-track gzip-bomb cap)
export const MAX_BATTLE_REPLAY_KSVX_JSON_BYTES = 96 * 1024 * 1024; // 96 MiB uncompressed per 8-car battle match
export const MAX_REPLAY_KSV_BYTES = 1 * 1024 * 1024; // 1 MiB raw .ksv per track
export const MAX_REPLAY_TRACKS_PER_SUBMISSION = 160;
export const MAX_REPLAY_FRAME_BYTES = 256 * 1024 * 1024; // 256 MiB bounded container artifact frame (covers 160 gzipped tracks)

export const DEFAULT_REPLAY_FRAME_START = "___REKART_JUDGE_REPLAYS_START___";
export const DEFAULT_REPLAY_FRAME_END = "___REKART_JUDGE_REPLAYS_END___";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function toUint8Array(val) {
  if (!val) return null;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  return null;
}

export function buildReplayFrameMarkers(nonce = "") {
  const clean = String(nonce || "").trim();
  if (!clean) {
    return {
      start: DEFAULT_REPLAY_FRAME_START,
      end: DEFAULT_REPLAY_FRAME_END,
    };
  }
  return {
    start: `___REKART_JUDGE_REPLAYS_START_${clean}___`,
    end: `___REKART_JUDGE_REPLAYS_END_${clean}___`,
  };
}

function assertStrictKsvBytes(rawKsv, trackId) {
  if (!isKsvBytes(rawKsv)) {
    throw new Error(`replay-artifacts: track "${trackId}" ksvBytes failed KSV header check`);
  }
  const view = new DataView(rawKsv.buffer, rawKsv.byteOffset, rawKsv.byteLength);
  if (4 + view.getUint32(0, true) !== rawKsv.byteLength) {
    throw new Error(`replay-artifacts: track "${trackId}" ksvBytes contains trailing bytes past KSV packet`);
  }
  const parsed = parseKsvFile(rawKsv);
  if (
    parsed &&
    parsed.blob &&
    (parsed.blob.length > 4 || parsed.blob.some((b) => b !== 0))
  ) {
    throw new Error(`replay-artifacts: track "${trackId}" ksvBytes contains non-zero or oversized header blob`);
  }
}

function reconstructKsvFromSanitizedKsvx(cleanDoc) {
  try {
    const car0 = Array.isArray(cleanDoc.cars) && cleanDoc.cars[0] ? cleanDoc.cars[0] : null;
    if (!car0 || !Array.isArray(car0.frames) || car0.frames.length < 2) return null;
    const frames = [];
    const masks = [];
    for (const row of car0.frames) {
      frames.push({
        timeMs: row[0],
        position: [row[1], row[2], row[3]],
        orientation: [row[4], row[5], row[6], row[7]],
        velocity: [row[8], row[9], row[10]],
        speedKmh: row[11],
        boostActive: Boolean(row[15]),
        miniBoostReady: Boolean(row[16]),
        exceedActive: Boolean(row[19]),
        drifting: Boolean(row[20]),
        grounded: Boolean(row[21]),
      });
      masks.push(row[12] | 0);
    }
    const ghostRec = buildGhostRecordFromFrames({
      trackId: cleanDoc.trackId,
      kartId: car0.kartId || "demo_kart",
      driverId: car0.driverId || "demo_driver",
      officialColorId: Number.isInteger(car0.officialColorId) ? car0.officialColorId : 1,
      physicsBackend: cleanDoc.engineId || "rekart_phys",
      frames,
      masks,
      stepDtMs: Number(cleanDoc.stepDtMs) || 16,
      riderName: car0.team || car0.label || "ReKart_AI",
      trackTransform: cleanDoc.transform || null,
      standingStart: typeof cleanDoc.meta?.standingStart === "boolean" ? cleanDoc.meta.standingStart : true,
    });
    const encoded = exportRaceToKsv([ghostRec], {
      trackId: cleanDoc.trackId,
      trackTransform: cleanDoc.transform || null,
      title: `ReKart Arena ${cleanDoc.replayId}`,
      description: `engine=${cleanDoc.engineId}`,
      playerNames: [car0.team || car0.label || "ReKart_AI"],
      ensureRekartPhysCompatible: true,
    });
    if (!encoded || !encoded.bytes || encoded.bytes.byteLength > MAX_REPLAY_KSV_BYTES) return null;
    return encoded.bytes;
  } catch {
    return null;
  }
}

function packValidatedSingleTrackReplay(cleanKsvx, finishTimeMsHint, rawKsvBytes, prebuiltJsonBuf = null) {
  const ksvxJsonBuf = prebuiltJsonBuf || Buffer.from(JSON.stringify(cleanKsvx), "utf8");
  if (ksvxJsonBuf.byteLength > MAX_REPLAY_KSVX_JSON_BYTES) {
    throw new Error(
      `replay-artifacts: track "${cleanKsvx.trackId}" .ksvx JSON (${ksvxJsonBuf.byteLength} B) exceeds ${MAX_REPLAY_KSVX_JSON_BYTES} B limit`
    );
  }
  const ksvxGzipBuf = zlib.gzipSync(ksvxJsonBuf, { level: 6 });
  if (ksvxGzipBuf.byteLength > MAX_REPLAY_KSVX_GZIP_BYTES) {
    throw new Error(
      `replay-artifacts: track "${cleanKsvx.trackId}" gzipped .ksvx (${ksvxGzipBuf.byteLength} B) exceeds ${MAX_REPLAY_KSVX_GZIP_BYTES} B limit`
    );
  }

  let ksvBuf = null;
  const rawKsv = toUint8Array(rawKsvBytes);
  if (rawKsv && rawKsv.byteLength > 0) {
    if (rawKsv.byteLength > MAX_REPLAY_KSV_BYTES) {
      throw new Error(
        `replay-artifacts: track "${cleanKsvx.trackId}" .ksv (${rawKsv.byteLength} B) exceeds ${MAX_REPLAY_KSV_BYTES} B limit`
      );
    }
    assertStrictKsvBytes(rawKsv, cleanKsvx.trackId);
    ksvBuf = Buffer.from(rawKsv);
  }

  const car0 = Array.isArray(cleanKsvx.cars) && cleanKsvx.cars[0] ? cleanKsvx.cars[0] : {};
  const finishTimeMs =
    Number.isFinite(Number(finishTimeMsHint)) && Number(finishTimeMsHint) > 0
      ? Math.round(Number(finishTimeMsHint))
      : (Number.isFinite(Number(car0.finishMs)) && Number(car0.finishMs) > 0
        ? Math.round(Number(car0.finishMs))
        : Math.round(Number(cleanKsvx.durationMs) || 0));

  return {
    trackId: cleanKsvx.trackId,
    engineId: cleanKsvx.engineId,
    engineSha256: cleanKsvx.engineSha256 || "",
    kartId: String(car0.kartId || "demo_kart"),
    laps: Number(cleanKsvx.laps) || 1,
    stepDtMs: Number(cleanKsvx.stepDtMs) || 16,
    durationMs: Math.round(Number(cleanKsvx.durationMs) || finishTimeMs),
    finishTimeMs,
    frameCount: Array.isArray(car0.frames) ? car0.frames.length : 0,
    ksvxSha256: sha256Hex(ksvxJsonBuf),
    ksvxGzipSha256: sha256Hex(ksvxGzipBuf),
    ksvxBytes: ksvxJsonBuf.byteLength,
    ksvxGzipBytes: ksvxGzipBuf.byteLength,
    ksvxGzipBase64: ksvxGzipBuf.toString("base64"),
    ...(ksvBuf
      ? {
          ksvSha256: sha256Hex(ksvBuf),
          ksvBytes: ksvBuf.byteLength,
          ksvBase64: ksvBuf.toString("base64"),
        }
      : {
          ksvSha256: null,
          ksvBytes: 0,
          ksvBase64: null,
        }),
  };
}

/**
 * Sanitize, compress, and hash a list of per-track winning TT replays
 * (`[{ trackId, finishTimeMs, ksvxDoc, ksvBytes }]`) into bounded uploadable artifacts.
 */
export function packJudgeTrackReplays(trackReplays = [], { maxTracks = MAX_REPLAY_TRACKS_PER_SUBMISSION } = {}) {
  if (!Array.isArray(trackReplays) || trackReplays.length === 0) {
    return [];
  }
  const packed = [];
  const seenTracks = new Set();
  const cap = Math.min(trackReplays.length, maxTracks);
  for (let i = 0; i < cap; i += 1) {
    const item = trackReplays[i];
    if (!item || !item.ksvxDoc) continue;

    // Fail-closed whitelist egress sanitization
    const cleanKsvx = sanitizeKsvxEgressDoc(item.ksvxDoc);
    if (!cleanKsvx || seenTracks.has(cleanKsvx.trackId)) continue;
    seenTracks.add(cleanKsvx.trackId);

    packed.push(packValidatedSingleTrackReplay(cleanKsvx, item.finishTimeMs, item.ksvBytes));
  }
  return packed;
}

/**
 * Serialize packed track replays into a bounded nonce-framed stdout block for air-gapped containers.
 * Strips raw `ksvBase64` (reconstructed deterministically on host from sanitized `.ksvx`);
 * every track is gzipped independently (~250-450 KB/track), so all 22 `popular_tt` / 141 `all_tt`
 * tracks fit well within `MAX_REPLAY_FRAME_BYTES` without cross-track truncation.
 */
export function formatReplayArtifactFrame(packedReplays = [], nonce = "") {
  if (!Array.isArray(packedReplays) || packedReplays.length === 0) return "";
  const markers = buildReplayFrameMarkers(nonce);
  const selected = [];
  let runningBytes = 128; // JSON envelope overhead
  let truncated = false;

  for (const item of packedReplays.slice(0, MAX_REPLAY_TRACKS_PER_SUBMISSION)) {
    if (!item || typeof item.ksvxGzipBase64 !== "string") continue;
    const wireItem = {
      trackId: item.trackId,
      finishTimeMs: item.finishTimeMs,
      ksvxGzipBase64: item.ksvxGzipBase64,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(wireItem), "utf8") + 2;
    if (runningBytes + itemBytes > MAX_REPLAY_FRAME_BYTES) {
      truncated = true;
      break;
    }
    selected.push(wireItem);
    runningBytes += itemBytes;
  }
  if (selected.length === 0) return "";

  const body = JSON.stringify({
    schema: "rekart-judge-replays-frame/v1",
    truncated,
    replays: selected,
  });
  return `\n${markers.start}\n${body}\n${markers.end}\n`;
}

/**
 * Parse and fail-closed re-validate packed track replays from container stdout on the host.
 * Security & memory guarantees:
 *   - Enforces per-track decompressed JSON cap (`MAX_REPLAY_KSVX_JSON_BYTES = 16 MiB`) and
 *     immediately re-compresses each track before moving to the next so peak uncompressed
 *     host memory stays O(1 track) across 22-track and 141-track boards.
 *   - Deduplicates `trackId`s and optionally binds them to `expectedTrackIds`.
 *   - Re-sanitizes every `.ksvx` via `sanitizeKsvxEgressDoc`.
 *   - NEVER accepts container-supplied `ksvBase64`; reconstructs `.ksv` deterministically on host.
 */
export function parseReplayArtifactFrame(stdoutStr, nonce = "", { expectedTrackIds = null } = {}) {
  if (typeof stdoutStr !== "string" || !stdoutStr) return [];
  const markers = buildReplayFrameMarkers(nonce);
  const startIdx = stdoutStr.lastIndexOf(markers.start);
  if (startIdx < 0) return [];
  const endIdx = stdoutStr.indexOf(markers.end, startIdx + markers.start.length);
  if (endIdx < 0) {
    throw new Error("replay-artifacts: truncated container replay artifact frame");
  }
  const body = stdoutStr.slice(startIdx + markers.start.length, endIdx).trim();
  if (Buffer.byteLength(body, "utf8") > MAX_REPLAY_FRAME_BYTES) {
    throw new Error("replay-artifacts: container replay frame exceeded size limit");
  }
  const parsed = JSON.parse(body);
  if (!parsed || parsed.schema !== "rekart-judge-replays-frame/v1" || !Array.isArray(parsed.replays)) {
    throw new Error("replay-artifacts: invalid container replay frame schema");
  }

  const allowedTracks =
    expectedTrackIds instanceof Set && expectedTrackIds.size > 0
      ? expectedTrackIds
      : Array.isArray(expectedTrackIds) && expectedTrackIds.length > 0
        ? new Set(expectedTrackIds.map(String))
        : null;

  const seenTracks = new Set();
  const packed = [];

  for (const rawItem of parsed.replays.slice(0, MAX_REPLAY_TRACKS_PER_SUBMISSION)) {
    if (!rawItem || typeof rawItem !== "object" || typeof rawItem.ksvxGzipBase64 !== "string") {
      throw new Error("replay-artifacts: missing ksvxGzipBase64 in container replay entry");
    }
    const gzBuf = Buffer.from(rawItem.ksvxGzipBase64, "base64");
    if (gzBuf.byteLength === 0 || gzBuf.byteLength > MAX_REPLAY_KSVX_GZIP_BYTES) {
      throw new Error("replay-artifacts: ksvxGzipBase64 size out of bounds");
    }
    const jsonBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: MAX_REPLAY_KSVX_JSON_BYTES });
    const rawDoc = JSON.parse(jsonBuf.toString("utf8"));
    const cleanDoc = sanitizeKsvxEgressDoc(rawDoc);

    if (seenTracks.has(cleanDoc.trackId)) {
      throw new Error(`replay-artifacts: duplicate trackId "${cleanDoc.trackId}" in container replay frame`);
    }
    if (allowedTracks && !allowedTracks.has(cleanDoc.trackId)) {
      throw new Error(`replay-artifacts: unexpected trackId "${cleanDoc.trackId}" outside claimed board track pool`);
    }
    seenTracks.add(cleanDoc.trackId);

    // Deterministically reconstruct `.ksv` on host from host-sanitized `.ksvx` (never trust raw container `.ksv`),
    // then immediately pack to compressed base64 so `jsonBuf` / `rawDoc` / `cleanDoc` can be GC'd per track.
    const hostKsvBytes = reconstructKsvFromSanitizedKsvx(cleanDoc);
    packed.push(
      packValidatedSingleTrackReplay(
        cleanDoc,
        Number(rawItem.finishTimeMs) || Number(cleanDoc.durationMs) || 0,
        hostKsvBytes
      )
    );
  }
  return packed;
}

/**
 * Upload packed track replays out-of-band to the gateway replay staging endpoint
 * (`POST /v1/judge/[confidential/]submissions/:id/replays`), returning compact
 * verified artifact summaries safe to include in the `< 256 KB` `/result` JSON.
 */
export async function uploadJudgeTrackReplays({
  baseUrl,
  replaysUrl,
  authHeaders,
  packedReplays = [],
  fetchImpl = globalThis.fetch,
  withRequestInit = (init) => init,
} = {}) {
  if (!replaysUrl || !Array.isArray(packedReplays) || packedReplays.length === 0) {
    return [];
  }
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const summaries = [];
  for (const item of packedReplays) {
    const res = await fetchImpl(
      `${base}${replaysUrl}`,
      withRequestInit({
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          trackId: item.trackId,
          engineId: item.engineId,
          engineSha256: item.engineSha256,
          kartId: item.kartId,
          laps: item.laps,
          stepDtMs: item.stepDtMs,
          durationMs: item.durationMs,
          finishTimeMs: item.finishTimeMs,
          frameCount: item.frameCount,
          ksvxSha256: item.ksvxSha256,
          ksvxGzipSha256: item.ksvxGzipSha256,
          ksvxBytes: item.ksvxBytes,
          ksvxGzipBytes: item.ksvxGzipBytes,
          ksvxGzipBase64: item.ksvxGzipBase64,
          ...(item.ksvBase64
            ? {
                ksvSha256: item.ksvSha256,
                ksvBytes: item.ksvBytes,
                ksvBase64: item.ksvBase64,
              }
            : {}),
        }),
      }),
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !body.ok) {
      throw new Error(
        `replay-artifacts: upload failed for track "${item.trackId}" (HTTP ${res.status}): ${JSON.stringify(body)}`
      );
    }
    summaries.push({
      replayId: String(body.replayId || ""),
      trackId: item.trackId,
      finishTimeMs: item.finishTimeMs,
      ksvxSha256: item.ksvxSha256,
      ksvxBytes: item.ksvxBytes,
      ksvxGzipBytes: item.ksvxGzipBytes,
      ksvSha256: item.ksvSha256 || null,
      ksvBytes: item.ksvBytes || 0,
    });
  }
  return summaries;
}

const VALID_BATTLE_MATCH_ID_RX = /^[A-Za-z0-9._-]{1,48}$/;

function pickBattleChampionCar(cars = []) {
  if (!Array.isArray(cars) || cars.length === 0) return {};
  const byRank = cars
    .filter((c) => c && Number.isInteger(c.rank) && c.rank >= 1)
    .sort((a, b) => a.rank - b.rank);
  if (byRank.length > 0) return byRank[0];
  const finished = cars
    .filter((c) => c && c.finished && Number.isFinite(Number(c.finishMs)) && Number(c.finishMs) > 0)
    .sort((a, b) => Number(a.finishMs) - Number(b.finishMs));
  if (finished.length > 0) return finished[0];
  return cars[0];
}

/**
 * Sanitize, compress, and hash multi-car daily battle match replays (`X-122`).
 * Fail-closed rejects any single-car or non-battle `.ksvx` document so TT
 * qualification artifacts can never masquerade as multi-car battle replays.
 */
export function packJudgeBattleReplays(battleMatches = [], { maxMatches = 64 } = {}) {
  if (!Array.isArray(battleMatches) || battleMatches.length === 0) {
    return [];
  }
  const packed = [];
  const seenKeys = new Set();
  const cap = Math.min(battleMatches.length, Math.max(1, Math.min(64, Math.trunc(Number(maxMatches) || 64))));
  for (let i = 0; i < cap; i += 1) {
    const item = battleMatches[i];
    if (!item || !item.ksvxDoc) continue;

    const cleanKsvx = sanitizeKsvxEgressDoc(item.ksvxDoc);
    if (!cleanKsvx) continue;
    if (cleanKsvx.mode !== "battle" || !Array.isArray(cleanKsvx.cars) || cleanKsvx.cars.length < 2) {
      throw new Error(
        `replay-artifacts: battle replay "${item.matchId || i}" must have mode="battle" and >= 2 cars (got mode="${cleanKsvx.mode}", cars=${Array.isArray(cleanKsvx.cars) ? cleanKsvx.cars.length : 0})`
      );
    }

    const matchId = String(item.matchId || `m${i + 1}`).trim();
    if (!VALID_BATTLE_MATCH_ID_RX.test(matchId) || matchId.includes("..")) {
      throw new Error(`replay-artifacts: invalid battle matchId "${matchId}"`);
    }
    const dedupeKey = `${matchId}:${cleanKsvx.trackId}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const ksvxJsonBuf = Buffer.from(JSON.stringify(cleanKsvx), "utf8");
    const ksvxGzipBuf = zlib.gzipSync(ksvxJsonBuf, { level: 6 });
    if (ksvxGzipBuf.byteLength > MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES) {
      throw new Error(
        `replay-artifacts: battle match "${matchId}" gzipped .ksvx (${ksvxGzipBuf.byteLength} B) exceeds ${MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES} B limit`
      );
    }

    let ksvBuf = null;
    const rawKsv = toUint8Array(item.ksvBytes);
    if (rawKsv && rawKsv.byteLength > 0) {
      if (rawKsv.byteLength > MAX_REPLAY_KSV_BYTES) {
        throw new Error(
          `replay-artifacts: battle match "${matchId}" .ksv (${rawKsv.byteLength} B) exceeds ${MAX_REPLAY_KSV_BYTES} B limit`
        );
      }
      assertStrictKsvBytes(rawKsv, cleanKsvx.trackId);
      ksvBuf = Buffer.from(rawKsv);
    }

    const championCar = pickBattleChampionCar(cleanKsvx.cars);
    const championTeam = String(
      item.championTeam || championCar.team || championCar.label || "battle-field"
    ).trim().slice(0, 64) || "battle-field";
    const participants = Array.isArray(item.participants) && item.participants.length > 0
      ? [...new Set(item.participants.map((p) => String(p || "").trim().slice(0, 64)).filter(Boolean))].slice(0, 8)
      : [...new Set(cleanKsvx.cars.map((c) => String((c && (c.team || c.label)) || "").trim().slice(0, 64)).filter(Boolean))].slice(0, 8);
    const finishTimeMs =
      Number.isFinite(Number(item.finishTimeMs)) && Number(item.finishTimeMs) > 0
        ? Math.round(Number(item.finishTimeMs))
        : (Number.isFinite(Number(championCar.finishMs)) && Number(championCar.finishMs) > 0
          ? Math.round(Number(championCar.finishMs))
          : Math.round(Number(cleanKsvx.durationMs) || 0));
    const roundNumber =
      Number.isInteger(Number(item.roundNumber)) && Number(item.roundNumber) >= 1
        ? Number(item.roundNumber)
        : null;

    packed.push({
      matchId,
      roundNumber,
      trackId: cleanKsvx.trackId,
      racerCount: cleanKsvx.cars.length,
      championTeam,
      participants,
      engineId: cleanKsvx.engineId,
      engineSha256: cleanKsvx.engineSha256 || "",
      kartId: String(championCar.kartId || "demo_kart"),
      laps: Number(cleanKsvx.laps) || 1,
      stepDtMs: Number(cleanKsvx.stepDtMs) || 16,
      durationMs: Math.round(Number(cleanKsvx.durationMs) || finishTimeMs),
      finishTimeMs,
      frameCount: Array.isArray(championCar.frames) ? championCar.frames.length : 0,
      ksvxSha256: sha256Hex(ksvxJsonBuf),
      ksvxGzipSha256: sha256Hex(ksvxGzipBuf),
      ksvxBytes: ksvxJsonBuf.byteLength,
      ksvxGzipBytes: ksvxGzipBuf.byteLength,
      ksvxGzipBase64: ksvxGzipBuf.toString("base64"),
      ...(ksvBuf
        ? {
            ksvSha256: sha256Hex(ksvBuf),
            ksvBytes: ksvBuf.byteLength,
            ksvBase64: ksvBuf.toString("base64"),
          }
        : {
            ksvSha256: null,
            ksvBytes: 0,
            ksvBase64: null,
          }),
    });
  }
  return packed;
}

/**
 * Upload packed multi-car battle replays out-of-band to the gateway battle replay staging
 * endpoint (`POST /v1/judge/[confidential/]battle-replays/:board`), returning compact
 * verified artifact summaries ready for `POST /v1/judge/[confidential/]battle-results/:board`.
 */
export async function uploadJudgeBattleReplays({
  baseUrl,
  battleReplaysUrl,
  batchId,
  authHeaders,
  packedReplays = [],
  fetchImpl = globalThis.fetch,
  withRequestInit = (init) => init,
} = {}) {
  if (!battleReplaysUrl || !batchId || !Array.isArray(packedReplays) || packedReplays.length === 0) {
    return [];
  }
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const summaries = [];
  for (const item of packedReplays) {
    const res = await fetchImpl(
      `${base}${battleReplaysUrl}`,
      withRequestInit({
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          batchId,
          matchId: item.matchId,
          ...(item.roundNumber !== null && item.roundNumber !== undefined ? { roundNumber: item.roundNumber } : {}),
          trackId: item.trackId,
          racerCount: item.racerCount,
          championTeam: item.championTeam,
          participants: item.participants,
          engineId: item.engineId,
          engineSha256: item.engineSha256,
          kartId: item.kartId,
          laps: item.laps,
          stepDtMs: item.stepDtMs,
          durationMs: item.durationMs,
          finishTimeMs: item.finishTimeMs,
          frameCount: item.frameCount,
          ksvxSha256: item.ksvxSha256,
          ksvxGzipSha256: item.ksvxGzipSha256,
          ksvxBytes: item.ksvxBytes,
          ksvxGzipBytes: item.ksvxGzipBytes,
          ksvxGzipBase64: item.ksvxGzipBase64,
          ...(item.ksvBase64
            ? {
                ksvSha256: item.ksvSha256,
                ksvBytes: item.ksvBytes,
                ksvBase64: item.ksvBase64,
              }
            : {}),
        }),
      }),
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !body.ok) {
      throw new Error(
        `replay-artifacts: battle upload failed for match "${item.matchId}" track "${item.trackId}" (HTTP ${res.status}): ${JSON.stringify(body)}`
      );
    }
    summaries.push({
      replayId: String(body.replayId || ""),
      matchId: item.matchId,
      ...(item.roundNumber !== null && item.roundNumber !== undefined ? { roundNumber: item.roundNumber } : {}),
      trackId: item.trackId,
      racerCount: item.racerCount,
      team: item.championTeam,
      kartId: item.kartId,
      finishTimeMs: item.finishTimeMs,
      ksvxSha256: item.ksvxSha256,
      ksvxBytes: item.ksvxBytes,
      ksvxGzipBytes: item.ksvxGzipBytes,
      ksvSha256: item.ksvSha256 || null,
      ksvBytes: item.ksvBytes || 0,
    });
  }
  return summaries;
}
