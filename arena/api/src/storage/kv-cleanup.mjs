/*
 * ReKart Arena — Phase 3 Legacy KV -> R2 Binary Migrator & Fail-Safe Legacy KV Cleanup Engine
 *
 * Pure Web-standard ESM (ZERO `node:*` imports) so it runs identically inside:
 *   - Cloudflare Workers (`workerd`) via `/v1/admin/r2/migrate-kv-blobs` & `/v1/admin/kv/cleanup`
 *   - Node.js 22+ local verification suites & operator CLI (`scripts/kv-cleanup-cli.mjs`)
 */

import {
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  HEX_64_RX,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  PRIVACY_MODE_STANDARD,
  REPLAY_FAILED_KV_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_PENDING_DIRTY_KV_KEY,
  REPLAY_PENDING_PREFIX,
  REPLAY_RENDER_QUEUE_KV_KEY,
  TEAMS_REGISTRY_KV_KEY,
} from "../config/constants.mjs";
import { parseAndValidateEnvelopeHeader } from "../domain/attestation.mjs";
import {
  base64ToBytes,
  constantTimeHexEqual,
  sha256Hex,
} from "../lib/crypto.mjs";
import { kvReadJson } from "../lib/http.mjs";
import { getEphemeralLockD1, hydrateReplayMetaRowD1 } from "./d1-queries.mjs";
import {
  resolveD1Mode,
  updateReplayMediaColumnD1,
  upsertReplayMetaD1,
} from "./d1-repository.mjs";

export const KV_CLEANUP_CONFIRM_PHRASE = "PURGE_LEGACY_KV";

export const LEGACY_KV_CATEGORIES = Object.freeze([
  "ephemeral",
  "relational",
  "binary_blobs",
  "attestation",
]);

const EPHEMERAL_PREFIXES = Object.freeze([
  "otp:",
  "otp_cd:",
  "otp_eh:",
  "otp_ip:",
  "oauth_state:",
  "oauth_exchange:",
  "upload:",
  "upload_part:",
  "upload_bin:",
  "replay_mpu:",
  "daily_dispatch:",
]);

const RELATIONAL_EXACT_KEYS = new Set([
  TEAMS_REGISTRY_KV_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_RENDER_QUEUE_KV_KEY,
  REPLAY_FAILED_KV_KEY,
  REPLAY_PENDING_DIRTY_KV_KEY,
]);

const RELATIONAL_PREFIXES = Object.freeze([
  "quota:",
  "meta:",
  "team_subs:",
  "lb:",
  "lb_scored_tracks:",
  "battle_pool:",
  "blob_refs:",
  "replay_meta:",
  REPLAY_PENDING_PREFIX,
  "highlights:",
]);

const BINARY_BLOB_PREFIXES = Object.freeze([
  "pkg_bin:",
  "cipher_bin:",
  "cipher:",
  "cipher_hdr:",
  "replay_blob:",
]);

const REPLAY_ASSET_COLUMNS = Object.freeze([
  { kind: "ksvx", col: "ksvx_asset_json", field: "ksvxAsset", ext: "ksvx", ct: "application/vnd.rekart.ksvx+json; charset=utf-8", dispSuffix: "ksvx" },
  { kind: "ksv", col: "ksv_asset_json", field: "ksvAsset", ext: "ksv", ct: "application/octet-stream", dispSuffix: "ksv" },
  { kind: "video", col: "video_asset_json", field: "videoAsset", ext: "mp4", ct: "video/mp4", dispSuffix: null },
  { kind: "video_chase", col: "video_chase_asset_json", field: "videoChaseAsset", ext: "mp4", ct: "video/mp4", dispSuffix: null },
  { kind: "poster", col: "poster_asset_json", field: "posterAsset", ext: "jpg", ct: "image/jpeg", dispSuffix: null },
  { kind: "poster_webp", col: "poster_webp_asset_json", field: "posterWebpAsset", ext: "webp", ct: "image/webp", dispSuffix: null },
]);

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function concatUint8Arrays(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Categorize a KV key into one of:
 *   - `"ephemeral"`    (OTP, rate-limits, OAuth state/exchange, upload staging, Cron dedup locks)
 *   - `"relational"`   (teams, quotas, submission meta, judge queues, leaderboards, battle pools, replays, highlights)
 *   - `"binary_blobs"` (`pkg_bin:*`, `cipher_bin:*`, `cipher:*`, `cipher_hdr:*`, `replay_blob:*`)
 *   - `"attestation"`  (`confidential:active_attestation`)
 *   - `"unknown"`      (never auto-deleted)
 */
export function classifyLegacyKvKey(keyName) {
  const k = String(keyName || "");
  if (!k) return { category: "unknown", blobId: null, replayId: null };

  if (k === CONFIDENTIAL_ACTIVE_ATTESTATION_KEY) {
    return { category: "attestation", blobId: null, replayId: null };
  }

  for (const p of EPHEMERAL_PREFIXES) {
    if (k.startsWith(p)) {
      return { category: "ephemeral", blobId: null, replayId: null };
    }
  }

  if (RELATIONAL_EXACT_KEYS.has(k)) {
    return { category: "relational", blobId: null, replayId: null };
  }
  for (const p of RELATIONAL_PREFIXES) {
    if (k.startsWith(p)) {
      return { category: "relational", blobId: null, replayId: null };
    }
  }

  for (const p of BINARY_BLOB_PREFIXES) {
    if (k.startsWith(p)) {
      const rest = k.slice(p.length);
      if (p === "replay_blob:") {
        const idx = rest.lastIndexOf(":");
        const replayId = idx > 0 ? rest.slice(0, idx) : rest;
        return { category: "binary_blobs", blobId: null, replayId, kvKey: k };
      }
      if (p === "cipher_hdr:") {
        return { category: "binary_blobs", blobId: rest, replayId: null };
      }
      const idx = rest.lastIndexOf(":");
      const blobId = idx > 0 ? rest.slice(0, idx) : rest;
      return { category: "binary_blobs", blobId, replayId: null };
    }
  }

  return { category: "unknown", blobId: null, replayId: null };
}

async function listAllKvKeyNames(store, maxScan = 10_000) {
  if (!store || typeof store.list !== "function") {
    throw new Error("ARENA_STORE does not support list()");
  }
  const names = [];
  let cursor = undefined;
  let guard = 0;
  while (names.length < maxScan && guard < 100) {
    guard += 1;
    const pageLimit = Math.min(1000, maxScan - names.length);
    const res = await store.list(cursor ? { limit: pageLimit, cursor } : { limit: pageLimit });
    const keys = res && Array.isArray(res.keys) ? res.keys : [];
    for (const item of keys) {
      const n = typeof item === "string" ? item : item && item.name;
      if (typeof n === "string" && n) names.push(n);
    }
    if (!res || res.list_complete !== false || !res.cursor || keys.length === 0) {
      break;
    }
    cursor = res.cursor;
  }
  return names;
}

/**
 * Migrate legacy KV-backed submission packages (`pkg_bin:*`, `cipher_bin:*`, `cipher:*`) into `ARENA_R2`
 * and optional legacy KV-backed public replay assets (`replay_blob:*`) into `ARENA_MEDIA_R2`,
 * verifying SHA-256 digests end-to-end and atomically updating D1 `blobs`, `submissions`, and `replays`.
 */
export async function migrateKvBlobsToR2({
  db,
  store,
  r2Bucket,
  mediaR2 = null,
  limit = 25,
  dryRun = false,
  deleteKvSource = false,
  includeReplays = true,
  nowMs = Date.now(),
} = {}) {
  if (!db) {
    return { ok: false, status: 503, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is required" };
  }
  if (!store) {
    return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", error: "ARENA_STORE KV binding is required to read legacy blobs" };
  }
  if (!r2Bucket) {
    return { ok: false, status: 503, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 binding is required for submission blob migration" };
  }

  const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 25)));
  const pendingRowsRes = await db
    .prepare(
      `SELECT * FROM blobs
       WHERE storage_backend != 'r2'
       ORDER BY created_at_ms ASC, blob_id ASC
       LIMIT ?1;`
    )
    .bind(cap)
    .all();

  const migratedBlobs = [];
  const failedBlobs = [];
  let deletedKvKeysCount = 0;

  for (const blobRow of pendingRowsRes.results) {
    const blobId = String(blobRow.blob_id);
    const isStandard = blobRow.privacy_mode === PRIVACY_MODE_STANDARD || blobRow.payload_kind === "standard_zip";
    const backend = String(blobRow.storage_backend || "kv-binary");
    const targetR2Key = isStandard
      ? `standard/${blobId}/package.zip`
      : `cipher/${blobId}/payload.bin`;

    try {
      let rawBytes = null;
      let actualSha = "";
      let envelopeHeaderJson = blobRow.envelope_header_json ? String(blobRow.envelope_header_json) : null;
      const sourceKvKeys = [];

      if (backend === "kv-binary") {
        const partCount = Math.max(1, Number(blobRow.part_count) || 1);
        const binPrefix = isStandard ? "pkg_bin" : "cipher_bin";
        const partBuffers = [];
        let totalBytes = 0;
        for (let i = 0; i < partCount; i += 1) {
          const k = `${binPrefix}:${blobId}:${i}`;
          sourceKvKeys.push(k);
          const ab = await store.get(k, "arrayBuffer");
          if (!ab) {
            throw new Error(`Missing KV binary chunk ${k}`);
          }
          const u8 = new Uint8Array(ab);
          partBuffers.push(u8);
          totalBytes += u8.byteLength;
        }
        rawBytes = partBuffers.length === 1 ? partBuffers[0] : concatUint8Arrays(partBuffers, totalBytes);
        actualSha = await sha256Hex(rawBytes);
        if (!isStandard) {
          sourceKvKeys.push(`cipher_hdr:${blobId}`);
          if (!envelopeHeaderJson) {
            const kvHdr = await store.get(`cipher_hdr:${blobId}`);
            if (!kvHdr) {
              throw new Error(`Missing confidential envelope header cipher_hdr:${blobId}`);
            }
            envelopeHeaderJson = kvHdr;
          }
        }
      } else if (backend === "kv-json") {
        const chunkCount = Math.max(1, Number(blobRow.cipher_chunks) || 1);
        const textParts = [];
        for (let i = 0; i < chunkCount; i += 1) {
          const k = `cipher:${blobId}:${i}`;
          sourceKvKeys.push(k);
          const txt = await store.get(k);
          if (txt === null || txt === undefined) {
            throw new Error(`Missing KV JSON envelope chunk ${k}`);
          }
          textParts.push(txt);
        }
        const envObj = JSON.parse(textParts.join(""));
        const hdr = parseAndValidateEnvelopeHeader(envObj, { requireCipherBase64: true });
        if (!hdr.ok) {
          throw new Error(`Malformed KV JSON TEE envelope: ${hdr.error}`);
        }
        rawBytes = base64ToBytes(hdr.cipherB64);
        actualSha = await sha256Hex(rawBytes);
        if (!constantTimeHexEqual(actualSha, hdr.cipherShaClaim)) {
          throw new Error("KV JSON envelope ciphertext SHA-256 mismatch");
        }
        envelopeHeaderJson = JSON.stringify(hdr.canonicalHeader);
      } else {
        throw new Error(`Unsupported legacy storage_backend "${backend}"`);
      }

      const expectedSha = String(blobRow.sha256 || "").trim().toLowerCase();
      if (HEX_64_RX.test(expectedSha) && !constantTimeHexEqual(actualSha, expectedSha)) {
        throw new Error(`SHA-256 mismatch for ${blobId}: expected ${expectedSha}, got ${actualSha}`);
      }

      if (!dryRun) {
        await r2Bucket.put(targetR2Key, rawBytes, {
          httpMetadata: {
            contentType: isStandard ? "application/zip" : "application/octet-stream",
          },
          customMetadata: {
            blobId,
            migratedFrom: backend,
            sha256: actualSha,
          },
        });
        const head = typeof r2Bucket.head === "function" ? await r2Bucket.head(targetR2Key) : { size: rawBytes.byteLength };
        if (!head || Number(head.size) !== rawBytes.byteLength) {
          throw new Error(`R2 head verification failed for ${targetR2Key}`);
        }

        const refsRes = await db
          .prepare("SELECT submission_id, meta_json FROM submissions WHERE blob_id = ?1;")
          .bind(blobId)
          .all();

        const batchStmts = [
          db
            .prepare(
              `UPDATE blobs
               SET storage_backend = 'r2',
                   r2_key = ?1,
                   part_count = 1,
                   cipher_chunks = 1,
                   byte_length = ?2,
                   sha256 = ?3,
                   envelope_header_json = COALESCE(?4, envelope_header_json)
               WHERE blob_id = ?5;`
            )
            .bind(targetR2Key, rawBytes.byteLength, actualSha, envelopeHeaderJson, blobId),
        ];

        for (const subRow of refsRes.results) {
          const parsedMeta = safeJsonParse(subRow.meta_json, {}) || {};
          const nextMeta = {
            ...parsedMeta,
            storageBackend: "r2",
            r2Key: targetR2Key,
            partCount: 1,
          };
          delete nextMeta.cipherChunks;
          batchStmts.push(
            db
              .prepare("UPDATE submissions SET meta_json = ?1 WHERE submission_id = ?2;")
              .bind(JSON.stringify(nextMeta), String(subRow.submission_id))
          );
        }

        await db.batch(batchStmts);

        if (deleteKvSource) {
          for (const k of sourceKvKeys) {
            await store.delete(k);
            deletedKvKeysCount += 1;
          }
        }
      }

      migratedBlobs.push({
        blobId,
        fromBackend: backend,
        r2Key: targetR2Key,
        bytes: rawBytes.byteLength,
        sha256: actualSha,
      });
    } catch (err) {
      failedBlobs.push({
        blobId,
        fromBackend: backend,
        error: (err && err.message) || String(err),
      });
    }
  }

  // Optional: migrate legacy KV-backed public replay assets (`replay_blob:*`) into `ARENA_MEDIA_R2`
  const migratedReplayAssets = [];
  const failedReplayAssets = [];
  if (includeReplays && mediaR2) {
    const replayRowsRes = await db
      .prepare(
        `SELECT * FROM replays
         WHERE ksvx_asset_json LIKE '%"kv_replay"%'
            OR ksv_asset_json LIKE '%"kv_replay"%'
            OR video_asset_json LIKE '%"kv_replay"%'
            OR video_chase_asset_json LIKE '%"kv_replay"%'
            OR poster_asset_json LIKE '%"kv_replay"%'
            OR poster_webp_asset_json LIKE '%"kv_replay"%'
         ORDER BY updated_at_ms ASC
         LIMIT ?1;`
      )
      .bind(cap)
      .all();

    for (const rRow of replayRowsRes.results) {
      const replayId = String(rRow.replay_id);
      let replayTouched = false;
      for (const spec of REPLAY_ASSET_COLUMNS) {
        const asset = safeJsonParse(rRow[spec.col], null);
        if (!asset || asset.storageBackend !== "kv_replay" || !asset.kvKey) continue;
        try {
          const ab = await store.get(asset.kvKey, "arrayBuffer");
          if (!ab) {
            throw new Error(`Missing KV replay blob ${asset.kvKey}`);
          }
          const bytes = new Uint8Array(ab);
          const actualSha = await sha256Hex(bytes);
          const isGz = spec.kind === "ksvx" && (asset.gzipped || (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b));
          const ext = isGz ? "ksvx.gz" : spec.ext;
          const r2Key = `public/replays/${replayId}/${actualSha.slice(0, 16)}.${ext}`;
          const nextAsset = {
            ...asset,
            storageBackend: "media_r2",
            r2Key,
            kvKey: null,
            sha256: asset.sha256 || actualSha,
            bytes: bytes.byteLength,
            ...(isGz ? { gzipped: true } : {}),
          };

          if (!dryRun) {
            await mediaR2.put(r2Key, bytes, {
              httpMetadata: {
                contentType: spec.ct,
                cacheControl: "public, max-age=31536000, immutable",
                ...(isGz ? { contentEncoding: "gzip" } : {}),
                ...(spec.dispSuffix ? { contentDisposition: `attachment; filename="${replayId}.${spec.dispSuffix}"` } : {}),
              },
            });
            await updateReplayMediaColumnD1(db, replayId, spec.kind, nextAsset, nowMs);
            rRow[spec.col] = JSON.stringify(nextAsset);
            replayTouched = true;
            if (deleteKvSource) {
              await store.delete(asset.kvKey);
              deletedKvKeysCount += 1;
            }
          }

          migratedReplayAssets.push({
            replayId,
            kind: spec.kind,
            fromKvKey: asset.kvKey,
            r2Key,
            bytes: bytes.byteLength,
          });
        } catch (err) {
          failedReplayAssets.push({
            replayId,
            kind: spec.kind,
            kvKey: asset.kvKey,
            error: (err && err.message) || String(err),
          });
        }
      }

      if (replayTouched && !dryRun) {
        const hydrated = hydrateReplayMetaRowD1(rRow);
        if (hydrated) {
          await upsertReplayMetaD1(db, hydrated, {
            renderQueueState: rRow.render_queue_state || null,
            nowMs,
          });
        }
      }
    }
  }

  const remainingSubmissionBlobs =
    Number(
      await db.prepare("SELECT COUNT(*) AS cnt FROM blobs WHERE storage_backend != 'r2';").first("cnt")
    ) || 0;

  return {
    ok: failedBlobs.length === 0 && failedReplayAssets.length === 0,
    status: 200,
    dryRun: Boolean(dryRun),
    deleteKvSource: Boolean(deleteKvSource),
    migratedCount: migratedBlobs.length,
    migratedReplayAssetCount: migratedReplayAssets.length,
    failedCount: failedBlobs.length + failedReplayAssets.length,
    deletedKvKeysCount,
    remainingSubmissionBlobs,
    hasMore: remainingSubmissionBlobs > 0,
    migratedBlobs,
    migratedReplayAssets,
    failedBlobs,
    failedReplayAssets,
  };
}

/**
 * Audit (`dryRun: true`) or purge (`dryRun: false`) legacy KV keys once D1 (`D1_MODE = "d1_only"`)
 * and R2 (`ARENA_R2` + `ARENA_MEDIA_R2`) are primary.
 *
 * Fail-safe guards:
 *   1. `dryRun` defaults to `true` unless explicitly `dryRun === false`.
 *   2. Destructive runs (`dryRun === false`) require `confirm === "PURGE_LEGACY_KV"`.
 *   3. Destructive runs require `D1_MODE === "d1_only"` unless `force === true`.
 *   4. Unmigrated `binary_blobs` (`blobs.storage_backend != 'r2'` or `replays` still using `kv_replay`)
 *      and unmigrated `attestation` snapshots are NEVER deleted, preventing accidental data loss!
 */
export async function cleanupLegacyKvKeys({
  db,
  store,
  env = {},
  categories = LEGACY_KV_CATEGORIES,
  dryRun = true,
  confirm = "",
  force = false,
  limit = 250,
} = {}) {
  if (!db) {
    return { ok: false, status: 503, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is required to verify migration safety" };
  }
  if (!store || typeof store.list !== "function") {
    return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", error: "ARENA_STORE KV binding with list() support is required" };
  }

  const effectiveDryRun = dryRun !== false;
  const d1Mode = resolveD1Mode(env);
  const requestedSet = new Set(
    (Array.isArray(categories) && categories.length > 0 ? categories : LEGACY_KV_CATEGORIES)
      .map((c) => String(c || "").trim().toLowerCase())
      .filter((c) => LEGACY_KV_CATEGORIES.includes(c))
  );
  if (requestedSet.size === 0) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_CLEANUP_CATEGORIES",
      error: `Provide at least one valid category (${LEGACY_KV_CATEGORIES.join(", ")})`,
    };
  }

  if (!effectiveDryRun) {
    if (String(confirm || "") !== KV_CLEANUP_CONFIRM_PHRASE) {
      return {
        ok: false,
        status: 400,
        code: "CONFIRMATION_REQUIRED",
        error: `Destructive KV cleanup requires confirm="${KV_CLEANUP_CONFIRM_PHRASE}"`,
      };
    }
    if (d1Mode !== "d1_only" && force !== true) {
      return {
        ok: false,
        status: 409,
        code: "D1_ONLY_MODE_REQUIRED",
        d1Mode,
        error: `Refusing to purge KV while D1_MODE is "${d1Mode}" — switch D1_MODE to "d1_only" first (or pass force=true)`,
      };
    }
  }

  // Build fail-safe protection sets from live D1 tables so unmigrated blobs are NEVER deleted!
  const [unmigratedBlobsRes, kvReplayRowsRes, d1Attestation] = await Promise.all([
    db.prepare("SELECT blob_id FROM blobs WHERE storage_backend != 'r2';").all(),
    db
      .prepare(
        `SELECT replay_id, ksvx_asset_json, ksv_asset_json, video_asset_json,
                video_chase_asset_json, hls_asset_json, hls_chase_asset_json,
                poster_asset_json, poster_webp_asset_json
         FROM replays
         WHERE ksvx_asset_json LIKE '%"kv_replay"%'
            OR ksv_asset_json LIKE '%"kv_replay"%'
            OR video_asset_json LIKE '%"kv_replay"%'
            OR video_chase_asset_json LIKE '%"kv_replay"%'
            OR hls_asset_json LIKE '%"kv_replay"%'
            OR hls_chase_asset_json LIKE '%"kv_replay"%'
            OR poster_asset_json LIKE '%"kv_replay"%'
            OR poster_webp_asset_json LIKE '%"kv_replay"%';`
      )
      .all(),
    getEphemeralLockD1(db, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, 0),
  ]);

  const protectedBlobIds = new Set(unmigratedBlobsRes.results.map((r) => String(r.blob_id)));
  const protectedReplayKvKeys = new Set();
  const protectedReplayHlsPrefixes = [];
  for (const rRow of kvReplayRowsRes.results) {
    for (const spec of REPLAY_ASSET_COLUMNS) {
      const asset = safeJsonParse(rRow[spec.col], null);
      if (asset && asset.storageBackend === "kv_replay" && asset.kvKey) {
        protectedReplayKvKeys.add(String(asset.kvKey));
      }
    }
    for (const hlsCol of ["hls_asset_json", "hls_chase_asset_json"]) {
      const hlsAsset = safeJsonParse(rRow[hlsCol], null);
      if (hlsAsset && hlsAsset.storageBackend === "kv_replay") {
        if (hlsAsset.kvKey) protectedReplayKvKeys.add(String(hlsAsset.kvKey));
        if (hlsAsset.bundleId && rRow.replay_id) {
          const variant = hlsCol === "hls_chase_asset_json" ? "chase" : "primary";
          protectedReplayHlsPrefixes.push(`replay_blob:${rRow.replay_id}:hls:${variant}:${hlsAsset.bundleId}:`);
        }
      }
    }
  }
  const hasD1Attestation = Boolean(d1Attestation && d1Attestation.payload);

  const allKeyNames = await listAllKvKeyNames(store);
  const byCategory = {
    ephemeral: 0,
    relational: 0,
    binary_blobs: 0,
    attestation: 0,
    unknown: 0,
  };
  const eligibleKeys = [];
  const protectedKeys = [];
  const skippedUnknownKeys = [];

  for (const keyName of allKeyNames) {
    const info = classifyLegacyKvKey(keyName);
    byCategory[info.category] = (byCategory[info.category] || 0) + 1;

    if (info.category === "unknown") {
      skippedUnknownKeys.push(keyName);
      continue;
    }
    if (!requestedSet.has(info.category)) {
      continue;
    }

    if (info.category === "binary_blobs") {
      if (info.blobId && protectedBlobIds.has(info.blobId)) {
        protectedKeys.push({ key: keyName, reason: "blob_not_migrated_to_r2", blobId: info.blobId });
        continue;
      }
      if (
        info.kvKey &&
        (protectedReplayKvKeys.has(info.kvKey) ||
          protectedReplayHlsPrefixes.some((pfx) => info.kvKey.startsWith(pfx)))
      ) {
        protectedKeys.push({ key: keyName, reason: "replay_asset_not_migrated_to_media_r2", replayId: info.replayId });
        continue;
      }
    }

    if (info.category === "attestation" && !hasD1Attestation) {
      protectedKeys.push({ key: keyName, reason: "attestation_not_synced_to_d1" });
      continue;
    }

    eligibleKeys.push(keyName);
  }

  const batchCap = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 250)));
  const targetBatch = eligibleKeys.slice(0, batchCap);
  const deletedKeys = [];

  if (!effectiveDryRun) {
    for (const k of targetBatch) {
      await store.delete(k);
      deletedKeys.push(k);
    }
  }

  const remainingEligibleCount = effectiveDryRun
    ? eligibleKeys.length
    : Math.max(0, eligibleKeys.length - deletedKeys.length);

  return {
    ok: true,
    status: 200,
    dryRun: effectiveDryRun,
    d1Mode,
    categories: [...requestedSet],
    totalScannedKeys: allKeyNames.length,
    byCategory,
    eligibleCount: eligibleKeys.length,
    deletedCount: deletedKeys.length,
    remainingEligibleCount,
    protectedCount: protectedKeys.length,
    unknownCount: skippedUnknownKeys.length,
    hasMore: !effectiveDryRun && remainingEligibleCount > 0,
    sampleEligibleKeys: eligibleKeys.slice(0, 25),
    deletedKeys: deletedKeys.slice(0, 50),
    protectedKeys: protectedKeys.slice(0, 50),
    skippedUnknownKeys: skippedUnknownKeys.slice(0, 25),
  };
}
