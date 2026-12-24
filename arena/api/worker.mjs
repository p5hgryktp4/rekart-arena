/*
 * ReKart Arena — Dual-Channel Submission Gateway (Cloudflare Worker)
 *
 * Production API at https://api.arena.rekart.racing
 *
 * Security invariants:
 *   1. ZERO decryption private keys (`sk_tee`) ever exist in this Worker or KV.
 *      This gateway holds ONLY public keys (`pkTeePem`) and forwards or signs
 *      attestation metadata; decryption occurs strictly inside attested AMD SEV-SNP RAM.
 *   2. Strict dual-channel privacy isolation (NEVER silently downgrades to plaintext):
 *      - `confidential` (default when legacy clients omit `privacyMode`): fail-closed
 *        ciphertext-only intake; rejects unencrypted payloads, ZIP magic (`PK\x03\x04`),
 *        invalid envelope schemas, mismatched measurements, or corrupted ciphertext SHA-256;
 *        queued into scheduled 24-hour SEV-SNP batches (once daily at `20:00 UTC+8`).
 *      - `standard` (explicit opt-in ONLY: requires `privacyMode: "standard"` AND
 *        `standardPrivacyAcknowledged: true`): accepts valid `.zip` (`PK\x03\x04`) over HTTPS
 *        for immediate standard-CPU evaluation under isolated `standard/` / `pkg_bin:` storage.
 *   3. Enforces per-team daily 100 compute-point quota on UTC+8 day boundaries
 *      (`single_tt=1`, `weekly_tt=2`, `classic_tt=5`, `hard_tt=5`, `popular_tt=5`, `all_tt=20`,
 *      `battle_single=5`, `battle_classic=5`, `battle_hard=5`, `battle_popular=5`).
 *   4. Retains battle model submissions long-term (until manual team purge or replacement)
 *      and supports one-click irreversible deletion (`DELETE /v1/submissions/:id`,
 *      `POST /v1/teams/:team/purge`) for both channels.
 *   5. Zero external npm dependencies; WebCrypto + Fetch APIs only (runs identically
 *      on Cloudflare Workers and Node.js 22+ tests).
 */

import { handleArenaApiRequest, handleArenaScheduledEvent } from "./src/router.mjs";

export { HIGHLIGHTS_SCHEMA, highlightsStorageKey } from "./record-events.mjs";
export {
  API_VERSION,
  BATTLE_BOARD_IDS,
  BATTLE_POOL_SCHEMA,
  BINARY_UPLOAD_INIT_SCHEMA,
  BOARD_COSTS,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  CONFIDENTIAL_BATCH_HOURS_UTC8,
  CONFIDENTIAL_BATCH_SCHEDULE,
  DAILY_COMPUTE_POINTS_LIMIT,
  DEFAULT_JUDGE_LEASE_MS,
  DEFAULT_REPLAY_LEASE_MS,
  DEFAULT_SINGLE_TT_TRACK,
  DEFAULT_SYNC_SINGLE_BOARDS,
  DISPOSABLE_EMAIL_DOMAINS,
  ENTRY_TYPES,
  HUMAN_SKILL_LEVELS,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  KV_BINARY_CHUNK_BYTES,
  LEADERBOARD_SCHEMA,
  LEGACY_TEE_ENVELOPE_SCHEMA,
  LEGACY_WEB_MIRRORED_CUTOFF_MS,
  MAX_ACTIVE_BATTLE_POOL,
  MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES,
  MAX_BLOB_REFS,
  MAX_BODY_BYTES,
  MAX_ENVELOPE_HEADER_BYTES,
  MAX_JSON_BODY_BYTES,
  MAX_JSON_CIPHERTEXT_BYTES,
  MAX_JUDGE_ATTEMPTS,
  MAX_JUDGE_LEASE_MS,
  MAX_JUDGE_QUEUE_LENGTH,
  MAX_PACKAGE_BYTES,
  MAX_REPLAY_FAILED_LOG,
  MAX_REPLAY_INDEX_ENTRIES,
  MAX_REPLAY_KSVX_GZIP_BYTES,
  MAX_REPLAY_KSV_BYTES,
  MAX_REPLAY_POSTER_BYTES,
  MAX_REPLAY_QUEUE_LENGTH,
  MAX_REPLAY_RENDER_ATTEMPTS,
  MAX_REPLAY_VIDEO_KV_BYTES,
  MAX_REPLAY_VIDEO_R2_BYTES,
  MAX_TEAMS_PER_OWNER,
  MAX_UPLOAD_INIT_BODY_BYTES,
  MIN_JUDGE_LEASE_MS,
  MIN_ZIP_BYTES,
  MULTIPART_AUTO_FULL_SHA256_MAX_BYTES,
  PORTAL_TO_API_BOARD,
  PRIVACY_MODES,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  QUEUE_TIER_CONFIDENTIAL,
  QUEUE_TIER_STANDARD,
  R2_MULTIPART_CHUNK_BYTES,
  R2_PRESIGNED_TTL_SECONDS,
  REPLAYS_SCHEMA,
  REPLAY_FAILED_KV_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_PENDING_DIRTY_KV_KEY,
  REPLAY_PENDING_PREFIX,
  REPLAY_RENDER_QUEUE_KV_KEY,
  REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES,
  REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES,
  REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES,
  RETENTION_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  SINGLE_SYNC_ELIGIBLE_BOARDS,
  SNP_REPORT_MIN_BYTES,
  SUPPORTED_TEE_PLATFORMS,
  TEAMS_REGISTRY_SCHEMA,
  TEAM_SLUG_RX,
  TEE_ATTESTATION_SCHEMA,
  TEE_ENVELOPE_SCHEMA,
  TEE_PLATFORM_AMD_SEV,
  TEE_PLATFORM_AMD_SEV_SNP,
  TEE_PLATFORM_INTEL_TDX,
  TIME_TRIAL_BOARD_IDS,
  TRACK_ID_RX,
  UPLOAD_REQUEST_SCHEMA,
  UPLOAD_SESSION_TTL_SECONDS,
  VALID_REPLAY_ID_RX,
  isBattleBoardsOpen,
  isConfidentialChannelOpen,
  isValidTeamSlug,
  normalizeBoardId,
  resolveSubmissionCoordinateFrame,
  resolveSyncSingleTracks,
} from "./src/config/constants.mjs";
export { verifyEnvelopeMeasurements } from "./src/domain/attestation.mjs";
export {
  canonicalizeEmail,
  isDisposableEmailDomain,
  mintSessionToken,
  mintTeamApiToken,
} from "./src/domain/auth-teams.mjs";
export {
  createR2PresignedPutUrl,
  createStreamingSha256,
} from "./src/lib/crypto.mjs";
export {
  computeNextConfidentialBatchUtc8,
  getUtc8DateKey,
} from "./src/lib/time-utc8.mjs";
export {
  handleArenaApiRequest,
  handleArenaScheduledEvent,
} from "./src/router.mjs";
export {
  KV_CLEANUP_CONFIRM_PHRASE,
  LEGACY_KV_CATEGORIES,
  classifyLegacyKvKey,
  cleanupLegacyKvKeys,
  migrateKvBlobsToR2,
} from "./src/storage/kv-cleanup.mjs";

export default {
  async fetch(request, env, ctx) {
    return handleArenaApiRequest(request, env, null, null, ctx);
  },
  async scheduled(_event, env, ctx) {
    const task = handleArenaScheduledEvent(env, null, null, ctx);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
