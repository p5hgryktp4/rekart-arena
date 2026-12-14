#!/usr/bin/env node
/*
 * ReKart Arena — Local Replay Recorder, `.ksv` Importer & Viewer Launcher (`rekart-arena replay`)
 *
 * Records a deterministic 8 ms (125 Hz) physics AI replay (`tt`, `battle`, or `ghost`) with per-submission decision intervals,
 * local submissions, or imports an existing `.ksv` replay file into the Local Replay Studio,
 * and optionally launches `serve-dashboard.mjs` pointed directly at the recorded replay.
 *
 * Zero external npm dependencies; Node.js built-ins + local ESM modules only.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ARENA_PHYSICS_STEP_DT_MS,
  arenaDurationMsToSteps,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  formatResolvedPathsLog,
  resolveLocalEnvironment,
} from "../cli/local-config.mjs";
import { resolveArtSource } from "./art-bridge.mjs";
import {
  DEFAULT_REPLAY_MAX_STEPS,
  importKsvToReplay,
  importKsvxToReplay,
  recordReplay,
} from "./replay-runner.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVE_DASHBOARD_PATH = path.resolve(__dirname, "serve-dashboard.mjs");

export const DEFAULT_REPLAYS_DIR = ".rekart-arena-replays";
export const DEFAULT_DASHBOARD_PORT = 4180;
export const DEFAULT_MAX_STEPS = DEFAULT_REPLAY_MAX_STEPS;

export function parseReplayCliArgs(argv) {
  const opts = {
    submissions: [],
    mode: "",
    track: null,
    kart: null,
    steps: DEFAULT_MAX_STEPS,
    durationSec: null,
    ksv: "",
    ksvx: "",
    pack: "",
    artDir: "",
    replaysDir: "",
    outId: null,
    port: DEFAULT_DASHBOARD_PORT,
    noServe: false,
    ksvxJson: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.help = true;
    } else if (a === "--submission" && argv[i + 1]) {
      opts.submissions.push(argv[++i]);
    } else if (a === "--mode" && argv[i + 1]) {
      opts.mode = String(argv[++i]).trim().toLowerCase();
    } else if (a === "--track" && argv[i + 1]) {
      opts.track = String(argv[++i]).trim();
    } else if (a === "--kart" && argv[i + 1]) {
      opts.kart = String(argv[++i]).trim();
    } else if (a === "--steps" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid --steps value: ${argv[i]}`);
      }
      opts.steps = n;
      opts.durationSec = null;
    } else if (a === "--duration-sec" && argv[i + 1]) {
      const s = Number(argv[++i]);
      if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(s * 1000)) {
        throw new Error(`Invalid --duration-sec value: ${argv[i]}`);
      }
      opts.durationSec = s;
      opts.steps = arenaDurationMsToSteps(s * 1000, ARENA_PHYSICS_STEP_DT_MS);
    } else if (a === "--ksv" && argv[i + 1]) {
      opts.ksv = argv[++i];
    } else if (a === "--ksvx" && argv[i + 1]) {
      opts.ksvx = argv[++i];
    } else if (a === "--pack" && argv[i + 1]) {
      opts.pack = argv[++i];
    } else if (a === "--art-dir" && argv[i + 1]) {
      opts.artDir = argv[++i];
    } else if (a === "--replays-dir" && argv[i + 1]) {
      opts.replaysDir = argv[++i];
    } else if (a === "--out-id" && argv[i + 1]) {
      opts.outId = String(argv[++i]).trim();
    } else if (a === "--port" && argv[i + 1]) {
      const p = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(p) || p < 0 || p > 65535) {
        throw new Error(`Invalid --port value: ${argv[i]}`);
      }
      opts.port = p;
    } else if (a === "--no-serve") {
      opts.noServe = true;
    } else if (a === "--ksvx-json") {
      opts.ksvxJson = true;
    } else if (a === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument for replay: ${a}`);
    }
  }

  return opts;
}

export function formatReplayHelp() {
  return `ReKart Arena — Local Replay Recorder & Importer

Usage:
  node arena/cli/rekart-arena.mjs replay --submission <dir> [options]
  node arena/cli/rekart-arena.mjs replay --ksvx <file.ksvx> [options]
  node arena/cli/rekart-arena.mjs replay --ksv <file.ksv> [options]

Options:
  --submission <dir>        Submission directory or .zip (repeatable for battle/ghost)
  --mode <tt|battle|ghost>  Replay mode (default: tt for 1 submission, battle for 2+)
  --track <id>              Track ID from --pack (defaults to pack default or synthetic track)
  --kart <id>               Override kart ID for recorded submissions
  --steps <n>               Max ${ARENA_PHYSICS_STEP_DT_MS} ms physics simulation steps (default: ${DEFAULT_MAX_STEPS}, ~${((DEFAULT_MAX_STEPS * ARENA_PHYSICS_STEP_DT_MS) / 1000).toFixed(1)}s)
  --duration-sec <sec>      Alternative to --steps: max simulated duration in seconds
  --ksvx <file>             Import an open .ksvx (ksvx/v1.0) full-telemetry replay file
  --ksv <file>              Import an auxiliary single-car or multi-car .ksv replay file
  --pack <dir>              Local BYOA physics pack directory
  --art-dir <dir>           Local already-unpacked art directory (overrides env / config / pack hint)
  --replays-dir <dir>       Output replays directory (default: config or ./${DEFAULT_REPLAYS_DIR})
  --out-id <id>             Explicit replay ID slug
  --port <port>             Dashboard HTTP port (default: ${DEFAULT_DASHBOARD_PORT})
  --no-serve                Save replay and exit without starting dashboard server
  --ksvx-json               Write saved .ksvx in UTF-8 JSON instead of compact KXB1 binary
  --json                    Print structured JSON summary
  --help, -h                Show this help text

Environment & Local Config (CLI > Env > .rekart-arena.local.json > Auto):
  REKART_ARENA_PACK_DIR     Default BYOA physics pack directory
  REKART_ARENA_ART_DIR      Default locally unpacked official art directory
  .rekart-arena.local.json  Persisted packDir, artDir, replaysDir & defaults.{trackId,kartId}

Examples:
  node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 600 --no-serve
  node arena/cli/rekart-arena.mjs replay --mode battle --submission ./bot_a --submission ./bot_b --pack ./.rekart-arena-cache --track village_R01
  node arena/cli/rekart-arena.mjs replay --ksv ./daily_best.ksv --pack ./.rekart-arena-cache`;
}

function buildSummaryPayload(result, { replaysDir, port, artInfo }) {
  const r = result.replay;
  const url = `http://127.0.0.1:${port}/?tab=replay&replay=${encodeURIComponent(result.replayId)}`;
  return {
    ok: true,
    replayId: result.replayId,
    mode: r.mode,
    source: r.source,
    trackId: r.trackId,
    laps: Number(r.laps) || 2,
    durationMs: r.durationMs,
    stepDtMs: r.stepDtMs,
    coordinateSpace: r.coordinateSpace,
    cars: (r.cars || []).map((c, idx) => {
      const rawFin = c.finishMs !== undefined && c.finishMs !== null ? c.finishMs : c.finishTimeMs;
      return {
        slot: Number.isInteger(c.slot) ? c.slot : (Number.isInteger(c.carIndex) ? c.carIndex : idx),
        label: c.label,
        kartId: c.kartId,
        frames: Array.isArray(c.frames) ? c.frames.length : 0,
        lap: Number(c.lap ?? c.finalLap) || 0,
        lapsCompleted: Number(c.lapsCompleted ?? c.meta?.lapsCompleted) || 0,
        lapProgress: Number(c.lapProgress ?? c.finalLapProgress) || 0,
        finished: Boolean(c.finished),
        finishTimeMs: rawFin !== null && rawFin !== undefined && Number.isFinite(Number(rawFin)) ? Number(rawFin) : null,
        maxSpeedKmh: c.maxSpeedKmh,
        distanceMeters: Number(c.distanceMeters ?? c.totalDistance) || 0,
      };
    }),
    replaysDir: path.resolve(replaysDir),
    jsonPath: result.jsonPath,
    ksvPath: result.ksvPath,
    ksvBytes: result.ksvBytes ? result.ksvBytes.byteLength : 0,
    artAvailable: Boolean(artInfo && artInfo.available),
    artSource: artInfo ? artInfo.source : "none",
    url,
  };
}

function formatTextSummary(summary) {
  const lines = [
    `SAVED replay=${summary.replayId} mode=${summary.mode} source=${summary.source} track=${summary.trackId} duration=${summary.durationMs}ms`,
    `  json      : ${summary.jsonPath || "(in-memory)"}`,
    `  ksv       : ${summary.ksvPath || "(none)"} (${summary.ksvBytes} bytes)`,
    `  artBridge : ${summary.artAvailable ? `ready (${summary.artSource})` : "procedural fallback"}`,
  ];
  for (const car of summary.cars) {
    const lapPct = Math.round(Math.max(0, Math.min(1, Number(car.lapProgress) || 0)) * 100);
    lines.push(
      `  car[${car.slot}]    : ${car.label} kart=${car.kartId} frames=${car.frames} lap=${car.lap}/${summary.laps} (${lapPct}%) maxSpeed=${car.maxSpeedKmh}km/h dist=${car.distanceMeters}m ${car.finished ? `finish=${car.finishTimeMs}ms` : "DNF"}`
    );
  }
  lines.push(`  viewerUrl : ${summary.url}`);
  return lines.join("\n");
}

function launchDashboardServer({ port, packDir, artDir, replaysDir }) {
  const args = [SERVE_DASHBOARD_PATH, "--port", String(port)];
  if (packDir) args.push("--pack", path.resolve(packDir));
  if (artDir) args.push("--art-dir", path.resolve(artDir));
  if (replaysDir) args.push("--replays-dir", path.resolve(replaysDir));

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    const forwardSig = (sig) => {
      try {
        child.kill(sig);
      } catch {
        // ignore if already exited
      }
    };
    const onSigInt = () => forwardSig("SIGINT");
    const onSigTerm = () => forwardSig("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const cleanup = () => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };
    child.once("error", (err) => {
      cleanup();
      reject(err);
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolve({ code: code === null ? (signal ? 128 : 1) : code, signal });
    });
  });
}

export async function runReplayCli(argv = process.argv.slice(2)) {
  const opts = parseReplayCliArgs(argv);
  if (opts.help) {
    console.log(formatReplayHelp());
    return { ok: true, help: true, exitCode: 0 };
  }

  const hasSubs = opts.submissions.length > 0;
  const hasKsv = Boolean(opts.ksv && opts.ksv.trim());
  const hasKsvx = Boolean(opts.ksvx && opts.ksvx.trim());
  if ([hasSubs, hasKsv, hasKsvx].filter(Boolean).length > 1) {
    throw new Error("Specify only one of --submission <dir>, --ksvx <file>, or --ksv <file>");
  }
  if (!hasSubs && !hasKsv && !hasKsvx) {
    console.error("ERROR: Provide --submission <dir>, --ksvx <file>, or --ksv <file> (run with --help for usage).");
    return { ok: false, exitCode: 1 };
  }

  const resolvedEnv = resolveLocalEnvironment({
    cli: {
      packDir: opts.pack || null,
      artDir: opts.artDir || null,
      replaysDir: opts.replaysDir || null,
    },
  });
  const packDir = resolvedEnv.packDir;
  const replaysDir = resolvedEnv.replaysDir;
  const effectiveTrack = opts.track || (resolvedEnv.defaults.trackId || null);
  const effectiveKart = opts.kart || (resolvedEnv.defaults.kartId && opts.kart === null ? null : opts.kart);
  const artInfo = resolveArtSource({
    explicitArtDir: opts.artDir || null,
    configArtDir: resolvedEnv.sources.artDir === "config" ? resolvedEnv.artDir : null,
    packDir,
  });

  if (!opts.json) {
    console.log(`[replay] ${formatResolvedPathsLog(resolvedEnv)}`);
    for (const w of resolvedEnv.warnings) {
      console.warn(`[replay] WARN: ${w}`);
    }
  }

  const ksvxEncoding = opts.ksvxJson ? "json" : "kxb1";
  let result;
  if (hasKsvx) {
    const ksvxPath = path.resolve(opts.ksvx);
    if (!fs.existsSync(ksvxPath) || !fs.statSync(ksvxPath).isFile()) {
      throw new Error(`KSVX file does not exist: ${ksvxPath}`);
    }
    const ksvxBytes = fs.readFileSync(ksvxPath);
    result = importKsvxToReplay({
      ksvxBytes,
      fileName: path.basename(ksvxPath),
      packDir,
      outDir: replaysDir,
      replayId: opts.outId,
      ksvxEncoding,
    });
  } else if (hasKsv) {
    const ksvPath = path.resolve(opts.ksv);
    if (!fs.existsSync(ksvPath) || !fs.statSync(ksvPath).isFile()) {
      throw new Error(`KSV file does not exist: ${ksvPath}`);
    }
    const ksvBytes = fs.readFileSync(ksvPath);
    result = importKsvToReplay({
      ksvBytes,
      fileName: path.basename(ksvPath),
      packDir,
      outDir: replaysDir,
      replayId: opts.outId,
      ksvxEncoding,
    });
  } else {
    const resolvedMode = opts.mode || (opts.submissions.length >= 2 ? "battle" : "tt");
    result = await recordReplay({
      mode: resolvedMode,
      entries: opts.submissions,
      trackId: effectiveTrack,
      kartId: effectiveKart,
      packDir,
      maxSteps: opts.steps,
      outDir: replaysDir,
      replayId: opts.outId,
      ksvxEncoding,
    });
  }

  const summary = buildSummaryPayload(result, {
    replaysDir,
    port: opts.port,
    artInfo,
  });

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatTextSummary(summary));
  }

  if (!opts.noServe) {
    console.log(`Open Local Replay Studio: ${summary.url}`);
    const exitInfo = await launchDashboardServer({
      port: opts.port,
      packDir,
      artDir: opts.artDir ? path.resolve(opts.artDir) : (artInfo.available ? artInfo.artDir : null),
      replaysDir,
    });
    return { ok: exitInfo.code === 0, summary, exitCode: exitInfo.code };
  }

  return { ok: true, summary, exitCode: 0 };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runReplayCli(process.argv.slice(2))
    .then((res) => {
      if (res && typeof res.exitCode === "number" && res.exitCode !== 0) {
        process.exit(res.exitCode);
      }
    })
    .catch((err) => {
      console.error(`FAIL replay: ${err && err.message ? err.message : err}`);
      process.exit(1);
    });
}
