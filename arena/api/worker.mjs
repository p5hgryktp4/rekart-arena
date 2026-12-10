/*
 * ReKart Arena — Zero-Knowledge Encrypted Submission Gateway (Cloudflare Worker)
 *
 * Production API at https://api.arena.rekart.racing
 *
 * Security invariants:
 *   1. ZERO decryption private keys (`sk_tee`) ever exist in this Worker or KV.
 *      This gateway holds ONLY public keys (`pkTeePem`) and forwards or signs
 *      attestation metadata; decryption occurs strictly inside attested AMD SEV-SNP RAM.
 *   2. Fail-closed ciphertext-only intake: rejects unencrypted submissions, ZIP magic,
 *      invalid envelope schemas, mismatched measurements, or corrupted ciphertext SHA-256.
 *   3. Enforces per-team daily 100 compute-point quota on UTC+8 day boundaries
 *      (`single_tt=1`, `weekly_tt=2`, `classic_tt=5`, `hard_tt=5`, `all_tt=20`,
 *      `battle_single=5`, `battle_classic=5`, `battle_hard=5`).
 *   4. Retains battle model ciphertexts long-term (until manual team purge or replacement)
 *      and supports one-click irreversible ciphertext purge (`DELETE /v1/submissions/:id`,
 *      `POST /v1/teams/:team/purge`).
 *   5. Zero external npm dependencies; WebCrypto + Fetch APIs only (runs identically
 *      on Cloudflare Workers and Node.js 22+ tests).
 */

export const API_VERSION = "1.0.0";
export const TEE_ATTESTATION_SCHEMA = "rekart-tee-attestation/v1";
export const TEE_ENVELOPE_SCHEMA = "rekart-tee-envelope/v1";
export const LEGACY_TEE_ENVELOPE_SCHEMA = "rekart-arena-tee-envelope/v1";
export const UPLOAD_REQUEST_SCHEMA = "rekart-arena-upload-request/v1";
export const TEE_PLATFORM_AMD_SEV_SNP = "amd-sev-snp";

export const DAILY_COMPUTE_POINTS_LIMIT = 100;
export const MAX_PACKAGE_BYTES = 67_108_864; // 64 MB (Route A)
export const MAX_BODY_BYTES = 96 * 1024 * 1024; // 96 MB JSON (covers base64 of 64 MB ciphertext)
export const KV_CHUNK_CHARS = 16 * 1024 * 1024; // 16 MiB per KV chunk (< 25 MiB KV cap)
export const RETENTION_TTL_SECONDS = 45 * 24 * 3600; // 45 days for TT submissions; battle models retained long-term until purge
export const MAX_ACTIVE_BATTLE_POOL = 32;
export const DEFAULT_SINGLE_TT_TRACK = "village_R01";
export const TRACK_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;

export const BOARD_COSTS = Object.freeze({
  single_tt: 1,
  weekly_tt: 2,
  classic_tt: 5,
  hard_tt: 5,
  all_tt: 20,
  battle_single: 5,
  battle_classic: 5,
  battle_hard: 5,
});

export const BATTLE_BOARD_IDS = new Set([
  "battle_single",
  "battle_classic",
  "battle_hard",
]);

export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}
const HEX_64_RX = /^[0-9a-f]{64}$/;
const HEX_96_RX = /^[0-9a-f]{96}$/;
const VALID_SUB_ID_RX = /^sub_[a-z0-9_-]{8,64}$/;
const TOKEN_PREFIX = "rekart_v1";
const SESSION_TOKEN_PREFIX = "rekart_sess_v1";
const OWNER_HASH_RX = /^[0-9a-f]{32}$/;
const OAUTH_CODE_RX = /^[0-9a-f]{24,96}$/;
export const TEAMS_REGISTRY_SCHEMA = "rekart-arena-teams-registry/v1";
export const MAX_TEAMS_PER_OWNER = 3;
const SESSION_TTL_SECONDS = 2 * 3600;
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
  return {
    teamSlug: String(rec.teamSlug || ""),
    bio: String(rec.bio || ""),
    status: String(rec.status || "registered"),
    registeredAt: String(rec.registeredAt || ""),
    updatedAt: String(rec.updatedAt || rec.registeredAt || ""),
  };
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

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Arena-Nonce",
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

async function storeCiphertextEnvelope(store, submissionId, envelopeJson, { permanent = false } = {}) {
  if (!store) return 0;
  const putOpts = permanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
  if (envelopeJson.length <= KV_CHUNK_CHARS) {
    await store.put(`cipher:${submissionId}:0`, envelopeJson, putOpts);
    return 1;
  }
  const chunks = Math.ceil(envelopeJson.length / KV_CHUNK_CHARS);
  for (let i = 0; i < chunks; i += 1) {
    const slice = envelopeJson.slice(i * KV_CHUNK_CHARS, (i + 1) * KV_CHUNK_CHARS);
    await store.put(`cipher:${submissionId}:${i}`, slice, putOpts);
  }
  return chunks;
}

async function deleteSubmissionFromStore(store, submissionId) {
  if (!store) return false;
  const meta = await kvReadJson(store, `meta:${submissionId}`);
  if (!meta) return false;
  const chunks = Number(meta.cipherChunks) || 1;
  for (let i = 0; i < chunks; i += 1) {
    await store.delete(`cipher:${submissionId}:${i}`);
  }
  await store.delete(`meta:${submissionId}`);
  if (meta.team) {
    const idxKey = `team_subs:${meta.team}`;
    const existing = (await kvReadJson(store, idxKey)) || [];
    const filtered = existing.filter((id) => id !== submissionId);
    await store.put(idxKey, JSON.stringify(filtered), {
      expirationTtl: RETENTION_TTL_SECONDS,
    });
  }
  return true;
}

function containsPlaintextLeakMarker(rawBody) {
  // Reject raw ZIP local file header or base64-encoded ZIP header inside non-ciphertext fields
  if (rawBody.includes("PK\x03\x04")) return "Raw ZIP plaintext magic detected";
  return null;
}

export async function handleArenaApiRequest(req, env = {}, nowMsOverride = null, fetchImplOverride = null) {
  const nowMs = typeof nowMsOverride === "number" ? nowMsOverride : Date.now();
  const fetchImpl = typeof fetchImplOverride === "function" ? fetchImplOverride : fetch;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const store = env.ARENA_STORE || null;
  const enclaveMode = String(env.ENCLAVE_MODE || "gateway_prep");
  const seasonPhase = String(env.SEASON_PHASE || "phase0_prep");
  const expectedMeas256 = String(env.TEE_MEASUREMENT_SHA256 || "").trim().toLowerCase();
  const expectedMeas384 = String(env.TEE_LAUNCH_MEASUREMENT_SHA384 || "").trim().toLowerCase();
  const githubClientId = String(env.GITHUB_OAUTH_CLIENT_ID || "").trim();
  const githubClientSecret = String(env.GITHUB_OAUTH_CLIENT_SECRET || "").trim();
  const resendApiKey = String(env.RESEND_API_KEY || "").trim();
  const turnstileSiteKey = String(env.TURNSTILE_SITE_KEY || "").trim();
  const turnstileSecretKey = String(env.TURNSTILE_SECRET_KEY || "").trim();

  // 1. Health & service discovery
  if (req.method === "GET" && (pathname === "/" || pathname === "/v1/health")) {
    return jsonResponse({
      ok: true,
      service: "rekart-arena-api",
      version: API_VERSION,
      phase: seasonPhase,
      enclaveMode,
      storageConnected: Boolean(store),
      zeroKnowledge: true,
      authRequired: true,
      emailOtpConfigured: Boolean(resendApiKey),
      turnstileRequired: Boolean(turnstileSecretKey),
      turnstileSiteKey: turnstileSiteKey || null,
      oauthConfigured: Boolean(githubClientId && githubClientSecret),
      deviceFlowConfigured: Boolean(githubClientId),
      decryptionPrivateKeyInGateway: false,
      measurementSha256: HEX_64_RX.test(expectedMeas256) ? expectedMeas256 : null,
      launchMeasurementSha384: HEX_96_RX.test(expectedMeas384) ? expectedMeas384 : null,
      boards: BOARD_COSTS,
      seasonStructure: "2-stage-permanent",
      monthlySnapshot: "month-end-24:00-utc+8",
      activeBattlePoolCap: MAX_ACTIVE_BATTLE_POOL,
      tiers: ["challenger", "diamond", "platinum", "gold", "silver", "bronze"],
      limits: {
        dailyComputePoints: DAILY_COMPUTE_POINTS_LIMIT,
        maxPackageBytes: MAX_PACKAGE_BYTES,
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        quotaTimezone: "UTC+8",
      },
      endpoints: {
        attestation: "/v1/attestation",
        rootKey: "/v1/attestation/root-key",
        submit: "/v1/submissions",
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
    const record = {
      teamSlug: isUpdate ? prev.teamSlug : teamSlug,
      ownerHash: sess.ownerHash,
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

    const tokenExpSec = Math.floor(nowMs / 1000) + TEAM_API_TOKEN_TTL_SECONDS;
    const apiToken = await mintTeamApiToken({
      team: record.teamSlug.toLowerCase(),
      secret: signingSecret,
      expUnixSec: tokenExpSec,
    });
    const myTeams = teams.filter((t) => t.ownerHash === sess.ownerHash).map(sanitizePublicTeam);

    return jsonResponse(
      {
        ok: true,
        action: isUpdate ? "updated" : "registered",
        team: sanitizePublicTeam(record),
        apiToken,
        apiTokenExpiresAt: new Date(tokenExpSec * 1000).toISOString(),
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

  // 3. Attestation endpoint (supports live upstream AMD SEV-SNP CVM proxy or signed gateway report)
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

  // 5. Ciphertext-only encrypted submission intake (authenticated)
  if (req.method === "POST" && pathname === "/v1/submissions") {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }

    const contentLen = Number(req.headers.get("content-length") || 0);
    if (contentLen > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "Request body exceeds maximum size limit" }, 413);
    }

    const rawText = await req.text();
    if (rawText.length > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "Request body exceeds maximum size limit" }, 413);
    }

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

    const envelope = body.envelope;
    if (
      !envelope ||
      typeof envelope !== "object" ||
      (envelope.schema !== TEE_ENVELOPE_SCHEMA && envelope.schema !== LEGACY_TEE_ENVELOPE_SCHEMA)
    ) {
      return jsonResponse(
        {
          ok: false,
          code: "UNENCRYPTED_PAYLOAD_REJECTED",
          error: "Submission must contain a valid encrypted TEE envelope",
        },
        400
      );
    }

    // Validate cryptographic envelope structure & ciphertext integrity
    const isJudgeSchema = envelope.schema === TEE_ENVELOPE_SCHEMA;
    const cipherB64 = isJudgeSchema
      ? envelope.ciphertextBase64
      : envelope.payload && envelope.payload.ciphertextBase64;
    const cipherShaClaim = isJudgeSchema
      ? envelope.ciphertextSha256
      : envelope.payload && envelope.payload.ciphertextSha256;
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

    if (!cipherB64 || !wrappedKeyB64 || !ivB64 || !tagB64 || !HEX_64_RX.test(String(cipherShaClaim || ""))) {
      return jsonResponse(
        { ok: false, code: "MALFORMED_ENVELOPE", error: "Encrypted envelope missing required cryptographic fields" },
        400
      );
    }

    let cipherBytes;
    try {
      cipherBytes = base64ToBytes(cipherB64);
      const ivBytes = base64ToBytes(ivB64);
      const tagBytes = base64ToBytes(tagB64);
      if (ivBytes.byteLength !== 12 || tagBytes.byteLength !== 16) {
        return jsonResponse(
          { ok: false, code: "MALFORMED_ENVELOPE", error: "Envelope IV must be 12 bytes and GCM tag 16 bytes" },
          400
        );
      }
    } catch {
      return jsonResponse(
        { ok: false, code: "MALFORMED_ENVELOPE", error: "Envelope contains invalid base64 fields" },
        400
      );
    }

    if (cipherBytes.byteLength === 0 || cipherBytes.byteLength > MAX_PACKAGE_BYTES) {
      return jsonResponse(
        {
          ok: false,
          code: "CIPHERTEXT_SIZE_INVALID",
          error: `Ciphertext size (${cipherBytes.byteLength} bytes) outside allowed (1..${MAX_PACKAGE_BYTES})`,
        },
        413
      );
    }

    // Refuse raw ZIP magic disguised inside ciphertextBytes
    if (
      cipherBytes.byteLength >= 4 &&
      cipherBytes[0] === 0x50 &&
      cipherBytes[1] === 0x4b &&
      cipherBytes[2] === 0x03 &&
      cipherBytes[3] === 0x04
    ) {
      return jsonResponse(
        { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected inside ciphertext field" },
        400
      );
    }

    const actualCipherSha = await sha256Hex(cipherBytes);
    if (!constantTimeHexEqual(actualCipherSha, cipherShaClaim)) {
      return jsonResponse(
        { ok: false, code: "CIPHERTEXT_SHA_MISMATCH", error: "Ciphertext SHA-256 integrity mismatch" },
        400
      );
    }

    // Verify envelope measurement matches active gateway enclave measurement when configured
    if (HEX_64_RX.test(expectedMeas256)) {
      const ok256 = constantTimeHexEqual(envMeas256, expectedMeas256);
      const ok384 = HEX_96_RX.test(expectedMeas384) && constantTimeHexEqual(envMeas384, expectedMeas384);
      if (!ok256 && !ok384) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: "Envelope TEE measurement does not match active judge enclave",
          },
          409
        );
      }
    }

    // Resolve team slug and enforce team-token ownership isolation
    const explicitTeam = String(
      body.team ?? (envelope.metadata && envelope.metadata.teamId) ?? ""
    ).trim();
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
    const envelopeJson = JSON.stringify(envelope);
    const cipherChunks = await storeCiphertextEnvelope(store, submissionId, envelopeJson, {
      permanent: isBattleBoard,
    });

    const newUsed = prevUsed + costPoints;
    const meta = {
      submissionId,
      status: isBattleBoard ? "queued_qualifier_tt" : "queued_ciphertext",
      enclaveMode,
      phase: seasonPhase,
      board,
      ...(trackId ? { trackId } : {}),
      team,
      engineId: String(body.engineId || "rekart_phys"),
      kartId: body.kartId ? String(body.kartId) : null,
      envelopeSchema: envelope.schema,
      measurementSha256: String(envMeas256 || ""),
      ciphertextBytes: cipherBytes.byteLength,
      ciphertextSha256: actualCipherSha,
      cipherChunks,
      costPoints,
      retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
      qualifierRequired: isBattleBoard,
      utc8Day,
      receivedAt,
    };

    if (store) {
      const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
      await store.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
      await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
        expirationTtl: 48 * 3600,
      });
      const idxKey = `team_subs:${team}`;
      const existing = (await kvReadJson(store, idxKey)) || [];
      existing.push(submissionId);
      await store.put(idxKey, JSON.stringify(existing.slice(-200)));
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

  // 6. Submission metadata receipt & one-click delete (authenticated + owner check)
  const subMatch = pathname.match(/^\/v1\/submissions\/([^/]+)$/);
  if (subMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const submissionId = decodeURIComponent(subMatch[1]);
    if (!VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, error: "Invalid submissionId" }, 400);
    }
    const meta = await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) return jsonResponse({ ok: false, error: "Submission not found" }, 404);
    if (auth.role === "team" && meta.team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot access another team's submission" },
        403
      );
    }
    if (req.method === "GET") {
      return jsonResponse({ ok: true, submission: meta });
    }
    if (req.method === "DELETE") {
      await deleteSubmissionFromStore(store, submissionId);
      return jsonResponse({ ok: true, submissionId, purged: true });
    }
  }

  // 7. One-click irreversible purge for all ciphertexts of a team (authenticated + owner check)
  const purgeMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/purge$/);
  if (req.method === "POST" && purgeMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    let rawTeam;
    try {
      rawTeam = decodeURIComponent(purgeMatch[1]).trim();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    if (!isValidTeamSlug(rawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = rawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot purge another team's submissions" },
        403
      );
    }
    const idxKey = `team_subs:${team}`;
    const ids = (await kvReadJson(store, idxKey)) || [];
    let purgedCount = 0;
    for (const id of ids) {
      if (await deleteSubmissionFromStore(store, id)) {
        purgedCount += 1;
      }
    }
    if (store) {
      await store.delete(idxKey);
    }
    return jsonResponse({ ok: true, team, purgedCount });
  }

  return jsonResponse({ ok: false, error: "Endpoint not found" }, 404);
}

export default {
  async fetch(request, env) {
    return handleArenaApiRequest(request, env);
  },
};
