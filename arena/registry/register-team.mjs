#!/usr/bin/env node
/*
 * ReKart Arena — GitHub-Native Team Registration Verifier & Registry Manager
 *
 * Enforces streamlined anonymous-friendly registration rules:
 *   - Any GitHub account may register (no account registration-age limit).
 *   - Team identity uses `teamSlug` (`team`) only — no separate display name required.
 *   - GitHub usernames are NEVER stored in `teams.json` or displayed on the website;
 *     ownership is tracked strictly via a one-way `ownerHash` (HMAC-SHA256 when
 *     `OWNER_HASH_PEPPER` is set, or SHA-256 fallback in offline tests) of the GitHub user ID.
 *   - No physics engine selection required at registration time (engines are
 *     declared per submission in `manifest.json` and ranked on separate boards).
 *   - Unique case-insensitive `teamSlug` matching `manifest.json`
 *     (`/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`, no `..`).
 *   - Only the original GitHub owner of a `teamSlug` may update that team's metadata.
 *
 * Zero external npm dependencies; runs in GitHub Actions, CLI, and Node tests.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TEAMS_REGISTRY_SCHEMA = "rekart-arena-teams-registry/v1";
export const DEFAULT_REGISTRY_PATH = path.join(__dirname, "teams.json");
export const REGISTRATION_LABEL = "team-registration";
export const REGISTERED_LABEL = "registered";
export const REJECTED_LABEL = "registration-rejected";

export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_TEAMS_PER_OWNER = 3;

export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}

export function computeOwnerHash(githubUserId, pepper = process.env.OWNER_HASH_PEPPER || "") {
  const id = String(githubUserId || "").trim();
  if (!id) return "";
  const secretPepper = String(pepper || "");
  if (secretPepper) {
    return crypto
      .createHmac("sha256", secretPepper)
      .update(`rekart-arena-owner/v1:${id}`)
      .digest("hex")
      .slice(0, 32);
  }
  return crypto
    .createHash("sha256")
    .update(`rekart-arena-owner/v1:${id}`)
    .digest("hex")
    .slice(0, 32);
}

export function createEmptyRegistry(nowMs = Date.now()) {
  return {
    schema: TEAMS_REGISTRY_SCHEMA,
    updatedAt: new Date(nowMs).toISOString(),
    rules: {
      uniqueTeamSlug: true,
    },
    teams: [],
  };
}

export function loadTeamsRegistry(filePath = DEFAULT_REGISTRY_PATH) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return createEmptyRegistry();
  }
  const raw = JSON.parse(fs.readFileSync(resolved, "utf8"));
  if (!raw || typeof raw !== "object" || raw.schema !== TEAMS_REGISTRY_SCHEMA || !Array.isArray(raw.teams)) {
    throw new Error(`Invalid teams registry file "${resolved}" (expected schema "${TEAMS_REGISTRY_SCHEMA}")`);
  }
  return raw;
}

export function saveTeamsRegistry(filePath, registry) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(registry, null, 2) + "\n", "utf8");
  return resolved;
}

function normalizeSectionValue(raw) {
  const trimmed = String(raw || "").trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    trimmed === "_No response_" ||
    trimmed === "无" ||
    trimmed === "없음" ||
    lower === "n/a" ||
    lower === "none"
  ) {
    return "";
  }
  return trimmed;
}

/**
 * Parse a GitHub Issue Form markdown body (or `key: value` fallback) into a
 * structured registration request.
 */
export function parseRegistrationIssueBody(bodyText) {
  const text = String(bodyText || "").replace(/\r\n/g, "\n");
  const sections = new Map();

  const headingRx = /^###\s+(.+)$/gm;
  const matches = [...text.matchAll(headingRx)];
  for (let i = 0; i < matches.length; i += 1) {
    const title = matches[i][1].trim();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const value = normalizeSectionValue(text.slice(start, end));
    sections.set(title.toLowerCase(), value);
  }

  function pickSection(keywords) {
    for (const [heading, val] of sections.entries()) {
      for (const kw of keywords) {
        if (heading.includes(kw)) return val;
      }
    }
    return "";
  }

  function pickKv(keys) {
    for (const k of keys) {
      const rx = new RegExp(`^\\s*${k}\\s*[:：]\\s*(.+)$`, "im");
      const m = text.match(rx);
      if (m && m[1]) return normalizeSectionValue(m[1]);
    }
    return "";
  }

  const teamSlug = (
    pickSection(["队伍标识", "team_slug", "team slug", "team id", "teamid", "팀 식별자", "팀 id"]) ||
    pickKv(["team_slug", "teamSlug", "team_id", "teamId", "team"])
  )
    .replace(/^`+|`+$/g, "")
    .trim();

  const bio = (
    pickSection(["简介", "主页", "bio", "description", "팀 소개", "소개"]) ||
    pickKv(["bio", "description"])
  )
    .replace(/\s+/g, " ")
    .slice(0, 200);

  const rulesRaw = pickSection(["规则确认", "规则", "公平声明", "rules", "confirmation", "규칙"]);
  const checkboxCount = (rulesRaw.match(/-\s*\[[xX]\]/g) || []).length;
  const uncheckedCount = (rulesRaw.match(/-\s*\[\s\]/g) || []).length;
  const rulesAccepted =
    checkboxCount > 0 && uncheckedCount === 0
      ? true
      : /(?:^|\n)\s*rules_ack\s*[:：]\s*(?:true|yes|1)\b/i.test(text);

  return {
    teamSlug,
    bio,
    rulesAccepted,
  };
}

/**
 * Evaluate a team registration submission against competition rules.
 * Pure & deterministic — does not mutate input `registry`.
 */
export function evaluateTeamRegistration({
  registry,
  githubUser,
  form,
  issueNumber = null,
  issueUrl = "",
  nowMs = Date.now(),
  maxTeamsPerOwner = MAX_TEAMS_PER_OWNER,
  pepper = process.env.OWNER_HASH_PEPPER || "",
}) {
  const errors = [];
  const baseRegistry =
    registry && typeof registry === "object" && Array.isArray(registry.teams)
      ? registry
      : createEmptyRegistry(nowMs);

  const githubUserId = String((githubUser && githubUser.id) || "").trim();
  const githubLogin = String((githubUser && githubUser.login) || "").trim();
  const ownerHash = computeOwnerHash(githubUserId, pepper);

  if (!githubUserId || !githubLogin || !ownerHash) {
    errors.push({
      code: "INVALID_GITHUB_USER",
      message:
        "Missing GitHub user identity (id / login). / 缺少 GitHub 用户身份信息。 / GitHub 사용자 식별 정보가 누락되었습니다.",
    });
  }

  const teamSlug = String((form && form.teamSlug) || "").trim();
  if (!isValidTeamSlug(teamSlug)) {
    errors.push({
      code: "INVALID_TEAM_SLUG",
      message:
        "Invalid Team ID (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`, no `..`). / 队伍标识格式不符（字母或数字开头，1–64 位，允许 `._-`，不可含 `..`）。 / 팀 ID 형식이 올바르지 않습니다 (영문/숫자 시작, 1–64자, `._-` 허용, `..` 불가).",
    });
  }

  if (!form || form.rulesAccepted !== true) {
    errors.push({
      code: "RULES_NOT_ACCEPTED",
      message:
        "Please check the rules box. / 请勾选规则确认项。 / 규칙 동의 항목을 체크해 주세요.",
    });
  }

  const existingTeams = baseRegistry.teams.slice();
  const slugIndex = teamSlug
    ? existingTeams.findIndex(
        (t) => String(t.teamSlug || "").toLowerCase() === teamSlug.toLowerCase()
      )
    : -1;

  if (slugIndex >= 0) {
    const owner = existingTeams[slugIndex];
    const existingOwnerHash = owner.ownerHash || computeOwnerHash(owner.githubUserId, pepper);
    if (existingOwnerHash !== ownerHash) {
      errors.push({
        code: "TEAM_SLUG_TAKEN",
        message: `\`${teamSlug}\` is already taken. / \`${teamSlug}\` 已被占用。 / \`${teamSlug}\`은(는) 이미 사용 중입니다.`,
      });
    }
  } else if (ownerHash) {
    const maxPerOwner = Number.isInteger(maxTeamsPerOwner) && maxTeamsPerOwner > 0
      ? maxTeamsPerOwner
      : MAX_TEAMS_PER_OWNER;
    const ownedCount = existingTeams.filter(
      (t) => (t.ownerHash || computeOwnerHash(t.githubUserId, pepper)) === ownerHash
    ).length;
    if (ownedCount >= maxPerOwner) {
      errors.push({
        code: "OWNER_TEAM_LIMIT_EXCEEDED",
        message: `Max ${maxPerOwner} teams per account (${ownedCount} used). / 单账号最多注册 ${maxPerOwner} 队（已有 ${ownedCount}）。 / 계정당 최대 ${maxPerOwner}팀 (현재 ${ownedCount}).`,
      });
    }
  }

  if (errors.length > 0) {
    const commentLines = [
      "### Registration Failed / 报名未通过 / 신청 반려",
      "",
      "Edit this Issue to retry automatically. / 编辑本 Issue 可自动重试。 / 이 Issue를 수정하면 자동 재검증됩니다.",
      "",
      ...errors.map((e) => `- **[${e.code}]** ${e.message}`),
    ];
    return {
      ok: false,
      action: "rejected",
      errors,
      record: null,
      nextRegistry: baseRegistry,
      commentMarkdown: commentLines.join("\n"),
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const isUpdate = slugIndex >= 0;
  const prev = isUpdate ? existingTeams[slugIndex] : null;
  const record = {
    teamSlug,
    ownerHash,
    bio: String((form && form.bio) || "").trim().slice(0, 200),
    status: "registered",
    registeredAt: prev && prev.registeredAt ? prev.registeredAt : nowIso,
    updatedAt: nowIso,
  };

  if (isUpdate) {
    existingTeams[slugIndex] = record;
  } else {
    existingTeams.push(record);
  }
  existingTeams.sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));

  const nextRegistry = {
    ...baseRegistry,
    schema: TEAMS_REGISTRY_SCHEMA,
    updatedAt: nowIso,
    rules: {
      uniqueTeamSlug: true,
    },
    teams: existingTeams,
  };

  const commentMarkdown = [
    isUpdate
      ? "### Updated / 信息已更新 / 업데이트 완료"
      : "### Registered / 报名成功 / 등록 완료",
    "",
    `- \`team\`: \`${record.teamSlug}\``,
    "- Anonymous: GitHub username is not published. / 官网不展示 GitHub 用户名。 / GitHub 사용자명은 공개되지 않습니다.",
    "- Next: see `README.md` & `arena/SUBMISSION-GUIDE.md`.",
  ].join("\n");

  return {
    ok: true,
    action: isUpdate ? "updated" : "registered",
    errors: [],
    record,
    nextRegistry,
    commentMarkdown,
  };
}

function parseCliArgs(argv) {
  const args = {
    registryPath: DEFAULT_REGISTRY_PATH,
    issueFile: "",
    userFile: "",
    syncGithub: "",
    list: false,
    write: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--write") args.write = true;
    else if (a === "--json") args.json = true;
    else if (a === "--list") args.list = true;
    else if (a === "--registry" && argv[i + 1]) args.registryPath = argv[++i];
    else if (a === "--issue-file" && argv[i + 1]) args.issueFile = argv[++i];
    else if (a === "--user-file" && argv[i + 1]) args.userFile = argv[++i];
    else if (a === "--sync-github" && argv[i + 1]) args.syncGithub = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena Team Registration Verifier & Registry Manager

Usage:
  node arena/registry/register-team.mjs --list [--registry arena/registry/teams.json] [--json]
  node arena/registry/register-team.mjs --issue-file <issue.json> [--user-file <user.json>] [--registry <file>] [--write] [--json]
  node arena/registry/register-team.mjs --sync-github <owner/repo> [--registry <file>] [--write] [--json]
`);
}

function syncFromGithubRepo(repoSlug, registryPath, writeFlag) {
  const issuesRaw = execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repoSlug}/issues?labels=${REGISTRATION_LABEL}&state=all&per_page=100`,
    ],
    { encoding: "utf8" }
  );
  const issues = JSON.parse(issuesRaw);
  // Preserve already-registered teams even after their original registration issues are deleted.
  let registry = loadTeamsRegistry(registryPath);
  const results = [];

  const sorted = [...issues].sort((a, b) => Number(a.number) - Number(b.number));
  for (const issue of sorted) {
    if (issue.pull_request || !issue.user) continue;
    const form = parseRegistrationIssueBody(issue.body || "");
    const evalRes = evaluateTeamRegistration({
      registry,
      githubUser: issue.user,
      form,
      issueNumber: issue.number,
      issueUrl: issue.html_url || "",
    });
    if (evalRes.ok) {
      registry = evalRes.nextRegistry;
    }
    results.push({
      issueNumber: issue.number,
      login: issue.user.login,
      ok: evalRes.ok,
      action: evalRes.action,
      errors: evalRes.errors,
    });
  }

  if (writeFlag) {
    saveTeamsRegistry(registryPath, registry);
  }
  return { ok: true, repo: repoSlug, teamCount: registry.teams.length, results, registry };
}

function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (args.list) {
    const reg = loadTeamsRegistry(args.registryPath);
    if (args.json) {
      console.log(JSON.stringify(reg, null, 2));
    } else {
      console.log(`Registered teams (${reg.teams.length}):`);
      for (const t of reg.teams) {
        console.log(`  - ${t.teamSlug}${t.bio ? ` (${t.bio})` : ""}`);
      }
    }
    return;
  }

  if (args.syncGithub) {
    const res = syncFromGithubRepo(args.syncGithub, args.registryPath, args.write);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`SYNCED ${res.repo}: ${res.teamCount} valid registered team(s)`);
    }
    return;
  }

  if (!args.issueFile) {
    printUsage();
    process.exit(1);
  }

  const issuePayload = JSON.parse(fs.readFileSync(path.resolve(args.issueFile), "utf8"));
  const issue = issuePayload.issue && typeof issuePayload.issue === "object" ? issuePayload.issue : issuePayload;
  const githubUser = args.userFile
    ? JSON.parse(fs.readFileSync(path.resolve(args.userFile), "utf8"))
    : issue.user;
  const registry = loadTeamsRegistry(args.registryPath);
  const form = parseRegistrationIssueBody(issue.body || "");

  const res = evaluateTeamRegistration({
    registry,
    githubUser,
    form,
    issueNumber: issue.number,
    issueUrl: issue.html_url || "",
  });

  if (res.ok && args.write) {
    saveTeamsRegistry(args.registryPath, res.nextRegistry);
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          action: res.action,
          errors: res.errors,
          record: res.record,
          teamCount: res.nextRegistry.teams.length,
          commentMarkdown: res.commentMarkdown,
        },
        null,
        2
      )
    );
  } else if (res.ok) {
    console.log(
      `PASS register-team action=${res.action} team=${res.record.teamSlug} ownerHash=${String(res.record.ownerHash || "").slice(0, 12)}`
    );
  } else {
    console.error("FAIL register-team:");
    for (const e of res.errors) {
      console.error(`  [${e.code}] ${e.message}`);
    }
  }

  process.exit(res.ok ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(`FAIL register-team: ${err.message || err}`);
    process.exit(1);
  }
}
