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
const KSVX_CODEC_PATH = path.resolve(PORTAL_ROOT, "..", "verify-physics", "ksvx-codec.mjs");

export const PORTAL_STATIC_FILES = Object.freeze([
  "index.html",
  "styles.css",
  "app.js",
  "driving-demo-3d.js",
  "i18n.js",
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
});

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
  if (options.apiUrl) merged.REKART_ARENA_API_URL = options.apiUrl;
  if (options.officialGameUrl) merged.REKART_ARENA_OFFICIAL_GAME_URL = options.officialGameUrl;
  if (options.turnstileSiteKey !== undefined && options.turnstileSiteKey !== "") {
    merged.REKART_ARENA_TURNSTILE_SITE_KEY = options.turnstileSiteKey;
  }
  return resolveSiteConfig(merged);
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
  const apiLiteral = JSON.stringify(siteConfig.apiUrl);
  const officialGameLiteral = JSON.stringify(siteConfig.officialGameUrl);
  const turnstileLiteral = JSON.stringify(siteConfig.turnstileSiteKey || "");
  return `/**
 * ReKart Arena Portal — Runtime Site, API & Repository URL Configuration.
 *
 * Pure ES module (works in Browser and Node with zero dependencies).
 * Overridable via env (\`REKART_ARENA_GITHUB_URL\`, \`REKART_ARENA_SITE_URL\`, \`REKART_ARENA_DISCORD_URL\`, \`REKART_ARENA_API_URL\`, \`REKART_ARENA_OFFICIAL_GAME_URL\`, \`REKART_ARENA_TURNSTILE_SITE_KEY\`)
 * or \`serve-portal.mjs\` CLI flags (\`--github-url\`, \`--site-url\`, \`--discord-url\`, \`--api-url\`, \`--official-game-url\`, \`--turnstile-site-key\`).
 */

export const DEFAULT_GITHUB_URL = ${githubLiteral};
export const DEFAULT_SITE_URL = ${siteLiteral};
export const DEFAULT_DISCORD_URL = ${discordLiteral};
export const DEFAULT_API_URL = ${apiLiteral};
export const DEFAULT_OFFICIAL_GAME_URL = ${officialGameLiteral};
export const DEFAULT_TURNSTILE_SITE_KEY = ${turnstileLiteral};

function normalizeBaseUrl(raw, fallback) {
  const cleaned = String(raw || "").trim().replace(/\\/+$/, "");
  return cleaned || fallback;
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
  const apiUrl = normalizeBaseUrl(
    source.REKART_ARENA_API_URL ?? source.apiUrl,
    DEFAULT_API_URL
  );
  const officialGameUrl = normalizeBaseUrl(
    source.REKART_ARENA_OFFICIAL_GAME_URL ?? source.officialGameUrl,
    DEFAULT_OFFICIAL_GAME_URL
  );
  const turnstileSiteKey = String(
    source.REKART_ARENA_TURNSTILE_SITE_KEY ?? source.turnstileSiteKey ?? DEFAULT_TURNSTILE_SITE_KEY
  ).trim();

  return Object.freeze({
    githubUrl,
    siteUrl,
    discordUrl,
    apiUrl,
    officialGameUrl,
    turnstileSiteKey,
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
  const name = STATIC_ALLOWLIST.get(normalized);
  if (!name) {
    return { status: 404, name: null };
  }
  return { status: 200, name };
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

export function createPortalServer(options = {}) {
  const siteConfig = resolvePortalConfig(options);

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
    fs.createReadStream(filePath).pipe(res);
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
    apiUrl: "",
    officialGameUrl: "",
    turnstileSiteKey: "",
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
    else if (a === "--api-url" && argv[i + 1]) opts.apiUrl = String(argv[++i]);
    else if (a.startsWith("--api-url=")) opts.apiUrl = a.slice("--api-url=".length);
    else if (a === "--official-game-url" && argv[i + 1]) opts.officialGameUrl = String(argv[++i]);
    else if (a.startsWith("--official-game-url=")) opts.officialGameUrl = a.slice("--official-game-url=".length);
    else if (a === "--turnstile-site-key" && argv[i + 1]) opts.turnstileSiteKey = String(argv[++i]);
    else if (a.startsWith("--turnstile-site-key=")) opts.turnstileSiteKey = a.slice("--turnstile-site-key=".length);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const configOpts = {
    githubUrl: opts.githubUrl,
    siteUrl: opts.siteUrl,
    discordUrl: opts.discordUrl,
    apiUrl: opts.apiUrl,
    officialGameUrl: opts.officialGameUrl,
    turnstileSiteKey: opts.turnstileSiteKey,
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
