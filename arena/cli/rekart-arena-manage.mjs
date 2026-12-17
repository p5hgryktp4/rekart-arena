#!/usr/bin/env node
/*
 * ReKart Arena — Team Model & Competition Management CLI
 *
 * Subcommands (also forwarded via `rekart-arena <subcommand>`):
 *   submissions [--board <board>] [--status <status>] [--limit <n>] [--json]
 *     -> List your team's uploaded submissions, scores, and active battle slots.
 *   enter <submissionId> --board <board> [--track <trackId>] [--sync-single|--no-sync-single] [--json]
 *     -> Reuse an already-uploaded model package on another board/track without re-uploading.
 *   battle-slot (--list | --board <battle_*> --set <submissionId> | --board <battle_*> --withdraw) [--json]
 *     -> Inspect, switch, or withdraw your team's active 8-car battle model per battle board.
 *   delete <submissionId> [--json]
 *     -> Delete a submission (automatically rolls back Time Trial leaderboard to next-best model).
 *
 * Zero external npm dependencies; Node.js 22+ built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARENA_UPLOAD_BOARDS, validateEndpointUrl } from "./rekart-arena-submit.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ENDPOINT = "https://api.arena.rekart.racing";
const BATTLE_BOARDS = Object.freeze(["battle_single", "battle_classic", "battle_hard", "battle_popular"]);

function readLocalArenaEnvFile() {
  const out = {};
  const candidates = [
    path.resolve(process.cwd(), ".rekart-arena.env"),
    path.resolve(__dirname, "..", "..", ".rekart-arena.env"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (key && !(key in out)) out[key] = val;
      }
    } catch {
      // Ignore unreadable local env file
    }
  }
  return out;
}

export function extractTeamFromToken(token) {
  const raw = String(token || "").trim();
  if (!raw.startsWith("rekart_v1.")) return null;
  const parts = raw.split(".");
  if (parts.length < 4) return null;
  const team = parts.slice(1, -2).join(".").trim().toLowerCase();
  return team || null;
}

function resolveAuthContext(opts = {}) {
  const localEnv = readLocalArenaEnvFile();
  const endpoint = validateEndpointUrl(
    opts.endpoint || process.env.REKART_ARENA_ENDPOINT || localEnv.REKART_ARENA_ENDPOINT || DEFAULT_ENDPOINT
  );
  const token = String(opts.token || process.env.REKART_ARENA_TOKEN || localEnv.REKART_ARENA_TOKEN || "").trim();
  if (!token) {
    throw new Error(
      "Missing upload token: set REKART_ARENA_TOKEN (or save .rekart-arena.env in repo root, or pass --token <token>)."
    );
  }
  const team =
    String(opts.team || "").trim() ||
    (opts.token ? extractTeamFromToken(token) : null) ||
    String(process.env.REKART_ARENA_TEAM || localEnv.REKART_ARENA_TEAM || "").trim() ||
    extractTeamFromToken(token);
  return { endpoint, token, team };
}

async function apiJsonRequest(url, { method = "GET", token, body = undefined, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch() is unavailable; Node.js 22+ is required");
  }
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  const text = await res.text().catch(() => "");
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const code = (parsed && parsed.code) || `HTTP_${res.status}`;
    const detail = (parsed && (parsed.error || parsed.message)) || text.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(`[${code}] ${detail}`);
    err.code = code;
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed || { ok: true };
}

export async function listTeamSubmissions(opts = {}) {
  const { endpoint, token, team } = resolveAuthContext(opts);
  if (!team) {
    throw new Error("Missing --team <teamSlug> (could not infer team from token; pass --team explicitly).");
  }
  const params = new URLSearchParams();
  if (opts.board) params.set("board", String(opts.board).trim());
  if (opts.status) params.set("status", String(opts.status).trim());
  if (opts.limit !== null && opts.limit !== undefined && opts.limit !== "") {
    const n = Number(opts.limit);
    if (!Number.isFinite(n) || Math.trunc(n) < 1) {
      throw new Error(`Invalid --limit "${opts.limit}" (must be an integer >= 1)`);
    }
    params.set("limit", String(Math.trunc(n)));
  }
  const qs = params.toString();
  const url = `${endpoint}/v1/teams/${encodeURIComponent(team)}/submissions${qs ? `?${qs}` : ""}`;
  return apiJsonRequest(url, { method: "GET", token, fetchImpl: opts.fetchImpl });
}

export async function enterSubmissionOnBoard(opts = {}) {
  const { endpoint, token } = resolveAuthContext(opts);
  const subId = String(opts.submissionId || "").trim();
  if (!subId) {
    throw new Error("Missing <submissionId> (get one from `rekart-arena submissions`).");
  }
  const board = String(opts.board || "").trim();
  if (!board || !ARENA_UPLOAD_BOARDS.includes(board)) {
    throw new Error(`Invalid or missing --board "${board}" (allowed: ${ARENA_UPLOAD_BOARDS.join(", ")})`);
  }
  const body = {
    board,
    ...(opts.trackId ? { trackId: String(opts.trackId).trim() } : {}),
    ...(typeof opts.syncSingleTracks === "boolean" ? { syncSingleTracks: opts.syncSingleTracks } : {}),
  };
  const url = `${endpoint}/v1/submissions/${encodeURIComponent(subId)}/enter`;
  return apiJsonRequest(url, { method: "POST", token, body, fetchImpl: opts.fetchImpl });
}

export async function deleteSubmission(opts = {}) {
  const { endpoint, token } = resolveAuthContext(opts);
  const subId = String(opts.submissionId || "").trim();
  if (!subId) {
    throw new Error("Missing <submissionId> to delete.");
  }
  const url = `${endpoint}/v1/submissions/${encodeURIComponent(subId)}`;
  return apiJsonRequest(url, { method: "DELETE", token, fetchImpl: opts.fetchImpl });
}

export async function getBattleSlots(opts = {}) {
  const { endpoint, token, team } = resolveAuthContext(opts);
  if (!team) {
    throw new Error("Missing --team <teamSlug> (could not infer team from token; pass --team explicitly).");
  }
  const url = `${endpoint}/v1/teams/${encodeURIComponent(team)}/battle-slots`;
  return apiJsonRequest(url, { method: "GET", token, fetchImpl: opts.fetchImpl });
}

export async function setBattleSlot(opts = {}) {
  const { endpoint, token, team } = resolveAuthContext(opts);
  if (!team) {
    throw new Error("Missing --team <teamSlug> (could not infer team from token; pass --team explicitly).");
  }
  const board = String(opts.board || "").trim();
  if (!BATTLE_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed battle boards: ${BATTLE_BOARDS.join(", ")})`);
  }
  const submissionId = String(opts.submissionId || "").trim();
  if (!submissionId) {
    throw new Error("Missing --set <submissionId>");
  }
  const url = `${endpoint}/v1/teams/${encodeURIComponent(team)}/battle-slots/${encodeURIComponent(board)}`;
  return apiJsonRequest(url, { method: "PUT", token, body: { submissionId }, fetchImpl: opts.fetchImpl });
}

export async function withdrawBattleSlot(opts = {}) {
  const { endpoint, token, team } = resolveAuthContext(opts);
  if (!team) {
    throw new Error("Missing --team <teamSlug> (could not infer team from token; pass --team explicitly).");
  }
  const board = String(opts.board || "").trim();
  if (!BATTLE_BOARDS.includes(board)) {
    throw new Error(`Invalid --board "${board}" (allowed battle boards: ${BATTLE_BOARDS.join(", ")})`);
  }
  const url = `${endpoint}/v1/teams/${encodeURIComponent(team)}/battle-slots/${encodeURIComponent(board)}`;
  return apiJsonRequest(url, { method: "DELETE", token, fetchImpl: opts.fetchImpl });
}

function printHelp(subcmd = "") {
  if (subcmd === "submissions") {
    console.log(`Usage:
  node arena/cli/rekart-arena.mjs submissions [--board <board>] [--status <status>] [--limit <n>] [--team <team>] [--endpoint <url>] [--token <tok>] [--json]`);
    return;
  }
  if (subcmd === "enter") {
    console.log(`Usage:
  node arena/cli/rekart-arena.mjs enter <submissionId> --board <board> [--track <trackId>] [--sync-single|--no-sync-single] [--endpoint <url>] [--token <tok>] [--json]

Reuse an already-uploaded model package on another competition board or track without re-uploading bytes.`);
    return;
  }
  if (subcmd === "battle-slot") {
    console.log(`Usage:
  node arena/cli/rekart-arena.mjs battle-slot --list [--team <team>] [--json]
  node arena/cli/rekart-arena.mjs battle-slot --board <battle_single|battle_classic|battle_hard|battle_popular> --set <submissionId> [--team <team>] [--json]
  node arena/cli/rekart-arena.mjs battle-slot --board <battle_single|battle_classic|battle_hard|battle_popular> --withdraw [--team <team>] [--json]`);
    return;
  }
  if (subcmd === "delete") {
    console.log(`Usage:
  node arena/cli/rekart-arena.mjs delete <submissionId> [--endpoint <url>] [--token <tok>] [--json]

Delete a submission permanently; if it held a Time Trial leaderboard slot, automatically restores the next-fastest remaining model.`);
    return;
  }
  console.log(`Usage:
  node arena/cli/rekart-arena-manage.mjs <submissions|enter|battle-slot|delete> [options]`);
}

export function parseManageCliArgs(argv) {
  const cmd = argv[0] || "";
  const rest = argv.slice(1);
  const opts = {
    cmd,
    positional: null,
    board: null,
    trackId: null,
    status: null,
    limit: undefined,
    team: null,
    endpoint: null,
    token: null,
    setSubmissionId: null,
    withdraw: false,
    list: false,
    syncSingleTracks: undefined,
    json: false,
    help: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--list") opts.list = true;
    else if (a === "--withdraw") opts.withdraw = true;
    else if (a === "--sync-single") opts.syncSingleTracks = true;
    else if (a === "--no-sync-single") opts.syncSingleTracks = false;
    else if (a === "--board" && rest[i + 1]) opts.board = rest[++i];
    else if (a === "--track" && rest[i + 1]) opts.trackId = rest[++i];
    else if (a === "--status" && rest[i + 1]) opts.status = rest[++i];
    else if (a === "--limit" && rest[i + 1]) opts.limit = Number(rest[++i]);
    else if (a === "--team" && rest[i + 1]) opts.team = rest[++i];
    else if (a === "--endpoint" && rest[i + 1]) opts.endpoint = rest[++i];
    else if (a === "--token" && rest[i + 1]) opts.token = rest[++i];
    else if (a === "--set" && rest[i + 1]) opts.setSubmissionId = rest[++i];
    else if (!a.startsWith("-") && !opts.positional) opts.positional = a;
    else throw new Error(`Unknown argument for ${cmd}: ${a}`);
  }
  if (opts.setSubmissionId && opts.withdraw) {
    throw new Error("--set and --withdraw are mutually exclusive");
  }
  return opts;
}

async function main() {
  const opts = parseManageCliArgs(process.argv.slice(2));
  if (!opts.cmd || opts.cmd === "--help" || opts.cmd === "-h" || opts.help) {
    printHelp(opts.cmd);
    process.exit(0);
  }

  let res;
  if (opts.cmd === "submissions") {
    res = await listTeamSubmissions(opts);
  } else if (opts.cmd === "enter") {
    res = await enterSubmissionOnBoard({ ...opts, submissionId: opts.positional });
  } else if (opts.cmd === "delete") {
    res = await deleteSubmission({ ...opts, submissionId: opts.positional });
  } else if (opts.cmd === "battle-slot") {
    if (opts.setSubmissionId) {
      res = await setBattleSlot({ ...opts, submissionId: opts.setSubmissionId });
    } else if (opts.withdraw) {
      res = await withdrawBattleSlot(opts);
    } else {
      res = await getBattleSlots(opts);
    }
  } else {
    throw new Error(`Unknown manage subcommand: ${opts.cmd}`);
  }

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (opts.cmd === "submissions") {
    console.log(`Team: ${res.team} (phase=${res.phase}, ${res.count} submission(s))`);
    for (const s of res.submissions || []) {
      const score =
        s.evaluation && s.evaluation.passed
          ? `PASS ${s.evaluation.finishTimeMs}ms [${s.evaluation.tasTag || "AI"}]`
          : s.status;
      const trackPart = s.trackId ? `/${s.trackId}` : "";
      const activePart = s.isActiveBattle ? " [ACTIVE BATTLE]" : "";
      const reusePart = s.sourceSubmissionId ? ` (reused from ${s.sourceSubmissionId})` : "";
      console.log(`  ${s.submissionId}  ${s.board}${trackPart}  kart=${s.kartId || "-"}  ${s.privacyMode}  ${score}${activePart}${reusePart}`);
    }
  } else if (opts.cmd === "enter") {
    console.log(
      `ENTERED ${res.submissionId} (reused from ${res.reusedFrom}) -> ${res.board}${res.trackId ? "/" + res.trackId : ""} status=${res.status} cost=${res.costPoints}pts (remaining=${res.remainingPointsToday})`
    );
  } else if (opts.cmd === "delete") {
    console.log(`DELETED ${res.submissionId} (blobDeleted=${res.blobDeleted})`);
  } else if (opts.cmd === "battle-slot") {
    if (res.slot) {
      console.log(`ACTIVE BATTLE SLOT ${res.slot.board}: ${res.slot.submissionId} (replaced=${res.slot.replacedSubmissionId || "none"})`);
    } else if (res.withdrawn) {
      console.log(`WITHDRAWN ${res.team} from ${res.board} (hadActiveModel=${res.hadActiveModel})`);
    } else {
      console.log(`Active Battle Slots for ${res.team} (battleBoardsOpen=${res.battleBoardsOpen}):`);
      for (const b of BATTLE_BOARDS) {
        const slot = res.slots && res.slots[b];
        console.log(`  ${b}: ${slot ? `${slot.submissionId} (kart=${slot.kartId || "-"}, qual=${slot.qualifierTimeMs}ms)` : "(none)"}`);
      }
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL rekart-arena-manage: ${err.message || err}`);
    process.exit(1);
  });
}
