#!/usr/bin/env node
/*
 * ReKart Arena — Daily 8-Car Battle Batch Runner CLI (`X-122`).
 *
 * Connects the Cloudflare gateway battle-pool (`GET /v1/judge[/confidential]/battle-pool/:board`),
 * balanced multi-round matchmaker (`planDailyBattleSchedule`), deterministic `rekart_phys.wasm`
 * multi-car simulator (`runBattleMatch`), out-of-band battle replay staging
 * (`POST /v1/judge[/confidential]/battle-replays/:board`), and Plackett-Luce rating publication
 * (`POST /v1/judge[/confidential]/battle-results/:board`).
 *
 * Zero external npm dependencies.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { unzipSync } from "../../WebClient/public/vendor/fflate.js";
import {
  ARENA_SAFE_ASSET_ID_RE,
  applyArenaAppearancesToKsvxDoc,
  isArenaPlaceholderDriverId,
  lookupLockedKartLinkedDriverId,
} from "../../WebClient/public/play/arena-appearance.js";
import {
  ARENA_BATTLE_BOARD_KEYS,
  ARENA_LIMITS,
  normalizeArenaCoordinateFrame,
  normalizeArenaModelStepDtMs,
  validateManifest,
} from "../cli/submission-spec.mjs";
import {
  DEFAULT_OFFICIAL_MAX_STEPS,
  loadKartSpecFromPack,
  loadTracksForBoard,
} from "./judge-runner-cli.mjs";
import {
  DAILY_BATTLE_ROUNDS,
  DEFAULT_INITIAL_RATING,
  MAX_BATTLE_SLOTS,
  planDailyBattleSchedule,
  resolveBattleBatchRotationOffsets,
  resolveEffectiveBattleRounds,
} from "./matchmaker.mjs";
import {
  buildGhostRecordFromFrames,
  exportRaceToKsv,
  runBattleMatch,
} from "./race-runner.mjs";
import {
  MAX_CUMULATIVE_KSVX_JSON_BYTES,
  MAX_REPLAY_FRAME_BYTES,
  packJudgeBattleReplays,
  uploadJudgeBattleReplays,
} from "./replay-artifacts.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SAFE_STD_PACKAGE_URL_RX = /^\/v1\/judge\/submissions\/sub_[a-z0-9_-]{8,64}\/package$/;
const DEFAULT_BATTLE_FIRST_STEP_TIMEOUT_MS = 160;
const DEFAULT_BATTLE_INIT_TIMEOUT_MS = 15000;
const DOCKER_ALLOWED_CODE_SUBDIRS = Object.freeze([
  "arena/byoa",
  "arena/cli",
  "arena/judge",
  "arena/registry",
  "WebClient/public",
]);

export function buildBattleMatchFrameMarkers(nonce = "") {
  const clean = String(nonce || "").trim();
  return clean
    ? {
        start: `___REKART_BATTLE_MATCH_START_${clean}___`,
        end: `___REKART_BATTLE_MATCH_END_${clean}___`,
      }
    : {
        start: "___REKART_BATTLE_MATCH_START___",
        end: "___REKART_BATTLE_MATCH_END___",
      };
}

let cachedHostBattleAppearanceCatalog = null;

function loadHostBattleAppearanceCatalog(
  assetsDir = path.join(REPO_ROOT, "WebClient", "public", "assets")
) {
  const defaultDir = path.join(REPO_ROOT, "WebClient", "public", "assets");
  if (cachedHostBattleAppearanceCatalog && assetsDir === defaultDir) {
    return cachedHostBattleAppearanceCatalog;
  }
  let allowedDriverIds = null;
  let allowedColorIds = null;
  let kartLinksDoc = null;
  let mainDriverPool = null;

  try {
    const charsPath = path.join(assetsDir, "characters.json");
    if (fs.existsSync(charsPath)) {
      const rawChars = JSON.parse(fs.readFileSync(charsPath, "utf8"));
      const table = rawChars && typeof rawChars === "object" && rawChars.characters
        ? rawChars.characters
        : rawChars;
      const ids = Array.isArray(table)
        ? table.map((c) => (typeof c?.id === "string" ? c.id.trim() : "")).filter(Boolean)
        : (table && typeof table === "object" ? Object.keys(table).map((k) => k.trim()).filter(Boolean) : []);
      if (ids.length > 0) allowedDriverIds = new Set(ids);
    }
  } catch {
    // Optional local catalog
  }

  try {
    const colorsPath = path.join(assetsDir, "kart-colors.json");
    if (fs.existsSync(colorsPath)) {
      const rawColors = JSON.parse(fs.readFileSync(colorsPath, "utf8"));
      const arr = Array.isArray(rawColors)
        ? rawColors
        : (Array.isArray(rawColors?.list)
            ? rawColors.list
            : (Array.isArray(rawColors?.colors) ? rawColors.colors : null));
      let ids = [];
      if (arr) {
        ids = arr
          .map((c) => {
            const cid = Number(c?.colorId ?? c?.id);
            return Number.isInteger(cid) && cid >= 1 ? cid : null;
          })
          .filter((id) => id !== null);
      } else if (rawColors && typeof rawColors === "object") {
        const colorMap = rawColors.colors && typeof rawColors.colors === "object"
          ? rawColors.colors
          : rawColors;
        ids = Object.keys(colorMap)
          .map((k) => Number(k))
          .filter((cid) => Number.isInteger(cid) && cid >= 1);
      }
      if (ids.length > 0) allowedColorIds = new Set(ids);
    }
  } catch {
    // Optional local paint table
  }

  try {
    const linksPath = path.join(assetsDir, "kart-links.json");
    if (fs.existsSync(linksPath)) {
      kartLinksDoc = JSON.parse(fs.readFileSync(linksPath, "utf8"));
    }
  } catch {
    // Optional linked-kart table
  }

  try {
    const metaPath = path.join(assetsDir, "catalog-metadata.json");
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (Array.isArray(meta?.classicDriverIds)) {
        const clean = [...new Set(
          meta.classicDriverIds
            .map((id) => (typeof id === "string" ? id.trim() : ""))
            .filter((id) => id && !isArenaPlaceholderDriverId(id) && ARENA_SAFE_ASSET_ID_RE.test(id))
            .filter((id) => !allowedDriverIds || allowedDriverIds.has(id))
        )];
        if (clean.length > 0) mainDriverPool = clean;
      }
    }
  } catch {
    // Optional classic main-character metadata
  }

  const catalog = {
    allowedDriverIds,
    allowedColorIds,
    mainDriverPool,
    resolveLinkedDriver: kartLinksDoc
      ? (kartId) => lookupLockedKartLinkedDriverId(kartLinksDoc, kartId)
      : null,
  };
  if (assetsDir === defaultDir) {
    cachedHostBattleAppearanceCatalog = catalog;
  }
  return catalog;
}

/**
 * Host-side appearance normalization for multi-car battle `.ksvx` documents returned by
 * air-gapped Docker Judge containers (which do not mount `catalog-metadata.json`).
 * Honors explicit entrant `preferredDriverId` / `preferredColorId` and locked linked-character
 * karts, while re-filling all auto-filled slots strictly from the host's official main-character
 * pool (`catalog-metadata.json` `classicDriverIds`) with minimum repeats (`H7 Single truth`).
 */
export function restampBattleKsvxAppearancesOnHost(ksvxDoc, slotPrefs = [], catalog = null) {
  if (!ksvxDoc || typeof ksvxDoc !== "object" || !Array.isArray(ksvxDoc.cars) || ksvxDoc.cars.length === 0) {
    return { ksvxDoc, changed: false };
  }
  const activeCatalog = catalog || loadHostBattleAppearanceCatalog();
  const prefsByLabel = new Map();
  if (Array.isArray(slotPrefs)) {
    for (const row of slotPrefs) {
      if (row && typeof row.label === "string" && row.label.trim()) {
        prefsByLabel.set(row.label.trim(), row);
      }
    }
  }

  const workingCars = ksvxDoc.cars.map((car, idx) => {
    if (!car || typeof car !== "object") return car;
    const pref =
      (typeof car.label === "string" && prefsByLabel.get(car.label.trim())) ||
      (Array.isArray(slotPrefs) ? slotPrefs[idx] : null) ||
      null;
    const nextCar = { ...car };
    if (pref && typeof pref.driverId === "string" && pref.driverId.trim()) {
      nextCar.preferredDriverId = pref.driverId.trim();
      nextCar.driverId = pref.driverId.trim();
      nextCar.driverSource = "preference";
    } else {
      delete nextCar.driverId;
      delete nextCar.preferredDriverId;
      nextCar.driverSource = "match-dedup";
    }
    if (pref && Number.isInteger(pref.officialColorId) && pref.officialColorId >= 1) {
      nextCar.preferredColorId = pref.officialColorId;
    }
    return nextCar;
  });

  const restamped = applyArenaAppearancesToKsvxDoc(
    { ...ksvxDoc, cars: workingCars },
    {
      seed: String(ksvxDoc.replayId || ""),
      driverPool: activeCatalog.mainDriverPool,
      resolveLinkedDriver: activeCatalog.resolveLinkedDriver,
      allowedDriverIds: activeCatalog.allowedDriverIds,
      allowedColorIds: activeCatalog.allowedColorIds,
    }
  );
  const changed = restamped.cars.some((car, idx) => {
    const prev = ksvxDoc.cars[idx] || {};
    return (
      car?.driverId !== prev.driverId ||
      car?.driverSource !== prev.driverSource ||
      car?.officialColorId !== prev.officialColorId
    );
  });
  return { ksvxDoc: restamped, changed };
}

function rebuildBattleKsvBytesFromKsvxDoc(cleanDoc) {
  try {
    const cars = Array.isArray(cleanDoc?.cars) ? cleanDoc.cars : [];
    const playable = cars.filter((c) => c && Array.isArray(c.frames) && c.frames.length >= 2);
    if (playable.length === 0) return null;
    const ghostRecords = playable.map((car) => {
      const frames = [];
      const masks = [];
      for (const row of car.frames) {
        frames.push({
          timeMs: row[0],
          position: [row[1], row[2], row[3]],
          orientation: [row[4], row[5], row[6], row[7]],
          velocity: [row[8], row[9], row[10]],
          speedKmh: row[11],
          boostActive: Boolean(row[15]),
          miniBoostReady: Boolean(row[16]),
          exceedActive: Boolean(row[19]),
          drifting: Boolean(row[20]),
          grounded: Boolean(row[21]),
        });
        masks.push(row[12] | 0);
      }
      return buildGhostRecordFromFrames({
        trackId: cleanDoc.trackId,
        kartId: car.kartId || "demo_kart",
        driverId: car.driverId || "dao",
        officialColorId: Number.isInteger(car.officialColorId) ? car.officialColorId : 0,
        physicsBackend: cleanDoc.engineId || "rekart_phys",
        frames,
        masks,
        stepDtMs: Number(cleanDoc.stepDtMs) || 16,
        riderName: car.label || car.team || "ReKart_AI",
        trackTransform: cleanDoc.transform || null,
        standingStart: typeof cleanDoc.meta?.standingStart === "boolean" ? cleanDoc.meta.standingStart : true,
      });
    });
    const encoded = exportRaceToKsv(ghostRecords, {
      trackId: cleanDoc.trackId,
      trackTransform: cleanDoc.transform || null,
      title: `ReKart Arena ${cleanDoc.replayId || "battle"}`,
      description: `engine=${cleanDoc.engineId || "rekart_phys"}`,
      playerNames: playable.map((c) => c.label || c.team || "ReKart_AI"),
    });
    return encoded && encoded.bytes ? encoded.bytes : null;
  } catch {
    return null;
  }
}

/**
 * Extract safe, validated manifest hints (`dualBoostAuto`, optional `driverId` / `officialColorId`)
 * from a downloaded submission ZIP path or in-memory ZIP `Buffer` / `Uint8Array`.
 */
export function readSubmissionManifestHints(zipPathOrBytes) {
  let rawEntries = null;
  try {
    const buf =
      typeof zipPathOrBytes === "string"
        ? fs.readFileSync(zipPathOrBytes)
        : zipPathOrBytes instanceof Uint8Array
          ? zipPathOrBytes
          : Buffer.isBuffer(zipPathOrBytes)
            ? zipPathOrBytes
            : null;
    if (!buf) return { dualBoostAuto: null };
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    rawEntries = unzipSync(u8);
    let manifestBytes = rawEntries["manifest.json"] || null;
    if (!manifestBytes) {
      const keys = Object.keys(rawEntries).filter((k) => !k.endsWith("/"));
      const nested = keys.filter((k) => k.endsWith("/manifest.json") && k.split("/").length === 2);
      if (nested.length === 1) {
        manifestBytes = rawEntries[nested[0]];
      }
    }
    if (!manifestBytes) return { dualBoostAuto: null };
    const manifestObj = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    const checked = validateManifest(manifestObj);
    if (!checked || !checked.ok || !checked.normalized) return { dualBoostAuto: null };
    const norm = checked.normalized;
    return {
      dualBoostAuto: typeof norm.dualBoostAuto === "boolean" ? norm.dualBoostAuto : null,
      ...(typeof norm.coordinateFrame === "string" && norm.coordinateFrame
        ? { coordinateFrame: norm.coordinateFrame }
        : {}),
      ...(typeof norm.driverId === "string" && norm.driverId ? { driverId: norm.driverId } : {}),
      ...(Number.isInteger(norm.officialColorId) && norm.officialColorId >= 1
        ? { officialColorId: norm.officialColorId }
        : {}),
    };
  } catch {
    return { dualBoostAuto: null };
  } finally {
    if (rawEntries && typeof zipPathOrBytes !== "string") {
      for (const arr of Object.values(rawEntries)) {
        if (arr && typeof arr.fill === "function") arr.fill(0);
      }
    }
  }
}

export function runBattleMatchInDocker({
  dockerImage,
  dockerBin = "docker",
  workDir,
  packDir,
  matchJob,
  memoryLimit = "4g",
  cpusLimit = "8",
  pidsLimit = "512",
  timeoutMs = 12 * 60 * 1000,
  execFileSyncImpl = execFileSync,
}) {
  const containerName = `rekart-battle-${crypto.randomBytes(6).toString("hex")}`;
  const frameNonce = crypto.randomBytes(16).toString("hex");
  // Allocate a unique filename + fresh inode (`flag: "wx"`) per container invocation so
  // macOS/OrbStack VirtioFS attribute caches never serve a previous match's smaller `st_size`
  // when `ratingsByTeam` floats grow the JSON payload across consecutive matches.
  const jobFileName = `match-job-${frameNonce}.json`;
  const jobPath = path.join(workDir, jobFileName);
  fs.writeFileSync(jobPath, JSON.stringify(matchJob), { mode: 0o644, flag: "wx" });
  try {
    fs.chmodSync(workDir, 0o755);
    fs.chmodSync(jobPath, 0o644);
  } catch {
    // ignore on platforms without POSIX chmod semantics
  }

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
    String(pidsLimit),
    "--ulimit",
    "core=0",
    "--entrypoint",
    "node",
    "-e",
    "HOME=/tmp",
    "-v",
    `${path.resolve(workDir)}:/in:ro`,
  ];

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
    "/app/arena/judge/battle-runner-cli.mjs",
    "--eval-match",
    `/in/${jobFileName}`,
    "--frame-nonce",
    frameNonce
  );
  if (packDir) {
    args.push("--pack-dir", "/pack");
  }

  try {
    const stdout = execFileSyncImpl(dockerBin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      maxBuffer: Math.max(32 * 1024 * 1024, MAX_REPLAY_FRAME_BYTES + 4 * 1024 * 1024),
    });
    const markers = buildBattleMatchFrameMarkers(frameNonce);
    const startIdx = stdout.lastIndexOf(markers.start);
    const endIdx = startIdx >= 0 ? stdout.indexOf(markers.end, startIdx + markers.start.length) : -1;
    if (startIdx < 0 || endIdx < 0) {
      throw new Error(
        `battle-runner: Docker container did not emit framed match result (stdoutBytes=${stdout.length}, startIdx=${startIdx}, endIdx=${endIdx})`
      );
    }
    const jsonBody = stdout.slice(startIdx + markers.start.length, endIdx).trim();
    const parsed = JSON.parse(jsonBody);
    let ksvxDoc = null;
    if (typeof parsed.ksvxGzipBase64 === "string" && parsed.ksvxGzipBase64.length > 0) {
      const gzBuf = Buffer.from(parsed.ksvxGzipBase64, "base64");
      const rawJson = zlib.gunzipSync(gzBuf, {
        maxOutputLength: Math.max(96 * 1024 * 1024, MAX_CUMULATIVE_KSVX_JSON_BYTES),
      });
      ksvxDoc = JSON.parse(rawJson.toString("utf8"));
    }
    return {
      egress: {
        ...(parsed.egress || {}),
        ksvxDoc,
      },
      diagnostics: parsed.diagnostics || null,
    };
  } finally {
    try {
      fs.rmSync(jobPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    try {
      execFileSyncImpl(dockerBin, ["rm", "-f", containerName], {
        stdio: "ignore",
        timeout: 10000,
      });
    } catch {
      // Already exited & removed by --rm
    }
  }
}

async function evaluateLocalBattleMatchFile(jobPath, { packDir = null, frameNonce = "" } = {}) {
  const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
  const jobDir = path.dirname(path.resolve(jobPath));
  const tracks = loadTracksForBoard({
    board: job.boardKey,
    trackId: job.trackId,
    packDir,
    allowSynthetic: Boolean(job.allowSynthetic),
  });
  const track = tracks[0];
  const kartSpecCache = new Map();
  const racers = (Array.isArray(job.racers) ? job.racers : []).map((r) => {
    const kartId = String(r.kartId || "demo_kart");
    if (!kartSpecCache.has(kartId)) {
      kartSpecCache.set(kartId, loadKartSpecFromPack({ packDir, kartId }).spec);
    }
    const zipBase = path.basename(String(r.zipFileName || ""));
    if (!zipBase || zipBase === "." || zipBase === "..") {
      throw new Error(`battle-runner: invalid zipFileName for racer "${r.racerId}"`);
    }
    const zipPath = path.join(jobDir, zipBase);
    const rCoordFrame = normalizeArenaCoordinateFrame(r.coordinateFrame, null);
    return {
      racerId: r.racerId,
      teamId: r.teamId,
      slotIndex: r.slotIndex,
      kartId,
      kart: kartSpecCache.get(kartId),
      decisionStepDtMs: r.decisionStepDtMs,
      ...(rCoordFrame ? { coordinateFrame: rCoordFrame } : {}),
      ...(typeof r.driverId === "string" && r.driverId ? { driverId: r.driverId } : {}),
      ...(Number.isInteger(r.officialColorId) && r.officialColorId >= 1 ? { officialColorId: r.officialColorId } : {}),
      ...(typeof r.dualBoostAuto === "boolean" ? { dualBoostAuto: r.dualBoostAuto } : {}),
      botSpec: {
        kind: "submission-zip",
        zipPath,
      },
    };
  });
  const hasMirroredRacer = racers.some((r) => r.coordinateFrame === "web-mirrored");
  const mirroredTrack =
    hasMirroredRacer && packDir
      ? loadTracksForBoard({
          board: job.boardKey,
          trackId: job.trackId,
          packDir,
          allowSynthetic: Boolean(job.allowSynthetic),
          nativeCoordinates: false,
        })[0] || null
      : null;

  const matchResult = await runBattleMatch({
    runId: job.runId,
    boardKey: job.boardKey,
    track,
    mirroredTrack,
    racers,
    maxSteps: job.maxSteps,
    firstStepTimeoutMs:
      Number.isFinite(Number(job.firstStepTimeoutMs)) && Number(job.firstStepTimeoutMs) > 0
        ? Math.trunc(Number(job.firstStepTimeoutMs))
        : DEFAULT_BATTLE_FIRST_STEP_TIMEOUT_MS,
    initTimeoutMs: DEFAULT_BATTLE_INIT_TIMEOUT_MS,
    exportKsv: false,
    exportKsvx: Boolean(job.exportReplays),
    ratingsByTeam: job.ratingsByTeam || {},
  });

  const egress = matchResult && matchResult.egress ? matchResult.egress : {};
  let ksvxGzipBase64 = null;
  if (egress.ksvxDoc) {
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(egress.ksvxDoc), "utf8"), { level: 6 });
    ksvxGzipBase64 = gz.toString("base64");
  }
  const compactDiag = matchResult && matchResult.diagnostics
    ? {
        trackId: matchResult.diagnostics.trackId,
        collisionEvents: matchResult.diagnostics.collisionEvents,
        draftSteps: matchResult.diagnostics.draftSteps,
        sandboxes: (matchResult.diagnostics.sandboxes || []).map((s) => ({
          racerId: s.racerId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          finished: Boolean(s.finished),
          disqualified: Boolean(s.disqualified),
          violation: s.violation || null,
          framesRecorded: Number(s.framesRecorded || 0),
          distanceMeters: Number(s.distanceMeters || 0),
        })),
      }
    : null;

  const markers = buildBattleMatchFrameMarkers(frameNonce);
  const payload = JSON.stringify({
    egress: {
      runId: egress.runId,
      engineId: egress.engineId,
      engineSha256: egress.engineSha256,
      leaderboardId: egress.leaderboardId,
      finishTimesMs: egress.finishTimesMs,
      standings: egress.standings,
      ratingDeltas: egress.ratingDeltas,
    },
    diagnostics: compactDiag,
    ksvxGzipBase64,
  });
  await new Promise((resolve, reject) => {
    process.stdout.write(`\n${markers.start}\n${payload}\n${markers.end}\n`, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function validateBattleEndpointUrl(rawEndpoint) {
  const trimmed = String(rawEndpoint || "").trim();
  if (!trimmed) throw new Error("battle-runner: --endpoint is required");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`battle-runner: invalid --endpoint URL "${trimmed}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("battle-runner: --endpoint must not contain credentials");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`battle-runner: --endpoint must use https:// for non-loopback host "${host}"`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function buildDefaultBatchId(now = new Date()) {
  const iso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  return `${iso}-r${DAILY_BATTLE_ROUNDS}`;
}

async function downloadStandardBattlePackageBuffer({ baseUrl, packageUrl, authHeaders, fetchImpl }) {
  const cleanPath = String(packageUrl || "").trim();
  if (!SAFE_STD_PACKAGE_URL_RX.test(cleanPath)) {
    throw new Error(`battle-runner: refusing untrusted packageUrl "${cleanPath}"`);
  }
  const res = await fetchImpl(`${baseUrl}${cleanPath}`, {
    method: "GET",
    headers: authHeaders,
  });
  if (!res.ok) {
    throw new Error(`battle-runner: package download failed (${cleanPath}, HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength <= 0 || ab.byteLength > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    throw new Error(`battle-runner: downloaded package size (${ab.byteLength} B) out of bounds`);
  }
  return Buffer.from(ab);
}

async function downloadStandardBattlePackage({ baseUrl, packageUrl, authHeaders, destPath, fetchImpl }) {
  const buf = await downloadStandardBattlePackageBuffer({
    baseUrl,
    packageUrl,
    authHeaders,
    fetchImpl,
  });
  fs.writeFileSync(destPath, buf, { mode: 0o644 });
  try {
    fs.chmodSync(destPath, 0o644);
  } catch {
    // ignore
  }
  return destPath;
}

/**
 * Execute one daily multi-car battle batch for a battle board:
 *   1. Fetch active battle-pool roster & skip cleanly if `shouldRunBattle === false` (unless `force`).
 *   2. Seed existing ratings from public leaderboard (default 1500).
 *   3. Plan balanced multi-round 2..8 car heats (`planDailyBattleSchedule`).
 *   4. Run each match via `runBattleMatch` (or injected `runMatchImpl`) with `exportKsvx: true`.
 *   5. Pack & upload multi-car battle `.ksvx` replays out-of-band to `/battle-replays/:board`.
 *   6. Publish updated Plackett-Luce ratings + `replayArtifacts` to `/battle-results/:board`.
 */
export async function runDailyBattleBoardBatch({
  endpoint,
  secret,
  channel = "standard",
  board = "battle_single",
  packDir = null,
  allowSynthetic = false,
  roundsPerDay = DAILY_BATTLE_ROUNDS,
  maxSteps = DEFAULT_OFFICIAL_MAX_STEPS,
  batchId = "",
  runnerId = "battle-runner",
  exportReplays = true,
  maxReplayMatches = 16,
  force = false,
  dockerImage = null,
  dockerBin = "docker",
  firstStepTimeoutMs = DEFAULT_BATTLE_FIRST_STEP_TIMEOUT_MS,
  containerMemory = "4g",
  containerCpus = "8",
  containerPids = "512",
  skipPureStandardInConfidential = true,
  resolveConfidentialPackage = null,
  fetchImpl = globalThis.fetch,
  runMatchImpl = null,
} = {}) {
  const base = validateBattleEndpointUrl(endpoint);
  const cleanSecret = String(secret || "").trim();
  if (cleanSecret.length < 16) {
    throw new Error("battle-runner: --secret (>= 16 chars) is required");
  }
  const cleanBoard = String(board || "").trim();
  if (!ARENA_BATTLE_BOARD_KEYS.has(cleanBoard)) {
    throw new Error(`battle-runner: unsupported battle board "${cleanBoard}"`);
  }
  const cleanChannel = String(channel || "standard").trim().toLowerCase();
  if (cleanChannel !== "standard" && cleanChannel !== "confidential") {
    throw new Error(`battle-runner: invalid channel "${cleanChannel}" (expected standard | confidential)`);
  }
  if (cleanChannel === "confidential" && dockerImage) {
    throw new Error(
      "battle-runner: --docker-image disk staging is forbidden in confidential channel (must run in-RAM with diskWrites=0)"
    );
  }
  const prefix = cleanChannel === "confidential" ? "/v1/judge/confidential" : "/v1/judge";
  const authHeaders = {
    Authorization: `Bearer ${cleanSecret}`,
    Accept: "application/json",
  };

  // 1. Fetch active battle pool
  const poolRes = await fetchImpl(`${base}${prefix}/battle-pool/${encodeURIComponent(cleanBoard)}`, {
    method: "GET",
    headers: authHeaders,
  });
  const poolDoc = await poolRes.json().catch(() => null);
  if (!poolRes.ok || !poolDoc || !poolDoc.ok) {
    throw new Error(
      `battle-runner: failed to fetch battle-pool/${cleanBoard} (HTTP ${poolRes.status}): ${JSON.stringify(poolDoc)}`
    );
  }
  const poolEntries = Array.isArray(poolDoc.entries) ? poolDoc.entries : [];
  if (poolEntries.length < 1) {
    return {
      ok: true,
      skipped: true,
      skipReason: "INSUFFICIENT_ACTIVE_MODELS",
      board: cleanBoard,
      activeCount: poolEntries.length,
    };
  }
  const hasConfidentialSlot =
    poolDoc.requiresConfidentialTee === true ||
    poolDoc.hasConfidentialModels === true ||
    poolEntries.some((s) => s && s.privacyMode === "confidential");
  if (cleanChannel === "standard" && hasConfidentialSlot && typeof runMatchImpl !== "function") {
    return {
      ok: true,
      skipped: true,
      skipReason: "REQUIRES_CONFIDENTIAL_TEE",
      board: cleanBoard,
      activeCount: poolEntries.length,
    };
  }
  if (
    cleanChannel === "confidential" &&
    !hasConfidentialSlot &&
    skipPureStandardInConfidential &&
    typeof runMatchImpl !== "function"
  ) {
    return {
      ok: true,
      skipped: true,
      skipReason: "NO_CONFIDENTIAL_MODELS_IN_POOL",
      board: cleanBoard,
      activeCount: poolEntries.length,
    };
  }
  if (poolDoc.shouldRunBattle === false && !force) {
    return {
      ok: true,
      skipped: true,
      skipReason: poolDoc.skipReason || "NO_NEW_MODELS_SINCE_LAST_BATCH",
      board: cleanBoard,
      activeCount: poolEntries.length,
    };
  }

  // 2. Seed existing ratings from current leaderboard
  const ratingsByTeam = {};
  const initialRatingsByTeam = {};
  const teamStats = new Map();
  const lbRes = await fetchImpl(`${base}/v1/leaderboard?board=${encodeURIComponent(cleanBoard)}`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  const lbDoc = lbRes.ok ? await lbRes.json().catch(() => null) : null;
  const existingRatingByKey = new Map();
  if (lbDoc && Array.isArray(lbDoc.entries)) {
    for (const row of lbDoc.entries) {
      if (!row || !row.team) continue;
      const rVal = Number(row.rating);
      if (Number.isFinite(rVal) && rVal >= 0) {
        existingRatingByKey.set(String(row.team).trim().toLowerCase(), rVal);
      }
    }
  }

  const activeTeamEntries = poolEntries.map((slot) => {
    const teamId = String(slot.team || "").trim();
    const teamKey = teamId.toLowerCase();
    const startRating = existingRatingByKey.has(teamKey)
      ? existingRatingByKey.get(teamKey)
      : DEFAULT_INITIAL_RATING;
    ratingsByTeam[teamId] = startRating;
    initialRatingsByTeam[teamId] = startRating;
    teamStats.set(teamId, {
      team: teamId,
      submissionId: slot.submissionId || null,
      kartId: slot.kartId || "demo_kart",
      driverId: slot.driverId || slot.preferredDriverId || null,
      officialColorId:
        Number.isInteger(slot.officialColorId) && slot.officialColorId >= 1
          ? slot.officialColorId
          : (Number.isInteger(slot.preferredColorId) && slot.preferredColorId >= 1 ? slot.preferredColorId : null),
      decisionStepDtMs: normalizeArenaModelStepDtMs(
        slot.decisionStepDtMs,
        ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS,
      ),
      packageUrl: slot.packageUrl || null,
      envelopeUrl: slot.envelopeUrl || null,
      ciphertextSha256: slot.ciphertextSha256 || null,
      storageBackend: slot.storageBackend || null,
      privacyMode: slot.privacyMode || cleanChannel,
      coordinateFrame: normalizeArenaCoordinateFrame(slot.coordinateFrame, null),
      ratingBefore: startRating,
      rating: startRating,
      matchesDelta: 0,
      winsDelta: 0,
    });
    return {
      teamId,
      submissionId: slot.submissionId || null,
      kartId: slot.kartId || "demo_kart",
      decisionStepDtMs: normalizeArenaModelStepDtMs(
        slot.decisionStepDtMs,
        ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS,
      ),
    };
  });

  const resolvedBatchId = String(batchId || "").trim() || buildDefaultBatchId();
  const safeRounds = Math.max(1, Math.min(64, Math.trunc(Number(roundsPerDay) || DAILY_BATTLE_ROUNDS)));
  const tracks = loadTracksForBoard({
    board: cleanBoard,
    packDir,
    allowSynthetic,
  });
  const isSelfPlay = activeTeamEntries.length === 1;
  // Never run the same track more than once in a batch (`effectiveRounds <= tracks.length`),
  // and cap small rosters (`N = 2` -> `<= 2`, `N = 3` -> `<= 3`) so single-track boards
  // run strictly 1 round per batch and 2/3-entrant multi-track boards avoid redundant rounds.
  const effectiveRounds = resolveEffectiveBattleRounds({
    entrantCount: activeTeamEntries.length,
    trackCount: tracks.length,
    requestedRounds: safeRounds,
  });
  const completedBatchesCount = Number.isInteger(poolDoc.completedBatchesCount)
    ? Math.max(0, poolDoc.completedBatchesCount)
    : Array.isArray(lbDoc && lbDoc.recentBatchIds)
      ? lbDoc.recentBatchIds.length
      : lbDoc && lbDoc.lastBatchId
        ? 1
        : 0;
  const { startRoundOffset, trackOffset } = resolveBattleBatchRotationOffsets({
    completedBatchesCount,
    trackCount: tracks.length,
    effectiveRounds,
  });
  const schedule = isSelfPlay
    ? {
        rounds: Array.from({ length: effectiveRounds }, (_, roundIndex) => ({
          roundIndex,
          roundNumber: roundIndex + 1,
          matches: [
            {
              matchIndex: 0,
              slots: Array.from({ length: MAX_BATTLE_SLOTS }, (_, slotIndex) => ({
                slotIndex,
                gridNumber: slotIndex + 1,
                racerId: `${activeTeamEntries[0].teamId.slice(0, 60)}_c${slotIndex + 1}`,
                teamId: activeTeamEntries[0].teamId,
                submissionId: activeTeamEntries[0].submissionId,
                entry: { ...activeTeamEntries[0] },
              })),
            },
          ],
        })),
      }
    : planDailyBattleSchedule(activeTeamEntries, {
        roundsPerDay: effectiveRounds,
        startRoundOffset,
        dayKey: resolvedBatchId.slice(0, 10),
      });

  const useInMemoryPackages = cleanChannel === "confidential";
  const workDir =
    typeof runMatchImpl === "function" || useInMemoryPackages
      ? null
      : fs.mkdtempSync(path.join(os.tmpdir(), "rekart-battle-batch-"));
  const zeroizers = [];
  let totalDiskWrites = 0;
  try {
    const zipByTeam = new Map();
    const zipBytesByTeam = new Map();
    const manifestHintsByTeam = new Map();
    const kartSpecByTeam = new Map();
    if (typeof runMatchImpl !== "function") {
      for (const [teamId, info] of teamStats.entries()) {
        if (useInMemoryPackages) {
          if (info.privacyMode === "confidential") {
            if (!info.envelopeUrl) {
              throw new Error(`battle-runner: confidential team "${teamId}" missing envelopeUrl`);
            }
            if (typeof resolveConfidentialPackage !== "function") {
              throw new Error(
                `battle-runner: confidential team "${teamId}" requires resolveConfidentialPackage TEE unwrapper`
              );
            }
            const resolved = await resolveConfidentialPackage(info);
            if (!resolved || !Buffer.isBuffer(resolved.zipBytes) || resolved.zipBytes.length === 0) {
              throw new Error(`battle-runner: TEE unwrapper returned empty package for team "${teamId}"`);
            }
            totalDiskWrites += Number(resolved.diskWrites) || 0;
            zeroizers.push(() => {
              if (typeof resolved.zeroize === "function") resolved.zeroize();
              resolved.zipBytes.fill(0);
            });
            zipBytesByTeam.set(teamId, resolved.zipBytes);
            manifestHintsByTeam.set(
              teamId,
              resolved.hints || readSubmissionManifestHints(resolved.zipBytes)
            );
          } else {
            if (!info.packageUrl) {
              throw new Error(`battle-runner: standard team "${teamId}" missing packageUrl`);
            }
            const stdBuf = await downloadStandardBattlePackageBuffer({
              baseUrl: base,
              packageUrl: info.packageUrl,
              authHeaders,
              fetchImpl,
            });
            zeroizers.push(() => stdBuf.fill(0));
            zipBytesByTeam.set(teamId, stdBuf);
            manifestHintsByTeam.set(teamId, readSubmissionManifestHints(stdBuf));
          }
          kartSpecByTeam.set(teamId, loadKartSpecFromPack({ packDir, kartId: info.kartId }).spec);
        } else {
          if (!info.packageUrl) {
            throw new Error(
              `battle-runner: team "${teamId}" has no standard packageUrl (privacyMode=${info.privacyMode}); use confidential TEE harness or inject runMatchImpl`
            );
          }
          const safeName = teamId.replace(/[^A-Za-z0-9._-]+/g, "_");
          const zipPath = path.join(workDir, `${safeName}.zip`);
          await downloadStandardBattlePackage({
            baseUrl: base,
            packageUrl: info.packageUrl,
            authHeaders,
            destPath: zipPath,
            fetchImpl,
          });
          totalDiskWrites += 1;
          zipByTeam.set(teamId, zipPath);
          manifestHintsByTeam.set(teamId, readSubmissionManifestHints(zipPath));
          if (!dockerImage) {
            kartSpecByTeam.set(teamId, loadKartSpecFromPack({ packDir, kartId: info.kartId }).spec);
          }
        }
      }
    }

    const rawReplayMatches = [];
    const matchDiagnostics = [];
    let matchesExecuted = 0;
    const resolveTeamCoordinateFrame = (teamId) => {
      const info = teamStats.get(teamId) || {};
      const hints = manifestHintsByTeam.get(teamId) || {};
      return (
        normalizeArenaCoordinateFrame(hints.coordinateFrame, null) ||
        normalizeArenaCoordinateFrame(info.coordinateFrame, null) ||
        "native"
      );
    };
    const anyTeamUsesWebMirrored = Array.from(teamStats.keys()).some(
      (tid) => resolveTeamCoordinateFrame(tid) === "web-mirrored"
    );
    const mirroredTracks =
      anyTeamUsesWebMirrored && !dockerImage && typeof runMatchImpl !== "function" && packDir
        ? loadTracksForBoard({
            board: cleanBoard,
            packDir,
            allowSynthetic,
            nativeCoordinates: false,
          })
        : null;

    for (const round of schedule.rounds) {
      const trackIdx = (trackOffset + round.roundIndex) % tracks.length;
      const track = tracks[trackIdx];
      const mirroredTrack = mirroredTracks ? mirroredTracks[trackIdx] || null : null;
      const trackIdStr = String((track && (track.id || track.trackId)) || "unknown");
      for (const match of round.matches) {
        const matchId = `r${round.roundNumber}_m${match.matchIndex + 1}`;
        let matchResult;
        if (typeof runMatchImpl === "function") {
          matchResult = await runMatchImpl({
            board: cleanBoard,
            batchId: resolvedBatchId,
            round,
            match,
            matchId,
            track,
            ratingsByTeam: { ...ratingsByTeam },
            exportReplays: Boolean(exportReplays),
          });
        } else if (dockerImage) {
          const dockerRacers = match.slots.map((slot) => {
            const info = teamStats.get(slot.teamId);
            const hints = manifestHintsByTeam.get(slot.teamId) || {};
            const prefDriver = info.driverId || hints.driverId || null;
            const prefColor = info.officialColorId ?? hints.officialColorId ?? null;
            const coordinateFrame = resolveTeamCoordinateFrame(slot.teamId);
            return {
              racerId: slot.racerId || slot.teamId,
              teamId: slot.teamId,
              slotIndex: slot.slotIndex,
              kartId: info.kartId,
              decisionStepDtMs: info.decisionStepDtMs,
              coordinateFrame,
              ...(prefDriver ? { driverId: prefDriver } : {}),
              ...(Number.isInteger(prefColor) && prefColor >= 1 ? { officialColorId: prefColor } : {}),
              ...(typeof hints.dualBoostAuto === "boolean" ? { dualBoostAuto: hints.dualBoostAuto } : {}),
              zipFileName: path.basename(zipByTeam.get(slot.teamId)),
            };
          });
          matchResult = runBattleMatchInDocker({
            dockerImage,
            dockerBin,
            workDir,
            packDir,
            memoryLimit: containerMemory,
            cpusLimit: containerCpus,
            pidsLimit: containerPids,
            matchJob: {
              runId: `${resolvedBatchId}_${matchId}`,
              boardKey: cleanBoard,
              trackId: trackIdStr,
              allowSynthetic: Boolean(allowSynthetic),
              maxSteps,
              firstStepTimeoutMs,
              exportReplays: Boolean(exportReplays),
              ratingsByTeam: { ...ratingsByTeam },
              racers: dockerRacers,
            },
          });
        } else {
          const racers = match.slots.map((slot) => {
            const info = teamStats.get(slot.teamId);
            const hints = manifestHintsByTeam.get(slot.teamId) || {};
            const prefDriver = info.driverId || hints.driverId || null;
            const prefColor = info.officialColorId ?? hints.officialColorId ?? null;
            const coordinateFrame = resolveTeamCoordinateFrame(slot.teamId);
            return {
              racerId: slot.racerId || slot.teamId,
              teamId: slot.teamId,
              slotIndex: slot.slotIndex,
              kartId: info.kartId,
              kart: kartSpecByTeam.get(slot.teamId),
              decisionStepDtMs: info.decisionStepDtMs,
              coordinateFrame,
              ...(prefDriver ? { driverId: prefDriver } : {}),
              ...(Number.isInteger(prefColor) && prefColor >= 1 ? { officialColorId: prefColor } : {}),
              ...(typeof hints.dualBoostAuto === "boolean" ? { dualBoostAuto: hints.dualBoostAuto } : {}),
              botSpec: zipBytesByTeam.has(slot.teamId)
                ? {
                    kind: "submission-zip",
                    zipBytes: zipBytesByTeam.get(slot.teamId),
                  }
                : {
                    kind: "submission-zip",
                    zipPath: zipByTeam.get(slot.teamId),
                  },
            };
          });
          matchResult = await runBattleMatch({
            runId: `${resolvedBatchId}_${matchId}`,
            boardKey: cleanBoard,
            track,
            mirroredTrack,
            racers,
            maxSteps,
            firstStepTimeoutMs,
            initTimeoutMs: DEFAULT_BATTLE_INIT_TIMEOUT_MS,
            exportKsv: Boolean(exportReplays),
            exportKsvx: Boolean(exportReplays),
            ratingsByTeam,
          });
        }

        matchesExecuted += 1;
        const egress = matchResult && matchResult.egress ? matchResult.egress : matchResult;
        const sandboxes =
          matchResult &&
          matchResult.diagnostics &&
          Array.isArray(matchResult.diagnostics.sandboxes)
            ? matchResult.diagnostics.sandboxes
            : null;
        if (sandboxes && sandboxes.length > 0) {
          const finishers = sandboxes.filter((s) => s && s.finished).length;
          const step0Dq = sandboxes.filter(
            (s) => s && s.disqualified && Number(s.framesRecorded || 0) < 2
          ).length;
          const violations = sandboxes
            .filter((s) => s && s.violation)
            .map((s) =>
              cleanChannel === "confidential"
                ? `${s.racerId || s.teamId}:${s.violation.code || "ERR"}`
                : `${s.racerId || s.teamId}:${s.violation.code || "ERR"}(${String(s.violation.message || "").slice(0, 80)})`
            );
          const diagSummary = {
            matchId,
            trackId: trackIdStr,
            racerCount: sandboxes.length,
            finishers,
            step0Disqualified: step0Dq,
            hasKsvx: Boolean(egress && egress.ksvxDoc),
            ...(violations.length > 0 ? { violations: violations.slice(0, 8) } : {}),
          };
          matchDiagnostics.push(diagSummary);
          process.stderr.write(
            `[battle-runner] ${matchId} track=${trackIdStr} finishers=${finishers}/${sandboxes.length} step0Dq=${step0Dq} ksvx=${diagSummary.hasKsvx}${violations.length > 0 ? ` violations=${violations[0]}` : ""}\n`
          );
          if (step0Dq === sandboxes.length) {
            throw new Error(
              `battle-runner: ALL_CARS_STEP0_DISQUALIFIED in ${matchId} (${trackIdStr}): ${violations[0] || "all cars disqualified at step 0 with <2 frames"}`
            );
          }
        }
        if (!isSelfPlay) {
          const ratingDeltas = Array.isArray(egress && egress.ratingDeltas) ? egress.ratingDeltas : [];
          for (const d of ratingDeltas) {
            if (!d || !d.teamId || !teamStats.has(d.teamId)) continue;
            const after = Number(d.ratingAfter);
            if (Number.isFinite(after)) {
              ratingsByTeam[d.teamId] = after;
              teamStats.get(d.teamId).rating = after;
            }
          }
        }
        const standings = Array.isArray(egress && egress.standings) ? egress.standings : [];
        const seenTeamsInMatch = new Set();
        const wonTeamsInMatch = new Set();
        for (const s of standings) {
          if (!s || !s.teamId || !teamStats.has(s.teamId)) continue;
          seenTeamsInMatch.add(s.teamId);
          if (s.rank === 1 && !s.dnf) {
            wonTeamsInMatch.add(s.teamId);
          }
        }
        for (const teamId of seenTeamsInMatch) {
          const st = teamStats.get(teamId);
          st.matchesDelta += 1;
          if (wonTeamsInMatch.has(teamId)) {
            st.winsDelta += 1;
          }
        }

        if (exportReplays && egress && egress.ksvxDoc) {
          let finalKsvxDoc = egress.ksvxDoc;
          let finalKsvBytes = egress.ksvBytes || null;
          if (!runMatchImpl) {
            const slotPrefs = match.slots.map((slot) => {
              const info = teamStats.get(slot.teamId) || {};
              const hints = manifestHintsByTeam.get(slot.teamId) || {};
              return {
                label: slot.racerId || slot.teamId,
                driverId: info.driverId || hints.driverId || null,
                officialColorId: info.officialColorId ?? hints.officialColorId ?? null,
              };
            });
            const restamped = restampBattleKsvxAppearancesOnHost(egress.ksvxDoc, slotPrefs);
            finalKsvxDoc = restamped.ksvxDoc;
            if (restamped.changed && finalKsvBytes) {
              const rebuilt = rebuildBattleKsvBytesFromKsvxDoc(finalKsvxDoc);
              if (rebuilt) finalKsvBytes = rebuilt;
            }
          }
          const winner = standings.find((s) => s && s.rank === 1) || standings[0] || null;
          rawReplayMatches.push({
            matchId,
            roundNumber: round.roundNumber,
            trackId: (track && (track.id || track.trackId)) || finalKsvxDoc.trackId,
            ksvxDoc: finalKsvxDoc,
            ksvBytes: finalKsvBytes,
            finishTimeMs: winner && Number.isFinite(Number(winner.finishTimeMs)) ? winner.finishTimeMs : null,
            championTeam: winner ? winner.teamId : null,
            participants: match.slots.map((s) => s.racerId || s.teamId),
          });
        }
      }
    }

    // 5. Pack & upload multi-car battle replays out-of-band (keep latest/most-recent rounds up to cap)
    let replayArtifacts = [];
    if (exportReplays && rawReplayMatches.length > 0) {
      const cap = Math.max(1, Math.min(64, Math.trunc(Number(maxReplayMatches) || 16)));
      const selectedMatches = rawReplayMatches.slice(-cap);
      const packed = packJudgeBattleReplays(selectedMatches, { maxMatches: cap });
      replayArtifacts = await uploadJudgeBattleReplays({
        baseUrl: base,
        battleReplaysUrl: `${prefix}/battle-replays/${encodeURIComponent(cleanBoard)}`,
        batchId: resolvedBatchId,
        authHeaders,
        packedReplays: packed,
        fetchImpl,
      });
    }

    // 6. Publish updated battle ratings + replayArtifacts
    const entriesPayload = [...teamStats.values()].map((st) => ({
      team: st.team,
      rating: Number(st.rating.toFixed(2)),
      ratingBefore: Number(st.ratingBefore.toFixed(2)),
      matchesDelta: st.matchesDelta,
      winsDelta: st.winsDelta,
      submissionId: st.submissionId,
      kartId: st.kartId,
      decisionStepDtMs: st.decisionStepDtMs,
    }));

    const pubRes = await fetchImpl(`${base}${prefix}/battle-results/${encodeURIComponent(cleanBoard)}`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        batchId: resolvedBatchId,
        rounds: effectiveRounds,
        runnerId,
        evaluatedAt: new Date().toISOString(),
        ...(force ? { force: true } : {}),
        entries: entriesPayload,
        ...(replayArtifacts.length > 0 ? { replayArtifacts } : {}),
      }),
    });
    const pubBody = await pubRes.json().catch(() => null);
    if (!pubRes.ok || !pubBody || !pubBody.ok) {
      throw new Error(
        `battle-runner: battle-results publish failed for ${cleanBoard} (HTTP ${pubRes.status}): ${JSON.stringify(pubBody)}`
      );
    }

    return {
      ok: true,
      skipped: false,
      channel: cleanChannel,
      board: cleanBoard,
      batchId: resolvedBatchId,
      rounds: effectiveRounds,
      matchesExecuted,
      diskWrites: totalDiskWrites,
      uploadedReplays: replayArtifacts.map((a) => a.replayId),
      queuedReplays: Array.isArray(pubBody.queuedReplays) ? pubBody.queuedReplays : [],
      ...(matchDiagnostics.length > 0 ? { matchDiagnostics } : {}),
      entries: pubBody.entries || [],
      result: pubBody,
    };
  } finally {
    for (const z of zeroizers) {
      try {
        z();
      } catch {
        // best-effort RAM zeroization
      }
    }
    if (workDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

function parseCliArgs(argv) {
  const args = {
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.JUDGE_RUNNER_SECRET || process.env.CONFIDENTIAL_JUDGE_SECRET || "",
    channel: "standard",
    board: "battle_single",
    allBoards: false,
    packDir: process.env.REKART_PHYSICS_PACK_DIR || null,
    allowSynthetic: false,
    roundsPerDay: DAILY_BATTLE_ROUNDS,
    maxSteps: DEFAULT_OFFICIAL_MAX_STEPS,
    maxReplayMatches: 16,
    batchId: "",
    runnerId: process.env.BATTLE_RUNNER_ID || os.hostname() || "battle-runner",
    exportReplays: true,
    force: false,
    dockerImage: null,
    dockerBin: "docker",
    firstStepTimeoutMs: DEFAULT_BATTLE_FIRST_STEP_TIMEOUT_MS,
    containerMemory: "4g",
    containerCpus: "8",
    containerPids: "512",
    evalMatchPath: null,
    frameNonce: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--endpoint" && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.secret = argv[++i];
    else if (a === "--channel" && argv[i + 1]) args.channel = argv[++i];
    else if (a === "--board" && argv[i + 1]) args.board = argv[++i];
    else if (a === "--all-boards") args.allBoards = true;
    else if (a === "--pack-dir" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--allow-synthetic") args.allowSynthetic = true;
    else if (a === "--rounds" && argv[i + 1]) args.roundsPerDay = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--max-steps" && argv[i + 1]) args.maxSteps = Math.max(16, Math.trunc(Number(argv[++i])));
    else if (a === "--max-replays" && argv[i + 1]) args.maxReplayMatches = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--batch-id" && argv[i + 1]) args.batchId = argv[++i];
    else if (a === "--runner-id" && argv[i + 1]) args.runnerId = argv[++i];
    else if (a === "--no-replays") args.exportReplays = false;
    else if (a === "--force") args.force = true;
    else if (a === "--docker-image" && argv[i + 1]) args.dockerImage = argv[++i];
    else if (a === "--docker-bin" && argv[i + 1]) args.dockerBin = argv[++i];
    else if (a === "--first-step-timeout-ms" && argv[i + 1]) args.firstStepTimeoutMs = Math.max(16, Math.trunc(Number(argv[++i])));
    else if (a === "--container-memory" && argv[i + 1]) args.containerMemory = argv[++i];
    else if (a === "--container-cpus" && argv[i + 1]) args.containerCpus = argv[++i];
    else if (a === "--container-pids" && argv[i + 1]) args.containerPids = argv[++i];
    else if (a === "--eval-match" && argv[i + 1]) args.evalMatchPath = argv[++i];
    else if (a === "--frame-nonce" && argv[i + 1]) args.frameNonce = argv[++i];
    else if (a === "--json") args.json = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: JUDGE_RUNNER_SECRET=<secret> node arena/judge/battle-runner-cli.mjs [--board battle_single | --all-boards] --endpoint <url> [--pack-dir <dir>] [--docker-image <imgName>] [--docker-bin <bin>] [--rounds 4] [--max-replays 16] [--force] [--json]"
    );
    process.exit(0);
  }
  if (args.evalMatchPath) {
    await evaluateLocalBattleMatchFile(args.evalMatchPath, {
      packDir: args.packDir,
      frameNonce: args.frameNonce,
    });
  } else {
    const boards = args.allBoards ? [...ARENA_BATTLE_BOARD_KEYS] : [args.board];
    const results = [];
    for (const board of boards) {
      const res = await runDailyBattleBoardBatch({
        ...args,
        board,
      });
      results.push(res);
    }
    console.log(JSON.stringify(args.allBoards ? { ok: true, results } : results[0], null, 2));
  }
}
