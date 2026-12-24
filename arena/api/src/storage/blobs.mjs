import {
  KV_BINARY_CHUNK_BYTES,
  MAX_PACKAGE_BYTES,
  R2_MULTIPART_CHUNK_BYTES,
  RETENTION_TTL_SECONDS,
} from "../config/constants.mjs";
import { kvReadJson } from "../lib/http.mjs";
import {
  deleteUploadSessionD1,
  loadSubmissionMetaD1,
} from "./d1-queries.mjs";

export function resolveBinaryUploadCapabilities(env) {
  const r2Bucket = env.ARENA_R2 || null;
  const r2AccountId = String(env.R2_ACCOUNT_ID || "").trim();
  const r2AccessKeyId = String(env.R2_ACCESS_KEY_ID || "").trim();
  const r2SecretAccessKey = String(env.R2_SECRET_ACCESS_KEY || "").trim();
  const r2BucketName = String(env.R2_BUCKET_NAME || "").trim();
  const r2S3Endpoint = String(env.R2_S3_ENDPOINT || "").trim();

  if (r2Bucket && r2AccessKeyId && r2SecretAccessKey && r2BucketName && (r2AccountId || r2S3Endpoint)) {
    return {
      mode: "r2_presigned_put",
      r2Connected: true,
      chunkBytes: MAX_PACKAGE_BYTES,
      r2Config: {
        accountId: r2AccountId,
        accessKeyId: r2AccessKeyId,
        secretAccessKey: r2SecretAccessKey,
        bucketName: r2BucketName,
        s3Endpoint: r2S3Endpoint,
      },
    };
  }
  if (r2Bucket) {
    return {
      mode: "r2_multipart",
      r2Connected: true,
      chunkBytes: R2_MULTIPART_CHUNK_BYTES,
      r2Config: null,
    };
  }
  return {
    mode: "kv_binary",
    r2Connected: false,
    chunkBytes: KV_BINARY_CHUNK_BYTES,
    r2Config: null,
  };
}

export async function storeCiphertextEnvelope(store, submissionId, envelopeJson, { permanent = false } = {}) {
  if (!store) return 0;
  const putOpts = permanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
  await store.put(`cipher:${submissionId}:0`, envelopeJson, putOpts);
  return 1;
}

export async function cleanupUploadSession(
  store,
  r2Bucket,
  session,
  { deleteR2Object = false, skipStagingKeyDeletes = false, primaryDb = null } = {}
) {
  if (!session) return;
  // Never delete committed R2 objects if a concurrent /complete already finalized meta:${submissionId}
  const alreadyCommitted = primaryDb
    ? Boolean(session.submissionId && (await loadSubmissionMetaD1(primaryDb, session.submissionId)))
    : store && session.submissionId
      ? Boolean(await kvReadJson(store, `meta:${session.submissionId}`))
      : false;

  if (r2Bucket && !alreadyCommitted) {
    if (!deleteR2Object && session.uploadMode === "r2_multipart" && session.r2Key && session.r2UploadId) {
      try {
        const mpu = r2Bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId);
        await mpu.abort();
      } catch {
        // Ignore already-aborted/completed multipart
      }
    } else if (session.r2Key) {
      try {
        await r2Bucket.delete(session.r2Key);
      } catch {
        // Ignore missing R2 object
      }
    }
  }
  if (primaryDb && session.uploadId) {
    await deleteUploadSessionD1(primaryDb, session.uploadId);
  }
  if (store) {
    // Delete the session key FIRST so the upload cannot be replayed even if later ops abort.
    if (!primaryDb) {
      await store.delete(`upload:${session.uploadId}`);
    }
    if (!skipStagingKeyDeletes) {
      const partCount = Number(session.partCount) || 0;
      for (let i = 0; i < partCount; i += 1) {
        if (!primaryDb) {
          await store.delete(`upload_part:${session.uploadId}:${i}`);
        }
        if (session.uploadMode === "kv_binary") {
          await store.delete(`upload_bin:${session.uploadId}:${i}`);
        }
      }
    }
  }
}

export async function verifyBackingBlobExists(store, r2Bucket, meta) {
  const blobId = meta.blobId || meta.submissionId;
  if (meta.storageBackend === "r2") {
    if (!r2Bucket || !meta.r2Key) return { ok: false, status: 503, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 binding unavailable" };
    const head = await r2Bucket.head(meta.r2Key);
    if (!head) return { ok: false, status: 404, code: "SOURCE_BLOB_MISSING", error: "Source model payload object no longer exists in R2" };
    return { ok: true, blobId };
  }
  if (!store) {
    return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", error: "Legacy KV storage unavailable" };
  }
  if (meta.storageBackend === "kv-binary") {
    const binPrefix = meta.payloadKind === "standard_zip" ? "pkg_bin" : "cipher_bin";
    const c0 = await store.get(`${binPrefix}:${blobId}:0`, "arrayBuffer");
    if (!c0) return { ok: false, status: 404, code: "SOURCE_BLOB_MISSING", error: "Source model payload no longer exists (expired or deleted)" };
    return { ok: true, blobId };
  }
  const c0 = await store.get(`cipher:${blobId}:0`);
  if (!c0) return { ok: false, status: 404, code: "SOURCE_BLOB_MISSING", error: "Source ciphertext envelope no longer exists (expired or deleted)" };
  return { ok: true, blobId };
}

export function parseBlobRefsRecord(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    return { permanent: false, refs: raw.filter((id) => typeof id === "string" && id) };
  }
  if (typeof raw === "object" && Array.isArray(raw.refs)) {
    return {
      permanent: Boolean(raw.permanent),
      refs: raw.refs.filter((id) => typeof id === "string" && id),
    };
  }
  return null;
}

export async function refreshOrPromoteBlobRetention(store, meta, { makePermanent = false, alreadyPermanent = false } = {}) {
  if (!store) return;
  if (alreadyPermanent) return;
  const blobId = meta.blobId || meta.submissionId;
  const putOpts = makePermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };

  // Confidential R2 uploads still store their cryptographic decryption header in KV with TTL:
  // ALWAYS promote/refresh `cipher_hdr:<blobId>` even when ciphertext payload is in R2!
  if (meta.storageBackend === "r2") {
    if (meta.payloadKind !== "standard_zip") {
      const hdrRaw = await store.get(`cipher_hdr:${blobId}`);
      if (hdrRaw !== null) await store.put(`cipher_hdr:${blobId}`, hdrRaw, putOpts);
    }
    return;
  }

  if (meta.storageBackend === "kv-binary") {
    const parts = Math.max(1, Number(meta.partCount) || 1);
    const binPrefix = meta.payloadKind === "standard_zip" ? "pkg_bin" : "cipher_bin";
    for (let i = 0; i < parts; i += 1) {
      const buf = await store.get(`${binPrefix}:${blobId}:${i}`, "arrayBuffer");
      if (buf) await store.put(`${binPrefix}:${blobId}:${i}`, buf, putOpts);
    }
    if (meta.payloadKind !== "standard_zip") {
      const hdrRaw = await store.get(`cipher_hdr:${blobId}`);
      if (hdrRaw !== null) await store.put(`cipher_hdr:${blobId}`, hdrRaw, putOpts);
    }
    return;
  }

  const chunks = Math.max(1, Number(meta.cipherChunks) || 1);
  for (let i = 0; i < chunks; i += 1) {
    const chunkText = await store.get(`cipher:${blobId}:${i}`);
    if (chunkText !== null) await store.put(`cipher:${blobId}:${i}`, chunkText, putOpts);
  }
}

export function createKvMultiPartStream(store, blobId, partCount, initialChunk, binPrefix = "pkg_bin") {
  let pendingFirst = initialChunk;
  let nextPartIdx = 1;
  return new ReadableStream({
    start(controller) {
      if (pendingFirst) {
        const bytes = new Uint8Array(pendingFirst);
        pendingFirst = null;
        controller.enqueue(bytes);
      }
    },
    async pull(controller) {
      if (nextPartIdx >= partCount) {
        controller.close();
        return;
      }
      const idx = nextPartIdx;
      nextPartIdx += 1;
      const chunk = await store.get(`${binPrefix}:${blobId}:${idx}`, "arrayBuffer");
      if (!chunk) {
        controller.error(new Error(`Missing KV package chunk ${idx}`));
        return;
      }
      controller.enqueue(new Uint8Array(chunk));
    },
  });
}
