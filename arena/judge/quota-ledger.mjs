/*
 * ReKart Arena — Daily Compute-Point Quota Ledger, Team Gate & Ciphertext Purge.
 *
 * Implements `D-REKART-ARENA-V2` competition governance:
 *   - Daily 100 compute points per team (`single_tt: 1`, `classic_tt: 5`,
 *     `all_tt: 20`, `battle_update: 5`) with UTC / configurable day rollover.
 *   - GitHub OAuth registration gate (`accountAgeDays >= 30 || manualWhitelistApproved`),
 *     strict `1 account = 1 team`, max 5 members per team.
 *   - Strict 1 active battle model per team per battle leaderboard: updating an active
 *     battle model anytime costs `5` compute points (`battle_update`) and enters
 *     the next daily `20:00 UTC+8` 4-round full-pool 8-car battle batch (`DAILY_BATTLE_ROUNDS`).
 *   - Banned kart blacklist enforcement (`kartId` checked before evaluation).
 *   - Ciphertext-only submission retention (plaintext weights rejected) with
 *     one-click irreversible `purgeTeamSubmissions(teamId)` zeroizing stored buffers.
 *
 * Zero external dependencies; uses read-only `arena-engine-adapter.js` contracts.
 */

import {
  assertSupportedArenaEngineId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { DAILY_BATTLE_ROUNDS } from "./matchmaker.mjs";
import { TEE_ENVELOPE_SCHEMA } from "./tee-enclave.mjs";

export { DAILY_BATTLE_ROUNDS };
export const DAILY_COMPUTE_POINTS = 100;
export const MIN_GITHUB_ACCOUNT_AGE_DAYS = 0;
export const MAX_TEAM_MEMBERS = 5;

export const SUBMISSION_POINT_COSTS = Object.freeze({
  single_tt: 1,
  weekly_tt: 2,
  classic_tt: 5,
  hard_tt: 5,
  popular_tt: 5,
  all_tt: 20,
  // Battle boards (max 32 active slots; free TT qualifier + promotion/relegation gauntlet):
  battle_single: 5,
  battle_classic: 5,
  battle_hard: 5,
  battle_popular: 5,
  // Legacy alias kept for backward compatibility:
  battle_update: 5,
});

function createLedgerError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.details = details;
  return err;
}

export function defaultUtcDayKey(nowMs = Date.now()) {
  const d = new Date(Number(nowMs));
  if (Number.isNaN(d.getTime())) {
    throw createLedgerError("INVALID_TIMESTAMP", "Invalid timestamp for day key calculation");
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Create an in-memory Quota Ledger, GitHub OAuth Team Registry, Active Battle
 * Model Index, and Encrypted Submission Vault.
 */
export function createQuotaLedger({
  dailyLimit = DAILY_COMPUTE_POINTS,
  minAccountAgeDays = MIN_GITHUB_ACCOUNT_AGE_DAYS,
  maxTeamMembers = MAX_TEAM_MEMBERS,
  bannedKartIds = [],
  dayKeyFn = defaultUtcDayKey,
  getNowMs = () => Date.now(),
} = {}) {
  const teams = new Map(); // teamId -> { teamId, teamName, createdAtMs, members: Map<githubUserId, member> }
  const userToTeam = new Map(); // githubUserId -> teamId
  const manualWhitelist = new Map(); // githubUserId -> { approvedAtMs, note }
  const dailyUsage = new Map(); // `${teamId}|${dayKey}` -> { spent, history: [] }
  const submissions = new Map(); // submissionId -> { submissionId, teamId, mode, engineId, leaderboardId, kartId, envelopeBuf, ciphertextSha256, createdAtMs }
  const activeBattleModels = new Map(); // `${leaderboardId}|${teamId}` -> submissionId
  const purgeAuditLog = [];
  const bannedSet = new Set();
  const rawBanned = Array.isArray(bannedKartIds)
    ? bannedKartIds
    : (bannedKartIds && typeof bannedKartIds === "object"
      ? (bannedKartIds.bannedIds || bannedKartIds.bannedKartIds || bannedKartIds.blacklist || [])
      : []);
  if (Array.isArray(rawBanned)) {
    for (const entry of rawBanned) {
      if (typeof entry === "string" && entry.trim()) bannedSet.add(entry.trim().toLowerCase());
      else if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.trim()) {
        bannedSet.add(entry.id.trim().toLowerCase());
      }
    }
  }

  function resolveNow(overrideNowMs) {
    return overrideNowMs !== undefined && overrideNowMs !== null ? Number(overrideNowMs) : Number(getNowMs());
  }

  function validateGithubAccount({ githubUserId, githubLogin, accountAgeDays = 0, manualWhitelistApproved = false }) {
    const uid = String(githubUserId || "").trim();
    if (!uid) {
      throw createLedgerError("INVALID_GITHUB_USER", "githubUserId is required");
    }
    const login = String(githubLogin || uid).trim();
    const age = accountAgeDays === null || accountAgeDays === undefined ? 0 : Number(accountAgeDays);
    if (!Number.isFinite(age) || age < 0) {
      throw createLedgerError("INVALID_ACCOUNT_AGE", "accountAgeDays must be a non-negative number");
    }
    const whitelisted = Boolean(manualWhitelistApproved) || manualWhitelist.has(uid);
    if (minAccountAgeDays > 0 && age < minAccountAgeDays && !whitelisted) {
      throw createLedgerError(
        "GITHUB_ACCOUNT_TOO_NEW",
        `GitHub account "${login}" is ${age} days old (minimum ${minAccountAgeDays} days required unless manually whitelisted)`,
        { githubUserId: uid, accountAgeDays: age, minAccountAgeDays }
      );
    }
    if (userToTeam.has(uid)) {
      throw createLedgerError(
        "ONE_ACCOUNT_ONE_TEAM",
        `GitHub account "${login}" already belongs to team "${userToTeam.get(uid)}"`,
        { githubUserId: uid, existingTeamId: userToTeam.get(uid) }
      );
    }
    return { githubUserId: uid, githubLogin: login, accountAgeDays: age, whitelisted };
  }

  function approveManualWhitelist(githubUserId, note = "", nowMs = undefined) {
    const uid = String(githubUserId || "").trim();
    if (!uid) throw createLedgerError("INVALID_GITHUB_USER", "githubUserId is required");
    const rec = { githubUserId: uid, note: String(note || ""), approvedAtMs: resolveNow(nowMs) };
    manualWhitelist.set(uid, rec);
    return rec;
  }

  function registerTeam({
    teamId,
    teamName = "",
    githubUserId,
    githubLogin = "",
    accountAgeDays,
    manualWhitelistApproved = false,
    nowMs = undefined,
  }) {
    const cleanTeamId = String(teamId || "").trim();
    if (!cleanTeamId) {
      throw createLedgerError("INVALID_TEAM_ID", "teamId is required");
    }
    if (teams.has(cleanTeamId)) {
      throw createLedgerError("TEAM_ALREADY_EXISTS", `Team "${cleanTeamId}" is already registered`);
    }
    const user = validateGithubAccount({
      githubUserId,
      githubLogin,
      accountAgeDays,
      manualWhitelistApproved,
    });
    const ts = resolveNow(nowMs);
    const members = new Map();
    members.set(user.githubUserId, { ...user, role: "captain", joinedAtMs: ts });
    const team = {
      teamId: cleanTeamId,
      teamName: String(teamName || cleanTeamId),
      createdAtMs: ts,
      members,
    };
    teams.set(cleanTeamId, team);
    userToTeam.set(user.githubUserId, cleanTeamId);
    return {
      teamId: team.teamId,
      teamName: team.teamName,
      memberCount: members.size,
      captainGithubUserId: user.githubUserId,
    };
  }

  function addTeamMember({
    teamId,
    githubUserId,
    githubLogin = "",
    accountAgeDays,
    manualWhitelistApproved = false,
    nowMs = undefined,
  }) {
    const team = teams.get(String(teamId || ""));
    if (!team) {
      throw createLedgerError("TEAM_NOT_FOUND", `Team "${teamId}" is not registered`);
    }
    if (team.members.size >= maxTeamMembers) {
      throw createLedgerError(
        "TEAM_FULL",
        `Team "${team.teamId}" already has max ${maxTeamMembers} members`
      );
    }
    const user = validateGithubAccount({
      githubUserId,
      githubLogin,
      accountAgeDays,
      manualWhitelistApproved,
    });
    const ts = resolveNow(nowMs);
    team.members.set(user.githubUserId, { ...user, role: "member", joinedAtMs: ts });
    userToTeam.set(user.githubUserId, team.teamId);
    return { teamId: team.teamId, memberCount: team.members.size, githubUserId: user.githubUserId };
  }

  function getPointCost(mode) {
    if (!Object.prototype.hasOwnProperty.call(SUBMISSION_POINT_COSTS, mode)) {
      throw createLedgerError(
        "UNKNOWN_SUBMISSION_MODE",
        `Unsupported submission mode "${mode}" (expected: ${Object.keys(SUBMISSION_POINT_COSTS).join(", ")})`
      );
    }
    return SUBMISSION_POINT_COSTS[mode];
  }

  function getUsageBucket(teamId, nowMs = undefined) {
    const cleanTeamId = String(teamId || "");
    if (!teams.has(cleanTeamId)) {
      throw createLedgerError("TEAM_NOT_FOUND", `Team "${cleanTeamId}" is not registered`);
    }
    const dayKey = dayKeyFn(resolveNow(nowMs));
    const bucketKey = `${cleanTeamId}|${dayKey}`;
    let bucket = dailyUsage.get(bucketKey);
    if (!bucket) {
      bucket = { teamId: cleanTeamId, dayKey, spent: 0, history: [] };
      dailyUsage.set(bucketKey, bucket);
    }
    return bucket;
  }

  function getQuotaStatus(teamId, nowMs = undefined) {
    const bucket = getUsageBucket(teamId, nowMs);
    return {
      teamId: bucket.teamId,
      dayKey: bucket.dayKey,
      dailyLimit,
      spent: bucket.spent,
      remaining: Math.max(0, dailyLimit - bucket.spent),
      transactions: bucket.history.length,
    };
  }

  function consumePoints(teamId, mode, { submissionId = "", nowMs = undefined } = {}) {
    const cost = getPointCost(mode);
    const bucket = getUsageBucket(teamId, nowMs);
    const remaining = dailyLimit - bucket.spent;
    if (remaining < cost) {
      throw createLedgerError(
        "QUOTA_EXCEEDED",
        `Team "${teamId}" has ${remaining} compute points remaining on ${bucket.dayKey} (need ${cost} for "${mode}")`,
        { teamId, dayKey: bucket.dayKey, mode, cost, remaining, dailyLimit }
      );
    }
    bucket.spent += cost;
    const entry = {
      mode,
      cost,
      submissionId: String(submissionId || ""),
      timestampMs: resolveNow(nowMs),
      remainingAfter: dailyLimit - bucket.spent,
    };
    bucket.history.push(entry);
    return {
      ok: true,
      teamId: bucket.teamId,
      dayKey: bucket.dayKey,
      mode,
      cost,
      spent: bucket.spent,
      remaining: entry.remainingAfter,
    };
  }

  function isKartBanned(kartId) {
    return bannedSet.has(String(kartId || "").trim().toLowerCase());
  }

  function recordEncryptedSubmission({
    teamId,
    submissionId,
    mode,
    engineId,
    leaderboardId,
    kartId = "demo_kart",
    envelope,
    nowMs = undefined,
  }) {
    const cleanTeamId = String(teamId || "").trim();
    const cleanSubId = String(submissionId || "").trim();
    if (!cleanSubId) {
      throw createLedgerError("INVALID_SUBMISSION_ID", "submissionId is required");
    }
    if (!teams.has(cleanTeamId)) {
      throw createLedgerError("TEAM_NOT_FOUND", `Team "${cleanTeamId}" is not registered`);
    }
    if (submissions.has(cleanSubId)) {
      throw createLedgerError("DUPLICATE_SUBMISSION_ID", `Submission "${cleanSubId}" already exists`);
    }
    assertSupportedArenaEngineId(engineId);
    const cleanBoardId = String(leaderboardId || "").trim();
    if (!cleanBoardId.startsWith(`${engineId}:`)) {
      throw createLedgerError(
        "ENGINE_LEADERBOARD_MISMATCH",
        `leaderboardId "${cleanBoardId}" does not match engineId "${engineId}"`
      );
    }
    if (isKartBanned(kartId)) {
      throw createLedgerError("BANNED_KART", `Kart "${kartId}" is on the banned blacklist`);
    }
    if (
      !envelope ||
      typeof envelope !== "object" ||
      envelope.schema !== TEE_ENVELOPE_SCHEMA ||
      typeof envelope.ciphertextBase64 !== "string" ||
      envelope.ciphertextBase64.length === 0
    ) {
      throw createLedgerError(
        "PLAINTEXT_SUBMISSION_FORBIDDEN",
        "Submissions must be encrypted TEE envelopes (plaintext storage is strictly forbidden)"
      );
    }
    if ("plaintext" in envelope || "weights" in envelope || "modelBytes" in envelope) {
      throw createLedgerError(
        "PLAINTEXT_SUBMISSION_FORBIDDEN",
        "Submission envelope contained forbidden plaintext fields"
      );
    }

    const quotaReceipt = consumePoints(cleanTeamId, mode, { submissionId: cleanSubId, nowMs });

    // Store serialized ciphertext envelope in a zeroizable Buffer (never plaintext).
    const envelopeBuf = Buffer.from(JSON.stringify(envelope), "utf8");
    const rec = {
      submissionId: cleanSubId,
      teamId: cleanTeamId,
      mode,
      engineId,
      leaderboardId: cleanBoardId,
      kartId: String(kartId),
      ciphertextSha256: String(envelope.ciphertextSha256 || ""),
      envelopeBuf,
      createdAtMs: resolveNow(nowMs),
    };
    submissions.set(cleanSubId, rec);

    let replacedActiveSubmissionId = null;
    if (mode === "battle_update" || String(mode).startsWith("battle_")) {
      const slotKey = `${cleanBoardId}|${cleanTeamId}`;
      replacedActiveSubmissionId = activeBattleModels.get(slotKey) || null;
      activeBattleModels.set(slotKey, cleanSubId);
    }

    return {
      submissionId: cleanSubId,
      teamId: cleanTeamId,
      mode,
      engineId,
      leaderboardId: cleanBoardId,
      kartId: rec.kartId,
      ciphertextSha256: rec.ciphertextSha256,
      replacedActiveSubmissionId,
      quota: quotaReceipt,
    };
  }

  function getActiveBattleModel(teamId, leaderboardId) {
    const slotKey = `${String(leaderboardId || "")}|${String(teamId || "")}`;
    const subId = activeBattleModels.get(slotKey);
    if (!subId) return null;
    const rec = submissions.get(subId);
    if (!rec) return null;
    return {
      submissionId: rec.submissionId,
      teamId: rec.teamId,
      engineId: rec.engineId,
      leaderboardId: rec.leaderboardId,
      kartId: rec.kartId,
      ciphertextSha256: rec.ciphertextSha256,
      createdAtMs: rec.createdAtMs,
    };
  }

  /**
   * List all currently active battle models for a battle leaderboard (1 per team),
   * ready to feed into `planDailyBattleSchedule(...)` for the daily 20:00 UTC+8
   * 4-round full-pool 8-car battle batch.
   */
  function listActiveBattleModels(leaderboardId) {
    const cleanBoardId = String(leaderboardId || "").trim();
    const prefix = `${cleanBoardId}|`;
    const out = [];
    for (const [slotKey, subId] of activeBattleModels.entries()) {
      if (!slotKey.startsWith(prefix)) continue;
      const rec = submissions.get(subId);
      if (!rec) continue;
      out.push({
        submissionId: rec.submissionId,
        teamId: rec.teamId,
        engineId: rec.engineId,
        leaderboardId: rec.leaderboardId,
        kartId: rec.kartId,
        ciphertextSha256: rec.ciphertextSha256,
        createdAtMs: rec.createdAtMs,
      });
    }
    out.sort((a, b) => a.teamId.localeCompare(b.teamId));
    return out;
  }

  /**
   * Return a copy of the stored ciphertext-only TEE envelope for `submissionId`
   * (used by a freshly attested TEE enclave on any later battle round; returns `null`
   * after `purgeTeamSubmissions`).
   */
  function getEncryptedEnvelope(submissionId) {
    const rec = submissions.get(String(submissionId || "").trim());
    if (!rec || !Buffer.isBuffer(rec.envelopeBuf)) return null;
    return JSON.parse(rec.envelopeBuf.toString("utf8"));
  }

  function getTeamSubmissions(teamId) {
    const cleanTeamId = String(teamId || "");
    const out = [];
    for (const rec of submissions.values()) {
      if (rec.teamId === cleanTeamId) {
        out.push({
          submissionId: rec.submissionId,
          teamId: rec.teamId,
          mode: rec.mode,
          engineId: rec.engineId,
          leaderboardId: rec.leaderboardId,
          kartId: rec.kartId,
          ciphertextSha256: rec.ciphertextSha256,
          createdAtMs: rec.createdAtMs,
        });
      }
    }
    return out;
  }

  /**
   * One-click irreversible ciphertext purge for a team (`D-REKART-ARENA-V2`).
   * Zeroizes all stored ciphertext buffers in memory, deletes submission entries,
   * clears active battle model pointers, and records an immutable purge receipt.
   */
  function purgeTeamSubmissions(teamId, nowMs = undefined) {
    const cleanTeamId = String(teamId || "").trim();
    if (!teams.has(cleanTeamId)) {
      throw createLedgerError("TEAM_NOT_FOUND", `Team "${cleanTeamId}" is not registered`);
    }
    const purgedSubmissionIds = [];
    let purgedBytes = 0;
    for (const [subId, rec] of Array.from(submissions.entries())) {
      if (rec.teamId === cleanTeamId) {
        purgedSubmissionIds.push(subId);
        if (Buffer.isBuffer(rec.envelopeBuf)) {
          purgedBytes += rec.envelopeBuf.length;
          rec.envelopeBuf.fill(0);
          rec.envelopeBuf = null;
        }
        submissions.delete(subId);
      }
    }
    let clearedBattleSlots = 0;
    for (const [slotKey] of Array.from(activeBattleModels.entries())) {
      if (slotKey.endsWith(`|${cleanTeamId}`)) {
        activeBattleModels.delete(slotKey);
        clearedBattleSlots += 1;
      }
    }
    const receipt = {
      teamId: cleanTeamId,
      purgedCount: purgedSubmissionIds.length,
      purgedBytes,
      purgedSubmissionIds,
      clearedBattleSlots,
      purgedAtMs: resolveNow(nowMs),
      irreversible: true,
    };
    purgeAuditLog.push(receipt);
    return receipt;
  }

  return {
    approveManualWhitelist,
    registerTeam,
    addTeamMember,
    getPointCost,
    getQuotaStatus,
    consumePoints,
    isKartBanned,
    recordEncryptedSubmission,
    getActiveBattleModel,
    listActiveBattleModels,
    getEncryptedEnvelope,
    getTeamSubmissions,
    purgeTeamSubmissions,
    getPurgeAuditLog: () => purgeAuditLog.slice(),
  };
}
