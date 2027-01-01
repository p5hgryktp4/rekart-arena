import { flushHighlightNotifications } from "../record-events.mjs";
import { dispatchDailyScheduledJobs } from "./domain/judge.mjs";
import { flushPendingOpsAlertsD1 } from "./domain/ops-alerts.mjs";
import {
  corsHeaders,
  jsonResponse,
} from "./lib/http.mjs";
import { handleJudgeAndAdminRoutes } from "./routes/judge-admin.mjs";
import { handlePublicBoardRoutes } from "./routes/public-boards.mjs";
import { handleReplayRoutes } from "./routes/replays.mjs";
import { handleSubmissionRoutes } from "./routes/submissions.mjs";
import { handleSystemAndAuthRoutes } from "./routes/system-auth.mjs";
import { handleTeamRoutes } from "./routes/teams.mjs";
import { resolveBinaryUploadCapabilities } from "./storage/blobs.mjs";
import {
  flushHighlightNotificationsD1,
  purgeExpiredEphemeralStateD1,
  syncD1ToKvFallback,
} from "./storage/d1-queries.mjs";
import {
  getPrimaryD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  syncHighlightsDocOutboxD1,
} from "./storage/d1-repository.mjs";

export async function handleArenaApiRequest(
  req,
  env = {},
  nowMsOverride = null,
  fetchImplOverride = null,
  ctx = null
) {
  const nowMs = typeof nowMsOverride === "number" ? nowMsOverride : Date.now();
  const fetchImpl = typeof fetchImplOverride === "function" ? fetchImplOverride : fetch;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const store = env.ARENA_STORE || null;
  const r2Bucket = env.ARENA_R2 || null;
  const mediaR2 = env.ARENA_MEDIA_R2 || null;
  const uploadCaps = resolveBinaryUploadCapabilities(env);
  const enclaveMode = String(env.ENCLAVE_MODE || "gateway_prep").trim();
  const seasonPhase = String(env.SEASON_PHASE || "phase0_prep").trim();
  const expectedMeas256 = String(env.TEE_MEASUREMENT_SHA256 || "").trim().toLowerCase();
  const expectedMeas384 = String(env.TEE_LAUNCH_MEASUREMENT_SHA384 || "").trim().toLowerCase();
  const githubClientId = String(env.GITHUB_OAUTH_CLIENT_ID || "").trim();
  const githubClientSecret = String(env.GITHUB_OAUTH_CLIENT_SECRET || "").trim();
  const resendApiKey = String(env.RESEND_API_KEY || "").trim();
  const turnstileSiteKey = String(env.TURNSTILE_SITE_KEY || "").trim();
  const turnstileSecretKey = String(env.TURNSTILE_SECRET_KEY || "").trim();

  const reqCtx = {
    req,
    env,
    ctx,
    nowMs,
    fetchImpl,
    url,
    pathname,
    store,
    r2Bucket,
    mediaR2,
    uploadCaps,
    enclaveMode,
    seasonPhase,
    expectedMeas256,
    expectedMeas384,
    githubClientId,
    githubClientSecret,
    resendApiKey,
    turnstileSiteKey,
    turnstileSecretKey,
  };

  const handlers = [
    handleSystemAndAuthRoutes,
    handleSubmissionRoutes,
    handleTeamRoutes,
    handlePublicBoardRoutes,
    handleJudgeAndAdminRoutes,
    handleReplayRoutes,
  ];
  for (const handler of handlers) {
    const res = await handler(reqCtx);
    if (res) return res;
  }

  return jsonResponse({ ok: false, error: "Endpoint not found" }, 404);
}

export async function handleArenaScheduledEvent(
  env = {},
  nowMsOverride = null,
  fetchImplOverride = null,
  ctx = null
) {
  const nowMs = typeof nowMsOverride === "number" ? nowMsOverride : Date.now();
  const fetchImpl = typeof fetchImplOverride === "function" ? fetchImplOverride : fetch;
  const store = env && env.ARENA_STORE ? env.ARENA_STORE : null;
  const seasonPhase = String((env && env.SEASON_PHASE) || "phase0_prep").trim();
  const primaryDb = getPrimaryD1(env);
  let highlightSummary;
  let opsAlertsSummary = null;
  let ephemeralGc = null;
  if (primaryDb) {
    ephemeralGc = await purgeExpiredEphemeralStateD1(primaryDb, nowMs);
    highlightSummary = await flushHighlightNotificationsD1({
      db: primaryDb,
      env,
      fetchImpl,
      nowMs,
      phase: seasonPhase,
      maxPerRun: 5,
    });
    opsAlertsSummary = await flushPendingOpsAlertsD1({
      db: primaryDb,
      env,
      fetchImpl,
      nowMs,
      maxPerRun: 5,
    });
    if (highlightSummary && ((Number(highlightSummary.sent) || 0) > 0 || (Number(highlightSummary.failed) || 0) > 0)) {
      await scheduleKvFallbackMirror(env, ctx, (kv) =>
        syncD1ToKvFallback(primaryDb, kv, { seasonPhase, nowMs })
      );
    }
  } else {
    highlightSummary = await flushHighlightNotifications({
      store,
      env,
      fetchImpl,
      nowMs,
      phase: seasonPhase,
      maxPerRun: 5,
    });
    if (highlightSummary && ((Number(highlightSummary.sent) || 0) > 0 || (Number(highlightSummary.failed) || 0) > 0)) {
      await scheduleD1ShadowSync(env, ctx, (db) =>
        syncHighlightsDocOutboxD1(db, store, seasonPhase, env, nowMs)
      );
    }
  }
  const dailyDispatches = await dispatchDailyScheduledJobs({
    store,
    env,
    fetchImpl,
    nowMs,
  });
  return {
    ...highlightSummary,
    ...(opsAlertsSummary ? { opsAlerts: opsAlertsSummary } : {}),
    ...(ephemeralGc ? { ephemeralGc } : {}),
    dailyDispatches,
  };
}
