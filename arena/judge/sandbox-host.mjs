/*
 * ReKart Arena — 1-Car-1-Sandbox OS Process Isolator Host (`D-REKART-ARENA-V2`).
 *
 * Spawns ONE dedicated child OS process (`sandbox-worker.mjs`) per competitor car:
 *   - Completely stripped `env` (no host secrets, no cross-car metadata)
 *   - Dedicated empty temporary working directory (`cwd`), purged on close
 *   - Narrow framed IPC over private stdin/stdout pipes:
 *       IN  -> PublicFrameState v2 + public rival poses + 4 geometry query responses
 *       OUT -> strictly 1-byte 7-bit control mask (`0..127`) with zero extra keys
 *   - Enforces raw-byte IPC frame caps BEFORE JSON parsing (prevents OOM/DoS)
 *   - Enforces strict single-frame wall-clock timeout with immediate `SIGKILL`
 *   - Isolates failures cleanly so a hostile/hanging/crashing worker NEVER crashes
 *     the referee or leaks any other car's state.
 *
 * Zero external dependencies; Node.js built-ins only.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  encodeDynamicWorldBinary,
  encodeTrackWorldBinary,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import { ARENA_LIMITS } from "../cli/submission-spec.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ENTRY_PATH = path.join(__dirname, "sandbox-worker.mjs");

export const DEFAULT_STEP_TIMEOUT_MS = ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS; // 60 ms
export const DEFAULT_INIT_TIMEOUT_MS = 12000;
export const DEFAULT_MAX_IPC_BYTES = 65536;
export const DEFAULT_MAX_ACTION_BYTES = 256;
export const DEFAULT_MAX_QUERIES_PER_STEP = 16;
export const DEFAULT_MAX_RAY_BATCH = 4096;
export const DEFAULT_MAX_HEIGHTFIELD_BATCH = 2048;

export const ALLOWED_GEOMETRY_QUERIES = Object.freeze([
  "queryRaysBatch",
  "queryRaysAllBatch",
  "queryHeightfieldBatch",
  "queryAabbTriangles",
  "querySphereOverlap",
  "queryNearestPoint",
  "queryCourseNearest",
  "queryCourseGraph",
  "getStaticGeometry",
  "getTrackWorld",
]);

const ALLOWED_QUERY_SET = new Set(ALLOWED_GEOMETRY_QUERIES);
const REQUIRED_ACTION_KEYS = ["type", "stepIndex", "mask"];
const ALLOWED_ACTION_KEYS = new Set(["type", "stepIndex", "mask", "workerMs"]);
const HOST_STALL_OVERRUN_THRESHOLD_MS = 8;
const HOST_STALL_IO_GRACE_MS = 25;

export class SandboxViolationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SandboxViolationError";
    this.code = code;
    this.details = details;
  }
}

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function encodeRawFrame(rawBytes) {
  const buf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(buf.length, 0);
  return Buffer.concat([header, buf]);
}

function encodeStepBinaryPayload(stepIndex, frame, opponents, dynamicWorld) {
  const metaJson = Buffer.from(
    JSON.stringify({ stepIndex, frame, opponents: sanitizePublicOpponents(opponents) }),
    "utf8"
  );
  const dynBytes = dynamicWorld ? encodeDynamicWorldBinary(dynamicWorld) : new Uint8Array(0);
  const alignedDynOff = (8 + metaJson.length + 3) & ~3;
  const out = Buffer.alloc(alignedDynOff + dynBytes.byteLength);
  out[0] = 0x52; // R
  out[1] = 0x4b; // K
  out[2] = 0x53; // S
  out[3] = 0x31; // 1
  out.writeUInt32LE(metaJson.length, 4);
  metaJson.copy(out, 8);
  if (dynBytes.byteLength > 0) {
    Buffer.from(dynBytes.buffer, dynBytes.byteOffset, dynBytes.byteLength).copy(out, alignedDynOff);
  }
  return out;
}

function computePercentile(values, pct) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(4));
}

/**
 * Sanitize opponent state before crossing into a car's sandbox.
 * Exposes ONLY human-equivalent public rival poses/velocities/progress;
 * strictly excludes rival nitro/gauge/exceed/inputs/weights.
 */
export function sanitizePublicOpponents(opponents = []) {
  if (!Array.isArray(opponents)) return [];
  return opponents.map((opp) => ({
    slotIndex: Number.isInteger(opp.slotIndex) ? opp.slotIndex : 0,
    position: Array.isArray(opp.position) ? opp.position.slice(0, 3).map((n) => Number(n) || 0) : [0, 0, 0],
    orientation: Array.isArray(opp.orientation)
      ? opp.orientation.slice(0, 4).map((n) => Number(n) || 0)
      : [1, 0, 0, 0],
    velocity: Array.isArray(opp.velocity) ? opp.velocity.slice(0, 3).map((n) => Number(n) || 0) : [0, 0, 0],
    speedKmh: Number(opp.speedKmh) || 0,
    lap: Number(opp.lap) || 0,
    lapProgress: Number(opp.lapProgress) || 0,
    finished: Boolean(opp.finished),
    halfExtents:
      Array.isArray(opp.halfExtents) && opp.halfExtents.length >= 3
        ? [
            Number(opp.halfExtents[0]) || 0.754264,
            Number(opp.halfExtents[1]) || 1.095991,
            Number(opp.halfExtents[2]) || 0.7,
          ]
        : [0.754264, 1.095991, 0.7],
  }));
}

function prepareBotSpecForWorker(botSpec) {
  if (!botSpec || typeof botSpec !== "object") {
    return { kind: "builtin", policy: "straight" };
  }
  if (botSpec.kind === "submission-dir") {
    const rawDir = String(botSpec.dirPath || botSpec.path || "").trim();
    if (!rawDir) {
      throw new Error("sandbox-host: submission-dir requires dirPath");
    }
    return {
      ...botSpec,
      kind: "submission-dir",
      dirPath: path.resolve(rawDir),
    };
  }
  if (botSpec.kind === "submission-zip") {
    if (botSpec.zipBytes !== undefined && botSpec.zipBytes !== null) {
      let buf;
      if (Buffer.isBuffer(botSpec.zipBytes)) {
        buf = botSpec.zipBytes;
      } else if (botSpec.zipBytes instanceof Uint8Array) {
        buf = Buffer.from(
          botSpec.zipBytes.buffer,
          botSpec.zipBytes.byteOffset,
          botSpec.zipBytes.byteLength
        );
      } else if (botSpec.zipBytes instanceof ArrayBuffer) {
        buf = Buffer.from(botSpec.zipBytes);
      } else {
        throw new Error("sandbox-host: submission-zip zipBytes must be Buffer, Uint8Array, or ArrayBuffer");
      }
      const { zipBytes: _omitBytes, ...rest } = botSpec;
      return {
        ...rest,
        kind: "submission-zip",
        zipBase64: buf.toString("base64"),
      };
    }
    if (typeof botSpec.zipBase64 === "string" && botSpec.zipBase64.length > 0) {
      return {
        ...botSpec,
        kind: "submission-zip",
      };
    }
    const rawZipPath = String(botSpec.zipPath || botSpec.path || "").trim();
    if (!rawZipPath) {
      throw new Error("sandbox-host: submission-zip requires zipBytes, zipBase64, or zipPath");
    }
    return {
      ...botSpec,
      kind: "submission-zip",
      zipPath: path.resolve(rawZipPath),
    };
  }
  if (botSpec.kind === "module" && botSpec.modulePath) {
    return {
      ...botSpec,
      modulePath: path.resolve(String(botSpec.modulePath)),
    };
  }
  return botSpec;
}

/**
 * Spawn an isolated 1-Car-1-Sandbox OS worker process.
 */
export async function createCarSandbox({
  carId = "car_0",
  slotIndex = 0,
  botSpec = { kind: "builtin", policy: "straight" },
  kartMeta = null,
  vehicleSpec = null,
  trackSummary = null,
  queryProvider = null,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  firstStepTimeoutMs = null,
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  maxIpcBytes = DEFAULT_MAX_IPC_BYTES,
  maxActionBytes = DEFAULT_MAX_ACTION_BYTES,
  maxQueriesPerStep = DEFAULT_MAX_QUERIES_PER_STEP,
} = {}) {
  const preparedBotSpec = prepareBotSpecForWorker(botSpec);
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-car-sbx-"));
  const strippedEnv = {
    NODE_NO_WARNINGS: "1",
    REKART_SANDBOX_ISOLATED: "1",
    REKART_SANDBOX_CAR_SLOT: String(slotIndex),
    REKART_SANDBOX_CAR_ID: String(carId),
    REKART_SANDBOX_SYNC_QUERY_FDS: "3,4",
  };
  // Forward strictly trusted runtime loader env vars from host (never secrets/tokens/credentials)
  for (const key of ["NODE_PATH", "REKART_ONNX_RUNTIME", "OMP_NUM_THREADS", "OMP_WAIT_POLICY"]) {
    if (typeof process.env[key] === "string" && process.env[key].length > 0) {
      strippedEnv[key] = process.env[key];
    }
  }

  const child = spawn(process.execPath, [WORKER_ENTRY_PATH], {
    cwd: sandboxDir,
    env: strippedEnv,
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });

  const syncReplyPipe = child.stdio[3];
  const syncReqPipe = child.stdio[4];

  // Ignore broken pipe writes during forced SIGKILL termination.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  if (syncReplyPipe) syncReplyPipe.on("error", () => {});
  if (syncReqPipe) syncReqPipe.on("error", () => {});
  // Drain stderr without ever leaking it to egress.
  child.stderr.on("data", () => {});

  let alive = true;
  let closed = false;
  let violation = null;
  let rxBuffer = Buffer.alloc(0);
  let syncRxBuffer = Buffer.alloc(0);
  let pendingReady = null;
  let pendingStep = null;
  let totalQueries = 0;
  let localQueries = 0;
  let hasSpatialIndex = false;
  let workerSubscribe = {
    dynamicObstacleTriangles: false,
    movableSurfaces: true,
    eventZones: true,
  };
  const stepDurationsMs = [];
  const workerStepDurationsMs = [];
  let hostStallRecovered = 0;
  let maxHostOverrunMs = 0;

  const childClosePromise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    child.once("close", finish);
    child.once("exit", () => {
      const t = setTimeout(finish, 25);
      if (typeof t.unref === "function") t.unref();
    });
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });

  function cleanupDir() {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Ignore cleanup race.
    }
  }

  function terminateWithViolation(code, message, details = {}) {
    if (!violation) {
      violation = { code, message, details };
    }
    alive = false;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already dead.
    }
    const err = new SandboxViolationError(code, message, details);
    if (pendingReady) {
      const p = pendingReady;
      pendingReady = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
    if (pendingStep) {
      const p = pendingStep;
      pendingStep = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
    cleanupDir();
  }

  function sendToWorker(obj) {
    if (!alive || !child.stdin.writable) return false;
    try {
      child.stdin.write(encodeFrame(obj));
      return true;
    } catch {
      return false;
    }
  }

  function sendRawToWorker(rawBytes) {
    if (!alive || !child.stdin.writable) return false;
    try {
      child.stdin.write(encodeRawFrame(rawBytes));
      return true;
    } catch {
      return false;
    }
  }

  function sendSyncQueryReply(obj) {
    if (!alive || !syncReplyPipe || !syncReplyPipe.writable) return false;
    try {
      syncReplyPipe.write(encodeFrame(obj));
      return true;
    } catch {
      return false;
    }
  }

  function executeAllowedQuery(msg, replyFn = sendToWorker) {
    if (!pendingStep) {
      terminateWithViolation("UNSOLICITED_IPC", "Worker issued query outside an active step");
      return;
    }
    pendingStep.queryCount += 1;
    if (pendingStep.queryCount > maxQueriesPerStep) {
      terminateWithViolation(
        "QUERY_LIMIT_EXCEEDED",
        `Worker exceeded max ${maxQueriesPerStep} geometry queries in a single step`
      );
      return;
    }
    const method = String(msg.method || "");
    if (!ALLOWED_QUERY_SET.has(method)) {
      terminateWithViolation(
        "FORBIDDEN_QUERY",
        `Worker attempted forbidden RPC method "${method}"`,
        { method }
      );
      return;
    }
    const args = msg.args && typeof msg.args === "object" ? msg.args : {};
    if (!queryProvider || typeof queryProvider[method] !== "function") {
      replyFn({ type: "query_result", reqId: msg.reqId, ok: false, error: "QUERY_UNAVAILABLE" });
      return;
    }
    try {
      let result;
      if (method === "queryRaysBatch") {
        const origins = Array.isArray(args.origins) ? args.origins : [];
        const dirs = Array.isArray(args.dirs) ? args.dirs : [];
        if (origins.length > DEFAULT_MAX_RAY_BATCH || dirs.length > DEFAULT_MAX_RAY_BATCH) {
          terminateWithViolation("QUERY_LIMIT_EXCEEDED", "queryRaysBatch exceeded max ray batch size");
          return;
        }
        result = queryProvider.queryRaysBatch(origins, dirs, args.maxDist, args.flags || 0);
      } else if (method === "queryHeightfieldBatch") {
        const points = Array.isArray(args.points) ? args.points : [];
        if (points.length > DEFAULT_MAX_HEIGHTFIELD_BATCH) {
          terminateWithViolation("QUERY_LIMIT_EXCEEDED", "queryHeightfieldBatch exceeded max batch size");
          return;
        }
        result = queryProvider.queryHeightfieldBatch(points, args.options || {});
      } else if (method === "queryCourseNearest") {
        result = queryProvider.queryCourseNearest(args.point);
      } else if (method === "getStaticGeometry") {
        result = queryProvider.getStaticGeometry();
      }
      totalQueries += 1;
      replyFn({ type: "query_result", reqId: msg.reqId, ok: true, result });
    } catch {
      replyFn({ type: "query_result", reqId: msg.reqId, ok: false, error: "QUERY_EXECUTION_FAILED" });
    }
  }

  function handleWorkerMessage(msg, frameLen) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      terminateWithViolation("MALFORMED_IPC", "Worker IPC message must be a JSON object");
      return;
    }

    if (msg.type === "ready") {
      if (!pendingReady) {
        terminateWithViolation("UNSOLICITED_IPC", "Unexpected ready message from worker");
        return;
      }
      if (msg.subscribe && typeof msg.subscribe === "object") {
        workerSubscribe = {
          dynamicObstacleTriangles: Boolean(msg.subscribe.dynamicObstacleTriangles),
          movableSurfaces: msg.subscribe.movableSurfaces !== false,
          eventZones: msg.subscribe.eventZones !== false,
        };
      }
      const p = pendingReady;
      pendingReady = null;
      clearTimeout(p.timer);
      p.resolve();
      return;
    }

    if (msg.type === "query") {
      executeAllowedQuery(msg);
      return;
    }

    if (msg.type === "action") {
      if (!pendingStep) {
        terminateWithViolation("UNSOLICITED_IPC", "Unexpected action message outside active step");
        return;
      }
      if (frameLen > maxActionBytes) {
        terminateWithViolation(
          "OVERSIZED_ACTION_IPC",
          `Worker action payload ${frameLen}B exceeded max ${maxActionBytes}B`,
          { frameLen, maxActionBytes }
        );
        return;
      }
      const keys = Object.keys(msg);
      if (
        keys.length < REQUIRED_ACTION_KEYS.length ||
        keys.length > ALLOWED_ACTION_KEYS.size ||
        !REQUIRED_ACTION_KEYS.every((k) => Object.prototype.hasOwnProperty.call(msg, k)) ||
        !keys.every((k) => ALLOWED_ACTION_KEYS.has(k))
      ) {
        terminateWithViolation(
          "INVALID_ACTION_PAYLOAD",
          `Worker action message contained unauthorized keys: ${keys.join(",")}`,
          { keys }
        );
        return;
      }
      const hasWorkerMs = Object.prototype.hasOwnProperty.call(msg, "workerMs");
      if (
        hasWorkerMs &&
        (typeof msg.workerMs !== "number" || !Number.isFinite(msg.workerMs) || msg.workerMs < 0 || msg.workerMs > 600000)
      ) {
        terminateWithViolation(
          "INVALID_ACTION_PAYLOAD",
          `Worker action message contained invalid workerMs: ${String(msg.workerMs)}`,
          { workerMs: msg.workerMs }
        );
        return;
      }
      if (msg.stepIndex !== pendingStep.stepIndex) {
        terminateWithViolation(
          "STEP_INDEX_MISMATCH",
          `Worker replied with stepIndex ${msg.stepIndex}, expected ${pendingStep.stepIndex}`
        );
        return;
      }
      if (typeof msg.mask !== "number" || !Number.isInteger(msg.mask) || msg.mask < 0 || msg.mask > 0x7f) {
        terminateWithViolation(
          "INVALID_ACTION_MASK",
          `Worker returned invalid 7-bit control mask: ${String(msg.mask)}`,
          { mask: msg.mask }
        );
        return;
      }
      const p = pendingStep;
      const elapsedMs = performance.now() - p.startedAt;
      // If this step only survived because the host event loop itself stalled (`p.graceGranted`),
      // cross-check the tamper-proof worker shell clock (`msg.workerMs`) and still enforce the hard limit!
      if (p.graceGranted && (!hasWorkerMs || msg.workerMs > p.effectiveTimeoutMs)) {
        terminateWithViolation(
          "STEP_TIMEOUT",
          `Worker exceeded single-frame timeout (${p.effectiveTimeoutMs}ms) at step ${p.stepIndex} (workerMs=${hasWorkerMs ? msg.workerMs : "n/a"}, hostElapsed=${elapsedMs.toFixed(2)}ms)`,
          {
            stepIndex: p.stepIndex,
            timeoutMs: p.effectiveTimeoutMs,
            ...(hasWorkerMs ? { workerMs: msg.workerMs } : {}),
            hostElapsedMs: Number(elapsedMs.toFixed(3)),
            hostOverrunMs: p.hostOverrunMs || 0,
          }
        );
        return;
      }
      pendingStep = null;
      clearTimeout(p.timer);
      if (p.graceGranted) {
        hostStallRecovered += 1;
      }
      stepDurationsMs.push(elapsedMs);
      if (hasWorkerMs) {
        workerStepDurationsMs.push(msg.workerMs);
      }
      p.resolve({
        mask: msg.mask,
        elapsedMs,
        ...(hasWorkerMs ? { workerMs: msg.workerMs } : {}),
        queryCount: p.queryCount,
      });
      return;
    }

    if (msg.type === "stats" && closed && frameLen <= maxActionBytes) {
      if (Number.isInteger(msg.localQueries) && msg.localQueries >= 0) {
        localQueries = msg.localQueries;
      }
      if (typeof msg.hasSpatialIndex === "boolean") {
        hasSpatialIndex = msg.hasSpatialIndex;
      }
      return;
    }

    if (msg.type === "error") {
      terminateWithViolation(
        String(msg.code || "WORKER_ERROR"),
        `Worker reported sanitized error: ${String(msg.code || "WORKER_ERROR")}`
      );
      return;
    }

    terminateWithViolation("PROTOCOL_VIOLATION", `Unknown worker IPC message type "${String(msg.type)}"`);
  }

  function processStdoutChunk(chunk) {
    if (!alive || !chunk || chunk.length === 0) return;
    rxBuffer = rxBuffer.length === 0 ? chunk : Buffer.concat([rxBuffer, chunk]);
    while (alive && rxBuffer.length >= 4) {
      const frameLen = rxBuffer.readUInt32BE(0);
      if (frameLen === 0) {
        terminateWithViolation("MALFORMED_IPC", "Worker emitted zero-length IPC frame");
        return;
      }
      if (frameLen > maxIpcBytes) {
        terminateWithViolation(
          "OVERSIZED_IPC",
          `Worker IPC frame ${frameLen}B exceeded hard limit ${maxIpcBytes}B`,
          { frameLen, maxIpcBytes }
        );
        return;
      }
      if (rxBuffer.length < 4 + frameLen) break;
      const payloadBuf = rxBuffer.subarray(4, 4 + frameLen);
      rxBuffer = rxBuffer.subarray(4 + frameLen);
      let parsed;
      try {
        parsed = JSON.parse(payloadBuf.toString("utf8"));
      } catch {
        terminateWithViolation("MALFORMED_IPC", "Worker emitted corrupted non-JSON IPC frame");
        return;
      }
      handleWorkerMessage(parsed, frameLen);
    }
  }

  function drainReadableStdoutSync() {
    if (!alive || !child.stdout) return;
    try {
      while (alive && child.stdout.readableLength > 0) {
        const chunk = child.stdout.read();
        if (!chunk || chunk.length === 0) break;
        processStdoutChunk(chunk);
      }
    } catch {
      // Ignore transient stream state errors during forced teardown.
    }
  }

  child.stdout.on("data", (chunk) => {
    processStdoutChunk(chunk);
  });

  if (syncReqPipe) {
    syncReqPipe.on("data", (chunk) => {
      if (!alive) return;
      syncRxBuffer = syncRxBuffer.length === 0 ? chunk : Buffer.concat([syncRxBuffer, chunk]);
      while (alive && syncRxBuffer.length >= 4) {
        const frameLen = syncRxBuffer.readUInt32BE(0);
        if (frameLen === 0) {
          terminateWithViolation("MALFORMED_IPC", "Worker emitted zero-length sync query frame");
          return;
        }
        if (frameLen > maxIpcBytes) {
          terminateWithViolation(
            "OVERSIZED_IPC",
            `Worker sync query frame ${frameLen}B exceeded hard limit ${maxIpcBytes}B`,
            { frameLen, maxIpcBytes }
          );
          return;
        }
        if (syncRxBuffer.length < 4 + frameLen) break;
        const payloadBuf = syncRxBuffer.subarray(4, 4 + frameLen);
        syncRxBuffer = syncRxBuffer.subarray(4 + frameLen);
        let parsed;
        try {
          parsed = JSON.parse(payloadBuf.toString("utf8"));
        } catch {
          terminateWithViolation("MALFORMED_IPC", "Worker emitted corrupted non-JSON sync query frame");
          return;
        }
        if (!parsed || typeof parsed !== "object" || parsed.type !== "query") {
          terminateWithViolation("PROTOCOL_VIOLATION", "Sync query pipe accepts only query messages");
          return;
        }
        executeAllowedQuery(parsed, sendSyncQueryReply);
      }
    });
  }

  child.on("exit", (exitCode, signal) => {
    alive = false;
    if (!closed && !violation) {
      terminateWithViolation(
        "WORKER_CRASH",
        `Worker process exited unexpectedly (code=${exitCode}, signal=${signal})`,
        { exitCode, signal }
      );
    } else {
      cleanupDir();
    }
  });

  // Fetch public read-only static track geometry once for submission precompute().
  let staticGeometry = null;
  if (queryProvider && typeof queryProvider.getStaticGeometry === "function") {
    try {
      staticGeometry = queryProvider.getStaticGeometry();
    } catch {
      staticGeometry = null;
    }
  }

  // Perform init handshake (send full binary TrackWorld once if present so workers never need per-step IPC).
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminateWithViolation("INIT_TIMEOUT", `Worker failed to initialize within ${initTimeoutMs}ms`);
    }, initTimeoutMs);
    pendingReady = { resolve, reject, timer };
    if (staticGeometry) {
      const binWorld = encodeTrackWorldBinary(staticGeometry);
      if (binWorld.byteLength > 0 && !sendRawToWorker(binWorld)) {
        terminateWithViolation("INIT_SEND_FAILED", "Failed to send binary track world to worker");
        return;
      }
    }
    const sent = sendToWorker({
      type: "init",
      carId: String(carId),
      slotIndex: Number(slotIndex) || 0,
      botSpec: preparedBotSpec,
      kartMeta,
      vehicleSpec: vehicleSpec || null,
      trackSummary,
      staticGeometry: null,
    });
    if (!sent) {
      terminateWithViolation("INIT_SEND_FAILED", "Failed to send init payload to worker");
    }
  });

  let stepCounter = 0;

  async function step(publicFrameState, opponents = [], dynamicWorld = null) {
    if (!alive || closed) {
      throw new SandboxViolationError(
        violation ? violation.code : "SANDBOX_CLOSED",
        violation ? violation.message : "Sandbox is no longer alive"
      );
    }
    if (pendingStep) {
      throw new SandboxViolationError("CONCURRENT_STEP", "Previous step has not completed");
    }
    const currentStepIndex = stepCounter;
    stepCounter += 1;
    const effectiveTimeoutMs =
      currentStepIndex === 0 && Number.isFinite(Number(firstStepTimeoutMs)) && Number(firstStepTimeoutMs) > 0
        ? Number(firstStepTimeoutMs)
        : Number(stepTimeoutMs);

    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const onStepTimeout = () => {
        if (!alive || !pendingStep || pendingStep.stepIndex !== currentStepIndex) return;
        // Guard 1: Synchronously drain any bytes already buffered in `child.stdout` before declaring timeout
        // (defeats libuv running `uv__run_timers` ahead of stream `data` delivery after a host stall).
        drainReadableStdoutSync();
        if (!alive || !pendingStep || pendingStep.stepIndex !== currentStepIndex) return;

        const elapsedNowMs = performance.now() - startedAt;
        const hostOverrunMs = Math.max(0, elapsedNowMs - effectiveTimeoutMs);
        if (hostOverrunMs > maxHostOverrunMs) {
          maxHostOverrunMs = Number(hostOverrunMs.toFixed(3));
        }

        // Guard 2: If the host event loop itself stalled past the timer deadline (`hostOverrunMs >= 8ms`),
        // libuv has not yet run `uv__io_poll` to pull the child's already-written pipe packet from the OS kernel.
        // Grant ONE bounded I/O poll window (`25ms`), and accept an arriving reply IFF the tamper-proof
        // worker shell clock proves `workerMs <= effectiveTimeoutMs`!
        if (!pendingStep.graceGranted && hostOverrunMs >= HOST_STALL_OVERRUN_THRESHOLD_MS) {
          pendingStep.graceGranted = true;
          pendingStep.hostOverrunMs = Number(hostOverrunMs.toFixed(3));
          pendingStep.timer = setTimeout(() => {
            if (!alive || !pendingStep || pendingStep.stepIndex !== currentStepIndex) return;
            drainReadableStdoutSync();
            if (!alive || !pendingStep || pendingStep.stepIndex !== currentStepIndex) return;
            const finalElapsedMs = Number((performance.now() - startedAt).toFixed(3));
            terminateWithViolation(
              "STEP_TIMEOUT",
              `Worker exceeded single-frame timeout (${effectiveTimeoutMs}ms) at step ${currentStepIndex} (hostElapsed=${finalElapsedMs}ms, hostOverrun=${pendingStep.hostOverrunMs}ms)`,
              {
                stepIndex: currentStepIndex,
                timeoutMs: effectiveTimeoutMs,
                hostElapsedMs: finalElapsedMs,
                hostOverrunMs: pendingStep.hostOverrunMs,
              }
            );
          }, HOST_STALL_IO_GRACE_MS);
          return;
        }

        const finalElapsedMs = Number(elapsedNowMs.toFixed(3));
        terminateWithViolation(
          "STEP_TIMEOUT",
          `Worker exceeded single-frame timeout (${effectiveTimeoutMs}ms) at step ${currentStepIndex} (hostElapsed=${finalElapsedMs}ms)`,
          {
            stepIndex: currentStepIndex,
            timeoutMs: effectiveTimeoutMs,
            hostElapsedMs: finalElapsedMs,
            hostOverrunMs: Number(hostOverrunMs.toFixed(3)),
          }
        );
      };

      const timer = setTimeout(onStepTimeout, effectiveTimeoutMs);

      pendingStep = {
        stepIndex: currentStepIndex,
        startedAt,
        effectiveTimeoutMs,
        graceGranted: false,
        hostOverrunMs: 0,
        queryCount: 0,
        resolve,
        reject,
        timer,
      };

      const sent = dynamicWorld
        ? sendRawToWorker(encodeStepBinaryPayload(currentStepIndex, publicFrameState, opponents, dynamicWorld))
        : sendToWorker({
            type: "step",
            stepIndex: currentStepIndex,
            frame: publicFrameState,
            opponents: sanitizePublicOpponents(opponents),
          });
      if (!sent) {
        terminateWithViolation("IPC_WRITE_FAILED", "Failed to write step frame to worker");
      }
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (alive) {
      sendToWorker({ type: "shutdown" });
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Ignore.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }, 150);
      if (typeof killTimer.unref === "function") killTimer.unref();
      childClosePromise.then(() => clearTimeout(killTimer));
    }
    // Always wait for process exit + stdio close (even after prior SIGKILL) so Windows releases cwd lock.
    await Promise.race([
      childClosePromise,
      new Promise((resolve) => {
        const cap = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          resolve();
        }, 600);
        if (typeof cap.unref === "function") cap.unref();
      }),
    ]);
    alive = false;
    cleanupDir();
  }

  return {
    carId: String(carId),
    slotIndex: Number(slotIndex) || 0,
    get pid() {
      return child.pid;
    },
    get alive() {
      return alive;
    },
    get violation() {
      return violation;
    },
    get sandboxDir() {
      return sandboxDir;
    },
    get subscribe() {
      return workerSubscribe;
    },
    get stats() {
      return {
        pid: child.pid,
        stepsCompleted: stepDurationsMs.length,
        totalQueries: totalQueries + localQueries,
        hostIpcQueries: totalQueries,
        localQueries,
        hasSpatialIndex,
        p99StepMs: computePercentile(stepDurationsMs, 99),
        maxStepMs: stepDurationsMs.length ? Number(Math.max(...stepDurationsMs).toFixed(4)) : 0,
        workerP99StepMs: computePercentile(workerStepDurationsMs, 99),
        workerMaxStepMs: workerStepDurationsMs.length ? Number(Math.max(...workerStepDurationsMs).toFixed(4)) : 0,
        hostStallRecovered,
        maxHostOverrunMs,
        violation,
      };
    },
    step,
    close,
  };
}
