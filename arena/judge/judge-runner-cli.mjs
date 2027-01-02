#!/usr/bin/env node
/*
 * ReKart Arena — Standard-Channel Judge Queue Consumer & Isolated Evaluator CLI.
 *
 * Connects the Cloudflare submission gateway (`POST /v1/judge/claim`,
 * `GET /v1/judge/submissions/:id/package`, `POST /v1/judge/submissions/:id/result`)
 * to the deterministic `rekart_phys.wasm` + `runTimeTrialEvent` judge core.
 *
 * Security model (Defense-in-Depth for Self-Hosted Runners):
 *   - Host process holds `JUDGE_RUNNER_SECRET`, validates origin-relative job URLs,
 *     enforces `<= 64 MiB` download limit and fail-closed SHA-256 verification BEFORE
 *     any untrusted code executes.
 *   - Air-gapped container mode (`--docker-image <imgName>`):
 *       * ZERO writable host bind mounts (container uses ONLY internal `--tmpfs /tmp`).
 *       * NEVER mounts `${REPO_ROOT}` (no `.git/config`, no `.rekart-arena.env`, no `arena/api`).
 *       * Mounts ONLY explicit read-only runtime subdirectories + read-only `/pack` + read-only `/in`.
 *       * Runs as unprivileged `--user 65532:65532` with `--network=none --cap-drop=ALL
 *         --security-opt=no-new-privileges --read-only --memory=4g --memory-swap=4g
 *         --ulimit core=0 --pids-limit=256 --entrypoint node`.
 *       * Streams framed JSON result over stdout (eliminating host symlink file-read attacks)
 *         and force-removes the named container in `finally` on timeout.
 *
 * Zero external npm dependencies.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveOfficialKartRuntimeSpec } from "../byoa/official-hashes.mjs";
import { loadByoaTrackRuntime } from "../byoa/track-runtime.mjs";
import { inspectArenaTrackWiring } from "../../WebClient/public/engine/arena-engine-adapter.js";
import { verifySubmission } from "../cli/rekart-arena-verify.mjs";
import {
  ARENA_BATTLE_BOARD_KEYS,
  ARENA_LIMITS,
  arenaDurationMsToSteps,
  normalizeArenaCoordinateFrame,
  normalizeArenaModelStepDtMs,
} from "../cli/submission-spec.mjs";
import {
  OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  buildSyntheticArenaTrack,
  loadDefaultRekartPhysAssets,
  runTimeTrialEvent,
} from "./race-runner.mjs";
import {
  MAX_REPLAY_FRAME_BYTES,
  formatReplayArtifactFrame,
  packJudgeTrackReplays,
  parseReplayArtifactFrame,
  uploadJudgeTrackReplays,
} from "./replay-artifacts.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const TRACK_POOLS_PATH = path.resolve(__dirname, "..", "byoa", "track-pools.json");
const WEEKLY_TRACKS_PATH = path.resolve(__dirname, "..", "registry", "weekly-tracks.json");

const DEFAULT_SINGLE_TRACK = "village_R01";
export const DEFAULT_OFFICIAL_MAX_DURATION_MS = 288_000; // 288 s (4.8 min) official TT ceiling
export const DEFAULT_OFFICIAL_MAX_STEPS = arenaDurationMsToSteps(
  DEFAULT_OFFICIAL_MAX_DURATION_MS,
  ARENA_LIMITS.PHYSICS_STEP_DT_MS
); // 36,000 physics steps @ 8 ms (125 Hz)
const VALID_ASSET_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HEX_64_RX = /^[0-9a-f]{64}$/;
const SAFE_PACKAGE_URL_RX = /^\/v1\/judge\/submissions\/sub_[a-z0-9_-]{8,64}\/package$/;
const SAFE_RESULT_URL_RX = /^\/v1\/judge\/submissions\/sub_[a-z0-9_-]{8,64}\/result$/;
const SAFE_REPLAYS_URL_RX = /^\/v1\/judge\/submissions\/sub_[a-z0-9_-]{8,64}\/replays$/;
const MAX_RESULT_JSON_BYTES = 256 * 1024;
const RESULT_FRAME_START = "___REKART_JUDGE_RESULT_JSON_START___";
const RESULT_FRAME_END = "___REKART_JUDGE_RESULT_JSON_END___";

export const HARD_JUDGE_INFRA_FAILURE_CODES = Object.freeze(
  new Set([
    "CONTAINER_EVAL_FAILED",
    "CONFIDENTIAL_CONTAINER_EVAL_FAILED",
    "TRACK_OR_KART_LOAD_FAILED",
    "TRACK_WIRING_INVALID",
    "TIME_TRIAL_RUNTIME_ERROR",
    "EVALUATION_ERROR",
    "PACKAGE_SHA_MISMATCH",
    "PACKAGE_SHA_MISSING",
    "decode",
  ])
);

function isHardJudgeInfraFailureCode(code) {
  if (!code) return false;
  return HARD_JUDGE_INFRA_FAILURE_CODES.has(code) || String(code).startsWith("encode-status-");
}

/**
 * Detect Judge infrastructure failures or host-contention false-kill anomalies
 * without letting a deterministic competitor bug (`DNF`, `PREFLIGHT_VERIFY_FAILED`,
 * or an intentional post-preflight infinite loop with normal host timer cadence)
 * falsely trigger a critical CI failure.
 */
export function detectJudgeEvaluationAnomaly(job, evalResult) {
  if (!evalResult || typeof evalResult !== "object") return null;
  const subId = String((job && job.submissionId) || evalResult.submissionId || "unknown");
  const board = String((job && job.board) || evalResult.board || "unknown");
  const team = String((job && job.team) || evalResult.team || "unknown");
  const failureCode = evalResult.passed ? null : String(evalResult.failureCode || "");
  const trackResults = Array.isArray(evalResult.trackResults) ? evalResult.trackResults : [];
  const metrics = evalResult.metrics && typeof evalResult.metrics === "object" ? evalResult.metrics : {};

  if (!evalResult.passed && isHardJudgeInfraFailureCode(failureCode)) {
    return {
      anomalous: true,
      severity: "critical",
      code: "HARD_JUDGE_INFRA_FAILURE",
      submissionId: subId,
      board,
      team,
      failureCode,
      summary: `Hard judge infrastructure failure (${failureCode}) on ${subId} (${team}, ${board}): ${String(evalResult.failureReason || "").slice(0, 180)}`,
    };
  }

  if (!evalResult.passed && failureCode === "STEP_TIMEOUT") {
    const timedOutTracks = trackResults.filter(
      (tr) => tr && tr.finished === false && (!tr.reason || tr.reason === "STEP_TIMEOUT")
    );
    const hasHostOverrun = timedOutTracks.some((tr) => {
      const t = tr.telemetry;
      if (!t || typeof t !== "object") return false;
      const overrun = Number(t.timeoutHostOverrunMs);
      const workerTimeout = Number(t.timeoutWorkerMs);
      return Number.isFinite(overrun) && overrun >= 12 && (!Number.isFinite(workerTimeout) || workerTimeout <= 45);
    });
    const hasNonDeterministicRetryPass = trackResults.some(
      (tr) => tr && tr.finished === true && Number(tr.attempts) > 1
    );
    const hasHostStallRecovered = trackResults.some(
      (tr) => tr && tr.telemetry && Number(tr.telemetry.hostStallRecovered) > 0
    );
    const e2eP99Ms = Number(metrics.e2eP99Ms);
    const fastPreflight = Number.isFinite(e2eP99Ms) && e2eP99Ms > 0 && e2eP99Ms <= 10;
    const provenSlowWorker = timedOutTracks.some((tr) => {
      const t = tr.telemetry;
      if (!t || typeof t !== "object") return false;
      return Number(t.timeoutWorkerMs) > 45 || Number(t.workerMaxStepMs) > 45;
    });

    if (hasHostOverrun || hasNonDeterministicRetryPass || hasHostStallRecovered) {
      const firstTimedOut = timedOutTracks[0] || null;
      const t = (firstTimedOut && firstTimedOut.telemetry) || {};
      return {
        anomalous: true,
        severity: "critical",
        code: "SUSPECTED_HOST_CONTENTION_TIMEOUT",
        submissionId: subId,
        board,
        team,
        failureCode,
        summary:
          `Host contention STEP_TIMEOUT on ${subId} (${team}, ${board}, track=${(firstTimedOut && firstTimedOut.trackId) || "?"}` +
          `, step=${t.timeoutStepIndex ?? "?"}, hostElapsedMs=${t.timeoutHostElapsedMs ?? "?"}, hostOverrunMs=${t.timeoutHostOverrunMs ?? "?"}` +
          `, workerMaxMs=${t.workerMaxStepMs ?? "?"}, preflightE2eP99Ms=${Number.isFinite(e2eP99Ms) ? e2eP99Ms : "?"})`,
      };
    }

    if (fastPreflight && !provenSlowWorker) {
      const firstTimedOut = timedOutTracks[0] || null;
      const t = (firstTimedOut && firstTimedOut.telemetry) || {};
      return {
        anomalous: false,
        severity: "warning",
        code: "FAST_PREFLIGHT_RUNTIME_STEP_TIMEOUT",
        submissionId: subId,
        board,
        team,
        failureCode,
        summary:
          `Fast-preflight model (e2eP99Ms=${e2eP99Ms}) hit runtime STEP_TIMEOUT on ${subId} (${team}, ${board}` +
          `, track=${(firstTimedOut && firstTimedOut.trackId) || "?"}, step=${t.timeoutStepIndex ?? "?"}, hostOverrunMs=${t.timeoutHostOverrunMs ?? 0})`,
      };
    }
  }

  if (evalResult.passed) {
    const inProcessStallTracks = trackResults.filter(
      (tr) => tr && tr.telemetry && Number(tr.telemetry.hostStallRecovered) > 0
    );
    const stepTimeoutRetryTracks = trackResults.filter(
      (tr) =>
        tr &&
        ((tr.telemetry && Number(tr.telemetry.stepTimeoutRetriesRecovered) > 0) ||
          Number(tr.attempts) > 1)
    );
    const totalInProcessStalls = inProcessStallTracks.reduce(
      (acc, tr) => acc + (Number(tr.telemetry && tr.telemetry.hostStallRecovered) || 0),
      0
    );
    const formatRetryTrackDiag = (tr) => {
      const t = (tr && tr.telemetry) || {};
      const parts = [];
      if (t.recoveredTimeoutStepIndex !== undefined) parts.push(`step=${t.recoveredTimeoutStepIndex}`);
      if (t.recoveredTimeoutHostElapsedMs !== undefined) parts.push(`hostElapsedMs=${t.recoveredTimeoutHostElapsedMs}`);
      if (t.recoveredTimeoutHostOverrunMs !== undefined) parts.push(`hostOverrunMs=${t.recoveredTimeoutHostOverrunMs}`);
      if (t.recoveredTimeoutWorkerMs !== undefined) parts.push(`workerMs=${t.recoveredTimeoutWorkerMs}`);
      return parts.length > 0 ? `${tr.trackId}(${parts.join(", ")})` : String(tr.trackId || "?");
    };

    if (totalInProcessStalls > 0) {
      const retrySuffix =
        stepTimeoutRetryTracks.length > 0
          ? `, stepTimeoutRetries=${stepTimeoutRetryTracks.map(formatRetryTrackDiag).join("; ")}`
          : "";
      return {
        anomalous: false,
        severity: "warning",
        code: "HOST_STALL_RECOVERED",
        submissionId: subId,
        board,
        team,
        summary:
          `Recovered transient host stall on ${subId} (${team}, ${board}): ` +
          `tracks=${inProcessStallTracks.map((t) => t.trackId).join(",")}, hostStallRecovered=${totalInProcessStalls}${retrySuffix}`,
      };
    }

    if (stepTimeoutRetryTracks.length > 0) {
      const totalRetries = stepTimeoutRetryTracks.reduce(
        (acc, tr) =>
          acc +
          (Number(tr.telemetry && tr.telemetry.stepTimeoutRetriesRecovered) ||
            Math.max(1, (Number(tr.attempts) || 2) - 1)),
        0
      );
      return {
        anomalous: false,
        severity: "warning",
        code: "STEP_TIMEOUT_RECOVERED",
        submissionId: subId,
        board,
        team,
        summary:
          `Recovered first-attempt STEP_TIMEOUT via track retry on ${subId} (${team}, ${board}): ` +
          `tracks=${stepTimeoutRetryTracks.map(formatRetryTrackDiag).join("; ")}, retries=${totalRetries}`,
      };
    }
  }

  return null;
}

function resolveLocalOpsAlertWebhookUrl() {
  const explicit = String(process.env.REKART_JUDGE_ALERT_WEBHOOK_URL || "").trim();
  if (explicit) return explicit;
  try {
    const cfgPath = path.join(os.homedir(), ".config", "imessage-webhook", "config.json");
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const bind = String((cfg && cfg.bind) || "127.0.0.1").trim();
    const port = Number(cfg && cfg.port) || 8787;
    const secret = String((cfg && cfg.path_secret) || "").trim();
    if (!secret || (bind !== "127.0.0.1" && bind !== "localhost")) return null;
    return `http://127.0.0.1:${port}/send/${encodeURIComponent(secret)}`;
  } catch {
    return null;
  }
}

export async function emitJudgeAnomalyAlert(
  anomaly,
  { sendLocalWebhook = false, alertWebhookUrl = null, fetchImpl = globalThis.fetch } = {}
) {
  if (!anomaly || typeof anomaly !== "object") return { logged: false, webhookSent: false };
  const ghCmd = anomaly.severity === "critical" ? "error" : "warning";
  const cleanSummary = String(anomaly.summary || anomaly.code || "Judge anomaly").replace(/[\r\n]+/g, " ");
  console.error(`[JUDGE_ANOMALY] ${JSON.stringify(anomaly)}`);
  console.error(`::${ghCmd} title=ReKart Judge (${anomaly.code || "ANOMALY"})::${cleanSummary}`);

  const shouldNotifyWebhook =
    (Boolean(alertWebhookUrl) || Boolean(sendLocalWebhook)) &&
    (anomaly.severity === "critical" || anomaly.code === "FAST_PREFLIGHT_RUNTIME_STEP_TIMEOUT");
  if (!shouldNotifyWebhook || typeof fetchImpl !== "function") {
    return { logged: true, webhookSent: false };
  }
  const targetUrl = String(alertWebhookUrl || resolveLocalOpsAlertWebhookUrl() || "").trim();
  if (!targetUrl) {
    return { logged: true, webhookSent: false };
  }
  try {
    const text = `[ReKart Judge][${String(anomaly.severity || "alert").toUpperCase()}] ${cleanSummary}`;
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text }),
    };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(4000);
    }
    const res = await fetchImpl(targetUrl, init);
    return { logged: true, webhookSent: Boolean(res && res.ok) };
  } catch {
    // Never log webhook URL (may contain path_secret) or block evaluation reporting.
    return { logged: true, webhookSent: false };
  }
}

// Explicit non-secret read-only subdirectories mounted into air-gapped Docker container.
// NEVER mounts REPO_ROOT, `.git`, dotfiles, `.rekart-arena.env`, or `arena/api`.
const DOCKER_ALLOWED_CODE_SUBDIRS = Object.freeze([
  "arena/byoa",
  "arena/cli",
  "arena/judge",
  "arena/registry",
  "WebClient/public",
]);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/**
 * Safely read a bounded regular JSON file without following symlinks (O_NOFOLLOW).
 */
export function safeReadNoFollowJson(filePath, maxBytes = MAX_RESULT_JSON_BYTES) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error("Refusing non-regular file");
      err.code = "UNSAFE_RESULT_FILE";
      throw err;
    }
    if (st.size > maxBytes) {
      const err = new Error(`File exceeds max allowed size (${maxBytes} bytes)`);
      err.code = "RESULT_FILE_TOO_LARGE";
      throw err;
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function resolveContainedFile(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

/**
 * Resolve the official ordered track ID list for a competition board key.
 */
export function resolveBoardTrackIds(board, trackId = null) {
  const cleanBoard = String(board || "single_tt").trim();
  if (cleanBoard === "single_tt") {
    const t = String(trackId || DEFAULT_SINGLE_TRACK).trim() || DEFAULT_SINGLE_TRACK;
    return [t];
  }
  if (cleanBoard === "battle_single") {
    return [DEFAULT_SINGLE_TRACK];
  }
  if (cleanBoard === "weekly_tt") {
    const weeklyDoc = readJsonFile(WEEKLY_TRACKS_PATH);
    const tracks = weeklyDoc && weeklyDoc.currentWeek && Array.isArray(weeklyDoc.currentWeek.tracks)
      ? weeklyDoc.currentWeek.tracks
      : [];
    if (tracks.length === 0) {
      throw new Error("weekly-tracks.json has no active currentWeek.tracks");
    }
    return tracks.slice();
  }
  const poolsDoc = readJsonFile(TRACK_POOLS_PATH);
  if (cleanBoard === "classic_tt" || cleanBoard === "battle_classic") {
    return (poolsDoc.classicRandomPool && poolsDoc.classicRandomPool.tracks) || [];
  }
  if (cleanBoard === "hard_tt" || cleanBoard === "battle_hard") {
    return (poolsDoc.hardRandomPool && poolsDoc.hardRandomPool.tracks) || [];
  }
  if (cleanBoard === "popular_tt" || cleanBoard === "battle_popular") {
    return (poolsDoc.popularPool && poolsDoc.popularPool.tracks) || [];
  }
  if (cleanBoard === "all_tt") {
    return (poolsDoc.allNormalRaceTracks && poolsDoc.allNormalRaceTracks.tracks) || [];
  }
  throw new Error(`Unsupported board key for judge evaluation: "${cleanBoard}"`);
}

export function loadKartSpecFromPack({ packDir = null, kartId = "demo_kart" } = {}) {
  const cleanId = String(kartId || "demo_kart").trim() || "demo_kart";
  if (!VALID_ASSET_ID_RX.test(cleanId) || cleanId.includes("..")) {
    throw new Error(`Invalid kartId "${cleanId}"`);
  }
  const defaults = loadDefaultRekartPhysAssets();
  if (packDir) {
    const resolvedPack = path.resolve(packDir);
    for (const candidate of [cleanId, cleanId.toLowerCase()]) {
      const p = resolveContainedFile(resolvedPack, `karts/${candidate}.json`);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return {
          kartId: candidate,
          spec: { id: candidate, ...resolveOfficialKartRuntimeSpec(candidate, readJsonFile(p)).kart },
        };
      }
    }
    if (cleanId !== "demo_kart") {
      throw new Error(`Kart "${cleanId}" not found in physics pack: ${path.join(resolvedPack, "karts")}`);
    }
  }
  return { kartId: "demo_kart", spec: defaults.demoKart };
}

export function loadTracksForBoard({ board, trackId = null, packDir = null, allowSynthetic = false, nativeCoordinates = true } = {}) {
  const trackIds = resolveBoardTrackIds(board, trackId);
  if (trackIds.length === 0) {
    throw new Error(`Empty track pool resolved for board "${board}"`);
  }
  const loaded = [];
  for (const tid of trackIds) {
    if (packDir) {
      const runtime = loadByoaTrackRuntime({
        packDir,
        trackId: tid,
        strictTrackLookup: !allowSynthetic,
        nativeCoordinates,
      });
      if (runtime) {
        const wiring = inspectArenaTrackWiring(runtime);
        if (!wiring.ok) {
          const summary = wiring.issues.map((i) => `[${i.code}] ${i.message}`).join(" | ");
          const err = new Error(`Judge track wiring invalid for "${tid}": ${summary}`);
          err.code = "TRACK_WIRING_INVALID";
          err.diagnostics = wiring;
          throw err;
        }
        loaded.push(runtime);
        continue;
      }
    }
    if (!allowSynthetic) {
      throw new Error(`Missing official track "${tid}" in pack "${packDir || "(none)"}"`);
    }
    loaded.push(buildSyntheticArenaTrack({ trackId: tid }));
  }
  return loaded;
}

/**
 * Pure offline evaluator for a single downloaded standard `.zip` submission.
 * Safe to execute inside an air-gapped `--network=none` Docker container.
 */
export async function evaluateLocalStandardJob({
  job,
  zipPath,
  packDir = null,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 2,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  verifySteps = 128,
  runnerId = "standard-runner",
  exportReplays = true,
} = {}) {
  if (!job || typeof job !== "object" || !job.submissionId) {
    throw new Error("evaluateLocalStandardJob requires a valid job object");
  }
  const expectedSha = String(job.packageSha256 || "").trim().toLowerCase();
  if (!HEX_64_RX.test(expectedSha)) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: "PACKAGE_SHA_MISSING",
      failureReason: "Job metadata missing valid 64-hex packageSha256 (fail-closed)",
      runnerId,
      trackResults: [],
    };
  }
  const resolvedZip = path.resolve(zipPath);
  if (!fs.existsSync(resolvedZip) || !fs.statSync(resolvedZip).isFile()) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: "PACKAGE_FILE_MISSING",
      failureReason: "Downloaded submission.zip file missing on runner",
      runnerId,
      trackResults: [],
    };
  }
  const zipStat = fs.statSync(resolvedZip);
  if (zipStat.size <= 0 || zipStat.size > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: "PACKAGE_TOO_LARGE",
      failureReason: `submission.zip size (${zipStat.size} bytes) out of bounds`,
      runnerId,
      trackResults: [],
    };
  }

  const zipBuf = fs.readFileSync(resolvedZip);
  const actualSha = sha256Hex(zipBuf);
  if (actualSha !== expectedSha) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: "PACKAGE_SHA_MISMATCH",
      failureReason: `Downloaded submission SHA-256 mismatch (${actualSha.slice(0, 12)} != ${expectedSha.slice(0, 12)})`,
      runnerId,
      trackResults: [],
    };
  }

  // 1. Pre-flight compliance, static AST/ONNX audit, budget & determinism verify
  const jobCoordinateFrame = normalizeArenaCoordinateFrame(job.coordinateFrame, null);
  let verifyRes;
  try {
    verifyRes = await verifySubmission(resolvedZip, {
      steps: verifySteps,
      packDir: packDir || undefined,
      boardKey: job.board || undefined,
      trackId: job.trackId || undefined,
      ...(jobCoordinateFrame ? { coordinateFrame: jobCoordinateFrame } : {}),
    });
  } catch (err) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: "PREFLIGHT_VERIFY_CRASH",
      failureReason: String((err && err.message) || err).slice(0, 240),
      runnerId,
      trackResults: [],
    };
  }

  if (!verifyRes.ok) {
    const firstErr = Array.isArray(verifyRes.errors) && verifyRes.errors[0] ? verifyRes.errors[0] : null;
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "AI",
      failureCode: (firstErr && firstErr.code) || "PREFLIGHT_VERIFY_FAILED",
      failureReason: ((firstErr && firstErr.message) || "Pre-flight verify failed").slice(0, 240),
      runnerId,
      trackResults: [],
    };
  }

  const normalizedManifest =
    verifyRes.phases && verifyRes.phases.manifest && verifyRes.phases.manifest.normalized
      ? verifyRes.phases.manifest.normalized
      : {};
  const isNativeTas = normalizedManifest.submissionKind === "tas";
  const kartId = String(normalizedManifest.kartId || job.kartId || "demo_kart");
  const declaredTas = isNativeTas || Boolean(normalizedManifest.declaredTas === true);
  const effectiveCoordinateFrame = isNativeTas
    ? "native"
    : (
        normalizeArenaCoordinateFrame(normalizedManifest.coordinateFrame, null) ||
        jobCoordinateFrame ||
        "native"
      );
  const useNativeCoordinates = effectiveCoordinateFrame !== "web-mirrored";

  if (isNativeTas && ARENA_BATTLE_BOARD_KEYS.has(String(job.board || ""))) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: "TAS",
      failureCode: "TAS_BATTLE_FORBIDDEN",
      failureReason: `Native TAS submissions are disallowed on battle board "${job.board}"`,
      runnerId,
      trackResults: [],
    };
  }

  let tracks;
  let kartLoaded;
  try {
    tracks = loadTracksForBoard({
      board: job.board,
      trackId: job.trackId || null,
      packDir,
      allowSynthetic,
      nativeCoordinates: useNativeCoordinates,
    });
    kartLoaded = loadKartSpecFromPack({ packDir, kartId });
  } catch (err) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: declaredTas ? "TAS" : "AI",
      failureCode: err && err.code === "TRACK_WIRING_INVALID" ? "TRACK_WIRING_INVALID" : "TRACK_OR_KART_LOAD_FAILED",
      failureReason: String((err && err.message) || err).slice(0, 240),
      runnerId,
      trackResults: [],
    };
  }

  // X-122: battle_* qualification submissions are single-car TT qualifiers;
  // only real multi-car daily battle matches export & enqueue battle replays.
  const exportSubmissionReplays = Boolean(exportReplays) && !ARENA_BATTLE_BOARD_KEYS.has(String(job.board || ""));

  // 2. Official Time Trial evaluation (single deterministic run per track, Hardest-First Fail-Fast)
  let ttRes;
  try {
    ttRes = await runTimeTrialEvent({
      runId: job.submissionId,
      boardKey: job.board,
      tracks,
      racer: {
        racerId: job.team,
        teamId: job.team,
        kartId,
        declaredTas,
        ...((job.driverId || normalizedManifest.driverId)
          ? { driverId: job.driverId || normalizedManifest.driverId }
          : {}),
        ...((Number.isInteger(job.officialColorId) && job.officialColorId >= 1)
          ? { officialColorId: job.officialColorId }
          : (Number.isInteger(normalizedManifest.officialColorId) && normalizedManifest.officialColorId >= 1
            ? { officialColorId: normalizedManifest.officialColorId }
            : {})),
        ...(!isNativeTas
          ? { decisionStepDtMs: normalizeArenaModelStepDtMs(normalizedManifest.stepDtMs, ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS) }
          : {}),
        ...(typeof normalizedManifest.dualBoostAuto === "boolean"
          ? { dualBoostAuto: normalizedManifest.dualBoostAuto }
          : {}),
        botSpec: {
          kind: isNativeTas ? "tas-submission-zip" : "submission-zip",
          zipPath: resolvedZip,
        },
      },
      attemptsPerTrack: isNativeTas ? 1 : attemptsPerTrack,
      concurrency,
      maxSteps,
      kart: kartLoaded.spec,
      exportKsv: exportSubmissionReplays,
      exportKsvx: exportSubmissionReplays,
    });
  } catch (err) {
    return {
      passed: false,
      finishTimeMs: null,
      tasTag: declaredTas ? "TAS" : "AI",
      failureCode: (err && err.code) || "TIME_TRIAL_RUNTIME_ERROR",
      failureReason: String((err && err.message) || err).slice(0, 240),
      runnerId,
      trackResults: [],
    };
  }

  const schedule = ttRes.schedule || {};
  const passed = Boolean(
    schedule.passed === true && Number.isFinite(Number(schedule.totalTimeMs)) && Number(schedule.totalTimeMs) > 0
  );
  const finishTimeMs = passed ? Math.round(Number(schedule.totalTimeMs)) : null;
  const tasTag = ttRes.tasAnalysis && ttRes.tasAnalysis.tag === "TAS" ? "TAS" : declaredTas ? "TAS" : "AI";
  const trackResults = (schedule.trackResults || []).map((tr) => ({
    trackId: tr.trackId,
    finished: Boolean(tr.finished),
    finishTimeMs: tr.finished && Number.isFinite(Number(tr.finishTimeMs)) ? Math.round(Number(tr.finishTimeMs)) : null,
    attempts: Number.isFinite(Number(tr.rawResult && tr.rawResult.attempts))
      ? Number(tr.rawResult.attempts)
      : attemptsPerTrack,
    ...(tr.reason ? { reason: String(tr.reason).slice(0, 160) } : {}),
    ...(tr.rawResult && tr.rawResult.telemetry ? { telemetry: tr.rawResult.telemetry } : {}),
  }));

  const tasTiming =
    (ttRes && ttRes.tasTimingSummary) ||
    (verifyRes.metrics && verifyRes.metrics.timingSummary) ||
    null;
  const modelDecisionStepDtMs = !isNativeTas
    ? normalizeArenaModelStepDtMs(normalizedManifest.stepDtMs, ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS)
    : null;
  const metrics = {
    ...(isNativeTas
      ? { submissionKind: "tas" }
      : { decisionStepDtMs: modelDecisionStepDtMs, coordinateFrame: effectiveCoordinateFrame }),
    ...(tasTiming
      ? {
          timingMode: tasTiming.timingMode,
          ...(Number.isFinite(Number(tasTiming.stepDtMs)) ? { stepDtMs: Math.trunc(Number(tasTiming.stepDtMs)) } : { stepDtMs: null }),
          ...(Number.isFinite(Number(tasTiming.sampleRateHz)) ? { sampleRateHz: Number(tasTiming.sampleRateHz) } : {}),
          ...(Number.isFinite(Number(tasTiming.effectiveSampleRateHz)) ? { effectiveSampleRateHz: Number(tasTiming.effectiveSampleRateHz) } : {}),
          hasActionEvents: Boolean(tasTiming.hasActionEvents),
        }
      : {}),
    ...(verifyRes.metrics && Number.isFinite(verifyRes.metrics.samplerP99Ms)
      ? { samplerP99Ms: Number(verifyRes.metrics.samplerP99Ms.toFixed(3)) }
      : {}),
    ...(verifyRes.metrics && Number.isFinite(verifyRes.metrics.e2eP99Ms)
      ? { e2eP99Ms: Number(verifyRes.metrics.e2eP99Ms.toFixed(3)) }
      : {}),
    ...(verifyRes.phases && verifyRes.phases.onnx && Number.isFinite(verifyRes.phases.onnx.totalMacs)
      ? { macs: verifyRes.phases.onnx.totalMacs }
      : {}),
    ...(Number.isFinite(normalizedManifest.obsBytes) && normalizedManifest.obsBytes > 0 ? { obsBytes: normalizedManifest.obsBytes } : {}),
  };

  const evalOut = {
    passed,
    finishTimeMs,
    tasTag,
    failureCode: passed ? null : String(schedule.failureReason || "DNF").slice(0, 80),
    failureReason: passed
      ? null
      : `Did not finish on ${schedule.failedTrackId || "track"}: ${schedule.failureReason || "DNF"}`,
    runnerId,
    trackResults,
    metrics,
  };
  const anomaly = detectJudgeEvaluationAnomaly(job, evalOut);
  if (anomaly) {
    evalOut.judgeAnomaly = {
      anomalous: Boolean(anomaly.anomalous),
      severity: anomaly.severity,
      code: anomaly.code,
      summary: anomaly.summary,
    };
  }
  const packedReplays = passed && exportSubmissionReplays
    ? packJudgeTrackReplays(ttRes.trackReplays || [])
    : [];
  if (Array.isArray(ttRes.trackReplays)) ttRes.trackReplays.length = 0;
  Object.defineProperty(evalOut, "_packedReplays", {
    value: packedReplays,
    enumerable: false,
    configurable: true,
  });
  return evalOut;
}

function validateParsedEvalResult(raw, runnerId) {
  if (!raw || typeof raw !== "object" || typeof raw.passed !== "boolean") {
    throw new Error("Invalid container evaluation result schema");
  }
  const passed = raw.passed === true;
  const finishTimeMs =
    passed && Number.isFinite(Number(raw.finishTimeMs)) && Number(raw.finishTimeMs) > 0
      ? Math.round(Number(raw.finishTimeMs))
      : null;
  if (passed && finishTimeMs === null) {
    throw new Error("Passed container result missing positive finishTimeMs");
  }
  const tasTag = String(raw.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
  return {
    passed,
    finishTimeMs,
    tasTag,
    failureCode: passed ? null : String(raw.failureCode || "EVALUATION_FAILED").slice(0, 80),
    failureReason: passed ? null : String(raw.failureReason || "Evaluation failed").slice(0, 240),
    runnerId,
    trackResults: Array.isArray(raw.trackResults) ? raw.trackResults.slice(0, 160) : [],
    ...(raw.metrics && typeof raw.metrics === "object" ? { metrics: raw.metrics } : {}),
    ...(raw.judgeAnomaly && typeof raw.judgeAnomaly === "object" ? { judgeAnomaly: raw.judgeAnomaly } : {}),
  };
}

function buildStandardFrameMarkers(nonce = "") {
  const clean = String(nonce || "").trim();
  if (!clean) {
    return { start: RESULT_FRAME_START, end: RESULT_FRAME_END };
  }
  return {
    start: `___REKART_JUDGE_RESULT_JSON_START_${clean}___`,
    end: `___REKART_JUDGE_RESULT_JSON_END_${clean}___`,
  };
}

function parseFramedContainerStdout(stdoutStr, runnerId, frameNonce = "") {
  const markers = buildStandardFrameMarkers(frameNonce);
  const startIdx = stdoutStr.lastIndexOf(markers.start);
  const endIdx = startIdx >= 0 ? stdoutStr.indexOf(markers.end, startIdx + markers.start.length) : -1;
  if (startIdx < 0 || endIdx < 0) {
    throw new Error("Container did not emit framed evaluation result");
  }
  const jsonBody = stdoutStr.slice(startIdx + markers.start.length, endIdx).trim();
  if (Buffer.byteLength(jsonBody, "utf8") > MAX_RESULT_JSON_BYTES) {
    throw new Error("Container evaluation result exceeded size limit");
  }
  return validateParsedEvalResult(JSON.parse(jsonBody), runnerId);
}

/**
 * Execute `--eval-local` inside an air-gapped Docker container with:
 *   - ZERO writable host bind mounts (read-only code subdirs, read-only /pack, read-only /in)
 *   - ZERO `.git` / dotfiles / `.rekart-arena.env` / `arena/api` exposure
 *   - Unprivileged `--user 65532:65532`, `--network=none`, `--cap-drop=ALL`, `--memory-swap`, `--ulimit core=0`
 *   - Guaranteed container removal (`docker rm -f`) in `finally` on timeout
 */
function runInAirGappedDocker({
  dockerImage,
  dockerBin = "docker",
  inDir,
  packDir,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 4,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  memoryLimit = "4g",
  cpusLimit = "4",
  timeoutMs = 12 * 60 * 1000,
  runnerId = "standard-runner",
  expectedTrackIds = null,
}) {
  const containerName = `rekart-judge-${crypto.randomBytes(6).toString("hex")}`;
  const frameNonce = crypto.randomBytes(16).toString("hex");
  const args = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--user",
    "65532:65532",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m",
    "--memory",
    String(memoryLimit),
    "--memory-swap",
    String(memoryLimit),
    "--cpus",
    String(cpusLimit),
    "--pids-limit",
    "256",
    "--ulimit",
    "core=0",
    "--entrypoint",
    "node",
    "-e",
    "HOME=/tmp",
    "-v",
    `${path.resolve(inDir)}:/in:ro`,
  ];

  // Bind-mount ONLY explicit runtime code subdirectories read-only (NEVER REPO_ROOT or .git!)
  for (const relSubdir of DOCKER_ALLOWED_CODE_SUBDIRS) {
    const absSubdir = path.join(REPO_ROOT, relSubdir);
    if (fs.existsSync(absSubdir)) {
      args.push("-v", `${absSubdir}:/app/${relSubdir}:ro`);
    }
  }
  if (packDir) {
    args.push("-v", `${path.resolve(packDir)}:/pack:ro`);
  }

  args.push(
    String(dockerImage),
    "/app/arena/judge/judge-runner-cli.mjs",
    "--eval-local",
    "/in/job.json",
    "--zip",
    "/in/submission.zip",
    "--out",
    "-",
    "--frame-nonce",
    frameNonce,
    "--attempts",
    String(attemptsPerTrack),
    "--concurrency",
    String(concurrency),
    "--max-steps",
    String(maxSteps)
  );
  if (packDir) {
    args.push("--pack", "/pack");
  }
  if (allowSynthetic) {
    args.push("--allow-synthetic");
  }

  try {
    const stdout = execFileSync(dockerBin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      maxBuffer: MAX_REPLAY_FRAME_BYTES + 2 * 1024 * 1024,
    });
    const parsed = parseFramedContainerStdout(stdout, runnerId, frameNonce);
    let packedReplays = [];
    if (parsed.passed) {
      try {
        packedReplays = parseReplayArtifactFrame(stdout, frameNonce, { expectedTrackIds });
      } catch (err) {
        console.error(
          `[judge-runner] parseReplayArtifactFrame failed: ${String((err && err.message) || "parse error").slice(0, 180)}`
        );
        packedReplays = [];
      }
    }
    Object.defineProperty(parsed, "_packedReplays", {
      value: packedReplays,
      enumerable: false,
      configurable: true,
    });
    return parsed;
  } finally {
    try {
      execFileSync(dockerBin, ["rm", "-f", containerName], {
        stdio: "ignore",
        timeout: 10000,
      });
    } catch {
      // Already exited & removed by --rm
    }
  }
}

async function readBoundedResponseBytes(res, maxBytes) {
  const cl = Number(res.headers && res.headers.get ? res.headers.get("content-length") : NaN);
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, overflow: true, bytes: null };
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) return { ok: false, overflow: true, bytes: null };
    return { ok: true, overflow: false, bytes: Buffer.from(ab) };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, overflow: true, bytes: null };
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return { ok: true, overflow: false, bytes: Buffer.concat(chunks, total) };
}

/**
 * Claim, download, verify SHA-256 on host, evaluate, and report up to `maxJobs` queued standard submissions.
 */
export async function runJudgeWorkerCycle({
  endpoint,
  secret,
  runnerId = os.hostname() || "standard-runner",
  packDir = null,
  allowSynthetic = false,
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  concurrency = 2,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  maxJobs = 20,
  boards = null,
  leaseMs = 15 * 60 * 1000,
  containerTimeoutMs = 12 * 60 * 1000,
  dockerImage = null,
  dockerBin = "docker",
  sendLocalAlertWebhook = false,
  alertWebhookUrl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(endpoint || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("judge-runner: --endpoint is required");
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("judge-runner: --secret / JUDGE_RUNNER_SECRET (>= 16 chars) is required");
  }
  const effectiveLeaseMs = Math.max(120_000, Math.min(30 * 60 * 1000, Math.trunc(Number(leaseMs) || 15 * 60 * 1000)));
  // Guarantee container timeout is strictly shorter than lease so another runner cannot reclaim mid-run.
  const effectiveContainerTimeoutMs = Math.min(
    Math.max(30_000, Math.trunc(Number(containerTimeoutMs) || 12 * 60 * 1000)),
    Math.max(30_000, effectiveLeaseMs - 60_000)
  );

  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };

  const processed = [];
  const anomalies = [];

  for (let i = 0; i < maxJobs; i += 1) {
    const claimRes = await fetchImpl(`${base}/v1/judge/claim`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        runnerId,
        leaseMs: effectiveLeaseMs,
        ...(Array.isArray(boards) && boards.length > 0 ? { boards } : {}),
      }),
    });
    if (!claimRes.ok) {
      const errText = await claimRes.text().catch(() => "");
      throw new Error(`Claim failed (HTTP ${claimRes.status}): ${errText.slice(0, 200)}`);
    }
    const claimDoc = await claimRes.json();
    if (!claimDoc || !claimDoc.job) {
      break;
    }

    const job = claimDoc.job;
    if (!SAFE_PACKAGE_URL_RX.test(String(job.packageUrl || "")) || !SAFE_RESULT_URL_RX.test(String(job.resultUrl || ""))) {
      throw new Error(`Refusing untrusted job endpoint URLs for ${String(job.submissionId || "unknown")}`);
    }
    if (job.replaysUrl && !SAFE_REPLAYS_URL_RX.test(String(job.replaysUrl))) {
      throw new Error(`Refusing untrusted job replaysUrl for ${String(job.submissionId || "unknown")}`);
    }

    const expectedSha = String(job.packageSha256 || "").trim().toLowerCase();
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-judge-in-"));
    try {
      // Allow unprivileged container UID (65532) read-only access to staged input files
      try {
        fs.chmodSync(jobDir, 0o755);
      } catch {
        // Ignore on Windows
      }

      if (!HEX_64_RX.test(expectedSha)) {
        const failPayload = {
          passed: false,
          finishTimeMs: null,
          tasTag: "AI",
          failureCode: "PACKAGE_SHA_MISSING",
          failureReason: "Claimed job missing valid 64-hex packageSha256",
          runnerId,
          trackResults: [],
        };
        await fetchImpl(`${base}${job.resultUrl}`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(failPayload),
        });
        processed.push({ submissionId: job.submissionId, board: job.board, team: job.team, ...failPayload });
        continue;
      }

      let pkgRes;
      try {
        pkgRes = await fetchImpl(`${base}${job.packageUrl}`, {
          method: "GET",
          headers: authHeaders,
        });
      } catch (netErr) {
        // Transient network error: skip permanent failure report so lease retries cleanly
        throw new Error(`Transient package download error for ${job.submissionId}: ${(netErr && netErr.message) || netErr}`);
      }
      if (pkgRes.status >= 500 || pkgRes.status === 429) {
        // Transient server error: do NOT permanently fail submission; let lease expire & retry
        throw new Error(`Transient package download HTTP ${pkgRes.status} for ${job.submissionId}`);
      }
      if (!pkgRes.ok) {
        const failPayload = {
          passed: false,
          finishTimeMs: null,
          tasTag: "AI",
          failureCode: "PACKAGE_DOWNLOAD_FAILED",
          failureReason: `Gateway returned HTTP ${pkgRes.status} when downloading submission package`,
          runnerId,
          trackResults: [],
        };
        await fetchImpl(`${base}${job.resultUrl}`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(failPayload),
        });
        processed.push({ submissionId: job.submissionId, board: job.board, team: job.team, ...failPayload });
        continue;
      }

      const boundedPkg = await readBoundedResponseBytes(pkgRes, ARENA_LIMITS.MAX_PACKAGE_BYTES);
      if (!boundedPkg.ok || !boundedPkg.bytes) {
        const failPayload = {
          passed: false,
          finishTimeMs: null,
          tasTag: "AI",
          failureCode: "PACKAGE_TOO_LARGE",
          failureReason: `Downloaded submission exceeded ${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes limit`,
          runnerId,
          trackResults: [],
        };
        await fetchImpl(`${base}${job.resultUrl}`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(failPayload),
        });
        processed.push({ submissionId: job.submissionId, board: job.board, team: job.team, ...failPayload });
        continue;
      }

      // Host-side fail-closed SHA-256 verification BEFORE touching Docker or any evaluator
      const actualSha = sha256Hex(boundedPkg.bytes);
      if (actualSha !== expectedSha) {
        const failPayload = {
          passed: false,
          finishTimeMs: null,
          tasTag: "AI",
          failureCode: "PACKAGE_SHA_MISMATCH",
          failureReason: `Host SHA-256 verification mismatch (${actualSha.slice(0, 12)} != ${expectedSha.slice(0, 12)})`,
          runnerId,
          trackResults: [],
        };
        await fetchImpl(`${base}${job.resultUrl}`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(failPayload),
        });
        processed.push({ submissionId: job.submissionId, board: job.board, team: job.team, ...failPayload });
        continue;
      }

      const zipPath = path.join(jobDir, "submission.zip");
      const jobPath = path.join(jobDir, "job.json");
      fs.writeFileSync(zipPath, boundedPkg.bytes, { mode: 0o644 });
      fs.writeFileSync(jobPath, JSON.stringify(job, null, 2), { encoding: "utf8", mode: 0o644 });

      let evalResult;
      if (dockerImage) {
        let expectedTrackIds = null;
        try {
          expectedTrackIds = new Set(resolveBoardTrackIds(job.board, job.trackId || null));
        } catch {
          expectedTrackIds = null;
        }
        try {
          evalResult = runInAirGappedDocker({
            dockerImage,
            dockerBin,
            inDir: jobDir,
            packDir,
            allowSynthetic,
            attemptsPerTrack,
            concurrency,
            maxSteps,
            timeoutMs: effectiveContainerTimeoutMs,
            runnerId,
            expectedTrackIds,
          });
        } catch {
          // Never echo raw host/parse/docker exception strings back to the submitter (prevents secret oracle leaks)
          evalResult = {
            passed: false,
            finishTimeMs: null,
            tasTag: "AI",
            failureCode: "CONTAINER_EVAL_FAILED",
            failureReason: "Isolated judge container failed or timed out during evaluation",
            runnerId,
            trackResults: [],
          };
        }
      } else {
        evalResult = await evaluateLocalStandardJob({
          job,
          zipPath,
          packDir,
          allowSynthetic,
          attemptsPerTrack,
          concurrency,
          maxSteps,
          runnerId,
        });
      }

      const detectedAnomaly = detectJudgeEvaluationAnomaly(job, evalResult);
      if (detectedAnomaly) {
        if (!evalResult.judgeAnomaly) {
          evalResult = {
            ...evalResult,
            judgeAnomaly: {
              anomalous: Boolean(detectedAnomaly.anomalous),
              severity: detectedAnomaly.severity,
              code: detectedAnomaly.code,
              summary: detectedAnomaly.summary,
            },
          };
        }
        anomalies.push(detectedAnomaly);
        await emitJudgeAnomalyAlert(detectedAnomaly, {
          sendLocalWebhook: sendLocalAlertWebhook,
          alertWebhookUrl,
          fetchImpl,
        });
      }

      let replayArtifacts = [];
      const packedReplays = Array.isArray(evalResult._packedReplays) ? evalResult._packedReplays : [];
      if (evalResult.passed && job.replaysUrl && packedReplays.length > 0) {
        replayArtifacts = await uploadJudgeTrackReplays({
          baseUrl: base,
          replaysUrl: job.replaysUrl,
          authHeaders,
          packedReplays,
          fetchImpl,
        });
      }

      const resultPayload =
        replayArtifacts.length > 0
          ? { ...evalResult, replayArtifacts }
          : evalResult;

      const postRes = await fetchImpl(`${base}${job.resultUrl}`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(resultPayload),
      });
      const postBody = await postRes.json().catch(() => null);
      if (!postRes.ok) {
        throw new Error(
          `Result report failed for ${job.submissionId} (HTTP ${postRes.status}): ${JSON.stringify(postBody)}`
        );
      }

      processed.push({
        submissionId: job.submissionId,
        board: job.board,
        trackId: job.trackId || null,
        team: job.team,
        passed: evalResult.passed,
        finishTimeMs: evalResult.finishTimeMs,
        tasTag: evalResult.tasTag,
        failureCode: evalResult.failureCode || null,
        ...(evalResult.judgeAnomaly ? { judgeAnomaly: evalResult.judgeAnomaly } : {}),
        leaderboard: postBody && postBody.leaderboard ? postBody.leaderboard : null,
      });
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  }

  return { ok: true, processedCount: processed.length, processed, anomalies };
}

function parseCliArgs(argv) {
  const args = {
    mode: "once",
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.JUDGE_RUNNER_SECRET || "",
    runnerId: process.env.JUDGE_RUNNER_ID || os.hostname() || "standard-runner",
    packDir: process.env.REKART_ARENA_PACK_DIR || null,
    allowSynthetic: false,
    attemptsPerTrack: OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
    concurrency: Math.max(1, Math.min(4, Math.max(1, os.cpus().length - 1))),
    maxSteps: DEFAULT_OFFICIAL_MAX_STEPS,
    maxJobs: 20,
    pollMs: 5000,
    dockerImage: process.env.JUDGE_DOCKER_IMAGE || null,
    dockerBin: process.env.JUDGE_DOCKER_BIN || "docker",
    evalLocalPath: null,
    zipPath: null,
    outPath: null,
    frameNonce: "",
    boards: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--once") args.mode = "once";
    else if (a === "--loop") args.mode = "loop";
    else if (a === "--json") args.json = true;
    else if (a === "--allow-synthetic") args.allowSynthetic = true;
    else if (a === "--eval-local" && argv[i + 1]) {
      args.mode = "eval-local";
      args.evalLocalPath = argv[++i];
    } else if (a === "--zip" && argv[i + 1]) args.zipPath = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (a === "--frame-nonce" && argv[i + 1]) args.frameNonce = argv[++i];
    else if (a === "--endpoint" && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.secret = argv[++i];
    else if (a === "--runner-id" && argv[i + 1]) args.runnerId = argv[++i];
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--attempts" && argv[i + 1]) args.attemptsPerTrack = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--max-steps" && argv[i + 1]) args.maxSteps = Math.max(128, Math.trunc(Number(argv[++i])));
    else if (a === "--max-jobs" && argv[i + 1]) args.maxJobs = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--poll-ms" && argv[i + 1]) args.pollMs = Math.max(1000, Math.trunc(Number(argv[++i])));
    else if (a === "--docker-image" && argv[i + 1]) args.dockerImage = argv[++i];
    else if (a === "--docker-bin" && argv[i + 1]) args.dockerBin = argv[++i];
    else if (a === "--boards" && argv[i + 1]) {
      args.boards = String(argv[++i])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument for judge-runner-cli: ${a}`);
    }
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena — Standard-Channel Judge Queue Consumer & Air-Gapped Evaluator

Usage:
  # Drain queued standard submissions once (for private-repo GitHub Actions self-hosted runner):
  JUDGE_RUNNER_SECRET=<secret> node arena/judge/judge-runner-cli.mjs \\
    --once --endpoint https://api.arena.rekart.racing --pack /path/to/official-pack \\
    [--docker-image rekart-arena-judge-standard:latest] [--concurrency 4] [--json]

  # Continuous polling daemon mode:
  JUDGE_RUNNER_SECRET=<secret> node arena/judge/judge-runner-cli.mjs \\
    --loop --poll-ms 4000 --endpoint https://api.arena.rekart.racing --pack /path/to/official-pack

  # Pure offline evaluator (executed inside --network=none container, --out - emits framed JSON on stdout):
  node arena/judge/judge-runner-cli.mjs \\
    --eval-local /in/job.json --zip /in/submission.zip --pack /pack --out -
`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (args.mode === "eval-local") {
    if (!args.evalLocalPath || !args.outPath) {
      throw new Error("--eval-local requires --eval-local <job.json> and --out <result.json | ->");
    }
    const job = safeReadNoFollowJson(path.resolve(args.evalLocalPath));
    const zipPath = args.zipPath || path.join(path.dirname(path.resolve(args.evalLocalPath)), "submission.zip");
    const result = await evaluateLocalStandardJob({
      job,
      zipPath,
      packDir: args.packDir,
      allowSynthetic: args.allowSynthetic,
      attemptsPerTrack: args.attemptsPerTrack,
      concurrency: args.concurrency,
      maxSteps: args.maxSteps,
      runnerId: args.runnerId,
    });
    if (args.outPath === "-") {
      const markers = buildStandardFrameMarkers(args.frameNonce);
      process.stdout.write(`\n${markers.start}\n${JSON.stringify(result)}\n${markers.end}\n`);
      if (result.passed && Array.isArray(result._packedReplays) && result._packedReplays.length > 0) {
        process.stdout.write(formatReplayArtifactFrame(result._packedReplays, args.frameNonce));
      }
    } else {
      const resolvedOut = path.resolve(args.outPath);
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, JSON.stringify(result, null, 2) + "\n", "utf8");
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `[judge-eval] submission=${job.submissionId} board=${job.board} passed=${result.passed} timeMs=${result.finishTimeMs ?? "-"} tas=${result.tasTag}`
        );
      }
    }
    return;
  }

  if (args.mode === "once") {
    const res = await runJudgeWorkerCycle({
      endpoint: args.endpoint,
      secret: args.secret,
      runnerId: args.runnerId,
      packDir: args.packDir,
      allowSynthetic: args.allowSynthetic,
      attemptsPerTrack: args.attemptsPerTrack,
      concurrency: args.concurrency,
      maxSteps: args.maxSteps,
      maxJobs: args.maxJobs,
      boards: args.boards,
      dockerImage: args.dockerImage,
      dockerBin: args.dockerBin,
      sendLocalAlertWebhook: true,
    });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[judge-runner] drained ${res.processedCount} job(s) from ${args.endpoint}`);
      for (const item of res.processed) {
        console.log(
          `  - ${item.submissionId} team=${item.team} board=${item.board} passed=${item.passed} timeMs=${item.finishTimeMs ?? "-"} tas=${item.tasTag} rank=${item.leaderboard?.rank ?? "-"}`
        );
      }
    }
    if (Array.isArray(res.anomalies) && res.anomalies.some((a) => a && a.severity === "critical")) {
      process.exitCode = 2;
    }
    return;
  }

  // --loop daemon mode
  console.log(`[judge-runner] starting polling loop every ${args.pollMs} ms against ${args.endpoint}`);
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  while (!stopping) {
    try {
      const res = await runJudgeWorkerCycle({
        endpoint: args.endpoint,
        secret: args.secret,
        runnerId: args.runnerId,
        packDir: args.packDir,
        allowSynthetic: args.allowSynthetic,
        attemptsPerTrack: args.attemptsPerTrack,
        concurrency: args.concurrency,
        maxSteps: args.maxSteps,
        maxJobs: args.maxJobs,
        boards: args.boards,
        dockerImage: args.dockerImage,
        dockerBin: args.dockerBin,
        sendLocalAlertWebhook: true,
      });
      if (res.processedCount > 0) {
        console.log(`[judge-runner] processed ${res.processedCount} job(s)`);
      }
    } catch (err) {
      console.error(`[judge-runner] cycle error: ${(err && err.message) || err}`);
    }
    if (!stopping) {
      await new Promise((resolve) => setTimeout(resolve, args.pollMs));
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error("FAIL judge-runner-cli:", err.message || err);
    process.exit(1);
  });
}
