import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../../../WebClient/public/play/arena-appearance.js";
import { listConfiguredNotificationChannels } from "../../record-events.mjs";
import {
  API_VERSION,
  BOARD_COSTS,
  CONFIDENTIAL_BATCH_SCHEDULE,
  DAILY_COMPUTE_POINTS_LIMIT,
  EMAIL_OTP_CODE_RX,
  EMAIL_OTP_COOLDOWN_SECONDS,
  EMAIL_OTP_MAX_ATTEMPTS,
  EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR,
  EMAIL_OTP_MAX_SENDS_PER_IP_HOUR,
  EMAIL_OTP_TTL_SECONDS,
  HEX_64_RX,
  HEX_96_RX,
  MAX_ACTIVE_BATTLE_POOL,
  MAX_JSON_CIPHERTEXT_BYTES,
  MAX_PACKAGE_BYTES,
  MAX_TEAMS_PER_OWNER,
  OAUTH_CODE_RX,
  OAUTH_EXCHANGE_TTL_SECONDS,
  OAUTH_STATE_TTL_SECONDS,
  OWNER_HASH_RX,
  PRIVACY_MODES,
  SESSION_TTL_SECONDS,
  TEAMS_REGISTRY_SCHEMA,
  TEAM_API_TOKEN_TTL_SECONDS,
  VALID_ENTRY_TYPE_SET,
  VALID_HUMAN_SKILL_SET,
  isBattleBoardsOpen,
  isConfidentialChannelOpen,
  isValidTeamSlug,
} from "../config/constants.mjs";
import {
  buildSignedAttestation,
  buildSignedAttestationFromLiveSnapshot,
  extractClientNonce,
  normalizePem,
  resolveActiveConfidentialSnapshot,
} from "../domain/attestation.mjs";
import {
  authenticateSessionRequest,
  buildPortalCallbackRedirect,
  canonicalizeEmail,
  computeAnonymousEmailOwnerHash,
  computeEmailOtpStorageKey,
  extractClientIp,
  fetchGitHubOwnerHash,
  generateSixDigitOtp,
  loadTeamsRegistryKv,
  mintSessionToken,
  mintTeamApiToken,
  resolveAllowedReturnUrl,
  sanitizePublicTeam,
  saveTeamsRegistryKv,
  sendOtpViaResend,
  verifyTurnstileToken,
} from "../domain/auth-teams.mjs";
import {
  constantTimeHexEqual,
  constantTimeStrEqual,
  hmacSha256Hex,
  randomHex,
} from "../lib/crypto.mjs";
import {
  corsHeaders,
  jsonResponse,
  kvReadJson,
} from "../lib/http.mjs";
import { getUtc8DateKey } from "../lib/time-utc8.mjs";
import {
  acquireDistributedLockD1,
  consumeEphemeralLockD1,
  decrementEphemeralCounterD1,
  deleteEphemeralLockD1,
  getEphemeralLockD1,
  getTeamBySlugD1,
  incrementBoundedCounterD1,
  incrementOtpAttemptD1,
  listOwnedTeamsD1,
  loadTeamsRegistryD1,
  mapD1TeamRowToRecord,
  putEphemeralLockD1,
} from "../storage/d1-queries.mjs";
import {
  buildUpsertTeamStatement,
  getDailyQuotaD1,
  getPrimaryD1,
  registerOrUpdateTeamAtomicD1,
  resolveD1Database,
  resolveD1Mode,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
} from "../storage/d1-repository.mjs";

export async function handleSystemAndAuthRoutes(reqCtx) {
  const { req, env, ctx, nowMs, fetchImpl, url, pathname, store, mediaR2, uploadCaps, enclaveMode, seasonPhase, expectedMeas256, expectedMeas384, githubClientId, githubClientSecret, resendApiKey, turnstileSiteKey, turnstileSecretKey } = reqCtx;

  // 1. Health & service discovery
  if (req.method === "GET" && (pathname === "/" || pathname === "/v1/health")) {
    const liveAttestation = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
    const effectiveMeas256 =
      liveAttestation && HEX_64_RX.test(String(liveAttestation.measurementSha256 || "").toLowerCase())
        ? String(liveAttestation.measurementSha256).toLowerCase()
        : enclaveMode !== "sev_snp_live" && HEX_64_RX.test(expectedMeas256)
          ? expectedMeas256
          : null;
    const effectiveMeas384 = liveAttestation
      ? HEX_96_RX.test(String(liveAttestation.launchMeasurementSha384 || "").toLowerCase())
        ? String(liveAttestation.launchMeasurementSha384).toLowerCase()
        : null
      : enclaveMode !== "sev_snp_live" && HEX_96_RX.test(expectedMeas384)
        ? expectedMeas384
        : null;
    const rawConfSecret = String(env.CONFIDENTIAL_JUDGE_SECRET || "").trim();
    const rawStdSecret = String(env.JUDGE_RUNNER_SECRET || "").trim();
    const rawReplayPubSecret = String(env.REPLAY_PUBLISHER_SECRET || "").trim();
    const confidentialSecretDistinct =
      rawConfSecret.length >= 16 && !(rawStdSecret && constantTimeStrEqual(rawConfSecret, rawStdSecret));
    const replayPublisherSecretDistinct =
      rawReplayPubSecret.length >= 16 &&
      !(rawStdSecret && constantTimeStrEqual(rawReplayPubSecret, rawStdSecret)) &&
      !(rawConfSecret && constantTimeStrEqual(rawReplayPubSecret, rawConfSecret));
    const confidentialJudgeConfigured = confidentialSecretDistinct;
    const staticAttestationConfigured = Boolean(
      normalizePem(env.TEE_PUBLIC_KEY_PEM) &&
        HEX_64_RX.test(expectedMeas256) &&
        String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim()
    );
    const liveAttestationConfigured = Boolean(
      liveAttestation && String(env.ATTESTATION_SIGNER_PKCS8_B64 || "").trim()
    );
    const confidentialChannelReady = Boolean(
      isConfidentialChannelOpen(env) &&
        confidentialJudgeConfigured &&
        (enclaveMode === "sev_snp_live"
          ? liveAttestationConfigured
          : liveAttestationConfigured || staticAttestationConfigured)
    );
    const confidentialEndpoints = {
      claim: "/v1/judge/confidential/claim",
      envelope: "/v1/judge/confidential/submissions/:id/envelope",
      replays: "/v1/judge/confidential/submissions/:id/replays",
      result: "/v1/judge/confidential/submissions/:id/result",
      battlePool: "/v1/judge/confidential/battle-pool/:board",
      battleReplays: "/v1/judge/confidential/battle-replays/:board",
      battleResults: "/v1/judge/confidential/battle-results/:board",
      publishAttestation: "/v1/judge/confidential/attestation/publish",
    };

    return jsonResponse({
      ok: true,
      service: "rekart-arena-api",
      version: API_VERSION,
      phase: seasonPhase,
      enclaveMode,
      storageConnected: Boolean(store || getPrimaryD1(env)),
      kvConnected: Boolean(store),
      ephemeralBackend: getPrimaryD1(env) ? "d1" : store ? "kv" : "none",
      d1Connected: Boolean(resolveD1Database(env)),
      d1Mode: resolveD1Mode(env),
      r2Connected: uploadCaps.r2Connected,
      mediaR2Connected: Boolean(mediaR2),
      replayPublisherConfigured: replayPublisherSecretDistinct,
      replayPublisherSecretDistinct,
      binaryUploadMode: uploadCaps.mode,
      privacyModes: PRIVACY_MODES,
      confidentialChannelOpen: isConfidentialChannelOpen(env),
      confidentialChannelReady,
      confidentialJudgeConfigured,
      confidentialSecretDistinct,
      liveHardwareAttestationPublished: Boolean(liveAttestation),
      battleBoardsOpen: isBattleBoardsOpen(env),
      confidentialBatchSchedule: CONFIDENTIAL_BATCH_SCHEDULE,
      notificationChannels: listConfiguredNotificationChannels(env),
      zeroKnowledge: true,
      authRequired: true,
      emailOtpConfigured: Boolean(resendApiKey),
      turnstileRequired: Boolean(turnstileSecretKey),
      turnstileSiteKey: turnstileSiteKey || null,
      oauthConfigured: Boolean(githubClientId && githubClientSecret),
      deviceFlowConfigured: Boolean(githubClientId),
      decryptionPrivateKeyInGateway: false,
      measurementSha256: effectiveMeas256,
      launchMeasurementSha384: effectiveMeas384,
      boards: BOARD_COSTS,
      seasonStructure: "2-stage-permanent",
      monthlySnapshot: "month-end-24:00-utc+8",
      activeBattlePoolCap: MAX_ACTIVE_BATTLE_POOL,
      tiers: ["challenger", "diamond", "platinum", "gold", "silver", "bronze"],
      limits: {
        dailyComputePoints: DAILY_COMPUTE_POINTS_LIMIT,
        maxPackageBytes: MAX_PACKAGE_BYTES,
        maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
        binaryChunkBytes: uploadCaps.chunkBytes,
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        quotaTimezone: "UTC+8",
      },
      confidentialEndpoints,
      endpoints: {
        attestation: "/v1/attestation",
        rootKey: "/v1/attestation/root-key",
        submit: "/v1/submissions",
        submitUploads: "/v1/submissions/uploads",
        enterSubmission: "/v1/submissions/:id/enter",
        teamSubmissions: "/v1/teams/:team/submissions",
        battleSlots: "/v1/teams/:team/battle-slots",
        battlePool: "/v1/battle-pool/:board",
        judgeBattlePool: "/v1/judge/battle-pool/:board",
        judgeBattleReplays: "/v1/judge/battle-replays/:board",
        judgeBattleResults: "/v1/judge/battle-results/:board",
        leaderboard: "/v1/leaderboard",
        highlights: "/v1/highlights",
        highlightsRss: "/v1/highlights.xml",
        replays: "/v1/replays",
        replayDetail: "/v1/replays/:id",
        quota: "/v1/quota/:team",
        purgeTeam: "/v1/teams/:team/purge",
        teams: "/v1/teams",
        registerTeam: "/v1/teams/register",
        teamToken: "/v1/teams/:team/token",
        authConfig: "/v1/auth/config",
        emailAuthStart: "/v1/auth/email/start",
        emailAuthVerify: "/v1/auth/email/verify",
        githubOAuthStart: "/v1/auth/github/start",
        githubDeviceStart: "/v1/auth/github/device/start",
        githubDevicePoll: "/v1/auth/github/device/poll",
        authSession: "/v1/auth/session",
        authMe: "/v1/auth/me",
      },
    });
  }

  // 1a-0. Lightweight public auth capabilities (Turnstile site key + enabled methods)
  if (req.method === "GET" && pathname === "/v1/auth/config") {
    return jsonResponse({
      ok: true,
      emailOtpEnabled: Boolean(resendApiKey),
      githubOAuthEnabled: Boolean(githubClientId && githubClientSecret),
      githubDeviceFlowEnabled: Boolean(githubClientId),
      turnstileRequired: Boolean(turnstileSecretKey),
      turnstileSiteKey: turnstileSiteKey || null,
      otpCooldownSec: EMAIL_OTP_COOLDOWN_SECONDS,
      otpTtlSec: EMAIL_OTP_TTL_SECONDS,
    });
  }

  // 1a-1. Email OTP — Start (Resend + optional Cloudflare Turnstile + D1 ephemeral_locks / KV rate limits; ZERO email stored)
  if (req.method === "POST" && pathname === "/v1/auth/email/start") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    const primaryDb = getPrimaryD1(env);
    if (!resendApiKey || !signingSecret || (!store && !primaryDb)) {
      return jsonResponse(
        {
          ok: false,
          code: "EMAIL_OTP_NOT_CONFIGURED",
          error: "Email verification service is not yet configured on the gateway",
        },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const parsedEmail = canonicalizeEmail(body && body.email);
    if (!parsedEmail.ok) {
      return jsonResponse({ ok: false, code: parsedEmail.code, error: parsedEmail.error }, 400);
    }

    const clientIp = extractClientIp(req);
    if (turnstileSecretKey) {
      const tsRes = await verifyTurnstileToken({
        token: body && body.turnstileToken,
        remoteIp: clientIp,
        secretKey: turnstileSecretKey,
        fetchImpl,
      });
      if (!tsRes.ok) {
        return jsonResponse({ ok: false, code: tsRes.code, error: tsRes.error }, tsRes.status);
      }
    }

    const emailKey = await computeEmailOtpStorageKey(parsedEmail.canonicalEmail, env);
    const hourBucket = Math.floor(nowMs / 3600_000);
    const emailHourKey = `otp_eh:${emailKey}:${hourBucket}`;
    const ipHash = (await hmacSha256Hex(signingSecret, `rekart-arena-ip/v1:${clientIp}`)).slice(0, 24);
    const ipHourKey = `otp_ip:${ipHash}:${hourBucket}`;

    if (primaryDb) {
      const cdUntilMs = nowMs + EMAIL_OTP_COOLDOWN_SECONDS * 1000;
      const cdLock = await acquireDistributedLockD1(primaryDb, {
        lockKey: `otp_cd:${emailKey}`,
        payload: { untilMs: cdUntilMs },
        ttlMs: EMAIL_OTP_COOLDOWN_SECONDS * 1000,
        nowMs,
      });
      if (!cdLock.acquired) {
        const retryAfterSec = Math.max(1, Math.ceil((cdLock.expiresAtMs - nowMs) / 1000));
        return jsonResponse(
          {
            ok: false,
            code: "OTP_COOLDOWN",
            retryAfterSec,
            error: `Please wait ${retryAfterSec}s before requesting another verification code`,
          },
          429,
          { "Retry-After": String(retryAfterSec) }
        );
      }

      const hourWindowExpMs = (hourBucket + 1) * 3600_000;
      const ehRes = await incrementBoundedCounterD1(primaryDb, {
        lockKey: emailHourKey,
        maxCount: EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR,
        windowExpiresAtMs: hourWindowExpMs,
        nowMs,
      });
      if (!ehRes.ok) {
        await deleteEphemeralLockD1(primaryDb, `otp_cd:${emailKey}`);
        return jsonResponse(
          {
            ok: false,
            code: "OTP_RATE_LIMITED",
            error: "Too many verification codes requested for this email this hour — please try again later",
          },
          429
        );
      }

      const ipRes = await incrementBoundedCounterD1(primaryDb, {
        lockKey: ipHourKey,
        maxCount: EMAIL_OTP_MAX_SENDS_PER_IP_HOUR,
        windowExpiresAtMs: hourWindowExpMs,
        nowMs,
      });
      if (!ipRes.ok) {
        await Promise.all([
          decrementEphemeralCounterD1(primaryDb, emailHourKey, nowMs),
          deleteEphemeralLockD1(primaryDb, `otp_cd:${emailKey}`),
        ]);
        return jsonResponse(
          {
            ok: false,
            code: "OTP_IP_RATE_LIMITED",
            error: "Too many verification requests from this network — please try again later",
          },
          429
        );
      }

      const otpCode = generateSixDigitOtp();
      const sent = await sendOtpViaResend({
        deliverEmail: parsedEmail.deliverEmail,
        code: otpCode,
        locale: body && body.locale,
        env,
        fetchImpl,
      });
      if (!sent.ok) {
        await Promise.all([
          deleteEphemeralLockD1(primaryDb, `otp_cd:${emailKey}`),
          decrementEphemeralCounterD1(primaryDb, emailHourKey, nowMs),
          decrementEphemeralCounterD1(primaryDb, ipHourKey, nowMs),
        ]);
        return jsonResponse(
          {
            ok: false,
            code: "EMAIL_SEND_FAILED",
            error: "Failed to dispatch verification email — please retry shortly",
          },
          502
        );
      }

      const codeHash = await hmacSha256Hex(signingSecret, `rekart-arena-otp-code/v1:${emailKey}:${otpCode}`);
      const otpExpMs = nowMs + EMAIL_OTP_TTL_SECONDS * 1000;
      await putEphemeralLockD1(primaryDb, {
        lockKey: `otp:${emailKey}`,
        payload: {
          codeHash,
          createdAt: nowMs,
          expiresAt: otpExpMs,
        },
        attempts: 0,
        expiresAtMs: otpExpMs,
        nowMs,
      });

      return jsonResponse({
        ok: true,
        expiresInSec: EMAIL_OTP_TTL_SECONDS,
        cooldownSec: EMAIL_OTP_COOLDOWN_SECONDS,
      });
    }

    const cdRec = await kvReadJson(store, `otp_cd:${emailKey}`);
    if (cdRec && Number(cdRec.untilMs) > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((Number(cdRec.untilMs) - nowMs) / 1000));
      return jsonResponse(
        {
          ok: false,
          code: "OTP_COOLDOWN",
          retryAfterSec,
          error: `Please wait ${retryAfterSec}s before requesting another verification code`,
        },
        429,
        { "Retry-After": String(retryAfterSec) }
      );
    }

    const emailHourRec = (await kvReadJson(store, emailHourKey)) || { count: 0 };
    if (Number(emailHourRec.count) >= EMAIL_OTP_MAX_SENDS_PER_EMAIL_HOUR) {
      return jsonResponse(
        {
          ok: false,
          code: "OTP_RATE_LIMITED",
          error: "Too many verification codes requested for this email this hour — please try again later",
        },
        429
      );
    }

    const ipHourRec = (await kvReadJson(store, ipHourKey)) || { count: 0 };
    if (Number(ipHourRec.count) >= EMAIL_OTP_MAX_SENDS_PER_IP_HOUR) {
      return jsonResponse(
        {
          ok: false,
          code: "OTP_IP_RATE_LIMITED",
          error: "Too many verification requests from this network — please try again later",
        },
        429
      );
    }

    const otpCode = generateSixDigitOtp();
    const sent = await sendOtpViaResend({
      deliverEmail: parsedEmail.deliverEmail,
      code: otpCode,
      locale: body && body.locale,
      env,
      fetchImpl,
    });
    if (!sent.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "EMAIL_SEND_FAILED",
          error: "Failed to dispatch verification email — please retry shortly",
        },
        502
      );
    }

    const codeHash = await hmacSha256Hex(signingSecret, `rekart-arena-otp-code/v1:${emailKey}:${otpCode}`);
    await store.put(
      `otp:${emailKey}`,
      JSON.stringify({
        codeHash,
        attempts: 0,
        createdAt: nowMs,
        expiresAt: nowMs + EMAIL_OTP_TTL_SECONDS * 1000,
      }),
      { expirationTtl: EMAIL_OTP_TTL_SECONDS }
    );
    await store.put(
      `otp_cd:${emailKey}`,
      JSON.stringify({ untilMs: nowMs + EMAIL_OTP_COOLDOWN_SECONDS * 1000 }),
      { expirationTtl: EMAIL_OTP_COOLDOWN_SECONDS }
    );
    await store.put(emailHourKey, JSON.stringify({ count: Number(emailHourRec.count) + 1 }), {
      expirationTtl: 3600,
    });
    await store.put(ipHourKey, JSON.stringify({ count: Number(ipHourRec.count) + 1 }), {
      expirationTtl: 3600,
    });

    return jsonResponse({
      ok: true,
      expiresInSec: EMAIL_OTP_TTL_SECONDS,
      cooldownSec: EMAIL_OTP_COOLDOWN_SECONDS,
    });
  }

  // 1a-2. Email OTP — Verify (single-use constant-time hash check -> standard anonymous sessionToken)
  if (req.method === "POST" && pathname === "/v1/auth/email/verify") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    const primaryDb = getPrimaryD1(env);
    if (!signingSecret || (!store && !primaryDb)) {
      return jsonResponse(
        { ok: false, code: "AUTH_NOT_CONFIGURED", error: "Auth storage/secret unavailable" },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const parsedEmail = canonicalizeEmail(body && body.email);
    if (!parsedEmail.ok) {
      return jsonResponse({ ok: false, code: parsedEmail.code, error: parsedEmail.error }, 400);
    }
    const rawCode = String((body && body.code) || "").trim();
    if (!EMAIL_OTP_CODE_RX.test(rawCode)) {
      return jsonResponse(
        { ok: false, code: "INVALID_OTP_FORMAT", error: "Please enter the 6-digit numeric verification code" },
        400
      );
    }

    const emailKey = await computeEmailOtpStorageKey(parsedEmail.canonicalEmail, env);
    const expectedHash = await hmacSha256Hex(signingSecret, `rekart-arena-otp-code/v1:${emailKey}:${rawCode}`);

    if (primaryDb) {
      const otpLock = await getEphemeralLockD1(primaryDb, `otp:${emailKey}`, nowMs);
      if (!otpLock || !otpLock.payload || !otpLock.payload.codeHash) {
        return jsonResponse(
          { ok: false, code: "OTP_EXPIRED", error: "Verification code expired or not found — please request a new code" },
          401
        );
      }
      if (otpLock.attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
        await deleteEphemeralLockD1(primaryDb, `otp:${emailKey}`);
        return jsonResponse(
          { ok: false, code: "OTP_TOO_MANY_ATTEMPTS", error: "Too many failed attempts — please request a new code" },
          429
        );
      }
      if (!constantTimeHexEqual(expectedHash, otpLock.payload.codeHash)) {
        const inc = await incrementOtpAttemptD1(primaryDb, `otp:${emailKey}`, nowMs);
        if (!inc) {
          return jsonResponse(
            { ok: false, code: "OTP_EXPIRED", error: "Verification code expired or not found — please request a new code" },
            401
          );
        }
        if (inc.attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
          await deleteEphemeralLockD1(primaryDb, `otp:${emailKey}`);
          return jsonResponse(
            {
              ok: false,
              code: "OTP_TOO_MANY_ATTEMPTS",
              attemptsRemaining: 0,
              error: "Too many failed attempts — please request a new verification code",
            },
            429
          );
        }
        return jsonResponse(
          {
            ok: false,
            code: "OTP_INVALID",
            attemptsRemaining: EMAIL_OTP_MAX_ATTEMPTS - inc.attempts,
            error: "Incorrect verification code — please try again",
          },
          401
        );
      }

      const consumed = await consumeEphemeralLockD1(primaryDb, `otp:${emailKey}`, nowMs, {
        maxAttempts: EMAIL_OTP_MAX_ATTEMPTS,
      });
      if (!consumed || !consumed.payload || !constantTimeHexEqual(expectedHash, consumed.payload.codeHash)) {
        return jsonResponse(
          { ok: false, code: "OTP_EXPIRED", error: "Verification code expired or already used — please request a new code" },
          401
        );
      }
    } else {
      const otpRec = await kvReadJson(store, `otp:${emailKey}`);
      if (!otpRec || !otpRec.codeHash || Number(otpRec.expiresAt) <= nowMs) {
        if (otpRec) await store.delete(`otp:${emailKey}`);
        return jsonResponse(
          { ok: false, code: "OTP_EXPIRED", error: "Verification code expired or not found — please request a new code" },
          401
        );
      }
      const attempts = Number(otpRec.attempts) || 0;
      if (attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
        await store.delete(`otp:${emailKey}`);
        return jsonResponse(
          { ok: false, code: "OTP_TOO_MANY_ATTEMPTS", error: "Too many failed attempts — please request a new code" },
          429
        );
      }
      if (!constantTimeHexEqual(expectedHash, otpRec.codeHash)) {
        const nextAttempts = attempts + 1;
        if (nextAttempts >= EMAIL_OTP_MAX_ATTEMPTS) {
          await store.delete(`otp:${emailKey}`);
          return jsonResponse(
            {
              ok: false,
              code: "OTP_TOO_MANY_ATTEMPTS",
              attemptsRemaining: 0,
              error: "Too many failed attempts — please request a new verification code",
            },
            429
          );
        }
        const remainingSec = Math.max(10, Math.ceil((Number(otpRec.expiresAt) - nowMs) / 1000));
        await store.put(
          `otp:${emailKey}`,
          JSON.stringify({ ...otpRec, attempts: nextAttempts }),
          { expirationTtl: remainingSec }
        );
        return jsonResponse(
          {
            ok: false,
            code: "OTP_INVALID",
            attemptsRemaining: EMAIL_OTP_MAX_ATTEMPTS - nextAttempts,
            error: "Incorrect verification code — please try again",
          },
          401
        );
      }
      await store.delete(`otp:${emailKey}`);
    }

    const ownerHash = await computeAnonymousEmailOwnerHash(parsedEmail.canonicalEmail, env);
    const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
    const sessionToken = await mintSessionToken({
      ownerHash,
      secret: signingSecret,
      expUnixSec,
    });
    const myTeams = primaryDb
      ? (await listOwnedTeamsD1(primaryDb, ownerHash)).map(sanitizePublicTeam)
      : (await loadTeamsRegistryKv(store, nowMs)).teams
          .filter((t) => t.ownerHash === ownerHash)
          .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      authMethod: "email",
      sessionToken,
      expiresAt: new Date(expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1a. Public sanitized registered teams list (NEVER exposes GitHub username or ownerHash)
  if (req.method === "GET" && pathname === "/v1/teams") {
    const primaryDb = getPrimaryD1(env);
    const registry = primaryDb
      ? await loadTeamsRegistryD1(primaryDb, nowMs)
      : await loadTeamsRegistryKv(store, nowMs);
    const publicTeams = registry.teams.map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      schema: TEAMS_REGISTRY_SCHEMA,
      updatedAt: registry.updatedAt,
      count: publicTeams.length,
      teams: publicTeams,
    });
  }

  // 1b. GitHub OAuth Web Flow — Start (redirects to GitHub with minimal zero-scope auth)
  if (req.method === "GET" && pathname === "/v1/auth/github/start") {
    if (!githubClientId || !githubClientSecret) {
      return jsonResponse(
        {
          ok: false,
          code: "OAUTH_NOT_CONFIGURED",
          error: "GitHub OAuth App credentials are not yet configured on the gateway",
        },
        503
      );
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Auth state storage unavailable" }, 503);
    }
    const returnUrl = resolveAllowedReturnUrl(url.searchParams.get("return_to"), env);
    const state = randomHex(24);
    if (primaryDb) {
      await putEphemeralLockD1(primaryDb, {
        lockKey: `oauth_state:${state}`,
        payload: { returnTo: returnUrl.toString(), createdAt: nowMs },
        attempts: 0,
        expiresAtMs: nowMs + OAUTH_STATE_TTL_SECONDS * 1000,
        nowMs,
      });
    } else {
      await store.put(
        `oauth_state:${state}`,
        JSON.stringify({ returnTo: returnUrl.toString(), createdAt: nowMs }),
        { expirationTtl: OAUTH_STATE_TTL_SECONDS }
      );
    }
    const callbackUri = `${url.origin}/v1/auth/github/callback`;
    const ghAuthorize = new URL("https://github.com/login/oauth/authorize");
    ghAuthorize.searchParams.set("client_id", githubClientId);
    ghAuthorize.searchParams.set("redirect_uri", callbackUri);
    ghAuthorize.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: {
        Location: ghAuthorize.toString(),
        "Cache-Control": "no-store",
      },
    });
  }

  // 1c. GitHub OAuth Web Flow — Callback (exchanges code -> anonymous ownerHash -> one-time exchange code)
  if (req.method === "GET" && pathname === "/v1/auth/github/callback") {
    const fallbackReturn = resolveAllowedReturnUrl("", env);
    const primaryDb = getPrimaryD1(env);
    if (!githubClientId || !githubClientSecret || (!store && !primaryDb)) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(fallbackReturn, "auth_error", "oauth_not_configured"),
          "Cache-Control": "no-store",
        },
      });
    }
    const state = String(url.searchParams.get("state") || "").trim();
    let stateRec = null;
    if (state && OAUTH_CODE_RX.test(state)) {
      if (primaryDb) {
        const consumedState = await consumeEphemeralLockD1(primaryDb, `oauth_state:${state}`, nowMs);
        stateRec = consumedState ? consumedState.payload : null;
      } else {
        stateRec = await kvReadJson(store, `oauth_state:${state}`);
        if (stateRec) {
          await store.delete(`oauth_state:${state}`);
        }
      }
    }
    const returnUrl = resolveAllowedReturnUrl(stateRec && stateRec.returnTo, env);

    const ghErr = String(url.searchParams.get("error") || "").trim();
    if (ghErr) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", ghErr),
          "Cache-Control": "no-store",
        },
      });
    }
    const code = String(url.searchParams.get("code") || "").trim();
    if (!stateRec || !code) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", "invalid_state"),
          "Cache-Control": "no-store",
        },
      });
    }

    try {
      const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          client_id: githubClientId,
          client_secret: githubClientSecret,
          code,
          redirect_uri: `${url.origin}/v1/auth/github/callback`,
        }),
      });
      const tokenJson = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || !tokenJson || !tokenJson.access_token) {
        const reason = (tokenJson && tokenJson.error) || "token_exchange_failed";
        return new Response(null, {
          status: 302,
          headers: {
            Location: buildPortalCallbackRedirect(returnUrl, "auth_error", String(reason)),
            "Cache-Control": "no-store",
          },
        });
      }

      const ownerHash = await fetchGitHubOwnerHash(tokenJson.access_token, env, fetchImpl);
      const exchangeCode = randomHex(24);
      if (primaryDb) {
        await putEphemeralLockD1(primaryDb, {
          lockKey: `oauth_exchange:${exchangeCode}`,
          payload: { ownerHash, createdAt: nowMs },
          attempts: 0,
          expiresAtMs: nowMs + OAUTH_EXCHANGE_TTL_SECONDS * 1000,
          nowMs,
        });
      } else {
        await store.put(
          `oauth_exchange:${exchangeCode}`,
          JSON.stringify({ ownerHash, createdAt: nowMs }),
          { expirationTtl: OAUTH_EXCHANGE_TTL_SECONDS }
        );
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_code", exchangeCode),
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildPortalCallbackRedirect(returnUrl, "auth_error", "github_lookup_failed"),
          "Cache-Control": "no-store",
        },
      });
    }
  }

  // 1d. Exchange single-use callback auth_code for short-lived stateless session token
  if (req.method === "POST" && pathname === "/v1/auth/session") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    const primaryDb = getPrimaryD1(env);
    if (!signingSecret || (!store && !primaryDb)) {
      return jsonResponse({ ok: false, code: "AUTH_NOT_CONFIGURED", error: "Auth storage/secret unavailable" }, 503);
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const exchangeCode = String((body && body.code) || "").trim();
    if (!OAUTH_CODE_RX.test(exchangeCode)) {
      return jsonResponse({ ok: false, code: "INVALID_AUTH_CODE", error: "Invalid or missing auth code" }, 400);
    }
    let rec = null;
    if (primaryDb) {
      const consumedEx = await consumeEphemeralLockD1(primaryDb, `oauth_exchange:${exchangeCode}`, nowMs);
      rec = consumedEx ? consumedEx.payload : null;
      if (!rec || !OWNER_HASH_RX.test(String(rec.ownerHash || ""))) {
        return jsonResponse({ ok: false, code: "AUTH_CODE_EXPIRED", error: "Auth code expired or already used" }, 401);
      }
    } else {
      rec = await kvReadJson(store, `oauth_exchange:${exchangeCode}`);
      if (!rec || !OWNER_HASH_RX.test(String(rec.ownerHash || ""))) {
        return jsonResponse({ ok: false, code: "AUTH_CODE_EXPIRED", error: "Auth code expired or already used" }, 401);
      }
      await store.delete(`oauth_exchange:${exchangeCode}`);
    }

    const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
    const sessionToken = await mintSessionToken({
      ownerHash: rec.ownerHash,
      secret: signingSecret,
      expUnixSec,
    });
    const myTeams = primaryDb
      ? (await listOwnedTeamsD1(primaryDb, rec.ownerHash)).map(sanitizePublicTeam)
      : (await loadTeamsRegistryKv(store, nowMs)).teams
          .filter((t) => t.ownerHash === rec.ownerHash)
          .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      sessionToken,
      expiresAt: new Date(expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1e. GitHub Device Flow — Start (CLI `rekart-arena register`, zero client secret on CLI)
  if (req.method === "POST" && pathname === "/v1/auth/github/device/start") {
    if (!githubClientId) {
      return jsonResponse(
        {
          ok: false,
          code: "OAUTH_NOT_CONFIGURED",
          error: "GitHub OAuth Device Flow is not yet configured on the gateway",
        },
        503
      );
    }
    try {
      const ghRes = await fetchImpl("https://github.com/login/device/code", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({ client_id: githubClientId }),
      });
      const ghJson = await ghRes.json().catch(() => null);
      if (!ghRes.ok || !ghJson || !ghJson.device_code || !ghJson.user_code) {
        return jsonResponse(
          {
            ok: false,
            code: "DEVICE_FLOW_START_FAILED",
            error: (ghJson && (ghJson.error_description || ghJson.error)) || `GitHub HTTP ${ghRes.status}`,
          },
          502
        );
      }
      return jsonResponse({
        ok: true,
        deviceCode: String(ghJson.device_code),
        userCode: String(ghJson.user_code),
        verificationUri: String(ghJson.verification_uri || "https://github.com/login/device"),
        expiresIn: Number(ghJson.expires_in) || 900,
        interval: Number(ghJson.interval) || 5,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, code: "DEVICE_FLOW_START_FAILED", error: err.message || String(err) },
        502
      );
    }
  }

  // 1f. GitHub Device Flow — Poll (exchanges authorized device_code -> anonymous ownerHash -> session token)
  if (req.method === "POST" && pathname === "/v1/auth/github/device/poll") {
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    if (!githubClientId || !signingSecret) {
      return jsonResponse(
        { ok: false, code: "OAUTH_NOT_CONFIGURED", error: "GitHub Device Flow / signing secret not configured" },
        503
      );
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const deviceCode = String((body && body.deviceCode) || "").trim();
    if (!deviceCode || deviceCode.length > 256) {
      return jsonResponse({ ok: false, code: "INVALID_DEVICE_CODE", error: "Missing deviceCode" }, 400);
    }
    try {
      const pollRes = await fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          client_id: githubClientId,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      const pollJson = await pollRes.json().catch(() => null);
      if (!pollRes.ok || !pollJson) {
        return jsonResponse(
          { ok: false, pending: false, code: "DEVICE_POLL_FAILED", error: `GitHub HTTP ${pollRes.status}` },
          502
        );
      }
      if (pollJson.error) {
        if (pollJson.error === "authorization_pending" || pollJson.error === "slow_down") {
          return jsonResponse(
            {
              ok: false,
              pending: true,
              code: pollJson.error,
              interval: Number(pollJson.interval) || null,
            },
            202
          );
        }
        return jsonResponse(
          {
            ok: false,
            pending: false,
            code: String(pollJson.error),
            error: String(pollJson.error_description || pollJson.error),
          },
          400
        );
      }
      if (!pollJson.access_token) {
        return jsonResponse(
          { ok: false, pending: false, code: "MISSING_ACCESS_TOKEN", error: "GitHub returned no access_token" },
          502
        );
      }
      const ownerHash = await fetchGitHubOwnerHash(pollJson.access_token, env, fetchImpl);
      const expUnixSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
      const sessionToken = await mintSessionToken({
        ownerHash,
        secret: signingSecret,
        expUnixSec,
      });
      const primaryDb = getPrimaryD1(env);
      const myTeams = primaryDb
        ? (await listOwnedTeamsD1(primaryDb, ownerHash)).map(sanitizePublicTeam)
        : (await loadTeamsRegistryKv(store, nowMs)).teams
            .filter((t) => t.ownerHash === ownerHash)
            .map(sanitizePublicTeam);
      return jsonResponse({
        ok: true,
        sessionToken,
        expiresAt: new Date(expUnixSec * 1000).toISOString(),
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        teams: myTeams,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, pending: false, code: "DEVICE_POLL_FAILED", error: err.message || String(err) },
        502
      );
    }
  }

  // 1g. Authenticated session status & owned teams
  if (req.method === "GET" && pathname === "/v1/auth/me") {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const primaryDb = getPrimaryD1(env);
    const myTeams = primaryDb
      ? (await listOwnedTeamsD1(primaryDb, sess.ownerHash)).map(sanitizePublicTeam)
      : (await loadTeamsRegistryKv(store, nowMs)).teams
          .filter((t) => t.ownerHash === sess.ownerHash)
          .map(sanitizePublicTeam);
    return jsonResponse({
      ok: true,
      expiresAt: new Date(sess.expUnixSec * 1000).toISOString(),
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
      teams: myTeams,
    });
  }

  // 1h. Register or update a team & immediately mint a 90-day upload Bearer token
  if (req.method === "POST" && pathname === "/v1/teams/register") {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    const primaryDb = getPrimaryD1(env);
    if ((!store && !primaryDb) || !signingSecret) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Registry storage unavailable" }, 503);
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const teamSlug = String((body && (body.team ?? body.teamSlug)) || "").trim();
    const bio = String((body && body.bio) || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const rulesAccepted = Boolean(body && body.rulesAccepted === true);
    const hasExplicitEntryType = Boolean(body && body.entryType !== undefined && body.entryType !== null && body.entryType !== "");
    const rawEntryType = hasExplicitEntryType ? String(body.entryType).trim().toLowerCase() : null;
    if (rawEntryType !== null && !VALID_ENTRY_TYPE_SET.has(rawEntryType)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_ENTRY_TYPE",
          error: 'Invalid entryType: must be "model" or "human"',
        },
        400
      );
    }

    if (!isValidTeamSlug(teamSlug)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error: 'Invalid Team ID: 1–64 chars starting with letter/digit using [a-zA-Z0-9._-], no ".."',
        },
        400
      );
    }
    if (!rulesAccepted) {
      return jsonResponse(
        { ok: false, code: "RULES_NOT_ACCEPTED", error: "You must accept competition rules & fair-play policy" },
        400
      );
    }

    let registry = null;
    let teams = null;
    let slugIndex = -1;
    let prev = null;

    if (primaryDb) {
      const existingTeam = await getTeamBySlugD1(primaryDb, teamSlug);
      if (existingTeam) {
        if (existingTeam.ownerHash !== sess.ownerHash) {
          return jsonResponse(
            {
              ok: false,
              code: "TEAM_SLUG_TAKEN",
              error: `Team ID "${teamSlug}" is already taken — please choose another unique ID`,
            },
            409
          );
        }
        prev = existingTeam;
      }
    } else {
      registry = await loadTeamsRegistryKv(store, nowMs);
      teams = registry.teams.slice();
      slugIndex = teams.findIndex(
        (t) => String(t.teamSlug || "").toLowerCase() === teamSlug.toLowerCase()
      );
      if (slugIndex >= 0) {
        if (teams[slugIndex].ownerHash !== sess.ownerHash) {
          return jsonResponse(
            {
              ok: false,
              code: "TEAM_SLUG_TAKEN",
              error: `Team ID "${teamSlug}" is already taken — please choose another unique ID`,
            },
            409
          );
        }
        prev = teams[slugIndex];
      } else {
        const ownedCount = teams.filter((t) => t.ownerHash === sess.ownerHash).length;
        if (ownedCount >= MAX_TEAMS_PER_OWNER) {
          return jsonResponse(
            {
              ok: false,
              code: "OWNER_TEAM_LIMIT_EXCEEDED",
              error: `Maximum ${MAX_TEAMS_PER_OWNER} teams per GitHub account (${ownedCount} registered)`,
            },
            403
          );
        }
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    let isUpdate = Boolean(prev);
    const entryType = rawEntryType || (prev && prev.entryType === "human" ? "human" : "model");
    let skillLevel;
    if (entryType === "human") {
      const rawSkill =
        body && body.skillLevel !== undefined && body.skillLevel !== null && body.skillLevel !== ""
          ? String(body.skillLevel).trim().toLowerCase()
          : isUpdate && prev && VALID_HUMAN_SKILL_SET.has(prev.skillLevel) && rawEntryType === null
            ? prev.skillLevel
            : "";
      if (!VALID_HUMAN_SKILL_SET.has(rawSkill)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_SKILL_LEVEL",
            error: 'Human division requires skillLevel: "pro", "veteran", or "enthusiast"',
          },
          400
        );
      }
      skillLevel = rawSkill;
    }

    const hasExplicitDriverPref = Boolean(
      body && (Object.prototype.hasOwnProperty.call(body, "preferredDriverId") || Object.prototype.hasOwnProperty.call(body, "driverId"))
    );
    let preferredDriverId =
      isUpdate && prev && typeof prev.preferredDriverId === "string" && prev.preferredDriverId
        ? prev.preferredDriverId
        : null;
    if (hasExplicitDriverPref) {
      const rawDriverPref = Object.prototype.hasOwnProperty.call(body, "preferredDriverId")
        ? body.preferredDriverId
        : body.driverId;
      const drvCheck = validateArenaDriverPreferenceInput(rawDriverPref);
      if (!drvCheck.ok) {
        return jsonResponse({ ok: false, code: "INVALID_DRIVER_ID", error: drvCheck.error }, 400);
      }
      preferredDriverId = drvCheck.value;
    }

    const hasExplicitColorPref = Boolean(
      body && (Object.prototype.hasOwnProperty.call(body, "preferredColorId") || Object.prototype.hasOwnProperty.call(body, "officialColorId"))
    );
    let preferredColorId =
      isUpdate && prev && Number.isInteger(prev.preferredColorId) && prev.preferredColorId >= 1
        ? prev.preferredColorId
        : null;
    if (hasExplicitColorPref) {
      const rawColorPref = Object.prototype.hasOwnProperty.call(body, "preferredColorId")
        ? body.preferredColorId
        : body.officialColorId;
      const colCheck = validateArenaColorPreferenceInput(rawColorPref);
      if (!colCheck.ok) {
        return jsonResponse({ ok: false, code: "INVALID_OFFICIAL_COLOR_ID", error: colCheck.error }, 400);
      }
      preferredColorId = colCheck.value;
    }

    let record = {
      teamSlug: isUpdate ? prev.teamSlug : teamSlug,
      ownerHash: sess.ownerHash,
      entryType,
      ...(entryType === "human" ? { skillLevel } : {}),
      ...(preferredDriverId ? { preferredDriverId } : {}),
      ...(preferredColorId !== null ? { preferredColorId } : {}),
      bio,
      status: "registered",
      registeredAt: prev && prev.registeredAt ? prev.registeredAt : nowIso,
      updatedAt: nowIso,
    };

    let myTeams;
    if (primaryDb) {
      const regRes = await registerOrUpdateTeamAtomicD1(primaryDb, record, {
        maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        allowSeededTakeover: false,
        limitErrorCode: "OWNER_TEAM_LIMIT_EXCEEDED",
        limitStatus: 403,
        nowMs,
      });
      if (!regRes.ok) {
        if (regRes.code === "TEAM_SLUG_TAKEN") {
          return jsonResponse(
            {
              ok: false,
              code: "TEAM_SLUG_TAKEN",
              error: `Team ID "${teamSlug}" is already taken — please choose another unique ID`,
            },
            409
          );
        }
        return jsonResponse(
          {
            ok: false,
            code: "OWNER_TEAM_LIMIT_EXCEEDED",
            error: `Maximum ${MAX_TEAMS_PER_OWNER} teams per GitHub account (${regRes.ownedCount || MAX_TEAMS_PER_OWNER} registered)`,
          },
          regRes.status || 403
        );
      }
      isUpdate = !regRes.created;
      record = mapD1TeamRowToRecord(regRes.row) || record;
      myTeams = (await listOwnedTeamsD1(primaryDb, sess.ownerHash)).map(sanitizePublicTeam);
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        const fullReg = await loadTeamsRegistryD1(primaryDb, nowMs);
        await saveTeamsRegistryKv(kv, fullReg);
      });
    } else {
      if (isUpdate) {
        teams[slugIndex] = record;
      } else {
        teams.push(record);
      }
      teams.sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));

      const nextRegistry = {
        schema: TEAMS_REGISTRY_SCHEMA,
        updatedAt: nowIso,
        rules: {
          uniqueTeamSlug: true,
          maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
        },
        teams,
      };
      await saveTeamsRegistryKv(store, nextRegistry);
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        await buildUpsertTeamStatement(db, { ...record, createdAt: record.registeredAt }, nowMs).run();
      });
      myTeams = teams.filter((t) => t.ownerHash === sess.ownerHash).map(sanitizePublicTeam);
    }

    let apiToken = null;
    let apiTokenExpiresAt = null;
    if (entryType === "model") {
      const tokenExpSec = Math.floor(nowMs / 1000) + TEAM_API_TOKEN_TTL_SECONDS;
      apiToken = await mintTeamApiToken({
        team: record.teamSlug.toLowerCase(),
        secret: signingSecret,
        expUnixSec: tokenExpSec,
      });
      apiTokenExpiresAt = new Date(tokenExpSec * 1000).toISOString();
    }

    return jsonResponse(
      {
        ok: true,
        action: isUpdate ? "updated" : "registered",
        team: sanitizePublicTeam(record),
        apiToken,
        apiTokenExpiresAt,
        teams: myTeams,
      },
      isUpdate ? 200 : 201
    );
  }

  // 1i. Self-service upload Bearer token mint/re-issue for an owned team
  const tokenMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/token$/);
  if (req.method === "POST" && tokenMatch) {
    const sess = await authenticateSessionRequest(req, env, nowMs);
    if (!sess.ok) {
      return jsonResponse({ ok: false, code: sess.code, error: sess.error }, sess.status);
    }
    const signingSecret = String(env.API_TOKEN_SIGNING_SECRET || "").trim();
    const primaryDb = getPrimaryD1(env);
    if ((!store && !primaryDb) || !signingSecret) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Registry storage unavailable" }, 503);
    }
    let rawTeam;
    try {
      rawTeam = decodeURIComponent(tokenMatch[1]).trim();
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_TEAM_SLUG", error: "Invalid team slug" }, 400);
    }
    if (!isValidTeamSlug(rawTeam)) {
      return jsonResponse({ ok: false, code: "INVALID_TEAM_SLUG", error: "Invalid team slug" }, 400);
    }
    const found = primaryDb
      ? await getTeamBySlugD1(primaryDb, rawTeam)
      : (await loadTeamsRegistryKv(store, nowMs)).teams.find(
          (t) => String(t.teamSlug || "").toLowerCase() === rawTeam.toLowerCase()
        );
    if (!found) {
      return jsonResponse({ ok: false, code: "TEAM_NOT_FOUND", error: `Team "${rawTeam}" not registered` }, 404);
    }
    if (found.ownerHash !== sess.ownerHash) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "You do not own this team" }, 403);
    }
    if (found.entryType === "human") {
      return jsonResponse(
        {
          ok: false,
          code: "HUMAN_ENTRY_NO_UPLOAD_TOKEN",
          error: "Human division entries do not use model upload tokens",
        },
        400
      );
    }
    const tokenExpSec = Math.floor(nowMs / 1000) + TEAM_API_TOKEN_TTL_SECONDS;
    const apiToken = await mintTeamApiToken({
      team: found.teamSlug.toLowerCase(),
      secret: signingSecret,
      expUnixSec: tokenExpSec,
    });
    return jsonResponse({
      ok: true,
      team: found.teamSlug,
      apiToken,
      apiTokenExpiresAt: new Date(tokenExpSec * 1000).toISOString(),
    });
  }

  // 2. Trusted attestation root public key (SPKI PEM)
  if (req.method === "GET" && pathname === "/v1/attestation/root-key") {
    const pubPem = normalizePem(env.ATTESTATION_ROOT_PUBKEY_PEM);
    if (!pubPem) {
      return jsonResponse({ ok: false, error: "Attestation root public key not configured" }, 503);
    }
    return new Response(pubPem + "\n", {
      status: 200,
      headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
    });
  }

  // 3. Attestation endpoint (supports live upstream AMD SEV-SNP CVM proxy, KV sev_snp_live / prep snapshot, or signed gateway report)
  if (
    req.method === "GET" &&
    (pathname === "/v1/attestation" || pathname === "/v1/tee/attestation")
  ) {
    const nonce = extractClientNonce(req, url);

    if (env.ENCLAVE_UPSTREAM_URL) {
      const upstream = `${String(env.ENCLAVE_UPSTREAM_URL).replace(/\/+$/, "")}/v1/attestation?nonce=${encodeURIComponent(nonce)}`;
      const upRes = await fetch(upstream, { headers: { Accept: "application/json" } });
      const text = await upRes.text();
      return new Response(text, {
        status: upRes.status,
        headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }

    const liveSnapshot = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
    if (liveSnapshot) {
      const liveReport = await buildSignedAttestationFromLiveSnapshot(env, liveSnapshot, nonce, nowMs);
      if (!liveReport) {
        return jsonResponse(
          { ok: false, error: "TEE attestation signer not configured on gateway" },
          503
        );
      }
      return jsonResponse(liveReport, 200);
    }
    if (enclaveMode === "sev_snp_live") {
      // Fail closed in sev_snp_live: NEVER silently serve static env keys while claiming live AMD SEV-SNP!
      return jsonResponse(
        {
          ok: false,
          code: "LIVE_ATTESTATION_NOT_PUBLISHED",
          error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
        },
        503
      );
    }

    const report = await buildSignedAttestation(env, nonce, nowMs);
    if (!report) {
      return jsonResponse(
        { ok: false, error: "TEE attestation public key / signer not configured on gateway" },
        503
      );
    }
    return jsonResponse(report, 200);
  }

  // 4. Daily quota lookup (UTC+8)
  const quotaMatch = pathname.match(/^\/v1\/quota\/([^/]+)$/);
  if (req.method === "GET" && quotaMatch) {
    let rawTeam;
    try {
      rawTeam = decodeURIComponent(quotaMatch[1]).trim();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    if (!isValidTeamSlug(rawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = rawTeam.toLowerCase();
    const utc8Day = getUtc8DateKey(nowMs);
    const primaryDb = getPrimaryD1(env);
    const used = primaryDb
      ? await getDailyQuotaD1(primaryDb, team, utc8Day)
      : Number(((await kvReadJson(store, `quota:${team}:${utc8Day}`)) || { used: 0 }).used) || 0;
    return jsonResponse({
      ok: true,
      team,
      utc8Day,
      limit: DAILY_COMPUTE_POINTS_LIMIT,
      used,
      remaining: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - used),
    });
  }

  return null;
}
