export const API_VERSION = "1.5.0";
export const JUDGE_QUEUE_STANDARD_KEY = "judge_queue:standard";
export const JUDGE_QUEUE_CONFIDENTIAL_KEY = "judge_queue:confidential";
export const CONFIDENTIAL_ACTIVE_ATTESTATION_KEY = "confidential:active_attestation";
export const LEADERBOARD_SCHEMA = "rekart-arena-leaderboard/v1";
export const BATTLE_POOL_SCHEMA = "rekart-arena-battle-pool/v1";
export const REPLAYS_SCHEMA = "rekart-arena-replays/v1";
export const REPLAY_INDEX_KV_KEY = "replays:index:v1";
export const REPLAY_RENDER_QUEUE_KV_KEY = "replay_render_queue:v1";
export const REPLAY_FAILED_KV_KEY = "replay_render_failed:v1";
export const REPLAY_PENDING_PREFIX = "replay_pending:";
export const REPLAY_PENDING_DIRTY_KV_KEY = "replay_pending_dirty:v1";
export const MAX_REPLAY_INDEX_ENTRIES = 500;
export const MAX_REPLAY_QUEUE_LENGTH = 500;
export const MAX_REPLAY_FAILED_LOG = 100;
export const DEFAULT_REPLAY_LEASE_MS = 10 * 60 * 1000;
export const MAX_REPLAY_RENDER_ATTEMPTS = 3;
export const MAX_REPLAY_KSVX_GZIP_BYTES = 4 * 1024 * 1024;
export const MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES = 16 * 1024 * 1024;
export const MAX_REPLAY_KSV_BYTES = 1 * 1024 * 1024;
export const MAX_REPLAY_POSTER_BYTES = 4 * 1024 * 1024;
export const MAX_REPLAY_HLS_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_REPLAY_VIDEO_R2_BYTES = 1024 * 1024 * 1024;
export const MAX_REPLAY_VIDEO_KV_BYTES = 20 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES = 16 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024;
export const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;
export const HLS_BUNDLE_ID_RX = /^[0-9a-f]{16}$/;
export const HLS_REL_PATH_RX =
  /^(?:master\.m3u8|(?:v1080p60|v720p60|v720p30|v1080p30|audio)\/(?:index\.m3u8|init\.mp4|seg_\d{4}\.m4s))$/;
export const HLS_VARIANT_NAMES = new Set(["primary", "chase"]);
export const MAX_BLOB_REFS = 32;
export const SINGLE_SYNC_ELIGIBLE_BOARDS = new Set(["weekly_tt", "classic_tt", "hard_tt"]);
export const D1_SINGLE_SYNC_ELIGIBLE_BOARDS = new Set([
  "weekly_tt",
  "classic_tt",
  "hard_tt",
  "popular_tt",
  "all_tt",
]);
export const DEFAULT_SYNC_SINGLE_BOARDS = new Set(["weekly_tt"]);
export const MAX_JUDGE_QUEUE_LENGTH = 500;
export const DEFAULT_JUDGE_LEASE_MS = 10 * 60 * 1000;
export const MIN_JUDGE_LEASE_MS = 60 * 1000;
export const MAX_JUDGE_LEASE_MS = 30 * 60 * 1000;
export const MAX_JUDGE_ATTEMPTS = 3;
export const PORTAL_TO_API_BOARD = Object.freeze({
  tt_single: "single_tt",
  tt_weekly_3: "weekly_tt",
  tt_classic_12: "classic_tt",
  tt_hard_19: "hard_tt",
  tt_popular: "popular_tt",
  tt_all_141: "all_tt",
  battle_single: "battle_single",
  battle_classic_12: "battle_classic",
  battle_hard_19: "battle_hard",
  battle_popular: "battle_popular",
});
export const TIME_TRIAL_BOARD_IDS = new Set([
  "single_tt",
  "weekly_tt",
  "classic_tt",
  "hard_tt",
  "popular_tt",
  "all_tt",
]);
export const PRIVACY_MODE_STANDARD = "standard";
export const PRIVACY_MODE_CONFIDENTIAL = "confidential";
export const PRIVACY_MODES = Object.freeze([PRIVACY_MODE_STANDARD, PRIVACY_MODE_CONFIDENTIAL]);
export const QUEUE_TIER_STANDARD = "standard_instant";
export const QUEUE_TIER_CONFIDENTIAL = "confidential_batch_24h";
export const CONFIDENTIAL_BATCH_HOURS_UTC8 = Object.freeze([20]);
export const CONFIDENTIAL_BATCH_SCHEDULE = Object.freeze({
  intervalHours: 24,
  timezone: "UTC+8",
  dailyRunsUtc8: Object.freeze(["20:00"]),
});
export const MIN_ZIP_BYTES = 22;
export const TEE_ATTESTATION_SCHEMA = "rekart-tee-attestation/v1";
export const TEE_ENVELOPE_SCHEMA = "rekart-tee-envelope/v1";
export const LEGACY_TEE_ENVELOPE_SCHEMA = "rekart-arena-tee-envelope/v1";
export const UPLOAD_REQUEST_SCHEMA = "rekart-arena-upload-request/v1";
export const BINARY_UPLOAD_INIT_SCHEMA = "rekart-arena-binary-upload-init/v1";
export const TEE_PLATFORM_AMD_SEV_SNP = "amd-sev-snp";
export const TEE_PLATFORM_INTEL_TDX = "intel-tdx";
export const TEE_PLATFORM_AMD_SEV = "amd-sev";
export const SUPPORTED_TEE_PLATFORMS = Object.freeze([
  TEE_PLATFORM_AMD_SEV_SNP,
  TEE_PLATFORM_INTEL_TDX,
  TEE_PLATFORM_AMD_SEV,
]);

export function mapConfidentialSpaceHwmodelToPlatform(hwmodel) {
  const clean = String(hwmodel || "").trim();
  if (clean === "GCP_INTEL_TDX") return TEE_PLATFORM_INTEL_TDX;
  if (clean === "GCP_AMD_SEV_SNP") return TEE_PLATFORM_AMD_SEV_SNP;
  if (clean === "GCP_AMD_SEV" || clean === "GCP_AMD_SEV_ES") return TEE_PLATFORM_AMD_SEV;
  return null;
}

export const DAILY_COMPUTE_POINTS_LIMIT = 100;
export const MAX_PACKAGE_BYTES = 67_108_864; // 64 MB (Route A)
export const MAX_JSON_CIPHERTEXT_BYTES = 4 * 1024 * 1024; // 4 MiB max on legacy JSON POST /v1/submissions (prevents 128 MB isolate OOM)
export const MAX_JSON_BODY_BYTES = 6 * 1024 * 1024; // 6 MiB max JSON envelope body (covers 4 MiB base64 + header)
export const MAX_BODY_BYTES = MAX_JSON_BODY_BYTES; // Backward-compatible export alias
export const MAX_UPLOAD_INIT_BODY_BYTES = 64 * 1024; // 64 KiB max binary upload init metadata JSON
export const MAX_ENVELOPE_HEADER_BYTES = 6144; // 6 KiB raw JSON cap -> <= 8 KiB base64 in X-Envelope-Header-Base64
export const SNP_REPORT_MIN_BYTES = 1184; // AMD SEV-SNP ATT_REPORT minimum binary length
export const SNP_REPORT_POLICY_OFFSET = 8;
export const SNP_REPORT_MEASUREMENT_OFFSET = 144;
export const SNP_REPORT_MEASUREMENT_LENGTH = 48;
export const KV_BINARY_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB raw binary per KV part (64 MiB = 8 parts; <= 37 KV subreqs on complete incl. judge enqueue, <= 40 on rollback, ~8-10 MiB peak RAM)
export const R2_MULTIPART_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB raw binary per R2 multipart part (>= 5 MiB S3 minimum)
export const UPLOAD_SESSION_TTL_SECONDS = 3600; // 1 hour to complete uncommitted binary upload
export const R2_PRESIGNED_TTL_SECONDS = 900; // 15 minutes for direct R2 presigned PUT URL
export const MULTIPART_AUTO_FULL_SHA256_MAX_BYTES = 16 * 1024 * 1024; // Stream-verify full multi-part SHA-256 automatically up to 16 MiB (or always when VERIFY_MULTIPART_FULL_SHA256=1)
export const RETENTION_TTL_SECONDS = 45 * 24 * 3600; // 45 days for TT submissions; battle models retained long-term until purge
export const MAX_ACTIVE_BATTLE_POOL = 32;
export const DEFAULT_SINGLE_TT_TRACK = "village_R01";
export const TRACK_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;

export const BOARD_COSTS = Object.freeze({
  single_tt: 1,
  weekly_tt: 2,
  classic_tt: 5,
  hard_tt: 5,
  popular_tt: 5,
  all_tt: 20,
  battle_single: 5,
  battle_classic: 5,
  battle_hard: 5,
  battle_popular: 5,
});

export const BATTLE_BOARD_IDS = new Set([
  "battle_single",
  "battle_classic",
  "battle_hard",
  "battle_popular",
]);

export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}
export const HEX_64_RX = /^[0-9a-f]{64}$/;
export const HEX_96_RX = /^[0-9a-f]{96}$/;
export const VALID_SUB_ID_RX = /^sub_[a-z0-9_-]{8,64}$/;
export const VALID_UPLOAD_ID_RX = /^upl_[a-z0-9_-]{8,64}$/;
export const TOKEN_PREFIX = "rekart_v1";
export const SESSION_TOKEN_PREFIX = "rekart_sess_v1";
export const OWNER_HASH_RX = /^[0-9a-f]{32}$/;
export const OAUTH_CODE_RX = /^[0-9a-f]{24,96}$/;
export const TEAMS_REGISTRY_SCHEMA = "rekart-arena-teams-registry/v1";
export const MAX_TEAMS_PER_OWNER = 3;
export const ENTRY_TYPES = Object.freeze(["model", "human"]);
export const HUMAN_SKILL_LEVELS = Object.freeze(["pro", "veteran", "enthusiast"]);
export const VALID_ENTRY_TYPE_SET = new Set(ENTRY_TYPES);
export const VALID_HUMAN_SKILL_SET = new Set(HUMAN_SKILL_LEVELS);
export const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
export const TEAM_API_TOKEN_TTL_SECONDS = 90 * 24 * 3600;
export const OAUTH_STATE_TTL_SECONDS = 600;
export const OAUTH_EXCHANGE_TTL_SECONDS = 120;
export const EMAIL_OTP_TTL_SECONDS = 600; // 10 minutes
export const EMAIL_OTP_COOLDOWN_SECONDS = 60;
export const EMAIL_OTP_MAX_ATTEMPTS = 5;
export const EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR = 5;
export const EMAIL_OTP_MAX_SENDS_PER_IP_HOUR = 15;
export const EMAIL_OTP_CODE_RX = /^\d{6}$/;
export const DEFAULT_EMAIL_FROM = "ReKart Arena <noreply@mail.rekart.racing>";
export const TEAMS_REGISTRY_KV_KEY = "registry:teams:v1";

// Block common disposable / throwaway mailbox domains to deter automated quota farming.
// Standard mainstream, regional (QQ/163/Naver/Kakao/etc.), university, and company domains are allowed.
export const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "10minutemail.org",
  "10minmail.com",
  "20minutemail.com",
  "burnermail.io",
  "crazymailing.com",
  "discard.email",
  "dispostable.com",
  "dropmail.me",
  "emailondeck.com",
  "fakeinbox.com",
  "fakemailgenerator.com",
  "getairmail.com",
  "getnada.com",
  "grr.la",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "inboxbear.com",
  "incognitomail.org",
  "jetable.org",
  "mailcatch.com",
  "maildrop.cc",
  "mailforspam.com",
  "mailinator.com",
  "mailinator.net",
  "mailinator.org",
  "mailnesia.com",
  "mailsac.com",
  "mailtemp.info",
  "mintemail.com",
  "minuteinbox.com",
  "mohmal.com",
  "moakt.com",
  "mytemp.email",
  "nada.email",
  "nada.ltd",
  "pokemail.net",
  "sharklasers.com",
  "spam4.me",
  "spambox.us",
  "spamgourmet.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempemail.net",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.de",
  "tempmail.net",
  "tempmailo.com",
  "tempr.email",
  "throwawaymail.com",
  "tmpmail.net",
  "tmpmail.org",
  "trashmail.com",
  "trashmail.de",
  "trashmail.me",
  "trashmail.net",
  "wegwerfmail.de",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
]);

/**
 * Resolve & fail-closed validate requested submission privacy channel.
 * Legacy clients omitting `privacyMode` are ALWAYS treated strictly as `confidential`
 * (never silently downgraded to plaintext). `standard` requires explicit boolean
 * `standardPrivacyAcknowledged === true`.
 */
export function resolveRequestPrivacyMode(body) {
  const raw = body ? body.privacyMode : undefined;
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, privacyMode: PRIVACY_MODE_CONFIDENTIAL, implicitLegacy: true };
  }
  if (raw === PRIVACY_MODE_CONFIDENTIAL) {
    return { ok: true, privacyMode: PRIVACY_MODE_CONFIDENTIAL, implicitLegacy: false };
  }
  if (raw === PRIVACY_MODE_STANDARD) {
    if (body.standardPrivacyAcknowledged !== true) {
      return {
        ok: false,
        status: 400,
        code: "STANDARD_PRIVACY_ACK_REQUIRED",
        error:
          'Standard (unencrypted) submission requires explicit boolean standardPrivacyAcknowledged: true confirmation',
      };
    }
    return { ok: true, privacyMode: PRIVACY_MODE_STANDARD, implicitLegacy: false };
  }
  return {
    ok: false,
    status: 400,
    code: "INVALID_PRIVACY_MODE",
    error: `Invalid privacyMode "${String(raw)}" (allowed: "${PRIVACY_MODE_STANDARD}", "${PRIVACY_MODE_CONFIDENTIAL}")`,
  };
}

export function isSingleSyncEligibleBoard(board, { d1Primary = false } = {}) {
  return d1Primary
    ? D1_SINGLE_SYNC_ELIGIBLE_BOARDS.has(board)
    : SINGLE_SYNC_ELIGIBLE_BOARDS.has(board);
}

export function resolveSyncSingleTracks(board, rawFlag, { d1Primary = false } = {}) {
  if (!isSingleSyncEligibleBoard(board, { d1Primary })) return false;
  if (rawFlag === true) return true;
  if (rawFlag === false) return false;
  return DEFAULT_SYNC_SINGLE_BOARDS.has(board);
}

export function isConfidentialChannelOpen(env = {}) {
  const enclaveMode = String(env.ENCLAVE_MODE || "gateway_prep").trim();
  if (enclaveMode !== "gateway_prep") return true;
  return String(env.ALLOW_PREP_CONFIDENTIAL || "").trim() === "1";
}

export function isBattleBoardsOpen(env = {}) {
  const phase = String(env.SEASON_PHASE || "phase0_prep").trim();
  if (phase === "phase1_live") return true;
  return String(env.ALLOW_PREP_BATTLE || "").trim() === "1";
}

export function normalizeBoardId(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  if (Object.prototype.hasOwnProperty.call(BOARD_COSTS, clean)) return clean;
  if (Object.prototype.hasOwnProperty.call(PORTAL_TO_API_BOARD, clean)) {
    return PORTAL_TO_API_BOARD[clean];
  }
  return null;
}

export const VALID_ENGINE_IDS_SET = new Set(["rekart_phys", "kartsim"]);
export const VALID_REPLAY_OVERLAY_STYLES = new Set(["client-replay-theater", "clean", "telemetry", "visor"]);
export const VALID_REPLAY_VIDEO_MODES = new Set([
  "auto",
  "chase_far",
  "chase_near",
  "trackside",
  "helicopter",
  "orbit",
  "wheel_apex",
  "wirecam",
]);

export const GITHUB_REPO_SLUG_RX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const DAILY_DISPATCH_SCHEDULES_UTC8 = Object.freeze([
  {
    id: "confidential",
    eventType: "daily_confidential_due",
    hourUtc8: 20,
    minuteUtc8: 0,
    windowMinutes: 30,
  },
  {
    id: "battle",
    eventType: "daily_battle_due",
    hourUtc8: 20,
    minuteUtc8: 5,
    windowMinutes: 30,
  },
]);
export const DAILY_DISPATCH_KV_TTL_SEC = 48 * 3600;

export const LEGACY_WEB_MIRRORED_CUTOFF_MS = Date.parse("2026-12-21T00:00:00+08:00");

/**
 * Resolve observation coordinate frame for a claimed judge job:
 *   1. Explicit `meta.coordinateFrame` ("native" | "web-mirrored")
 *   2. Native TAS submissions always evaluate in `"native"` (each `.ksvx` carries its own coordinateFrame)
 *   3. Legacy AI model submissions received before Stage 1 / 2026.12.3 cutoff (`2026-12-21T00:00:00+08:00`)
 *      default to `"web-mirrored"` so pre-2026.12.3 models remain runnable on the unified 2026.12.3 physics core
 *   4. All new submissions default to `"native"`
 * Note: An explicit `manifest.coordinateFrame` inside the submission ZIP always takes precedence over this job default.
 */
export function resolveSubmissionCoordinateFrame(meta) {
  if (meta && typeof meta.coordinateFrame === "string") {
    const clean = meta.coordinateFrame.trim().toLowerCase();
    if (clean === "native" || clean === "web-mirrored") return clean;
  }
  if (meta && meta.submissionKind === "tas") return "native";
  const receivedMs = meta && meta.receivedAt ? Date.parse(meta.receivedAt) : NaN;
  if (Number.isFinite(receivedMs) && receivedMs < LEGACY_WEB_MIRRORED_CUTOFF_MS) {
    return "web-mirrored";
  }
  return "native";
}

export function containsPlaintextLeakMarker(rawBody) {
  // Reject raw ZIP local file header or base64-encoded ZIP header inside non-ciphertext fields
  if (rawBody.includes("PK\x03\x04")) return "Raw ZIP plaintext magic detected";
  return null;
}
