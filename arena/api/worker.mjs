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

import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../WebClient/public/play/arena-appearance.js";
import { assignLeaderboardTiers } from "../judge/tiers.mjs";
import {
  HIGHLIGHTS_SCHEMA,
  buildBattleEntryHighlight,
  buildDiscordTestPayload,
  buildHighlightsRssXml,
  detectBattleBoardHighlight,
  detectBoardHighlight,
  flushHighlightNotifications,
  highlightsStorageKey,
  isValidDiscordWebhookUrl,
  leaderboardEntryKey,
  listConfiguredNotificationChannels,
  loadPublicHighlights,
  mergeSubmissionHighlights,
  normalizeDecisionStepDtMs,
  recordHighlightEvent,
} from "./record-events.mjs";

export { HIGHLIGHTS_SCHEMA, highlightsStorageKey };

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
export const MAX_REPLAY_VIDEO_R2_BYTES = 1024 * 1024 * 1024;
export const MAX_REPLAY_VIDEO_KV_BYTES = 20 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES = 16 * 1024 * 1024;
export const REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024;
export const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;
export const MAX_BLOB_REFS = 32;
export const SINGLE_SYNC_ELIGIBLE_BOARDS = new Set(["weekly_tt", "classic_tt", "hard_tt"]);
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

function mapConfidentialSpaceHwmodelToPlatform(hwmodel) {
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
const SNP_REPORT_POLICY_OFFSET = 8;
const SNP_REPORT_MEASUREMENT_OFFSET = 144;
const SNP_REPORT_MEASUREMENT_LENGTH = 48;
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
const HEX_64_RX = /^[0-9a-f]{64}$/;
const HEX_96_RX = /^[0-9a-f]{96}$/;
const VALID_SUB_ID_RX = /^sub_[a-z0-9_-]{8,64}$/;
const VALID_UPLOAD_ID_RX = /^upl_[a-z0-9_-]{8,64}$/;
const TOKEN_PREFIX = "rekart_v1";
const SESSION_TOKEN_PREFIX = "rekart_sess_v1";
const OWNER_HASH_RX = /^[0-9a-f]{32}$/;
const OAUTH_CODE_RX = /^[0-9a-f]{24,96}$/;
export const TEAMS_REGISTRY_SCHEMA = "rekart-arena-teams-registry/v1";
export const MAX_TEAMS_PER_OWNER = 3;
export const ENTRY_TYPES = Object.freeze(["model", "human"]);
export const HUMAN_SKILL_LEVELS = Object.freeze(["pro", "veteran", "enthusiast"]);
const VALID_ENTRY_TYPE_SET = new Set(ENTRY_TYPES);
const VALID_HUMAN_SKILL_SET = new Set(HUMAN_SKILL_LEVELS);
export const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const TEAM_API_TOKEN_TTL_SECONDS = 90 * 24 * 3600;
const OAUTH_STATE_TTL_SECONDS = 600;
const OAUTH_EXCHANGE_TTL_SECONDS = 120;
const EMAIL_OTP_TTL_SECONDS = 600; // 10 minutes
const EMAIL_OTP_COOLDOWN_SECONDS = 60;
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR = 5;
const EMAIL_OTP_MAX_SENDS_PER_IP_HOUR = 15;
const EMAIL_OTP_CODE_RX = /^\d{6}$/;
const DEFAULT_EMAIL_FROM = "ReKart Arena <noreply@mail.rekart.racing>";
const TEAMS_REGISTRY_KV_KEY = "registry:teams:v1";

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

const textEncoder = new TextEncoder();

function constantTimeStrEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(String(message)));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Mint a stateless HMAC-SHA256 team Bearer token (`rekart_v1.<team>.<exp>.<sig>`).
 */
export async function mintTeamApiToken({ team, secret, expUnixSec }) {
  const trimmedTeam = String(team || "").trim();
  if (!isValidTeamSlug(trimmedTeam)) {
    throw new Error(`Invalid team slug for token: "${team}"`);
  }
  const cleanTeam = trimmedTeam.toLowerCase();
  if (!secret || String(secret).length < 16) {
    throw new Error("Token signing secret must be at least 16 characters");
  }
  const exp = Math.trunc(Number(expUnixSec));
  if (!Number.isFinite(exp) || exp <= 0) {
    throw new Error("expUnixSec must be a positive Unix timestamp");
  }
  const mac = await hmacSha256Hex(secret, `${TOKEN_PREFIX}:${cleanTeam}:${exp}`);
  return `${TOKEN_PREFIX}.${cleanTeam}.${exp}.${mac}`;
}

/**
 * Mint a short-lived stateless HMAC-SHA256 session token bound strictly to a
 * one-way anonymous `ownerHash` (contains ZERO GitHub username or user ID).
 */
export async function mintSessionToken({ ownerHash, secret, expUnixSec }) {
  const cleanHash = String(ownerHash || "").trim().toLowerCase();
  if (!OWNER_HASH_RX.test(cleanHash)) {
    throw new Error("Invalid ownerHash for session token");
  }
  if (!secret || String(secret).length < 16) {
    throw new Error("Session signing secret must be at least 16 characters");
  }
  const exp = Math.trunc(Number(expUnixSec));
  if (!Number.isFinite(exp) || exp <= 0) {
    throw new Error("expUnixSec must be a positive Unix timestamp");
  }
  const mac = await hmacSha256Hex(secret, `${SESSION_TOKEN_PREFIX}:${cleanHash}:${exp}`);
  return `${SESSION_TOKEN_PREFIX}.${cleanHash}.${exp}.${mac}`;
}

async function authenticateSessionRequest(req, env, nowMs) {
  const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
  if (!signingSecret) {
    return {
      ok: false,
      status: 503,
      code: "AUTH_NOT_CONFIGURED",
      error: "Gateway session signing secret is not configured",
    };
  }
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: "SESSION_REQUIRED",
      error: "Sign in via email code or GitHub first (missing Authorization Bearer session token)",
    };
  }
  const token = match[1];
  if (token.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    const parts = token.split(".");
    if (parts.length === 4) {
      const [, rawHash, expRaw, sigHex] = parts;
      const cleanHash = String(rawHash || "").toLowerCase();
      const exp = /^\d+$/.test(expRaw) ? Number(expRaw) : Number.NaN;
      if (OWNER_HASH_RX.test(cleanHash) && Number.isSafeInteger(exp) && HEX_64_RX.test(sigHex)) {
        const expected = await hmacSha256Hex(signingSecret, `${SESSION_TOKEN_PREFIX}:${cleanHash}:${exp}`);
        if (constantTimeHexEqual(sigHex, expected)) {
          const nowSec = Math.floor(nowMs / 1000);
          if (exp <= nowSec) {
            return {
              ok: false,
              status: 401,
              code: "SESSION_EXPIRED",
              error: "Session has expired — please sign in again",
            };
          }
          return { ok: true, ownerHash: cleanHash, expUnixSec: exp };
        }
      }
    }
  }
  return {
    ok: false,
    status: 401,
    code: "INVALID_SESSION",
    error: "Invalid session token — please sign in again",
  };
}

async function computeAnonymousOwnerHash(githubUserId, env) {
  const id = String(githubUserId || "").trim();
  if (!/^\d+$/.test(id)) {
    throw new Error("Invalid numeric GitHub user ID");
  }
  const pepper = String(env.OWNER_HASH_PEPPER || env.API_TOKEN_SIGNING_SECRET || "").trim();
  if (!pepper) {
    throw new Error("Missing OWNER_HASH_PEPPER / API_TOKEN_SIGNING_SECRET");
  }
  const digest = await hmacSha256Hex(pepper, `rekart-arena-owner/v1:${id}`);
  return digest.slice(0, 32);
}

const EMAIL_LOCAL_RX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const EMAIL_DOMAIN_RX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isDisposableEmailDomain(domain) {
  const clean = String(domain || "").trim().toLowerCase();
  if (!clean) return false;
  if (DISPOSABLE_EMAIL_DOMAINS.has(clean)) return true;
  const parts = clean.split(".");
  for (let i = 1; i < parts.length - 1; i += 1) {
    const parent = parts.slice(i).join(".");
    if (DISPOSABLE_EMAIL_DOMAINS.has(parent)) return true;
  }
  return false;
}

/**
 * Validate and normalize an email address for anonymous OTP hashing:
 *   - Rejects control chars, malformed addresses, and disposable domains
 *   - Maps `googlemail.com` -> `gmail.com`
 *   - Strips `+alias` subaddressing and Gmail local-part dots so trivial
 *     aliases map to the same anonymous `ownerHash`
 *   - Returns `{ ok, deliverEmail, canonicalEmail, domain }` (never persisted)
 */
export function canonicalizeEmail(rawEmail) {
  if (typeof rawEmail !== "string") {
    return { ok: false, code: "INVALID_EMAIL", error: "Please enter a valid email address" };
  }
  const trimmed = rawEmail.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n\t\0\s]/.test(trimmed)) {
    return { ok: false, code: "INVALID_EMAIL", error: "Please enter a valid email address" };
  }
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx !== trimmed.lastIndexOf("@")) {
    return { ok: false, code: "INVALID_EMAIL", error: "Please enter a valid email address" };
  }
  const rawLocal = trimmed.slice(0, atIdx);
  const rawDomain = trimmed.slice(atIdx + 1).toLowerCase();
  if (
    !EMAIL_LOCAL_RX.test(rawLocal) ||
    rawLocal.startsWith(".") ||
    rawLocal.endsWith(".") ||
    rawLocal.includes("..") ||
    !EMAIL_DOMAIN_RX.test(rawDomain)
  ) {
    return { ok: false, code: "INVALID_EMAIL", error: "Please enter a valid email address" };
  }

  const canonDomain = rawDomain === "googlemail.com" ? "gmail.com" : rawDomain;
  if (isDisposableEmailDomain(canonDomain)) {
    return {
      ok: false,
      code: "DISPOSABLE_EMAIL_REJECTED",
      error: "Disposable temporary email domains are not supported; please use a regular email address or GitHub login",
    };
  }

  let canonLocal = rawLocal.toLowerCase();
  const plusIdx = canonLocal.indexOf("+");
  if (plusIdx > 0) {
    canonLocal = canonLocal.slice(0, plusIdx);
  }
  if (canonDomain === "gmail.com") {
    canonLocal = canonLocal.replaceAll(".", "");
  }
  if (!canonLocal) {
    return { ok: false, code: "INVALID_EMAIL", error: "Please enter a valid email address" };
  }

  return {
    ok: true,
    deliverEmail: `${rawLocal}@${rawDomain}`,
    canonicalEmail: `${canonLocal}@${canonDomain}`,
    domain: canonDomain,
  };
}

async function computeAnonymousEmailOwnerHash(canonicalEmail, env) {
  const pepper = String(env.OWNER_HASH_PEPPER || env.API_TOKEN_SIGNING_SECRET || "").trim();
  if (!pepper) {
    throw new Error("Missing OWNER_HASH_PEPPER / API_TOKEN_SIGNING_SECRET");
  }
  const digest = await hmacSha256Hex(pepper, `rekart-arena-email-owner/v1:${canonicalEmail}`);
  return digest.slice(0, 32);
}

async function computeEmailOtpStorageKey(canonicalEmail, env) {
  const pepper = String(env.OWNER_HASH_PEPPER || env.API_TOKEN_SIGNING_SECRET || "").trim();
  const digest = await hmacSha256Hex(pepper, `rekart-arena-email-otp-key/v1:${canonicalEmail}`);
  return digest.slice(0, 32);
}

function generateSixDigitOtp() {
  const range = 1_000_000;
  const limit = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  let val = limit;
  while (val >= limit) {
    crypto.getRandomValues(buf);
    val = buf[0];
  }
  return String(val % range).padStart(6, "0");
}

function extractClientIp(req) {
  const cfIp = String(req.headers.get("CF-Connecting-IP") || "").trim();
  if (cfIp) return cfIp;
  const xff = String(req.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
  return xff || "unknown";
}

async function verifyTurnstileToken({ token, remoteIp, secretKey, fetchImpl }) {
  const cleanTok = String(token || "").trim();
  if (!cleanTok || cleanTok.length > 2048) {
    return {
      ok: false,
      status: 400,
      code: "TURNSTILE_REQUIRED",
      error: "Please complete the human verification widget before requesting a code",
    };
  }
  const form = new URLSearchParams();
  form.set("secret", secretKey);
  form.set("response", cleanTok);
  if (remoteIp && remoteIp !== "unknown") {
    form.set("remoteip", remoteIp);
  }
  try {
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.success !== true) {
      return {
        ok: false,
        status: 403,
        code: "TURNSTILE_FAILED",
        error: "Human verification failed or expired — please retry",
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      status: 502,
      code: "TURNSTILE_UNAVAILABLE",
      error: "Human verification service temporarily unavailable — please retry",
    };
  }
}

function buildOtpEmailContent(code, rawLocale) {
  const loc = String(rawLocale || "").toLowerCase().startsWith("ko")
    ? "ko"
    : String(rawLocale || "").toLowerCase().startsWith("en")
      ? "en"
      : "zh";
  if (loc === "en") {
    return {
      subject: `ReKart Arena Verification Code: ${code}`,
      text: [
        `Your ReKart Arena verification code is: ${code}`,
        "",
        "This code expires in 10 minutes and can only be used once.",
        "Privacy note: Your email address is never stored or displayed on ReKart Arena.",
        "If you did not request this code, you can safely ignore this email.",
      ].join("\n"),
      html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#050914;"><h2 style="margin:0 0 12px;font-size:20px;">ReKart Arena Verification Code</h2><p style="margin:0 0 16px;color:#2d3952;line-height:1.6;">Enter this 6-digit code to finish anonymous team registration:</p><div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:800;letter-spacing:8px;padding:16px 20px;background:#f6f8fc;border:1px solid #d5deee;border-radius:8px;text-align:center;color:#0044ff;">${code}</div><p style="margin:16px 0 0;font-size:13px;color:#647494;line-height:1.6;">Valid for 10 minutes (single-use). Your email is never stored or displayed on the website.</p></div>`,
    };
  }
  if (loc === "ko") {
    return {
      subject: `ReKart Arena 인증 코드: ${code}`,
      text: [
        `ReKart Arena 이메일 인증 코드: ${code}`,
        "",
        "이 코드는 10분간 유효하며 1회만 사용할 수 있습니다.",
        "개인정보 안내: 이메일 주소는 서버에 저장되거나 웹사이트에 공개되지 않습니다.",
        "본인이 요청하지 않았다면 이 메일을 무시하셔도 됩니다.",
      ].join("\n"),
      html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#050914;"><h2 style="margin:0 0 12px;font-size:20px;">ReKart Arena 인증 코드</h2><p style="margin:0 0 16px;color:#2d3952;line-height:1.6;">아래 6자리 인증 코드를 입력해 익명 참가 신청을 완료하세요:</p><div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:800;letter-spacing:8px;padding:16px 20px;background:#f6f8fc;border:1px solid #d5deee;border-radius:8px;text-align:center;color:#0044ff;">${code}</div><p style="margin:16px 0 0;font-size:13px;color:#647494;line-height:1.6;">10분간 1회 유효합니다. 이메일 주소는 저장되거나 공개되지 않습니다.</p></div>`,
    };
  }
  return {
    subject: `ReKart Arena 报名验证码：${code}`,
    text: [
      `你的 ReKart Arena 报名验证码为：${code}`,
      "",
      "验证码 10 分钟内单次有效。",
      "隐私说明：你的邮箱地址绝不会保存或公开展示在官网上。",
      "如非本人操作，请忽略此邮件。",
    ].join("\n"),
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#050914;"><h2 style="margin:0 0 12px;font-size:20px;">ReKart Arena 报名验证码</h2><p style="margin:0 0 16px;color:#2d3952;line-height:1.6;">输入下方 6 位验证码即可完成匿名报名：</p><div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:800;letter-spacing:8px;padding:16px 20px;background:#f6f8fc;border:1px solid #d5deee;border-radius:8px;text-align:center;color:#0044ff;">${code}</div><p style="margin:16px 0 0;font-size:13px;color:#647494;line-height:1.6;">10 分钟内单次有效。你的邮箱地址绝不会保存或展示在网站中。</p></div>`,
  };
}

async function sendOtpViaResend({ deliverEmail, code, locale, env, fetchImpl }) {
  const apiKey = String(env.RESEND_API_KEY || "").trim();
  const from = String(env.EMAIL_FROM || DEFAULT_EMAIL_FROM).trim() || DEFAULT_EMAIL_FROM;
  const content = buildOtpEmailContent(code, locale);
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [deliverEmail],
      subject: content.subject,
      text: content.text,
      html: content.html,
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = (json && (json.message || json.error || json.name)) || `Resend HTTP ${res.status}`;
    return { ok: false, error: String(detail) };
  }
  return { ok: true, id: (json && json.id) || null };
}

function resolveAllowedReturnUrl(rawReturnTo, env) {
  const portalBase = String(env.PORTAL_BASE_URL || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  let defaultUrl;
  try {
    defaultUrl = new URL(`${portalBase}/#/leaderboard`);
  } catch {
    defaultUrl = new URL("https://arena.rekart.racing/#/leaderboard");
  }
  if (!rawReturnTo) return defaultUrl;
  try {
    const parsed = new URL(String(rawReturnTo));
    const isPortalOrigin = parsed.origin === defaultUrl.origin;
    const isLoopback =
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (isPortalOrigin || isLoopback) {
      return parsed;
    }
  } catch {
    // fall back to default portal URL
  }
  return defaultUrl;
}

function buildPortalCallbackRedirect(returnUrl, queryParamName, queryParamValue) {
  const target = new URL(returnUrl.toString());
  const hash = target.hash || "#/leaderboard";
  target.hash = "";
  target.searchParams.delete("auth_code");
  target.searchParams.delete("auth_error");
  target.searchParams.set(queryParamName, queryParamValue);
  return `${target.toString()}${hash}`;
}

async function fetchGitHubOwnerHash(accessToken, env, fetchImpl) {
  const userRes = await fetchImpl("https://api.github.com/user", {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "rekart-arena-api",
    },
  });
  if (!userRes.ok) {
    throw new Error(`GitHub user lookup failed (HTTP ${userRes.status})`);
  }
  const ghUser = await userRes.json();
  if (!ghUser || typeof ghUser !== "object" || !ghUser.id) {
    throw new Error("GitHub user response missing numeric id");
  }
  // Immediately hash numeric user.id and discard login/email/token (zero PII stored)
  return computeAnonymousOwnerHash(ghUser.id, env);
}

function sanitizePublicTeam(rec) {
  const entryType = rec && rec.entryType === "human" ? "human" : "model";
  const out = {
    teamSlug: String((rec && rec.teamSlug) || ""),
    entryType,
    bio: String((rec && rec.bio) || ""),
    status: String((rec && rec.status) || "registered"),
    registeredAt: String((rec && rec.registeredAt) || ""),
    updatedAt: String((rec && rec.updatedAt) || (rec && rec.registeredAt) || ""),
  };
  if (entryType === "human" && rec && VALID_HUMAN_SKILL_SET.has(rec.skillLevel)) {
    out.skillLevel = rec.skillLevel;
  }
  if (rec && typeof rec.preferredDriverId === "string" && rec.preferredDriverId) {
    out.preferredDriverId = rec.preferredDriverId;
  }
  if (rec && Number.isInteger(rec.preferredColorId) && rec.preferredColorId >= 1) {
    out.preferredColorId = rec.preferredColorId;
  }
  return out;
}

async function loadTeamsRegistryKv(store, nowMs) {
  const existing = await kvReadJson(store, TEAMS_REGISTRY_KV_KEY);
  if (existing && typeof existing === "object" && Array.isArray(existing.teams)) {
    return existing;
  }
  return {
    schema: TEAMS_REGISTRY_SCHEMA,
    updatedAt: new Date(nowMs).toISOString(),
    rules: {
      uniqueTeamSlug: true,
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
    },
    teams: [],
  };
}

async function saveTeamsRegistryKv(store, registry) {
  if (!store) return;
  await store.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(registry));
}

async function authenticateBearerRequest(req, env, nowMs) {
  const adminToken = String(env.API_ADMIN_TOKEN || "").trim();
  const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
  if (!adminToken && !signingSecret) {
    return {
      ok: false,
      status: 503,
      code: "AUTH_NOT_CONFIGURED",
      error: "Gateway authentication secrets are not configured",
    };
  }

  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      error: "Missing Authorization: Bearer <token> header",
    };
  }
  const token = match[1];

  if (adminToken && constantTimeStrEqual(token, adminToken)) {
    return { ok: true, role: "admin", team: null };
  }

  if (signingSecret && token.startsWith(`${TOKEN_PREFIX}.`)) {
    const parts = token.split(".");
    if (parts.length >= 4) {
      const sigHex = parts[parts.length - 1];
      const expRaw = parts[parts.length - 2];
      const rawTeam = parts.slice(1, -2).join(".");
      const team = rawTeam.toLowerCase();
      const exp = /^\d+$/.test(expRaw) ? Number(expRaw) : Number.NaN;
      if (isValidTeamSlug(rawTeam) && rawTeam === team && Number.isSafeInteger(exp) && HEX_64_RX.test(sigHex)) {
        const expected = await hmacSha256Hex(signingSecret, `${TOKEN_PREFIX}:${team}:${exp}`);
        if (constantTimeHexEqual(sigHex, expected)) {
          const nowSec = Math.floor(nowMs / 1000);
          if (exp <= nowSec) {
            return {
              ok: false,
              status: 401,
              code: "TOKEN_EXPIRED",
              error: "Team Bearer token has expired",
            };
          }
          return { ok: true, role: "team", team };
        }
      }
    }
  }

  return {
    ok: false,
    status: 401,
    code: "INVALID_TOKEN",
    error: "Invalid Authorization Bearer token",
  };
}

async function authenticateBearerOrSessionRequest(req, env, store, nowMs) {
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (match && match[1].startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) return sess;
    if (!store) {
      return {
        ok: false,
        status: 503,
        code: "STORAGE_UNAVAILABLE",
        error: "Registry storage unavailable",
      };
    }
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const ownedTeams = new Set();
    for (const t of registry.teams) {
      if (t && t.seeded !== true && t.ownerHash === sess.ownerHash && t.teamSlug) {
        ownedTeams.add(String(t.teamSlug).toLowerCase());
      }
    }
    return { ok: true, role: "session", team: null, ownerHash: sess.ownerHash, ownedTeams };
  }
  return authenticateBearerRequest(req, env, nowMs);
}

function isAuthorizedForTeam(auth, targetTeam) {
  const cleanTeam = String(targetTeam || "").trim().toLowerCase();
  if (!auth || !auth.ok || !cleanTeam) return false;
  if (auth.role === "admin") return true;
  if (auth.role === "team") return auth.team === cleanTeam;
  if (auth.role === "session") return Boolean(auth.ownedTeams && auth.ownedTeams.has(cleanTeam));
  return false;
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Arena-Nonce, X-Chunk-Sha256",
    "Access-Control-Expose-Headers":
      "X-Package-Sha256, X-Envelope-Header-Base64, X-Ciphertext-Sha256, X-Storage-Backend, X-Submission-Id, X-Blob-Id",
    "Cache-Control": "no-store",
    ...extra,
  };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2) + "\n", {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    bin += String.fromCharCode(...arr.subarray(i, i + step));
  }
  return btoa(bin);
}

async function sha256Hex(input) {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

function hexToBytes(hex) {
  const clean = String(hex || "").trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hmacSha256Raw(keyBytes, message) {
  const rawKey = typeof keyBytes === "string" ? textEncoder.encode(keyBytes) : keyBytes;
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = typeof message === "string" ? textEncoder.encode(message) : message;
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(sig);
}

// Pure-JS FIPS 180-4 incremental SHA-256 (O(1) RAM, zero Node imports — fallback when crypto.DigestStream is absent)
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return new Uint8Array(chunk);
}

function safeDecodePathParam(raw) {
  try {
    return decodeURIComponent(String(raw || ""));
  } catch {
    return null;
  }
}

export function createStreamingSha256() {
  if (typeof crypto !== "undefined" && typeof crypto.DigestStream === "function") {
    const stream = new crypto.DigestStream("SHA-256");
    // Prevent unhandled rejection in workerd if stream is aborted before digest is awaited
    stream.digest.catch(() => {});
    const writer = stream.getWriter();
    let finalized = false;
    return {
      async update(chunk) {
        if (finalized) throw new Error("Streaming SHA-256 already finalized");
        if (!chunk) return;
        const view = toUint8Array(chunk);
        if (view.byteLength > 0) {
          await writer.write(view);
        }
      },
      async abort() {
        if (finalized) return;
        finalized = true;
        await writer.abort().catch(() => {});
      },
      async digestHex() {
        if (finalized) throw new Error("Streaming SHA-256 already finalized");
        finalized = true;
        await writer.close();
        const buf = await stream.digest;
        return bytesToHex(new Uint8Array(buf));
      },
    };
  }

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const block = new Uint8Array(64);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;
  let finalized = false;

  function compress(buf, off) {
    for (let i = 0; i < 16; i += 1) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const v0 = w[i - 15];
      const s0 = ((v0 >>> 7) | (v0 << 25)) ^ ((v0 >>> 18) | (v0 << 14)) ^ (v0 >>> 3);
      const v1 = w[i - 2];
      const s1 = ((v1 >>> 17) | (v1 << 15)) ^ ((v1 >>> 19) | (v1 << 13)) ^ (v1 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return {
    async update(chunk) {
      if (finalized) throw new Error("Streaming SHA-256 already finalized");
      if (!chunk) return;
      const data = toUint8Array(chunk);
      let off = 0;
      const len = data.byteLength;
      totalBytes += len;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, len);
        block.set(data.subarray(0, take), blockLen);
        blockLen += take;
        off += take;
        if (blockLen === 64) {
          compress(block, 0);
          blockLen = 0;
        }
      }
      while (off + 64 <= len) {
        compress(data, off);
        off += 64;
      }
      if (off < len) {
        block.set(data.subarray(off), 0);
        blockLen = len - off;
      }
    },
    async abort() {
      finalized = true;
    },
    async digestHex() {
      if (finalized) throw new Error("Streaming SHA-256 already finalized");
      finalized = true;
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        block.fill(0, blockLen, 64);
        compress(block, 0);
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);
      const bitLenHi = Math.floor(totalBytes / 0x20000000) >>> 0;
      const bitLenLo = (totalBytes * 8) >>> 0;
      const dv = new DataView(block.buffer, block.byteOffset, 64);
      dv.setUint32(56, bitLenHi, false);
      dv.setUint32(60, bitLenLo, false);
      compress(block, 0);
      const out = new Uint8Array(32);
      const odv = new DataView(out.buffer);
      odv.setUint32(0, h0, false);
      odv.setUint32(4, h1, false);
      odv.setUint32(8, h2, false);
      odv.setUint32(12, h3, false);
      odv.setUint32(16, h4, false);
      odv.setUint32(20, h5, false);
      odv.setUint32(24, h6, false);
      odv.setUint32(28, h7, false);
      return bytesToHex(out);
    },
  };
}

async function hashReadableStreamSha256Hex(readable) {
  if (typeof crypto !== "undefined" && typeof crypto.DigestStream === "function") {
    const digestStream = new crypto.DigestStream("SHA-256");
    digestStream.digest.catch(() => {});
    await readable.pipeTo(digestStream);
    return bytesToHex(new Uint8Array(await digestStream.digest));
  }
  const hasher = createStreamingSha256();
  const reader = readable.getReader();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) await hasher.update(value);
    }
    completed = true;
    return await hasher.digestHex();
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
      await hasher.abort().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3PathSegments(keyPath) {
  return String(keyPath || "")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => rfc3986Encode(seg))
    .join("/");
}

/**
 * Pure WebCrypto AWS Signature Version 4 presigned PUT URL signer for Cloudflare R2 S3 API.
 * Signs `content-length`, `content-type`, `host`, and `x-amz-checksum-sha256` (so R2 enforces
 * exact byte length <= 64 MiB and exact ciphertext SHA-256 during ingress with ZERO Worker RAM/CPU).
 */
export async function createR2PresignedPutUrl({
  accountId,
  bucketName,
  objectKey,
  accessKeyId,
  secretAccessKey,
  contentLength,
  sha256HexDigest,
  contentType = "application/octet-stream",
  expiresSec = R2_PRESIGNED_TTL_SECONDS,
  nowMs = Date.now(),
  s3Endpoint = "",
}) {
  const cleanAccount = String(accountId || "").trim();
  const cleanEndpoint = String(s3Endpoint || "").trim().replace(/\/+$/, "");
  const cleanBucket = String(bucketName || "").trim();
  const cleanKey = String(objectKey || "").replace(/^\/+/, "");
  const cleanAccess = String(accessKeyId || "").trim();
  const cleanSecret = String(secretAccessKey || "").trim();
  const cleanSha = String(sha256HexDigest || "").trim().toLowerCase();
  const exactLen = typeof contentLength === "number" ? contentLength : Number.NaN;
  if (
    (!cleanAccount && !cleanEndpoint) ||
    !cleanBucket ||
    !cleanKey ||
    !cleanAccess ||
    !cleanSecret ||
    !HEX_64_RX.test(cleanSha) ||
    !Number.isSafeInteger(exactLen) ||
    exactLen <= 0 ||
    exactLen > MAX_PACKAGE_BYTES
  ) {
    throw new Error("Invalid parameters for R2 presigned PUT URL");
  }
  const rawExp = Number(expiresSec);
  const clampedExpiresSec = Number.isFinite(rawExp)
    ? Math.max(60, Math.min(3600, Math.trunc(rawExp)))
    : R2_PRESIGNED_TTL_SECONDS;

  const endpointRaw = cleanEndpoint || `https://${cleanAccount}.r2.cloudflarestorage.com`;
  const parsedOrigin = new URL(endpointRaw);
  const host = parsedOrigin.host;
  const canonicalUri = `/${encodeS3PathSegments(cleanBucket)}/${encodeS3PathSegments(cleanKey)}`;
  const sha256B64 = bytesToBase64(hexToBytes(cleanSha));

  const d = new Date(nowMs);
  const dateStamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(
    d.getUTCDate()
  ).padStart(2, "0")}`;
  const amzDate = `${dateStamp}T${String(d.getUTCHours()).padStart(2, "0")}${String(
    d.getUTCMinutes()
  ).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}Z`;
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeaders = "content-length;content-type;host;x-amz-checksum-sha256";

  const queryPairs = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cleanAccess}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(clampedExpiresSec)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join("&");

  const canonicalHeaders =
    `content-length:${exactLen}\n` +
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-checksum-sha256:${sha256B64}\n`;

  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256Raw(`AWS4${cleanSecret}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, "aws4_request");
  const sigHex = bytesToHex(await hmacSha256Raw(kSigning, stringToSign));

  return {
    putUrl: `${parsedOrigin.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sigHex}`,
    putHeaders: {
      "Content-Type": contentType,
      "Content-Length": String(exactLen),
      "x-amz-checksum-sha256": sha256B64,
    },
    expiresAt: new Date(nowMs + clampedExpiresSec * 1000).toISOString(),
    amzDate,
    signedHeaders,
  };
}

function resolveBinaryUploadCapabilities(env) {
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

function isRawZipMagicBytes(bytes) {
  return (
    bytes &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/**
 * Whitelist ONLY canonical cryptographic fields when persisting `cipher_hdr:<id>`
 * and enforce `<= MAX_ENVELOPE_HEADER_BYTES` (6144 bytes raw JSON -> <= 8192 bytes base64)
 * so attacker-controlled metadata cannot blow HTTP response header limits.
 */
function canonicalizeEnvelopeHeader(envelope) {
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
function parseAndValidateEnvelopeHeader(envelope, { requireCipherBase64 = false, forbidCipherBase64 = false } = {}) {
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

function randomHex(byteLen = 16) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function getUtc8DateKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Compute the next scheduled 24-hour confidential SEV-SNP batch timestamp in UTC+8
 * (once daily at `20:00` UTC+8; strict `>` so an exact `20:00` boundary timestamp
 * advances to the next day's `20:00` window).
 */
export function computeNextConfidentialBatchUtc8(nowMs = Date.now()) {
  const baseMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const offsetMs = 8 * 3600 * 1000;
  const shiftedMs = baseMs + offsetMs;
  const shifted = new Date(shiftedMs);
  const y = shifted.getUTCFullYear();
  const mo = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  let targetShiftedMs = null;
  for (const hr of CONFIDENTIAL_BATCH_HOURS_UTC8) {
    const cand = Date.UTC(y, mo, d, hr, 0, 0, 0);
    if (cand > shiftedMs) {
      targetShiftedMs = cand;
      break;
    }
  }
  if (targetShiftedMs === null) {
    targetShiftedMs = Date.UTC(y, mo, d + 1, CONFIDENTIAL_BATCH_HOURS_UTC8[0], 0, 0, 0);
  }
  const t = new Date(targetShiftedMs);
  const ty = t.getUTCFullYear();
  const tm = String(t.getUTCMonth() + 1).padStart(2, "0");
  const td = String(t.getUTCDate()).padStart(2, "0");
  const th = String(t.getUTCHours()).padStart(2, "0");
  return `${ty}-${tm}-${td}T${th}:00:00+08:00`;
}

/**
 * Resolve & fail-closed validate requested submission privacy channel.
 * Legacy clients omitting `privacyMode` are ALWAYS treated strictly as `confidential`
 * (never silently downgraded to plaintext). `standard` requires explicit boolean
 * `standardPrivacyAcknowledged === true`.
 */
function resolveRequestPrivacyMode(body) {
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

function normalizePem(raw) {
  return String(raw || "").replace(/\\n/g, "\n").trim();
}

function constantTimeHexEqual(a, b) {
  const sa = String(a || "").trim().toLowerCase();
  const sb = String(b || "").trim().toLowerCase();
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function canonicalAttestationPayloadString(fields) {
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

async function signEd25519(pkcs8Base64, payloadUtf8) {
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

function extractClientNonce(req, url) {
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

async function buildSignedAttestation(env, nonce, nowMs = Date.now()) {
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

async function validateRsaSpkiPem(rawPem) {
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

async function loadActiveConfidentialAttestation(store) {
  if (!store) return null;
  const raw = await kvReadJson(store, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY);
  if (!raw || typeof raw !== "object") return null;
  if (!SUPPORTED_TEE_PLATFORMS.includes(raw.platform)) return null;
  if (!HEX_64_RX.test(String(raw.measurementSha256 || "").trim().toLowerCase())) return null;
  const pem = normalizePem(raw.publicKeyPem);
  if (!pem.includes("-----BEGIN PUBLIC KEY-----")) return null;
  if (raw.policyFlags && raw.policyFlags.debugDisabled !== true) return null;
  return raw;
}

async function resolveActiveConfidentialSnapshot(store, env, enclaveMode) {
  const allowLiveKv =
    enclaveMode === "sev_snp_live" || String(env.ALLOW_PREP_CONFIDENTIAL || "").trim() === "1";
  if (!allowLiveKv || !store) return null;
  return loadActiveConfidentialAttestation(store);
}

function parseRawSnpReportBytes(repBytes) {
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

function base64UrlToBytes(b64url) {
  const clean = String(b64url || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  return base64ToBytes(clean + pad);
}

async function verifyConfidentialSpaceJwt({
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

async function buildSignedAttestationFromLiveSnapshot(env, snapshot, nonce, nowMs = Date.now()) {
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

async function kvReadJson(store, key) {
  if (!store) return null;
  const raw = await store.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readBoundedBinaryBody(req, maxBytes) {
  const rawLen = req.headers.get("content-length");
  if (rawLen !== null && rawLen !== "") {
    const cl = Number(rawLen);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, overflow: true, bytes: null };
    }
  }
  if (!req.body) {
    const ab = await req.arrayBuffer();
    if (ab.byteLength > maxBytes) return { ok: false, overflow: true, bytes: null };
    return { ok: true, overflow: false, bytes: new Uint8Array(ab) };
  }
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, overflow: true, bytes: null };
      }
      chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  if (chunks.length === 0) return { ok: true, overflow: false, bytes: new Uint8Array(0) };
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return { ok: true, overflow: false, bytes: chunks[0] };
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { ok: true, overflow: false, bytes: out };
}

async function readBoundedTextBody(req, maxBytes) {
  const res = await readBoundedBinaryBody(req, maxBytes);
  if (!res.ok) return { ok: false, overflow: res.overflow, text: "" };
  return { ok: true, overflow: false, text: new TextDecoder("utf-8").decode(res.bytes) };
}

async function storeCiphertextEnvelope(store, submissionId, envelopeJson, { permanent = false } = {}) {
  if (!store) return 0;
  const putOpts = permanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
  await store.put(`cipher:${submissionId}:0`, envelopeJson, putOpts);
  return 1;
}

async function cleanupUploadSession(
  store,
  r2Bucket,
  session,
  { deleteR2Object = false, skipStagingKeyDeletes = false } = {}
) {
  if (!session) return;
  // Never delete committed R2 objects if a concurrent /complete already finalized meta:${submissionId}
  const alreadyCommitted =
    store && session.submissionId ? Boolean(await kvReadJson(store, `meta:${session.submissionId}`)) : false;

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
  if (store) {
    // Delete the session key FIRST so the upload cannot be replayed even if later ops abort.
    await store.delete(`upload:${session.uploadId}`);
    if (!skipStagingKeyDeletes) {
      const partCount = Number(session.partCount) || 0;
      for (let i = 0; i < partCount; i += 1) {
        await store.delete(`upload_part:${session.uploadId}:${i}`);
        if (session.uploadMode === "kv_binary") {
          await store.delete(`upload_bin:${session.uploadId}:${i}`);
        }
      }
    }
  }
}

export function resolveSyncSingleTracks(board, rawFlag) {
  if (!SINGLE_SYNC_ELIGIBLE_BOARDS.has(board)) return false;
  if (rawFlag === true) return true;
  if (rawFlag === false) return false;
  return DEFAULT_SYNC_SINGLE_BOARDS.has(board);
}

function battlePoolStorageKey(phase, board) {
  return `battle_pool:${String(phase || "phase0_prep").trim()}:${board}`;
}

async function loadBattlePoolDoc(store, phase, board) {
  if (!store || !BATTLE_BOARD_IDS.has(board)) {
    return { schema: BATTLE_POOL_SCHEMA, phase: String(phase || "phase0_prep").trim(), board, updatedAt: null, slots: {} };
  }
  const key = battlePoolStorageKey(phase, board);
  const raw = await kvReadJson(store, key);
  if (raw && typeof raw === "object" && raw.slots && typeof raw.slots === "object") {
    return {
      schema: BATTLE_POOL_SCHEMA,
      phase: String(phase || "phase0_prep").trim(),
      board,
      updatedAt: raw.updatedAt || null,
      slots: { ...raw.slots },
    };
  }
  return { schema: BATTLE_POOL_SCHEMA, phase: String(phase || "phase0_prep").trim(), board, updatedAt: null, slots: {} };
}

async function upsertBattlePoolSlot(store, { phase, board, team, submissionId, blobId, kartId, driverId = null, officialColorId = null, privacyMode, qualifierTimeMs, tasTag, decisionStepDtMs = null, activatedAt }, nowMs) {
  if (!store || !BATTLE_BOARD_IDS.has(board)) return null;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const normTeam = String(team || "").toLowerCase();
  const teamProfile = await resolveTeamProfileSnapshot(store, normTeam, nowMs);
  const displayTeam = teamProfile.teamDisplay;
  const doc = await loadBattlePoolDoc(store, cleanPhase, board);
  const prev = doc.slots[normTeam] || null;
  const replacedSubmissionId = prev && prev.submissionId !== submissionId ? prev.submissionId : null;
  const cleanDecisionDt = normalizeDecisionStepDtMs(decisionStepDtMs, 16);
  const drvCheck = validateArenaDriverPreferenceInput(driverId);
  const resolvedDriverId = (drvCheck.ok && drvCheck.value) ? drvCheck.value : teamProfile.preferredDriverId;
  const colCheck = validateArenaColorPreferenceInput(officialColorId);
  const resolvedColorId = (colCheck.ok && colCheck.value !== null) ? colCheck.value : teamProfile.preferredColorId;
  doc.slots[normTeam] = {
    teamKey: normTeam,
    team: displayTeam,
    submissionId,
    blobId: blobId || submissionId,
    kartId: kartId || null,
    ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
    ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
    privacyMode: privacyMode || PRIVACY_MODE_STANDARD,
    qualifierTimeMs: Number.isFinite(Number(qualifierTimeMs)) ? Math.round(Number(qualifierTimeMs)) : null,
    tasTag: normalizeTasTag(tasTag),
    decisionStepDtMs: cleanDecisionDt,
    activatedAt: activatedAt || new Date(nowMs).toISOString(),
  };
  doc.updatedAt = activatedAt || new Date(nowMs).toISOString();
  await store.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc));
  return {
    board,
    team: displayTeam,
    submissionId,
    replacedSubmissionId,
    isNewEntrant: !prev,
    changed: !prev || replacedSubmissionId !== null,
    decisionStepDtMs: cleanDecisionDt,
    activeCount: Object.keys(doc.slots).length,
  };
}

async function computeBattleRosterStatus(poolDoc, boardLbDoc) {
  const allSlots = Object.values((poolDoc && poolDoc.slots) || {}).filter((s) => s && s.submissionId);
  const lbEntries = Array.isArray(boardLbDoc && boardLbDoc.entries) ? boardLbDoc.entries : [];
  const racedSubIds = new Set();
  const racedByTeamKey = new Map();
  for (const row of lbEntries) {
    if (!row || typeof row !== "object") continue;
    const rSubId = String(row.submissionId || "").trim();
    if (rSubId) racedSubIds.add(rSubId);
    const rTeamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
    if (rTeamKey && !racedByTeamKey.has(rTeamKey)) {
      racedByTeamKey.set(rTeamKey, row);
    }
  }
  const hasSlotAlreadyRaced = (slot) => {
    const subId = String(slot.submissionId || "").trim();
    if (subId && racedSubIds.has(subId)) return true;
    const tk = String(slot.teamKey || slot.team || "").trim().toLowerCase();
    if (tk && racedByTeamKey.has(tk)) {
      const lbRow = racedByTeamKey.get(tk);
      const lbSubId = String((lbRow && lbRow.submissionId) || "").trim();
      if (lbSubId) return lbSubId === subId;
      if (lbRow && lbRow.evaluatedAt && slot.activatedAt && String(slot.activatedAt) > String(lbRow.evaluatedAt)) {
        return false;
      }
      return true;
    }
    return false;
  };
  let pendingNewModelsCount = 0;
  for (const slot of allSlots) {
    if (!hasSlotAlreadyRaced(slot)) pendingNewModelsCount += 1;
  }
  const canonicalRoster = allSlots
    .map((s) => `${String(s.teamKey || s.team || "").trim().toLowerCase()}:${String(s.submissionId || "").trim()}`)
    .sort()
    .join("|");
  const rosterDigest = allSlots.length >= 1 ? await sha256Hex(canonicalRoster) : null;
  const lastRacedRosterDigest =
    boardLbDoc && typeof boardLbDoc.lastRosterDigest === "string" && boardLbDoc.lastRosterDigest
      ? boardLbDoc.lastRosterDigest
      : null;
  const shouldRunBattle = allSlots.length >= 1 && pendingNewModelsCount > 0;
  const skipReason =
    allSlots.length < 1
      ? "INSUFFICIENT_PARTICIPANTS"
      : pendingNewModelsCount === 0
        ? "NO_NEW_MODELS_SINCE_LAST_BATCH"
        : null;
  return {
    allSlots,
    racedSubIds,
    racedByTeamKey,
    hasSlotAlreadyRaced,
    pendingNewModelsCount,
    rosterDigest,
    lastRacedRosterDigest,
    shouldRunBattle,
    skipReason,
  };
}

async function removeTeamFromBattlePool(store, { phase, board, team, expectedSubmissionId = null }, nowMs = Date.now()) {
  if (!store || !BATTLE_BOARD_IDS.has(board)) return false;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const normTeam = String(team || "").toLowerCase();
  const doc = await loadBattlePoolDoc(store, cleanPhase, board);
  const existing = doc.slots[normTeam];
  if (!existing) return false;
  if (expectedSubmissionId && existing.submissionId !== expectedSubmissionId) return false;
  delete doc.slots[normTeam];
  doc.updatedAt = new Date(nowMs).toISOString();
  await store.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc));
  return true;
}

async function verifyBackingBlobExists(store, r2Bucket, meta) {
  const blobId = meta.blobId || meta.submissionId;
  if (meta.storageBackend === "r2") {
    if (!r2Bucket || !meta.r2Key) return { ok: false, status: 503, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 binding unavailable" };
    const head = await r2Bucket.head(meta.r2Key);
    if (!head) return { ok: false, status: 404, code: "SOURCE_BLOB_MISSING", error: "Source model payload object no longer exists in R2" };
    return { ok: true, blobId };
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

function parseBlobRefsRecord(raw) {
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

async function refreshOrPromoteBlobRetention(store, meta, { makePermanent = false, alreadyPermanent = false } = {}) {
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

async function removeManySubmissionsFromJudgeQueue(store, idsSet, queueKey = JUDGE_QUEUE_STANDARD_KEY) {
  if (!store || !idsSet || idsSet.size === 0) return;
  const rawQueue = await kvReadJson(store, queueKey);
  if (!Array.isArray(rawQueue) || rawQueue.length === 0) return;
  const next = rawQueue.filter((item) => item && !idsSet.has(item.submissionId));
  if (next.length !== rawQueue.length) {
    await store.put(queueKey, JSON.stringify(next));
  }
}

function findBestRollbackCandidateFromMetas({ candidateMetas, phase, board, trackId, normTeam, displayTeam, targetTag, targetDecisionStepDtMs = null }) {
  let bestFallback = null;
  const targetTrack = trackId || DEFAULT_SINGLE_TT_TRACK;
  const targetKey = leaderboardEntryKey(normTeam, targetTag, targetDecisionStepDtMs);
  for (const cm of candidateMetas) {
    if (!cm || (cm.phase || "phase0_prep") !== phase || cm.status !== "scored") continue;
    const ev = cm.evaluation;
    if (!ev || ev.passed !== true) continue;
    const candTag = normalizeTasTag(ev.tasTag);
    const candDecisionDt =
      candTag === "AI"
        ? normalizeDecisionStepDtMs(ev.decisionStepDtMs ?? (ev.metrics && ev.metrics.decisionStepDtMs), 16)
        : null;
    if (leaderboardEntryKey(normTeam, candTag, candDecisionDt) !== targetKey) continue;

    let candTimeMs = null;
    if (cm.board === board && (board !== "single_tt" || (cm.trackId || DEFAULT_SINGLE_TT_TRACK) === targetTrack)) {
      if (Number.isFinite(Number(ev.finishTimeMs)) && Number(ev.finishTimeMs) > 0) {
        candTimeMs = Math.round(Number(ev.finishTimeMs));
      }
    } else if (
      board === "single_tt" &&
      Array.isArray(ev.syncedSingleTracks) &&
      ev.syncedSingleTracks.includes(targetTrack) &&
      Array.isArray(ev.trackResults)
    ) {
      const hit = ev.trackResults.find(
        (tr) => tr && tr.trackId === targetTrack && tr.finished && Number(tr.finishTimeMs) > 0
      );
      if (hit) candTimeMs = Math.round(Number(hit.finishTimeMs));
    }

    if (candTimeMs !== null) {
      if (
        !bestFallback ||
        candTimeMs < bestFallback.finishTimeMs ||
        (candTimeMs === bestFallback.finishTimeMs &&
          String(ev.evaluatedAt || "") < String(bestFallback.evaluatedAt || ""))
      ) {
        bestFallback = {
          teamKey: normTeam,
          team: displayTeam,
          finishTimeMs: candTimeMs,
          tasTag: targetTag,
          ...(candDecisionDt !== null ? { decisionStepDtMs: candDecisionDt } : {}),
          submissionId: cm.submissionId,
          kartId: cm.kartId || null,
          evaluatedAt: ev.evaluatedAt || cm.receivedAt || null,
        };
      }
    }
  }
  return bestFallback;
}

function estimateSubmissionDeleteKvOps(
  meta,
  {
    skipQueueUpdate = false,
    skipTeamIndexUpdate = false,
    skipBattlePoolUpdate = false,
    skipLeaderboardRollback = false,
  } = {}
) {
  if (!meta || typeof meta !== "object") return 3;
  let est = 2; // blob_refs get + put/del
  if (meta.storageBackend === "r2") {
    est += meta.payloadKind !== "standard_zip" ? 2 : 1;
  } else if (meta.storageBackend === "kv-binary") {
    est += (Math.max(1, Number(meta.partCount) || 1)) + (meta.payloadKind !== "standard_zip" ? 1 : 0);
  } else {
    est += Math.max(1, Number(meta.cipherChunks) || 1);
  }
  est += 1; // meta delete
  if (!skipQueueUpdate) est += 2;
  if (!skipTeamIndexUpdate) est += 2;
  const syncedCount =
    meta.evaluation && Array.isArray(meta.evaluation.syncedSingleTracks)
      ? meta.evaluation.syncedSingleTracks.length
      : 0;
  const boardCount = (TIME_TRIAL_BOARD_IDS.has(meta.board) ? 1 : 0) + syncedCount;
  // Phase 1 always reads affected leaderboard docs to delete team rows (even when rollback is skipped).
  est += skipLeaderboardRollback ? boardCount : boardCount * 2;
  if (BATTLE_BOARD_IDS.has(meta.board) && !skipBattlePoolUpdate) est += 2;
  return est;
}

async function deleteSubmissionFromStore(store, r2Bucket, submissionId, opts = {}) {
  if (!store) return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", error: "KV storage unavailable" };
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const skipRollback = opts.skipLeaderboardRollback === true;
  const skipTeamIndexUpdate = opts.skipTeamIndexUpdate === true;
  const skipQueueUpdate = opts.skipQueueUpdate === true;
  const skipBattlePoolUpdate = opts.skipBattlePoolUpdate === true;
  const batchPurgeIds = opts.batchPurgeIds instanceof Set ? opts.batchPurgeIds : null;
  const maxKvOps = Number.isFinite(Number(opts.maxKvOps)) ? Math.max(8, Math.trunc(Number(opts.maxKvOps))) : 46;

  let kvOps = 0;
  let meta = opts.preloadedMeta || null;
  if (!meta) {
    meta = await kvReadJson(store, `meta:${submissionId}`);
    kvOps += 1;
  }
  if (!meta) return { ok: false, status: 404, code: "SUBMISSION_NOT_FOUND", error: "Submission not found", kvOps };

  const blobId = meta.blobId || submissionId;
  const refsKey = `blob_refs:${blobId}`;
  const refsRec = parseBlobRefsRecord(await kvReadJson(store, refsKey));
  kvOps += 1;
  let shouldDeleteBlob = true;
  if (refsRec && refsRec.refs.length > 0) {
    const otherRefs = refsRec.refs.filter((id) => id && id !== submissionId && !(batchPurgeIds && batchPurgeIds.has(id)));
    // Short-circuit as soon as 1 live other reference is found (preserving unchecked refs & monotonic permanent flag)
    let keptRefs = [];
    for (let i = 0; i < Math.min(otherRefs.length, MAX_BLOB_REFS); i += 1) {
      const refId = otherRefs[i];
      kvOps += 1;
      if (await kvReadJson(store, `meta:${refId}`)) {
        keptRefs = otherRefs.slice(i);
        break;
      }
    }
    if (keptRefs.length > 0) {
      shouldDeleteBlob = false;
      const keepPermanent = refsRec.permanent === true;
      await store.put(
        refsKey,
        JSON.stringify({ permanent: keepPermanent, refs: keptRefs }),
        keepPermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
      );
      kvOps += 1;
    } else {
      await store.delete(refsKey);
      kvOps += 1;
    }
  }

  if (shouldDeleteBlob) {
    if (meta.storageBackend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return {
          ok: false,
          status: 503,
          code: "R2_STORAGE_UNAVAILABLE",
          error: "Cannot purge R2-backed submission: ARENA_R2 binding is unavailable",
          kvOps,
        };
      }
      await r2Bucket.delete(meta.r2Key);
      kvOps += 1;
      if (meta.payloadKind !== "standard_zip") {
        await store.delete(`cipher_hdr:${blobId}`);
        kvOps += 1;
      }
    } else if (meta.storageBackend === "kv-binary") {
      const parts = Number(meta.partCount) || 1;
      const binPrefix = meta.payloadKind === "standard_zip" ? "pkg_bin" : "cipher_bin";
      for (let i = 0; i < parts; i += 1) {
        await store.delete(`${binPrefix}:${blobId}:${i}`);
        kvOps += 1;
      }
      if (meta.payloadKind !== "standard_zip") {
        await store.delete(`cipher_hdr:${blobId}`);
        kvOps += 1;
      }
    } else {
      const chunks = Number(meta.cipherChunks) || 1;
      for (let i = 0; i < chunks; i += 1) {
        await store.delete(`cipher:${blobId}:${i}`);
        kvOps += 1;
      }
    }
  }

  await store.delete(`meta:${submissionId}`);
  kvOps += 1;
  if (!skipQueueUpdate) {
    const targetQueueKey =
      meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL ? JUDGE_QUEUE_CONFIDENTIAL_KEY : JUDGE_QUEUE_STANDARD_KEY;
    await removeSubmissionFromJudgeQueue(store, submissionId, targetQueueKey);
    kvOps += 2;
  }

  let remainingTeamSubIds = [];
  if (meta.team && !skipTeamIndexUpdate) {
    const idxKey = `team_subs:${meta.team}`;
    const existing = (await kvReadJson(store, idxKey)) || [];
    kvOps += 1;
    remainingTeamSubIds = existing.filter((id) => id !== submissionId);
    // Keep team_subs index without TTL so permanently retained battle models remain purgeable
    await store.put(idxKey, JSON.stringify(remainingTeamSubIds));
    kvOps += 1;
  }

  const phase = meta.phase || "phase0_prep";
  const deletedTasTag = meta.evaluation && meta.evaluation.tasTag ? meta.evaluation.tasTag : null;
  const affectedBoards = [];
  const seenBoardKeys = new Set();
  const pushAffected = (board, trackId) => {
    const bk = `${board}:${trackId || ""}`;
    if (seenBoardKeys.has(bk)) return;
    seenBoardKeys.add(bk);
    affectedBoards.push({ board, trackId });
  };
  if (TIME_TRIAL_BOARD_IDS.has(meta.board)) {
    pushAffected(meta.board, meta.board === "single_tt" ? meta.trackId || DEFAULT_SINGLE_TT_TRACK : null);
  }
  if (meta.evaluation && Array.isArray(meta.evaluation.syncedSingleTracks)) {
    for (const tid of meta.evaluation.syncedSingleTracks) {
      if (tid) pushAffected("single_tt", tid);
    }
  }

  // Phase 1: Read only affected leaderboard docs within strict <= maxKvOps (<= 46) ceiling!
  const battleReserve = BATTLE_BOARD_IDS.has(meta.board) && !skipBattlePoolUpdate ? 2 : 0;
  const hitBoards = [];
  let deferredLeaderboardCleanups = 0;
  for (const target of affectedBoards) {
    // Reserve 1 op for this read + 1 op if this board hits + 1 op for each already-hit board write + battleReserve
    if (kvOps + hitBoards.length + 2 + battleReserve > maxKvOps) {
      deferredLeaderboardCleanups += 1;
      continue;
    }
    const lbKey = leaderboardStorageKey(phase, target.board, target.trackId);
    const lbDoc = await kvReadJson(store, lbKey);
    kvOps += 1;
    if (!lbDoc || !Array.isArray(lbDoc.entries)) continue;
    const removedRows = lbDoc.entries.filter((e) => e && e.submissionId === submissionId);
    if (removedRows.length === 0) continue;
    hitBoards.push({ target, lbKey, lbDoc, removedRows });
  }

  // Phase 2: Load candidate team metas & displayTeam ONCE across all hit boards (strictly <= maxKvOps!)
  if (hitBoards.length > 0) {
    const normTeam = String(meta.team || "").toLowerCase();
    let displayTeam = normTeam;
    const candidateMetas = [];
    if (!skipRollback && remainingTeamSubIds.length > 0) {
      const reserveForWrites = hitBoards.length + battleReserve;
      // Reserve 1 KV op for resolveTeamDisplaySlug before scanning candidate metas
      const scanBudget = Math.max(0, Math.min(20, maxKvOps - kvOps - reserveForWrites - 1));
      if (scanBudget > 0) {
        displayTeam = await resolveTeamDisplaySlug(store, normTeam, nowMs);
        kvOps += 1;
        const scanIds = remainingTeamSubIds.slice(-scanBudget).reverse();
        for (const candId of scanIds) {
          if (!candId || candId === submissionId) continue;
          const cm = await kvReadJson(store, `meta:${candId}`);
          kvOps += 1;
          if (cm) candidateMetas.push(cm);
        }
      }
    }

    for (const { target, lbKey, lbDoc, removedRows } of hitBoards) {
      const nextEntries = lbDoc.entries.filter((e) => e && e.submissionId !== submissionId);
      if (!skipRollback && candidateMetas.length > 0) {
        const targetTag = normalizeTasTag(deletedTasTag || (removedRows[0] && removedRows[0].tasTag));
        const targetDecisionStepDtMs =
          targetTag === "AI"
            ? normalizeDecisionStepDtMs(
                (meta.evaluation && (meta.evaluation.decisionStepDtMs ?? (meta.evaluation.metrics && meta.evaluation.metrics.decisionStepDtMs))) ??
                  (removedRows[0] && removedRows[0].decisionStepDtMs),
                16
              )
            : null;
        const targetEntryKey = leaderboardEntryKey(normTeam, targetTag, targetDecisionStepDtMs);
        const fallback = findBestRollbackCandidateFromMetas({
          candidateMetas,
          phase,
          board: target.board,
          trackId: target.trackId,
          normTeam,
          displayTeam,
          targetTag,
          targetDecisionStepDtMs,
        });
        if (fallback) {
          const alreadyExists = nextEntries.some(
            (e) => leaderboardEntryKey(e && (e.teamKey || e.team), e && e.tasTag, e && e.decisionStepDtMs) === targetEntryKey
          );
          if (!alreadyExists) nextEntries.push(fallback);
        }
      }
      nextEntries.sort((a, b) => {
        const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
        if (dt !== 0) return dt;
        const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
        if (tagDiff !== 0) return tagDiff;
        return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
      });
      await store.put(lbKey, JSON.stringify({ ...lbDoc, updatedAt: new Date(nowMs).toISOString(), entries: nextEntries }));
      kvOps += 1;
    }
  }

  if (BATTLE_BOARD_IDS.has(meta.board) && meta.team && !skipBattlePoolUpdate) {
    await removeTeamFromBattlePool(
      store,
      { phase, board: meta.board, team: meta.team, expectedSubmissionId: submissionId },
      nowMs
    );
    kvOps += 2;
  }

  return {
    ok: true,
    blobDeleted: shouldDeleteBlob,
    privacyMode: meta.privacyMode,
    deferredLeaderboardCleanups,
    kvOps,
  };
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

function authenticateJudgeRunnerRequest(req, env) {
  const secret = String(env.JUDGE_RUNNER_SECRET || "").trim();
  if (!secret || secret.length < 16) {
    return {
      ok: false,
      status: 503,
      code: "JUDGE_AUTH_NOT_CONFIGURED",
      error: "JUDGE_RUNNER_SECRET is not configured on gateway",
    };
  }
  const pubSecret = String(env.REPLAY_PUBLISHER_SECRET || "").trim();
  if (pubSecret && constantTimeStrEqual(secret, pubSecret)) {
    return {
      ok: false,
      status: 503,
      code: "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT",
      error: "JUDGE_RUNNER_SECRET must be strictly distinct from REPLAY_PUBLISHER_SECRET",
    };
  }
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match || !constantTimeStrEqual(match[1], secret)) {
    return {
      ok: false,
      status: 401,
      code: "JUDGE_AUTH_INVALID",
      error: "Valid judge runner Bearer secret is required",
    };
  }
  return { ok: true };
}

function authenticateConfidentialJudgeRequest(req, env) {
  const secret = String(env.CONFIDENTIAL_JUDGE_SECRET || "").trim();
  if (!secret || secret.length < 16) {
    return {
      ok: false,
      status: 503,
      code: "CONFIDENTIAL_JUDGE_AUTH_NOT_CONFIGURED",
      error: "CONFIDENTIAL_JUDGE_SECRET is not configured on gateway",
    };
  }
  const stdSecret = String(env.JUDGE_RUNNER_SECRET || "").trim();
  if (stdSecret && constantTimeStrEqual(secret, stdSecret)) {
    return {
      ok: false,
      status: 503,
      code: "CONFIDENTIAL_JUDGE_SECRET_NOT_DISTINCT",
      error: "CONFIDENTIAL_JUDGE_SECRET must be strictly distinct from JUDGE_RUNNER_SECRET",
    };
  }
  const pubSecret = String(env.REPLAY_PUBLISHER_SECRET || "").trim();
  if (pubSecret && constantTimeStrEqual(secret, pubSecret)) {
    return {
      ok: false,
      status: 503,
      code: "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT",
      error: "CONFIDENTIAL_JUDGE_SECRET must be strictly distinct from REPLAY_PUBLISHER_SECRET",
    };
  }
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match || !constantTimeStrEqual(match[1], secret)) {
    return {
      ok: false,
      status: 401,
      code: "CONFIDENTIAL_JUDGE_AUTH_INVALID",
      error: "Valid confidential judge Bearer secret is required",
    };
  }
  return { ok: true };
}

function authenticateReplayPublisherRequest(req, env) {
  const secret = String(env.REPLAY_PUBLISHER_SECRET || "").trim();
  if (!secret || secret.length < 16) {
    return {
      ok: false,
      status: 503,
      code: "REPLAY_PUBLISHER_AUTH_NOT_CONFIGURED",
      error: "REPLAY_PUBLISHER_SECRET is not configured on gateway",
    };
  }
  const stdSecret = String(env.JUDGE_RUNNER_SECRET || "").trim();
  const confSecret = String(env.CONFIDENTIAL_JUDGE_SECRET || "").trim();
  if (
    (stdSecret && constantTimeStrEqual(secret, stdSecret)) ||
    (confSecret && constantTimeStrEqual(secret, confSecret))
  ) {
    return {
      ok: false,
      status: 503,
      code: "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT",
      error: "REPLAY_PUBLISHER_SECRET must be strictly distinct from judge secrets",
    };
  }
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match || !constantTimeStrEqual(match[1], secret)) {
    return {
      ok: false,
      status: 401,
      code: "REPLAY_PUBLISHER_AUTH_INVALID",
      error: "Valid replay publisher Bearer secret is required",
    };
  }
  return { ok: true };
}

const VALID_ENGINE_IDS_SET = new Set(["rekart_phys", "kartsim"]);
const VALID_REPLAY_OVERLAY_STYLES = new Set(["client-replay-theater", "clean", "telemetry", "visor"]);
const VALID_REPLAY_VIDEO_MODES = new Set([
  "auto",
  "chase_far",
  "chase_near",
  "trackside",
  "helicopter",
  "orbit",
  "wheel_apex",
  "wirecam",
]);

function sanitizeReplayId(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 116);
  if (!clean || clean.includes("..") || !VALID_REPLAY_ID_RX.test(clean)) return null;
  return clean;
}

function buildDeterministicReplayId(submissionId, trackId) {
  const subPart = String(submissionId || "").replace(/^sub_/, "").slice(0, 48);
  const trackPart = String(trackId || "").replace(/[^A-Za-z0-9_.-]+/g, "").slice(0, 48);
  return sanitizeReplayId(`rpl_${subPart}_${trackPart}`);
}

async function buildDeterministicBattleReplayId(board, batchId, matchId, trackId) {
  const boardPart = String(board || "").replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 20);
  const rawBatch = String(batchId || "").trim();
  const cleanBatch = rawBatch.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[-._]+|[-._]+$/g, "");
  const batchPart =
    cleanBatch.length > 28
      ? `${cleanBatch.slice(0, 19)}_${(await sha256Hex(rawBatch)).slice(0, 8)}`
      : cleanBatch;
  const matchPart = String(matchId || "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[-._]+|[-._]+$/g, "").slice(0, 20);
  const trackPart = String(trackId || "").replace(/[^A-Za-z0-9_.-]+/g, "").slice(0, 32);
  if (!boardPart || !batchPart || !matchPart || !trackPart) return null;
  return sanitizeReplayId(`rpl_btl_${boardPart}_${batchPart}_${matchPart}_${trackPart}`);
}

function resolvePublicReplayAssetUrl(env, replayId, kind, r2Key, storageBackend) {
  const mediaPublicBase = String(env && env.MEDIA_PUBLIC_BASE_URL ? env.MEDIA_PUBLIC_BASE_URL : "")
    .trim()
    .replace(/\/+$/, "");
  if (mediaPublicBase && storageBackend === "media_r2" && r2Key) {
    return `${mediaPublicBase}/${String(r2Key).replace(/^\/+/, "")}`;
  }
  return `/v1/replays/${encodeURIComponent(replayId)}/${kind}`;
}

async function putPublicReplayBlob(
  mediaR2,
  store,
  { r2Key, kvKey, bytes, contentType, cacheControl, contentEncoding = null, contentDisposition = null, kvTtlSec = null },
) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (mediaR2) {
    await mediaR2.put(r2Key, buf, {
      httpMetadata: {
        contentType,
        ...(cacheControl ? { cacheControl } : {}),
        ...(contentEncoding ? { contentEncoding } : {}),
        ...(contentDisposition ? { contentDisposition } : {}),
      },
    });
    return { storageBackend: "media_r2", r2Key, kvKey: null };
  }
  if (!store) {
    throw new Error("Gateway storage unavailable for replay artifact");
  }
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const putOpts = Number.isFinite(Number(kvTtlSec)) && Number(kvTtlSec) > 0
    ? { expirationTtl: Math.trunc(Number(kvTtlSec)) }
    : undefined;
  await store.put(kvKey, ab, putOpts);
  return { storageBackend: "kv_replay", r2Key: null, kvKey };
}

function parseSingleByteRangeHeader(rangeHdr, total) {
  const clean = String(rangeHdr || "").trim();
  if (!clean) return { kind: "none" };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(clean);
  if (!m || (m[1] === "" && m[2] === "")) return { kind: "none" };
  let start = m[1] === "" ? 0 : Number.parseInt(m[1], 10);
  let end = m[2] === "" ? total - 1 : Number.parseInt(m[2], 10);
  if (m[1] === "" && m[2] !== "") {
    const suffix = Number.parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "invalid" };
    start = Math.max(0, total - suffix);
    end = total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return { kind: "invalid" };
  }
  end = Math.min(total - 1, end);
  return { kind: "range", start, end, length: end - start + 1 };
}

async function getPublicReplayBlob(mediaR2, store, { storageBackend, r2Key, kvKey }) {
  if (storageBackend === "media_r2") {
    if (!mediaR2 || !r2Key) return null;
    const obj = await mediaR2.get(r2Key);
    if (!obj) return null;
    const ab = typeof obj.arrayBuffer === "function" ? await obj.arrayBuffer() : null;
    return ab ? new Uint8Array(ab) : null;
  }
  if (!store || !kvKey) return null;
  const ab = await store.get(kvKey, "arrayBuffer");
  return ab ? new Uint8Array(ab) : null;
}

function buildRangedBinaryResponse(req, bytes, headers) {
  const total = bytes.byteLength;
  const parsed = parseSingleByteRangeHeader(req.headers.get("Range"), total);
  const baseHeaders = corsHeaders({
    "Accept-Ranges": "bytes",
    ...headers,
  });
  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }
  if (parsed.kind === "invalid") {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
    });
  }
  if (parsed.kind === "range") {
    const slice = bytes.subarray(parsed.start, parsed.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
        "Content-Length": String(slice.byteLength),
      },
    });
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(total),
    },
  });
}

/**
 * Zero-RAM R2 streaming response for GET/HEAD public replay assets (including HTTP 206 Range).
 * Never calls `.arrayBuffer()` on large MP4 objects, avoiding Cloudflare's 128 MiB isolate OOM limit.
 */
async function buildStreamingR2MediaResponse(req, mediaR2, r2Key, headers, { ranged = false } = {}) {
  if (!mediaR2 || !r2Key) return null;
  const headObj = typeof mediaR2.head === "function" ? await mediaR2.head(r2Key) : null;
  if (!headObj) return null;
  const total = Math.max(0, Number(headObj.size) || 0);
  const baseHeaders = corsHeaders({
    ...(ranged ? { "Accept-Ranges": "bytes" } : {}),
    ...headers,
  });

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(total),
      },
    });
  }

  if (ranged) {
    const parsed = parseSingleByteRangeHeader(req.headers.get("Range"), total);
    if (parsed.kind === "invalid") {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
      });
    }
    if (parsed.kind === "range") {
      const obj = await mediaR2.get(r2Key, { range: { offset: parsed.start, length: parsed.length } });
      if (!obj || !obj.body) return null;
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
          "Content-Length": String(parsed.length),
        },
      });
    }
  }

  const obj = await mediaR2.get(r2Key);
  if (!obj || !obj.body) return null;
  return new Response(obj.body, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(total),
    },
  });
}

async function loadReplayRenderQueue(store) {
  const raw = await kvReadJson(store, REPLAY_RENDER_QUEUE_KV_KEY);
  return Array.isArray(raw) ? raw : [];
}

async function saveReplayRenderQueue(store, queue) {
  const trimmed = Array.isArray(queue) ? queue.slice(-MAX_REPLAY_QUEUE_LENGTH) : [];
  await store.put(REPLAY_RENDER_QUEUE_KV_KEY, JSON.stringify(trimmed));
  return trimmed;
}

function buildReplayQueueEntry(j, nowMs) {
  return {
    replayId: j.replayId,
    submissionId: j.submissionId || null,
    board: j.board || "single_tt",
    trackId: j.trackId,
    team: j.team,
    kartId: j.kartId || "demo_kart",
    engineId: j.engineId || "rekart_phys",
    tasTag: j.tasTag === "TAS" ? "TAS" : "AI",
    finishTimeMs: Number.isFinite(Number(j.finishTimeMs)) ? Math.round(Number(j.finishTimeMs)) : null,
    status: "queued",
    attempts: 0,
    enqueuedAt: new Date(nowMs).toISOString(),
    enqueuedAtMs: nowMs,
    leaseExpiresAtMs: 0,
    workerId: null,
  };
}

async function enqueueReplayRenderJobs(store, jobs = [], nowMs = Date.now()) {
  if (!store || !Array.isArray(jobs) || jobs.length === 0) return [];
  const queue = await loadReplayRenderQueue(store);
  const byId = new Map();
  for (const item of queue) {
    if (item && item.replayId) byId.set(item.replayId, item);
  }
  const enqueuedIds = [];
  for (const j of jobs) {
    if (!j || !j.replayId) continue;
    byId.set(j.replayId, buildReplayQueueEntry(j, nowMs));
    enqueuedIds.push(j.replayId);
  }
  await saveReplayRenderQueue(store, [...byId.values()]);
  return enqueuedIds;
}

/**
 * O(1) single-KV-op staging for automatic replay enqueue inside `finalizeJudgeSubmissionResult`.
 * Uses 1 `put` (0 `get`s, zero concurrent read-modify-write races) when `store.list` is available
 * (standard Cloudflare Workers KV); drained into `replay_render_queue:v1` by `/v1/replays/queue/claim`.
 */
async function stagePendingReplayRenderJobs(
  store,
  submissionId,
  jobs = [],
  nowMs = Date.now(),
  { setDirtyMarker = true } = {},
) {
  if (!store || !Array.isArray(jobs) || jobs.length === 0) return [];
  if (typeof store.list !== "function") {
    return enqueueReplayRenderJobs(store, jobs, nowMs);
  }
  const entries = [];
  const enqueuedIds = [];
  for (const j of jobs) {
    if (!j || !j.replayId) continue;
    entries.push(buildReplayQueueEntry(j, nowMs));
    enqueuedIds.push(j.replayId);
  }
  if (entries.length === 0) return [];
  const batchKey = `${REPLAY_PENDING_PREFIX}${String(submissionId || nowMs)}`;
  const puts = [
    store.put(batchKey, JSON.stringify({ submissionId: submissionId || null, entries, enqueuedAtMs: nowMs }), {
      expirationTtl: RETENTION_TTL_SECONDS,
    }),
  ];
  if (setDirtyMarker) {
    const dirtyToken = `${nowMs}:${Math.random().toString(36).slice(2, 8)}`;
    puts.push(
      store.put(REPLAY_PENDING_DIRTY_KV_KEY, dirtyToken, {
        expirationTtl: RETENTION_TTL_SECONDS,
      }),
    );
  }
  await Promise.all(puts);
  return enqueuedIds;
}

async function drainPendingReplayBatchesIntoQueue(store, queue) {
  if (!store || typeof store.list !== "function") return { queue, drained: false };
  // Guard KV list() behind a cheap get() dirty marker so idle polling uses 0 list ops/day
  // (Cloudflare Workers KV Free tier caps list() at 1,000/day vs 100,000/day for get()).
  const dirtyMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
  if (!dirtyMarker) return { queue, drained: false };
  const listed = await store.list({ prefix: REPLAY_PENDING_PREFIX, limit: 12 });
  const keys = listed && Array.isArray(listed.keys) ? listed.keys : [];
  const allDrained = listed && listed.list_complete !== false && keys.length < 12;
  if (keys.length === 0) {
    if (allDrained && typeof store.delete === "function") {
      const latestMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
      if (latestMarker === dirtyMarker) {
        await store.delete(REPLAY_PENDING_DIRTY_KV_KEY);
      }
    }
    return { queue, drained: false };
  }
  const byId = new Map();
  for (const item of queue) {
    if (item && item.replayId) byId.set(item.replayId, item);
  }
  let drainedAny = false;
  for (const k of keys) {
    const keyName = typeof k === "string" ? k : (k && k.name);
    if (!keyName || !keyName.startsWith(REPLAY_PENDING_PREFIX)) continue;
    const batch = await kvReadJson(store, keyName);
    const entries = batch && Array.isArray(batch.entries) ? batch.entries : [];
    for (const ent of entries) {
      if (ent && ent.replayId && !byId.has(ent.replayId)) {
        byId.set(ent.replayId, ent);
        drainedAny = true;
      }
    }
    await store.delete(keyName);
  }
  if (allDrained && typeof store.delete === "function") {
    const latestMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
    if (latestMarker === dirtyMarker) {
      await store.delete(REPLAY_PENDING_DIRTY_KV_KEY);
    }
  }
  return { queue: [...byId.values()], drained: drainedAny || keys.length > 0 };
}

async function removeReplayFromRenderQueue(store, replayId) {
  if (!store || !replayId) return;
  const queue = await loadReplayRenderQueue(store);
  const next = queue.filter((q) => q && q.replayId !== replayId);
  if (next.length !== queue.length) {
    await saveReplayRenderQueue(store, next);
  }
}

async function loadReplayFailedList(store) {
  if (!store) return [];
  const raw = await kvReadJson(store, REPLAY_FAILED_KV_KEY);
  return Array.isArray(raw) ? raw : [];
}

async function recordReplayRenderFailure(store, entry) {
  if (!store || !entry || !entry.replayId) return;
  const current = await loadReplayFailedList(store);
  const filtered = current.filter((item) => item && item.replayId !== entry.replayId);
  const next = [
    {
      replayId: entry.replayId,
      board: entry.board || null,
      trackId: entry.trackId || null,
      team: entry.team || null,
      reason: String(entry.reason || "Render failed").slice(0, 300),
      failedAt: entry.failedAt || new Date().toISOString(),
    },
    ...filtered,
  ].slice(0, MAX_REPLAY_FAILED_LOG);
  await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(next));
}

async function clearReplayRenderFailure(store, replayId) {
  if (!store || !replayId) return;
  const current = await loadReplayFailedList(store);
  const next = current.filter((item) => item && item.replayId !== replayId);
  if (next.length !== current.length) {
    await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(next));
  }
}

async function loadReplayIndex(store) {
  const raw = await kvReadJson(store, REPLAY_INDEX_KV_KEY);
  if (raw && raw.schema === REPLAYS_SCHEMA && Array.isArray(raw.items)) {
    return raw;
  }
  return {
    schema: REPLAYS_SCHEMA,
    updatedAt: null,
    items: [],
  };
}

function buildPublicReplayView(rec, env) {
  if (!rec || typeof rec !== "object") return null;
  const videoUrl =
    rec.externalVideoUrl ||
    (rec.videoAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "video", rec.videoAsset.r2Key, rec.videoAsset.storageBackend)
      : null);
  const posterUrl =
    rec.externalPosterUrl ||
    (rec.posterAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "poster", rec.posterAsset.r2Key, rec.posterAsset.storageBackend)
      : null);
  const posterWebpUrl =
    rec.externalPosterWebpUrl ||
    (rec.posterWebpAsset
      ? resolvePublicReplayAssetUrl(
          env,
          rec.replayId,
          "poster.webp",
          rec.posterWebpAsset.r2Key,
          rec.posterWebpAsset.storageBackend,
        )
      : null);
  const ksvxUrl =
    rec.externalKsvxUrl ||
    (rec.ksvxAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "ksvx", rec.ksvxAsset.r2Key, rec.ksvxAsset.storageBackend)
      : null);
  const ksvUrl =
    rec.externalKsvUrl ||
    (rec.ksvAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "ksv", rec.ksvAsset.r2Key, rec.ksvAsset.storageBackend)
      : null);
  const videoChaseUrl =
    rec.externalVideoChaseUrl ||
    (rec.videoChaseAsset
      ? resolvePublicReplayAssetUrl(
          env,
          rec.replayId,
          "video_chase",
          rec.videoChaseAsset.r2Key,
          rec.videoChaseAsset.storageBackend,
        )
      : null);

  return {
    replayId: rec.replayId,
    submissionId: rec.submissionId || null,
    board: rec.board,
    trackId: rec.trackId,
    team: rec.team,
    kartId: rec.kartId || null,
    engineId: rec.engineId || "rekart_phys",
    engineSha256: rec.engineSha256 || "",
    finishTimeMs: Number.isFinite(Number(rec.finishTimeMs)) ? Math.round(Number(rec.finishTimeMs)) : null,
    durationMs: Number.isFinite(Number(rec.durationMs)) ? Math.round(Number(rec.durationMs)) : null,
    laps: Number.isFinite(Number(rec.laps)) ? Math.max(1, Math.trunc(Number(rec.laps))) : 1,
    stepDtMs: Number.isFinite(Number(rec.stepDtMs)) ? Number(rec.stepDtMs) : 16,
    tasTag: rec.tasTag === "TAS" ? "TAS" : "AI",
    cameraMode: rec.cameraMode || "chase_near",
    overlayStyle: rec.overlayStyle || "client-replay-theater",
    width: Number(rec.width) || 1280,
    height: Number(rec.height) || 720,
    fps: Number(rec.fps) || 60,
    videoBytes: Number(rec.videoBytes) || 0,
    videoSha256: rec.videoSha256 || null,
    videoChaseUrl,
    videoChaseBytes: Number(rec.videoChaseBytes) || 0,
    videoChaseSha256: rec.videoChaseSha256 || null,
    chaseCameraMode: rec.chaseCameraMode || null,
    champion: rec.champion && typeof rec.champion === "object" ? rec.champion : null,
    ksvxBytes: Number(rec.ksvxBytes) || 0,
    ksvxSha256: rec.ksvxSha256 || null,
    ksvBytes: Number(rec.ksvBytes) || 0,
    ksvSha256: rec.ksvSha256 || null,
    videoUrl,
    posterUrl,
    posterWebpUrl,
    ksvxUrl,
    ksvUrl,
    recordedAt: rec.recordedAt || rec.updatedAt || null,
  };
}

async function handleJudgeReplayUpload({
  req,
  store,
  mediaR2,
  meta,
  submissionId,
  nowMs,
}) {
  // Base64 of <= 4 MiB gzipped .ksvx + <= 1 MiB .ksv + JSON wrapper fits inside 7.5 MiB cap
  const bounded = await readBoundedTextBody(req, 7.5 * 1024 * 1024);
  if (!bounded.ok) {
    return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Replay upload exceeds 7.5 MiB cap" }, 413);
  }
  let body;
  try {
    body = JSON.parse(bounded.text);
  } catch (err) {
    return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_UPLOAD", error: "JSON object required" }, 400);
  }

  const trackId = String(body.trackId || "").trim();
  if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
    return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId required" }, 400);
  }
  const engineId = String(body.engineId || meta.engineId || "rekart_phys").trim();
  if (!VALID_ENGINE_IDS_SET.has(engineId)) {
    return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
  }
  const ksvxGzipB64 = typeof body.ksvxGzipBase64 === "string" ? body.ksvxGzipBase64.trim() : "";
  if (!ksvxGzipB64) {
    return jsonResponse({ ok: false, code: "MISSING_KSVX", error: "ksvxGzipBase64 is required" }, 400);
  }

  let ksvxGzipBytes;
  try {
    ksvxGzipBytes = base64ToBytes(ksvxGzipB64);
  } catch {
    return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvxGzipBase64" }, 400);
  }
  if (
    ksvxGzipBytes.byteLength < 20 ||
    ksvxGzipBytes.byteLength > MAX_REPLAY_KSVX_GZIP_BYTES ||
    ksvxGzipBytes[0] !== 0x1f ||
    ksvxGzipBytes[1] !== 0x8b
  ) {
    return jsonResponse(
      { ok: false, code: "INVALID_KSVX_GZIP", error: "ksvxGzipBase64 must be a bounded gzip stream (<= 4 MiB)" },
      400,
    );
  }

  const actualGzSha = await sha256Hex(ksvxGzipBytes);
  const declaredGzSha = String(body.ksvxGzipSha256 || "").trim().toLowerCase();
  if (declaredGzSha && declaredGzSha !== actualGzSha) {
    return jsonResponse({ ok: false, code: "KSVX_GZIP_SHA_MISMATCH", error: "ksvxGzipSha256 mismatch" }, 400);
  }
  const ksvxSha256 = HEX_64_RX.test(String(body.ksvxSha256 || "").trim().toLowerCase())
    ? String(body.ksvxSha256).trim().toLowerCase()
    : actualGzSha;

  const replayId = buildDeterministicReplayId(submissionId, trackId);
  if (!replayId) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Could not derive valid replayId" }, 400);
  }

  const ksvxAsset = await putPublicReplayBlob(mediaR2, store, {
    r2Key: `public/replays/${replayId}/${ksvxSha256.slice(0, 16)}.ksvx.gz`,
    kvKey: `replay_blob:${replayId}:ksvx_gz`,
    bytes: ksvxGzipBytes,
    contentType: "application/vnd.rekart.ksvx+json; charset=utf-8",
    contentEncoding: "gzip",
    contentDisposition: `attachment; filename="${replayId}.ksvx"`,
    cacheControl: "public, max-age=31536000, immutable",
    kvTtlSec: RETENTION_TTL_SECONDS,
  });
  ksvxAsset.gzipped = true;

  let ksvAsset = null;
  let ksvSha256 = null;
  let ksvBytesLen = 0;
  if (typeof body.ksvBase64 === "string" && body.ksvBase64.trim()) {
    let ksvBytes;
    try {
      ksvBytes = base64ToBytes(body.ksvBase64.trim());
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvBase64" }, 400);
    }
    if (ksvBytes.byteLength === 0 || ksvBytes.byteLength > MAX_REPLAY_KSV_BYTES) {
      return jsonResponse({ ok: false, code: "INVALID_KSV_SIZE", error: "ksvBase64 exceeds 1 MiB limit" }, 400);
    }
    const actualKsvSha = await sha256Hex(ksvBytes);
    const declaredKsvSha = String(body.ksvSha256 || "").trim().toLowerCase();
    if (declaredKsvSha && declaredKsvSha !== actualKsvSha) {
      return jsonResponse({ ok: false, code: "KSV_SHA_MISMATCH", error: "ksvSha256 mismatch" }, 400);
    }
    ksvSha256 = actualKsvSha;
    ksvBytesLen = ksvBytes.byteLength;
    ksvAsset = await putPublicReplayBlob(mediaR2, store, {
      r2Key: `public/replays/${replayId}/${ksvSha256.slice(0, 16)}.ksv`,
      kvKey: `replay_blob:${replayId}:ksv`,
      bytes: ksvBytes,
      contentType: "application/octet-stream",
      contentDisposition: `attachment; filename="${replayId}.ksv"`,
      cacheControl: "public, max-age=31536000, immutable",
      kvTtlSec: RETENTION_TTL_SECONDS,
    });
  }

  const finishTimeMs =
    Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  const durationMs =
    Number.isFinite(Number(body.durationMs)) && Number(body.durationMs) > 0
      ? Math.round(Number(body.durationMs))
      : finishTimeMs;

  const replayDrvCheck = validateArenaDriverPreferenceInput(body.driverId ?? meta.driverId);
  const replayDriverId = replayDrvCheck.ok ? replayDrvCheck.value : null;
  const replayColCheck = validateArenaColorPreferenceInput(body.officialColorId ?? meta.officialColorId);
  const replayColorId = replayColCheck.ok ? replayColCheck.value : null;

  const replayMeta = {
    replayId,
    submissionId,
    status: "staged",
    privacyMode: meta.privacyMode,
    board: meta.board,
    trackId,
    team: meta.team,
    kartId: String(body.kartId || meta.kartId || "demo_kart").slice(0, 80),
    ...(replayDriverId ? { driverId: replayDriverId } : {}),
    ...(replayColorId !== null ? { officialColorId: replayColorId } : {}),
    engineId,
    engineSha256: HEX_64_RX.test(String(body.engineSha256 || "").trim().toLowerCase())
      ? String(body.engineSha256).trim().toLowerCase()
      : "",
    laps: Math.max(1, Math.trunc(Number(body.laps) || 1)),
    stepDtMs: Number.isFinite(Number(body.stepDtMs)) && Number(body.stepDtMs) > 0 ? Number(body.stepDtMs) : 16,
    durationMs,
    finishTimeMs,
    frameCount: Math.max(0, Math.trunc(Number(body.frameCount) || 0)),
    tasTag: "AI",
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxBytes: Math.max(0, Math.trunc(Number(body.ksvxBytes) || ksvxGzipBytes.byteLength)),
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvxAsset,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    ksvAsset,
    videoAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    stagedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  await Promise.all([
    store.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
    store.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
      expirationTtl: RETENTION_TTL_SECONDS,
    }),
  ]);

  return jsonResponse({
    ok: true,
    replayId,
    submissionId,
    trackId,
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    storageBackend: ksvxAsset.storageBackend,
  });
}

async function handleJudgeBattleReplayUpload({
  req,
  store,
  mediaR2,
  board,
  privacyMode,
  nowMs,
}) {
  const bounded = await readBoundedTextBody(req, 24 * 1024 * 1024);
  if (!bounded.ok) {
    return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle replay upload exceeds 24 MiB cap" }, 413);
  }
  let body;
  try {
    body = JSON.parse(bounded.text);
  } catch (err) {
    return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_UPLOAD", error: "JSON object required" }, 400);
  }

  const batchId = String(body.batchId || "").trim();
  if (!batchId || !/^[A-Za-z0-9._:@/-]{1,96}$/.test(batchId)) {
    return jsonResponse({ ok: false, code: "INVALID_BATCH_ID", error: "Valid batchId is required" }, 400);
  }
  const matchId = String(body.matchId || "").trim();
  if (!matchId || matchId.includes("..") || !/^[A-Za-z0-9._-]{1,48}$/.test(matchId)) {
    return jsonResponse({ ok: false, code: "INVALID_MATCH_ID", error: "Valid matchId is required" }, 400);
  }
  const trackId = String(body.trackId || "").trim();
  if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
    return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId required" }, 400);
  }
  const racerCount = Number(body.racerCount);
  if (!Number.isInteger(racerCount) || racerCount < 2 || racerCount > 8) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATTLE_RACER_COUNT", error: "Battle replay requires racerCount integer in [2, 8]" },
      400,
    );
  }
  const engineId = String(body.engineId || "rekart_phys").trim();
  if (!VALID_ENGINE_IDS_SET.has(engineId)) {
    return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
  }
  const ksvxGzipB64 = typeof body.ksvxGzipBase64 === "string" ? body.ksvxGzipBase64.trim() : "";
  if (!ksvxGzipB64) {
    return jsonResponse({ ok: false, code: "MISSING_KSVX", error: "ksvxGzipBase64 is required" }, 400);
  }

  let ksvxGzipBytes;
  try {
    ksvxGzipBytes = base64ToBytes(ksvxGzipB64);
  } catch {
    return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvxGzipBase64" }, 400);
  }
  if (
    ksvxGzipBytes.byteLength < 20 ||
    ksvxGzipBytes.byteLength > MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES ||
    ksvxGzipBytes[0] !== 0x1f ||
    ksvxGzipBytes[1] !== 0x8b
  ) {
    return jsonResponse(
      { ok: false, code: "INVALID_KSVX_GZIP", error: "ksvxGzipBase64 must be a bounded gzip stream (<= 16 MiB)" },
      400,
    );
  }

  const actualGzSha = await sha256Hex(ksvxGzipBytes);
  const declaredGzSha = String(body.ksvxGzipSha256 || "").trim().toLowerCase();
  if (declaredGzSha && declaredGzSha !== actualGzSha) {
    return jsonResponse({ ok: false, code: "KSVX_GZIP_SHA_MISMATCH", error: "ksvxGzipSha256 mismatch" }, 400);
  }
  const ksvxSha256 = HEX_64_RX.test(String(body.ksvxSha256 || "").trim().toLowerCase())
    ? String(body.ksvxSha256).trim().toLowerCase()
    : actualGzSha;

  const replayId = await buildDeterministicBattleReplayId(board, batchId, matchId, trackId);
  if (!replayId) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Could not derive valid battle replayId" }, 400);
  }

  const ksvxAsset = await putPublicReplayBlob(mediaR2, store, {
    r2Key: `public/replays/${replayId}/${ksvxSha256.slice(0, 16)}.ksvx.gz`,
    kvKey: `replay_blob:${replayId}:ksvx_gz`,
    bytes: ksvxGzipBytes,
    contentType: "application/vnd.rekart.ksvx+json; charset=utf-8",
    contentEncoding: "gzip",
    contentDisposition: `attachment; filename="${replayId}.ksvx"`,
    cacheControl: "public, max-age=31536000, immutable",
    kvTtlSec: RETENTION_TTL_SECONDS,
  });
  ksvxAsset.gzipped = true;

  let ksvAsset = null;
  let ksvSha256 = null;
  let ksvBytesLen = 0;
  if (typeof body.ksvBase64 === "string" && body.ksvBase64.trim()) {
    let ksvBytes;
    try {
      ksvBytes = base64ToBytes(body.ksvBase64.trim());
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvBase64" }, 400);
    }
    if (ksvBytes.byteLength === 0 || ksvBytes.byteLength > MAX_REPLAY_KSV_BYTES) {
      return jsonResponse({ ok: false, code: "INVALID_KSV_SIZE", error: "ksvBase64 exceeds 1 MiB limit" }, 400);
    }
    const actualKsvSha = await sha256Hex(ksvBytes);
    const declaredKsvSha = String(body.ksvSha256 || "").trim().toLowerCase();
    if (declaredKsvSha && declaredKsvSha !== actualKsvSha) {
      return jsonResponse({ ok: false, code: "KSV_SHA_MISMATCH", error: "ksvSha256 mismatch" }, 400);
    }
    ksvSha256 = actualKsvSha;
    ksvBytesLen = ksvBytes.byteLength;
    ksvAsset = await putPublicReplayBlob(mediaR2, store, {
      r2Key: `public/replays/${replayId}/${ksvSha256.slice(0, 16)}.ksv`,
      kvKey: `replay_blob:${replayId}:ksv`,
      bytes: ksvBytes,
      contentType: "application/octet-stream",
      contentDisposition: `attachment; filename="${replayId}.ksv"`,
      cacheControl: "public, max-age=31536000, immutable",
      kvTtlSec: RETENTION_TTL_SECONDS,
    });
  }

  const finishTimeMs =
    Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  const durationMs =
    Number.isFinite(Number(body.durationMs)) && Number(body.durationMs) > 0
      ? Math.round(Number(body.durationMs))
      : finishTimeMs;
  const championTeam =
    String(body.championTeam || body.team || "battle-field").trim().slice(0, 64) || "battle-field";
  const participants = Array.isArray(body.participants)
    ? [...new Set(body.participants.map((p) => String(p || "").trim().slice(0, 64)).filter(Boolean))].slice(0, 8)
    : [];
  const roundNumber =
    Number.isInteger(Number(body.roundNumber)) && Number(body.roundNumber) >= 1
      ? Number(body.roundNumber)
      : null;

  const replayMeta = {
    replayId,
    replayKind: "battle_match",
    submissionId: null,
    batchId,
    matchId,
    ...(roundNumber !== null ? { roundNumber } : {}),
    racerCount,
    participants,
    status: "staged",
    privacyMode: privacyMode || PRIVACY_MODE_STANDARD,
    board,
    trackId,
    team: championTeam,
    kartId: String(body.kartId || "demo_kart").slice(0, 80),
    engineId,
    engineSha256: HEX_64_RX.test(String(body.engineSha256 || "").trim().toLowerCase())
      ? String(body.engineSha256).trim().toLowerCase()
      : "",
    laps: Math.max(1, Math.trunc(Number(body.laps) || 1)),
    stepDtMs: Number.isFinite(Number(body.stepDtMs)) && Number(body.stepDtMs) > 0 ? Number(body.stepDtMs) : 16,
    durationMs,
    finishTimeMs,
    frameCount: Math.max(0, Math.trunc(Number(body.frameCount) || 0)),
    tasTag: "AI",
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxBytes: Math.max(0, Math.trunc(Number(body.ksvxBytes) || ksvxGzipBytes.byteLength)),
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvxAsset,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    ksvAsset,
    videoAsset: null,
    videoChaseAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    stagedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  await Promise.all([
    store.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
    store.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
      expirationTtl: RETENTION_TTL_SECONDS,
    }),
  ]);

  return jsonResponse({
    ok: true,
    replayId,
    board,
    batchId,
    matchId,
    trackId,
    racerCount,
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    storageBackend: ksvxAsset.storageBackend,
  });
}

function authenticateAdminOrJudgeRequest(req, env) {
  const apiAdminToken = String(env.API_ADMIN_TOKEN || "").trim();
  const arenaAdminToken = String(env.ARENA_ADMIN_TOKEN || "").trim();
  const judgeSecret = String(env.JUDGE_RUNNER_SECRET || "").trim();
  const hasAny =
    apiAdminToken.length >= 16 || arenaAdminToken.length >= 16 || judgeSecret.length >= 16;
  if (!hasAny) {
    return {
      ok: false,
      status: 503,
      code: "ADMIN_AUTH_NOT_CONFIGURED",
      error: "Neither API_ADMIN_TOKEN nor JUDGE_RUNNER_SECRET is configured on gateway",
    };
  }
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return { ok: false, status: 401, code: "ADMIN_AUTH_REQUIRED", error: "Bearer secret required" };
  }
  const tok = match[1];
  const okApiAdmin = apiAdminToken.length >= 16 && constantTimeStrEqual(tok, apiAdminToken);
  const okArenaAdmin = arenaAdminToken.length >= 16 && constantTimeStrEqual(tok, arenaAdminToken);
  const okJudge = judgeSecret.length >= 16 && constantTimeStrEqual(tok, judgeSecret);
  if (!okApiAdmin && !okArenaAdmin && !okJudge) {
    return { ok: false, status: 401, code: "ADMIN_AUTH_INVALID", error: "Invalid admin/judge Bearer secret" };
  }
  return { ok: true };
}

async function enqueueStandardJudgeJob(store, meta) {
  if (!store || !meta || meta.privacyMode !== PRIVACY_MODE_STANDARD) return;
  const rawQueue = await kvReadJson(store, JUDGE_QUEUE_STANDARD_KEY);
  const queue = Array.isArray(rawQueue) ? rawQueue : [];
  if (queue.some((item) => item && item.submissionId === meta.submissionId)) return;
  queue.push({
    submissionId: meta.submissionId,
    board: meta.board,
    trackId: meta.trackId || null,
    team: meta.team,
    phase: meta.phase || "phase0_prep",
    enqueuedAt: meta.receivedAt,
    status: "queued",
    claimedBy: null,
    claimedAt: null,
    leaseExpiresAt: 0,
    attempts: 0,
  });
  await store.put(JUDGE_QUEUE_STANDARD_KEY, JSON.stringify(queue.slice(-MAX_JUDGE_QUEUE_LENGTH)));
}

async function enqueueConfidentialJudgeJob(store, meta) {
  if (!store || !meta || meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL) return;
  const rawQueue = await kvReadJson(store, JUDGE_QUEUE_CONFIDENTIAL_KEY);
  const queue = Array.isArray(rawQueue) ? rawQueue : [];
  if (queue.some((item) => item && item.submissionId === meta.submissionId)) return;
  queue.push({
    submissionId: meta.submissionId,
    board: meta.board,
    trackId: meta.trackId || null,
    team: meta.team,
    phase: meta.phase || "phase0_prep",
    enqueuedAt: meta.receivedAt,
    status: "queued",
    claimedBy: null,
    claimedAt: null,
    leaseExpiresAt: 0,
    attempts: 0,
  });
  await store.put(JUDGE_QUEUE_CONFIDENTIAL_KEY, JSON.stringify(queue.slice(-MAX_JUDGE_QUEUE_LENGTH)));
}

async function removeSubmissionFromJudgeQueue(store, submissionId, queueKey = JUDGE_QUEUE_STANDARD_KEY) {
  if (!store || !submissionId) return;
  const rawQueue = await kvReadJson(store, queueKey);
  if (!Array.isArray(rawQueue) || rawQueue.length === 0) return;
  const next = rawQueue.filter((item) => item && item.submissionId !== submissionId);
  if (next.length !== rawQueue.length) {
    await store.put(queueKey, JSON.stringify(next));
  }
}

const GITHUB_REPO_SLUG_RX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const DAILY_DISPATCH_SCHEDULES_UTC8 = Object.freeze([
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
const DAILY_DISPATCH_KV_TTL_SEC = 48 * 3600;

async function dispatchDailyScheduledJobs({ store, env, fetchImpl, nowMs }) {
  const repo = String((env && env.JUDGE_DISPATCH_REPO) || "").trim();
  const token = String((env && env.GITHUB_DISPATCH_TOKEN) || "").trim();
  if (!store || !repo || !token || !GITHUB_REPO_SLUG_RX.test(repo)) {
    return { skipped: true, dispatched: [], alreadySent: [], failed: [] };
  }
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const dateUtc8 = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
  const minuteOfDayUtc8 = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const url = `https://api.github.com/repos/${repo}/dispatches`;
  const dispatched = [];
  const alreadySent = [];
  const failed = [];

  for (const job of DAILY_DISPATCH_SCHEDULES_UTC8) {
    const startMin = job.hourUtc8 * 60 + job.minuteUtc8;
    const endMin = startMin + job.windowMinutes;
    if (minuteOfDayUtc8 < startMin || minuteOfDayUtc8 >= endMin) continue;

    const dedupKey = `daily_dispatch:${job.id}:${dateUtc8}`;
    const existing = await kvReadJson(store, dedupKey);
    if (existing && existing.dispatchedAt) {
      alreadySent.push(job.id);
      continue;
    }

    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          event_type: job.eventType,
          client_payload: {
            scheduleId: job.id,
            dateUtc8,
            triggeredAt: new Date(nowMs).toISOString(),
            source: "cloudflare_worker_cron",
          },
        }),
      });
      if (res && res.ok) {
        await store.put(
          dedupKey,
          JSON.stringify({
            scheduleId: job.id,
            eventType: job.eventType,
            dateUtc8,
            dispatchedAt: new Date(nowMs).toISOString(),
          }),
          { expirationTtl: DAILY_DISPATCH_KV_TTL_SEC }
        );
        dispatched.push(job.id);
      } else {
        failed.push({ id: job.id, status: res ? res.status : 0 });
      }
    } catch {
      failed.push({ id: job.id, status: 0 });
    }
  }

  return { skipped: false, dateUtc8, dispatched, alreadySent, failed };
}

function triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, payload) {
  const repo = String(env.JUDGE_DISPATCH_REPO || "").trim();
  const token = String(env.GITHUB_DISPATCH_TOKEN || "").trim();
  if (!repo || !token || !GITHUB_REPO_SLUG_RX.test(repo)) return;
  const eventType = String(env.JUDGE_DISPATCH_EVENT || "standard_submission_queued").trim() || "standard_submission_queued";
  const url = `https://api.github.com/repos/${repo}/dispatches`;
  const promise = Promise.resolve()
    .then(() =>
      fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          event_type: eventType,
          client_payload: {
            submissionId: payload.submissionId,
            board: payload.board,
            trackId: payload.trackId || null,
            team: payload.team,
          },
        }),
      })
    )
    .catch(() => {
      // Non-fatal: cron fallback on the private ops runner will still drain judge_queue:standard.
    });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
  }
}

function leaderboardStorageKey(phase, board, trackId) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  if (board === "single_tt") {
    const cleanTrack = String(trackId || DEFAULT_SINGLE_TT_TRACK).trim();
    return `lb:${cleanPhase}:single_tt:${cleanTrack}`;
  }
  return `lb:${cleanPhase}:${board}`;
}

function scoredTracksStorageKey(phase) {
  return `lb_scored_tracks:${String(phase || "phase0_prep").trim()}`;
}

function normalizeTasTag(raw) {
  const s = String(raw || "AI").trim().toUpperCase();
  return s === "TAS" ? "TAS" : "AI";
}

function sanitizeTrackResultsSummary(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 160).map((item) => ({
    trackId: String((item && item.trackId) || "").slice(0, 64),
    finished: Boolean(item && item.finished === true),
    finishTimeMs:
      item && item.finished === true && Number.isFinite(Number(item.finishTimeMs)) && Number(item.finishTimeMs) > 0
        ? Math.round(Number(item.finishTimeMs))
        : null,
    attempts: Number.isFinite(Number(item && item.attempts)) ? Math.max(0, Math.trunc(Number(item.attempts))) : null,
    ...(item && item.reason ? { reason: String(item.reason).slice(0, 160) } : {}),
  }));
}

async function resolveTeamProfileSnapshot(store, teamLower, nowMs) {
  const out = {
    teamDisplay: teamLower,
    preferredDriverId: null,
    preferredColorId: null,
  };
  if (!store) return out;
  try {
    const reg = await loadTeamsRegistryKv(store, nowMs);
    const hit = reg.teams.find((t) => String((t && t.teamSlug) || "").toLowerCase() === teamLower);
    if (hit) {
      if (hit.teamSlug) out.teamDisplay = String(hit.teamSlug);
      const drv = validateArenaDriverPreferenceInput(hit.preferredDriverId);
      if (drv.ok && drv.value) out.preferredDriverId = drv.value;
      const col = validateArenaColorPreferenceInput(hit.preferredColorId);
      if (col.ok && col.value !== null) out.preferredColorId = col.value;
    }
  } catch {
    // Fallback to lowercase team slug & null preferences
  }
  return out;
}

async function resolveTeamDisplaySlug(store, teamLower, nowMs) {
  const snap = await resolveTeamProfileSnapshot(store, teamLower, nowMs);
  return snap.teamDisplay;
}

function parseSubmissionAppearancePreferences(body) {
  const hasDriver = Boolean(
    body && (Object.prototype.hasOwnProperty.call(body, "driverId") || Object.prototype.hasOwnProperty.call(body, "preferredDriverId"))
  );
  let explicitDriverId = null;
  if (hasDriver) {
    const rawDrv = Object.prototype.hasOwnProperty.call(body, "driverId") ? body.driverId : body.preferredDriverId;
    const drvCheck = validateArenaDriverPreferenceInput(rawDrv);
    if (!drvCheck.ok) {
      return { ok: false, code: "INVALID_DRIVER_ID", error: drvCheck.error };
    }
    explicitDriverId = drvCheck.value;
  }
  const hasColor = Boolean(
    body && (Object.prototype.hasOwnProperty.call(body, "officialColorId") || Object.prototype.hasOwnProperty.call(body, "preferredColorId"))
  );
  let explicitColorId = null;
  if (hasColor) {
    const rawCol = Object.prototype.hasOwnProperty.call(body, "officialColorId") ? body.officialColorId : body.preferredColorId;
    const colCheck = validateArenaColorPreferenceInput(rawCol);
    if (!colCheck.ok) {
      return { ok: false, code: "INVALID_OFFICIAL_COLOR_ID", error: colCheck.error };
    }
    explicitColorId = colCheck.value;
  }
  return { ok: true, hasDriver, explicitDriverId, hasColor, explicitColorId };
}

function sanitizeTasTiming(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tmRaw = typeof raw.timingMode === "string" ? raw.timingMode.trim().toLowerCase() : "";
  const timingMode = tmRaw === "fixed" || tmRaw === "variable" ? tmRaw : null;
  const stepDtMs =
    raw.stepDtMs === null
      ? null
      : (Number.isInteger(Number(raw.stepDtMs)) && Number(raw.stepDtMs) >= 1 && Number(raw.stepDtMs) <= 500
          ? Math.trunc(Number(raw.stepDtMs))
          : undefined);
  const sampleRateHz =
    Number.isFinite(Number(raw.sampleRateHz)) && Number(raw.sampleRateHz) > 0
      ? Math.round(Number(raw.sampleRateHz) * 100) / 100
      : undefined;
  const effectiveSampleRateHz =
    Number.isFinite(Number(raw.effectiveSampleRateHz)) && Number(raw.effectiveSampleRateHz) > 0
      ? Math.round(Number(raw.effectiveSampleRateHz) * 100) / 100
      : undefined;
  const hasActionEvents = typeof raw.hasActionEvents === "boolean" ? raw.hasActionEvents : undefined;
  if (!timingMode && stepDtMs === undefined && sampleRateHz === undefined && effectiveSampleRateHz === undefined) {
    return null;
  }
  return {
    ...(timingMode ? { timingMode } : {}),
    ...(stepDtMs !== undefined ? { stepDtMs } : {}),
    ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
    ...(effectiveSampleRateHz !== undefined ? { effectiveSampleRateHz } : {}),
    ...(hasActionEvents !== undefined ? { hasActionEvents } : {}),
  };
}

function normalizeSubmissionKind(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return s === "tas" ? "tas" : "model";
}

async function upsertTimeTrialLeaderboardEntry(store, entry, nowMs, opts = {}) {
  if (!store || !TIME_TRIAL_BOARD_IDS.has(entry.board)) return null;
  const key = leaderboardStorageKey(entry.phase, entry.board, entry.trackId);
  const existingDoc = await kvReadJson(store, key);
  const beforeEntries = existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries.slice() : [];
  const entries = beforeEntries.slice();
  const normTeam = String(entry.team || "").toLowerCase();
  const displayTeam = opts.displayTeam || (await resolveTeamDisplaySlug(store, normTeam, nowMs));
  const candidateTag = normalizeTasTag(entry.tasTag);
  const candidateDecisionDt =
    candidateTag === "AI" ? normalizeDecisionStepDtMs(entry.decisionStepDtMs, 16) : null;
  const candidateEntryKey = leaderboardEntryKey(normTeam, candidateTag, candidateDecisionDt);
  // Key per-team best independently by `(teamKey, "AI", decisionStepDtMs)` & `(teamKey, "TAS")`
  // so different AI intervals (8ms / 16ms / 32ms ...) and TAS records never overwrite each other!
  const idx = entries.findIndex(
    (e) => leaderboardEntryKey(e && (e.teamKey || e.team), e && e.tasTag, e && e.decisionStepDtMs) === candidateEntryKey
  );

  const cleanTasTiming = candidateTag === "TAS" ? sanitizeTasTiming(entry.tasTiming) : null;
  const cleanReplayId = entry.replayId ? sanitizeReplayId(entry.replayId) : null;
  const cleanReplayCount =
    Number.isInteger(Number(entry.replayCount)) && Number(entry.replayCount) >= 1
      ? Math.min(160, Number(entry.replayCount))
      : 1;
  const candidate = {
    teamKey: normTeam,
    team: displayTeam,
    finishTimeMs: Math.round(Number(entry.finishTimeMs)),
    tasTag: candidateTag,
    ...(candidateDecisionDt !== null ? { decisionStepDtMs: candidateDecisionDt } : {}),
    ...(cleanTasTiming ? { tasTiming: cleanTasTiming } : {}),
    submissionId: entry.submissionId,
    kartId: entry.kartId || null,
    ...(cleanReplayId
      ? {
          replayId: cleanReplayId,
          ...(entry.hasKsv === false ? { hasKsv: false } : { hasKsv: true }),
          ...(cleanReplayCount > 1 ? { replayCount: cleanReplayCount } : {}),
        }
      : {}),
    evaluatedAt: entry.evaluatedAt,
  };

  let updated = false;
  if (idx === -1) {
    entries.push(candidate);
    updated = true;
  } else {
    const prev = entries[idx];
    const prevMs = Number(prev.finishTimeMs);
    if (!Number.isFinite(prevMs) || candidate.finishTimeMs < prevMs) {
      entries[idx] = candidate;
      updated = true;
    } else if (prev.team !== displayTeam) {
      entries[idx] = { ...prev, team: displayTeam };
      updated = true;
    }
  }

  entries.sort((a, b) => {
    const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
    if (dt !== 0) return dt;
    const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
    if (tagDiff !== 0) return tagDiff;
    return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
  });

  const nextDoc = {
    schema: LEADERBOARD_SCHEMA,
    phase: entry.phase,
    board: entry.board,
    ...(entry.board === "single_tt" ? { trackId: entry.trackId || DEFAULT_SINGLE_TT_TRACK } : {}),
    updatedAt: entry.evaluatedAt,
    entries,
  };
  if (!existingDoc || updated) {
    await store.put(key, JSON.stringify(nextDoc));
  }

  if (entry.board === "single_tt" && !opts.skipScoredTracksUpdate) {
    const tKey = scoredTracksStorageKey(entry.phase);
    const existingTracks = (await kvReadJson(store, tKey)) || [];
    const set = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(existingTracks) ? existingTracks : [])]);
    set.add(entry.trackId || DEFAULT_SINGLE_TT_TRACK);
    await store.put(tKey, JSON.stringify([...set]));
  }

  // Rank independently by (teamKey, "AI", decisionStepDtMs) & (teamKey, "TAS")
  const bestPerEntry = [];
  const seenEntryKeys = new Set();
  for (const row of entries) {
    const tk = String((row && row.teamKey) || (row && row.team) || "").toLowerCase();
    const ek = leaderboardEntryKey(tk, row && row.tasTag, row && row.decisionStepDtMs);
    if (!ek || seenEntryKeys.has(ek)) continue;
    seenEntryKeys.add(ek);
    bestPerEntry.push(row);
  }
  const ranked = assignLeaderboardTiers(bestPerEntry).entries;
  const myRow =
    ranked.find(
      (r) => leaderboardEntryKey(r.teamKey || r.team, r.tasTag, r.decisionStepDtMs) === candidateEntryKey
    ) || null;
  const highlightEvent = detectBoardHighlight({
    phase: entry.phase,
    board: entry.board,
    trackId: entry.board === "single_tt" ? (entry.trackId || DEFAULT_SINGLE_TT_TRACK) : null,
    beforeEntries,
    afterEntries: entries,
    candidate,
    updated,
    nowMs,
  });
  return {
    updated,
    tasTag: candidateTag,
    rank: myRow ? myRow.rank : null,
    tier: myRow ? myRow.tier : null,
    totalEntries: ranked.length,
    highlightEvent,
  };
}

function createKvMultiPartStream(store, blobId, partCount, initialChunk, binPrefix = "pkg_bin") {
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

async function resolveOptionalLeaderboardOwnedTeams(req, env, store, nowMs) {
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1];

  if (token.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok || !store) return null;
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const owned = new Set();
    for (const t of registry.teams) {
      if (t && t.seeded !== true && t.ownerHash === sess.ownerHash && t.teamSlug) {
        owned.add(String(t.teamSlug).toLowerCase());
      }
    }
    return owned.size > 0 ? owned : null;
  }

  if (token.startsWith(`${TOKEN_PREFIX}.`)) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (auth.ok && auth.role === "team" && auth.team) {
      return new Set([String(auth.team).toLowerCase()]);
    }
  }

  return null;
}

function buildPublicLeaderboardPayload({
  boardDoc,
  seasonPhase,
  board,
  trackId,
  tasFilter,
  scoredSingleTrackIds,
  ownedTeamKeys = null,
}) {
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  // Fail-closed: expose public exact times ONLY when explicitly running in `phase1_live`.
  // Before Stage 1, authenticated owners can still view their own teams' finishTimeMs.
  const isWarmup = cleanPhase !== "phase1_live";
  const ownedSet = ownedTeamKeys instanceof Set && ownedTeamKeys.size > 0 ? ownedTeamKeys : null;
  const rawEntries = boardDoc && Array.isArray(boardDoc.entries) ? boardDoc.entries : [];
  const isBattleBoard = BATTLE_BOARD_IDS.has(board);
  if (isBattleBoard) {
    const sortedMatches =
      tasFilter === "tas"
        ? []
        : rawEntries
            .filter((e) => e && Number.isFinite(Number(e.rating)))
            .slice()
            .sort((a, b) => {
              const dr = Number(b.rating) - Number(a.rating);
              if (dr !== 0) return dr;
              const dw = (Number(b.wins) || 0) - (Number(a.wins) || 0);
              if (dw !== 0) return dw;
              const dt = String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
              if (dt !== 0) return dt;
              return String(a.teamKey || a.team || "").localeCompare(String(b.teamKey || b.team || ""));
            });

    const filtered = [];
    const seenTeams = new Set();
    for (const row of sortedMatches) {
      const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
      if (!tk || seenTeams.has(tk)) continue;
      seenTeams.add(tk);
      filtered.push(row);
    }

    const tiered = assignLeaderboardTiers(filtered).entries;
    const publicEntries = tiered.map((row) => {
      const rowTeamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
      const isMine = Boolean(ownedSet && rowTeamKey && ownedSet.has(rowTeamKey));
      const ratingNum = Number(row.rating);
      const decisionDt = normalizeDecisionStepDtMs(row.decisionStepDtMs, 16);
      return {
        rank: row.rank,
        tier: row.tier,
        team: String(row.team || row.teamKey || ""),
        rating: Math.round(ratingNum),
        ratingExact: Math.round(ratingNum * 100) / 100,
        ...(Number.isFinite(Number(row.ratingDelta))
          ? { ratingDelta: Math.round(Number(row.ratingDelta) * 100) / 100 }
          : {}),
        ...(Number.isFinite(Number(row.matches)) && Number(row.matches) >= 0
          ? { matches: Math.trunc(Number(row.matches)) }
          : {}),
        ...(Number.isFinite(Number(row.wins)) && Number(row.wins) >= 0
          ? { wins: Math.trunc(Number(row.wins)) }
          : {}),
        ...(isMine ? { isMine: true } : {}),
        tasTag: "AI",
        decisionStepDtMs: decisionDt,
        kartId: row.kartId || null,
        submissionId: row.submissionId || null,
        evaluatedAt: row.evaluatedAt || null,
      };
    });

    const trackSet = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredSingleTrackIds) ? scoredSingleTrackIds : [])]);
    return {
      ok: true,
      schema: LEADERBOARD_SCHEMA,
      phase: seasonPhase,
      warmupRankOnly: isWarmup,
      board,
      tasFilter,
      updatedAt: (boardDoc && boardDoc.updatedAt) || null,
      lastBatchId: (boardDoc && boardDoc.lastBatchId) || null,
      count: publicEntries.length,
      entries: publicEntries,
      scoredSingleTrackIds: [...trackSet],
    };
  }

  const sortedMatches = rawEntries
    .filter((e) => {
      if (!e || !Number.isFinite(Number(e.finishTimeMs)) || Number(e.finishTimeMs) <= 0) return false;
      const tag = normalizeTasTag(e.tasTag);
      if (tasFilter === "ai") return tag === "AI";
      if (tasFilter === "tas") return tag === "TAS";
      return true;
    })
    .slice()
    .sort((a, b) => {
      const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
      if (dt !== 0) return dt;
      const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
      if (tagDiff !== 0) return tagDiff;
      return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
    });

  // Key independently by `(teamKey, "AI", decisionStepDtMs)` & `(teamKey, "TAS")` in ALL views
  // ("all", "ai", "tas") so a team's 8ms / 16ms / 32ms AI and TAS records never hide each other.
  const filtered = [];
  const seenEntryKeys = new Set();
  for (const row of sortedMatches) {
    const tk = String(row.teamKey || row.team || "").toLowerCase();
    const ek = leaderboardEntryKey(tk, row.tasTag, row.decisionStepDtMs);
    if (ek && seenEntryKeys.has(ek)) continue;
    if (ek) seenEntryKeys.add(ek);
    filtered.push(row);
  }

  const tiered = assignLeaderboardTiers(filtered).entries;
  const publicEntries = tiered.map((row) => {
    const rowTeamKey = String(row.teamKey || row.team || "").toLowerCase();
    const isMine = Boolean(ownedSet && rowTeamKey && ownedSet.has(rowTeamKey));
    const rowTag = normalizeTasTag(row.tasTag);
    const rowDecisionDt = rowTag === "AI" ? normalizeDecisionStepDtMs(row.decisionStepDtMs, 16) : null;
    const rowReplayId = row.replayId ? sanitizeReplayId(row.replayId) : null;
    const replayFields = rowReplayId
      ? {
          replayId: rowReplayId,
          ksvxUrl: `/v1/replays/${encodeURIComponent(rowReplayId)}/ksvx`,
          ksvUrl: row.hasKsv === false ? null : `/v1/replays/${encodeURIComponent(rowReplayId)}/ksv`,
          ...(Number.isInteger(row.replayCount) && row.replayCount > 1 ? { replayCount: row.replayCount } : {}),
        }
      : {};
    if (isWarmup) {
      return {
        rank: row.rank,
        tier: row.tier,
        team: String(row.team || row.teamKey || ""),
        kartId: row.kartId || null,
        ...(isMine
          ? {
              finishTimeMs: Math.round(Number(row.finishTimeMs)),
              isMine: true,
              ...replayFields,
            }
          : {}),
        tasTag: rowTag,
        ...(rowDecisionDt !== null ? { decisionStepDtMs: rowDecisionDt } : {}),
        ...(rowTag === "TAS" && row.tasTiming ? { tasTiming: row.tasTiming } : {}),
        evaluatedAt: row.evaluatedAt || null,
      };
    }
    return {
      rank: row.rank,
      tier: row.tier,
      team: String(row.team || row.teamKey || ""),
      finishTimeMs: Math.round(Number(row.finishTimeMs)),
      ...(isMine ? { isMine: true } : {}),
      tasTag: rowTag,
      ...(rowDecisionDt !== null ? { decisionStepDtMs: rowDecisionDt } : {}),
      ...(rowTag === "TAS" && row.tasTiming ? { tasTiming: row.tasTiming } : {}),
      kartId: row.kartId || null,
      submissionId: row.submissionId || null,
      ...replayFields,
      evaluatedAt: row.evaluatedAt || null,
    };
  });

  const trackSet = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredSingleTrackIds) ? scoredSingleTrackIds : [])]);
  return {
    ok: true,
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    warmupRankOnly: isWarmup,
    board,
    ...(board === "single_tt" ? { trackId: trackId || DEFAULT_SINGLE_TT_TRACK } : {}),
    tasFilter,
    updatedAt: (boardDoc && boardDoc.updatedAt) || null,
    count: publicEntries.length,
    entries: publicEntries,
    scoredSingleTrackIds: [...trackSet],
  };
}

async function publishBattleLeaderboardResults({
  store,
  seasonPhase,
  board,
  body,
  nowMs,
  defaultRunnerId,
}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATTLE_RESULTS", error: "Battle results payload must be a JSON object" },
      400
    );
  }
  const rawEntries = body.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length < 1 || rawEntries.length > 64) {
    return jsonResponse(
      {
        ok: false,
        code: "INVALID_BATTLE_RESULTS",
        error: "Battle results require `entries` array with 1..64 participants",
      },
      400
    );
  }
  const batchId =
    body.batchId !== undefined && body.batchId !== null && String(body.batchId).trim()
      ? String(body.batchId).trim().slice(0, 96)
      : null;
  if (batchId && !/^[A-Za-z0-9._:@/-]{1,96}$/.test(batchId)) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATCH_ID", error: "batchId contains disallowed characters" },
      400
    );
  }
  const rounds =
    body.rounds !== undefined && body.rounds !== null
      ? Number(body.rounds)
      : null;
  if (rounds !== null && (!Number.isInteger(rounds) || rounds < 0 || rounds > 1000)) {
    return jsonResponse(
      { ok: false, code: "INVALID_ROUNDS", error: "rounds must be an integer in [0, 1000]" },
      400
    );
  }
  const replaceAll = body.replaceAll === true;
  const runnerId =
    String(body.runnerId || defaultRunnerId || "judge-runner").trim().slice(0, 64) ||
    "judge-runner";
  let evaluatedAt = new Date(nowMs).toISOString();
  if (body.evaluatedAt !== undefined && body.evaluatedAt !== null && String(body.evaluatedAt).trim()) {
    const parsedMs = Date.parse(String(body.evaluatedAt).trim());
    if (!Number.isFinite(parsedMs)) {
      return jsonResponse(
        { ok: false, code: "INVALID_EVALUATED_AT", error: "evaluatedAt must be a valid ISO-8601 timestamp" },
        400
      );
    }
    evaluatedAt = new Date(parsedMs).toISOString();
  }

  const lbKey = leaderboardStorageKey(seasonPhase, board, null);
  const [poolDoc, existingDoc, registry] = await Promise.all([
    loadBattlePoolDoc(store, seasonPhase, board),
    kvReadJson(store, lbKey),
    loadTeamsRegistryKv(store, nowMs),
  ]);

  const recentBatchIds = Array.isArray(existingDoc && existingDoc.recentBatchIds)
    ? existingDoc.recentBatchIds.map((x) => String(x || "").trim()).filter(Boolean)
    : existingDoc && existingDoc.lastBatchId
      ? [String(existingDoc.lastBatchId)]
      : [];
  if (batchId && recentBatchIds.includes(batchId)) {
    const replayPayload = buildPublicLeaderboardPayload({
      boardDoc: existingDoc,
      seasonPhase,
      board,
      trackId: null,
      tasFilter: "all",
      scoredSingleTrackIds: [],
    });
    return jsonResponse({
      ok: true,
      idempotent: true,
      schema: LEADERBOARD_SCHEMA,
      phase: seasonPhase,
      board,
      batchId,
      rounds: existingDoc && Number.isInteger(existingDoc.lastRounds) ? existingDoc.lastRounds : rounds,
      runnerId: (existingDoc && existingDoc.lastRunnerId) || runnerId,
      updatedAt: (existingDoc && existingDoc.updatedAt) || evaluatedAt,
      count: replayPayload.count,
      entries: replayPayload.entries,
    });
  }

  const displayByTeamKey = new Map();
  for (const t of (registry && Array.isArray(registry.teams) ? registry.teams : [])) {
    if (t && t.teamSlug) {
      displayByTeamKey.set(String(t.teamSlug).toLowerCase(), String(t.teamSlug));
    }
  }

  const existingByTeam = new Map();
  for (const row of (existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries : [])) {
    if (!row || typeof row !== "object") continue;
    const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
    if (tk) existingByTeam.set(tk, row);
  }

  const poolSlots = (poolDoc && poolDoc.slots && typeof poolDoc.slots === "object") ? poolDoc.slots : {};
  const rosterStatus = await computeBattleRosterStatus(poolDoc, existingDoc);
  const seenIncomingTeams = new Set();
  const nextByTeam = replaceAll ? new Map() : new Map(existingByTeam);
  let hasNewOrUpdatedSubmission = rosterStatus.pendingNewModelsCount > 0;

  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BATTLE_RESULTS", error: `entries[${i}] must be an object` },
        400
      );
    }
    const rawTeam = String(item.team || item.teamId || "").trim();
    if (!rawTeam || !isValidTeamSlug(rawTeam)) {
      return jsonResponse(
        { ok: false, code: "INVALID_TEAM", error: `entries[${i}] has invalid team slug "${rawTeam}"` },
        400
      );
    }
    const teamKey = rawTeam.toLowerCase();
    if (seenIncomingTeams.has(teamKey)) {
      return jsonResponse(
        { ok: false, code: "DUPLICATE_TEAM", error: `Duplicate team "${rawTeam}" in battle results` },
        400
      );
    }
    seenIncomingTeams.add(teamKey);

    const ratingVal = Number(item.rating);
    if (!Number.isFinite(ratingVal) || ratingVal < 0 || ratingVal > 10000) {
      return jsonResponse(
        { ok: false, code: "INVALID_RATING", error: `entries[${i}] rating must be a finite number in [0, 10000]` },
        400
      );
    }
    const ratingExact = Math.round(ratingVal * 100) / 100;

    let ratingDelta = null;
    if (item.ratingDelta !== undefined && item.ratingDelta !== null) {
      const d = Number(item.ratingDelta);
      if (!Number.isFinite(d) || d < -5000 || d > 5000) {
        return jsonResponse(
          { ok: false, code: "INVALID_RATING_DELTA", error: `entries[${i}] ratingDelta must be finite in [-5000, 5000]` },
          400
        );
      }
      ratingDelta = Math.round(d * 100) / 100;
    } else if (item.ratingBefore !== undefined && item.ratingBefore !== null) {
      const before = Number(item.ratingBefore);
      if (!Number.isFinite(before) || before < 0 || before > 10000) {
        return jsonResponse(
          { ok: false, code: "INVALID_RATING_BEFORE", error: `entries[${i}] ratingBefore must be finite in [0, 10000]` },
          400
        );
      }
      ratingDelta = Math.round((ratingExact - before) * 100) / 100;
    }

    const prevRow = existingByTeam.get(teamKey) || null;
    const poolSlot = poolSlots[teamKey] || null;

    let matches = prevRow && Number.isFinite(Number(prevRow.matches)) ? Math.trunc(Number(prevRow.matches)) : null;
    if (item.matches !== undefined && item.matches !== null) {
      const m = Number(item.matches);
      if (!Number.isInteger(m) || m < 0 || m > 1_000_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_MATCHES", error: `entries[${i}] matches must be an integer in [0, 1000000]` },
          400
        );
      }
      matches = m;
    } else if (item.matchesDelta !== undefined && item.matchesDelta !== null) {
      const md = Number(item.matchesDelta);
      if (!Number.isInteger(md) || md < 0 || md > 10_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_MATCHES", error: `entries[${i}] matchesDelta must be an integer in [0, 10000]` },
          400
        );
      }
      matches = (matches || 0) + md;
    }

    let wins = prevRow && Number.isFinite(Number(prevRow.wins)) ? Math.trunc(Number(prevRow.wins)) : null;
    if (item.wins !== undefined && item.wins !== null) {
      const w = Number(item.wins);
      if (!Number.isInteger(w) || w < 0 || w > 1_000_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_WINS", error: `entries[${i}] wins must be an integer in [0, 1000000]` },
          400
        );
      }
      wins = w;
    } else if (item.winsDelta !== undefined && item.winsDelta !== null) {
      const wd = Number(item.winsDelta);
      if (!Number.isInteger(wd) || wd < 0 || wd > 10_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_WINS", error: `entries[${i}] winsDelta must be an integer in [0, 10000]` },
          400
        );
      }
      wins = (wins || 0) + wd;
    }
    if (matches !== null && wins !== null && wins > matches) {
      return jsonResponse(
        { ok: false, code: "INVALID_WINS", error: `entries[${i}] wins (${wins}) cannot exceed matches (${matches})` },
        400
      );
    }

    let submissionId = null;
    if (item.submissionId !== undefined && item.submissionId !== null && String(item.submissionId).trim()) {
      const sid = String(item.submissionId).trim();
      if (!VALID_SUB_ID_RX.test(sid)) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ID", error: `entries[${i}] has invalid submissionId "${sid}"` },
          400
        );
      }
      submissionId = sid;
    } else if (poolSlot && poolSlot.submissionId) {
      submissionId = String(poolSlot.submissionId);
    } else if (prevRow && prevRow.submissionId) {
      submissionId = String(prevRow.submissionId);
    }

    let decisionStepDtMs = null;
    if (item.decisionStepDtMs !== undefined && item.decisionStepDtMs !== null) {
      const validatedDt = normalizeDecisionStepDtMs(item.decisionStepDtMs, null);
      if (validatedDt === null) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_DECISION_STEP_DT",
            error: `entries[${i}] decisionStepDtMs must be a positive integer multiple of 8 in [8, 496]`,
          },
          400
        );
      }
      decisionStepDtMs = validatedDt;
    } else if (poolSlot && poolSlot.decisionStepDtMs !== undefined && poolSlot.decisionStepDtMs !== null) {
      decisionStepDtMs = normalizeDecisionStepDtMs(poolSlot.decisionStepDtMs, 16);
    } else if (prevRow && prevRow.decisionStepDtMs !== undefined && prevRow.decisionStepDtMs !== null) {
      decisionStepDtMs = normalizeDecisionStepDtMs(prevRow.decisionStepDtMs, 16);
    } else {
      decisionStepDtMs = 16;
    }

    const rawKart =
      item.kartId !== undefined && item.kartId !== null && String(item.kartId).trim()
        ? String(item.kartId).trim().slice(0, 64)
        : (poolSlot && poolSlot.kartId) || (prevRow && prevRow.kartId) || null;

    const displayTeam =
      displayByTeamKey.get(teamKey) ||
      (poolSlot && poolSlot.team) ||
      (prevRow && prevRow.team) ||
      rawTeam;

    if (
      !prevRow ||
      (submissionId && String(prevRow.submissionId || "") !== submissionId)
    ) {
      hasNewOrUpdatedSubmission = true;
    }

    nextByTeam.set(teamKey, {
      teamKey,
      team: displayTeam,
      rating: ratingExact,
      ...(ratingDelta !== null ? { ratingDelta } : {}),
      ...(matches !== null ? { matches } : {}),
      ...(wins !== null ? { wins } : {}),
      tasTag: "AI",
      decisionStepDtMs,
      kartId: rawKart,
      submissionId,
      evaluatedAt,
    });
  }

  // Enforce no-rerun policy: do not re-run battles when no new or updated model entered the pool since last batch.
  if (existingByTeam.size > 0 && !hasNewOrUpdatedSubmission && body.force !== true) {
    return jsonResponse(
      {
        ok: false,
        code: "NO_NEW_BATTLE_MODELS",
        error: "Skipping battle batch: no new or updated models entered the battle pool since the last batch.",
        board,
        phase: seasonPhase,
        shouldRunBattle: false,
        skipReason: "NO_NEW_MODELS_SINCE_LAST_BATCH",
      },
      409
    );
  }

  const nextEntries = [...nextByTeam.values()].sort((a, b) => {
    const dr = Number(b.rating) - Number(a.rating);
    if (dr !== 0) return dr;
    const dw = (Number(b.wins) || 0) - (Number(a.wins) || 0);
    if (dw !== 0) return dw;
    const dt = String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
    if (dt !== 0) return dt;
    return String(a.teamKey || "").localeCompare(String(b.teamKey || ""));
  });

  const canonicalPublishedRoster = nextEntries
    .map((e) => `${String(e.teamKey || e.team || "").trim().toLowerCase()}:${String(e.submissionId || "").trim()}`)
    .sort()
    .join("|");
  const effectiveRosterDigest = rosterStatus.rosterDigest || (await sha256Hex(canonicalPublishedRoster));

  const nextRecentBatches = batchId
    ? [...recentBatchIds, batchId].slice(-32)
    : recentBatchIds.slice(-32);

  const rawReplayArtifacts = Array.isArray(body.replayArtifacts) ? body.replayArtifacts : [];
  if (rawReplayArtifacts.length > 0 && !batchId) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATCH_ID", error: "batchId is required when publishing battle replayArtifacts" },
      400
    );
  }
  const battleReplayJobs = [];
  if (rawReplayArtifacts.length > 0) {
    const seenBattleRids = new Set();
    for (const art of rawReplayArtifacts.slice(0, 64)) {
      if (!art || typeof art !== "object") continue;
      const tid = String(art.trackId || "").trim();
      const mid = String(art.matchId || "").trim();
      if (!TRACK_ID_RX.test(tid) || tid.includes("..") || !mid || mid.includes("..") || !/^[A-Za-z0-9._-]{1,48}$/.test(mid)) {
        continue;
      }
      if (art.racerCount !== undefined && art.racerCount !== null) {
        const rc = Number(art.racerCount);
        if (!Number.isInteger(rc) || rc < 2 || rc > 8) continue;
      }
      const expectedRid = await buildDeterministicBattleReplayId(board, batchId, mid, tid);
      const rid = sanitizeReplayId(art.replayId);
      if (!rid || !expectedRid || rid !== expectedRid || seenBattleRids.has(rid)) continue;
      seenBattleRids.add(rid);
      battleReplayJobs.push({
        replayId: rid,
        submissionId: null,
        board,
        trackId: tid,
        team: String(art.team || art.championTeam || "battle-field").trim().slice(0, 64) || "battle-field",
        kartId: String(art.kartId || "demo_kart").slice(0, 80),
        engineId: VALID_ENGINE_IDS_SET.has(String(art.engineId || "").trim())
          ? String(art.engineId).trim()
          : "rekart_phys",
        tasTag: "AI",
        finishTimeMs:
          Number.isFinite(Number(art.finishTimeMs)) && Number(art.finishTimeMs) > 0
            ? Math.round(Number(art.finishTimeMs))
            : null,
      });
    }
  }

  const nextDoc = {
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    board,
    updatedAt: evaluatedAt,
    lastBattleAt: evaluatedAt,
    lastRosterDigest: effectiveRosterDigest,
    ...(batchId ? { lastBatchId: batchId } : (existingDoc && existingDoc.lastBatchId ? { lastBatchId: existingDoc.lastBatchId } : {})),
    ...(rounds !== null ? { lastRounds: rounds } : {}),
    lastRunnerId: runnerId,
    ...(nextRecentBatches.length > 0 ? { recentBatchIds: nextRecentBatches } : {}),
    entries: nextEntries,
  };
  await store.put(lbKey, JSON.stringify(nextDoc));

  // X-122: Auto-enqueue verified multi-car battle replays in a single O(1) KV put.
  let queuedReplays = [];
  if (battleReplayJobs.length > 0) {
    const safeBatchKey = String(batchId).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48);
    queuedReplays = await stagePendingReplayRenderJobs(
      store,
      `battle_${board}_${safeBatchKey}`,
      battleReplayJobs,
      nowMs,
    );
  }

  let highlightPublished = null;
  const beforeEntriesList = existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries : [];
  const battleHl = detectBattleBoardHighlight({
    phase: seasonPhase,
    board,
    beforeEntries: beforeEntriesList,
    afterEntries: nextEntries,
    evaluatedAt,
    nowMs,
  });
  if (battleHl) {
    const hlRes = await recordHighlightEvent(store, seasonPhase, battleHl, nowMs);
    if (hlRes && hlRes.recorded) {
      highlightPublished = hlRes.event;
    }
  }

  const publicPayload = buildPublicLeaderboardPayload({
    boardDoc: nextDoc,
    seasonPhase,
    board,
    trackId: null,
    tasFilter: "all",
    scoredSingleTrackIds: [],
  });

  return jsonResponse({
    ok: true,
    idempotent: false,
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    board,
    batchId,
    rounds,
    runnerId,
    updatedAt: evaluatedAt,
    lastRosterDigest: effectiveRosterDigest,
    count: publicPayload.count,
    entries: publicPayload.entries,
    ...(queuedReplays.length > 0
      ? {
          queuedReplays,
          replayEntries: battleReplayJobs.map((j) => ({
            replayId: j.replayId,
            trackId: j.trackId,
            finishTimeMs: j.finishTimeMs,
          })),
        }
      : {}),
    ...(highlightPublished ? { highlight: highlightPublished } : {}),
  });
}

function sanitizeTeeAttestationSummary(raw) {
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

async function claimNextJudgeQueueJob({
  store,
  queueKey,
  expectedPrivacyMode,
  expectedPayloadKind,
  runnerId,
  leaseMs,
  boardFilter,
  nowMs,
  seasonPhase,
  buildJob,
}) {
  const rawQueue = await kvReadJson(store, queueKey);
  const queue = Array.isArray(rawQueue) ? rawQueue.slice() : [];
  const nextQueue = [];
  let claimedJob = null;
  let queueMutated = false;
  // Cap per-claim KV scan ops strictly below Cloudflare Free-tier 50 subrequest limit
  // so stale/expired backlogs drain incrementally without ever wedging the queue.
  const MAX_CLAIM_SCAN_KV_OPS = 20;
  let scanKvOps = 0;

  for (let i = 0; i < queue.length; i += 1) {
    const entry = queue[i];
    if (!entry || !entry.submissionId) {
      queueMutated = true;
      continue;
    }
    if (claimedJob || scanKvOps >= MAX_CLAIM_SCAN_KV_OPS) {
      nextQueue.push(entry);
      continue;
    }
    if (boardFilter && !boardFilter.has(entry.board)) {
      nextQueue.push(entry);
      continue;
    }
    const isAvailable =
      entry.status === "queued" ||
      (entry.status === "running" &&
        Number(entry.leaseExpiresAt || 0) <= nowMs &&
        (Number(entry.attempts) || 0) < MAX_JUDGE_ATTEMPTS);
    if (!isAvailable) {
      if (
        entry.status === "running" &&
        Number(entry.leaseExpiresAt || 0) <= nowMs &&
        (Number(entry.attempts) || 0) >= MAX_JUDGE_ATTEMPTS
      ) {
        scanKvOps += 1;
        const staleMeta = await kvReadJson(store, `meta:${entry.submissionId}`);
        if (
          staleMeta &&
          staleMeta.privacyMode === expectedPrivacyMode &&
          staleMeta.status !== "scored" &&
          staleMeta.status !== "failed"
        ) {
          staleMeta.status = "failed";
          staleMeta.evaluation = {
            passed: false,
            failureCode: "JUDGE_MAX_RETRIES_EXCEEDED",
            failureReason: "Judge worker lease expired after maximum retry attempts",
            evaluatedAt: new Date(nowMs).toISOString(),
          };
          const stalePutOpts = BATTLE_BOARD_IDS.has(staleMeta.board)
            ? undefined
            : { expirationTtl: RETENTION_TTL_SECONDS };
          scanKvOps += 1;
          await store.put(`meta:${entry.submissionId}`, JSON.stringify(staleMeta), stalePutOpts);
        }
        queueMutated = true;
        continue;
      }
      nextQueue.push(entry);
      continue;
    }

    scanKvOps += 1;
    const meta = await kvReadJson(store, `meta:${entry.submissionId}`);
    if (
      !meta ||
      meta.privacyMode !== expectedPrivacyMode ||
      meta.payloadKind !== expectedPayloadKind ||
      meta.status === "scored" ||
      meta.status === "failed"
    ) {
      queueMutated = true;
      continue;
    }

    const leaseExpiresAt = nowMs + leaseMs;
    const updatedEntry = {
      ...entry,
      status: "running",
      claimedBy: runnerId,
      claimedAt: new Date(nowMs).toISOString(),
      leaseExpiresAt,
      attempts: (Number(entry.attempts) || 0) + 1,
    };
    nextQueue.push(updatedEntry);
    queueMutated = true;

    const updatedMeta = {
      ...meta,
      status: "running",
      runnerId,
      claimedAt: updatedEntry.claimedAt,
      leaseExpiresAt,
    };
    const metaPutOpts = BATTLE_BOARD_IDS.has(meta.board)
      ? undefined
      : { expirationTtl: RETENTION_TTL_SECONDS };
    scanKvOps += 1;
    await store.put(`meta:${entry.submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);

    claimedJob = buildJob(meta, updatedEntry, leaseExpiresAt, seasonPhase);
  }

  if (queueMutated) {
    await store.put(queueKey, JSON.stringify(nextQueue));
  }
  return { ok: true, job: claimedJob, queueRemaining: nextQueue.length };
}

function collectReplayRenderJobsForSubmission({
  submissionId,
  meta,
  replayArtifacts,
  team,
  tasTag,
  finishTimeMs,
}) {
  if (!Array.isArray(replayArtifacts) || replayArtifacts.length === 0) return [];
  const jobsToEnqueue = [];
  const seenRids = new Set();
  for (const art of replayArtifacts.slice(0, 160)) {
    if (!art || typeof art !== "object") continue;
    const tid = String(art.trackId || "").trim();
    if (!TRACK_ID_RX.test(tid) || tid.includes("..")) continue;
    const expectedRid = buildDeterministicReplayId(submissionId, tid);
    const rid = sanitizeReplayId(art.replayId);
    if (!rid || !expectedRid || rid !== expectedRid || seenRids.has(rid)) continue;
    seenRids.add(rid);
    jobsToEnqueue.push({
      replayId: rid,
      submissionId,
      board: meta.board,
      trackId: tid,
      team: team || meta.team,
      kartId: meta.kartId || "demo_kart",
      engineId: meta.engineId || "rekart_phys",
      tasTag,
      finishTimeMs:
        Number.isFinite(Number(art.finishTimeMs)) && Number(art.finishTimeMs) > 0
          ? Math.round(Number(art.finishTimeMs))
          : finishTimeMs,
    });
  }
  return jobsToEnqueue;
}

async function stageSubmissionReplayArtifacts({
  store,
  submissionId,
  meta,
  replayArtifacts,
  team,
  tasTag,
  finishTimeMs,
  updatedMeta,
  nowMs,
  setDirtyMarker = true,
}) {
  const jobsToEnqueue = collectReplayRenderJobsForSubmission({
    submissionId,
    meta,
    replayArtifacts,
    team,
    tasTag,
    finishTimeMs,
  });
  if (jobsToEnqueue.length === 0) return;
  const queuedReplayIds = await stagePendingReplayRenderJobs(store, submissionId, jobsToEnqueue, nowMs, {
    setDirtyMarker,
  });
  updatedMeta.evaluation.replayIds = queuedReplayIds;
  updatedMeta.evaluation.replayEntries = jobsToEnqueue.map((j) => ({
    replayId: j.replayId,
    trackId: j.trackId,
    finishTimeMs: j.finishTimeMs,
  }));
}

async function finalizeJudgeSubmissionResult({
  store,
  meta,
  submissionId,
  body,
  nowMs,
  seasonPhase,
  queueKey,
  defaultRunnerId,
  requireRunnerIdOnRunningLease = false,
}) {
  const reqRunnerId = String(body.runnerId || "").trim().slice(0, 64);
  if (
    meta.status === "running" &&
    meta.runnerId &&
    ((requireRunnerIdOnRunningLease && reqRunnerId !== meta.runnerId) ||
      (!requireRunnerIdOnRunningLease && reqRunnerId && reqRunnerId !== meta.runnerId))
  ) {
    return jsonResponse(
      {
        ok: false,
        code: "JUDGE_LEASE_LOST",
        error: `Submission lease is currently held by "${meta.runnerId}", not "${reqRunnerId || "(missing)"}"`,
      },
      409
    );
  }

  const passed = body.passed === true;
  const finishTimeMs =
    passed && Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  if (passed && finishTimeMs === null) {
    return jsonResponse(
      { ok: false, code: "INVALID_FINISH_TIME", error: "Passed evaluation requires positive finishTimeMs" },
      400
    );
  }

  const tasTag = normalizeTasTag(body.tasTag);
  const evaluatedAt = new Date(nowMs).toISOString();
  const runnerId = String(body.runnerId || meta.runnerId || defaultRunnerId).trim().slice(0, 64);
  const failureCode = passed ? null : String(body.failureCode || "EVALUATION_FAILED").trim().slice(0, 80);
  const failureReason = passed ? null : String(body.failureReason || "Did not finish").trim().slice(0, 300);
  const trackResults = sanitizeTrackResultsSummary(body.trackResults);
  const rawTasTiming = tasTag === "TAS" ? sanitizeTasTiming(body.metrics || body.tasTiming) : null;
  const isNativeTas =
    meta.submissionKind === "tas" ||
    Boolean(body.metrics && typeof body.metrics === "object" && body.metrics.submissionKind === "tas");
  const explicitDecisionDt =
    body.decisionStepDtMs !== undefined
      ? body.decisionStepDtMs
      : (body.metrics && typeof body.metrics === "object" && body.metrics.decisionStepDtMs !== undefined
          ? body.metrics.decisionStepDtMs
          : undefined);
  const rawModelStepDt =
    explicitDecisionDt !== undefined
      ? explicitDecisionDt
      : (!isNativeTas && tasTag === "AI" && body.metrics && typeof body.metrics === "object" && body.metrics.stepDtMs !== undefined
          ? body.metrics.stepDtMs
          : undefined);
  let decisionStepDtMs = null;
  if (!isNativeTas) {
    if (rawModelStepDt !== undefined && rawModelStepDt !== null) {
      const validatedDecisionDt = normalizeDecisionStepDtMs(rawModelStepDt, null);
      if (validatedDecisionDt === null) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_DECISION_STEP_DT",
            error: `Invalid decisionStepDtMs (${rawModelStepDt}): must be a positive integer multiple of 8 in [8, 496]`,
          },
          400
        );
      }
      decisionStepDtMs = validatedDecisionDt;
    } else {
      decisionStepDtMs = 16;
    }
  }
  const ttDecisionStepDtMs = tasTag === "AI" ? decisionStepDtMs : null;
  const metrics =
    body.metrics && typeof body.metrics === "object"
      ? {
          ...(body.metrics.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
          ...(rawTasTiming || {}),
          ...(Number.isFinite(Number(body.metrics.samplerP99Ms)) ? { samplerP99Ms: Number(body.metrics.samplerP99Ms) } : {}),
          ...(Number.isFinite(Number(body.metrics.e2eP99Ms)) ? { e2eP99Ms: Number(body.metrics.e2eP99Ms) } : {}),
          ...(Number.isFinite(Number(body.metrics.macs)) ? { macs: Math.trunc(Number(body.metrics.macs)) } : {}),
          ...(Number.isFinite(Number(body.metrics.obsBytes)) ? { obsBytes: Math.trunc(Number(body.metrics.obsBytes)) } : {}),
        }
      : null;
  const teeAttestationSummary =
    meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
      ? sanitizeTeeAttestationSummary(body.teeAttestationSummary)
      : null;

  const updatedMeta = {
    ...meta,
    status: passed ? "scored" : "failed",
    runnerId,
    evaluation: {
      passed,
      finishTimeMs,
      tasTag,
      ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
      failureCode,
      failureReason,
      evaluatedAt,
      runnerId,
      trackResults,
      ...(metrics ? { metrics } : {}),
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    },
  };
  const metaPutOpts = BATTLE_BOARD_IDS.has(meta.board)
    ? undefined
    : { expirationTtl: RETENTION_TTL_SECONDS };
  await removeSubmissionFromJudgeQueue(store, submissionId, queueKey);

  let leaderboardUpdate = null;
  const syncedSingleTracks = [];
  const syncedHighlights = [];
  let highlightPublished = null;
  let battleSlotUpdate = null;
  const effectivePhase = meta.phase || seasonPhase;

  if (passed && TIME_TRIAL_BOARD_IDS.has(meta.board)) {
    // Hoist displayTeam resolution ONCE (0 KV ops when persisted on `meta.teamDisplay` at intake;
    // keeps 19-track hard_tt + syncSingleTracks + highlight + replays strictly < 50 KV ops!).
    const displayTeam =
      typeof meta.teamDisplay === "string" && meta.teamDisplay.trim()
        ? meta.teamDisplay.trim()
        : await resolveTeamDisplaySlug(store, String(meta.team || "").toLowerCase(), nowMs);

    // Pre-index verified replayArtifacts in memory (0 KV ops) so leaderboard rows carry
    // deterministic replayId / KSVX / KSV links immediately upon scoring.
    const replayInfoByTrack = new Map();
    if (Array.isArray(body.replayArtifacts) && body.replayArtifacts.length > 0) {
      for (const art of body.replayArtifacts.slice(0, 160)) {
        if (!art || typeof art !== "object") continue;
        const tid = String(art.trackId || "").trim();
        if (!TRACK_ID_RX.test(tid) || tid.includes("..") || replayInfoByTrack.has(tid)) continue;
        const expectedRid = buildDeterministicReplayId(submissionId, tid);
        const rid = sanitizeReplayId(art.replayId);
        if (!rid || !expectedRid || rid !== expectedRid) continue;
        const hasKsv =
          art.ksvSha256 === null && Number(art.ksvBytes || 0) === 0
            ? false
            : true;
        replayInfoByTrack.set(tid, { replayId: rid, hasKsv });
      }
    }
    const primaryTrackId = meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null);
    const primaryReplayInfo =
      (primaryTrackId && replayInfoByTrack.get(primaryTrackId)) ||
      (replayInfoByTrack.size > 0 ? replayInfoByTrack.values().next().value : null);

    leaderboardUpdate = await upsertTimeTrialLeaderboardEntry(
      store,
      {
        phase: effectivePhase,
        board: meta.board,
        trackId: primaryTrackId,
        team: meta.team,
        finishTimeMs,
        tasTag,
        ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
        ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
        submissionId,
        kartId: meta.kartId || null,
        ...(primaryReplayInfo
          ? {
              replayId: primaryReplayInfo.replayId,
              hasKsv: primaryReplayInfo.hasKsv,
              replayCount: replayInfoByTrack.size,
            }
          : {}),
        evaluatedAt,
        trackResults,
      },
      nowMs,
      { displayTeam }
    );

    // Multi-track -> single_tt sync (default ON for weekly_tt per official rules, opt-in for classic_tt/hard_tt;
    // opt-out via syncSingleTracks: false). Deduplicates trackIds and batches scoredSingleTrackIds into 1 KV put.
    const shouldSyncSingle = resolveSyncSingleTracks(meta.board, meta.syncSingleTracks);
    if (shouldSyncSingle && trackResults.length > 0) {
      const bestByTrack = new Map();
      for (const tr of trackResults) {
        if (
          !tr ||
          tr.finished !== true ||
          !Number.isFinite(Number(tr.finishTimeMs)) ||
          Number(tr.finishTimeMs) <= 0 ||
          !TRACK_ID_RX.test(String(tr.trackId || "")) ||
          String(tr.trackId || "").includes("..") ||
          String(tr.trackId || "").split("_")[0].toLowerCase() === "transformer"
        ) {
          continue;
        }
        const ms = Math.round(Number(tr.finishTimeMs));
        const prevMs = bestByTrack.get(tr.trackId);
        if (prevMs === undefined || ms < prevMs) {
          bestByTrack.set(tr.trackId, ms);
        }
      }
      const dedupedSyncRows = [...bestByTrack.entries()].slice(0, 19);
      for (const [tid, bestMs] of dedupedSyncRows) {
        const trackReplayInfo = replayInfoByTrack.get(tid) || null;
        const syncRes = await upsertTimeTrialLeaderboardEntry(
          store,
          {
            phase: effectivePhase,
            board: "single_tt",
            trackId: tid,
            team: meta.team,
            finishTimeMs: bestMs,
            tasTag,
            ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
            ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
            submissionId,
            kartId: meta.kartId || null,
            ...(trackReplayInfo
              ? {
                  replayId: trackReplayInfo.replayId,
                  hasKsv: trackReplayInfo.hasKsv,
                  replayCount: 1,
                }
              : {}),
            evaluatedAt,
          },
          nowMs,
          { skipScoredTracksUpdate: true, displayTeam }
        );
        if (syncRes && syncRes.highlightEvent) {
          syncedHighlights.push(syncRes.highlightEvent);
        }
        syncedSingleTracks.push(tid);
      }
      if (syncedSingleTracks.length > 0) {
        const tKey = scoredTracksStorageKey(effectivePhase);
        const existingTracks = (await kvReadJson(store, tKey)) || [];
        const prevList = Array.isArray(existingTracks) ? existingTracks : [];
        const set = new Set([DEFAULT_SINGLE_TT_TRACK, ...prevList]);
        const beforeSize = set.size;
        for (const tid of syncedSingleTracks) set.add(tid);
        if (!Array.isArray(existingTracks) || set.size !== beforeSize || !prevList.includes(DEFAULT_SINGLE_TT_TRACK)) {
          await store.put(tKey, JSON.stringify([...set]));
        }
        updatedMeta.evaluation.syncedSingleTracks = syncedSingleTracks;
      }
    }

    // Record at most 1 folded objective highlight + outbox entry (<= 2 KV ops: 1 get + 1 put;
    // keeps 19-track hard_tt sync strictly < 50 KV ops; Cron delivers externally asynchronously).
    const mergedHighlight = mergeSubmissionHighlights(
      leaderboardUpdate && leaderboardUpdate.highlightEvent,
      syncedHighlights,
      effectivePhase
    );
    if (mergedHighlight) {
      const hlRes = await recordHighlightEvent(store, effectivePhase, mergedHighlight, nowMs);
      if (hlRes && hlRes.recorded) {
        highlightPublished = hlRes.event;
      }
    }

    // X-108 Route A: Auto-enqueue ALL passing Time Trial submission replays in constant 2 KV ops
    // (1 queue read + 1 queue put, regardless of whether board has 1, 19, or 141 tracks;
    // keeps 19-track hard_tt safely under Cloudflare Workers' 50 KV subrequest ceiling!).
    await stageSubmissionReplayArtifacts({
      store,
      submissionId,
      meta,
      replayArtifacts: body.replayArtifacts,
      team: displayTeam || meta.team,
      tasTag,
      finishTimeMs,
      updatedMeta,
      nowMs,
      // When >=16 single_tt tracks are synced in one request (e.g. 19-track hard_tt = 49 KV ops),
      // skip the redundant dirty-marker put here (already set during per-track /replays staging).
      setDirtyMarker: syncedSingleTracks.length < 16,
    });
  } else if (passed && BATTLE_BOARD_IDS.has(meta.board) && meta.submissionKind !== "tas" && !(metrics && metrics.submissionKind === "tas")) {
    battleSlotUpdate = await upsertBattlePoolSlot(
      store,
      {
        phase: effectivePhase,
        board: meta.board,
        team: meta.team,
        submissionId,
        blobId: meta.blobId || submissionId,
        kartId: meta.kartId || null,
        driverId: meta.driverId || null,
        officialColorId: Number.isInteger(meta.officialColorId) ? meta.officialColorId : null,
        privacyMode: meta.privacyMode,
        qualifierTimeMs: finishTimeMs,
        tasTag,
        ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
        activatedAt: evaluatedAt,
      },
      nowMs
    );
    if (battleSlotUpdate && battleSlotUpdate.changed) {
      const entryHl = buildBattleEntryHighlight({
        phase: effectivePhase,
        board: meta.board,
        team: battleSlotUpdate.team,
        kartId: meta.kartId || null,
        decisionStepDtMs: battleSlotUpdate.decisionStepDtMs,
        activeCount: battleSlotUpdate.activeCount,
        isUpdate: !battleSlotUpdate.isNewEntrant,
        evaluatedAt,
        nowMs,
      });
      if (entryHl) {
        const hlRes = await recordHighlightEvent(store, effectivePhase, entryHl, nowMs);
        if (hlRes && hlRes.recorded) {
          highlightPublished = hlRes.event;
        }
      }
    }

    // X-122: Single-car battle qualification submissions do NOT enqueue replay videos;
    // battle_* replays are exclusively staged & enqueued by multi-car daily battle batches.
  }

  await store.put(`meta:${submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);

  const publicLeaderboardSummary = leaderboardUpdate
    ? {
        updated: leaderboardUpdate.updated,
        tasTag: leaderboardUpdate.tasTag,
        rank: leaderboardUpdate.rank,
        tier: leaderboardUpdate.tier,
        totalEntries: leaderboardUpdate.totalEntries,
      }
    : null;

  return jsonResponse({
    ok: true,
    submissionId,
    status: updatedMeta.status,
    passed,
    tasTag,
    finishTimeMs,
    evaluatedAt,
    leaderboard: publicLeaderboardSummary,
    ...(highlightPublished ? { highlight: highlightPublished } : {}),
    ...(syncedSingleTracks.length > 0 ? { syncedSingleTracks } : {}),
    ...(updatedMeta.evaluation.replayIds && updatedMeta.evaluation.replayIds.length > 0
      ? { queuedReplays: updatedMeta.evaluation.replayIds }
      : {}),
    ...(battleSlotUpdate ? { battleSlot: battleSlotUpdate } : {}),
  });
}

function containsPlaintextLeakMarker(rawBody) {
  // Reject raw ZIP local file header or base64-encoded ZIP header inside non-ciphertext fields
  if (rawBody.includes("PK\x03\x04")) return "Raw ZIP plaintext magic detected";
  return null;
}

export async function handleArenaApiRequest(req, env = {}, nowMsOverride = null, fetchImplOverride = null, ctx = null) {
  const nowMs = typeof nowMsOverride === "number" ? nowMsOverride : Date.now();
  const fetchImpl = typeof fetchImplOverride === "function" ? fetchImplOverride : fetch;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const store = env.ARENA_STORE || null;
  const r2Bucket = env.ARENA_R2 || null;
  const mediaR2 = env.ARENA_MEDIA_R2 || null;
  const uploadCaps = resolveBinaryUploadCapabilities(env);
  const enclaveMode = String(env.ENCLAVE_MODE || "gateway_prep").trim();
  const seasonPhase = String(env.SEASON_PHASE || "phase0_prep").trim();
  const expectedMeas256 = String(env.TEE_MEASUREMENT_SHA256 || "").trim().toLowerCase();
  const expectedMeas384 = String(env.TEE_LAUNCH_MEASUREMENT_SHA384 || "").trim().toLowerCase();
  const githubClientId = String(env.GITHUB_OAUTH_CLIENT_ID || "").trim();
  const githubClientSecret = String(env.GITHUB_OAUTH_CLIENT_SECRET || "").trim();
  const resendApiKey = String(env.RESEND_API_KEY || "").trim();
  const turnstileSiteKey = String(env.TURNSTILE_SITE_KEY || "").trim();
  const turnstileSecretKey = String(env.TURNSTILE_SECRET_KEY || "").trim();

  // 1. Health & service discovery
  if (req.method === "GET" && (pathname === "/" || pathname === "/v1/health")) {
    const liveAttestation = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
    const effectiveMeas256 =
      liveAttestation && HEX_64_RX.test(String(liveAttestation.measurementSha256 || "").toLowerCase())
        ? String(liveAttestation.measurementSha256).toLowerCase()
        : enclaveMode !== "sev_snp_live" && HEX_64_RX.test(expectedMeas256)
          ? expectedMeas256
          : null;
    const effectiveMeas384 = liveAttestation
      ? HEX_96_RX.test(String(liveAttestation.launchMeasurementSha384 || "").toLowerCase())
        ? String(liveAttestation.launchMeasurementSha384).toLowerCase()
        : null
      : enclaveMode !== "sev_snp_live" && HEX_96_RX.test(expectedMeas384)
        ? expectedMeas384
        : null;
    const rawConfSecret = String(env.CONFIDENTIAL_JUDGE_SECRET || "").trim();
    const rawStdSecret = String(env.JUDGE_RUNNER_SECRET || "").trim();
    const rawReplayPubSecret = String(env.REPLAY_PUBLISHER_SECRET || "").trim();
    const confidentialSecretDistinct =
      rawConfSecret.length >= 16 && !(rawStdSecret && constantTimeStrEqual(rawConfSecret, rawStdSecret));
    const replayPublisherSecretDistinct =
      rawReplayPubSecret.length >= 16 &&
      !(rawStdSecret && constantTimeStrEqual(rawReplayPubSecret, rawStdSecret)) &&
      !(rawConfSecret && constantTimeStrEqual(rawReplayPubSecret, rawConfSecret));
    const confidentialJudgeConfigured = confidentialSecretDistinct;
    const staticAttestationConfigured = Boolean(
      normalizePem(env.TEE_PUBLIC_KEY_PEM) &&
        HEX_64_RX.test(expectedMeas256) &&
        String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim()
    );
    const liveAttestationConfigured = Boolean(
      liveAttestation && String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim()
    );
    const confidentialChannelReady = Boolean(
      isConfidentialChannelOpen(env) &&
        confidentialJudgeConfigured &&
        (enclaveMode === "sev_snp_live"
          ? liveAttestationConfigured
          : liveAttestationConfigured || staticAttestationConfigured)
    );
    const confidentialEndpoints = {
      claim: "/v1/judge/confidential/claim",
      envelope: "/v1/judge/confidential/submissions/:id/envelope",
      replays: "/v1/judge/confidential/submissions/:id/replays",
      result: "/v1/judge/confidential/submissions/:id/result",
      battlePool: "/v1/judge/confidential/battle-pool/:board",
      battleReplays: "/v1/judge/confidential/battle-replays/:board",
      battleResults: "/v1/judge/confidential/battle-results/:board",
      publishAttestation: "/v1/judge/confidential/attestation/publish",
    };

    return jsonResponse({
      ok: true,
      service: "rekart-arena-api",
      version: API_VERSION,
      phase: seasonPhase,
      enclaveMode,
      storageConnected: Boolean(store),
      r2Connected: uploadCaps.r2Connected,
      mediaR2Connected: Boolean(mediaR2),
      replayPublisherConfigured: replayPublisherSecretDistinct,
      replayPublisherSecretDistinct,
      binaryUploadMode: uploadCaps.mode,
      privacyModes: PRIVACY_MODES,
      confidentialChannelOpen: isConfidentialChannelOpen(env),
      confidentialChannelReady,
      confidentialJudgeConfigured,
      confidentialSecretDistinct,
      liveHardwareAttestationPublished: Boolean(liveAttestation),
      battleBoardsOpen: isBattleBoardsOpen(env),
      confidentialBatchSchedule: CONFIDENTIAL_BATCH_SCHEDULE,
      notificationChannels: listConfiguredNotificationChannels(env),
      zeroKnowledge: true,
      authRequired: true,
      emailOtpConfigured: Boolean(resendApiKey),
      turnstileRequired: Boolean(turnstileSecretKey),
      turnstileSiteKey: turnstileSiteKey || null,
      oauthConfigured: Boolean(githubClientId && githubClientSecret),
      deviceFlowConfigured: Boolean(githubClientId),
      decryptionPrivateKeyInGateway: false,
      measurementSha256: effectiveMeas256,
      launchMeasurementSha384: effectiveMeas384,
      boards: BOARD_COSTS,
      seasonStructure: "2-stage-permanent",
      monthlySnapshot: "month-end-24:00-utc+8",
      activeBattlePoolCap: MAX_ACTIVE_BATTLE_POOL,
      tiers: ["challenger", "diamond", "platinum", "gold", "silver", "bronze"],
      limits: {
        dailyComputePoints: DAILY_COMPUTE_POINTS_LIMIT,
        maxPackageBytes: MAX_PACKAGE_BYTES,
        maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
        binaryChunkBytes: uploadCaps.chunkBytes,
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        quotaTimezone: "UTC+8",
      },
      confidentialEndpoints,
      endpoints: {
        attestation: "/v1/attestation",
        rootKey: "/v1/attestation/root-key",
        submit: "/v1/submissions",
        submitUploads: "/v1/submissions/uploads",
        enterSubmission: "/v1/submissions/:id/enter",
        teamSubmissions: "/v1/teams/:team/submissions",
        battleSlots: "/v1/teams/:team/battle-slots",
        battlePool: "/v1/battle-pool/:board",
        judgeBattlePool: "/v1/judge/battle-pool/:board",
        judgeBattleReplays: "/v1/judge/battle-replays/:board",
        judgeBattleResults: "/v1/judge/battle-results/:board",
        leaderboard: "/v1/leaderboard",
        highlights: "/v1/highlights",
        highlightsRss: "/v1/highlights.xml",
        replays: "/v1/replays",
        replayDetail: "/v1/replays/:id",
        quota: "/v1/quota/:team",
        purgeTeam: "/v1/teams/:team/purge",
        teams: "/v1/teams",
        registerTeam: "/v1/teams/register",
        teamToken: "/v1/teams/:team/token",
        authConfig: "/v1/auth/config",
        emailAuthStart: "/v1/auth/email/start",
        emailAuthVerify: "/v1/auth/email/verify",
        githubOAuthStart: "/v1/auth/github/start",
        githubDeviceStart: "/v1/auth/github/device/start",
        githubDevicePoll: "/v1/auth/github/device/poll",
        authSession: "/v1/auth/session",
        authMe: "/v1/auth/me",
      },
    });
  }

  // 1a-0. Lightweight public auth capabilities (Turnstile site key + enabled methods)
  if (req.method === "GET" && pathname === "/v1/auth/config") {
    return jsonResponse({
      ok: true,
      emailOtpEnabled: Boolean(resendApiKey),
      githubOAuthEnabled: Boolean(githubClientId && githubClientSecret),
      githubDeviceFlowEnabled: Boolean(githubClientId),
      turnstileRequired: Boolean(turnstileSecretKey),
      turnstileSiteKey: turnstileSiteKey || null,
      otpCooldownSec: EMAIL_OTP_COOLDOWN_SECONDS,
      otpTtlSec: EMAIL_OTP_TTL_SECONDS,
    });
  }

  // 1a-1. Email OTP — Start (Resend + optional Cloudflare Turnstile + KV rate limits; ZERO email stored)
  if (req.method === "POST" && pathname === "/v1/auth/email/start") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!resendApiKey || !signingSecret || !store) {
      return jsonResponse(
        {
          ok: false,
          code: "EMAIL_OTP_NOT_CONFIGURED",
          error: "Email verification service is not yet configured on the gateway",
        },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const parsedEmail = canonicalizeEmail(body && body.email);
    if (!parsedEmail.ok) {
      return jsonResponse({ ok: false, code: parsedEmail.code, error: parsedEmail.error }, 400);
    }

    const clientIp = extractClientIp(req);
    if (turnstileSecretKey) {
      const tsRes = await verifyTurnstileToken({
        token: body && body.turnstileToken,
        remoteIp: clientIp,
        secretKey: turnstileSecretKey,
        fetchImpl,
      });
      if (!tsRes.ok) {
        return jsonResponse({ ok: false, code: tsRes.code, error: tsRes.error }, tsRes.status);
      }
    }

    const emailKey = await computeEmailOtpStorageKey(parsedEmail.canonicalEmail, env);
    const cdRec = await kvReadJson(store, `otp_cd:${emailKey}`);
    if (cdRec && Number(cdRec.untilMs) > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((Number(cdRec.untilMs) - nowMs) / 1000));
      return jsonResponse(
        {
          ok: false,
          code: "OTP_COOLDOWN",
          retryAfterSec,
          error: `Please wait ${retryAfterSec}s before requesting another verification code`,
        },
        429,
        { "Retry-After": String(retryAfterSec) }
      );
    }

    const hourBucket = Math.floor(nowMs / 3600_000);
    const emailHourKey = `otp_eh:${emailKey}:${hourBucket}`;
    const emailHourRec = (await kvReadJson(store, emailHourKey)) || { count: 0 };
    if (Number(emailHourRec.count) >= EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR) {
      return jsonResponse(
        {
          ok: false,
          code: "OTP_RATE_LIMITED",
          error: "Too many verification codes requested for this email this hour — please try again later",
        },
        429
      );
    }

    const ipHash = (await hmacSha256Hex(signingSecret, `rekart-arena-ip/v1:${clientIp}`)).slice(0, 24);
    const ipHourKey = `otp_ip:${ipHash}:${hourBucket}`;
    const ipHourRec = (await kvReadJson(store, ipHourKey)) || { count: 0 };
    if (Number(ipHourRec.count) >= EMAIL_OTP_MAX_SENDS_PER_IP_HOUR) {
      return jsonResponse(
        {
          ok: false,
          code: "OTP_IP_RATE_LIMITED",
          error: "Too many verification requests from this network — please try again later",
        },
        429
      );
    }

    const otpCode = generateSixDigitOtp();
    const sent = await sendOtpViaResend({
      deliverEmail: parsedEmail.deliverEmail,
      code: otpCode,
      locale: body && body.locale,
      env,
      fetchImpl,
    });
    if (!sent.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "EMAIL_SEND_FAILED",
          error: "Failed to dispatch verification email — please retry shortly",
        },
        502
      );
    }

    const codeHash = await hmacSha256Hex(signingSecret, `rekart-arena-otp-code/v1:${emailKey}:${otpCode}`);
    await store.put(
      `otp:${emailKey}`,
      JSON.stringify({
        codeHash,
        attempts: 0,
        createdAt: nowMs,
        expiresAt: nowMs + EMAIL_OTP_TTL_SECONDS * 1000,
      }),
      { expirationTtl: EMAIL_OTP_TTL_SECONDS }
    );
    await store.put(
      `otp_cd:${emailKey}`,
      JSON.stringify({ untilMs: nowMs + EMAIL_OTP_COOLDOWN_SECONDS * 1000 }),
      { expirationTtl: EMAIL_OTP_COOLDOWN_SECONDS }
    );
    await store.put(emailHourKey, JSON.stringify({ count: Number(emailHourRec.count) + 1 }), {
      expirationTtl: 3600,
    });
    await store.put(ipHourKey, JSON.stringify({ count: Number(ipHourRec.count) + 1 }), {
      expirationTtl: 3600,
    });

    return jsonResponse({
      ok: true,
      expiresInSec: EMAIL_OTP_TTL_SECONDS,
      cooldownSec: EMAIL_OTP_COOLDOWN_SECONDS,
    });
  }

  // 1a-2. Email OTP — Verify (single-use constant-time hash check -> standard anonymous sessionToken)
  if (req.method === "POST" && pathname === "/v1/auth/email/verify") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!signingSecret || !store) {
      return jsonResponse(
        { ok: false, code: "AUTH_NOT_CONFIGURED", error: "Auth storage/secret unavailable" },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const parsedEmail = canonicalizeEmail(body && body.email);
    if (!parsedEmail.ok) {
      return jsonResponse({ ok: false, code: parsedEmail.code, error: parsedEmail.error }, 400);
    }
    const rawCode = String((body && body.code) || "").trim();
    if (!EMAIL_OTP_CODE_RX.test(rawCode)) {
      return jsonResponse(
        { ok: false, code: "INVALID_OTP_FORMAT", error: "Please enter the 6-digit numeric verification code" },
        400
      );
    }

    const emailKey = await computeEmailOtpStorageKey(parsedEmail.canonicalEmail, env);
    const otpRec = await kvReadJson(store, `otp:${emailKey}`);
    if (!otpRec || !otpRec.codeHash || Number(otpRec.expiresAt) <= nowMs) {
      if (otpRec) await store.delete(`otp:${emailKey}`);
      return jsonResponse(
        { ok: false, code: "OTP_EXPIRED", error: "Verification code expired or not found — please request a new code" },
        401
      );
    }
    const attempts = Number(otpRec.attempts) || 0;
    if (attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
      await store.delete(`otp:${emailKey}`);
      return jsonResponse(
        { ok: false, code: "OTP_TOO_MANY_ATTEMPTS", error: "Too many failed attempts — please request a new code" },
        429
      );
    }

    const expectedHash = await hmacSha256Hex(signingSecret, `rekart-arena-otp-code/v1:${emailKey}:${rawCode}`);
    if (!constantTimeHexEqual(expectedHash, otpRec.codeHash)) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= EMAIL_OTP_MAX_ATTEMPTS) {
        await store.delete(`otp:${emailKey}`);
        return jsonResponse(
          {
            ok: false,
            code: "OTP_TOO_MANY_ATTEMPTS",
            attemptsRemaining: 0,
            error: "Too many failed attempts — please request a new verification code",
          },
          429
        );
      }
      const remainingSec = Math.max(10, Math.ceil((Number(otpRec.expiresAt) - nowMs) / 1000));
      await store.put(
        `otp:${emailKey}`,
        JSON.stringify({ ...otpRec, attempts: nextAttempts }),
        { expirationTtl: remainingSec }
      );
      return jsonResponse(
        {
          ok: false,
          code: "OTP_INVALID",
          attemptsRemaining: EMAIL_OTP_MAX_ATTEMPTS - nextAttempts,
          error: "Incorrect verification code — please try again",
        },
        401
      );
    }

    // Consume OTP immediately (strict single-use)
    await store.delete(`otp:${emailKey}`);

    const ownerHash = await computeAnonymousEmailOwnerHash(parsedEmail.canonicalEmail, env);
    const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
    const sessionToken = await mintSessionToken({
      ownerHash,
      secret: signingSecret,
      expUnixSec,
    });
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const myTeams = registry.teams
      .filter((t) => t.ownerHash === ownerHash)
      .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      authMethod: "email",
      sessionToken,
      expiresAt: new Date(expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1a. Public sanitized registered teams list (NEVER exposes GitHub username or ownerHash)
  if (req.method === "GET" && pathname === "/v1/teams") {
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const publicTeams = registry.teams.map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      schema: TEAMS_REGISTRY_SCHEMA,
      updatedAt: registry.updatedAt,
      count: publicTeams.length,
      teams: publicTeams,
    });
  }

  // 1b. GitHub OAuth Web Flow — Start (redirects to GitHub with minimal zero-scope auth)
  if (req.method === "GET" && pathname === "/v1/auth/github/start") {
    if (!githubClientId || !githubClientSecret) {
      return jsonResponse(
        {
          ok: false,
          code: "OAUTH_NOT_CONFIGURED",
          error: "GitHub OAuth App credentials are not yet configured on the gateway",
        },
        503
      );
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "KV storage unavailable" }, 503);
    }
    const returnUrl = resolveAllowedReturnUrl(url.searchParams.get("return_to"), env);
    const state = randomHex(24);
    await store.put(
      `oauth_state:${state}`,
      JSON.stringify({ returnTo: returnUrl.toString(), createdAt: nowMs }),
      { expirationTtl: OAUTH_STATE_TTL_SECONDS }
    );
    const callbackUri = `${url.origin}/v1/auth/github/callback`;
    const ghAuthorize = new URL("https://github.com/login/oauth/authorize");
    ghAuthorize.searchParams.set("client_id", githubClientId);
    ghAuthorize.searchParams.set("redirect_uri", callbackUri);
    ghAuthorize.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: {
        Location: ghAuthorize.toString(),
        "Cache-Control": "no-store",
      },
    });
  }

  // 1c. GitHub OAuth Web Flow — Callback (exchanges code -> anonymous ownerHash -> one-time exchange code)
  if (req.method === "GET" && pathname === "/v1/auth/github/callback") {
    const fallbackReturn = resolveAllowedReturnUrl("", env);
    if (!githubClientId || !githubClientSecret || !store) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(fallbackReturn, "auth_error", "oauth_not_configured"),
          "Cache-Control": "no-store",
        },
      });
    }
    const state = String(url.searchParams.get("state") || "").trim();
    const stateRec = state && OAUTH_CODE_RX.test(state) ? await kvReadJson(store, `oauth_state:${state}`) : null;
    if (state && stateRec) {
      await store.delete(`oauth_state:${state}`);
    }
    const returnUrl = resolveAllowedReturnUrl(stateRec && stateRec.returnTo, env);

    const ghErr = String(url.searchParams.get("error") || "").trim();
    if (ghErr) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", ghErr),
          "Cache-Control": "no-store",
        },
      });
    }
    const code = String(url.searchParams.get("code") || "").trim();
    if (!stateRec || !code) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", "invalid_state"),
          "Cache-Control": "no-store",
        },
      });
    }

    try {
      const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          client_id: githubClientId,
          client_secret: githubClientSecret,
          code,
          redirect_uri: `${url.origin}/v1/auth/github/callback`,
        }),
      });
      const tokenJson = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || !tokenJson || !tokenJson.access_token) {
        const reason = (tokenJson && tokenJson.error) || "token_exchange_failed";
        return new Response(null, {
          status: 302,
          headers: {
            Location: buildPortalCallbackRedirect(returnUrl, "auth_error", String(reason)),
            "Cache-Control": "no-store",
          },
        });
      }

      const ownerHash = await fetchGitHubOwnerHash(tokenJson.access_token, env, fetchImpl);
      const exchangeCode = randomHex(24);
      await store.put(
        `oauth_exchange:${exchangeCode}`,
        JSON.stringify({ ownerHash, createdAt: nowMs }),
        { expirationTtl: OAUTH_EXCHANGE_TTL_SECONDS }
      );
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_code", exchangeCode),
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", "github_lookup_failed"),
          "Cache-Control": "no-store",
        },
      });
    }
  }

  // 1d. Exchange single-use callback auth_code for short-lived stateless session token
  if (req.method === "POST" && pathname === "/v1/auth/session") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!signingSecret || !store) {
      return jsonResponse({ ok: false, code: "AUTH_NOT_CONFIGURED", error: "Auth storage/secret unavailable" }, 503);
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const exchangeCode = String((body && body.code) || "").trim();
    if (!OAUTH_CODE_RX.test(exchangeCode)) {
      return jsonResponse({ ok: false, code: "INVALID_AUTH_CODE", error: "Invalid or missing auth code" }, 400);
    }
    const rec = await kvReadJson(store, `oauth_exchange:${exchangeCode}`);
    if (!rec || !OWNER_HASH_RX.test(String(rec.ownerHash || ""))) {
      return jsonResponse({ ok: false, code: "AUTH_CODE_EXPIRED", error: "Auth code expired or already used" }, 401);
    }
    await store.delete(`oauth_exchange:${exchangeCode}`);

    const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
    const sessionToken = await mintSessionToken({
      ownerHash: rec.ownerHash,
      secret: signingSecret,
      expUnixSec,
    });
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const myTeams = registry.teams
      .filter((t) => t.ownerHash === rec.ownerHash)
      .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      sessionToken,
      expiresAt: new Date(expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1e. GitHub Device Flow — Start (CLI `rekart-arena register`, zero client secret on CLI)
  if (req.method === "POST" && pathname === "/v1/auth/github/device/start") {
    if (!githubClientId) {
      return jsonResponse(
        {
          ok: false,
          code: "OAUTH_NOT_CONFIGURED",
          error: "GitHub OAuth Device Flow is not yet configured on the gateway",
        },
        503
      );
    }
    try {
      const ghRes = await fetchImpl("https://github.com/login/device/code", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({ client_id: githubClientId }),
      });
      const ghJson = await ghRes.json().catch(() => null);
      if (!ghRes.ok || !ghJson || !ghJson.device_code || !ghJson.user_code) {
        return jsonResponse(
          {
            ok: false,
            code: "DEVICE_FLOW_START_FAILED",
            error: (ghJson && (ghJson.error_description || ghJson.error)) || `GitHub HTTP ${ghRes.status}`,
          },
          502
        );
      }
      return jsonResponse({
        ok: true,
        deviceCode: String(ghJson.device_code),
        userCode: String(ghJson.user_code),
        verificationUri: String(ghJson.verification_uri || "https://github.com/login/device"),
        expiresIn: Number(ghJson.expires_in) || 900,
        interval: Number(ghJson.interval) || 5,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, code: "DEVICE_FLOW_START_FAILED", error: err.message || String(err) },
        502
      );
    }
  }

  // 1f. GitHub Device Flow — Poll (exchanges authorized device_code -> anonymous ownerHash -> session token)
  if (req.method === "POST" && pathname === "/v1/auth/github/device/poll") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!githubClientId || !signingSecret) {
      return jsonResponse(
        { ok: false, code: "OAUTH_NOT_CONFIGURED", error: "GitHub Device Flow / signing secret not configured" },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const deviceCode = String((body && body.deviceCode) || "").trim();
    if (!deviceCode || deviceCode.length > 256) {
      return jsonResponse({ ok: false, code: "INVALID_DEVICE_CODE", error: "Missing deviceCode" }, 400);
    }
    try {
      const pollRes = await fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          client_id: githubClientId,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      const pollJson = await pollRes.json().catch(() => null);
      if (!pollRes.ok || !pollJson) {
        return jsonResponse(
          { ok: false, pending: false, code: "DEVICE_POLL_FAILED", error: `GitHub HTTP ${pollRes.status}` },
          502
        );
      }
      if (pollJson.error) {
        if (pollJson.error === "authorization_pending" || pollJson.error === "slow_down") {
          return jsonResponse(
            {
              ok: false,
              pending: true,
              code: pollJson.error,
              interval: Number(pollJson.interval) || null,
            },
            202
          );
        }
        return jsonResponse(
          {
            ok: false,
            pending: false,
            code: String(pollJson.error),
            error: String(pollJson.error_description || pollJson.error),
          },
          400
        );
      }
      if (!pollJson.access_token) {
        return jsonResponse(
          { ok: false, pending: false, code: "MISSING_ACCESS_TOKEN", error: "GitHub returned no access_token" },
          502
        );
      }
      const ownerHash = await fetchGitHubOwnerHash(pollJson.access_token, env, fetchImpl);
      const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
      const sessionToken = await mintSessionToken({
        ownerHash,
        secret: signingSecret,
        expUnixSec,
      });
      const registry = await loadTeamsRegistryKv(store, nowMs);
      const myTeams = registry.teams
        .filter((t) => t.ownerHash === ownerHash)
        .map(sanitizePublicTeam);
      return jsonResponse({
        ok: true,
        sessionToken,
        expiresAt: new Date(expUnixSec * 1000).toISOString(),
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        teams: myTeams,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, pending: false, code: "DEVICE_POLL_FAILED", error: err.message || String(err) },
        502
      );
    }
  }

  // 1g. Authenticated session status & owned teams
  if (req.method === "GET" && pathname === "/v1/auth/me") {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const myTeams = registry.teams
      .filter((t) => t.ownerHash === sess.ownerHash)
      .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      expiresAt: new Date(sess.expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1h. Register or update a team & immediately mint a 90-day upload Bearer token
  if (req.method === "POST" && pathname === "/v1/teams/register") {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!store || !signingSecret) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Registry storage unavailable" }, 503);
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const teamSlug = String((body && (body.team ?? body.teamSlug)) || "").trim();
    const bio = String((body && body.bio) || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const rulesAccepted = Boolean(body && body.rulesAccepted === true);
    const hasExplicitEntryType = Boolean(body && body.entryType !== undefined && body.entryType !== null && body.entryType !== "");
    const rawEntryType = hasExplicitEntryType ? String(body.entryType).trim().toLowerCase() : null;
    if (rawEntryType !== null && !VALID_ENTRY_TYPE_SET.has(rawEntryType)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_ENTRY_TYPE",
          error: 'Invalid entryType: must be "model" or "human"',
        },
        400
      );
    }

    if (!isValidTeamSlug(teamSlug)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error: 'Invalid Team ID: 1–64 chars starting with letter/digit using [a-zA-Z0-9._-], no ".."',
        },
        400
      );
    }
    if (!rulesAccepted) {
      return jsonResponse(
        { ok: false, code: "RULES_NOT_ACCEPTED", error: "You must accept competition rules & fair-play policy" },
        400
      );
    }

    const registry = await loadTeamsRegistryKv(store, nowMs);
    const teams = registry.teams.slice();
    const slugIndex = teams.findIndex(
      (t) => String(t.teamSlug || "").toLowerCase() === teamSlug.toLowerCase()
    );

    if (slugIndex >= 0) {
      if (teams[slugIndex].ownerHash !== sess.ownerHash) {
        return jsonResponse(
          {
            ok: false,
            code: "TEAM_SLUG_TAKEN",
            error: `Team ID "${teamSlug}" is already taken — please choose another unique ID`,
          },
          409
        );
      }
    } else {
      const ownedCount = teams.filter((t) => t.ownerHash === sess.ownerHash).length;
      if (ownedCount >= MAX_TEAMS_PER_OWNER) {
        return jsonResponse(
          {
            ok: false,
            code: "OWNER_TEAM_LIMIT_EXCEEDED",
            error: `Maximum ${MAX_TEAMS_PER_OWNER} teams per GitHub account (${ownedCount} registered)`,
          },
          403
        );
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    const isUpdate = slugIndex >= 0;
    const prev = isUpdate ? teams[slugIndex] : null;
    const entryType = rawEntryType || (prev && prev.entryType === "human" ? "human" : "model");
    let skillLevel;
    if (entryType === "human") {
      const rawSkill =
        body && body.skillLevel !== undefined && body.skillLevel !== null && body.skillLevel !== ""
          ? String(body.skillLevel).trim().toLowerCase()
          : isUpdate && prev && VALID_HUMAN_SKILL_SET.has(prev.skillLevel) && rawEntryType === null
            ? prev.skillLevel
            : "";
      if (!VALID_HUMAN_SKILL_SET.has(rawSkill)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_SKILL_LEVEL",
            error: 'Human division requires skillLevel: "pro", "veteran", or "enthusiast"',
          },
          400
        );
      }
      skillLevel = rawSkill;
    }

    const hasExplicitDriverPref = Boolean(
      body && (Object.prototype.hasOwnProperty.call(body, "preferredDriverId") || Object.prototype.hasOwnProperty.call(body, "driverId"))
    );
    let preferredDriverId =
      isUpdate && prev && typeof prev.preferredDriverId === "string" && prev.preferredDriverId
        ? prev.preferredDriverId
        : null;
    if (hasExplicitDriverPref) {
      const rawDriverPref = Object.prototype.hasOwnProperty.call(body, "preferredDriverId")
        ? body.preferredDriverId
        : body.driverId;
      const drvCheck = validateArenaDriverPreferenceInput(rawDriverPref);
      if (!drvCheck.ok) {
        return jsonResponse({ ok: false, code: "INVALID_DRIVER_ID", error: drvCheck.error }, 400);
      }
      preferredDriverId = drvCheck.value;
    }

    const hasExplicitColorPref = Boolean(
      body && (Object.prototype.hasOwnProperty.call(body, "preferredColorId") || Object.prototype.hasOwnProperty.call(body, "officialColorId"))
    );
    let preferredColorId =
      isUpdate && prev && Number.isInteger(prev.preferredColorId) && prev.preferredColorId >= 1
        ? prev.preferredColorId
        : null;
    if (hasExplicitColorPref) {
      const rawColorPref = Object.prototype.hasOwnProperty.call(body, "preferredColorId")
        ? body.preferredColorId
        : body.officialColorId;
      const colCheck = validateArenaColorPreferenceInput(rawColorPref);
      if (!colCheck.ok) {
        return jsonResponse({ ok: false, code: "INVALID_OFFICIAL_COLOR_ID", error: colCheck.error }, 400);
      }
      preferredColorId = colCheck.value;
    }

    const record = {
      teamSlug: isUpdate ? prev.teamSlug : teamSlug,
      ownerHash: sess.ownerHash,
      entryType,
      ...(entryType === "human" ? { skillLevel } : {}),
      ...(preferredDriverId ? { preferredDriverId } : {}),
      ...(preferredColorId !== null ? { preferredColorId } : {}),
      bio,
      status: "registered",
      registeredAt: prev && prev.registeredAt ? prev.registeredAt : nowIso,
      updatedAt: nowIso,
    };
    if (isUpdate) {
      teams[slugIndex] = record;
    } else {
      teams.push(record);
    }
    teams.sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));

    const nextRegistry = {
      schema: TEAMS_REGISTRY_SCHEMA,
      updatedAt: nowIso,
      rules: {
        uniqueTeamSlug: true,
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      },
      teams,
    };
    await saveTeamsRegistryKv(store, nextRegistry);

    let apiToken = null;
    let apiTokenExpiresAt = null;
    if (entryType === "model") {
      const tokenExpSec = Math.floor(nowMs / 1000) + TEAM_API_TOKEN_TTL_SECONDS;
      apiToken = await mintTeamApiToken({
        team: record.teamSlug.toLowerCase(),
        secret: signingSecret,
        expUnixSec: tokenExpSec,
      });
      apiTokenExpiresAt = new Date(tokenExpSec * 1000).toISOString();
    }
    const myTeams = teams.filter((t) => t.ownerHash === sess.ownerHash).map(sanitizePublicTeam);

    return jsonResponse(
      {
        ok: true,
        action: isUpdate ? "updated" : "registered",
        team: sanitizePublicTeam(record),
        apiToken,
        apiTokenExpiresAt,
        teams: myTeams,
      },
      isUpdate ? 200 : 201
    );
  }

  // 1i. Self-service upload Bearer token mint/re-issue for an owned team
  const tokenMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/token$/);
  if (req.method === "POST" && tokenMatch) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!store || !signingSecret) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Registry storage unavailable" }, 503);
    }
    let rawTeam;
    try {
      rawTeam = decodeURIComponent(tokenMatch[1]).trim();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_TEAM_SLUG", error: "Invalid team slug" }, 400);
    }
    if (!isValidTeamSlug(rawTeam)) {
      return jsonResponse({ ok: false, code: "INVALID_TEAM_SLUG", error: "Invalid team slug" }, 400);
    }
    const registry = await loadTeamsRegistryKv(store, nowMs);
    const found = registry.teams.find(
      (t) => String(t.teamSlug || "").toLowerCase() === rawTeam.toLowerCase()
    );
    if (!found) {
      return jsonResponse({ ok: false, code: "TEAM_NOT_FOUND", error: `Team "${rawTeam}" not registered` }, 404);
    }
    if (found.ownerHash !== sess.ownerHash) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "You do not own this team" }, 403);
    }
    if (found.entryType === "human") {
      return jsonResponse(
        {
          ok: false,
          code: "HUMAN_ENTRY_NO_UPLOAD_TOKEN",
          error: "Human division entries do not use model upload tokens",
        },
        400
      );
    }
    const tokenExpSec = Math.floor(nowMs / 1000) + TEAM_API_TOKEN_TTL_SECONDS;
    const apiToken = await mintTeamApiToken({
      team: found.teamSlug.toLowerCase(),
      secret: signingSecret,
      expUnixSec: tokenExpSec,
    });
    return jsonResponse({
      ok: true,
      team: found.teamSlug,
      apiToken,
      apiTokenExpiresAt: new Date(tokenExpSec * 1000).toISOString(),
    });
  }

  // 2. Trusted attestation root public key (SPKI PEM)
  if (req.method === "GET" && pathname === "/v1/attestation/root-key") {
    const pubPem = normalizePem(env.ATTESTATION_ROOT_PUBKEY_PEM);
    if (!pubPem) {
      return jsonResponse({ ok: false, error: "Attestation root public key not configured" }, 503);
    }
    return new Response(pubPem + "\n", {
      status: 200,
      headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
    });
  }

  // 3. Attestation endpoint (supports live upstream AMD SEV-SNP CVM proxy, KV sev_snp_live / prep snapshot, or signed gateway report)
  if (
    req.method === "GET" &&
    (pathname === "/v1/attestation" || pathname === "/v1/tee/attestation")
  ) {
    const nonce = extractClientNonce(req, url);

    if (env.ENCLAVE_UPSTREAM_URL) {
      const upstream = `${String(env.ENCLAVE_UPSTREAM_URL).replace(/\/+$/, "")}/v1/attestation?nonce=${encodeURIComponent(nonce)}`;
      const upRes = await fetch(upstream, { headers: { Accept: "application/json" } });
      const text = await upRes.text();
      return new Response(text, {
        status: upRes.status,
        headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }

    const liveSnapshot = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
    if (liveSnapshot) {
      const liveReport = await buildSignedAttestationFromLiveSnapshot(env, liveSnapshot, nonce, nowMs);
      if (!liveReport) {
        return jsonResponse(
          { ok: false, error: "TEE attestation signer not configured on gateway" },
          503
        );
      }
      return jsonResponse(liveReport, 200);
    }
    if (enclaveMode === "sev_snp_live") {
      // Fail closed in sev_snp_live: NEVER silently serve static env keys while claiming live AMD SEV-SNP!
      return jsonResponse(
        {
          ok: false,
          code: "LIVE_ATTESTATION_NOT_PUBLISHED",
          error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
        },
        503
      );
    }

    const report = await buildSignedAttestation(env, nonce, nowMs);
    if (!report) {
      return jsonResponse(
        { ok: false, error: "TEE attestation public key / signer not configured on gateway" },
        503
      );
    }
    return jsonResponse(report, 200);
  }

  // 4. Daily quota lookup (UTC+8)
  const quotaMatch = pathname.match(/^\/v1\/quota\/([^/]+)$/);
  if (req.method === "GET" && quotaMatch) {
    let rawTeam;
    try {
      rawTeam = decodeURIComponent(quotaMatch[1]).trim();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    if (!isValidTeamSlug(rawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = rawTeam.toLowerCase();
    const utc8Day = getUtc8DateKey(nowMs);
    const rec = (await kvReadJson(store, `quota:${team}:${utc8Day}`)) || { used: 0 };
    const used = Number(rec.used) || 0;
    return jsonResponse({
      ok: true,
      team,
      utc8Day,
      limit: DAILY_COMPUTE_POINTS_LIMIT,
      used,
      remaining: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - used),
    });
  }

  // 5. Dual-channel submission intake — small JSON fast-path (<= 4 MiB payload)
  //    Packages > 4 MiB MUST use POST /v1/submissions/uploads (binary chunked / direct R2 presigned PUT)
  //    so Cloudflare Workers isolates stay well below the 128 MB RAM limit.
  //    Legacy requests omitting `privacyMode` are ALWAYS treated strictly as `confidential` (fail-closed).
  if (req.method === "POST" && pathname === "/v1/submissions") {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }

    const bounded = await readBoundedTextBody(req, MAX_JSON_BODY_BYTES);
    if (!bounded.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "USE_BINARY_UPLOAD",
          maxJsonBodyBytes: MAX_JSON_BODY_BYTES,
          maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
          binaryUploadEndpoint: "/v1/submissions/uploads",
          error: `JSON submission body exceeds ${Math.round(MAX_JSON_BODY_BYTES / (1024 * 1024))} MiB limit — use binary upload at POST /v1/submissions/uploads for packages up to ${Math.round(MAX_PACKAGE_BYTES / (1024 * 1024))} MiB`,
        },
        413
      );
    }
    const rawText = bounded.text;

    const leakReason = containsPlaintextLeakMarker(rawText);
    if (leakReason) {
      return jsonResponse({ ok: false, code: "PLAINTEXT_REJECTED", error: leakReason }, 400);
    }

    let body;
    try {
      body = JSON.parse(rawText);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    if (!body || typeof body !== "object" || body.schema !== UPLOAD_REQUEST_SCHEMA) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_UPLOAD_SCHEMA",
          error: `Expected schema "${UPLOAD_REQUEST_SCHEMA}"`,
        },
        400
      );
    }

    const privacyRes = resolveRequestPrivacyMode(body);
    if (!privacyRes.ok) {
      return jsonResponse({ ok: false, code: privacyRes.code, error: privacyRes.error }, privacyRes.status);
    }
    const privacyMode = privacyRes.privacyMode;
    const isStandard = privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }

    const board = String(body.board || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const submissionKind = normalizeSubmissionKind(body.submissionKind);
    if (submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(body.trackId || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_TRACK_ID",
            error: `Invalid or excluded trackId "${rawTrack}" for single_tt`,
          },
          400
        );
      }
      trackId = rawTrack;
    }

    let envelope = null;
    let hdr = null;
    let payloadBytesBuf = null;
    let actualPayloadSha = "";

    if (isStandard) {
      if (body.envelope !== undefined || body.envelopeHeader !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard submission must not include an encrypted TEE envelope",
          },
          400
        );
      }
      const claimedSha = String(body.packageSha256 || "").trim().toLowerCase();
      const pkgB64 = typeof body.packageBase64 === "string" ? body.packageBase64 : "";
      if (!pkgB64 || !HEX_64_RX.test(claimedSha)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard submission requires packageBase64 and 64-hex packageSha256",
          },
          400
        );
      }
      try {
        payloadBytesBuf = base64ToBytes(pkgB64);
      } catch {
        return jsonResponse(
          { ok: false, code: "INVALID_STANDARD_PAYLOAD", error: "Standard submission contains invalid base64 packageBase64" },
          400
        );
      }
      if (payloadBytesBuf.byteLength > MAX_JSON_CIPHERTEXT_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "USE_BINARY_UPLOAD",
            maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
            binaryUploadEndpoint: "/v1/submissions/uploads",
            error: `Package (${payloadBytesBuf.byteLength} bytes) exceeds ${Math.round(MAX_JSON_CIPHERTEXT_BYTES / (1024 * 1024))} MiB JSON fast-path cap — use POST /v1/submissions/uploads`,
          },
          413
        );
      }
      if (payloadBytesBuf.byteLength < MIN_ZIP_BYTES) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ZIP", error: "Standard submission package is too small to be a valid .zip archive" },
          400
        );
      }
      if (
        body.packageBytes !== undefined &&
        (!Number.isSafeInteger(body.packageBytes) || body.packageBytes !== payloadBytesBuf.byteLength)
      ) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_SIZE_MISMATCH",
            error: `Declared packageBytes (${String(body.packageBytes)}) does not match decoded length (${payloadBytesBuf.byteLength})`,
          },
          400
        );
      }
      if (!isRawZipMagicBytes(payloadBytesBuf)) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ZIP", error: "Standard submission payload must be a valid .zip archive starting with PK\\x03\\x04" },
          400
        );
      }
      actualPayloadSha = await sha256Hex(payloadBytesBuf);
      if (!constantTimeHexEqual(actualPayloadSha, claimedSha)) {
        return jsonResponse(
          { ok: false, code: "PACKAGE_SHA_MISMATCH", error: "Standard package SHA-256 integrity mismatch" },
          400
        );
      }
    } else {
      if (body.packageBase64 !== undefined || body.packageBytes !== undefined || body.packageSha256 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "UNENCRYPTED_PAYLOAD_REJECTED",
            error: "Confidential channel accepts encrypted TEE envelopes only (plain package fields forbidden)",
          },
          400
        );
      }
      envelope = body.envelope;
      hdr = parseAndValidateEnvelopeHeader(envelope, { requireCipherBase64: true });
      if (!hdr.ok) {
        return jsonResponse({ ok: false, code: hdr.code, error: hdr.error }, hdr.status);
      }

      try {
        payloadBytesBuf = base64ToBytes(hdr.cipherB64);
      } catch {
        return jsonResponse(
          { ok: false, code: "MALFORMED_ENVELOPE", error: "Envelope contains invalid base64 ciphertext" },
          400
        );
      }

      if (payloadBytesBuf.byteLength === 0) {
        return jsonResponse(
          { ok: false, code: "CIPHERTEXT_SIZE_INVALID", error: "Ciphertext cannot be empty" },
          400
        );
      }
      if (payloadBytesBuf.byteLength > MAX_JSON_CIPHERTEXT_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "USE_BINARY_UPLOAD",
            maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
            binaryUploadEndpoint: "/v1/submissions/uploads",
            error: `Ciphertext (${payloadBytesBuf.byteLength} bytes) exceeds ${Math.round(MAX_JSON_CIPHERTEXT_BYTES / (1024 * 1024))} MiB JSON fast-path cap — use POST /v1/submissions/uploads`,
          },
          413
        );
      }

      // Refuse raw ZIP magic disguised inside ciphertextBytes
      if (isRawZipMagicBytes(payloadBytesBuf)) {
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected inside ciphertext field" },
          400
        );
      }

      actualPayloadSha = await sha256Hex(payloadBytesBuf);
      if (!constantTimeHexEqual(actualPayloadSha, hdr.cipherShaClaim)) {
        return jsonResponse(
          { ok: false, code: "CIPHERTEXT_SHA_MISMATCH", error: "Ciphertext SHA-256 integrity mismatch" },
          400
        );
      }

      // Verify envelope measurements match active gateway enclave measurements INDEPENDENTLY (AND semantics)
      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(hdr, activeMeas256, activeMeas384);
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: measCheck.error,
          },
          409
        );
      }
    }

    // Resolve team slug and enforce team-token ownership isolation
    const rawExplicitTeam =
      body.team ?? (!isStandard && envelope && envelope.metadata ? envelope.metadata.teamId : null);
    const explicitTeam = rawExplicitTeam ? String(rawExplicitTeam).trim() : "";
    if (explicitTeam && !isValidTeamSlug(explicitTeam)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error:
            'Invalid team slug (must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without "..")',
        },
        400
      );
    }
    const team = explicitTeam
      ? explicitTeam.toLowerCase()
      : auth.role === "team"
        ? auth.team
        : "anonymous-zip";
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        {
          ok: false,
          code: "TEAM_FORBIDDEN",
          error: `Token for team "${auth.team}" cannot submit on behalf of "${team}"`,
        },
        403
      );
    }

    const appPref = parseSubmissionAppearancePreferences(body);
    if (!appPref.ok) {
      return jsonResponse({ ok: false, code: appPref.code, error: appPref.error }, 400);
    }

    // Enforce UTC+8 daily 100 compute-point quota
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
    const prevUsed = Number(quotaRec.used) || 0;
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const submissionId = `sub_${utc8Day.replace(/-/g, "")}_${randomHex(8)}`;
    const receivedAt = new Date(nowMs).toISOString();
    const isBattleBoard = BATTLE_BOARD_IDS.has(board);
    const syncSingleTracks = resolveSyncSingleTracks(board, body.syncSingleTracks);
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
    const newUsed = prevUsed + costPoints;
    const teamProfile = store
      ? await resolveTeamProfileSnapshot(store, team, nowMs)
      : { teamDisplay: team, preferredDriverId: null, preferredColorId: null };
    const teamDisplay = teamProfile.teamDisplay;
    const resolvedDriverId = appPref.hasDriver ? appPref.explicitDriverId : teamProfile.preferredDriverId;
    const resolvedColorId = appPref.hasColor ? appPref.explicitColorId : teamProfile.preferredColorId;

    let meta;
    if (isStandard) {
      if (store) {
        const rawSlice = payloadBytesBuf.buffer.slice(
          payloadBytesBuf.byteOffset,
          payloadBytesBuf.byteOffset + payloadBytesBuf.byteLength
        );
        await store.put(`pkg_bin:${submissionId}:0`, rawSlice, metaPutOpts);
      }
      meta = {
        submissionId,
        status: isBattleBoard ? "queued_qualifier_tt" : "queued_standard_instant",
        privacyMode: PRIVACY_MODE_STANDARD,
        queueTier: QUEUE_TIER_STANDARD,
        payloadKind: "standard_zip",
        standardPrivacyAcknowledged: true,
        enclaveMode,
        phase: seasonPhase,
        board,
        ...(trackId ? { trackId } : {}),
        ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(board) ? { syncSingleTracks } : {}),
        team,
        teamDisplay,
        ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
        engineId: String(body.engineId || "rekart_phys"),
        kartId: body.kartId ? String(body.kartId) : null,
        ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
        ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
        packageBytes: payloadBytesBuf.byteLength,
        packageSha256: actualPayloadSha,
        storageBackend: "kv-binary",
        uploadMode: "json_small",
        sha256VerificationMode: "full_digest",
        partCount: 1,
        costPoints,
        retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
        qualifierRequired: isBattleBoard,
        utc8Day,
        receivedAt,
      };
    } else {
      const persistedEnvelope = hdr.isJudgeSchema
        ? { ...hdr.canonicalHeader, ciphertextBase64: hdr.cipherB64 }
        : {
            ...hdr.canonicalHeader,
            payload: { ...hdr.canonicalHeader.payload, ciphertextBase64: hdr.cipherB64 },
          };
      const envelopeJson = JSON.stringify(persistedEnvelope);
      const cipherChunks = await storeCiphertextEnvelope(store, submissionId, envelopeJson, {
        permanent: isBattleBoard,
      });
      meta = {
        submissionId,
        status: isBattleBoard ? "queued_qualifier_tt" : "queued_ciphertext",
        privacyMode: PRIVACY_MODE_CONFIDENTIAL,
        queueTier: QUEUE_TIER_CONFIDENTIAL,
        payloadKind: "tee_ciphertext",
        nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs),
        enclaveMode,
        phase: seasonPhase,
        board,
        ...(trackId ? { trackId } : {}),
        ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(board) ? { syncSingleTracks } : {}),
        team,
        teamDisplay,
        ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
        engineId: String(body.engineId || "rekart_phys"),
        kartId: body.kartId ? String(body.kartId) : null,
        ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
        ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
        envelopeSchema: envelope.schema,
        measurementSha256: String(hdr.envMeas256 || ""),
        ...(hdr.envMeas384 ? { launchMeasurementSha384: String(hdr.envMeas384) } : {}),
        ciphertextBytes: payloadBytesBuf.byteLength,
        ciphertextSha256: actualPayloadSha,
        storageBackend: "kv-json",
        uploadMode: "json_small",
        sha256VerificationMode: "full_digest",
        cipherChunks,
        costPoints,
        retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
        qualifierRequired: isBattleBoard,
        utc8Day,
        receivedAt,
      };
    }

    if (store) {
      await store.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
      await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
        expirationTtl: 48 * 3600,
      });
      const idxKey = `team_subs:${team}`;
      const existing = (await kvReadJson(store, idxKey)) || [];
      existing.push(submissionId);
      await store.put(idxKey, JSON.stringify(existing.slice(-200)));
      if (isStandard) {
        await enqueueStandardJudgeJob(store, meta);
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      } else {
        await enqueueConfidentialJudgeJob(store, meta);
      }
    }

    return jsonResponse(
      {
        ok: true,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  // 5a. Binary / R2 Presigned Upload — Init Session (supports 1 B .. 64 MiB with <= 8 MiB Worker RAM)
  if (req.method === "POST" && pathname === "/v1/submissions/uploads") {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }

    const bounded = await readBoundedTextBody(req, MAX_UPLOAD_INIT_BODY_BYTES);
    if (!bounded.ok) {
      return jsonResponse(
        { ok: false, code: "INIT_BODY_TOO_LARGE", error: "Binary upload init metadata exceeds 64 KiB limit" },
        413
      );
    }
    const leakReason = containsPlaintextLeakMarker(bounded.text);
    if (leakReason) {
      return jsonResponse({ ok: false, code: "PLAINTEXT_REJECTED", error: leakReason }, 400);
    }

    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    if (!body || typeof body !== "object" || body.schema !== BINARY_UPLOAD_INIT_SCHEMA) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_UPLOAD_SCHEMA",
          error: `Expected schema "${BINARY_UPLOAD_INIT_SCHEMA}"`,
        },
        400
      );
    }

    const privacyRes = resolveRequestPrivacyMode(body);
    if (!privacyRes.ok) {
      return jsonResponse({ ok: false, code: privacyRes.code, error: privacyRes.error }, privacyRes.status);
    }
    const privacyMode = privacyRes.privacyMode;
    const isStandard = privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }
    const queueTier = isStandard ? QUEUE_TIER_STANDARD : QUEUE_TIER_CONFIDENTIAL;

    const board = String(body.board || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const submissionKind = normalizeSubmissionKind(body.submissionKind);
    if (submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(body.trackId || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_TRACK_ID",
            error: `Invalid or excluded trackId "${rawTrack}" for single_tt`,
          },
          400
        );
      }
      trackId = rawTrack;
    }

    let envelopeHeader = null;
    let hdr = null;
    let declaredPayloadBytes = 0;
    let declaredPayloadSha = "";

    if (isStandard) {
      if (body.envelopeHeader !== undefined || body.envelope !== undefined || body.packageBase64 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard binary upload init requires packageBytes + packageSha256 only (no envelope or base64)",
          },
          400
        );
      }
      const pkgBytes = body.packageBytes;
      if (typeof pkgBytes === "number" && pkgBytes > MAX_PACKAGE_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_TOO_LARGE",
            error: `packageBytes (${pkgBytes}) exceeds max limit (${MAX_PACKAGE_BYTES})`,
          },
          413
        );
      }
      if (!Number.isSafeInteger(pkgBytes) || pkgBytes < MIN_ZIP_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_SIZE_INVALID",
            error: `packageBytes (${String(pkgBytes)}) outside allowed range (${MIN_ZIP_BYTES}..${MAX_PACKAGE_BYTES})`,
          },
          400
        );
      }
      const pkgSha = String(body.packageSha256 || "").trim().toLowerCase();
      if (!HEX_64_RX.test(pkgSha)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard binary upload init requires 64-hex packageSha256",
          },
          400
        );
      }
      declaredPayloadBytes = pkgBytes;
      declaredPayloadSha = pkgSha;
    } else {
      if (body.packageBytes !== undefined || body.packageSha256 !== undefined || body.packageBase64 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "UNENCRYPTED_PAYLOAD_REJECTED",
            error: "Confidential channel accepts encrypted TEE envelopeHeader only (plain package fields forbidden)",
          },
          400
        );
      }
      envelopeHeader = body.envelopeHeader;
      hdr = parseAndValidateEnvelopeHeader(envelopeHeader, { forbidCipherBase64: true });
      if (!hdr.ok) {
        return jsonResponse({ ok: false, code: hdr.code, error: hdr.error }, hdr.status);
      }

      const ciphertextBytes = hdr.cipherBytesClaim;
      if (!Number.isSafeInteger(ciphertextBytes) || ciphertextBytes <= 0 || ciphertextBytes > MAX_PACKAGE_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "CIPHERTEXT_SIZE_INVALID",
            error: `ciphertextBytes (${String(ciphertextBytes)}) outside allowed range (1..${MAX_PACKAGE_BYTES})`,
          },
          ciphertextBytes > MAX_PACKAGE_BYTES ? 413 : 400
        );
      }

      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(hdr, activeMeas256, activeMeas384);
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: measCheck.error,
          },
          409
        );
      }
      declaredPayloadBytes = ciphertextBytes;
      declaredPayloadSha = hdr.cipherShaClaim;
    }

    const rawExplicitTeam =
      body.team ??
      (!isStandard && envelopeHeader && envelopeHeader.metadata ? envelopeHeader.metadata.teamId : null);
    const explicitTeam = rawExplicitTeam ? String(rawExplicitTeam).trim() : "";
    if (explicitTeam && !isValidTeamSlug(explicitTeam)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error: 'Invalid team slug (must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without "..")',
        },
        400
      );
    }
    const team = explicitTeam
      ? explicitTeam.toLowerCase()
      : auth.role === "team"
        ? auth.team
        : "anonymous-zip";
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        {
          ok: false,
          code: "TEAM_FORBIDDEN",
          error: `Token for team "${auth.team}" cannot submit on behalf of "${team}"`,
        },
        403
      );
    }

    const appPref = parseSubmissionAppearancePreferences(body);
    if (!appPref.ok) {
      return jsonResponse({ ok: false, code: appPref.code, error: appPref.error }, 400);
    }

    // Pre-check daily quota BEFORE accepting binary transfer (re-checked & deducted atomically on /complete)
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
    const prevUsed = Number(quotaRec.used) || 0;
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const dayCompact = utc8Day.replace(/-/g, "");
    const uploadId = `upl_${dayCompact}_${randomHex(10)}`;
    const submissionId = `sub_${dayCompact}_${randomHex(8)}`;
    const expiresAtMs = nowMs + UPLOAD_SESSION_TTL_SECONDS * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const syncSingleTracks = resolveSyncSingleTracks(board, body.syncSingleTracks);
    const teamProfile = store
      ? await resolveTeamProfileSnapshot(store, team, nowMs)
      : { teamDisplay: team, preferredDriverId: null, preferredColorId: null };
    const teamDisplay = teamProfile.teamDisplay;
    const resolvedDriverId = appPref.hasDriver ? appPref.explicitDriverId : teamProfile.preferredDriverId;
    const resolvedColorId = appPref.hasColor ? appPref.explicitColorId : teamProfile.preferredColorId;
    const baseSession = {
      uploadId,
      submissionId,
      uploadMode: uploadCaps.mode,
      privacyMode,
      queueTier,
      payloadKind: isStandard ? "standard_zip" : "tee_ciphertext",
      team,
      teamDisplay,
      ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
      board,
      ...(trackId ? { trackId } : {}),
      ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(board) ? { syncSingleTracks } : {}),
      engineId: String(body.engineId || "rekart_phys"),
      kartId: body.kartId ? String(body.kartId) : null,
      ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
      ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
      payloadBytes: declaredPayloadBytes,
      payloadSha256: declaredPayloadSha,
      ...(isStandard
        ? {
            standardPrivacyAcknowledged: true,
            packageBytes: declaredPayloadBytes,
            packageSha256: declaredPayloadSha,
          }
        : {
            envelopeHeader: hdr.canonicalHeader,
            envelopeSchema: envelopeHeader.schema,
            measurementSha256: hdr.envMeas256,
            ...(hdr.envMeas384 ? { launchMeasurementSha384: String(hdr.envMeas384) } : {}),
            ciphertextBytes: declaredPayloadBytes,
            ciphertextSha256: declaredPayloadSha,
          }),
      costPoints,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs,
    };

    const r2ObjectKey = isStandard
      ? `standard/${submissionId}/submission.zip`
      : `cipher/${submissionId}/payload.bin`;

    if (uploadCaps.mode === "r2_presigned_put") {
      const r2Key = r2ObjectKey;
      const presigned = await createR2PresignedPutUrl({
        accountId: uploadCaps.r2Config.accountId,
        bucketName: uploadCaps.r2Config.bucketName,
        objectKey: r2Key,
        accessKeyId: uploadCaps.r2Config.accessKeyId,
        secretAccessKey: uploadCaps.r2Config.secretAccessKey,
        contentLength: declaredPayloadBytes,
        sha256HexDigest: declaredPayloadSha,
        expiresSec: R2_PRESIGNED_TTL_SECONDS,
        nowMs,
        s3Endpoint: uploadCaps.r2Config.s3Endpoint,
      });
      await store.put(
        `upload:${uploadId}`,
        JSON.stringify({ ...baseSession, r2Key, partCount: 1 }),
        { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
      );
      return jsonResponse(
        {
          ok: true,
          uploadId,
          submissionId,
          privacyMode,
          queueTier,
          uploadMode: "r2_presigned_put",
          putUrl: presigned.putUrl,
          putHeaders: presigned.putHeaders,
          completeUrl: `/v1/submissions/uploads/${uploadId}/complete`,
          abortUrl: `/v1/submissions/uploads/${uploadId}`,
          expiresAt: presigned.expiresAt,
        },
        201
      );
    }

    const chunkSizeBytes = uploadCaps.chunkBytes;
    const partCount = Math.ceil(declaredPayloadBytes / chunkSizeBytes);
    let r2Key = null;
    let r2UploadId = null;
    if (uploadCaps.mode === "r2_multipart") {
      r2Key = r2ObjectKey;
      try {
        const mpu = await r2Bucket.createMultipartUpload(r2Key, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: {
            submissionId,
            team,
            privacyMode,
            ...(isStandard
              ? { packageSha256: declaredPayloadSha }
              : { ciphertextSha256: declaredPayloadSha }),
          },
        });
        r2UploadId = mpu.uploadId;
      } catch (err) {
        return jsonResponse(
          { ok: false, code: "R2_MULTIPART_INIT_FAILED", error: `Failed to initialize R2 multipart upload: ${err.message || err}` },
          502
        );
      }
    }

    await store.put(
      `upload:${uploadId}`,
      JSON.stringify({
        ...baseSession,
        ...(r2Key ? { r2Key, r2UploadId } : {}),
        chunkSizeBytes,
        partCount,
      }),
      { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
    );

    return jsonResponse(
      {
        ok: true,
        uploadId,
        submissionId,
        privacyMode,
        queueTier,
        uploadMode: uploadCaps.mode,
        chunkSizeBytes,
        partCount,
        partUrlTemplate: `/v1/submissions/uploads/${uploadId}/parts/{partIndex}`,
        completeUrl: `/v1/submissions/uploads/${uploadId}/complete`,
        abortUrl: `/v1/submissions/uploads/${uploadId}`,
        expiresAt,
      },
      201
    );
  }

  // 5b. Binary Chunked Upload — PUT Raw Binary Part (8 MiB KV staging / 8 MiB R2 multipart, zero Base64)
  const partMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)\/parts\/(\d+)$/);
  if (req.method === "PUT" && partMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(partMatch[1]);
    const partIndex = Number(partMatch[2]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId) || !Number.isSafeInteger(partIndex) || partIndex < 0) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_PART", error: "Invalid uploadId or partIndex" }, 400);
    }

    const session = await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found or expired" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot upload parts for another team" }, 403);
    }
    // Check committed state FIRST so stale/post-complete PUTs never mutate or clean up committed data
    if (await kvReadJson(store, `meta:${session.submissionId}`)) {
      await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    if (Number(session.expiresAtMs) <= nowMs) {
      await cleanupUploadSession(store, r2Bucket, session);
      return jsonResponse({ ok: false, code: "UPLOAD_EXPIRED", error: "Upload session has expired" }, 410);
    }
    if (BATTLE_BOARD_IDS.has(session.board) && !isBattleBoardsOpen(env)) {
      await cleanupUploadSession(store, r2Bucket, session);
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${session.board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }
    if (session.uploadMode === "r2_presigned_put") {
      return jsonResponse(
        {
          ok: false,
          code: "WRONG_UPLOAD_MODE",
          error: "This session uses direct r2_presigned_put; upload directly to putUrl instead of /parts",
        },
        400
      );
    }
    if (partIndex >= Number(session.partCount)) {
      return jsonResponse(
        { ok: false, code: "INVALID_PART_INDEX", error: `partIndex ${partIndex} out of range 0..${session.partCount - 1}` },
        400
      );
    }

    const isStandard = session.privacyMode === PRIVACY_MODE_STANDARD;
    const declaredTotalBytes = Number(session.payloadBytes ?? (isStandard ? session.packageBytes : session.ciphertextBytes));
    const declaredTotalSha = String(session.payloadSha256 || (isStandard ? session.packageSha256 : session.ciphertextSha256) || "");
    const chunkSize = Number(session.chunkSizeBytes);
    const expectedPartBytes =
      partIndex === Number(session.partCount) - 1
        ? declaredTotalBytes - partIndex * chunkSize
        : chunkSize;

    const bounded = await readBoundedBinaryBody(req, chunkSize);
    if (!bounded.ok) {
      return jsonResponse(
        { ok: false, code: "PART_TOO_LARGE", error: `Part exceeds max chunk size (${chunkSize} bytes)` },
        413
      );
    }
    const partBuf = bounded.bytes;
    if (partBuf.byteLength !== expectedPartBytes) {
      return jsonResponse(
        {
          ok: false,
          code: "PART_SIZE_MISMATCH",
          error: `Part ${partIndex} expected ${expectedPartBytes} bytes, received ${partBuf.byteLength}`,
        },
        400
      );
    }

    // Channel-strict magic byte boundary on part 0:
    //   - `confidential`: MUST reject raw unencrypted ZIP magic (`PK\x03\x04`)
    //   - `standard`:     MUST require valid ZIP magic (`PK\x03\x04`)
    if (partIndex === 0) {
      if (isStandard) {
        if (!isRawZipMagicBytes(partBuf)) {
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_SUBMISSION_ZIP",
              error: "Standard submission binary part 0 must begin with valid .zip magic bytes (PK\\x03\\x04)",
            },
            400
          );
        }
      } else if (isRawZipMagicBytes(partBuf)) {
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected in binary part 0" },
          400
        );
      }
    }

    const actualPartSha = await sha256Hex(partBuf);
    const claimedPartSha = String(req.headers.get("X-Chunk-Sha256") || "").trim().toLowerCase();
    if (claimedPartSha) {
      if (!HEX_64_RX.test(claimedPartSha) || !constantTimeHexEqual(actualPartSha, claimedPartSha)) {
        return jsonResponse(
          { ok: false, code: "PART_SHA_MISMATCH", error: `Part ${partIndex} SHA-256 mismatch` },
          400
        );
      }
    }
    if (Number(session.partCount) === 1 && !constantTimeHexEqual(actualPartSha, declaredTotalSha)) {
      return jsonResponse(
        {
          ok: false,
          code: isStandard ? "PACKAGE_SHA_MISMATCH" : "CIPHERTEXT_SHA_MISMATCH",
          error: isStandard ? "Standard package SHA-256 integrity mismatch" : "Ciphertext SHA-256 integrity mismatch",
        },
        400
      );
    }

    let etag = null;
    if (session.uploadMode === "r2_multipart") {
      if (!r2Bucket || !session.r2Key || !session.r2UploadId) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
      }
      try {
        const mpu = r2Bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId);
        const uploaded = await mpu.uploadPart(partIndex + 1, partBuf);
        etag = uploaded && uploaded.etag ? String(uploaded.etag) : null;
      } catch (err) {
        return jsonResponse(
          { ok: false, code: "R2_PART_UPLOAD_FAILED", error: `Failed to store R2 part ${partIndex}: ${err.message || err}` },
          502
        );
      }
    } else {
      // Always stage uncommitted binary parts under TTL-bounded `upload_bin:` (never permanent before /complete!)
      await store.put(`upload_bin:${uploadId}:${partIndex}`, partBuf.buffer, {
        expirationTtl: UPLOAD_SESSION_TTL_SECONDS,
      });
    }

    // Per-part receipt stored in its own KV key (zero read-modify-write races under concurrent part PUTs)
    await store.put(
      `upload_part:${uploadId}:${partIndex}`,
      JSON.stringify({
        partIndex,
        bytes: partBuf.byteLength,
        sha256: actualPartSha,
        ...(etag ? { etag } : {}),
      }),
      { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
    );

    return jsonResponse({
      ok: true,
      uploadId,
      partIndex,
      bytes: partBuf.byteLength,
      sha256: actualPartSha,
      ...(etag ? { etag } : {}),
    });
  }

  // 5c. Binary / R2 Upload — Finalize & Commit Submission
  const completeMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)\/complete$/);
  if (req.method === "POST" && completeMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(completeMatch[1]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId)) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_ID", error: "Invalid uploadId" }, 400);
    }

    const session = await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found or already completed" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot complete another team's upload" }, 403);
    }

    // Guard against duplicate completion replays BEFORE checking expiry or running any cleanup
    const existingMeta = await kvReadJson(store, `meta:${session.submissionId}`);
    if (existingMeta) {
      await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    if (Number(session.expiresAtMs) <= nowMs) {
      await cleanupUploadSession(store, r2Bucket, session);
      return jsonResponse({ ok: false, code: "UPLOAD_EXPIRED", error: "Upload session has expired" }, 410);
    }
    if (BATTLE_BOARD_IDS.has(session.board) && !isBattleBoardsOpen(env)) {
      await cleanupUploadSession(store, r2Bucket, session);
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${session.board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    // Re-check UTC+8 daily quota before verification & promotion
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${session.team}:${utc8Day}`;
    const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
    const prevUsed = Number(quotaRec.used) || 0;
    const costPoints = Number(session.costPoints) || BOARD_COSTS[session.board];
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      await cleanupUploadSession(store, r2Bucket, session);
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${session.board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const isStandard = session.privacyMode === PRIVACY_MODE_STANDARD;
    const declaredTotalBytes = Number(session.payloadBytes ?? (isStandard ? session.packageBytes : session.ciphertextBytes));
    const declaredTotalSha = String(session.payloadSha256 || (isStandard ? session.packageSha256 : session.ciphertextSha256) || "");
    const sizeErrCode = isStandard ? "PACKAGE_SIZE_INVALID" : "CIPHERTEXT_SIZE_INVALID";
    const shaErrCode = isStandard ? "PACKAGE_SHA_MISMATCH" : "CIPHERTEXT_SHA_MISMATCH";
    const shaErrMsg = isStandard ? "Standard package SHA-256 integrity mismatch" : "Ciphertext SHA-256 integrity mismatch";
    const kvBinPrefix = isStandard ? "pkg_bin" : "cipher_bin";
    const hasNativeDigestStream = typeof crypto !== "undefined" && typeof crypto.DigestStream === "function";

    const verifyFullMultipart =
      declaredTotalBytes <= MULTIPART_AUTO_FULL_SHA256_MAX_BYTES ||
      String(env.VERIFY_MULTIPART_FULL_SHA256 || "") === "1" ||
      (isStandard && hasNativeDigestStream);

    const isBattleBoard = BATTLE_BOARD_IDS.has(session.board);
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
    let storageBackend = "kv-binary";
    let sha256VerificationMode = "full_digest";
    let partSha256s = null;
    const partCount = Number(session.partCount) || 1;

    if (session.uploadMode === "r2_presigned_put") {
      if (!r2Bucket || !session.r2Key) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
      }
      storageBackend = "r2";
      const head = await r2Bucket.head(session.r2Key);
      if (!head) {
        return jsonResponse(
          {
            ok: false,
            code: "UPLOAD_INCOMPLETE",
            error: isStandard
              ? "Standard package object has not been uploaded to R2 putUrl yet"
              : "Ciphertext object has not been uploaded to R2 putUrl yet",
          },
          400
        );
      }
      if (Number(head.size) !== declaredTotalBytes) {
        await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
        return jsonResponse(
          {
            ok: false,
            code: sizeErrCode,
            error: `Uploaded R2 object size (${head.size} bytes) does not match declared ${declaredTotalBytes} bytes`,
          },
          400
        );
      }

      // Range-read strictly the first 4 bytes to enforce channel magic-byte boundary (4 bytes RAM!)
      const prefixObj = await r2Bucket.get(session.r2Key, { range: { offset: 0, length: 4 } });
      if (!prefixObj) {
        return jsonResponse(
          { ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to inspect uploaded R2 object header" },
          400
        );
      }
      const prefixBytes = new Uint8Array(await prefixObj.arrayBuffer());
      if (isStandard) {
        if (!isRawZipMagicBytes(prefixBytes)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_SUBMISSION_ZIP",
              error: "Uploaded R2 standard object is not a valid .zip archive (missing PK\\x03\\x04 header)",
            },
            400
          );
        }
      } else if (isRawZipMagicBytes(prefixBytes)) {
        await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected in uploaded R2 object" },
          400
        );
      }

      if (head.checksums && head.checksums.sha256) {
        const r2ShaHex = bytesToHex(new Uint8Array(head.checksums.sha256));
        if (!constantTimeHexEqual(r2ShaHex, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
          return jsonResponse(
            { ok: false, code: shaErrCode, error: "R2 object SHA-256 checksum mismatch" },
            400
          );
        }
        sha256VerificationMode = "r2_checksum";
      } else if (verifyFullMultipart) {
        const obj = await r2Bucket.get(session.r2Key);
        if (!obj || !obj.body) {
          return jsonResponse({ ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to read R2 object body" }, 400);
        }
        const actualSha = await hashReadableStreamSha256Hex(obj.body);
        if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
          return jsonResponse(
            { ok: false, code: shaErrCode, error: "R2 object SHA-256 integrity mismatch" },
            400
          );
        }
        sha256VerificationMode = "full_digest";
      } else {
        sha256VerificationMode = "r2_sigv4_checksum";
      }
    } else {
      // Collect & verify all part receipts for r2_multipart or kv_binary
      const missingParts = [];
      const partRecs = [];
      let totalBytes = 0;
      for (let i = 0; i < partCount; i += 1) {
        const rec = await kvReadJson(store, `upload_part:${uploadId}:${i}`);
        if (!rec) {
          missingParts.push(i);
        } else {
          partRecs.push(rec);
          totalBytes += Number(rec.bytes) || 0;
        }
      }
      if (missingParts.length > 0) {
        return jsonResponse(
          {
            ok: false,
            code: "UPLOAD_INCOMPLETE",
            missingParts,
            error: `Missing ${missingParts.length} upload part(s): ${missingParts.slice(0, 8).join(", ")}`,
          },
          400
        );
      }
      if (totalBytes !== declaredTotalBytes) {
        await cleanupUploadSession(store, r2Bucket, session);
        return jsonResponse(
          {
            ok: false,
            code: sizeErrCode,
            error: `Combined part size (${totalBytes} bytes) does not match declared ${declaredTotalBytes} bytes`,
          },
          400
        );
      }
      partSha256s = partRecs.map((r) => r.sha256);

      if (session.uploadMode === "r2_multipart") {
        if (!r2Bucket || !session.r2Key || !session.r2UploadId) {
          return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
        }
        storageBackend = "r2";
        try {
          const mpu = r2Bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId);
          await mpu.complete(
            partRecs.map((r, idx) => ({
              partNumber: idx + 1,
              etag: r.etag,
            }))
          );
        } catch (err) {
          if (await kvReadJson(store, `meta:${session.submissionId}`)) {
            await store.delete(`upload:${uploadId}`);
            return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
          }
          return jsonResponse(
            { ok: false, code: "R2_MULTIPART_COMPLETE_FAILED", error: `Failed to complete R2 multipart upload: ${err.message || err}` },
            502
          );
        }
        const head = await r2Bucket.head(session.r2Key);
        if (!head || Number(head.size) !== declaredTotalBytes) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
          return jsonResponse(
            { ok: false, code: sizeErrCode, error: "Completed R2 multipart size mismatch" },
            400
          );
        }
        if (partCount === 1) {
          if (!constantTimeHexEqual(partRecs[0].sha256, declaredTotalSha)) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
            return jsonResponse(
              { ok: false, code: shaErrCode, error: shaErrMsg },
              400
            );
          }
          sha256VerificationMode = "full_digest";
        } else if (verifyFullMultipart) {
          const obj = await r2Bucket.get(session.r2Key);
          if (!obj || !obj.body) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
            return jsonResponse(
              { ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to read completed R2 object body" },
              400
            );
          }
          const actualSha = await hashReadableStreamSha256Hex(obj.body);
          if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true });
            return jsonResponse(
              { ok: false, code: shaErrCode, error: shaErrMsg },
              400
            );
          }
          sha256VerificationMode = "full_digest";
        } else {
          sha256VerificationMode = isStandard ? "per_part_verified_zip" : "per_part_verified_tee_gcm";
        }
      } else {
        // kv_binary: single-pass streaming read from TTL-bounded `upload_bin:` -> promote to `cipher_bin:` / `pkg_bin:`
        // (Peak Worker RAM <= 8 MiB; total KV ops for 64 MiB <= 35 on complete, <= 40 on rollback — safe under Free-tier 50 subrequest cap!)
        storageBackend = "kv-binary";
        if (partCount === 1 && !constantTimeHexEqual(partRecs[0].sha256, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session);
          return jsonResponse(
            { ok: false, code: shaErrCode, error: shaErrMsg },
            400
          );
        }
        const needMultiPartHash = partCount > 1 && verifyFullMultipart;
        const hasher = needMultiPartHash ? createStreamingSha256() : null;
        let promotedCount = 0;
        let hashOk = true;
        try {
          for (let i = 0; i < partCount; i += 1) {
            const rawChunk = await store.get(`upload_bin:${uploadId}:${i}`, "arrayBuffer");
            if (!rawChunk) {
              hashOk = false;
              if (hasher) await hasher.abort();
              if (!(await kvReadJson(store, `meta:${session.submissionId}`))) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`);
                }
              }
              // Staging `upload_part:`/`upload_bin:` keys already expire in 1h; skip deleting them to stay <= 40 KV subreqs.
              await cleanupUploadSession(store, r2Bucket, session, { skipStagingKeyDeletes: true });
              return jsonResponse(
                { ok: false, code: "UPLOAD_INCOMPLETE", error: `KV staging binary chunk ${i} missing` },
                400
              );
            }
            if (hasher) await hasher.update(new Uint8Array(rawChunk));
            await store.put(`${kvBinPrefix}:${session.submissionId}:${i}`, rawChunk, metaPutOpts);
            promotedCount += 1;
          }
          if (hasher) {
            const actualSha = await hasher.digestHex();
            if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
              hashOk = false;
              if (!(await kvReadJson(store, `meta:${session.submissionId}`))) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`);
                }
              }
              // Delete session key immediately; TTL-bounded staging keys auto-expire in 1h (keeps 64 MiB rollback <= 38 KV subreqs).
              await cleanupUploadSession(store, r2Bucket, session, { skipStagingKeyDeletes: true });
              return jsonResponse(
                { ok: false, code: shaErrCode, error: shaErrMsg },
                400
              );
            }
          }
        } catch (err) {
          if (hasher && hashOk) await hasher.abort().catch(() => {});
          if (promotedCount > 0) {
            try {
              if (!(await kvReadJson(store, `meta:${session.submissionId}`))) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`).catch(() => {});
                }
              }
            } catch {
              // Best-effort cleanup on unexpected promotion failure
            }
          }
          throw err;
        }
        sha256VerificationMode =
          partCount === 1 || needMultiPartHash
            ? "full_digest"
            : isStandard
              ? "per_part_verified_zip"
              : "per_part_verified_tee_gcm";
      }
    }

    // Final re-check of duplicate commit & quota right before committing (shrinks concurrent KV race window)
    if (await kvReadJson(store, `meta:${session.submissionId}`)) {
      await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    const freshQuotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
    const freshUsed = Number(freshQuotaRec.used) || 0;
    if (freshUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      if (storageBackend === "kv-binary" && !(await kvReadJson(store, `meta:${session.submissionId}`))) {
        for (let i = 0; i < partCount; i += 1) {
          await store.delete(`${kvBinPrefix}:${session.submissionId}:${i}`);
        }
      }
      await cleanupUploadSession(store, r2Bucket, session, {
        deleteR2Object: storageBackend === "r2",
        skipStagingKeyDeletes: storageBackend === "kv-binary",
      });
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${freshUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${session.board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: freshUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - freshUsed),
        },
        429
      );
    }

    const receivedAt = new Date(nowMs).toISOString();
    const newUsed = freshUsed + costPoints;

    const meta = isStandard
      ? {
          submissionId: session.submissionId,
          status: isBattleBoard ? "queued_qualifier_tt" : "queued_standard_instant",
          privacyMode: PRIVACY_MODE_STANDARD,
          queueTier: QUEUE_TIER_STANDARD,
          payloadKind: "standard_zip",
          standardPrivacyAcknowledged: true,
          enclaveMode,
          phase: seasonPhase,
          board: session.board,
          ...(session.trackId ? { trackId: session.trackId } : {}),
          ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(session.board)
            ? { syncSingleTracks: resolveSyncSingleTracks(session.board, session.syncSingleTracks) }
            : {}),
          team: session.team,
          ...(session.teamDisplay ? { teamDisplay: session.teamDisplay } : {}),
          ...(session.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          engineId: session.engineId,
          kartId: session.kartId,
          ...(session.driverId ? { driverId: session.driverId } : {}),
          ...(Number.isInteger(session.officialColorId) ? { officialColorId: session.officialColorId } : {}),
          packageBytes: declaredTotalBytes,
          packageSha256: declaredTotalSha,
          storageBackend,
          uploadMode: session.uploadMode,
          sha256VerificationMode,
          ...(session.r2Key ? { r2Key: session.r2Key } : {}),
          partCount,
          ...(partSha256s ? { partSha256s } : {}),
          costPoints,
          retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
          qualifierRequired: isBattleBoard,
          utc8Day,
          receivedAt,
        }
      : {
          submissionId: session.submissionId,
          status: isBattleBoard ? "queued_qualifier_tt" : "queued_ciphertext",
          privacyMode: PRIVACY_MODE_CONFIDENTIAL,
          queueTier: QUEUE_TIER_CONFIDENTIAL,
          payloadKind: "tee_ciphertext",
          nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs),
          enclaveMode,
          phase: seasonPhase,
          board: session.board,
          ...(session.trackId ? { trackId: session.trackId } : {}),
          ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(session.board)
            ? { syncSingleTracks: resolveSyncSingleTracks(session.board, session.syncSingleTracks) }
            : {}),
          team: session.team,
          ...(session.teamDisplay ? { teamDisplay: session.teamDisplay } : {}),
          ...(session.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          engineId: session.engineId,
          kartId: session.kartId,
          ...(session.driverId ? { driverId: session.driverId } : {}),
          ...(Number.isInteger(session.officialColorId) ? { officialColorId: session.officialColorId } : {}),
          envelopeSchema: session.envelopeSchema,
          measurementSha256: String(session.measurementSha256 || ""),
          ...(session.launchMeasurementSha384 ? { launchMeasurementSha384: String(session.launchMeasurementSha384) } : {}),
          ciphertextBytes: declaredTotalBytes,
          ciphertextSha256: declaredTotalSha,
          storageBackend,
          uploadMode: session.uploadMode,
          sha256VerificationMode,
          ...(session.r2Key ? { r2Key: session.r2Key } : {}),
          partCount,
          ...(partSha256s ? { partSha256s } : {}),
          costPoints,
          retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
          qualifierRequired: isBattleBoard,
          utc8Day,
          receivedAt,
        };

    if (!isStandard) {
      await store.put(`cipher_hdr:${session.submissionId}`, JSON.stringify(session.envelopeHeader), metaPutOpts);
    }
    await store.put(`meta:${session.submissionId}`, JSON.stringify(meta), metaPutOpts);
    await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
      expirationTtl: 48 * 3600,
    });
    const idxKey = `team_subs:${session.team}`;
    const existing = (await kvReadJson(store, idxKey)) || [];
    existing.push(session.submissionId);
    await store.put(idxKey, JSON.stringify(existing.slice(-200)));

    // Delete upload session key immediately (staging `upload_part:`/`upload_bin:` keys also auto-expire in 1 h)
    await store.delete(`upload:${uploadId}`);
    if (isStandard) {
      await enqueueStandardJudgeJob(store, meta);
      triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
    } else {
      await enqueueConfidentialJudgeJob(store, meta);
    }

    return jsonResponse(
      {
        ok: true,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  // 5d. Binary / R2 Upload — Abort Uncommitted Session & Clean Up Partial Storage
  const abortMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)$/);
  if (req.method === "DELETE" && abortMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(abortMatch[1]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId)) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_ID", error: "Invalid uploadId" }, 400);
    }
    const session = await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot abort another team's upload" }, 403);
    }
    // Never abort or delete an already-committed submission under KV eventual consistency
    if (await kvReadJson(store, `meta:${session.submissionId}`)) {
      await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    await cleanupUploadSession(store, r2Bucket, session);
    return jsonResponse({ ok: true, uploadId, aborted: true });
  }

  // 6. Submission metadata receipt & one-click delete (authenticated via team token, admin token, or portal session + owner check)
  const subMatch = pathname.match(/^\/v1\/submissions\/([^/]+)$/);
  if (subMatch) {
    const auth = await authenticateBearerOrSessionRequest(req, env, store, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const submissionId = safeDecodePathParam(subMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) return jsonResponse({ ok: false, error: "Submission not found" }, 404);
    if (!isAuthorizedForTeam(auth, meta.team)) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot access another team's submission" },
        403
      );
    }
    if (req.method === "GET") {
      return jsonResponse({ ok: true, submission: meta });
    }
    if (req.method === "DELETE") {
      const delRes = await deleteSubmissionFromStore(store, r2Bucket, submissionId, { nowMs });
      if (!delRes.ok) {
        return jsonResponse({ ok: false, code: delRes.code, error: delRes.error }, delRes.status || 500);
      }
      return jsonResponse({ ok: true, submissionId, purged: true, blobDeleted: delRes.blobDeleted !== false });
    }
  }

  // 6b. Reuse an already-uploaded model package to enter another board / track (zero re-upload; refcounted blob)
  const enterMatch = pathname.match(/^\/v1\/submissions\/([^/]+)\/enter$/);
  if (req.method === "POST" && enterMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const sourceSubmissionId = safeDecodePathParam(enterMatch[1]);
    if (!sourceSubmissionId || !VALID_SUB_ID_RX.test(sourceSubmissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid source submissionId" }, 400);
    }
    const sourceMeta = await kvReadJson(store, `meta:${sourceSubmissionId}`);
    if (!sourceMeta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Source submission not found" }, 404);
    }
    if (auth.role === "team" && sourceMeta.team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot reuse another team's submission" },
        403
      );
    }

    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Request body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = bounded.text.trim() ? JSON.parse(bounded.text) : {};
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    const board = String((body && body.board) || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const isStandard = sourceMeta.privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }
    if (sourceMeta.submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }
    if (!isStandard) {
      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(
        {
          isJudgeSchema: sourceMeta.envelopeSchema !== LEGACY_TEE_ENVELOPE_SCHEMA,
          envMeas256: String(sourceMeta.measurementSha256 || ""),
          envMeas384: String(sourceMeta.launchMeasurementSha384 || ""),
        },
        activeMeas256,
        activeMeas384
      );
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: "Source confidential envelope TEE measurement does not match active judge enclave",
          },
          409
        );
      }
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String((body && body.trackId) || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          { ok: false, code: "INVALID_TRACK_ID", error: `Invalid or excluded trackId "${rawTrack}" for single_tt` },
          400
        );
      }
      trackId = rawTrack;
    }

    const blobCheck = await verifyBackingBlobExists(store, r2Bucket, sourceMeta);
    if (!blobCheck.ok) {
      return jsonResponse({ ok: false, code: blobCheck.code, error: blobCheck.error }, blobCheck.status);
    }
    const blobId = blobCheck.blobId;
    const refsKey = `blob_refs:${blobId}`;
    const existingRefsRec = parseBlobRefsRecord(await kvReadJson(store, refsKey));
    const existingRefs = existingRefsRec ? existingRefsRec.refs : [sourceMeta.submissionId];
    if (existingRefs.length >= MAX_BLOB_REFS) {
      return jsonResponse(
        { ok: false, code: "MAX_MODEL_REUSE_EXCEEDED", error: `Model payload reached max reuse limit (${MAX_BLOB_REFS})` },
        409
      );
    }

    const team = sourceMeta.team;
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
    const prevUsed = Number(quotaRec.used) || 0;
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const isBattleBoard = BATTLE_BOARD_IDS.has(board);
    const syncSingleTracks = resolveSyncSingleTracks(board, body && body.syncSingleTracks);
    const submissionId = `sub_${utc8Day.replace(/-/g, "")}_${randomHex(8)}`;
    const receivedAt = new Date(nowMs).toISOString();
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
    const newUsed = prevUsed + costPoints;

    // Monotonic permanence: once any reference on this blob is permanent, blob & blob_refs NEVER downgrade back to TTL.
    // On non-permanent TT->TT reuse, refresh KV backing blob & cipher_hdr TTL so blob lives as long as new meta!
    const alreadyPermanent = Boolean(
      (existingRefsRec && existingRefsRec.permanent) || sourceMeta.retentionPolicy === "permanent_until_purge"
    );
    const keepRefsPermanent = alreadyPermanent || isBattleBoard;
    await refreshOrPromoteBlobRetention(store, sourceMeta, {
      makePermanent: keepRefsPermanent,
      alreadyPermanent,
    });

    const nextRefs = Array.from(new Set([...existingRefs, sourceMeta.submissionId, submissionId]));
    await store.put(
      refsKey,
      JSON.stringify({ permanent: keepRefsPermanent, refs: nextRefs }),
      keepRefsPermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
    );

    const meta = {
      submissionId,
      sourceSubmissionId: sourceMeta.submissionId,
      blobId,
      status: isBattleBoard ? "queued_qualifier_tt" : isStandard ? "queued_standard_instant" : "queued_ciphertext",
      privacyMode: sourceMeta.privacyMode,
      queueTier: isStandard ? QUEUE_TIER_STANDARD : QUEUE_TIER_CONFIDENTIAL,
      payloadKind: sourceMeta.payloadKind,
      ...(isStandard ? { standardPrivacyAcknowledged: true } : { nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs) }),
      enclaveMode,
      phase: seasonPhase,
      board,
      ...(trackId ? { trackId } : {}),
      ...(SINGLE_SYNC_ELIGIBLE_BOARDS.has(board) ? { syncSingleTracks } : {}),
      team,
      ...(sourceMeta.teamDisplay ? { teamDisplay: sourceMeta.teamDisplay } : {}),
      ...(sourceMeta.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
      engineId: sourceMeta.engineId || "rekart_phys",
      kartId: sourceMeta.kartId || null,
      ...(isStandard
        ? { packageBytes: sourceMeta.packageBytes, packageSha256: sourceMeta.packageSha256 }
        : {
            envelopeSchema: sourceMeta.envelopeSchema,
            measurementSha256: String(sourceMeta.measurementSha256 || ""),
            ...(sourceMeta.launchMeasurementSha384
              ? { launchMeasurementSha384: String(sourceMeta.launchMeasurementSha384) }
              : {}),
            ciphertextBytes: sourceMeta.ciphertextBytes,
            ciphertextSha256: sourceMeta.ciphertextSha256,
          }),
      storageBackend: sourceMeta.storageBackend,
      uploadMode: "model_reuse",
      sha256VerificationMode: sourceMeta.sha256VerificationMode || "full_digest",
      ...(sourceMeta.r2Key ? { r2Key: sourceMeta.r2Key } : {}),
      ...(Number.isFinite(Number(sourceMeta.partCount)) ? { partCount: Number(sourceMeta.partCount) } : {}),
      ...(Number.isFinite(Number(sourceMeta.cipherChunks)) ? { cipherChunks: Number(sourceMeta.cipherChunks) } : {}),
      costPoints,
      retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
      qualifierRequired: isBattleBoard,
      utc8Day,
      receivedAt,
    };

    await store.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
    await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
      expirationTtl: 48 * 3600,
    });
    const idxKey = `team_subs:${team}`;
    const existingSubs = (await kvReadJson(store, idxKey)) || [];
    existingSubs.push(submissionId);
    await store.put(idxKey, JSON.stringify(existingSubs.slice(-200)));

    if (isStandard) {
      await enqueueStandardJudgeJob(store, meta);
      triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
    } else {
      await enqueueConfidentialJudgeJob(store, meta);
    }

    return jsonResponse(
      {
        ok: true,
        reusedFrom: sourceMeta.submissionId,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  // 6c. List all live submissions & active battle slots for a team (authenticated via team token, admin token, or portal session + owner check)
  const listSubsMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/submissions$/);
  if (req.method === "GET" && listSubsMatch) {
    const auth = await authenticateBearerOrSessionRequest(req, env, store, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(listSubsMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (!isAuthorizedForTeam(auth, team)) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot inspect another team's submissions" }, 403);
    }
    const boardFilterRaw = url.searchParams.get("board");
    const boardFilter = boardFilterRaw ? normalizeBoardId(boardFilterRaw) : null;
    if (boardFilterRaw && !boardFilter) {
      return jsonResponse({ ok: false, code: "INVALID_BOARD", error: `Invalid board filter "${boardFilterRaw}"` }, 400);
    }
    const statusFilter = String(url.searchParams.get("status") || "").trim();
    const limitParam = url.searchParams.get("limit");
    const limitRaw = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : NaN;
    // Stay strictly under Cloudflare Workers Free-tier 50 subrequest cap (1 reg + 3 pools + 1 quota + 1 idx + <=40 metas = 46)
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(40, Math.trunc(limitRaw))) : 25;

    const activeBattleSlots = {};
    for (const b of BATTLE_BOARD_IDS) {
      const poolDoc = await loadBattlePoolDoc(store, seasonPhase, b);
      activeBattleSlots[b] = poolDoc.slots[team] || null;
    }

    const utc8Day = getUtc8DateKey(nowMs);
    const quotaRec = (await kvReadJson(store, `quota:${team}:${utc8Day}`)) || { used: 0 };
    const quotaUsed = Number(quotaRec.used) || 0;
    const quota = {
      utc8Day,
      limit: DAILY_COMPUTE_POINTS_LIMIT,
      used: quotaUsed,
      remaining: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - quotaUsed),
    };

    const ids = (await kvReadJson(store, `team_subs:${team}`)) || [];
    const recentIds = Array.isArray(ids) ? ids.slice(-limit).reverse() : [];
    const submissions = [];
    for (const id of recentIds) {
      const m = await kvReadJson(store, `meta:${id}`);
      if (!m) continue;
      if (boardFilter && m.board !== boardFilter) continue;
      if (statusFilter && m.status !== statusFilter) continue;
      const isActiveBattle = Boolean(
        BATTLE_BOARD_IDS.has(m.board) &&
          activeBattleSlots[m.board] &&
          activeBattleSlots[m.board].submissionId === m.submissionId
      );
      submissions.push({ ...m, isActiveBattle });
    }

    return jsonResponse(
      {
        ok: true,
        team,
        phase: seasonPhase,
        count: submissions.length,
        quota,
        activeBattleSlots,
        submissions,
      },
      200,
      { Vary: "Authorization" }
    );
  }

  // 6d. Team Battle Slots — inspect active 8-car battle assignments across all 3 battle boards
  const battleSlotsListMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/battle-slots$/);
  if (req.method === "GET" && battleSlotsListMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(battleSlotsListMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot inspect another team's battle slots" }, 403);
    }

    const slots = {};
    for (const b of BATTLE_BOARD_IDS) {
      const poolDoc = await loadBattlePoolDoc(store, seasonPhase, b);
      slots[b] = poolDoc.slots[team] || null;
    }

    const ids = (await kvReadJson(store, `team_subs:${team}`)) || [];
    const eligibleByBoard = { battle_single: [], battle_classic: [], battle_hard: [], battle_popular: [] };
    // Stay strictly under 50 subrequest cap (4 pools + 1 idx + <=40 metas = 45) and current phase only
    for (const id of (Array.isArray(ids) ? ids.slice(-40).reverse() : [])) {
      const m = await kvReadJson(store, `meta:${id}`);
      if (
        !m ||
        (m.phase || "phase0_prep") !== seasonPhase ||
        !BATTLE_BOARD_IDS.has(m.board) ||
        m.status !== "scored" ||
        !m.evaluation ||
        m.evaluation.passed !== true
      ) {
        continue;
      }
      eligibleByBoard[m.board].push({
        submissionId: m.submissionId,
        kartId: m.kartId || null,
        privacyMode: m.privacyMode,
        qualifierTimeMs: m.evaluation.finishTimeMs,
        tasTag: normalizeTasTag(m.evaluation.tasTag),
        decisionStepDtMs: normalizeDecisionStepDtMs(
          m.evaluation.decisionStepDtMs ?? (m.evaluation.metrics && m.evaluation.metrics.decisionStepDtMs),
          16
        ),
        evaluatedAt: m.evaluation.evaluatedAt || m.receivedAt,
        isActive: Boolean(slots[m.board] && slots[m.board].submissionId === m.submissionId),
      });
    }

    return jsonResponse({
      ok: true,
      team,
      phase: seasonPhase,
      battleBoardsOpen: isBattleBoardsOpen(env),
      slots,
      eligibleByBoard,
    });
  }

  // 6e. Switch or withdraw a team's active 8-car battle model for a specific battle board
  const battleSlotBoardMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/battle-slots\/([^/]+)$/);
  if (battleSlotBoardMatch && (req.method === "PUT" || req.method === "DELETE")) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(battleSlotBoardMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot modify another team's battle slot" }, 403);
    }
    const rawBoard = safeDecodePathParam(battleSlotBoardMatch[2]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid battle board "${rawBoard}" (allowed: ${[...BATTLE_BOARD_IDS].join(", ")})`,
        },
        400
      );
    }

    if (req.method === "DELETE") {
      const removed = await removeTeamFromBattlePool(store, { phase: seasonPhase, board, team }, nowMs);
      return jsonResponse({ ok: true, team, board, withdrawn: true, hadActiveModel: removed });
    }

    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; battle slots cannot be activated during Stage 0 warmup.`,
        },
        503
      );
    }

    const bounded = await readBoundedTextBody(req, 8 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Request body exceeds 8 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    const targetSubId = String((body && body.submissionId) || "").trim();
    if (!targetSubId || !VALID_SUB_ID_RX.test(targetSubId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Valid submissionId is required" }, 400);
    }
    const targetMeta = await kvReadJson(store, `meta:${targetSubId}`);
    if (!targetMeta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (targetMeta.team !== team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Submission belongs to another team" }, 403);
    }
    if ((targetMeta.phase || "phase0_prep") !== seasonPhase) {
      return jsonResponse(
        {
          ok: false,
          code: "PHASE_MISMATCH",
          error: `Submission "${targetSubId}" belongs to phase "${targetMeta.phase || "phase0_prep"}", not active phase "${seasonPhase}"`,
        },
        409
      );
    }
    if (targetMeta.privacyMode !== PRIVACY_MODE_STANDARD && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; cannot activate confidential battle model before channel opens.",
        },
        503
      );
    }
    if (targetMeta.board !== board) {
      return jsonResponse(
        {
          ok: false,
          code: "BOARD_MISMATCH",
          error: `Submission "${targetSubId}" was evaluated for "${targetMeta.board}", not "${board}" — enter "${board}" first via POST /v1/submissions/${targetSubId}/enter`,
        },
        400
      );
    }
    if (targetMeta.status !== "scored" || !targetMeta.evaluation || targetMeta.evaluation.passed !== true) {
      return jsonResponse(
        {
          ok: false,
          code: "QUALIFIER_NOT_PASSED",
          error: `Submission "${targetSubId}" has not passed the "${board}" Time Trial qualifier yet (status="${targetMeta.status}")`,
        },
        409
      );
    }
    const blobCheck = await verifyBackingBlobExists(store, r2Bucket, targetMeta);
    if (!blobCheck.ok) {
      return jsonResponse({ ok: false, code: blobCheck.code, error: blobCheck.error }, blobCheck.status);
    }
    const slotRes = await upsertBattlePoolSlot(
      store,
      {
        phase: seasonPhase,
        board,
        team,
        submissionId: targetMeta.submissionId,
        blobId: blobCheck.blobId,
        kartId: targetMeta.kartId || null,
        driverId: targetMeta.driverId || null,
        officialColorId: Number.isInteger(targetMeta.officialColorId) ? targetMeta.officialColorId : null,
        privacyMode: targetMeta.privacyMode,
        qualifierTimeMs: targetMeta.evaluation.finishTimeMs,
        tasTag: targetMeta.evaluation.tasTag,
        decisionStepDtMs:
          targetMeta.evaluation.decisionStepDtMs ??
          (targetMeta.evaluation.metrics && targetMeta.evaluation.metrics.decisionStepDtMs) ??
          null,
        activatedAt: new Date(nowMs).toISOString(),
      },
      nowMs
    );
    let highlightPublished = null;
    if (slotRes && slotRes.changed) {
      const entryHl = buildBattleEntryHighlight({
        phase: seasonPhase,
        board,
        team: slotRes.team,
        kartId: targetMeta.kartId || null,
        decisionStepDtMs: slotRes.decisionStepDtMs,
        activeCount: slotRes.activeCount,
        isUpdate: !slotRes.isNewEntrant,
        evaluatedAt: new Date(nowMs).toISOString(),
        nowMs,
      });
      if (entryHl) {
        const hlRes = await recordHighlightEvent(store, seasonPhase, entryHl, nowMs);
        if (hlRes && hlRes.recorded) {
          highlightPublished = hlRes.event;
        }
      }
    }
    return jsonResponse({ ok: true, slot: slotRes, ...(highlightPublished ? { highlight: highlightPublished } : {}) });
  }

  // 7. One-click irreversible purge for all ciphertexts of a team (authenticated + owner check)
  const purgeMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/purge$/);
  if (req.method === "POST" && purgeMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const rawTeam = safeDecodePathParam(purgeMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot purge another team's submissions" },
        403
      );
    }
    const idxKey = `team_subs:${team}`;
    const ids = (await kvReadJson(store, idxKey)) || [];
    const batchPurgeIds = new Set(Array.isArray(ids) ? ids : []);
    let purgedCount = 0;
    const purgedStandardIds = new Set();
    const purgedConfidentialIds = new Set();
    const failedIds = [];
    const deferredIds = [];
    // Strict <= 46 KV ops budget per Worker invocation: reserve ops for up to 2 queue cleanups (4),
    // all battle pools (2 * BATTLE_BOARD_IDS.size), and final team_subs put/delete (1).
    const PURGE_MAX_KV_OPS = 46;
    const PURGE_CLEANUP_RESERVE = 4 + 2 * BATTLE_BOARD_IDS.size + 1;
    let purgeKvOps = 1; // team_subs read
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (purgeKvOps + 1 + PURGE_CLEANUP_RESERVE > PURGE_MAX_KV_OPS) {
        deferredIds.push(...ids.slice(i));
        break;
      }
      const peekMeta = store ? await kvReadJson(store, `meta:${id}`) : null;
      purgeKvOps += 1;
      if (!peekMeta) {
        continue;
      }
      const estOps = estimateSubmissionDeleteKvOps(peekMeta, {
        skipQueueUpdate: true,
        skipTeamIndexUpdate: true,
        skipBattlePoolUpdate: true,
        skipLeaderboardRollback: true,
      });
      if (i > 0 && purgeKvOps + estOps + PURGE_CLEANUP_RESERVE > PURGE_MAX_KV_OPS) {
        deferredIds.push(...ids.slice(i));
        break;
      }
      const remainingBudget = Math.max(4, PURGE_MAX_KV_OPS - PURGE_CLEANUP_RESERVE - purgeKvOps);
      const delRes = await deleteSubmissionFromStore(store, r2Bucket, id, {
        nowMs,
        preloadedMeta: peekMeta,
        maxKvOps: remainingBudget,
        skipLeaderboardRollback: true,
        skipTeamIndexUpdate: true,
        skipQueueUpdate: true,
        skipBattlePoolUpdate: true,
        batchPurgeIds,
      });
      purgeKvOps += Number(delRes.kvOps) || 0;
      if (delRes.ok) {
        purgedCount += 1;
        if (delRes.privacyMode === PRIVACY_MODE_CONFIDENTIAL) {
          purgedConfidentialIds.add(id);
        } else {
          purgedStandardIds.add(id);
        }
      } else if (delRes.status !== 404) {
        failedIds.push(id);
      }
    }
    if (store) {
      if (purgedStandardIds.size > 0) {
        await removeManySubmissionsFromJudgeQueue(store, purgedStandardIds, JUDGE_QUEUE_STANDARD_KEY);
      }
      if (purgedConfidentialIds.size > 0) {
        await removeManySubmissionsFromJudgeQueue(store, purgedConfidentialIds, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      }
      for (const b of BATTLE_BOARD_IDS) {
        await removeTeamFromBattlePool(store, { phase: seasonPhase, board: b, team }, nowMs);
      }
    }
    const remainingIds = [...failedIds, ...deferredIds];
    if (failedIds.length > 0) {
      if (store) await store.put(idxKey, JSON.stringify(remainingIds));
      return jsonResponse(
        {
          ok: false,
          code: "PURGE_INCOMPLETE",
          team,
          purgedCount,
          failedCount: failedIds.length,
          remainingCount: remainingIds.length,
          error: "One or more R2-backed submissions could not be purged because ARENA_R2 is unavailable",
        },
        503
      );
    }
    if (deferredIds.length > 0) {
      if (store) await store.put(idxKey, JSON.stringify(deferredIds));
      return jsonResponse({
        ok: true,
        team,
        purgedCount,
        remainingCount: deferredIds.length,
        hasMore: true,
      });
    }
    if (store) {
      await store.delete(idxKey);
    }
    return jsonResponse({ ok: true, team, purgedCount, remainingCount: 0, hasMore: false });
  }

  // 8. Public Live Leaderboard (Before Stage 1, strictly strips others' finishTimeMs server-side;
  //    authenticated owners via sessionToken or team Bearer token still see their own team's finishTimeMs)
  if (req.method === "GET" && pathname === "/v1/leaderboard") {
    const rawBoard = url.searchParams.get("board") || "single_tt";
    const board = normalizeBoardId(rawBoard);
    if (!board) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid board "${rawBoard}"` },
        400
      );
    }
    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(url.searchParams.get("track") || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          { ok: false, code: "INVALID_TRACK_ID", error: `Invalid trackId "${rawTrack}"` },
          400
        );
      }
      trackId = rawTrack;
    }
    const rawTas = String(url.searchParams.get("tas") || "all").trim().toLowerCase();
    const tasFilter = rawTas === "ai" || rawTas === "tas" ? rawTas : "all";

    const boardDoc = store ? await kvReadJson(store, leaderboardStorageKey(seasonPhase, board, trackId)) : null;
    const scoredTracks = store ? await kvReadJson(store, scoredTracksStorageKey(seasonPhase)) : null;
    const hasEntries = Boolean(boardDoc && Array.isArray(boardDoc.entries) && boardDoc.entries.length > 0);
    let effectiveBoardDoc = boardDoc;
    if (store && !BATTLE_BOARD_IDS.has(board) && hasEntries) {
      const needsBackfill = boardDoc.entries.some((e) => e && e.submissionId && !e.replayId);
      if (needsBackfill) {
        const indexDoc = await loadReplayIndex(store);
        const bySubId = new Map();
        for (const it of indexDoc.items) {
          if (!it || !it.submissionId || !it.replayId) continue;
          if (it.board !== board) continue;
          if (board === "single_tt" && trackId && it.trackId !== trackId) continue;
          if (!bySubId.has(it.submissionId)) bySubId.set(it.submissionId, it);
        }
        let metaLookups = 0;
        const enrichedEntries = [];
        for (const entry of boardDoc.entries) {
          if (!entry || !entry.submissionId || entry.replayId) {
            enrichedEntries.push(entry);
            continue;
          }
          const publishedHit = bySubId.get(entry.submissionId);
          if (publishedHit) {
            enrichedEntries.push({
              ...entry,
              replayId: publishedHit.replayId,
              hasKsv: Boolean(publishedHit.ksvAsset || publishedHit.ksvUrl),
            });
            continue;
          }
          if (board === "single_tt" && trackId && metaLookups < 16) {
            const candidateId = buildDeterministicReplayId(entry.submissionId, trackId);
            if (candidateId) {
              metaLookups += 1;
              const rec = await kvReadJson(store, `replay_meta:${candidateId}`);
              if (rec && (rec.videoAsset || rec.externalVideoUrl || rec.ksvxAsset || rec.externalKsvxUrl)) {
                enrichedEntries.push({
                  ...entry,
                  replayId: candidateId,
                  hasKsv: Boolean(rec.ksvAsset || rec.externalKsvUrl),
                });
                continue;
              }
            }
          }
          enrichedEntries.push(entry);
        }
        effectiveBoardDoc = { ...boardDoc, entries: enrichedEntries };
      }
    }
    const ownedTeamKeys = hasEntries
      ? await resolveOptionalLeaderboardOwnedTeams(req, env, store, nowMs)
      : null;
    const payload = buildPublicLeaderboardPayload({
      boardDoc: effectiveBoardDoc,
      seasonPhase,
      board,
      trackId,
      tasFilter,
      scoredSingleTrackIds: scoredTracks,
      ownedTeamKeys,
    });
    return jsonResponse(payload, 200, { "Cache-Control": "no-store", Vary: "Authorization" });
  }

  // 8b. Public Upcoming Battle Models (only models that entered / queued for this board and have NOT raced onto the leaderboard yet; strictly hides qualifierTimeMs before Stage 1)
  const publicBattlePoolMatch = pathname.match(/^\/v1\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && publicBattlePoolMatch) {
    const rawBoard = safeDecodePathParam(publicBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const poolDoc = store ? await loadBattlePoolDoc(store, seasonPhase, board) : null;
    const boardLbDoc = store
      ? await kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null))
      : null;
    const lbEntries = Array.isArray(boardLbDoc && boardLbDoc.entries) ? boardLbDoc.entries : [];
    const racedSubIds = new Set();
    const racedByTeamKey = new Map();
    for (const row of lbEntries) {
      if (!row || typeof row !== "object") continue;
      const rSubId = String(row.submissionId || "").trim();
      if (rSubId) racedSubIds.add(rSubId);
      const rTeamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
      if (rTeamKey && !racedByTeamKey.has(rTeamKey)) {
        racedByTeamKey.set(rTeamKey, row);
      }
    }

    const hasSlotAlreadyRaced = (slot) => {
      const subId = String(slot.submissionId || "").trim();
      if (subId && racedSubIds.has(subId)) return true;
      const tk = String(slot.teamKey || slot.team || "").trim().toLowerCase();
      if (tk && racedByTeamKey.has(tk)) {
        const lbRow = racedByTeamKey.get(tk);
        const lbSubId = String((lbRow && lbRow.submissionId) || "").trim();
        if (lbSubId) return lbSubId === subId;
        if (lbRow && lbRow.evaluatedAt && slot.activatedAt && String(slot.activatedAt) > String(lbRow.evaluatedAt)) {
          return false;
        }
        return true;
      }
      return false;
    };

    const hideQualifierTimes = seasonPhase !== "phase1_live";
    const allSlots = Object.values((poolDoc && poolDoc.slots) || {}).filter((s) => s && s.submissionId);
    const upcomingByTeam = new Map();

    for (const s of allSlots) {
      if (hasSlotAlreadyRaced(s)) continue;
      const tk = String(s.teamKey || s.team || "").trim().toLowerCase();
      if (!tk) continue;
      const entry = {
        team: String(s.team || s.teamKey || ""),
        kartId: s.kartId || null,
        ...(s.driverId ? { driverId: s.driverId } : {}),
        ...(Number.isInteger(s.officialColorId) ? { officialColorId: s.officialColorId } : {}),
        privacyMode:
          s.privacyMode === PRIVACY_MODE_CONFIDENTIAL
            ? PRIVACY_MODE_CONFIDENTIAL
            : PRIVACY_MODE_STANDARD,
        decisionStepDtMs: normalizeDecisionStepDtMs(s.decisionStepDtMs, 16),
        activatedAt: s.activatedAt || null,
      };
      if (!hideQualifierTimes) {
        entry.submissionId = s.submissionId;
        if (Number.isFinite(Number(s.qualifierTimeMs)) && Number(s.qualifierTimeMs) > 0) {
          entry.qualifierTimeMs = Math.round(Number(s.qualifierTimeMs));
        }
      }
      upcomingByTeam.set(tk, entry);
    }

    // Include newly submitted battle models still queued for qualifier / 20:00 UTC+8 confidential batch
    if (store) {
      const [stdQueue, confQueue] = await Promise.all([
        kvReadJson(store, JUDGE_QUEUE_STANDARD_KEY),
        kvReadJson(store, JUDGE_QUEUE_CONFIDENTIAL_KEY),
      ]);
      const latestQueuedByTeam = new Map();
      for (const qList of [stdQueue, confQueue]) {
        if (!Array.isArray(qList)) continue;
        for (const item of qList) {
          if (
            !item ||
            item.board !== board ||
            (item.phase || "phase0_prep") !== seasonPhase ||
            !item.submissionId
          ) {
            continue;
          }
          if (racedSubIds.has(String(item.submissionId))) continue;
          const tk = String(item.team || "").trim().toLowerCase();
          if (!tk || upcomingByTeam.has(tk)) continue;
          latestQueuedByTeam.set(tk, item);
        }
      }
      // Cap metadata reads strictly at MAX_ACTIVE_BATTLE_POOL (4 base reads + <=32 metas = <=36 < 50 limit)
      const queuedCandidates = [...latestQueuedByTeam.entries()].slice(-MAX_ACTIVE_BATTLE_POOL);
      for (const [tk, qItem] of queuedCandidates) {
        const meta = await kvReadJson(store, `meta:${qItem.submissionId}`);
        if (
          !meta ||
          meta.board !== board ||
          (meta.phase || "phase0_prep") !== seasonPhase ||
          meta.status === "scored" ||
          meta.status === "failed"
        ) {
          continue;
        }
        const entry = {
          team: String(meta.teamDisplay || meta.team || ""),
          kartId: meta.kartId || null,
          ...(meta.driverId ? { driverId: meta.driverId } : {}),
          ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
          privacyMode:
            meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
              ? PRIVACY_MODE_CONFIDENTIAL
              : PRIVACY_MODE_STANDARD,
          decisionStepDtMs: null,
          activatedAt: meta.receivedAt || qItem.enqueuedAt || null,
        };
        if (!hideQualifierTimes) {
          entry.submissionId = meta.submissionId;
        }
        upcomingByTeam.set(tk, entry);
      }
    }

    const entries = [...upcomingByTeam.values()].sort((a, b) => {
      if (!hideQualifierTimes) {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
      }
      const timeCmp = String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      if (timeCmp !== 0) return timeCmp;
      return String(a.team || "").localeCompare(String(b.team || ""));
    });
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    return jsonResponse(
      {
        ok: true,
        schema: BATTLE_POOL_SCHEMA,
        phase: seasonPhase,
        board,
        battleBoardsOpen: isBattleBoardsOpen(env),
        qualifierTimesHidden: hideQualifierTimes,
        maxSlots: MAX_ACTIVE_BATTLE_POOL,
        totalActiveSlots: allSlots.length,
        pendingNewModelsCount: rosterStatus.pendingNewModelsCount,
        shouldRunBattle: rosterStatus.shouldRunBattle,
        skipReason: rosterStatus.skipReason,
        updatedAt: poolDoc ? poolDoc.updatedAt || null : null,
        count: entries.length,
        entries,
      },
      200,
      { "Cache-Control": "no-store" }
    );
  }

  // 8a. Public Objective Leaderboard Highlights Feed (JSON + RSS 2.0, strictly honoring Warmup Strategy A)
  if (req.method === "GET" && pathname === "/v1/highlights") {
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
    const payload = await loadPublicHighlights(store, seasonPhase, limit);
    return jsonResponse(payload, 200, { "Cache-Control": "public, max-age=15" });
  }

  if (req.method === "GET" && pathname === "/v1/highlights.xml") {
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
    const payload = await loadPublicHighlights(store, seasonPhase, limit);
    const xml = buildHighlightsRssXml(payload, {
      portalBaseUrl: env.PORTAL_BASE_URL || "https://arena.rekart.racing",
    });
    return new Response(xml, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": "public, max-age=60",
      }),
    });
  }

  // 9. Judge Runner — Claim next standard submission job (lease-based, auto-reclaims expired leases)
  if (req.method === "POST" && pathname === "/v1/judge/claim") {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid claim JSON body" }, 400);
      }
    }
    const runnerId = String(body.runnerId || "standard-runner").trim().slice(0, 64) || "standard-runner";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(MIN_JUDGE_LEASE_MS, Math.min(MAX_JUDGE_LEASE_MS, Math.trunc(reqLease)))
      : DEFAULT_JUDGE_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    const claimRes = await claimNextJudgeQueueJob({
      store,
      queueKey: JUDGE_QUEUE_STANDARD_KEY,
      expectedPrivacyMode: PRIVACY_MODE_STANDARD,
      expectedPayloadKind: "standard_zip",
      runnerId,
      leaseMs,
      boardFilter,
      nowMs,
      seasonPhase,
      buildJob: (meta, updatedEntry, leaseExpiresAt, phase) => ({
        submissionId: meta.submissionId,
        board: meta.board,
        trackId: meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null),
        team: meta.team,
        phase: meta.phase || phase,
        kartId: meta.kartId || null,
        ...(meta.driverId ? { driverId: meta.driverId } : {}),
        ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
        engineId: meta.engineId || "rekart_phys",
        coordinateFrame: resolveSubmissionCoordinateFrame(meta),
        packageBytes: meta.packageBytes,
        packageSha256: meta.packageSha256,
        storageBackend: meta.storageBackend,
        partCount: Number(meta.partCount) || 1,
        attempts: updatedEntry.attempts,
        leaseExpiresAt,
        packageUrl: `/v1/judge/submissions/${meta.submissionId}/package`,
        replaysUrl: `/v1/judge/submissions/${meta.submissionId}/replays`,
        resultUrl: `/v1/judge/submissions/${meta.submissionId}/result`,
      }),
    });
    return jsonResponse(claimRes);
  }

  // 10. Judge Runner — Stream/download standard .zip submission package (NEVER serves confidential ciphertext!)
  const judgePkgMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/package$/);
  if (req.method === "GET" && judgePkgMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(judgePkgMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge endpoint refuses confidential ciphertext payloads",
        },
        403
      );
    }

    const baseHeaders = {
      "Content-Type": "application/zip",
      "X-Package-Sha256": String(meta.packageSha256 || ""),
      "Cache-Control": "no-store",
      ...corsHeaders(),
    };
    if (Number.isFinite(Number(meta.packageBytes)) && Number(meta.packageBytes) > 0) {
      baseHeaders["Content-Length"] = String(Math.trunc(Number(meta.packageBytes)));
    }

    if (meta.storageBackend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return jsonResponse({ ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 unavailable" }, 503);
      }
      const obj = await r2Bucket.get(meta.r2Key);
      if (!obj || !obj.body) {
        return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "R2 package object missing" }, 404);
      }
      return new Response(obj.body, { status: 200, headers: baseHeaders });
    }

    const blobId = meta.blobId || submissionId;
    const partCount = Math.max(1, Number(meta.partCount) || 1);
    if (partCount === 1) {
      const raw = await store.get(`pkg_bin:${blobId}:0`, "arrayBuffer");
      if (!raw) {
        return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "KV package chunk 0 missing" }, 404);
      }
      return new Response(raw, { status: 200, headers: baseHeaders });
    }

    const firstChunk = await store.get(`pkg_bin:${blobId}:0`, "arrayBuffer");
    if (!firstChunk) {
      return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "KV package chunk 0 missing" }, 404);
    }
    const stream = createKvMultiPartStream(store, blobId, partCount, firstChunk);
    return new Response(stream, { status: 200, headers: baseHeaders });
  }

  // 10b. Judge Runner — Read active 8-car battle roster for daily 20:00 UTC+8 batch
  const judgeBattlePoolMatch = pathname.match(/^\/v1\/judge\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && judgeBattlePoolMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawBoard = safeDecodePathParam(judgeBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const [poolDoc, boardLbDoc] = await Promise.all([
      loadBattlePoolDoc(store, seasonPhase, board),
      kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null)),
    ]);
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    const entries = Object.values(poolDoc.slots)
      .filter((s) => s && s.submissionId)
      .map((s) => ({
        ...s,
        ...(s.privacyMode === PRIVACY_MODE_STANDARD
          ? { packageUrl: `/v1/judge/submissions/${s.submissionId}/package` }
          : {}),
      }))
      .sort((a, b) => {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
        return String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      });
    return jsonResponse({
      ok: true,
      schema: BATTLE_POOL_SCHEMA,
      phase: seasonPhase,
      board,
      updatedAt: poolDoc.updatedAt,
      pendingNewModelsCount: rosterStatus.pendingNewModelsCount,
      shouldRunBattle: rosterStatus.shouldRunBattle,
      skipReason: rosterStatus.skipReason,
      rosterDigest: rosterStatus.rosterDigest,
      lastRacedRosterDigest: rosterStatus.lastRacedRosterDigest,
      count: entries.length,
      entries,
    });
  }

  // 10b-2. Judge Runner — Out-of-band multi-car daily battle `.ksvx` (+ optional `.ksv`) staging (`X-122`)
  const judgeBattleReplaysMatch = pathname.match(/^\/v1\/judge\/battle-replays\/([^/]+)$/);
  if (req.method === "POST" && judgeBattleReplaysMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle replays cannot be staged during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(judgeBattleReplaysMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    return handleJudgeBattleReplayUpload({
      req,
      store,
      mediaR2,
      board,
      privacyMode: PRIVACY_MODE_STANDARD,
      nowMs,
    });
  }

  // 10c. Judge Runner — Publish 8-car battle Plackett-Luce / Elo ratings & recompute 6 adaptive tiers
  const judgeBattleResultsMatch = pathname.match(/^\/v1\/judge\/battle-results\/([^/]+)$/);
  if (req.method === "POST" && judgeBattleResultsMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle ratings cannot be published during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(judgeBattleResultsMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle results payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    return publishBattleLeaderboardResults({
      store,
      seasonPhase,
      board,
      body,
      nowMs,
      defaultRunnerId: "standard-runner",
    });
  }

  // 11. Judge Runner — Publish standard evaluation result & recompute leaderboard rankings + 6 adaptive tiers
  const judgeResultMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/result$/);
  if (req.method === "POST" && judgeResultMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(judgeResultMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_STANDARD_KEY);
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge result endpoint refuses confidential ciphertext submissions",
        },
        403
      );
    }
    if (meta.status === "scored" || meta.status === "failed") {
      await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_STANDARD_KEY);
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_ALREADY_FINALIZED",
          error: `Submission ${submissionId} is already finalized with status "${meta.status}"`,
        },
        409
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Result payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || typeof body.passed !== "boolean") {
      return jsonResponse({ ok: false, code: "INVALID_RESULT", error: "Boolean field `passed` is required" }, 400);
    }
    return finalizeJudgeSubmissionResult({
      store,
      meta,
      submissionId,
      body,
      nowMs,
      seasonPhase,
      queueKey: JUDGE_QUEUE_STANDARD_KEY,
      defaultRunnerId: "standard-runner",
      requireRunnerIdOnRunningLease: false,
    });
  }

  // 11a. Confidential Judge Runner (AMD SEV-SNP CVM) — Claim next confidential ciphertext job
  //      Strictly isolated auth (`CONFIDENTIAL_JUDGE_SECRET`) and dedicated queue (`judge_queue:confidential`).
  if (req.method === "POST" && pathname === "/v1/judge/confidential/claim") {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Confidential claim body exceeds 16 KiB" }, 413);
    }
    if (bounded.text.trim()) {
      try {
        const parsed = JSON.parse(bounded.text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Claim body must be a JSON object" }, 400);
        }
        body = parsed;
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid claim JSON body" }, 400);
      }
    }
    const runnerId =
      String(body.runnerId || "confidential-sev-snp-runner").trim().slice(0, 64) ||
      "confidential-sev-snp-runner";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(MIN_JUDGE_LEASE_MS, Math.min(MAX_JUDGE_LEASE_MS, Math.trunc(reqLease)))
      : DEFAULT_JUDGE_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    const claimRes = await claimNextJudgeQueueJob({
      store,
      queueKey: JUDGE_QUEUE_CONFIDENTIAL_KEY,
      expectedPrivacyMode: PRIVACY_MODE_CONFIDENTIAL,
      expectedPayloadKind: "tee_ciphertext",
      runnerId,
      leaseMs,
      boardFilter,
      nowMs,
      seasonPhase,
      buildJob: (meta, updatedEntry, leaseExpiresAt, phase) => ({
        submissionId: meta.submissionId,
        blobId: meta.blobId || meta.submissionId,
        board: meta.board,
        trackId: meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null),
        team: meta.team,
        phase: meta.phase || phase,
        kartId: meta.kartId || null,
        ...(meta.driverId ? { driverId: meta.driverId } : {}),
        ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
        engineId: meta.engineId || "rekart_phys",
        coordinateFrame: resolveSubmissionCoordinateFrame(meta),
        storageBackend: meta.storageBackend || "kv-json",
        partCount: Number(meta.partCount) || 1,
        ciphertextBytes: meta.ciphertextBytes,
        ciphertextSha256: meta.ciphertextSha256,
        measurementSha256: String(meta.measurementSha256 || ""),
        launchMeasurementSha384: meta.launchMeasurementSha384 ? String(meta.launchMeasurementSha384) : null,
        attempts: updatedEntry.attempts,
        leaseExpiresAt,
        envelopeUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/envelope`,
        replaysUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/replays`,
        resultUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/result`,
      }),
    });
    return jsonResponse(claimRes);
  }

  // 11b. Confidential Judge Runner — Stream/download encrypted ciphertext envelope (ALL 3 backends: kv-json, kv-binary, r2)
  //      Refuses standard plaintext submissions (403 STANDARD_PACKAGE_FORBIDDEN).
  const confEnvMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/envelope$/);
  if (req.method === "GET" && confEnvMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confEnvMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge envelope endpoint refuses standard plaintext submissions",
        },
        403
      );
    }

    const blobId = meta.blobId || submissionId;
    const backend = meta.storageBackend || "kv-json";

    if (backend === "kv-json") {
      const rawEnvelope = await store.get(`cipher:${blobId}:0`);
      if (!rawEnvelope) {
        return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "KV ciphertext envelope missing" }, 404);
      }
      return new Response(rawEnvelope, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "X-Storage-Backend": "kv-json",
          "X-Ciphertext-Sha256": String(meta.ciphertextSha256 || ""),
          "X-Submission-Id": submissionId,
          "X-Blob-Id": blobId,
        }),
      });
    }

    // Binary streaming path (`kv-binary` & `r2`): attach cryptographic header in `X-Envelope-Header-Base64`
    // and stream raw ciphertext bytes as `application/octet-stream` (zero Worker RAM blowup up to 64 MiB!).
    const hdrRaw = await store.get(`cipher_hdr:${blobId}`);
    if (!hdrRaw) {
      return jsonResponse({ ok: false, code: "ENVELOPE_HEADER_MISSING", error: "KV ciphertext envelope header missing" }, 404);
    }
    const binHeaders = corsHeaders({
      "Content-Type": "application/octet-stream",
      "X-Storage-Backend": backend,
      "X-Envelope-Header-Base64": bytesToBase64(textEncoder.encode(hdrRaw)),
      "X-Ciphertext-Sha256": String(meta.ciphertextSha256 || ""),
      "X-Submission-Id": submissionId,
      "X-Blob-Id": blobId,
    });
    if (Number.isFinite(Number(meta.ciphertextBytes)) && Number(meta.ciphertextBytes) > 0) {
      binHeaders["Content-Length"] = String(Math.trunc(Number(meta.ciphertextBytes)));
    }

    if (backend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return jsonResponse({ ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 unavailable" }, 503);
      }
      const obj = await r2Bucket.get(meta.r2Key);
      if (!obj || !obj.body) {
        return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "R2 ciphertext object missing" }, 404);
      }
      return new Response(obj.body, { status: 200, headers: binHeaders });
    }

    const partCount = Math.max(1, Number(meta.partCount) || 1);
    const firstChunk = await store.get(`cipher_bin:${blobId}:0`, "arrayBuffer");
    if (!firstChunk) {
      return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "KV ciphertext chunk 0 missing" }, 404);
    }
    if (partCount === 1) {
      return new Response(firstChunk, { status: 200, headers: binHeaders });
    }
    const stream = createKvMultiPartStream(store, blobId, partCount, firstChunk, "cipher_bin");
    return new Response(stream, { status: 200, headers: binHeaders });
  }

  // 11c. Confidential Judge Runner — Publish confidential evaluation result into shared leaderboard & battle pool
  //      Refuses standard submissions (403 STANDARD_PACKAGE_FORBIDDEN), enforces lease ownership & < 50 KV ops.
  const confResultMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/result$/);
  if (req.method === "POST" && confResultMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confResultMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge result endpoint refuses standard plaintext submissions",
        },
        403
      );
    }
    if (meta.status === "scored" || meta.status === "failed") {
      await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_ALREADY_FINALIZED",
          error: `Submission ${submissionId} is already finalized with status "${meta.status}"`,
        },
        409
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Result payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || typeof body.passed !== "boolean") {
      return jsonResponse({ ok: false, code: "INVALID_RESULT", error: "Boolean field `passed` is required" }, 400);
    }
    return finalizeJudgeSubmissionResult({
      store,
      meta,
      submissionId,
      body,
      nowMs,
      seasonPhase,
      queueKey: JUDGE_QUEUE_CONFIDENTIAL_KEY,
      defaultRunnerId: "confidential-sev-snp-runner",
      requireRunnerIdOnRunningLease: true,
    });
  }

  // 11c-2. Confidential Judge Runner — Read active 8-car battle roster for daily 20:00 UTC+8 TEE batch
  const confBattlePoolMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && confBattlePoolMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawBoard = safeDecodePathParam(confBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const [poolDoc, boardLbDoc] = await Promise.all([
      loadBattlePoolDoc(store, seasonPhase, board),
      kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null)),
    ]);
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    const entries = Object.values(poolDoc.slots)
      .filter((s) => s && s.submissionId)
      .map((s) => ({
        ...s,
        ...(s.privacyMode === PRIVACY_MODE_CONFIDENTIAL
          ? { envelopeUrl: `/v1/judge/confidential/submissions/${s.submissionId}/envelope` }
          : { packageUrl: `/v1/judge/submissions/${s.submissionId}/package` }),
      }))
      .sort((a, b) => {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
        return String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      });
    return jsonResponse({
      ok: true,
      schema: BATTLE_POOL_SCHEMA,
      phase: seasonPhase,
      board,
      updatedAt: poolDoc.updatedAt,
      pendingNewModelsCount: rosterStatus.pendingNewModelsCount,
      shouldRunBattle: rosterStatus.shouldRunBattle,
      skipReason: rosterStatus.skipReason,
      rosterDigest: rosterStatus.rosterDigest,
      lastRacedRosterDigest: rosterStatus.lastRacedRosterDigest,
      count: entries.length,
      entries,
    });
  }

  // 11c-2b. Confidential Judge Runner — Out-of-band multi-car daily battle `.ksvx` (+ optional `.ksv`) staging (`X-122`)
  const confBattleReplaysMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-replays\/([^/]+)$/);
  if (req.method === "POST" && confBattleReplaysMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle replays cannot be staged during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(confBattleReplaysMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    return handleJudgeBattleReplayUpload({
      req,
      store,
      mediaR2,
      board,
      privacyMode: PRIVACY_MODE_CONFIDENTIAL,
      nowMs,
    });
  }

  // 11c-3. Confidential Judge Runner — Publish 8-car battle Plackett-Luce / Elo ratings & recompute 6 adaptive tiers
  const confBattleResultsMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-results\/([^/]+)$/);
  if (req.method === "POST" && confBattleResultsMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle ratings cannot be published during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(confBattleResultsMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle results payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    return publishBattleLeaderboardResults({
      store,
      seasonPhase,
      board,
      body,
      nowMs,
      defaultRunnerId: "confidential-sev-snp-runner",
    });
  }

  // 11d. Confidential Judge Runner — Publish active verified AMD SEV-SNP hardware attestation snapshot into KV
  if (req.method === "POST" && pathname === "/v1/judge/confidential/attestation/publish") {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 128 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Attestation publish payload exceeds 128 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, code: "INVALID_ATTESTATION", error: "Attestation body must be a JSON object" }, 400);
    }
    const platform = String(body.platform || "").trim();
    if (!SUPPORTED_TEE_PLATFORMS.includes(platform)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_PLATFORM",
          error: `platform must be one of ${SUPPORTED_TEE_PLATFORMS.join(", ")}`,
        },
        400
      );
    }
    const measurementSha256 = String(body.measurementSha256 || "").trim().toLowerCase();
    if (!HEX_64_RX.test(measurementSha256)) {
      return jsonResponse(
        { ok: false, code: "INVALID_MEASUREMENT", error: "measurementSha256 must be a 64-character lowercase hex SHA-256 digest" },
        400
      );
    }
    const rawLaunch384 = String(body.launchMeasurementSha384 || body.measurementSha384 || "").trim().toLowerCase();
    if (rawLaunch384 && !HEX_96_RX.test(rawLaunch384)) {
      return jsonResponse(
        { ok: false, code: "INVALID_LAUNCH_MEASUREMENT", error: "launchMeasurementSha384 must be a 96-character lowercase hex SHA-384 digest" },
        400
      );
    }
    if (body.policyFlags && (typeof body.policyFlags !== "object" || body.policyFlags.debugDisabled !== true)) {
      return jsonResponse(
        { ok: false, code: "DEBUG_ENABLED", error: "AMD SEV-SNP policyFlags.debugDisabled MUST be true" },
        400
      );
    }
    const keyCheck = await validateRsaSpkiPem(body.publicKeyPem || body.pkTeePem || "");
    if (!keyCheck.ok) {
      return jsonResponse({ ok: false, code: "INVALID_PUBLIC_KEY", error: keyCheck.error }, 400);
    }
    const rawRep =
      body.snpReportBase64 !== undefined && body.snpReportBase64 !== null
        ? String(body.snpReportBase64).trim()
        : "";
    const rawCsJwt =
      body.confidentialSpaceJwt !== undefined && body.confidentialSpaceJwt !== null
        ? String(body.confidentialSpaceJwt).trim()
        : "";

    if (!rawRep && !rawCsJwt) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_SNP_REPORT",
          error:
            "Hardware evidence required: provide raw AMD SEV-SNP snpReportBase64 (>= 1184 bytes) and/or Google Confidential Space confidentialSpaceJwt",
        },
        400
      );
    }

    let parsedSnp = null;
    let snpReportBase64 = null;
    let effectiveLaunch384 = rawLaunch384 || null;
    if (rawRep) {
      if (rawRep.length > 16 * 1024) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_SNP_REPORT",
            error: "Valid AMD SEV-SNP snpReportBase64 (>= 1184 raw bytes, <= 16 KiB base64) is required",
          },
          400
        );
      }
      let repBytes;
      try {
        repBytes = base64ToBytes(rawRep);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_SNP_REPORT", error: "snpReportBase64 is not valid base64" }, 400);
      }
      parsedSnp = parseRawSnpReportBytes(repBytes);
      if (!parsedSnp.ok) {
        return jsonResponse({ ok: false, code: parsedSnp.code, error: parsedSnp.error }, 400);
      }
      if (rawLaunch384 && !constantTimeHexEqual(rawLaunch384, parsedSnp.launchMeasurementSha384)) {
        return jsonResponse(
          {
            ok: false,
            code: "SNP_MEASUREMENT_MISMATCH",
            error: "Declared launchMeasurementSha384 does not match raw AMD SEV-SNP report bytes 144..192",
          },
          400
        );
      }
      effectiveLaunch384 = rawLaunch384 || parsedSnp.launchMeasurementSha384;
      snpReportBase64 = rawRep;
    }

    let verifiedCs = null;
    let confidentialSpaceJwt = null;
    if (rawCsJwt) {
      verifiedCs = await verifyConfidentialSpaceJwt({
        jwt: rawCsJwt,
        expectedMeasurementSha256: measurementSha256,
        env,
        nowMs,
      });
      if (!verifiedCs.ok) {
        return jsonResponse({ ok: false, code: verifiedCs.code, error: verifiedCs.error }, 400);
      }
      if (verifiedCs.platform !== platform) {
        return jsonResponse(
          {
            ok: false,
            code: "PLATFORM_HWMODEL_MISMATCH",
            error: `Declared platform "${platform}" does not match Confidential Space hardware "${verifiedCs.claims.hwmodel}" (${verifiedCs.platform})`,
          },
          400
        );
      }
      confidentialSpaceJwt = rawCsJwt;
    }

    const effectivePolicyFlags = parsedSnp
      ? {
          ...parsedSnp.policyFlags,
          ...(verifiedCs ? { secboot: true, hwmodel: verifiedCs.claims.hwmodel } : {}),
        }
      : verifiedCs.policyFlags;
    const effectiveSource =
      snpReportBase64 && confidentialSpaceJwt
        ? "kv_sev_snp_and_confidential_space_live"
        : confidentialSpaceJwt
          ? "kv_gcp_confidential_space_live"
          : "kv_sev_snp_live";
    let vcekCertChainPem = null;
    if (body.vcekCertChainPem !== undefined && body.vcekCertChainPem !== null && body.vcekCertChainPem !== "") {
      const cleanCert = normalizePem(body.vcekCertChainPem);
      if (cleanCert.length > 32 * 1024 || !cleanCert.includes("-----BEGIN CERTIFICATE-----")) {
        return jsonResponse(
          { ok: false, code: "INVALID_VCEK_CERT_CHAIN", error: "vcekCertChainPem must be a valid PEM certificate chain (<= 32 KiB)" },
          400
        );
      }
      vcekCertChainPem = cleanCert;
    }
    let keyAttestation = null;
    if (body.keyAttestation !== undefined && body.keyAttestation !== null) {
      if (typeof body.keyAttestation !== "object" || Array.isArray(body.keyAttestation)) {
        return jsonResponse(
          { ok: false, code: "INVALID_KEY_ATTESTATION", error: "keyAttestation must be a JSON object" },
          400
        );
      }
      if (JSON.stringify(body.keyAttestation).length > 16 * 1024) {
        return jsonResponse(
          { ok: false, code: "INVALID_KEY_ATTESTATION", error: "keyAttestation exceeds 16 KiB" },
          400
        );
      }
      keyAttestation = body.keyAttestation;
    }
    const publishedAtRaw = body.publishedAt ? String(body.publishedAt).trim() : new Date(nowMs).toISOString();
    if (!Number.isFinite(Date.parse(publishedAtRaw))) {
      return jsonResponse({ ok: false, code: "INVALID_TIMESTAMP", error: "publishedAt must be a valid ISO-8601 timestamp" }, 400);
    }

    const pkTeeSha256 = await sha256Hex(keyCheck.pem);
    const snapshot = {
      platform,
      attestationSource: effectiveSource,
      measurementSha256,
      ...(effectiveLaunch384 ? { launchMeasurementSha384: effectiveLaunch384 } : {}),
      publicKeyPem: keyCheck.pem,
      pkTeeSha256,
      modulusLength: keyCheck.modulusLength,
      tcbVersion: String(body.tcbVersion || env.TEE_TCB_VERSION || "1.55.0").trim().slice(0, 64),
      policyFlags: effectivePolicyFlags,
      ...(snpReportBase64 ? { snpReportBase64 } : {}),
      ...(confidentialSpaceJwt ? { confidentialSpaceJwt } : {}),
      ...(verifiedCs ? { confidentialSpaceClaims: verifiedCs.claims } : {}),
      vcekCertChainPem,
      keyAttestation,
      ...(body.seasonId ? { seasonId: String(body.seasonId).trim().slice(0, 64) } : {}),
      ...(body.keyMode ? { keyMode: String(body.keyMode).trim().slice(0, 64) } : {}),
      publishedAt: publishedAtRaw,
    };

    await store.put(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, JSON.stringify(snapshot));
    return jsonResponse({
      ok: true,
      key: CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
      attestation: snapshot,
    });
  }

  // 12. Admin / Judge — Idempotent Seed of Pre-Registered Teams (preserves existing real owners)
  if (req.method === "POST" && pathname === "/v1/admin/teams/seed") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 64 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Seed body exceeds 64 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    const replaceSeeded = Boolean(body && body.replaceSeeded === true);
    const minEntries = replaceSeeded ? 0 : 1;
    if (!body || !Array.isArray(body.teams) || body.teams.length < minEntries || body.teams.length > 100) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_SEED_PAYLOAD",
          error: "Provide `teams` array with 1..100 entries (or 0..100 when replaceSeeded=true)",
        },
        400
      );
    }

    const normalizedEntries = [];
    for (const rawEntry of body.teams) {
      const slug = String(typeof rawEntry === "string" ? rawEntry : (rawEntry && rawEntry.teamSlug) || "").trim();
      if (!isValidTeamSlug(slug)) {
        return jsonResponse(
          { ok: false, code: "INVALID_TEAM_SLUG", error: `Invalid teamSlug "${slug}" in seed payload` },
          400
        );
      }
      const regAt =
        rawEntry && typeof rawEntry === "object" && rawEntry.registeredAt
          ? String(rawEntry.registeredAt)
          : new Date(nowMs).toISOString();
      const bio =
        rawEntry && typeof rawEntry === "object" && rawEntry.bio
          ? String(rawEntry.bio).trim().slice(0, 140)
          : "";
      normalizedEntries.push({ slug, lower: slug.toLowerCase(), regAt, bio });
    }

    const registry = await loadTeamsRegistryKv(store, nowMs);
    const isSeededTeamRecord = (t) =>
      Boolean(t && (t.seeded === true || String(t.ownerHash || "") === "00000000000000000000000000000000"));
    const removed = [];
    if (replaceSeeded) {
      const realTeams = [];
      for (const existing of registry.teams) {
        if (isSeededTeamRecord(existing)) {
          if (existing && existing.teamSlug) removed.push(existing.teamSlug);
        } else if (existing) {
          realTeams.push(existing);
        }
      }
      registry.teams = realTeams;
    }

    const existingLower = new Set(registry.teams.map((t) => String((t && t.teamSlug) || "").toLowerCase()));
    const added = [];
    const skipped = [];

    for (const entry of normalizedEntries) {
      if (existingLower.has(entry.lower)) {
        skipped.push(entry.slug);
        continue;
      }
      existingLower.add(entry.lower);
      registry.teams.push({
        teamSlug: entry.slug,
        bio: entry.bio,
        status: "registered",
        registeredAt: entry.regAt,
        updatedAt: entry.regAt,
        ownerHash: "00000000000000000000000000000000",
        seeded: true,
      });
      added.push(entry.slug);
    }

    registry.updatedAt = new Date(nowMs).toISOString();
    await store.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(registry));

    return jsonResponse({
      ok: true,
      replaceSeeded,
      addedCount: added.length,
      skippedCount: skipped.length,
      removedCount: removed.length,
      totalCount: registry.teams.length,
      added,
      skipped,
      removed,
    });
  }

  // 13. Admin / Judge — Drain Pending Notification Outbox Now (same path as Cron `scheduled()`)
  if (req.method === "POST" && pathname === "/v1/admin/notifications/flush") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const summary = await flushHighlightNotifications({
      store,
      env,
      fetchImpl,
      nowMs,
      phase: seasonPhase,
      maxPerRun: 10,
    });
    return jsonResponse(summary);
  }

  // 13a. Admin / Judge — Send a Single Trilingual Connectivity Test Card to Discord Webhook
  if (req.method === "POST" && pathname === "/v1/admin/notifications/test") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const webhookUrl = String(env.DISCORD_WEBHOOK_URL || "").trim();
    if (!isValidDiscordWebhookUrl(webhookUrl)) {
      return jsonResponse(
        {
          ok: false,
          code: "DISCORD_WEBHOOK_NOT_CONFIGURED",
          error: "Configure a valid HTTPS Discord webhook URL via `wrangler secret put DISCORD_WEBHOOK_URL`",
        },
        503
      );
    }
    const payload = buildDiscordTestPayload({
      phase: seasonPhase,
      portalBaseUrl: env.PORTAL_BASE_URL || "https://arena.rekart.racing",
      nowMs,
    });
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const bodyTxt = await res.text().catch(() => "");
        return jsonResponse(
          {
            ok: false,
            code: "DISCORD_DELIVERY_FAILED",
            status: res.status,
            error: bodyTxt.slice(0, 200) || `Discord webhook returned HTTP ${res.status}`,
          },
          502
        );
      }
      return jsonResponse({
        ok: true,
        channel: "discord",
        phase: seasonPhase,
        status: res.status,
      });
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          code: "DISCORD_DELIVERY_ERROR",
          error: (err && err.message) || "Discord webhook network error",
        },
        502
      );
    }
  }

  // 12. Standard Judge Runner — Out-of-band `.ksvx` (gzipped) + `.ksv` replay staging (`X-108` M2/M3)
  const stdReplaysMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/replays$/);
  if (req.method === "POST" && stdReplaysMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(stdReplaysMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge replay endpoint refuses confidential ciphertext submissions",
        },
        403,
      );
    }
    return handleJudgeReplayUpload({ req, store, mediaR2, meta, submissionId, nowMs });
  }

  // 12b. Confidential Judge Runner — Out-of-band `.ksvx` (gzipped) + `.ksv` replay staging (`X-108` M2/M3)
  const confReplaysMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/replays$/);
  if (req.method === "POST" && confReplaysMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confReplaysMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge replay endpoint refuses standard plaintext submissions",
        },
        403,
      );
    }
    return handleJudgeReplayUpload({ req, store, mediaR2, meta, submissionId, nowMs });
  }

  // 13a. Replay Render Worker — Manual enqueue / re-record by `replayId` or `submissionId`
  if (req.method === "POST" && pathname === "/v1/replays/queue/enqueue") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const targets = [];
    if (body.replayId) {
      const rid = sanitizeReplayId(body.replayId);
      if (!rid) return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
      const rmeta = await kvReadJson(store, `replay_meta:${rid}`);
      if (!rmeta) return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Replay not found" }, 404);
      targets.push(rmeta);
    } else if (body.submissionId) {
      const sid = String(body.submissionId || "").trim();
      if (!VALID_SUB_ID_RX.test(sid)) {
        return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
      }
      const subMeta = await kvReadJson(store, `meta:${sid}`);
      const evalObj = subMeta && subMeta.evaluation ? subMeta.evaluation : null;
      const entries = evalObj && Array.isArray(evalObj.replayEntries) ? evalObj.replayEntries : [];
      if (entries.length > 0) {
        for (const ent of entries) {
          if (!ent || !ent.replayId || !ent.trackId) continue;
          targets.push({
            replayId: ent.replayId,
            submissionId: sid,
            board: subMeta.board,
            trackId: ent.trackId,
            team: subMeta.team,
            kartId: subMeta.kartId || "demo_kart",
            engineId: subMeta.engineId || "rekart_phys",
            tasTag: evalObj.tasTag || "AI",
            finishTimeMs: ent.finishTimeMs || evalObj.finishTimeMs || null,
          });
        }
      } else {
        const rids = evalObj && Array.isArray(evalObj.replayIds) ? evalObj.replayIds : [];
        for (const rid of rids.slice(0, 32)) {
          const rmeta = await kvReadJson(store, `replay_meta:${rid}`);
          if (rmeta) targets.push(rmeta);
        }
      }
      if (targets.length === 0) {
        return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "No staged replays for submissionId" }, 404);
      }
    } else {
      return jsonResponse({ ok: false, code: "MISSING_TARGET", error: "Provide replayId or submissionId" }, 400);
    }

    const queuedIds = await enqueueReplayRenderJobs(store, targets, nowMs);
    for (const qid of queuedIds) {
      await clearReplayRenderFailure(store, qid);
    }
    return jsonResponse({ ok: true, queuedCount: queuedIds.length, queuedReplays: queuedIds });
  }

  // 13a-2. Replay Render Worker — Queue monitoring & failed-replay diagnostics (`X-124`)
  if (req.method === "GET" && pathname === "/v1/replays/queue/status") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const [queue, failed, indexDoc, dirtyMarker] = await Promise.all([
      loadReplayRenderQueue(store),
      loadReplayFailedList(store),
      loadReplayIndex(store),
      store.get(REPLAY_PENDING_DIRTY_KV_KEY),
    ]);
    const pendingListed =
      dirtyMarker && typeof store.list === "function"
        ? await store.list({ prefix: REPLAY_PENDING_PREFIX, limit: 100 })
        : { keys: [] };
    let queuedCount = 0;
    let renderingCount = 0;
    let expiredLeaseCount = 0;
    for (const entry of queue) {
      if (!entry || !entry.replayId) continue;
      if (entry.status === "rendering") {
        if (Number(entry.leaseExpiresAtMs || 0) <= nowMs) expiredLeaseCount += 1;
        else renderingCount += 1;
      } else {
        queuedCount += 1;
      }
    }
    const pendingBatchCount =
      pendingListed && Array.isArray(pendingListed.keys) ? pendingListed.keys.length : 0;
    return jsonResponse({
      ok: true,
      mediaR2Connected: Boolean(mediaR2),
      queueDepth: queue.length,
      queuedCount,
      renderingCount,
      expiredLeaseCount,
      pendingBatchCount,
      failedCount: failed.length,
      publishedCount: Array.isArray(indexDoc.items) ? indexDoc.items.length : 0,
      queue: queue.slice(0, 50).map((q) => ({
        replayId: q.replayId,
        board: q.board,
        trackId: q.trackId,
        team: q.team,
        status: q.status,
        attempts: q.attempts || 0,
        workerId: q.workerId || null,
        enqueuedAt: q.enqueuedAt || null,
        leaseExpiresAt: q.leaseExpiresAt || null,
      })),
      failed: failed.slice(0, 50),
    });
  }

  // 13a-3. Replay Render Worker — Batch re-enqueue failed replays (`X-124`)
  if (req.method === "POST" && pathname === "/v1/replays/queue/retry-failed") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
      }
    }
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(body.limit) || 20)));
    const requestedIds = Array.isArray(body.replayIds) && body.replayIds.length > 0
      ? new Set(body.replayIds.map((id) => sanitizeReplayId(id)).filter(Boolean))
      : null;
    const failed = await loadReplayFailedList(store);
    const candidates = failed
      .filter((f) => f && f.replayId && (!requestedIds || requestedIds.has(f.replayId)))
      .slice(0, limit);
    const targets = [];
    for (const item of candidates) {
      const rmeta = await kvReadJson(store, `replay_meta:${item.replayId}`);
      if (!rmeta || !rmeta.ksvxAsset) continue;
      rmeta.status = "staged";
      rmeta.renderError = null;
      rmeta.updatedAt = new Date(nowMs).toISOString();
      await store.put(`replay_meta:${item.replayId}`, JSON.stringify(rmeta));
      targets.push(rmeta);
    }
    const requeuedReplays = targets.length > 0 ? await enqueueReplayRenderJobs(store, targets, nowMs) : [];
    if (requeuedReplays.length > 0) {
      const requeuedSet = new Set(requeuedReplays);
      const remainingFailed = failed.filter((f) => f && !requeuedSet.has(f.replayId));
      await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(remainingFailed));
    }
    return jsonResponse({ ok: true, requeuedCount: requeuedReplays.length, requeuedReplays });
  }

  // 13b. Replay Render Worker — Claim next queued Time Trial replay recording job (lease-based)
  if (req.method === "POST" && pathname === "/v1/replays/queue/claim") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid claim JSON body" }, 400);
      }
    }
    const workerId = String(body.workerId || "render-node").trim().slice(0, 64) || "render-node";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(60_000, Math.min(30 * 60 * 1000, Math.trunc(reqLease)))
      : DEFAULT_REPLAY_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    const initialQueue = await loadReplayRenderQueue(store);
    const { queue, drained: drainedPending } = await drainPendingReplayBatchesIntoQueue(store, initialQueue);
    let claimedJob = null;
    let queueDirty = Boolean(drainedPending);
    const kept = [];

    for (const entry of queue) {
      if (!entry || !entry.replayId) {
        queueDirty = true;
        continue;
      }
      const isExpired = entry.status === "rendering" && Number(entry.leaseExpiresAtMs || 0) <= nowMs;
      if (
        !claimedJob &&
        (entry.status === "queued" || isExpired) &&
        (!boardFilter || boardFilter.has(entry.board))
      ) {
        const nextAttempts = (Number(entry.attempts) || 0) + 1;
        if (nextAttempts > MAX_REPLAY_RENDER_ATTEMPTS) {
          const expiredMeta = await kvReadJson(store, `replay_meta:${entry.replayId}`);
          if (expiredMeta) {
            expiredMeta.status = "render_failed";
            expiredMeta.renderError = "Exceeded max render attempts";
            expiredMeta.updatedAt = new Date(nowMs).toISOString();
            await store.put(`replay_meta:${entry.replayId}`, JSON.stringify(expiredMeta));
          }
          await recordReplayRenderFailure(store, {
            replayId: entry.replayId,
            board: (expiredMeta && expiredMeta.board) || entry.board || null,
            trackId: (expiredMeta && expiredMeta.trackId) || entry.trackId || null,
            team: (expiredMeta && expiredMeta.team) || entry.team || null,
            reason: "Exceeded max render attempts",
            failedAt: new Date(nowMs).toISOString(),
          });
          queueDirty = true;
          continue;
        }
        const rmeta = await kvReadJson(store, `replay_meta:${entry.replayId}`);
        if (!rmeta || !rmeta.ksvxAsset) {
          queueDirty = true;
          continue;
        }
        const leaseExpiresAtMs = nowMs + leaseMs;
        const leaseExpiresAt = new Date(leaseExpiresAtMs).toISOString();
        const updatedEntry = {
          ...entry,
          status: "rendering",
          attempts: nextAttempts,
          workerId,
          claimedAt: new Date(nowMs).toISOString(),
          leaseExpiresAtMs,
          leaseExpiresAt,
        };
        kept.push(updatedEntry);
        queueDirty = true;
        claimedJob = {
          replayId: rmeta.replayId,
          submissionId: rmeta.submissionId || null,
          board: rmeta.board,
          trackId: rmeta.trackId,
          team: entry.team || rmeta.team,
          kartId: rmeta.kartId || "demo_kart",
          ...(rmeta.driverId ? { driverId: rmeta.driverId } : {}),
          ...(Number.isInteger(rmeta.officialColorId) ? { officialColorId: rmeta.officialColorId } : {}),
          engineId: rmeta.engineId || "rekart_phys",
          engineSha256: rmeta.engineSha256 || "",
          laps: rmeta.laps || 1,
          stepDtMs: rmeta.stepDtMs || 16,
          durationMs: rmeta.durationMs,
          finishTimeMs: rmeta.finishTimeMs || entry.finishTimeMs || null,
          tasTag: (entry.tasTag || rmeta.tasTag) === "TAS" ? "TAS" : "AI",
          ksvxSha256: rmeta.ksvxSha256 || null,
          ksvSha256: rmeta.ksvSha256 || null,
          attempts: nextAttempts,
          leaseExpiresAt,
          sourceUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/source`,
          videoUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video`,
          videoChaseUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video_chase`,
          posterUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster`,
          posterWebpUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster_webp`,
          publishUrl: "/v1/replays/publish",
          failUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/fail`,
        };
        continue;
      }
      kept.push(entry);
    }

    if (queueDirty) {
      await saveReplayRenderQueue(store, kept);
    }
    return jsonResponse({ ok: true, job: claimedJob, remainingQueued: kept.length });
  }

  // 13c. Replay Render Worker — Download staged gzipped `.ksvx.gz` source for offline recording
  const replaySrcMatch = pathname.match(/^\/v1\/replays\/queue\/([^/]+)\/source$/);
  if (req.method === "GET" && replaySrcMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replaySrcMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = await kvReadJson(store, `replay_meta:${replayId}`);
    if (!rmeta || !rmeta.ksvxAsset) {
      return jsonResponse({ ok: false, code: "REPLAY_SOURCE_MISSING", error: "Replay source not found" }, 404);
    }
    const bytes = await getPublicReplayBlob(mediaR2, store, rmeta.ksvxAsset);
    if (!bytes) {
      return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: "Replay source blob missing" }, 404);
    }
    return new Response(bytes, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": rmeta.ksvxAsset.gzipped ? "application/gzip" : "application/vnd.rekart.ksvx+json; charset=utf-8",
        "Content-Length": String(bytes.byteLength),
        "X-Replay-Id": replayId,
        "X-Ksvx-Sha256": String(rmeta.ksvxSha256 || ""),
        "X-Ksvx-Gzip-Sha256": String(rmeta.ksvxGzipSha256 || ""),
        "X-Track-Id": String(rmeta.trackId || ""),
        "Cache-Control": "no-store",
      }),
    });
  }

  // 13d. Replay Render Worker — Report permanent render failure
  const replayFailMatch = pathname.match(/^\/v1\/replays\/queue\/([^/]+)\/fail$/);
  if (req.method === "POST" && replayFailMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayFailMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    let body = {};
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        body = {};
      }
    }
    const rmeta = await kvReadJson(store, `replay_meta:${replayId}`);
    const failReason = String(body.reason || body.error || "Render failed").slice(0, 300);
    const failedAt = new Date(nowMs).toISOString();
    if (rmeta) {
      rmeta.status = "render_failed";
      rmeta.renderError = failReason;
      rmeta.updatedAt = failedAt;
      await store.put(`replay_meta:${replayId}`, JSON.stringify(rmeta));
    }
    await recordReplayRenderFailure(store, {
      replayId,
      board: (rmeta && rmeta.board) || null,
      trackId: (rmeta && rmeta.trackId) || null,
      team: (rmeta && rmeta.team) || null,
      reason: failReason,
      failedAt,
    });
    await removeReplayFromRenderQueue(store, replayId);
    return jsonResponse({ ok: true, replayId, status: "render_failed" });
  }

  // 13e-0. Replay Render Worker — Chunked R2 multipart upload for large 1080p60 MP4s (up to 1 GiB, bypasses CF Edge 100 MiB request cap)
  const replayMpuInitMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/media\/(video|video_chase)\/multipart\/init$/);
  if (req.method === "POST" && replayMpuInitMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!mediaR2 || typeof mediaR2.createMultipartUpload !== "function") {
      return jsonResponse(
        { ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart upload is not enabled" },
        503,
      );
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuInitMatch[1]));
    const kind = replayMpuInitMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Init body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const totalBytes = Math.trunc(Number(body.totalBytes));
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      return jsonResponse({ ok: false, code: "INVALID_MEDIA_SIZE", error: "Positive totalBytes is required" }, 400);
    }
    if (totalBytes > MAX_REPLAY_VIDEO_R2_BYTES) {
      return jsonResponse(
        { ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${MAX_REPLAY_VIDEO_R2_BYTES} bytes limit` },
        413,
      );
    }
    const sha256 = String(body.sha256 || "").trim().toLowerCase();
    if (!HEX_64_RX.test(sha256)) {
      return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Valid 64-hex sha256 is required" }, 400);
    }
    const reqPartSize = Number(body.partSize);
    const partSize = Number.isFinite(reqPartSize) && reqPartSize > 0
      ? Math.max(
          REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES,
          Math.min(REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES, Math.trunc(reqPartSize)),
        )
      : REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES;
    const partCount = Math.ceil(totalBytes / partSize);
    if (partCount < 1 || partCount > 10_000) {
      return jsonResponse({ ok: false, code: "INVALID_PART_COUNT", error: "Multipart partCount out of bounds" }, 400);
    }
    const r2Key = `public/replays/${replayId}/${sha256.slice(0, 16)}.mp4`;
    const mpu = await mediaR2.createMultipartUpload(r2Key, {
      httpMetadata: {
        contentType: "video/mp4",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    const session = {
      uploadId: mpu.uploadId,
      replayId,
      kind,
      r2Key,
      totalBytes,
      sha256,
      partSize,
      partCount,
      createdAt: new Date(nowMs).toISOString(),
    };
    await store.put(`replay_mpu:${mpu.uploadId}`, JSON.stringify(session), { expirationTtl: 3600 });
    return jsonResponse({
      ok: true,
      replayId,
      kind,
      uploadId: mpu.uploadId,
      r2Key,
      partSize,
      partCount,
    });
  }

  const replayMpuPartMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase)\/multipart\/([^/]+)\/part\/(\d+)$/,
  );
  if (req.method === "PUT" && replayMpuPartMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store || !mediaR2 || typeof mediaR2.resumeMultipartUpload !== "function") {
      return jsonResponse({ ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuPartMatch[1]));
    const kind = replayMpuPartMatch[2];
    const uploadId = safeDecodePathParam(replayMpuPartMatch[3]);
    const partNumber = Number.parseInt(replayMpuPartMatch[4], 10);
    if (!replayId || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      return jsonResponse({ ok: false, code: "INVALID_PART_REQUEST", error: "Invalid multipart part parameters" }, 400);
    }
    const session = await kvReadJson(store, `replay_mpu:${uploadId}`);
    if (!session || session.replayId !== replayId || session.kind !== kind) {
      return jsonResponse({ ok: false, code: "UPLOAD_SESSION_NOT_FOUND", error: "Multipart upload session not found" }, 404);
    }
    const clHeader = Number(req.headers.get("Content-Length"));
    if (Number.isFinite(clHeader) && clHeader > REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: "Part exceeds max part size" }, 413);
    }
    const ab = await req.arrayBuffer();
    if (!ab || ab.byteLength === 0) {
      return jsonResponse({ ok: false, code: "EMPTY_MEDIA_BODY", error: "Non-empty part body required" }, 400);
    }
    if (ab.byteLength > REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: "Part exceeds max part size" }, 413);
    }
    const bytes = new Uint8Array(ab);
    const expectedPartSha = String(req.headers.get("X-Content-Sha256") || "").trim().toLowerCase();
    if (expectedPartSha) {
      if (!HEX_64_RX.test(expectedPartSha)) {
        return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Invalid X-Content-Sha256 header" }, 400);
      }
      const actualPartSha = await sha256Hex(bytes);
      if (actualPartSha !== expectedPartSha) {
        return jsonResponse({ ok: false, code: "MEDIA_SHA_MISMATCH", error: "Part X-Content-Sha256 mismatch" }, 400);
      }
    }
    const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
    const uploaded = await mpu.uploadPart(partNumber, bytes);
    return jsonResponse({
      ok: true,
      partNumber,
      etag: uploaded.etag,
      bytes: bytes.byteLength,
    });
  }

  const replayMpuCompleteMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase)\/multipart\/([^/]+)\/complete$/,
  );
  if (req.method === "POST" && replayMpuCompleteMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store || !mediaR2 || typeof mediaR2.resumeMultipartUpload !== "function") {
      return jsonResponse({ ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuCompleteMatch[1]));
    const kind = replayMpuCompleteMatch[2];
    const uploadId = safeDecodePathParam(replayMpuCompleteMatch[3]);
    const session = replayId && uploadId ? await kvReadJson(store, `replay_mpu:${uploadId}`) : null;
    if (!session || session.replayId !== replayId || session.kind !== kind) {
      return jsonResponse({ ok: false, code: "UPLOAD_SESSION_NOT_FOUND", error: "Multipart upload session not found" }, 404);
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Complete body too large" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const rawParts = Array.isArray(body.parts) ? body.parts : [];
    if (rawParts.length !== session.partCount) {
      return jsonResponse(
        { ok: false, code: "INVALID_PARTS", error: `Expected ${session.partCount} parts, got ${rawParts.length}` },
        400,
      );
    }
    const cleanParts = [];
    for (const p of rawParts) {
      const pn = Number(p && p.partNumber);
      const etag = String((p && p.etag) || "").trim();
      if (!Number.isInteger(pn) || pn < 1 || pn > session.partCount || !etag) {
        return jsonResponse({ ok: false, code: "INVALID_PARTS", error: "Malformed part entry" }, 400);
      }
      cleanParts.push({ partNumber: pn, etag });
    }
    cleanParts.sort((a, b) => a.partNumber - b.partNumber);

    const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
    await mpu.complete(cleanParts);
    const headAfter = typeof mediaR2.head === "function" ? await mediaR2.head(session.r2Key) : null;
    const actualSize = Number(headAfter && headAfter.size) || 0;
    if (actualSize !== session.totalBytes || actualSize > MAX_REPLAY_VIDEO_R2_BYTES) {
      if (typeof mediaR2.delete === "function") await mediaR2.delete(session.r2Key);
      await store.delete(`replay_mpu:${uploadId}`);
      return jsonResponse(
        {
          ok: false,
          code: "MEDIA_SIZE_MISMATCH",
          error: `Assembled R2 object size (${actualSize}) != declared totalBytes (${session.totalBytes})`,
        },
        400,
      );
    }

    const asset = { storageBackend: "media_r2", r2Key: session.r2Key, kvKey: null };
    const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {
      replayId,
      status: "staged",
      stagedAt: new Date(nowMs).toISOString(),
    };
    if (kind === "video") {
      existing.videoAsset = asset;
      existing.videoSha256 = session.sha256;
      existing.videoBytes = session.totalBytes;
    } else {
      existing.videoChaseAsset = asset;
      existing.videoChaseSha256 = session.sha256;
      existing.videoChaseBytes = session.totalBytes;
    }
    existing.updatedAt = new Date(nowMs).toISOString();
    await store.put(`replay_meta:${replayId}`, JSON.stringify(existing));
    await store.delete(`replay_mpu:${uploadId}`);

    return jsonResponse({
      ok: true,
      replayId,
      kind,
      sha256: session.sha256,
      bytes: session.totalBytes,
      storageBackend: "media_r2",
      r2Key: session.r2Key,
      url: resolvePublicReplayAssetUrl(env, replayId, kind, session.r2Key, "media_r2"),
    });
  }

  const replayMpuAbortMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase)\/multipart\/([^/]+)\/abort$/,
  );
  if (req.method === "POST" && replayMpuAbortMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuAbortMatch[1]));
    const kind = replayMpuAbortMatch[2];
    const uploadId = safeDecodePathParam(replayMpuAbortMatch[3]);
    const session = replayId && uploadId ? await kvReadJson(store, `replay_mpu:${uploadId}`) : null;
    if (session && session.replayId === replayId && session.kind === kind) {
      if (mediaR2 && typeof mediaR2.resumeMultipartUpload === "function") {
        try {
          const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
          if (mpu && typeof mpu.abort === "function") await mpu.abort();
        } catch {
          // best-effort abort
        }
      }
      await store.delete(`replay_mpu:${uploadId}`);
    }
    return jsonResponse({ ok: true, aborted: true });
  }

  // 13e. Replay Render Worker — Upload rendered public media artifact into isolated `ARENA_MEDIA_R2`
  const replayMediaUpMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|poster|poster_webp|ksvx|ksv)$/);
  if (req.method === "POST" && replayMediaUpMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMediaUpMatch[1]));
    const kind = replayMediaUpMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const isVideoKind = kind === "video" || kind === "video_chase";
    const capBytes = isVideoKind
      ? mediaR2
        ? MAX_REPLAY_VIDEO_R2_BYTES
        : MAX_REPLAY_VIDEO_KV_BYTES
      : kind === "poster" || kind === "poster_webp"
        ? MAX_REPLAY_POSTER_BYTES
        : kind === "ksvx"
          ? MAX_REPLAY_KSVX_GZIP_BYTES
          : MAX_REPLAY_KSV_BYTES;

    const expectedSha = String(req.headers.get("X-Content-Sha256") || "").trim().toLowerCase();
    if (expectedSha && !HEX_64_RX.test(expectedSha)) {
      return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Invalid X-Content-Sha256 header" }, 400);
    }

    const clHeader = Number(req.headers.get("Content-Length"));
    if (Number.isFinite(clHeader) && clHeader > capBytes) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${capBytes} bytes limit` }, 413);
    }

    let asset;
    let actualSha = expectedSha;
    let byteLength = 0;
    const kindMetaBase = {
      video: { ext: "mp4", ct: "video/mp4", urlKind: "video", field: "videoAsset", disp: null },
      video_chase: {
        ext: "mp4",
        ct: "video/mp4",
        urlKind: "video_chase",
        field: "videoChaseAsset",
        disp: null,
      },
      poster: { ext: "jpg", ct: "image/jpeg", urlKind: "poster", field: "posterAsset", disp: null },
      poster_webp: { ext: "webp", ct: "image/webp", urlKind: "poster.webp", field: "posterWebpAsset", disp: null },
      ksvx: {
        ext: "ksvx",
        ct: "application/vnd.rekart.ksvx+json; charset=utf-8",
        urlKind: "ksvx",
        field: "ksvxAsset",
        disp: `attachment; filename="${replayId}.ksvx"`,
      },
      ksv: {
        ext: "ksv",
        ct: "application/octet-stream",
        urlKind: "ksv",
        field: "ksvAsset",
        disp: `attachment; filename="${replayId}.ksv"`,
      },
    }[kind];

    // Zero-RAM streaming direct to `ARENA_MEDIA_R2` for large MP4 videos when `X-Content-Sha256` & stream body are present
    if (mediaR2 && isVideoKind && expectedSha && req.body && typeof req.body.getReader === "function") {
      const r2Key = `public/replays/${replayId}/${expectedSha.slice(0, 16)}.mp4`;
      let putRes;
      try {
        putRes = await mediaR2.put(r2Key, req.body, {
          sha256: expectedSha,
          httpMetadata: {
            contentType: kindMetaBase.ct,
            cacheControl: "public, max-age=31536000, immutable",
          },
        });
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            code: "MEDIA_SHA_MISMATCH",
            error: `Streaming R2 upload rejected: ${err && err.message ? err.message : "checksum mismatch"}`,
          },
          400,
        );
      }
      byteLength = Number(putRes && putRes.size) || (Number.isFinite(clHeader) && clHeader > 0 ? Math.trunc(clHeader) : 0);
      if (byteLength <= 0) {
        const headAfter = typeof mediaR2.head === "function" ? await mediaR2.head(r2Key) : null;
        byteLength = Number(headAfter && headAfter.size) || 0;
      }
      if (byteLength <= 0 || byteLength > capBytes) {
        if (typeof mediaR2.delete === "function") await mediaR2.delete(r2Key);
        return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Video size out of bounds (1..${capBytes} B)` }, 413);
      }
      asset = { storageBackend: "media_r2", r2Key, kvKey: null };
    } else {
      const ab = await req.arrayBuffer();
      if (!ab || ab.byteLength === 0) {
        return jsonResponse({ ok: false, code: "EMPTY_MEDIA_BODY", error: "Non-empty binary media body required" }, 400);
      }
      if (ab.byteLength > capBytes) {
        return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${capBytes} bytes limit` }, 413);
      }
      const bytes = new Uint8Array(ab);
      actualSha = await sha256Hex(bytes);
      if (expectedSha && expectedSha !== actualSha) {
        return jsonResponse({ ok: false, code: "MEDIA_SHA_MISMATCH", error: "X-Content-Sha256 mismatch" }, 400);
      }
      byteLength = bytes.byteLength;
      const isKsvxGz = kind === "ksvx" && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      const ext = isKsvxGz ? "ksvx.gz" : kindMetaBase.ext;
      asset = await putPublicReplayBlob(mediaR2, store, {
        r2Key: `public/replays/${replayId}/${actualSha.slice(0, 16)}.${ext}`,
        kvKey: `replay_blob:${replayId}:${kind}`,
        bytes,
        contentType: kindMetaBase.ct,
        contentEncoding: isKsvxGz ? "gzip" : null,
        contentDisposition: kindMetaBase.disp,
        cacheControl: "public, max-age=31536000, immutable",
      });
      if (isKsvxGz) {
        asset.gzipped = true;
      }
    }

    const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {
      replayId,
      status: "staged",
      stagedAt: new Date(nowMs).toISOString(),
    };
    existing[kindMetaBase.field] = asset;
    if (kind === "video") {
      existing.videoSha256 = actualSha;
      existing.videoBytes = byteLength;
    } else if (kind === "video_chase") {
      existing.videoChaseSha256 = actualSha;
      existing.videoChaseBytes = byteLength;
    } else if (kind === "ksvx") {
      existing.ksvxSha256 = existing.ksvxSha256 || actualSha;
      existing.ksvxBytes = byteLength;
    } else if (kind === "ksv") {
      existing.ksvSha256 = actualSha;
      existing.ksvBytes = byteLength;
    }
    existing.updatedAt = new Date(nowMs).toISOString();
    await store.put(`replay_meta:${replayId}`, JSON.stringify(existing));

    return jsonResponse({
      ok: true,
      replayId,
      kind,
      sha256: actualSha,
      bytes: byteLength,
      storageBackend: asset.storageBackend,
      r2Key: asset.r2Key,
      url: resolvePublicReplayAssetUrl(env, replayId, kindMetaBase.urlKind, asset.r2Key, asset.storageBackend),
    });
  }

  // 13f. Replay Render Worker — Publish rendered replay metadata into public `#/replays` index
  if (req.method === "POST" && pathname === "/v1/replays/publish") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 64 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Publish payload exceeds 64 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, code: "INVALID_PUBLISH_PAYLOAD", error: "JSON object required" }, 400);
    }

    const replayId = sanitizeReplayId(body.replayId);
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Valid replayId is required" }, 400);
    }
    const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {};

    const board = normalizeBoardId(body.board || existing.board || "single_tt");
    if (!board || (!TIME_TRIAL_BOARD_IDS.has(board) && !BATTLE_BOARD_IDS.has(board))) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: "Valid Time Trial or battle board is required" },
        400,
      );
    }
    const trackId = String(body.trackId || existing.trackId || "").trim();
    if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
      return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId is required" }, 400);
    }
    const team = String(body.team || existing.team || "").trim().slice(0, 64);
    if (!team) {
      return jsonResponse({ ok: false, code: "INVALID_TEAM", error: "team is required" }, 400);
    }
    const engineId = String(body.engineId || existing.engineId || "rekart_phys").trim();
    if (!VALID_ENGINE_IDS_SET.has(engineId)) {
      return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
    }

    const SAFE_REL_REPLAY_ASSET_RX =
      /^\/v1\/replays\/[A-Za-z0-9][A-Za-z0-9._-]{3,119}\/(video|video_chase|poster|poster\.webp|ksvx|ksv)$/;
    const hasSafeExternalUrl = (u) => {
      if (typeof u !== "string" || !u.trim()) return null;
      const clean = u.trim();
      if (/[\u0000-\u001f\u007f\s]/.test(clean) || clean.includes("..")) return null;
      if (SAFE_REL_REPLAY_ASSET_RX.test(clean)) return clean;
      try {
        const parsed = new URL(clean);
        if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
          return parsed.toString();
        }
      } catch {
        // reject non-https
      }
      return null;
    };

    const externalVideoUrl = hasSafeExternalUrl(body.videoUrl);
    if (!existing.videoAsset && !externalVideoUrl) {
      return jsonResponse(
        { ok: false, code: "VIDEO_ASSET_REQUIRED", error: "Upload video via /media/video or provide https videoUrl" },
        400,
      );
    }
    const externalVideoChaseUrl = hasSafeExternalUrl(body.videoChaseUrl);
    const battleRequiresChase = BATTLE_BOARD_IDS.has(board);
    if (battleRequiresChase && !existing.videoChaseAsset && !externalVideoChaseUrl) {
      return jsonResponse(
        {
          ok: false,
          code: "VIDEO_CHASE_ASSET_REQUIRED",
          error: "Battle replays require champion chase video via /media/video_chase or https videoChaseUrl",
        },
        400,
      );
    }
    const externalPosterUrl = hasSafeExternalUrl(body.posterUrl);
    const externalPosterWebpUrl = hasSafeExternalUrl(body.posterWebpUrl);
    const externalKsvxUrl = hasSafeExternalUrl(body.ksvxUrl);
    const externalKsvUrl = hasSafeExternalUrl(body.ksvUrl);

    const finishTimeMs = Number.isFinite(Number(body.finishTimeMs))
      ? Math.round(Number(body.finishTimeMs))
      : existing.finishTimeMs ?? null;
    const durationMs = Number.isFinite(Number(body.durationMs))
      ? Math.round(Number(body.durationMs))
      : existing.durationMs ?? finishTimeMs;
    const overlayStyle = VALID_REPLAY_OVERLAY_STYLES.has(String(body.overlayStyle || "").toLowerCase())
      ? String(body.overlayStyle).toLowerCase()
      : existing.overlayStyle || "client-replay-theater";
    const recordedAt =
      typeof body.recordedAt === "string" && body.recordedAt.trim()
        ? body.recordedAt.trim().slice(0, 40)
        : new Date(nowMs).toISOString();

    const publishedMeta = {
      ...existing,
      replayId,
      submissionId: body.submissionId || existing.submissionId || null,
      status: "ready",
      board,
      trackId,
      team,
      kartId: String(body.kartId || existing.kartId || "demo_kart").slice(0, 80),
      engineId,
      engineSha256: HEX_64_RX.test(String(body.engineSha256 || existing.engineSha256 || "").trim().toLowerCase())
        ? String(body.engineSha256 || existing.engineSha256).trim().toLowerCase()
        : "",
      finishTimeMs,
      durationMs,
      laps: Math.max(1, Math.trunc(Number(body.laps || existing.laps) || 1)),
      stepDtMs: Number.isFinite(Number(body.stepDtMs || existing.stepDtMs))
        ? Number(body.stepDtMs || existing.stepDtMs)
        : 16,
      tasTag: String(body.tasTag || existing.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI",
      cameraMode: VALID_REPLAY_VIDEO_MODES.has(String(body.cameraMode || "").toLowerCase())
        ? String(body.cameraMode).toLowerCase()
        : VALID_REPLAY_VIDEO_MODES.has(String(existing.cameraMode || "").toLowerCase())
          ? String(existing.cameraMode).toLowerCase()
          : "chase_near",
      overlayStyle,
      width: Math.max(320, Math.trunc(Number(body.width) || 1280)),
      height: Math.max(180, Math.trunc(Number(body.height) || 720)),
      fps: Math.max(15, Math.min(120, Math.trunc(Number(body.fps) || 60))),
      videoBytes: Number(body.videoBytes || existing.videoBytes) || 0,
      videoSha256: HEX_64_RX.test(String(body.videoSha256 || existing.videoSha256 || "").toLowerCase())
        ? String(body.videoSha256 || existing.videoSha256).toLowerCase()
        : null,
      videoChaseBytes: Number(body.videoChaseBytes || existing.videoChaseBytes) || 0,
      videoChaseSha256: HEX_64_RX.test(String(body.videoChaseSha256 || existing.videoChaseSha256 || "").toLowerCase())
        ? String(body.videoChaseSha256 || existing.videoChaseSha256).toLowerCase()
        : null,
      chaseCameraMode: ["chase_far", "chase_near"].includes(String(body.chaseCameraMode || "").toLowerCase())
        ? String(body.chaseCameraMode).toLowerCase()
        : existing.chaseCameraMode || null,
      champion:
        body.champion && typeof body.champion === "object" && !Array.isArray(body.champion)
          ? {
              carIndex: Number.isInteger(Number(body.champion.carIndex))
                ? Math.trunc(Number(body.champion.carIndex))
                : null,
              slotIndex: Number.isInteger(Number(body.champion.slotIndex))
                ? Math.trunc(Number(body.champion.slotIndex))
                : null,
              label: String(body.champion.label || "").slice(0, 64),
              finishMs:
                Number.isFinite(Number(body.champion.finishMs)) && Number(body.champion.finishMs) >= 0
                  ? Math.round(Number(body.champion.finishMs))
                  : null,
            }
          : existing.champion || null,
      ...(externalVideoUrl ? { externalVideoUrl } : {}),
      ...(externalVideoChaseUrl ? { externalVideoChaseUrl } : {}),
      ...(externalPosterUrl ? { externalPosterUrl } : {}),
      ...(externalPosterWebpUrl ? { externalPosterWebpUrl } : {}),
      ...(externalKsvxUrl ? { externalKsvxUrl } : {}),
      ...(externalKsvUrl ? { externalKsvUrl } : {}),
      recordedAt,
      updatedAt: new Date(nowMs).toISOString(),
    };

    await store.put(`replay_meta:${replayId}`, JSON.stringify(publishedMeta));
    await removeReplayFromRenderQueue(store, replayId);
    await clearReplayRenderFailure(store, replayId);

    const publicView = buildPublicReplayView(publishedMeta, env);
    const indexRecord = {
      ...publicView,
      ...(publishedMeta.videoAsset ? { videoAsset: publishedMeta.videoAsset } : {}),
      ...(publishedMeta.videoChaseAsset ? { videoChaseAsset: publishedMeta.videoChaseAsset } : {}),
      ...(publishedMeta.posterAsset ? { posterAsset: publishedMeta.posterAsset } : {}),
      ...(publishedMeta.posterWebpAsset ? { posterWebpAsset: publishedMeta.posterWebpAsset } : {}),
      ...(publishedMeta.ksvxAsset ? { ksvxAsset: publishedMeta.ksvxAsset } : {}),
      ...(publishedMeta.ksvAsset ? { ksvAsset: publishedMeta.ksvAsset } : {}),
      ...(publishedMeta.externalVideoUrl ? { externalVideoUrl: publishedMeta.externalVideoUrl } : {}),
      ...(publishedMeta.externalVideoChaseUrl ? { externalVideoChaseUrl: publishedMeta.externalVideoChaseUrl } : {}),
      ...(publishedMeta.externalPosterUrl ? { externalPosterUrl: publishedMeta.externalPosterUrl } : {}),
      ...(publishedMeta.externalPosterWebpUrl ? { externalPosterWebpUrl: publishedMeta.externalPosterWebpUrl } : {}),
      ...(publishedMeta.externalKsvxUrl ? { externalKsvxUrl: publishedMeta.externalKsvxUrl } : {}),
      ...(publishedMeta.externalKsvUrl ? { externalKsvUrl: publishedMeta.externalKsvUrl } : {}),
    };
    const indexDoc = await loadReplayIndex(store);
    const filtered = indexDoc.items.filter((it) => it && it.replayId !== replayId);
    filtered.unshift(indexRecord);
    const nextIndex = {
      schema: REPLAYS_SCHEMA,
      updatedAt: new Date(nowMs).toISOString(),
      items: filtered.slice(0, MAX_REPLAY_INDEX_ENTRIES),
    };
    await store.put(REPLAY_INDEX_KV_KEY, JSON.stringify(nextIndex));

    if (TIME_TRIAL_BOARD_IDS.has(board) && publishedMeta.submissionId) {
      const lbKey = leaderboardStorageKey(seasonPhase, board, board === "single_tt" ? trackId : null);
      const lbDoc = await kvReadJson(store, lbKey);
      if (lbDoc && Array.isArray(lbDoc.entries)) {
        let touched = false;
        for (const entry of lbDoc.entries) {
          if (entry && entry.submissionId === publishedMeta.submissionId && !entry.replayId) {
            entry.replayId = replayId;
            entry.hasKsv = Boolean(publishedMeta.ksvAsset || publishedMeta.externalKsvUrl);
            touched = true;
          }
        }
        if (touched) {
          await store.put(lbKey, JSON.stringify(lbDoc));
        }
      }
    }

    return jsonResponse({
      ok: true,
      replayId,
      status: "ready",
      replay: publicView,
      totalPublished: nextIndex.items.length,
    });
  }

  // 14a. Public Read-Only — List published official Time Trial replay videos (`#/replays`)
  if (req.method === "GET" && pathname === "/v1/replays") {
    if (!store) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        updatedAt: null,
        total: 0,
        limit: 24,
        offset: 0,
        items: [],
        facets: { boards: [], tracks: [], engines: [] },
      });
    }
    const indexDoc = await loadReplayIndex(store);
    const allItems = Array.isArray(indexDoc.items) ? indexDoc.items : [];

    const boardQ = normalizeBoardId(url.searchParams.get("board") || "");
    const trackQ = String(url.searchParams.get("track") || "").trim();
    const engineQ = String(url.searchParams.get("engine") || "").trim();
    const tagQ = String(url.searchParams.get("tag") || "").trim().toUpperCase();
    const teamQ = String(url.searchParams.get("team") || "").trim().toLowerCase();
    const sortQ = String(url.searchParams.get("sort") || "newest").trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(url.searchParams.get("limit")) || 24)));
    const offset = Math.max(0, Math.trunc(Number(url.searchParams.get("offset")) || 0));

    let matched = allItems.filter((it) => {
      if (!it || !it.replayId) return false;
      if (boardQ && it.board !== boardQ) return false;
      if (trackQ && it.trackId !== trackQ) return false;
      if (engineQ && it.engineId !== engineQ) return false;
      if ((tagQ === "AI" || tagQ === "TAS") && String(it.tasTag || "AI").toUpperCase() !== tagQ) return false;
      if (teamQ && String(it.team || "").toLowerCase() !== teamQ) return false;
      return true;
    });

    if (sortQ === "fastest") {
      matched = matched.slice().sort((a, b) => {
        const ta = Number.isFinite(Number(a.finishTimeMs)) ? Number(a.finishTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.finishTimeMs)) ? Number(b.finishTimeMs) : Infinity;
        return ta - tb;
      });
    }

    const facets = {
      boards: [...new Set(allItems.map((it) => it && it.board).filter(Boolean))],
      tracks: [...new Set(allItems.map((it) => it && it.trackId).filter(Boolean))],
      engines: [...new Set(allItems.map((it) => it && it.engineId).filter(Boolean))],
    };

    return jsonResponse({
      ok: true,
      schema: REPLAYS_SCHEMA,
      updatedAt: indexDoc.updatedAt,
      total: matched.length,
      limit,
      offset,
      items: matched.slice(offset, offset + limit).map((it) => buildPublicReplayView(it, env)),
      facets,
    });
  }

  // 14b. Public Read-Only — Serve published replay media binary (GET & HEAD, zero-RAM R2 streaming + Range 206)
  const replayAssetGetMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/(video|video_chase|poster|poster\.webp|ksvx|ksv)$/);
  if ((req.method === "GET" || req.method === "HEAD") && replayAssetGetMatch) {
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayAssetGetMatch[1]));
    const kind = replayAssetGetMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = await kvReadJson(store, `replay_meta:${replayId}`);
    const isRawReplayKind = kind === "ksvx" || kind === "ksv";
    const assetReadable =
      rmeta &&
      (rmeta.status === "ready" || (isRawReplayKind && rmeta.status === "staged"));
    if (!assetReadable) {
      return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Published replay not found" }, 404);
    }

    const assetMap = {
      video: {
        asset: rmeta.videoAsset,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: true,
      },
      video_chase: {
        asset: rmeta.videoChaseAsset,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: true,
      },
      poster: {
        asset: rmeta.posterAsset,
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      "poster.webp": {
        asset: rmeta.posterWebpAsset,
        headers: {
          "Content-Type": "image/webp",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      ksvx: {
        asset: rmeta.ksvxAsset,
        headers: {
          "Content-Type": "application/vnd.rekart.ksvx+json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${replayId}.ksvx"`,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      ksv: {
        asset: rmeta.ksvAsset,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${replayId}.ksv"`,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
    };

    const spec = assetMap[kind];
    if (!spec || !spec.asset) {
      return jsonResponse({ ok: false, code: "REPLAY_ASSET_NOT_FOUND", error: `Asset "${kind}" not available` }, 404);
    }
    const extraHeaders = { ...spec.headers };
    if (kind === "ksvx" && spec.asset.gzipped) {
      extraHeaders["Content-Encoding"] = "gzip";
    }
    if (spec.asset.storageBackend === "media_r2") {
      const streamed = await buildStreamingR2MediaResponse(req, mediaR2, spec.asset.r2Key, extraHeaders, {
        ranged: spec.ranged,
      });
      if (!streamed) {
        return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: `Asset "${kind}" blob missing` }, 404);
      }
      return streamed;
    }
    const bytes = await getPublicReplayBlob(mediaR2, store, spec.asset);
    if (!bytes) {
      return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: `Asset "${kind}" blob missing` }, 404);
    }
    if (spec.ranged) {
      return buildRangedBinaryResponse(req, bytes, extraHeaders);
    }
    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: corsHeaders({
          ...extraHeaders,
          "Content-Length": String(bytes.byteLength),
        }),
      });
    }
    return new Response(bytes, {
      status: 200,
      headers: corsHeaders({
        ...extraHeaders,
        "Content-Length": String(bytes.byteLength),
      }),
    });
  }

  // 14c. Public Read-Only — Fetch single published replay metadata
  const replayDetailMatch = pathname.match(/^\/v1\/replays\/([^/]+)$/);
  if (req.method === "GET" && replayDetailMatch) {
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayDetailMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = await kvReadJson(store, `replay_meta:${replayId}`);
    if (rmeta && rmeta.status === "ready") {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "ready",
        replay: buildPublicReplayView(rmeta, env),
      });
    }
    if (rmeta && rmeta.status === "staged" && rmeta.ksvxAsset) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "rendering",
        replay: {
          ...buildPublicReplayView(rmeta, env),
          status: "rendering",
        },
      });
    }
    return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Published replay not found" }, 404);
  }

  return jsonResponse({ ok: false, error: "Endpoint not found" }, 404);
}

export async function handleArenaScheduledEvent(env = {}, nowMsOverride = null, fetchImplOverride = null) {
  const nowMs = typeof nowMsOverride === "number" ? nowMsOverride : Date.now();
  const fetchImpl = typeof fetchImplOverride === "function" ? fetchImplOverride : fetch;
  const store = env && env.ARENA_STORE ? env.ARENA_STORE : null;
  const seasonPhase = String((env && env.SEASON_PHASE) || "phase0_prep").trim();
  const highlightSummary = await flushHighlightNotifications({
    store,
    env,
    fetchImpl,
    nowMs,
    phase: seasonPhase,
    maxPerRun: 5,
  });
  const dailyDispatches = await dispatchDailyScheduledJobs({
    store,
    env,
    fetchImpl,
    nowMs,
  });
  return {
    ...highlightSummary,
    dailyDispatches,
  };
}

export default {
  async fetch(request, env, ctx) {
    return handleArenaApiRequest(request, env, null, null, ctx);
  },
  async scheduled(_event, env, ctx) {
    const task = handleArenaScheduledEvent(env);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
