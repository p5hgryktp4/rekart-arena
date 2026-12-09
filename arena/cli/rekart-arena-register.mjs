#!/usr/bin/env node
/*
 * ReKart Arena — CLI Anonymous Team Registration & Token Tool (`rekart-arena register`)
 *
 * Uses GitHub OAuth Device Flow proxied through the ReKart Arena API gateway:
 *   1. Requests a one-time GitHub Device Code (`POST /v1/auth/github/device/start`).
 *   2. Displays the short user code + verification URL (`https://github.com/login/device`).
 *   3. Polls until authorized (`POST /v1/auth/github/device/poll`); the gateway hashes
 *      only the numeric GitHub user ID into a one-way anonymous `ownerHash` and discards
 *      the GitHub username and OAuth token immediately.
 *   4. Registers/updates `--team` (`POST /v1/teams/register`) or re-issues an upload
 *      Bearer token (`POST /v1/teams/:team/token`), optionally saving `REKART_ARENA_TOKEN`
 *      to a local `0600` env file (`--save-env`).
 *
 * Zero external npm dependencies; Node.js 22+ built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

export const DEFAULT_ARENA_API_ENDPOINT = "https://api.arena.rekart.racing";
export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}

function normalizeEndpoint(raw) {
  const clean = String(raw || DEFAULT_ARENA_API_ENDPOINT).trim().replace(/\/+$/, "");
  let u;
  try {
    u = new URL(clean);
  } catch {
    throw new Error(`Invalid --endpoint URL: "${raw}"`);
  }
  const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback)) {
    throw new Error(`Refusing non-HTTPS endpoint "${clean}" (only localhost/127.0.0.1 may use http://)`);
  }
  return clean;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeTokenEnvFile(envFilePath, teamSlug, apiToken, endpoint) {
  const resolved = path.resolve(envFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const lines = [
    `# ReKart Arena team upload credentials for "${teamSlug}" (DO NOT COMMIT)`,
    `REKART_ARENA_ENDPOINT=${endpoint}`,
    `REKART_ARENA_TEAM=${teamSlug}`,
    `REKART_ARENA_TOKEN=${apiToken}`,
    "",
  ];
  fs.writeFileSync(resolved, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Ignore on platforms without POSIX chmod
  }
  return resolved;
}

export async function registerTeamViaDeviceFlow(opts = {}) {
  const endpoint = normalizeEndpoint(opts.endpoint || process.env.REKART_ARENA_ENDPOINT || DEFAULT_ARENA_API_ENDPOINT);
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : fetch;
  const sleepImpl = typeof opts.sleepImpl === "function" ? opts.sleepImpl : defaultSleep;
  const onDeviceCode = typeof opts.onDeviceCode === "function" ? opts.onDeviceCode : null;

  const listMine = Boolean(opts.listMine);
  const tokenOnly = Boolean(opts.tokenOnly);
  const team = String(opts.team || "").trim();
  const bio = String(opts.bio || "").replace(/\s+/g, " ").trim().slice(0, 160);

  if (!listMine) {
    if (!team) {
      return {
        ok: false,
        code: "MISSING_TEAM",
        error: "Missing required --team <slug> (or pass --list-mine)",
      };
    }
    if (!isValidTeamSlug(team)) {
      return {
        ok: false,
        code: "INVALID_TEAM_SLUG",
        error: 'Invalid --team slug: 1–64 chars starting with letter/digit using [a-zA-Z0-9._-], no ".."',
      };
    }
  }

  // 1. Start GitHub Device Flow via gateway
  const startRes = await fetchImpl(`${endpoint}/v1/auth/github/device/start`, {
    method: "POST",
    headers: { Accept: "application/json" },
  });
  const startJson = await startRes.json().catch(() => null);
  if (!startRes.ok || !startJson || !startJson.ok) {
    return {
      ok: false,
      code: (startJson && startJson.code) || "DEVICE_FLOW_START_FAILED",
      error: (startJson && startJson.error) || `Gateway returned HTTP ${startRes.status}`,
    };
  }

  if (onDeviceCode) {
    onDeviceCode({
      userCode: startJson.userCode,
      verificationUri: startJson.verificationUri,
      expiresIn: startJson.expiresIn,
    });
  }

  // 2. Poll gateway until user finishes GitHub authorization
  let intervalMs = Math.max(1000, (Number(startJson.interval) || 5) * 1000);
  const deadlineMs = Date.now() + Math.min(1800, Math.max(30, Number(startJson.expiresIn) || 900)) * 1000;
  const maxPolls = Number.isInteger(opts.maxPolls) && opts.maxPolls > 0 ? opts.maxPolls : 240;

  let session = null;
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    if (Date.now() > deadlineMs) {
      return { ok: false, code: "DEVICE_CODE_EXPIRED", error: "GitHub authorization timed out — please retry" };
    }
    if (attempt > 0 || opts.initialPollDelay !== false) {
      await sleepImpl(intervalMs);
    }
    const pollRes = await fetchImpl(`${endpoint}/v1/auth/github/device/poll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ deviceCode: startJson.deviceCode }),
    });
    const pollJson = await pollRes.json().catch(() => null);
    if (pollRes.status === 202 || (pollJson && pollJson.pending)) {
      if (pollJson && pollJson.code === "slow_down") {
        intervalMs = Math.max(intervalMs + 5000, (Number(pollJson.interval) || 10) * 1000);
      }
      continue;
    }
    if (!pollRes.ok || !pollJson || !pollJson.ok || !pollJson.sessionToken) {
      return {
        ok: false,
        code: (pollJson && pollJson.code) || "DEVICE_AUTH_FAILED",
        error: (pollJson && pollJson.error) || `Authorization failed (HTTP ${pollRes.status})`,
      };
    }
    session = pollJson;
    break;
  }

  if (!session) {
    return { ok: false, code: "DEVICE_CODE_EXPIRED", error: "GitHub authorization timed out — please retry" };
  }

  if (listMine) {
    return {
      ok: true,
      action: "listed",
      endpoint,
      maxTeamsPerOwner: session.maxTeamsPerOwner || 3,
      teams: session.teams || [],
    };
  }

  // 3. Register team or re-issue upload token
  let resultRes;
  if (tokenOnly) {
    resultRes = await fetchImpl(`${endpoint}/v1/teams/${encodeURIComponent(team)}/token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.sessionToken}`,
        Accept: "application/json",
      },
    });
  } else {
    resultRes = await fetchImpl(`${endpoint}/v1/teams/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.sessionToken}`,
        Accept: "application/json",
      },
      body: JSON.stringify({
        team,
        bio,
        rulesAccepted: true,
      }),
    });
  }
  const resultJson = await resultRes.json().catch(() => null);
  if (!resultRes.ok || !resultJson || !resultJson.ok) {
    return {
      ok: false,
      code: (resultJson && resultJson.code) || "REGISTER_FAILED",
      error: (resultJson && resultJson.error) || `Gateway returned HTTP ${resultRes.status}`,
    };
  }

  const finalSlug =
    typeof resultJson.team === "string"
      ? resultJson.team
      : (resultJson.team && resultJson.team.teamSlug) || team;
  let savedEnvPath = null;
  if (opts.saveEnvPath && resultJson.apiToken) {
    savedEnvPath = writeTokenEnvFile(opts.saveEnvPath, finalSlug, resultJson.apiToken, endpoint);
  }

  return {
    ok: true,
    action: tokenOnly ? "token_issued" : resultJson.action || "registered",
    endpoint,
    team: finalSlug,
    bio: typeof resultJson.team === "object" && resultJson.team ? resultJson.team.bio : bio,
    apiToken: resultJson.apiToken,
    apiTokenExpiresAt: resultJson.apiTokenExpiresAt,
    savedEnvPath,
    teams: resultJson.teams || session.teams || [],
  };
}

function parseCliArgs(argv) {
  const opts = {
    team: "",
    bio: "",
    endpoint: process.env.REKART_ARENA_ENDPOINT || DEFAULT_ARENA_API_ENDPOINT,
    saveEnvPath: "",
    tokenOnly: false,
    listMine: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--token-only") opts.tokenOnly = true;
    else if (a === "--list-mine") opts.listMine = true;
    else if (a === "--accept-rules") {
      // Explicit opt-in flag accepted for scripted callers
    } else if (a === "--team" && argv[i + 1]) opts.team = argv[++i];
    else if (a === "--bio" && argv[i + 1]) opts.bio = argv[++i];
    else if (a === "--endpoint" && argv[i + 1]) opts.endpoint = argv[++i];
    else if (a === "--save-env" && argv[i + 1]) opts.saveEnvPath = argv[++i];
    else if (!a.startsWith("-") && !opts.team) opts.team = a;
    else throw new Error(`Unknown argument for register: ${a}`);
  }
  return opts;
}

function printUsage() {
  console.log(`ReKart Arena — Anonymous Team Registration & Upload Token CLI (GitHub Device Flow)

Usage:
  node arena/cli/rekart-arena.mjs register --team <team-id> [--bio "<intro>"] [options]
  node arena/cli/rekart-arena.mjs register --token-only --team <team-id> [options]
  node arena/cli/rekart-arena.mjs register --list-mine [options]

Options:
  --team <id>         Unique team ID (1-64 chars: A-Z a-z 0-9 . _ -, no '..')
  --bio <text>        Optional one-line team bio (max 160 chars)
  --token-only        Re-issue a fresh 90-day upload Bearer token for an already registered team
  --list-mine         List teams owned by your GitHub account (anonymous)
  --save-env <file>   Save REKART_ARENA_TOKEN to a local 0600 file (e.g. ./.rekart-arena.env)
  --endpoint <url>    API gateway URL (default: ${DEFAULT_ARENA_API_ENDPOINT})
  --json              Output structured JSON summary

Privacy:
  Your GitHub username is NEVER stored or displayed on the website. Submitting confirms
  compliance with ReKart Arena rules and fair-play policy.`);
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.team && !opts.listMine)) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
  }

  const res = await registerTeamViaDeviceFlow({
    ...opts,
    onDeviceCode: ({ userCode, verificationUri }) => {
      if (!opts.json) {
        console.log(`\n  Open: ${verificationUri}`);
        console.log(`  Code: ${userCode}\n`);
        console.log("Waiting for GitHub authorization (anonymous: GitHub username is never stored or displayed)...");
      } else {
        process.stderr.write(`Open ${verificationUri} and enter code: ${userCode}\n`);
      }
    },
  });

  if (!res.ok) {
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error(`FAIL rekart-arena register [${res.code}]: ${res.error}`);
    }
    process.exit(1);
  }

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (res.action === "listed") {
    console.log(`Registered teams (${res.teams.length}/${res.maxTeamsPerOwner}):`);
    for (const t of res.teams) {
      console.log(`  - ${t.teamSlug}${t.bio ? ` (${t.bio})` : ""}`);
    }
    return;
  }

  console.log(`\nPASS rekart-arena register (${res.action}): team=${res.team}`);
  console.log(`Upload token expires: ${res.apiTokenExpiresAt}`);
  console.log(`\n  export REKART_ARENA_TOKEN="${res.apiToken}"\n`);
  if (res.savedEnvPath) {
    console.log(`Saved credentials (chmod 600): ${res.savedEnvPath}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runCli().catch((err) => {
    console.error(`FAIL rekart-arena register: ${err.message || err}`);
    process.exit(1);
  });
}
