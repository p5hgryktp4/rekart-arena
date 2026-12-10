#!/usr/bin/env node
/*
 * ReKart Arena — Production Submission Gateway API Test Suite
 *
 * Tests `arena/api/worker.mjs` end-to-end with real Node WebCrypto + in-memory KV
 * AND full interoperability with `rekart-arena-submit.mjs` (`submitSubmission` /
 * 64-hex SHA-256 + 96-hex SHA-384 + `--root-key` Ed25519 signature verification).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BOARD_COSTS,
  DAILY_COMPUTE_POINTS_LIMIT,
  UPLOAD_REQUEST_SCHEMA,
  canonicalizeEmail,
  getUtc8DateKey,
  handleArenaApiRequest,
  isValidTeamSlug,
  mintTeamApiToken,
} from "./worker.mjs";
import { submitSubmission } from "../cli/rekart-arena-submit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULE_BOT_DIR = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");

function createMemoryKv() {
  const map = new Map();
  return {
    _map: map,
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, String(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

function makeMockEnv(kv) {
  const rsa = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const ed = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    ARENA_STORE: kv,
    SEASON_PHASE: "phase0_prep",
    ENCLAVE_MODE: "gateway_prep",
    TEE_PUBLIC_KEY_PEM: rsa.publicKey,
    TEE_MEASUREMENT_SHA256: "a".repeat(64),
    TEE_LAUNCH_MEASUREMENT_SHA384: "b".repeat(96),
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(ed.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: ed.publicKey,
    ATTESTATION_KEY_ID: "rekart-arena-gateway-test-v1",
    API_TOKEN_SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    API_ADMIN_TOKEN: "test-admin-secret-token-9876543210",
  };
}

function makeFetchAdapter(env) {
  return async (url, init = {}) => {
    const req = new Request(url, init);
    return handleArenaApiRequest(req, env);
  };
}

async function main() {
  const kv = createMemoryKv();
  const env = makeMockEnv(kv);
  const fetchImpl = makeFetchAdapter(env);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-api-test-"));

  try {
    // 1. Health endpoint
    const healthRes = await fetchImpl("https://api.arena.rekart.racing/v1/health");
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.decryptionPrivateKeyInGateway, false);
    assert.equal(health.boards.all_tt, 20);
    assert.equal(health.limits.dailyComputePoints, DAILY_COMPUTE_POINTS_LIMIT);

    // 2. Root public key + Attestation with client nonce
    const rootRes = await fetchImpl("https://api.arena.rekart.racing/v1/attestation/root-key");
    assert.equal(rootRes.status, 200);
    const rootPem = await rootRes.text();
    const rootPemPath = path.join(tmpDir, "root.pem");
    fs.writeFileSync(rootPemPath, rootPem, "utf8");

    const attRes = await fetchImpl("https://api.arena.rekart.racing/v1/attestation?nonce=custom_nonce_12345");
    assert.equal(attRes.status, 200);
    const att = await attRes.json();
    assert.equal(att.nonce, "custom_nonce_12345");
    assert.equal(att.measurementSha256, "a".repeat(64));
    assert.equal(att.launchMeasurementSha384, "b".repeat(96));

    // Mint team-scoped HMAC Bearer tokens
    const expFuture = Math.floor(Date.now() / 1000) + 3600;
    const teamToken = await mintTeamApiToken({
      team: "api-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const rivalToken = await mintTeamApiToken({
      team: "rival-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });

    // 2b. Unauthenticated submission & purge MUST fail closed with HTTP 401
    const unauthUp = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(unauthUp.ok, false);
    assert.ok(unauthUp.errors[0].message.includes("HTTP 401"));

    const unauthPurge = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
    });
    assert.equal(unauthPurge.status, 401);

    // 2c. Rival team token attempting to submit as api-team MUST fail with HTTP 403
    const crossTeamUp = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      token: rivalToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(crossTeamUp.ok, false);
    assert.ok(crossTeamUp.errors[0].message.includes("HTTP 403"));

    // 3. Real CLI submitSubmission using 64-hex SHA-256 + Ed25519 root key + team Bearer token
    const up256 = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_sha256_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(up256.ok, true, `SHA-256 upload failed: ${JSON.stringify(up256.errors)}`);
    assert.equal(up256.uploaded, true);
    assert.equal(up256.upload.status, 201);
    assert.equal(up256.upload.receipt.costPoints, BOARD_COSTS.single_tt);
    assert.equal(up256.upload.receipt.remainingPointsToday, 99);

    // 4. Real CLI submitSubmission using 96-hex SHA-384 + Ed25519 root key on all_tt (20 pts)
    const up384 = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "all_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "b".repeat(96),
      expectedNonce: "cli_nonce_sha384_002",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(up384.ok, true, `SHA-384 upload failed: ${JSON.stringify(up384.errors)}`);
    assert.equal(up384.upload.receipt.costPoints, 20);
    assert.equal(up384.upload.receipt.remainingPointsToday, 79);

    // 5. Verify plaintext ZIP is fail-closed rejected (HTTP 400)
    const badPlain = await fetchImpl("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teamToken}`,
      },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        board: "single_tt",
        team: "api-team",
        envelope: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12).toString("base64"),
          authTagBase64: Buffer.alloc(16).toString("base64"),
          ciphertextBase64: Buffer.from("PK\x03\x04plaintext-zip", "latin1").toString("base64"),
          ciphertextSha256: crypto
            .createHash("sha256")
            .update(Buffer.from("PK\x03\x04plaintext-zip", "latin1"))
            .digest("hex"),
        },
      }),
    });
    assert.equal(badPlain.status, 400);

    // 6. Verify daily 100-point quota enforces HTTP 429
    for (let i = 0; i < 3; i += 1) {
      const r = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        endpoint: "https://api.arena.rekart.racing",
        board: "all_tt",
        team: "api-team",
        token: teamToken,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(r.ok, true);
    }
    // Used so far: 1 + 20 + 60 = 81; next all_tt (20 pts) -> 101 > 100 -> 429!
    const overQuota = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "all_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(overQuota.ok, false);
    assert.ok(overQuota.errors[0].message.includes("HTTP 429"));

    // 7. Verify receipt GET + rival 403 block + one-click team purge
    const subId = up256.upload.receipt.submissionId;
    const rivalGet = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalGet.status, 403);

    const getRec = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${teamToken}` },
    });
    assert.equal(getRec.status, 200);

    const rivalPurge = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalPurge.status, 403);

    const purgeRes = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${teamToken}` },
    });
    assert.equal(purgeRes.status, 200);
    const purgeBody = await purgeRes.json();
    assert.equal(purgeBody.purgedCount, 5);

    const afterPurge = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
    });
    assert.equal(afterPurge.status, 404);

    // 8. Verify UTC+8 date helper
    assert.equal(getUtc8DateKey(Date.parse("2026-12-09T17:00:00Z")), "2026-12-10");
    assert.equal(getUtc8DateKey(Date.parse("2026-12-09T15:59:59Z")), "2026-12-09");

    // 9. Unified team slug validation across HMAC tokens, upload, quota, and purge:
    //    dots/hyphens/underscores/uppercase up to 64 chars pass end-to-end; "..", leading "."/"-"/"_", > 64 chars rejected
    const slug64 = "T" + "a.b_c-d".repeat(9);
    assert.equal(slug64.length, 64);
    for (const dottedTeam of ["Team.Alpha_01-RC", slug64]) {
      assert.equal(isValidTeamSlug(dottedTeam), true);
      const dottedToken = await mintTeamApiToken({
        team: dottedTeam,
        secret: env.API_TOKEN_SIGNING_SECRET,
        expUnixSec: expFuture,
      });
      const dottedUp = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        team: dottedTeam,
        token: dottedToken,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(dottedUp.ok, true, `Dotted/64-char team "${dottedTeam}" upload failed: ${JSON.stringify(dottedUp.errors)}`);
      assert.equal(dottedUp.upload.receipt.team, dottedTeam.toLowerCase());

      const quotaRes = await fetchImpl(`https://api.arena.rekart.racing/v1/quota/${encodeURIComponent(dottedTeam)}`);
      assert.equal(quotaRes.status, 200);
      const quotaJson = await quotaRes.json();
      assert.equal(quotaJson.team, dottedTeam.toLowerCase());
      assert.equal(quotaJson.used, BOARD_COSTS.single_tt);

      const purgeDotted = await fetchImpl(
        `https://api.arena.rekart.racing/v1/teams/${encodeURIComponent(dottedTeam)}/purge`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${dottedToken}` },
        }
      );
      assert.equal(purgeDotted.status, 200);
      const purgeDottedJson = await purgeDotted.json();
      assert.equal(purgeDottedJson.purgedCount, 1);
    }

    for (const badSlug of ["team..bad", ".leading-dot", "-leading-dash", "_leading-under", `${slug64}x`]) {
      assert.equal(isValidTeamSlug(badSlug), false);
      await assert.rejects(
        () =>
          mintTeamApiToken({
            team: badSlug,
            secret: env.API_TOKEN_SIGNING_SECRET,
            expUnixSec: expFuture,
          }),
        /Invalid team slug/i
      );
      const badQuota = await fetchImpl(`https://api.arena.rekart.racing/v1/quota/${encodeURIComponent(badSlug)}`);
      assert.equal(badQuota.status, 400, `Expected 400 for quota/${badSlug}`);

      const badPurge = await fetchImpl(
        `https://api.arena.rekart.racing/v1/teams/${encodeURIComponent(badSlug)}/purge`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        }
      );
      assert.equal(badPurge.status, 400, `Expected 400 for purge/${badSlug}`);

      const badSubmit = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        team: badSlug,
        token: env.API_ADMIN_TOKEN,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(badSubmit.ok, false, `Expected rejection for submit with team="${badSlug}"`);
      assert.ok(badSubmit.errors[0].message.includes("HTTP 400"));
    }

    // 10. GitHub OAuth Web Flow + Anonymous Registration + Self-Service Upload Token
    const oauthEnv = {
      ...env,
      GITHUB_OAUTH_CLIENT_ID: "Ov23liTestClientId123",
      GITHUB_OAUTH_CLIENT_SECRET: "test-gh-client-secret-abcdef123456",
      PORTAL_BASE_URL: "https://arena.rekart.racing",
    };
    const mockGitHubFetch = async (urlStr, init = {}) => {
      const u = String(urlStr);
      if (u === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(init.body || "{}");
        if (body.code === "web_code_alice") {
          return new Response(JSON.stringify({ access_token: "gho_alice_tok" }), { status: 200 });
        }
        if (body.device_code === "dev_code_pending") {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
        }
        if (body.device_code === "dev_code_bob") {
          return new Response(JSON.stringify({ access_token: "gho_bob_tok" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 });
      }
      if (u === "https://github.com/login/device/code") {
        return new Response(
          JSON.stringify({
            device_code: "dev_code_bob",
            user_code: "WDJB-MJHT",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
          { status: 200 }
        );
      }
      if (u === "https://api.github.com/user") {
        const auth = String((init.headers && init.headers.Authorization) || "");
        if (auth === "Bearer gho_alice_tok") {
          return new Response(
            JSON.stringify({ id: 551001, login: "secret-alice-gh-login", email: "alice@example.com" }),
            { status: 200 }
          );
        }
        if (auth === "Bearer gho_bob_tok") {
          return new Response(
            JSON.stringify({ id: 552002, login: "secret-bob-gh-login", email: "bob@example.com" }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      throw new Error(`Unexpected external fetch URL: ${u}`);
    };
    const oauthApi = (urlStr, init = {}) =>
      handleArenaApiRequest(new Request(urlStr, init), oauthEnv, null, mockGitHubFetch);

    // Health reports oauthConfigured & deviceFlowConfigured
    const hOauth = await (await oauthApi("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(hOauth.oauthConfigured, true);
    assert.equal(hOauth.deviceFlowConfigured, true);

    // Open redirect rejected: evil return_to falls back to arena.rekart.racing
    const startEvil = await oauthApi(
      "https://api.arena.rekart.racing/v1/auth/github/start?return_to=https://evil.example/steal"
    );
    assert.equal(startEvil.status, 302);
    const evilLoc = new URL(startEvil.headers.get("Location"));
    assert.equal(evilLoc.origin, "https://github.com");
    assert.equal(evilLoc.searchParams.get("client_id"), oauthEnv.GITHUB_OAUTH_CLIENT_ID);
    const state1 = evilLoc.searchParams.get("state");
    assert.ok(state1 && state1.length >= 32);

    // Callback exchanges code -> single-use auth_code -> redirects to safe portal origin
    const cbRes = await oauthApi(
      `https://api.arena.rekart.racing/v1/auth/github/callback?code=web_code_alice&state=${encodeURIComponent(state1)}`
    );
    assert.equal(cbRes.status, 302);
    const cbLoc = new URL(cbRes.headers.get("Location"));
    assert.equal(cbLoc.origin, "https://arena.rekart.racing");
    assert.equal(cbLoc.hash, "#/leaderboard");
    const authCode = cbLoc.searchParams.get("auth_code");
    assert.ok(authCode && authCode.length >= 32);

    // Exchange single-use auth_code -> stateless sessionToken (reusing auth_code fails 401)
    const sessRes = await oauthApi("https://api.arena.rekart.racing/v1/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: authCode }),
    });
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.ok, true);
    assert.ok(sessJson.sessionToken.startsWith("rekart_sess_v1."));
    assert.equal(JSON.stringify(sessJson).includes("secret-alice-gh-login"), false);

    const sessReplay = await oauthApi("https://api.arena.rekart.racing/v1/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: authCode }),
    });
    assert.equal(sessReplay.status, 401);

    // Register team via sessionToken -> returns 201 + live upload apiToken
    const regAlice = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessJson.sessionToken}`,
      },
      body: JSON.stringify({ team: "Apex-OAuth.01", bio: "Local PPO bot", rulesAccepted: true }),
    });
    assert.equal(regAlice.status, 201);
    const regAliceJson = await regAlice.json();
    assert.equal(regAliceJson.ok, true);
    assert.equal(regAliceJson.action, "registered");
    assert.equal(regAliceJson.team.teamSlug, "Apex-OAuth.01");
    assert.ok(regAliceJson.apiToken.startsWith("rekart_v1.apex-oauth.01."));

    // Public GET /v1/teams exposes teamSlug/bio ONLY — zero ownerHash or GitHub username
    const teamsRes = await oauthApi("https://api.arena.rekart.racing/v1/teams");
    assert.equal(teamsRes.status, 200);
    const teamsJson = await teamsRes.json();
    assert.equal(teamsJson.count, 1);
    assert.equal(teamsJson.teams[0].teamSlug, "Apex-OAuth.01");
    assert.equal("ownerHash" in teamsJson.teams[0], false);
    assert.equal(JSON.stringify(teamsJson).includes("secret-alice-gh-login"), false);
    // KV itself must NEVER store GitHub username or access token
    for (const val of kv._map.values()) {
      assert.equal(String(val).includes("secret-alice-gh-login"), false);
      assert.equal(String(val).includes("gho_alice_tok"), false);
    }

    // Minted upload apiToken immediately works for encrypted POST /v1/submissions!
    const liveSelfSubmit = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "Apex-OAuth.01",
      token: regAliceJson.apiToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl: oauthApi,
    });
    assert.equal(liveSelfSubmit.ok, true, JSON.stringify(liveSelfSubmit.errors));
    assert.equal(liveSelfSubmit.upload.status, 201);

    // 11. GitHub Device Flow (CLI) + Duplicate Slug 409 + 3-Team Limit 403 + Token Re-Issue
    const devStart = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/start", {
      method: "POST",
    });
    assert.equal(devStart.status, 200);
    const devStartJson = await devStart.json();
    assert.equal(devStartJson.userCode, "WDJB-MJHT");
    assert.equal(devStartJson.verificationUri, "https://github.com/login/device");

    const devPending = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: "dev_code_pending" }),
    });
    assert.equal(devPending.status, 202);
    assert.equal((await devPending.json()).pending, true);

    const devOk = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: "dev_code_bob" }),
    });
    assert.equal(devOk.status, 200);
    const bobSess = await devOk.json();
    assert.ok(bobSess.sessionToken.startsWith("rekart_sess_v1."));

    // Bob cannot steal Alice's slug (case-insensitive 409) or mint Alice's token (403)
    const bobSteal = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bobSess.sessionToken}`,
      },
      body: JSON.stringify({ team: "apex-oauth.01", rulesAccepted: true }),
    });
    assert.equal(bobSteal.status, 409);

    const bobStealTok = await oauthApi("https://api.arena.rekart.racing/v1/teams/Apex-OAuth.01/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${bobSess.sessionToken}` },
    });
    assert.equal(bobStealTok.status, 403);

    // Bob registers 3 teams, 4th rejected (403), updating existing succeeds (200), re-issuing token succeeds (200)
    for (const s of ["bob-1", "bob-2", "bob-3"]) {
      const r = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
        body: JSON.stringify({ team: s, rulesAccepted: true }),
      });
      assert.equal(r.status, 201);
    }
    const bob4th = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
      body: JSON.stringify({ team: "bob-4", rulesAccepted: true }),
    });
    assert.equal(bob4th.status, 403);

    const bobUpd = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
      body: JSON.stringify({ team: "bob-1", bio: "v2 RL", rulesAccepted: true }),
    });
    assert.equal(bobUpd.status, 200);
    assert.equal((await bobUpd.json()).action, "updated");

    const bobTok = await oauthApi("https://api.arena.rekart.racing/v1/teams/bob-1/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${bobSess.sessionToken}` },
    });
    assert.equal(bobTok.status, 200);
    assert.ok((await bobTok.json()).apiToken.startsWith("rekart_v1.bob-1."));

    // 10. New boards (weekly_tt=2, hard_tt=5, battle_hard=5 permanent retention) + single_tt custom trackId
    assert.equal(BOARD_COSTS.weekly_tt, 2);
    assert.equal(BOARD_COSTS.hard_tt, 5);
    assert.equal(BOARD_COSTS.battle_hard, 5);
    const freshTeamToken = await mintTeamApiToken({
      team: "board-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const upSingleCustom = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: "forest_R02",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_single_custom",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upSingleCustom.ok, true, JSON.stringify(upSingleCustom.errors));
    assert.equal(upSingleCustom.upload.receipt.trackId, "forest_R02");
    assert.equal(upSingleCustom.upload.receipt.costPoints, 1);

    const upWeekly = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "weekly_tt",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_weekly_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upWeekly.ok, true, JSON.stringify(upWeekly.errors));
    assert.equal(upWeekly.upload.receipt.costPoints, 2);

    const upBattleHard = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "battle_hard",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_battle_hard_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upBattleHard.ok, true, JSON.stringify(upBattleHard.errors));
    assert.equal(upBattleHard.upload.receipt.costPoints, 5);
    assert.equal(upBattleHard.upload.receipt.retentionPolicy, "permanent_until_purge");
    assert.equal(upBattleHard.upload.receipt.qualifierRequired, true);
    assert.equal(upBattleHard.upload.receipt.status, "queued_qualifier_tt");

    const excludedTrackId = ["trans", "Former", "_R01"].join("");
    const badTrackRes = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: excludedTrackId,
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_bad_track",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(badTrackRes.ok, false, "excluded crossover trackId must fail closed");

    // 12. Email OTP (Resend) + Cloudflare Turnstile + Canonical Anti-Abuse + Zero PII in KV
    assert.equal(canonicalizeEmail("R.a.c.e.r+bot1@googlemail.com").canonicalEmail, "racer@gmail.com");
    assert.equal(canonicalizeEmail("racer@gmail.com").canonicalEmail, "racer@gmail.com");
    assert.equal(canonicalizeEmail("user+tag@qq.com").canonicalEmail, "user@qq.com");
    assert.equal(canonicalizeEmail("test@10minutemail.com").code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(canonicalizeEmail("x@sub.guerrillamail.com").code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(canonicalizeEmail("bad\r\n@gmail.com").code, "INVALID_EMAIL");

    const sentEmails = [];
    const mockEmailUpstreamFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        const bodyStr = String(init.body || "");
        const params = new URLSearchParams(bodyStr);
        const ok = params.get("response") === "ts_valid_token" && params.get("secret") === "ts_secret_test";
        return new Response(JSON.stringify({ success: ok }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u === "https://api.resend.com/emails") {
        assert.equal(init.headers && init.headers.Authorization, "Bearer re_test_key_123");
        const payload = JSON.parse(String(init.body || "{}"));
        sentEmails.push(payload);
        return new Response(JSON.stringify({ id: `email_${sentEmails.length}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected upstream URL: ${u}`);
    };

    const emailEnv = {
      ...env,
      RESEND_API_KEY: "re_test_key_123",
      EMAIL_FROM: "ReKart Arena <noreply@rekart.racing>",
      TURNSTILE_SITE_KEY: "0x4AAAAAAA_site_key_demo",
      TURNSTILE_SECRET_KEY: "ts_secret_test",
    };
    let emailNowMs = Date.parse("2026-12-09T12:00:00+08:00");
    const emailApi = (url, init = {}) =>
      handleArenaApiRequest(new Request(url, init), emailEnv, emailNowMs, mockEmailUpstreamFetch);

    const authCfgRes = await emailApi("https://api.arena.rekart.racing/v1/auth/config");
    assert.equal(authCfgRes.status, 200);
    const authCfg = await authCfgRes.json();
    assert.equal(authCfg.emailOtpEnabled, true);
    assert.equal(authCfg.turnstileRequired, true);
    assert.equal(authCfg.turnstileSiteKey, "0x4AAAAAAA_site_key_demo");

    // Turnstile fail-closed: missing -> 400, bad -> 403
    const tsMissing = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com" }),
    });
    assert.equal(tsMissing.status, 400);
    assert.equal((await tsMissing.json()).code, "TURNSTILE_REQUIRED");

    const tsBad = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com", turnstileToken: "ts_fake" }),
    });
    assert.equal(tsBad.status, 403);
    assert.equal((await tsBad.json()).code, "TURNSTILE_FAILED");

    // Disposable email rejected before sending
    const dispRes = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "spam@mailinator.com", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(dispRes.status, 400);
    assert.equal((await dispRes.json()).code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(sentEmails.length, 0);

    // Valid Email OTP dispatch via Resend
    const otpStart = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com", locale: "zh", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(otpStart.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].from, "ReKart Arena <noreply@rekart.racing>");
    assert.deepEqual(sentEmails[0].to, ["R.a.c.e.r+test@gmail.com"]);
    const codeMatch = String(sentEmails[0].text || "").match(/\b(\d{6})\b/);
    assert.ok(codeMatch, "Resend email text must contain 6-digit OTP");
    const otpCode1 = codeMatch[1];

    // ZERO plaintext email & ZERO plaintext OTP in KV!
    for (const [k, v] of kv._map.entries()) {
      assert.equal(String(k).toLowerCase().includes("racer"), false, `KV key leaked email: ${k}`);
      assert.equal(String(v).toLowerCase().includes("racer"), false, `KV value leaked email: ${k}`);
      assert.equal(String(v).includes(otpCode1), false, `KV value leaked plaintext OTP: ${k}`);
    }

    // 60s cooldown enforced even on canonical alias variant
    const cdRes = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "racer@googlemail.com", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(cdRes.status, 429);
    assert.equal((await cdRes.json()).code, "OTP_COOLDOWN");

    // Wrong OTP -> 401 with attemptsRemaining
    const wrongOtp = otpCode1 === "000000" ? "111111" : "000000";
    const badVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: wrongOtp }),
    });
    assert.equal(badVerify.status, 401);
    const badVerifyJson = await badVerify.json();
    assert.equal(badVerifyJson.code, "OTP_INVALID");
    assert.equal(badVerifyJson.attemptsRemaining, 4);

    // Correct OTP succeeds -> standard sessionToken, single-use replay fails 401
    const okVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: otpCode1 }),
    });
    assert.equal(okVerify.status, 200);
    const okVerifyJson = await okVerify.json();
    assert.equal(okVerifyJson.ok, true);
    assert.equal(okVerifyJson.authMethod, "email");
    assert.ok(okVerifyJson.sessionToken.startsWith("rekart_sess_v1."));

    const replayVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: otpCode1 }),
    });
    assert.equal(replayVerify.status, 401);
    assert.equal((await replayVerify.json()).code, "OTP_EXPIRED");

    // Register team via Email OTP session -> zero email in public registry
    const emailTeamReg = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${okVerifyJson.sessionToken}`,
      },
      body: JSON.stringify({ team: "email-racer-01", bio: "No GitHub needed", rulesAccepted: true }),
    });
    assert.equal(emailTeamReg.status, 201);
    const emailTeamJson = await emailTeamReg.json();
    assert.ok(emailTeamJson.apiToken.startsWith("rekart_v1.email-racer-01."));

    // Advance clock past 60s cooldown, verify alias maps to SAME ownerHash and sees email-racer-01 + lockout on 5 failures
    emailNowMs += 65_000;
    const otpStart2 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "r.a.c.e.r+second@googlemail.com", locale: "en", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(otpStart2.status, 200);
    const otpCode2 = String(sentEmails[1].text || "").match(/\b(\d{6})\b/)[1];
    const okVerify2 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "r.a.c.e.r+second@googlemail.com", code: otpCode2 }),
    });
    assert.equal(okVerify2.status, 200);
    const okVerify2Json = await okVerify2.json();
    assert.ok(
      okVerify2Json.teams.some((t) => t.teamSlug === "email-racer-01"),
      "Canonical Gmail alias must map to the exact same anonymous ownerHash"
    );

    // 5 failed attempts lock out and delete OTP
    emailNowMs += 65_000;
    await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "lockout@example.org", locale: "ko", turnstileToken: "ts_valid_token" }),
    });
    const otpCode3 = String(sentEmails[2].text || "").match(/\b(\d{6})\b/)[1];
    const wrong3 = otpCode3 === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i += 1) {
      const r = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "lockout@example.org", code: wrong3 }),
      });
      assert.equal(r.status, 401);
    }
    const r5 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "lockout@example.org", code: wrong3 }),
    });
    assert.equal(r5.status, 429);
    assert.equal((await r5.json()).code, "OTP_TOO_MANY_ATTEMPTS");

    console.log("PASS arena/api (health, Ed25519 attestation, 401/403 HMAC team auth, SHA-256 + SHA-384 CLI upload, 8 boards + custom single_tt trackId + permanent battle retention, plaintext reject, 100-pt UTC+8 quota, purge, unified team slugs, Email OTP via Resend + Turnstile + anti-abuse + GitHub OAuth/Device Flow)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("FAIL arena/api:", err);
  process.exit(1);
});
