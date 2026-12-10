#!/usr/bin/env node
/*
 * ReKart Arena — Team Registration Mechanism Verification Suite (`arena/registry/`)
 * Zero external npm dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_REGISTRY_PATH,
  TEAMS_REGISTRY_SCHEMA,
  computeOwnerHash,
  createEmptyRegistry,
  evaluateTeamRegistration,
  isValidTeamSlug,
  loadTeamsRegistry,
  parseRegistrationIssueBody,
  saveTeamsRegistry,
} from "./register-team.mjs";
import {
  DEFAULT_TRACK_POOLS_PATH,
  DEFAULT_WEEKLY_TRACKS_PATH,
  WEEKLY_COMPUTE_POINTS,
  WEEKLY_TRACK_COUNT,
  WEEKLY_TRACKS_SCHEMA,
  advanceWeeklyTracksDoc,
  resolveUtc8WeekWindow,
} from "./weekly-tracks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = path.join(__dirname, "register-team.mjs");

const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");

function buildIssueFormBody({
  slug = "apex-ai",
  bio = "强化学习竞速模型",
  checked = true,
} = {}) {
  const box = checked ? "x" : " ";
  return [
    "### 队伍标识 (team)",
    "",
    slug,
    "",
    "### 团队简介（可选）",
    "",
    bio,
    "",
    "### 规则确认",
    "",
    `- [${box}] 我确认提交的模型与采样函数遵守赛事算力、合规与公平竞赛规则`,
  ].join("\n");
}

function main() {
  // 1. Committed default teams.json is valid and has no account-age or engine requirement
  const committed = loadTeamsRegistry(DEFAULT_REGISTRY_PATH);
  assert.strictEqual(committed.schema, TEAMS_REGISTRY_SCHEMA);
  assert.strictEqual(committed.rules.uniqueTeamSlug, true);
  assert.strictEqual(committed.rules.minGithubAccountAgeDays, undefined);
  assert.ok(Array.isArray(committed.teams));

  // 2. Issue Form parsing (teamSlug + optional bio only; no teamName or engine field)
  const parsed = parseRegistrationIssueBody(
    buildIssueFormBody({
      slug: "`turbo-v1`",
      bio: "  local PC PPO  ",
    })
  );
  assert.strictEqual(parsed.teamSlug, "turbo-v1");
  assert.strictEqual(parsed.bio, "local PC PPO");
  assert.strictEqual(parsed.rulesAccepted, true);
  assert.strictEqual("teamName" in parsed, false);
  assert.strictEqual("engines" in parsed, false);

  // 3. Brand-new GitHub account registers anonymously (no githubLogin/githubUserId/teamName stored)
  let reg = createEmptyRegistry(NOW_MS);
  const newUserRes = evaluateTeamRegistration({
    registry: reg,
    githubUser: { id: 1001, login: "brand-new-dev", created_at: "2026-12-09T11:59:00.000Z" },
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "new-bot" })),
    issueNumber: 1,
    issueUrl: "https://github.com/p5hgryktp4/rekart-arena/issues/1",
    nowMs: NOW_MS,
  });
  assert.strictEqual(newUserRes.ok, true, JSON.stringify(newUserRes.errors));
  assert.strictEqual(newUserRes.action, "registered");
  assert.strictEqual(newUserRes.record.ownerHash, computeOwnerHash(1001));
  assert.strictEqual("githubLogin" in newUserRes.record, false);
  assert.strictEqual("githubUserId" in newUserRes.record, false);
  assert.strictEqual("teamName" in newUserRes.record, false);
  assert.strictEqual("engines" in newUserRes.record, false);
  reg = newUserRes.nextRegistry;
  assert.strictEqual(reg.teams.length, 1);

  // 4. Another team registration succeeds cleanly
  const secondRes = evaluateTeamRegistration({
    registry: reg,
    githubUser: { id: 2002, login: "racer-dev" },
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "drift-master" })),
    issueNumber: 2,
    nowMs: NOW_MS,
  });
  assert.strictEqual(secondRes.ok, true, JSON.stringify(secondRes.errors));
  reg = secondRes.nextRegistry;
  assert.strictEqual(reg.teams.length, 2);

  // 5. Duplicate slug (case-insensitive) by a different user is rejected without leaking owner's login
  const dupSlugRes = evaluateTeamRegistration({
    registry: reg,
    githubUser: { id: 3003, login: "other-dev" },
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "DRIFT-MASTER" })),
    issueNumber: 3,
    nowMs: NOW_MS,
  });
  assert.strictEqual(dupSlugRes.ok, false);
  assert.ok(dupSlugRes.errors.some((e) => e.code === "TEAM_SLUG_TAKEN"));
  assert.strictEqual(dupSlugRes.commentMarkdown.includes("racer-dev"), false);

  // 6. Same owner editing their own team updates cleanly without duplicating
  const updRes = evaluateTeamRegistration({
    registry: reg,
    githubUser: { id: 2002, login: "racer-dev" },
    form: parseRegistrationIssueBody(
      buildIssueFormBody({ slug: "drift-master", bio: "v2 model" })
    ),
    issueNumber: 2,
    nowMs: NOW_MS + 60_000,
  });
  assert.strictEqual(updRes.ok, true);
  assert.strictEqual(updRes.action, "updated");
  assert.strictEqual(updRes.nextRegistry.teams.length, 2);
  assert.strictEqual(updRes.record.bio, "v2 model");

  // 7. Reject unchecked rules checkbox or invalid team slug
  const badFormRes = evaluateTeamRegistration({
    registry: reg,
    githubUser: { id: 4004, login: "bad-form" },
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "bad slug!", checked: false })),
    issueNumber: 4,
    nowMs: NOW_MS,
  });
  assert.strictEqual(badFormRes.ok, false);
  assert.ok(badFormRes.errors.some((e) => e.code === "INVALID_TEAM_SLUG"));
  assert.ok(badFormRes.errors.some((e) => e.code === "RULES_NOT_ACCEPTED"));

  // 8. End-to-end CLI `--issue-file` (reading `issue.user` directly without --user-file) + `--write`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-registry-test-"));
  try {
    const tmpReg = path.join(tmpDir, "teams.json");
    saveTeamsRegistry(tmpReg, createEmptyRegistry(NOW_MS));
    const issueFile = path.join(tmpDir, "issue.json");
    fs.writeFileSync(
      issueFile,
      JSON.stringify({
        issue: {
          number: 10,
          html_url: "https://github.com/p5hgryktp4/rekart-arena/issues/10",
          user: { id: 9009, login: "cli-captain" },
          body: buildIssueFormBody({ slug: "cli-racer" }),
        },
      }),
      "utf8"
    );

    const out = execFileSync(
      process.execPath,
      [CLI_SCRIPT, "--issue-file", issueFile, "--registry", tmpReg, "--write", "--json"],
      { encoding: "utf8" }
    );
    const parsedOut = JSON.parse(out);
    assert.strictEqual(parsedOut.ok, true);
    assert.strictEqual(parsedOut.action, "registered");
    assert.strictEqual(parsedOut.teamCount, 1);

    const reloaded = loadTeamsRegistry(tmpReg);
    assert.strictEqual(reloaded.teams.length, 1);
    assert.strictEqual(reloaded.teams[0].teamSlug, "cli-racer");
    assert.strictEqual(reloaded.teams[0].ownerHash, computeOwnerHash(9009));
    assert.strictEqual("githubLogin" in reloaded.teams[0], false);
    assert.strictEqual("teamName" in reloaded.teams[0], false);
    assert.strictEqual("engines" in reloaded.teams[0], false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 9. Per-owner team cap (max 3 teams per GitHub user) prevents registration spam
  let capReg = createEmptyRegistry(NOW_MS);
  const spamUser = { id: 7777, login: "spam-bot" };
  for (const slug of ["team-one", "team-two", "team-three"]) {
    const r = evaluateTeamRegistration({
      registry: capReg,
      githubUser: spamUser,
      form: parseRegistrationIssueBody(buildIssueFormBody({ slug })),
      nowMs: NOW_MS,
    });
    assert.strictEqual(r.ok, true);
    capReg = r.nextRegistry;
  }
  const fourth = evaluateTeamRegistration({
    registry: capReg,
    githubUser: spamUser,
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "team-four" })),
    nowMs: NOW_MS,
  });
  assert.strictEqual(fourth.ok, false);
  assert.ok(fourth.errors.some((e) => e.code === "OWNER_TEAM_LIMIT_EXCEEDED"));
  // Updating an existing owned team still succeeds at the cap
  const updateAtCap = evaluateTeamRegistration({
    registry: capReg,
    githubUser: spamUser,
    form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "team-one", bio: "updated bio" })),
    nowMs: NOW_MS + 1000,
  });
  assert.strictEqual(updateAtCap.ok, true);
  assert.strictEqual(updateAtCap.action, "updated");

  // 10. Unified team slug rules: uppercase/dots/hyphens/underscores up to 64 chars pass;
  //     "..", leading "."/"-"/"_", and > 64 chars are rejected
  const slug64 = "A" + "a.b_c-d".repeat(9); // 1 + 63 = 64 chars
  assert.strictEqual(slug64.length, 64);
  const validSlugs = ["a", "Team.Alpha_01-RC", slug64];
  let slugReg = createEmptyRegistry(NOW_MS);
  for (let i = 0; i < validSlugs.length; i += 1) {
    const s = validSlugs[i];
    assert.strictEqual(isValidTeamSlug(s), true, `Expected valid slug "${s}"`);
    const r = evaluateTeamRegistration({
      registry: slugReg,
      githubUser: { id: 8100 + i, login: `slug-user-${i}` },
      form: parseRegistrationIssueBody(buildIssueFormBody({ slug: s })),
      nowMs: NOW_MS,
    });
    assert.strictEqual(r.ok, true, `Expected registration pass for "${s}": ${JSON.stringify(r.errors)}`);
    slugReg = r.nextRegistry;
  }
  const invalidSlugs = ["team..bad", "..", ".leading-dot", "-leading-dash", "_leading-under", `${slug64}x`];
  for (const bad of invalidSlugs) {
    assert.strictEqual(isValidTeamSlug(bad), false, `Expected invalid slug "${bad}"`);
    const r = evaluateTeamRegistration({
      registry: slugReg,
      githubUser: { id: 8200, login: "bad-slug-user" },
      form: parseRegistrationIssueBody(buildIssueFormBody({ slug: bad })),
      nowMs: NOW_MS,
    });
    assert.strictEqual(r.ok, false, `Expected registration rejection for "${bad}"`);
    assert.ok(r.errors.some((e) => e.code === "INVALID_TEAM_SLUG"), `Missing INVALID_TEAM_SLUG for "${bad}"`);
  }

  // 11. OWNER_HASH_PEPPER changes computeOwnerHash deterministically via HMAC-SHA256
  const unpeppered = computeOwnerHash(5005, "");
  const pepperedA = computeOwnerHash(5005, "arena-secret-pepper-v1");
  const pepperedA2 = computeOwnerHash(5005, "arena-secret-pepper-v1");
  const pepperedB = computeOwnerHash(5005, "arena-secret-pepper-v2");
  assert.match(unpeppered, /^[0-9a-f]{32}$/);
  assert.match(pepperedA, /^[0-9a-f]{32}$/);
  assert.strictEqual(pepperedA, pepperedA2, "peppered ownerHash must be deterministic");
  assert.notStrictEqual(pepperedA, unpeppered, "pepper must change ownerHash");
  assert.notStrictEqual(pepperedA, pepperedB, "distinct peppers must produce distinct ownerHash");

  const prevPepperEnv = process.env.OWNER_HASH_PEPPER;
  try {
    process.env.OWNER_HASH_PEPPER = "arena-secret-pepper-v1";
    assert.strictEqual(computeOwnerHash(5005), pepperedA, "OWNER_HASH_PEPPER env must be honored");
    const envEval = evaluateTeamRegistration({
      registry: createEmptyRegistry(NOW_MS),
      githubUser: { id: 5005, login: "peppered-dev" },
      form: parseRegistrationIssueBody(buildIssueFormBody({ slug: "peppered.team-1" })),
      nowMs: NOW_MS,
    });
    assert.strictEqual(envEval.ok, true);
    assert.strictEqual(envEval.record.ownerHash, pepperedA);
  } finally {
    if (prevPepperEnv === undefined) delete process.env.OWNER_HASH_PEPPER;
    else process.env.OWNER_HASH_PEPPER = prevPepperEnv;
  }

  // 12. Concise trilingual (EN / ZH / KO) Issue Form parsing & trilingual bot replies
  const trilingualBody = [
    "### Team ID / 队伍标识 / 팀 ID (team)",
    "",
    "seoul-drift-01",
    "",
    "### Bio (Optional) / 简介（可选） / 소개 (선택)",
    "",
    "PPO agent trained locally",
    "",
    "### Rules / 规则 / 규칙",
    "",
    "- [x] I agree to ReKart Arena rules & fair-play policy / 同意赛事规则与公平竞赛要求 / 대회 규칙 및 공정 경쟁 규정에 동의합니다",
  ].join("\n");
  const parsedTri = parseRegistrationIssueBody(trilingualBody);
  assert.strictEqual(parsedTri.teamSlug, "seoul-drift-01");
  assert.strictEqual(parsedTri.bio, "PPO agent trained locally");
  assert.strictEqual(parsedTri.rulesAccepted, true);

  const koOnlyBody = [
    "### 팀 식별자 (team)",
    "",
    "hanriver-ai",
    "",
    "### 팀 소개 (선택)",
    "",
    "없음",
    "",
    "### 규칙 동의",
    "",
    "- [x] 동의합니다",
  ].join("\n");
  const parsedKo = parseRegistrationIssueBody(koOnlyBody);
  assert.strictEqual(parsedKo.teamSlug, "hanriver-ai");
  assert.strictEqual(parsedKo.bio, "");
  assert.strictEqual(parsedKo.rulesAccepted, true);

  const triOk = evaluateTeamRegistration({
    registry: createEmptyRegistry(NOW_MS),
    githubUser: { id: 6006, login: "secret-kr-user" },
    form: parsedTri,
    nowMs: NOW_MS,
  });
  assert.strictEqual(triOk.ok, true);
  assert.ok(triOk.commentMarkdown.includes("Registered"));
  assert.ok(triOk.commentMarkdown.includes("报名成功"));
  assert.ok(triOk.commentMarkdown.includes("등록 완료"));
  assert.strictEqual(triOk.commentMarkdown.includes("secret-kr-user"), false);

  const triFail = evaluateTeamRegistration({
    registry: triOk.nextRegistry,
    githubUser: { id: 6007, login: "another-user" },
    form: { teamSlug: "seoul-drift-01", bio: "", rulesAccepted: false },
    nowMs: NOW_MS,
  });
  assert.strictEqual(triFail.ok, false);
  assert.ok(triFail.commentMarkdown.includes("Registration Failed"));
  assert.ok(triFail.commentMarkdown.includes("报名未通过"));
  assert.ok(triFail.commentMarkdown.includes("신청 반려"));
  assert.ok(triFail.commentMarkdown.includes("already taken") && triFail.commentMarkdown.includes("이미 사용 중"));
  assert.strictEqual(triFail.commentMarkdown.includes("secret-kr-user"), false);

  // 13. Weekly Random 3-Track Rotation (UTC+8 boundaries, idempotency, without-replacement & cycle reset)
  const poolsDoc = JSON.parse(fs.readFileSync(DEFAULT_TRACK_POOLS_PATH, "utf8"));
  const liveWeekly = JSON.parse(fs.readFileSync(DEFAULT_WEEKLY_TRACKS_PATH, "utf8"));
  assert.strictEqual(liveWeekly.schema, WEEKLY_TRACKS_SCHEMA);
  assert.strictEqual(liveWeekly.tracksPerWeek, WEEKLY_TRACK_COUNT);
  assert.strictEqual(liveWeekly.computePoints, WEEKLY_COMPUTE_POINTS);
  assert.strictEqual(liveWeekly.currentWeek.tracks.length, 3);
  assert.strictEqual(liveWeekly.currentWeek.tracks.includes("village_R01"), false);
  assert.strictEqual(new Set(liveWeekly.currentWeek.tracks).size, 3);

  const w1Ms = Date.parse("2026-12-14T00:05:00+08:00");
  const w1Win = resolveUtc8WeekWindow(w1Ms);
  assert.strictEqual(w1Win.weekId, "2026-W51");
  assert.strictEqual(w1Win.startsAt, "2026-12-14T00:00:00+08:00");
  assert.strictEqual(w1Win.endsAt, "2026-12-21T00:00:00+08:00");

  const r1 = advanceWeeklyTracksDoc({ existingDoc: null, trackPoolsDoc: poolsDoc, nowMs: w1Ms });
  assert.strictEqual(r1.changed, true);
  assert.strictEqual(r1.doc.currentWeek.tracks.length, 3);
  // Same week is idempotent
  const r1Again = advanceWeeklyTracksDoc({
    existingDoc: r1.doc,
    trackPoolsDoc: poolsDoc,
    nowMs: Date.parse("2026-12-19T23:59:00+08:00"),
  });
  assert.strictEqual(r1Again.changed, false);
  // Next week draws 3 distinct tracks with zero overlap and archives previous week
  const r2 = advanceWeeklyTracksDoc({
    existingDoc: r1.doc,
    trackPoolsDoc: poolsDoc,
    nowMs: Date.parse("2026-12-21T00:01:00+08:00"),
  });
  assert.strictEqual(r2.changed, true);
  assert.strictEqual(r2.doc.currentWeek.weekId, "2026-W52");
  assert.strictEqual(r2.doc.history.length, 1);
  assert.strictEqual(r2.doc.history[0].weekId, "2026-W51");
  const overlap = r2.doc.currentWeek.tracks.filter((id) => r1.doc.currentWeek.tracks.includes(id));
  assert.strictEqual(overlap.length, 0, "consecutive weekly draws must not overlap");

  // Exhaust cycle (<3 remaining -> cycle increments cleanly)
  const nearlyExhausted = {
    ...r2.doc,
    usedTrackIds: poolsDoc.allNormalRaceTracks.tracks.filter((id) => id !== "village_R01").slice(0, 138),
  };
  const rReset = advanceWeeklyTracksDoc({
    existingDoc: nearlyExhausted,
    trackPoolsDoc: poolsDoc,
    nowMs: Date.parse("2026-12-28T00:01:00+08:00"),
  });
  assert.strictEqual(rReset.doc.cycle, 2);
  assert.strictEqual(rReset.doc.usedTrackIds.length, 3);

  console.log("PASS test-registry (13/13 team registration & weekly-tracks suites green)");
}

main();
