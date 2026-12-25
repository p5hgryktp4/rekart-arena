/**
 * ReKart Arena Portal — Runtime Site, API & Repository URL Configuration.
 *
 * Pure ES module (works in Browser and Node with zero dependencies).
 * Overridable via env (`REKART_ARENA_GITHUB_URL`, `REKART_ARENA_SITE_URL`,
 * `REKART_ARENA_DISCORD_URL`, `REKART_ARENA_QQ_GROUP`, `REKART_ARENA_QQ_GROUP_URL`,
 * `REKART_ARENA_API_URL`, `REKART_ARENA_VIDEO_URL`)
 * or `serve-portal.mjs` CLI flags.
 */

export const DEFAULT_GITHUB_URL = "https://github.com/p5hgryktp4/rekart-arena";
export const DEFAULT_SITE_URL = "https://arena.rekart.racing";
export const DEFAULT_DISCORD_URL = "https://discord.gg/drfAbpUkv2";
export const DEFAULT_DISCORD_RECORDS_URL =
  "https://discord.com/channels/1580129799123370006/1581525307037450251";
export const DEFAULT_QQ_GROUP = "";
export const DEFAULT_QQ_GROUP_URL = "";
export const DEFAULT_API_URL = "https://api.arena.rekart.racing";
export const DEFAULT_OFFICIAL_GAME_URL = "https://popkart.tiancity.com";
export const DEFAULT_CLIENT_ARCHIVE_URL = "https://github.com/brownsugar/popkart-client-archive";
export const DEFAULT_TURNSTILE_SITE_KEY = "";
export const DEFAULT_VIDEO_URL = "";
export const DEFAULT_INTRO_MEDIA_BASE_URL = "";

function normalizeBaseUrl(raw, fallback) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || fallback;
}

function normalizeSafeMediaBaseUrl(raw, fallback) {
  const cleaned = String(raw ?? fallback ?? "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    if (parsed.username || parsed.password) return "";
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
    }
  } catch {
    return "";
  }
  return "";
}

function normalizeQqGroup(raw, fallback) {
  const cleaned = String(raw ?? fallback ?? "").trim();
  return /^\d{5,15}$/.test(cleaned) ? cleaned : "";
}

function normalizeSafeHttpsUrl(raw, fallback) {
  const cleaned = String(raw ?? fallback ?? "").trim();
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

export function resolveSiteConfig(env) {
  const source =
    env && typeof env === "object"
      ? env
      : typeof globalThis !== "undefined" && globalThis.process && globalThis.process.env
        ? globalThis.process.env
        : {};

  const githubUrl = normalizeBaseUrl(
    source.REKART_ARENA_GITHUB_URL ?? source.githubUrl,
    DEFAULT_GITHUB_URL
  );
  const siteUrl = normalizeBaseUrl(
    source.REKART_ARENA_SITE_URL ?? source.siteUrl,
    DEFAULT_SITE_URL
  );
  const discordUrl = normalizeBaseUrl(
    source.REKART_ARENA_DISCORD_URL ?? source.discordUrl,
    DEFAULT_DISCORD_URL
  );
  const discordRecordsUrl = normalizeSafeHttpsUrl(
    source.REKART_ARENA_DISCORD_RECORDS_URL ?? source.discordRecordsUrl,
    DEFAULT_DISCORD_RECORDS_URL
  );
  const qqGroup = normalizeQqGroup(
    source.REKART_ARENA_QQ_GROUP ?? source.qqGroup,
    DEFAULT_QQ_GROUP
  );
  const qqGroupUrl = normalizeSafeHttpsUrl(
    source.REKART_ARENA_QQ_GROUP_URL ?? source.qqGroupUrl,
    DEFAULT_QQ_GROUP_URL
  );
  const apiUrl = normalizeBaseUrl(
    source.REKART_ARENA_API_URL ?? source.apiUrl,
    DEFAULT_API_URL
  );
  const officialGameUrl = normalizeBaseUrl(
    source.REKART_ARENA_OFFICIAL_GAME_URL ?? source.officialGameUrl,
    DEFAULT_OFFICIAL_GAME_URL
  );
  const clientArchiveUrl = normalizeBaseUrl(
    source.REKART_ARENA_CLIENT_ARCHIVE_URL ?? source.clientArchiveUrl,
    DEFAULT_CLIENT_ARCHIVE_URL
  );
  const turnstileSiteKey = String(
    source.REKART_ARENA_TURNSTILE_SITE_KEY ?? source.turnstileSiteKey ?? DEFAULT_TURNSTILE_SITE_KEY
  ).trim();
  const videoWatchUrl = String(
    source.REKART_ARENA_VIDEO_URL ?? source.videoWatchUrl ?? DEFAULT_VIDEO_URL
  ).trim();
  const introMediaBaseUrl = normalizeSafeMediaBaseUrl(
    source.REKART_ARENA_INTRO_MEDIA_BASE_URL ?? source.introMediaBaseUrl,
    DEFAULT_INTRO_MEDIA_BASE_URL
  );

  return Object.freeze({
    githubUrl,
    siteUrl,
    discordUrl,
    discordRecordsUrl,
    qqGroup,
    qqGroupUrl,
    apiUrl,
    officialGameUrl,
    clientArchiveUrl,
    turnstileSiteKey,
    videoWatchUrl,
    introMediaBaseUrl,
    issuesUrl: `${githubUrl}/issues`,
    newIssueUrl: `${githubUrl}/issues/new`,
    discussionsUrl: `${githubUrl}/discussions`,
    githubOAuthStartUrl(returnTo) {
      const target = String(returnTo || `${siteUrl}/#/leaderboard`);
      return `${apiUrl}/v1/auth/github/start?return_to=${encodeURIComponent(target)}`;
    },
    repoBlob(relPath) {
      const clean = String(relPath || "").replace(/^\/+/, "");
      return `${githubUrl}/blob/main/${clean}`;
    },
    repoTree(relPath) {
      const clean = String(relPath || "").replace(/^\/+/, "");
      return `${githubUrl}/tree/main/${clean}`;
    },
  });
}

export const SITE_CONFIG = resolveSiteConfig();
