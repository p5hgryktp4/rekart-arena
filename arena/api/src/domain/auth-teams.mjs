import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../../../WebClient/public/play/arena-appearance.js";
import {
  DEFAULT_EMAIL_FROM,
  DISPOSABLE_EMAIL_DOMAINS,
  HEX_64_RX,
  MAX_TEAMS_PER_OWNER,
  OWNER_HASH_RX,
  SESSION_TOKEN_PREFIX,
  TEAMS_REGISTRY_KV_KEY,
  TEAMS_REGISTRY_SCHEMA,
  TOKEN_PREFIX,
  VALID_HUMAN_SKILL_SET,
  isValidTeamSlug,
} from "../config/constants.mjs";
import {
  constantTimeHexEqual,
  constantTimeStrEqual,
  hmacSha256Hex,
} from "../lib/crypto.mjs";
import { kvReadJson } from "../lib/http.mjs";
import {
  listOwnedTeamsD1,
  resolveTeamProfileSnapshotD1,
} from "../storage/d1-queries.mjs";
import { getPrimaryD1 } from "../storage/d1-repository.mjs";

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

export async function authenticateSessionRequest(req, env, nowMs) {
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

export async function computeAnonymousOwnerHash(githubUserId, env) {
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

export const EMAIL_LOCAL_RX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
export const EMAIL_DOMAIN_RX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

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

export async function computeAnonymousEmailOwnerHash(canonicalEmail, env) {
  const pepper = String(env.OWNER_HASH_PEPPER || env.API_TOKEN_SIGNING_SECRET || "").trim();
  if (!pepper) {
    throw new Error("Missing OWNER_HASH_PEPPER / API_TOKEN_SIGNING_SECRET");
  }
  const digest = await hmacSha256Hex(pepper, `rekart-arena-email-owner/v1:${canonicalEmail}`);
  return digest.slice(0, 32);
}

export async function computeEmailOtpStorageKey(canonicalEmail, env) {
  const pepper = String(env.OWNER_HASH_PEPPER || env.API_TOKEN_SIGNING_SECRET || "").trim();
  const digest = await hmacSha256Hex(pepper, `rekart-arena-email-otp-key/v1:${canonicalEmail}`);
  return digest.slice(0, 32);
}

export function generateSixDigitOtp() {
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

export function extractClientIp(req) {
  const cfIp = String(req.headers.get("CF-Connecting-IP") || "").trim();
  if (cfIp) return cfIp;
  const xff = String(req.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
  return xff || "unknown";
}

export async function verifyTurnstileToken({ token, remoteIp, secretKey, fetchImpl }) {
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

export function buildOtpEmailContent(code, rawLocale) {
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
    subject: `睿卡公开赛（ReKart Arena）报名验证码：${code}`,
    text: [
      `你的睿卡公开赛（ReKart Arena）报名验证码为：${code}`,
      "",
      "验证码 10 分钟内单次有效。",
      "隐私说明：你的邮箱地址绝不会保存或公开展示在官网上。",
      "如非本人操作，请忽略此邮件。",
    ].join("\n"),
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#050914;"><h2 style="margin:0 0 12px;font-size:20px;">睿卡公开赛 · 报名验证码</h2><p style="margin:0 0 16px;color:#2d3952;line-height:1.6;">输入下方 6 位验证码即可完成匿名报名：</p><div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:800;letter-spacing:8px;padding:16px 20px;background:#f6f8fc;border:1px solid #d5deee;border-radius:8px;text-align:center;color:#0044ff;">${code}</div><p style="margin:16px 0 0;font-size:13px;color:#647494;line-height:1.6;">10 分钟内单次有效。你的邮箱地址绝不会保存或展示在网站中。</p></div>`,
  };
}

export async function sendOtpViaResend({ deliverEmail, code, locale, env, fetchImpl }) {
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

export function resolveAllowedReturnUrl(rawReturnTo, env) {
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

export function buildPortalCallbackRedirect(returnUrl, queryParamName, queryParamValue) {
  const target = new URL(returnUrl.toString());
  const hash = target.hash || "#/leaderboard";
  target.hash = "";
  target.searchParams.delete("auth_code");
  target.searchParams.delete("auth_error");
  target.searchParams.set(queryParamName, queryParamValue);
  return `${target.toString()}${hash}`;
}

export async function fetchGitHubOwnerHash(accessToken, env, fetchImpl) {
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

export function sanitizePublicTeam(rec) {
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

export async function loadTeamsRegistryKv(store, nowMs) {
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

export async function saveTeamsRegistryKv(store, registry) {
  if (!store) return;
  await store.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(registry));
}

export async function authenticateBearerRequest(req, env, nowMs) {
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

export async function authenticateBearerOrSessionRequest(req, env, store, nowMs) {
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (match && match[1].startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) return sess;
    const primaryDb = getPrimaryD1(env);
    if (primaryDb) {
      const ownedRows = await listOwnedTeamsD1(primaryDb, sess.ownerHash);
      const ownedTeams = new Set(ownedRows.map((t) => String(t.teamSlug || "").toLowerCase()).filter(Boolean));
      return { ok: true, role: "session", team: null, ownerHash: sess.ownerHash, ownedTeams };
    }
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

export function isAuthorizedForTeam(auth, targetTeam) {
  const cleanTeam = String(targetTeam || "").trim().toLowerCase();
  if (!auth || !auth.ok || !cleanTeam) return false;
  if (auth.role === "admin") return true;
  if (auth.role === "team") return auth.team === cleanTeam;
  if (auth.role === "session") return Boolean(auth.ownedTeams && auth.ownedTeams.has(cleanTeam));
  return false;
}

export function authenticateJudgeRunnerRequest(req, env) {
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

export function authenticateConfidentialJudgeRequest(req, env) {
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

export function authenticateReplayPublisherRequest(req, env) {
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

export function authenticateAdminOrJudgeRequest(req, env) {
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

export async function resolveTeamProfileSnapshot(store, teamLower, nowMs, env = null) {
  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    try {
      return await resolveTeamProfileSnapshotD1(primaryDb, teamLower);
    } catch {
      return { teamDisplay: teamLower, preferredDriverId: null, preferredColorId: null };
    }
  }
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

export async function resolveTeamDisplaySlug(store, teamLower, nowMs, env = null) {
  const snap = await resolveTeamProfileSnapshot(store, teamLower, nowMs, env);
  return snap.teamDisplay;
}

export function parseSubmissionAppearancePreferences(body) {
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

export async function resolveOptionalLeaderboardOwnedTeams(req, env, store, nowMs) {
  const authHeader = String(req.headers.get("Authorization") || "").trim();
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1];

  if (token.startsWith(`${SESSION_TOKEN_PREFIX}.`)) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) return null;
    const primaryDb = getPrimaryD1(env);
    if (primaryDb) {
      const ownedRows = await listOwnedTeamsD1(primaryDb, sess.ownerHash);
      const owned = new Set(ownedRows.map((t) => String(t.teamSlug || "").toLowerCase()).filter(Boolean));
      return owned.size > 0 ? owned : null;
    }
    if (!store) return null;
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
