#!/usr/bin/env node
/**
 * Zero-dependency Node HTTP preview server & static-bundle exporter
 * for ReKart Arena Portal (`arena/portal/`).
 *
 * Serves ONLY the clean static portal assets (`index.html`, `styles.css`,
 * `app.js`, `portal-data.js`, `site-config.js`) with zero external or vendor mounts.
 * Supports env-injected URLs (`REKART_ARENA_GITHUB_URL`, `REKART_ARENA_SITE_URL`,
 * `REKART_ARENA_DISCORD_URL`) and CLI overrides (`--github-url`, `--site-url`, `--discord-url`).
 *
 * Usage:
 *   node arena/portal/serve-portal.mjs [--port 4173] [--host 127.0.0.1] [--github-url <url>] [--site-url <url>] [--discord-url <url>]
 *   node arena/portal/serve-portal.mjs --export-static /path/to/dist [--github-url <url>] [--site-url <url>] [--discord-url <url>]
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSiteConfig } from "./site-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORTAL_ROOT = __dirname;
const REGISTRY_TEAMS_PATH = path.resolve(PORTAL_ROOT, "..", "registry", "teams.json");
const REGISTRY_WEEKLY_TRACKS_PATH = path.resolve(PORTAL_ROOT, "..", "registry", "weekly-tracks.json");
const BYOA_TRACK_POOLS_PATH = path.resolve(PORTAL_ROOT, "..", "byoa", "track-pools.json");
const KSVX_CODEC_PATH = path.resolve(PORTAL_ROOT, "..", "..", "WebClient", "public", "play", "ksvx-codec.js");

export const PORTAL_STATIC_FILES = Object.freeze([
  "index.html",
  "styles.css",
  "app.js",
  "driving-demo-3d.js",
  "engine-releases.json",
  "gpu-releases.json",
  "hls-player.js",
  "hls.min.js",
  "i18n.js",
  "kart-names.json",
  "ksvx-codec.js",
  "portal-data.js",
  "site-config.js",
  "teams.json",
  "track-pools.json",
  "weekly-tracks.json",
]);

const STATIC_ALLOWLIST = new Map(
  PORTAL_STATIC_FILES.map((name) => [`/${name}`, name])
);
STATIC_ALLOWLIST.set("/", "index.html");

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
});

const MEDIA_ALLOWLIST = new Map([
  ["/media/arena-intro-zh.mp4", "arena-intro-zh.mp4"],
  ["/media/arena-intro-zh-poster.jpg", "arena-intro-zh-poster.jpg"],
  ["/media/arena-intro-en.mp4", "arena-intro-en.mp4"],
  ["/media/arena-intro-en-poster.jpg", "arena-intro-en-poster.jpg"],
  ["/media/arena-intro-ko.mp4", "arena-intro-ko.mp4"],
  ["/media/arena-intro-ko-poster.jpg", "arena-intro-ko-poster.jpg"],
]);

function sanitizePublicTeamsRegistry(doc) {
  const srcTeams = doc && Array.isArray(doc.teams) ? doc.teams : [];
  return {
    schema: (doc && doc.schema) || "rekart-arena-teams-registry/v1",
    updatedAt: (doc && doc.updatedAt) || new Date().toISOString(),
    rules: (doc && doc.rules) || { uniqueTeamSlug: true },
    // Strip all GitHub user identifiers / hashes so public web JSON never leaks usernames.
    teams: srcTeams.map((t) => ({
      teamSlug: String((t && t.teamSlug) || ""),
      bio: String((t && t.bio) || ""),
      status: String((t && t.status) || "registered"),
      registeredAt: String((t && t.registeredAt) || ""),
    })),
  };
}

function readTeamsRegistryJson() {
  try {
    if (fs.existsSync(REGISTRY_TEAMS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(REGISTRY_TEAMS_PATH, "utf8"));
      return JSON.stringify(sanitizePublicTeamsRegistry(parsed), null, 2) + "\n";
    }
  } catch {
    // Fall through to empty registry JSON
  }
  return JSON.stringify(sanitizePublicTeamsRegistry(null), null, 2) + "\n";
}

function readPublicJsonFile(filePath, fallbackObj) {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8");
    }
  } catch {
    // Fall through to fallback
  }
  return JSON.stringify(fallbackObj, null, 2) + "\n";
}

function readTrackPoolsJson() {
  return readPublicJsonFile(BYOA_TRACK_POOLS_PATH, {
    schema: "rekart-arena-track-pools/v1",
    themes: {},
    classicRandomPool: { tracks: [], details: [] },
    hardRandomPool: { tracks: [], details: [] },
    popularPool: { tracks: [], details: [] },
    allNormalRaceTracks: { count: 0, tracks: [], details: [] },
  });
}

function readWeeklyTracksJson() {
  return readPublicJsonFile(REGISTRY_WEEKLY_TRACKS_PATH, {
    schema: "rekart-arena-weekly-tracks/v1",
    tracksPerWeek: 3,
    computePoints: 2,
    currentWeek: null,
    history: [],
  });
}

function escAttr(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function resolvePortalConfig(options = {}) {
  const baseEnv = options.env && typeof options.env === "object" ? options.env : process.env;
  const merged = { ...baseEnv };
  if (options.githubUrl) merged.REKART_ARENA_GITHUB_URL = options.githubUrl;
  if (options.siteUrl) merged.REKART_ARENA_SITE_URL = options.siteUrl;
  if (options.discordUrl) merged.REKART_ARENA_DISCORD_URL = options.discordUrl;
  if (options.discordRecordsUrl) merged.REKART_ARENA_DISCORD_RECORDS_URL = options.discordRecordsUrl;
  if (options.qqGroup !== undefined && options.qqGroup !== "") {
    merged.REKART_ARENA_QQ_GROUP = options.qqGroup;
  }
  if (options.qqGroupUrl !== undefined && options.qqGroupUrl !== "") {
    merged.REKART_ARENA_QQ_GROUP_URL = options.qqGroupUrl;
  }
  if (options.apiUrl) merged.REKART_ARENA_API_URL = options.apiUrl;
  if (options.officialGameUrl) merged.REKART_ARENA_OFFICIAL_GAME_URL = options.officialGameUrl;
  if (options.clientArchiveUrl) merged.REKART_ARENA_CLIENT_ARCHIVE_URL = options.clientArchiveUrl;
  if (options.turnstileSiteKey !== undefined && options.turnstileSiteKey !== "") {
    merged.REKART_ARENA_TURNSTILE_SITE_KEY = options.turnstileSiteKey;
  }
  if (options.videoWatchUrl !== undefined && options.videoWatchUrl !== "") {
    merged.REKART_ARENA_VIDEO_URL = options.videoWatchUrl;
  }
  if (options.introMediaBaseUrl !== undefined && options.introMediaBaseUrl !== "") {
    merged.REKART_ARENA_INTRO_MEDIA_BASE_URL = options.introMediaBaseUrl;
  }
  return resolveSiteConfig(merged);
}

function resolveMediaDir(options = {}) {
  const baseEnv = options.env && typeof options.env === "object" ? options.env : process.env;
  const raw = String(options.mediaDir || baseEnv.REKART_ARENA_MEDIA_DIR || "").trim();
  return raw ? path.resolve(raw) : "";
}

export function renderIndexHtml(rawHtml, siteConfig) {
  const canonicalTag = `<link rel="canonical" href="${escAttr(siteConfig.siteUrl)}/" />`;
  const canonicalRx = /<link\s+rel=["']canonical["'][^>]*\/?>/i;
  if (canonicalRx.test(rawHtml)) {
    return rawHtml.replace(canonicalRx, canonicalTag);
  }
  if (rawHtml.includes("</head>")) {
    return rawHtml.replace("</head>", `  ${canonicalTag}\n</head>`);
  }
  return `${rawHtml}\n${canonicalTag}\n`;
}

export function renderSiteConfigModule(siteConfig) {
  const githubLiteral = JSON.stringify(siteConfig.githubUrl);
  const siteLiteral = JSON.stringify(siteConfig.siteUrl);
  const discordLiteral = JSON.stringify(siteConfig.discordUrl);
  const discordRecordsLiteral = JSON.stringify(siteConfig.discordRecordsUrl || "");
  const qqGroupLiteral = JSON.stringify(siteConfig.qqGroup || "");
  const qqGroupUrlLiteral = JSON.stringify(siteConfig.qqGroupUrl || "");
  const apiLiteral = JSON.stringify(siteConfig.apiUrl);
  const officialGameLiteral = JSON.stringify(siteConfig.officialGameUrl);
  const clientArchiveLiteral = JSON.stringify(siteConfig.clientArchiveUrl);
  const turnstileLiteral = JSON.stringify(siteConfig.turnstileSiteKey || "");
  const videoLiteral = JSON.stringify(siteConfig.videoWatchUrl || "");
  const introMediaBaseLiteral = JSON.stringify(siteConfig.introMediaBaseUrl || "");
  return `/**
 * ReKart Arena Portal — Runtime Site, API & Repository URL Configuration.
 *
 * Pure ES module (works in Browser and Node with zero dependencies).
 * Overridable via env (\`REKART_ARENA_GITHUB_URL\`, \`REKART_ARENA_SITE_URL\`, \`REKART_ARENA_DISCORD_URL\`, \`REKART_ARENA_QQ_GROUP\`, \`REKART_ARENA_QQ_GROUP_URL\`, \`REKART_ARENA_API_URL\`, \`REKART_ARENA_OFFICIAL_GAME_URL\`, \`REKART_ARENA_TURNSTILE_SITE_KEY\`, \`REKART_ARENA_VIDEO_URL\`, \`REKART_ARENA_INTRO_MEDIA_BASE_URL\`)
 * or \`serve-portal.mjs\` CLI flags (\`--github-url\`, \`--site-url\`, \`--discord-url\`, \`--qq-group\`, \`--qq-group-url\`, \`--api-url\`, \`--official-game-url\`, \`--turnstile-site-key\`, \`--video-url\`, \`--intro-media-base-url\`).
 */

export const DEFAULT_GITHUB_URL = ${githubLiteral};
export const DEFAULT_SITE_URL = ${siteLiteral};
export const DEFAULT_DISCORD_URL = ${discordLiteral};
export const DEFAULT_DISCORD_RECORDS_URL = ${discordRecordsLiteral};
export const DEFAULT_QQ_GROUP = ${qqGroupLiteral};
export const DEFAULT_QQ_GROUP_URL = ${qqGroupUrlLiteral};
export const DEFAULT_API_URL = ${apiLiteral};
export const DEFAULT_OFFICIAL_GAME_URL = ${officialGameLiteral};
export const DEFAULT_CLIENT_ARCHIVE_URL = ${clientArchiveLiteral};
export const DEFAULT_TURNSTILE_SITE_KEY = ${turnstileLiteral};
export const DEFAULT_VIDEO_URL = ${videoLiteral};
export const DEFAULT_INTRO_MEDIA_BASE_URL = ${introMediaBaseLiteral};

function normalizeBaseUrl(raw, fallback) {
  const cleaned = String(raw || "").trim().replace(/\\/+$/, "");
  return cleaned || fallback;
}

function normalizeSafeMediaBaseUrl(raw, fallback) {
  const cleaned = String(raw ?? fallback ?? "").trim().replace(/\\/+$/, "");
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    if (parsed.username || parsed.password) return "";
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
      return \`\${parsed.origin}\${parsed.pathname}\`.replace(/\\/+$/, "");
    }
  } catch {
    return "";
  }
  return "";
}

function normalizeQqGroup(raw, fallback) {
  const cleaned = String(raw ?? fallback ?? "").trim();
  return /^\\d{5,15}$/.test(cleaned) ? cleaned : "";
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
    issuesUrl: \`\${githubUrl}/issues\`,
    newIssueUrl: \`\${githubUrl}/issues/new\`,
    discussionsUrl: \`\${githubUrl}/discussions\`,
    githubOAuthStartUrl(returnTo) {
      const target = String(returnTo || \`\${siteUrl}/#/leaderboard\`);
      return \`\${apiUrl}/v1/auth/github/start?return_to=\${encodeURIComponent(target)}\`;
    },
    repoBlob(relPath) {
      const clean = String(relPath || "").replace(/^\\/+/, "");
      return \`\${githubUrl}/blob/main/\${clean}\`;
    },
    repoTree(relPath) {
      const clean = String(relPath || "").replace(/^\\/+/, "");
      return \`\${githubUrl}/tree/main/\${clean}\`;
    },
  });
}

export const SITE_CONFIG = resolveSiteConfig();
`;
}

function resolveStaticEntry(pathname) {
  let cleanPath;
  try {
    cleanPath = decodeURIComponent(pathname || "/");
  } catch {
    return { status: 400, name: null };
  }
  if (cleanPath.includes("..") || cleanPath.includes("\\")) {
    return { status: 403, name: null };
  }
  const normalized = cleanPath === "" ? "/" : cleanPath;
  const mediaName = MEDIA_ALLOWLIST.get(normalized);
  if (mediaName) {
    return { status: 200, name: mediaName, isMedia: true };
  }
  const name = STATIC_ALLOWLIST.get(normalized);
  if (!name) {
    return { status: 404, name: null, isMedia: false };
  }
  return { status: 200, name, isMedia: false };
}

function sendBuffer(res, method, contentType, bodyBuf) {
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": bodyBuf.byteLength,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(bodyBuf);
}

function pipeFileSafely(filePath, res, streamOpts = undefined) {
  const stream = streamOpts ? fs.createReadStream(filePath, streamOpts) : fs.createReadStream(filePath);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error");
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

/**
 * RFC 9110 §14.1.2 single byte-range parser (handles normal, open-ended, and suffix `-N` ranges).
 * Returns:
 *   - `{ kind: "none" }` when Range header is absent or syntactically ignored
 *   - `{ kind: "unsatisfiable" }` when syntax is valid bytes=... but range is out of bounds (416)
 *   - `{ kind: "range", start, end }` for a valid inclusive [start, end] range (206)
 */
export function parseSingleByteRange(rawHeader, fileSize) {
  const header = String(rawHeader || "").trim();
  if (!header) return { kind: "none" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m) return { kind: "none" };
  const startRaw = m[1];
  const endRaw = m[2];
  if (startRaw === "" && endRaw === "") {
    // Malformed `bytes=-` per RFC 9110 §14.1.2 -> ignore Range and serve 200
    return { kind: "none" };
  }
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    return { kind: "unsatisfiable" };
  }
  if (startRaw === "") {
    // Suffix byte range: `bytes=-N` -> last N bytes of file
    const suffixLen = Number(endRaw);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, fileSize - suffixLen);
    return { kind: "range", start, end: fileSize - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { kind: "unsatisfiable" };
  }
  if (endRaw === "") {
    return { kind: "range", start, end: fileSize - 1 };
  }
  const requestedEnd = Number(endRaw);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "range", start, end: Math.min(fileSize - 1, requestedEnd) };
}

function resolveContainedMediaPath(mediaDir, fileName) {
  if (!mediaDir) return "";
  try {
    const realBase = fs.realpathSync(mediaDir);
    const candidate = path.join(realBase, fileName);
    const realTarget = fs.realpathSync(candidate);
    const rel = path.relative(realBase, realTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
    return realTarget;
  } catch {
    return "";
  }
}

export function createPortalServer(options = {}) {
  const siteConfig = resolvePortalConfig(options);
  const mediaDir = resolveMediaDir(options);

  return http.createServer((req, res) => {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const resolved = resolveStaticEntry(parsedUrl.pathname);
    if (!resolved.name) {
      res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(resolved.status === 403 ? "Forbidden" : "Not Found");
      return;
    }

    if (resolved.isMedia) {
      const mediaPath = resolveContainedMediaPath(mediaDir, resolved.name);
      if (!mediaPath) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      let stat;
      try {
        stat = fs.statSync(mediaPath);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      if (!stat.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const ext = path.extname(mediaPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      const parsedRange = parseSingleByteRange(req.headers.range, stat.size);
      if (parsedRange.kind === "unsatisfiable") {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      if (parsedRange.kind === "range") {
        const { start, end } = parsedRange;
        res.writeHead(206, {
          "Content-Type": contentType,
          "Content-Length": end - start + 1,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        pipeFileSafely(mediaPath, res, { start, end });
        return;
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      pipeFileSafely(mediaPath, res);
      return;
    }

    if (resolved.name === "site-config.js") {
      const jsText = renderSiteConfigModule(siteConfig);
      sendBuffer(res, method, MIME_TYPES[".js"], Buffer.from(jsText, "utf8"));
      return;
    }

    if (resolved.name === "teams.json") {
      const teamsJson = readTeamsRegistryJson();
      sendBuffer(res, method, MIME_TYPES[".json"], Buffer.from(teamsJson, "utf8"));
      return;
    }

    if (resolved.name === "track-pools.json") {
      const poolsJson = readTrackPoolsJson();
      sendBuffer(res, method, MIME_TYPES[".json"], Buffer.from(poolsJson, "utf8"));
      return;
    }

    if (resolved.name === "weekly-tracks.json") {
      const weeklyJson = readWeeklyTracksJson();
      sendBuffer(res, method, MIME_TYPES[".json"], Buffer.from(weeklyJson, "utf8"));
      return;
    }

    if (resolved.name === "ksvx-codec.js") {
      const codecText = fs.readFileSync(KSVX_CODEC_PATH, "utf8");
      sendBuffer(res, method, MIME_TYPES[".js"], Buffer.from(codecText, "utf8"));
      return;
    }

    const filePath = path.join(PORTAL_ROOT, resolved.name);
    if (resolved.name === "index.html") {
      let rawHtml;
      try {
        rawHtml = fs.readFileSync(filePath, "utf8");
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const renderedHtml = renderIndexHtml(rawHtml, siteConfig);
      sendBuffer(res, method, MIME_TYPES[".html"], Buffer.from(renderedHtml, "utf8"));
      return;
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });

    if (method === "HEAD") {
      res.end();
      return;
    }
    pipeFileSafely(filePath, res);
  });
}

/**
 * Export the clean static portal files (with resolved site-config.js and
 * canonical link in index.html) into a standalone directory directly
 * deployable to Cloudflare Pages / GitHub Pages.
 */
export function exportStaticBundle(outDir, options = {}) {
  const siteConfig = resolvePortalConfig(options);
  const destRoot = path.resolve(outDir);
  fs.mkdirSync(destRoot, { recursive: true });
  for (const name of PORTAL_STATIC_FILES) {
    const src = path.join(PORTAL_ROOT, name);
    const dst = path.join(destRoot, name);
    if (name === "site-config.js") {
      fs.writeFileSync(dst, renderSiteConfigModule(siteConfig), "utf8");
    } else if (name === "teams.json") {
      fs.writeFileSync(dst, readTeamsRegistryJson(), "utf8");
    } else if (name === "track-pools.json") {
      fs.writeFileSync(dst, readTrackPoolsJson(), "utf8");
    } else if (name === "weekly-tracks.json") {
      fs.writeFileSync(dst, readWeeklyTracksJson(), "utf8");
    } else if (name === "ksvx-codec.js") {
      fs.copyFileSync(KSVX_CODEC_PATH, dst);
    } else if (name === "index.html") {
      const rawHtml = fs.readFileSync(src, "utf8");
      fs.writeFileSync(dst, renderIndexHtml(rawHtml, siteConfig), "utf8");
    } else {
      fs.copyFileSync(src, dst);
    }
  }
  const mediaDir = resolveMediaDir(options);
  if (mediaDir) {
    const dstMediaDir = path.join(destRoot, "media");
    for (const fileName of MEDIA_ALLOWLIST.values()) {
      const srcMedia = resolveContainedMediaPath(mediaDir, fileName);
      if (srcMedia && fs.statSync(srcMedia).isFile()) {
        fs.mkdirSync(dstMediaDir, { recursive: true });
        fs.copyFileSync(srcMedia, path.join(dstMediaDir, fileName));
      }
    }
  }
  return destRoot;
}

function parseCliArgs(argv) {
  const opts = {
    host: "127.0.0.1",
    port: 4173,
    exportStatic: "",
    githubUrl: "",
    siteUrl: "",
    discordUrl: "",
    discordRecordsUrl: "",
    qqGroup: "",
    qqGroupUrl: "",
    apiUrl: "",
    officialGameUrl: "",
    clientArchiveUrl: "",
    turnstileSiteKey: "",
    videoWatchUrl: "",
    introMediaBaseUrl: "",
    mediaDir: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]) || 4173;
    else if (a === "--host" && argv[i + 1]) opts.host = String(argv[++i]);
    else if (a === "--export-static" && argv[i + 1]) opts.exportStatic = String(argv[++i]);
    else if (a === "--github-url" && argv[i + 1]) opts.githubUrl = String(argv[++i]);
    else if (a.startsWith("--github-url=")) opts.githubUrl = a.slice("--github-url=".length);
    else if (a === "--site-url" && argv[i + 1]) opts.siteUrl = String(argv[++i]);
    else if (a.startsWith("--site-url=")) opts.siteUrl = a.slice("--site-url=".length);
    else if (a === "--discord-url" && argv[i + 1]) opts.discordUrl = String(argv[++i]);
    else if (a.startsWith("--discord-url=")) opts.discordUrl = a.slice("--discord-url=".length);
    else if (a === "--discord-records-url" && argv[i + 1]) opts.discordRecordsUrl = String(argv[++i]);
    else if (a.startsWith("--discord-records-url=")) opts.discordRecordsUrl = a.slice("--discord-records-url=".length);
    else if (a === "--qq-group" && argv[i + 1]) opts.qqGroup = String(argv[++i]);
    else if (a.startsWith("--qq-group=")) opts.qqGroup = a.slice("--qq-group=".length);
    else if (a === "--qq-group-url" && argv[i + 1]) opts.qqGroupUrl = String(argv[++i]);
    else if (a.startsWith("--qq-group-url=")) opts.qqGroupUrl = a.slice("--qq-group-url=".length);
    else if (a === "--api-url" && argv[i + 1]) opts.apiUrl = String(argv[++i]);
    else if (a.startsWith("--api-url=")) opts.apiUrl = a.slice("--api-url=".length);
    else if (a === "--official-game-url" && argv[i + 1]) opts.officialGameUrl = String(argv[++i]);
    else if (a.startsWith("--official-game-url=")) opts.officialGameUrl = a.slice("--official-game-url=".length);
    else if (a === "--client-archive-url" && argv[i + 1]) opts.clientArchiveUrl = String(argv[++i]);
    else if (a.startsWith("--client-archive-url=")) opts.clientArchiveUrl = a.slice("--client-archive-url=".length);
    else if (a === "--turnstile-site-key" && argv[i + 1]) opts.turnstileSiteKey = String(argv[++i]);
    else if (a.startsWith("--turnstile-site-key=")) opts.turnstileSiteKey = a.slice("--turnstile-site-key=".length);
    else if (a === "--video-url" && argv[i + 1]) opts.videoWatchUrl = String(argv[++i]);
    else if (a.startsWith("--video-url=")) opts.videoWatchUrl = a.slice("--video-url=".length);
    else if (a === "--intro-media-base-url" && argv[i + 1]) opts.introMediaBaseUrl = String(argv[++i]);
    else if (a.startsWith("--intro-media-base-url=")) opts.introMediaBaseUrl = a.slice("--intro-media-base-url=".length);
    else if (a === "--media-dir" && argv[i + 1]) opts.mediaDir = String(argv[++i]);
    else if (a.startsWith("--media-dir=")) opts.mediaDir = a.slice("--media-dir=".length);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const configOpts = {
    githubUrl: opts.githubUrl,
    siteUrl: opts.siteUrl,
    discordUrl: opts.discordUrl,
    discordRecordsUrl: opts.discordRecordsUrl,
    qqGroup: opts.qqGroup,
    qqGroupUrl: opts.qqGroupUrl,
    apiUrl: opts.apiUrl,
    officialGameUrl: opts.officialGameUrl,
    clientArchiveUrl: opts.clientArchiveUrl,
    turnstileSiteKey: opts.turnstileSiteKey,
    videoWatchUrl: opts.videoWatchUrl,
    introMediaBaseUrl: opts.introMediaBaseUrl,
    mediaDir: opts.mediaDir,
  };
  if (opts.exportStatic) {
    const out = exportStaticBundle(opts.exportStatic, configOpts);
    console.log(`OK exported static ReKart Arena portal bundle to ${out}`);
    process.exit(0);
  }
  const server = createPortalServer(configOpts);
  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : opts.port;
    console.log(`ReKart Arena Portal listening on http://${opts.host}:${port}/`);
  });
}
