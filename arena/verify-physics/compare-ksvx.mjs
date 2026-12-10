#!/usr/bin/env node
/**
 * ReKart Arena — Open `.ksvx` Physics Evaluation & Cross-Engine Diff CLI (`compare-ksvx.mjs`).
 *
 * ReKart is NOT claimed to be an infallible authoritative physics oracle—the Official
 * Client is the sole ground truth, and competitors may own engines with even higher
 * fidelity. This tool provides a neutral, zero-IP evaluation pipeline built on the
 * open `.ksvx` format (`arena/KSVX-SPEC.md`):
 *
 *   Mode 1 — Direct `.ksvx` vs `.ksvx` comparison (engine-agnostic, any language):
 *     node arena/verify-physics/compare-ksvx.mjs \
 *       --ref ./reference.ksvx \
 *       --candidate ./candidate.ksvx \
 *       [--emit-ghost-ksvx ./visual-diff.ksvx] \
 *       [--out ./ksvx-diff-report.json]
 *
 *   Mode 2 — Replay `.ksvx` input sequence on ReKart (+ optional competitor `--compare-engine`):
 *     node arena/verify-physics/compare-ksvx.mjs \
 *       --ref ./reference.ksvx \
 *       [--byoa-pack ./.rekart-arena-cache] \
 *       [--compare-engine ./my-engine-adapter.mjs] \
 *       [--emit-ghost-ksvx ./three-way-ghost.ksvx] \
 *       [--out ./ksvx-diff-report.json]
 *
 * Zero npm dependencies; pure Node.js built-ins + local ESM modules.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  createArenaEngine,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import { loadByoaTrackRuntime } from "../byoa/track-runtime.mjs";
import {
  DEFAULT_SYNTHETIC_TRACK_SPEC,
  buildVerificationSyntheticTrack,
  loadDefaultRekartPhysRuntimeAssets,
} from "./generate-vectors.mjs";
import {
  KSVX_CONTROL_BITS,
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  KSVX_VERSION,
  buildGhostComparisonKsvx,
  compareKsvxCars,
  extractInputTimelineFromKsvxCar,
  parseKsvxText,
  serializeKsvxDoc,
  summarizeKsvxDoc,
} from "./ksvx-codec.mjs";

export const KSVX_COMPARISON_SCHEMA = "rekart-ksvx-comparison/v1";

function writeJsonFile(filePath, doc) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return resolved;
}

function writeTextFile(filePath, text) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, text, "utf8");
  return resolved;
}

function frameObjectToKsvxTuple(frame, mask7Bit, tMs) {
  const pos = frame.position || [0, 0, 0];
  const ori = frame.orientation || [1, 0, 0, 0];
  const vel = frame.velocity || [0, 0, 0];
  const cleanTMs = Number.isFinite(Number(tMs)) ? Math.round(Number(tMs) * 1e4) / 1e4 : 0;
  return [
    cleanTMs === 0 ? 0 : cleanTMs,
    Number(pos[0]) || 0,
    Number(pos[1]) || 0,
    Number(pos[2]) || 0,
    Number(ori[0]) || 0,
    Number(ori[1]) || 0,
    Number(ori[2]) || 0,
    Number(ori[3]) || 0,
    Number(vel[0]) || 0,
    Number(vel[1]) || 0,
    Number(vel[2]) || 0,
    Number(frame.speedKmh) || 0,
    Number(mask7Bit) & KSVX_CONTROL_BITS.MASK,
    Number(frame.driftGauge) || 0,
    Math.trunc(Number(frame.nitroSlots) || 0),
    frame.boostActive ? 1 : 0,
    frame.miniBoostReady ? 1 : 0,
    frame.dualBoostReady ? 1 : 0,
    Number(frame.exceedGauge) || 0,
    frame.exceedActive ? 1 : 0,
    frame.drifting ? 1 : 0,
    frame.grounded === false ? 0 : 1,
    Math.trunc(Number(frame.lap) || 0),
    Number(frame.lapProgress) || 0,
  ];
}

function startPoseFromKsvxFrame0(frame0) {
  if (!Array.isArray(frame0) || frame0.length < 11) return null;
  return {
    position: [frame0[1], frame0[2], frame0[3]],
    orientation: [frame0[4], frame0[5], frame0[6], frame0[7]],
    velocity: [frame0[8], frame0[9], frame0[10]],
  };
}

function loadKartSpecForCompare(kartId, byoaPackDir, defaultAssets) {
  if (byoaPackDir && kartId && kartId !== "demo_kart") {
    const kartJson = path.join(path.resolve(byoaPackDir), "karts", `${kartId}.json`);
    if (fs.existsSync(kartJson)) {
      return JSON.parse(fs.readFileSync(kartJson, "utf8"));
    }
  }
  return defaultAssets.demoKart;
}

function loadTrackForCompare(trackId, byoaPackDir) {
  if (byoaPackDir && trackId && !trackId.startsWith("demo_") && !trackId.startsWith("verify_")) {
    const loaded = loadByoaTrackRuntime(path.resolve(byoaPackDir), trackId);
    if (loaded) return loaded;
  }
  const synth = buildVerificationSyntheticTrack({
    ...DEFAULT_SYNTHETIC_TRACK_SPEC,
    trackId: trackId || DEFAULT_SYNTHETIC_TRACK_SPEC.trackId,
  });
  return {
    ...synth,
    trackId: trackId || synth.trackId || "demo_oval",
    laps: synth.laps || 2,
    transform: null,
  };
}

async function rolloutEngineFromKsvx({
  engineId,
  externalModulePath = null,
  externalModule = null,
  referenceDoc,
  referenceCar,
  byoaPackDir = null,
}) {
  const defaultAssets = loadDefaultRekartPhysRuntimeAssets();
  const track = loadTrackForCompare(referenceDoc.trackId, byoaPackDir);
  const kart = loadKartSpecForCompare(referenceCar.kartId, byoaPackDir, defaultAssets);
  const timeline = extractInputTimelineFromKsvxCar(referenceCar, referenceDoc.stepDtMs);
  const initStepDtMs = timeline.nominalStepDtMs || ARENA_STEP_DT_MS;
  const rawStart = startPoseFromKsvxFrame0(referenceCar.frames[0]);
  const startPose = {
    ...(track.startPose || {}),
    ...(rawStart || {}),
  };

  let engineSha256 = "";
  let resolvedEngineId = engineId;
  let engine;

  if (engineId === ARENA_ENGINE_IDS.PRIMARY) {
    engineSha256 = defaultAssets.wasmSha256;
    engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256,
      staticGeometry: {
        id: track.id || track.trackId,
        routeSections: track.routeSections || [],
      },
      backendContext: {
        purpose: "product",
        wasmBytes: defaultAssets.wasmBytes,
        wasmModule: defaultAssets.wasmModule,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: engineSha256 },
        callerDataProvider: (frame) => {
          const sp = startPose || {};
          const fallbackSnap = {
            right: Array.isArray(sp.right) ? sp.right : [1, 0, 0],
            up: Array.isArray(sp.up) ? sp.up : [0, 0, 1],
            forward: Array.isArray(sp.forward) ? sp.forward : [0, -1, 0],
            velocity: Array.isArray(sp.velocity) ? sp.velocity : [0, 0, 0],
            speed: 0,
            grounded: true,
          };
          const snap = frame && frame.previousSnapshot ? frame.previousSnapshot : fallbackSnap;
          const mapped = legacySnapshotToCallerData(snap);
          if (!mapped || mapped.ok === false) {
            return { ok: false, reason: (mapped && mapped.reason) || "caller-data-invalid" };
          }
          return { ok: true, data: mapped };
        },
        kart: {
          id: String(kart.id || referenceCar.kartId || "demo_kart"),
          core: kart.core,
          runtime: kart.runtime,
          geometry: kart.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: String(track.id || track.trackId || referenceDoc.trackId),
          ktkzBytes: track.ktkzBytes,
          sidecarBytes: track.sidecarBytes,
          startPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
        ground: { enabled: true },
        race: { laps: Number(track.laps) || Number(referenceDoc.laps) || 2 },
      },
    });
  } else {
    let mod = externalModule;
    if (!mod && externalModulePath) {
      const absMod = path.resolve(externalModulePath);
      mod = await import(pathToFileURL(absMod).href);
      engineSha256 =
        typeof mod.engineSha256 === "string"
          ? mod.engineSha256
          : crypto.createHash("sha256").update(fs.readFileSync(absMod)).digest("hex");
      if (typeof mod.engineId === "string" && mod.engineId.trim()) {
        resolvedEngineId = mod.engineId.trim();
      }
    }
    if (!mod || typeof mod.createSession !== "function") {
      throw new Error(`External engine module must export createSession(opts): ${externalModulePath || "(inline)"}`);
    }
    engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.SECONDARY,
      kartsimPath: externalModulePath || null,
      kartsimModule: mod,
    });
  }

  try {
    await engine.init({ stepDtMs: initStepDtMs });
    if (engineId !== ARENA_ENGINE_IDS.PRIMARY) {
      await engine.loadTrack(track);
      await engine.loadKart({ id: String(kart.id || referenceCar.kartId || "demo_kart"), ...kart });
    }
    const startTMs = referenceCar.frames[0] ? referenceCar.frames[0][0] : 0;
    const frame0 = engine.reset(startPose);
    const frames = [frameObjectToKsvxTuple(frame0, referenceCar.frames[0] ? referenceCar.frames[0][12] : 0, startTMs)];
    let lastFrame = frame0;
    let maxSpeed = Number(frame0.speedKmh) || 0;
    let speedSum = maxSpeed;
    let finished = Boolean(frame0.finished);
    let finishMs = finished ? startTMs : null;

    // `rekart_phys` steps in integer ms; accumulate sub-ms remainders so arbitrary
    // frequencies (e.g. 60 Hz = 16.6667 ms or variable-dt logs) stay time-locked without drift.
    let subMsRemainder = 0;
    const tStart = performance.now();
    for (let i = 0; i < timeline.steps.length; i += 1) {
      const st = timeline.steps[i];
      let nextFrame = lastFrame;
      if (engineId === ARENA_ENGINE_IDS.PRIMARY) {
        const targetMs = st.dtMs + subMsRemainder;
        const intDt = Math.round(targetMs);
        subMsRemainder = targetMs - intDt;
        if (intDt >= 1) {
          nextFrame = engine.step(intDt, st.mask7Bit);
        }
      } else {
        nextFrame = engine.step(st.dtMs, st.mask7Bit);
      }
      lastFrame = nextFrame;
      const tMs = st.tMs;
      frames.push(frameObjectToKsvxTuple(nextFrame, st.mask7Bit, tMs));
      const spd = Number(nextFrame.speedKmh) || 0;
      if (spd > maxSpeed) maxSpeed = spd;
      speedSum += spd;
      if (!finished && nextFrame.finished) {
        finished = true;
        finishMs = tMs;
      }
    }
    const elapsedMs = Math.max(1e-6, performance.now() - tStart);
    const stepsPerSec = timeline.steps.length > 0 ? (timeline.steps.length / elapsedMs) * 1000 : 0;

    const last = frames[frames.length - 1];
    return {
      engineId: resolvedEngineId,
      engineSha256,
      throughput: {
        steps: timeline.steps.length,
        elapsedMs,
        stepsPerSec,
        msPerStep: timeline.steps.length > 0 ? elapsedMs / timeline.steps.length : 0,
      },
      car: {
        carIndex: 0,
        label: resolvedEngineId,
        team: resolvedEngineId,
        kartId: referenceCar.kartId || "demo_kart",
        color: engineId === ARENA_ENGINE_IDS.PRIMARY ? "#0044ff" : "#ff2612",
        finished,
        finishMs,
        finalLap: Math.trunc(last[22]),
        finalLapProgress: last[23],
        totalDistance: 0,
        maxSpeedKmh: Number(maxSpeed.toFixed(2)),
        avgSpeedKmh: Number((speedSum / frames.length).toFixed(2)),
        frames,
        debugPrimitives: [],
      },
    };
  } finally {
    if (engine && typeof engine.dispose === "function") {
      engine.dispose();
    }
  }
}

/**
 * Evaluate ReKart and/or external engines (or another `.ksvx` file) against a reference `.ksvx`.
 */
export async function compareKsvx({
  referenceDoc,
  candidateDoc = null,
  referenceCarIndex = 0,
  candidateCarIndex = 0,
  runRekart = true,
  compareEnginePath = null,
  compareEngineModule = null,
  byoaPackDir = null,
  tolerance = 0,
  emitGhostKsvxPath = null,
  outReportPath = null,
} = {}) {
  const refCheck = parseKsvxText(
    typeof referenceDoc === "string" ? referenceDoc : JSON.stringify(referenceDoc)
  );
  if (!refCheck.ok) {
    throw new Error(`Invalid reference .ksvx: ${refCheck.errors.join("; ")}`);
  }
  const refDoc = refCheck.doc;
  const refCar = refDoc.cars[referenceCarIndex];
  if (!refCar) {
    throw new Error(`Reference .ksvx has no car at index ${referenceCarIndex}`);
  }

  const comparisons = [];
  const ghostCandidates = [];

  // Mode 1: Direct `.ksvx` vs `.ksvx` diff
  if (candidateDoc) {
    const candCheck = parseKsvxText(
      typeof candidateDoc === "string" ? candidateDoc : JSON.stringify(candidateDoc)
    );
    if (!candCheck.ok) {
      throw new Error(`Invalid candidate .ksvx: ${candCheck.errors.join("; ")}`);
    }
    const candDoc = candCheck.doc;
    const candCar = candDoc.cars[candidateCarIndex];
    if (!candCar) {
      throw new Error(`Candidate .ksvx has no car at index ${candidateCarIndex}`);
    }
    const deltas = compareKsvxCars(candCar, refCar, { tolerance });
    comparisons.push({
      kind: "ksvx-file",
      engineId: candDoc.engineId,
      engineSha256: candDoc.engineSha256 || "",
      replayId: candDoc.replayId,
      label: candCar.label,
      deltas,
      throughput: null,
    });
    ghostCandidates.push({
      ...candCar,
      label: `${candDoc.engineId} (${candCar.label})`,
      color: "#ff2612",
    });
  } else {
    // Mode 2: Replay `.ksvx` input timeline on ReKart and/or external engine
    if (runRekart) {
      const rekartRun = await rolloutEngineFromKsvx({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        referenceDoc: refDoc,
        referenceCar: refCar,
        byoaPackDir,
      });
      const deltas = compareKsvxCars(rekartRun.car, refCar, { tolerance });
      comparisons.push({
        kind: "engine-rollout",
        engineId: rekartRun.engineId,
        engineSha256: rekartRun.engineSha256,
        label: "ReKart (rekart_phys)",
        deltas,
        throughput: rekartRun.throughput,
      });
      ghostCandidates.push({
        ...rekartRun.car,
        label: "ReKart (rekart_phys)",
        color: "#0044ff",
      });
    }

    if (compareEnginePath || compareEngineModule) {
      const extRun = await rolloutEngineFromKsvx({
        engineId: "external_engine",
        externalModulePath: compareEnginePath,
        externalModule: compareEngineModule,
        referenceDoc: refDoc,
        referenceCar: refCar,
        byoaPackDir,
      });
      const deltas = compareKsvxCars(extRun.car, refCar, { tolerance });
      comparisons.push({
        kind: "engine-rollout",
        engineId: extRun.engineId,
        engineSha256: extRun.engineSha256,
        label: extRun.engineId,
        deltas,
        throughput: extRun.throughput,
      });
      ghostCandidates.push({
        ...extRun.car,
        label: extRun.engineId,
        color: "#ff2612",
      });
    }
  }

  let ghostKsvxDoc = null;
  let emittedGhostPath = null;
  if (emitGhostKsvxPath || ghostCandidates.length > 0) {
    ghostKsvxDoc = buildGhostComparisonKsvx({
      referenceDoc: refDoc,
      referenceCarIndex,
      candidateCars: ghostCandidates,
    });
    if (emitGhostKsvxPath) {
      emittedGhostPath = writeTextFile(emitGhostKsvxPath, serializeKsvxDoc(ghostKsvxDoc));
    }
  }

  const report = {
    schema: KSVX_COMPARISON_SCHEMA,
    ksvxSchema: KSVX_SCHEMA,
    ksvxVersion: KSVX_VERSION,
    createdAt: new Date().toISOString(),
    ok: comparisons.length > 0 && comparisons.every((c) => c.deltas.ok),
    reference: {
      ...summarizeKsvxDoc(refDoc),
      carIndex: referenceCarIndex,
      carLabel: refCar.label,
      kartId: refCar.kartId,
    },
    comparisons,
    emittedGhostKsvxPath: emittedGhostPath,
  };

  let emittedReportPath = null;
  if (outReportPath) {
    emittedReportPath = writeJsonFile(outReportPath, report);
  }

  return {
    ...report,
    emittedReportPath,
    ghostKsvxDoc,
  };
}

export function formatKsvxComparisonSummary(report) {
  const ref = report.reference || {};
  const rateLabel =
    ref.timingMode === "variable"
      ? `variable${ref.effectiveSampleRateHz ? `(~${ref.effectiveSampleRateHz}Hz)` : ""}`
      : `${ref.sampleRateHz || "?"}Hz(${ref.stepDtMs}ms)`;
  const lines = [
    `${report.ok ? "PASS" : "DIFF"} compare-ksvx ksvx=v${ref.version || KSVX_VERSION} track=${ref.trackId} refEngine=${ref.engineId} rate=${rateLabel} frames=${ref.totalFrames}`,
  ];
  for (const c of report.comparisons) {
    const d = c.deltas;
    const thr = c.throughput
      ? ` | ${c.throughput.stepsPerSec.toFixed(0)} steps/s (${c.throughput.msPerStep.toFixed(4)} ms/step)`
      : "";
    const alignTag = d.alignmentMode ? ` align=${d.alignmentMode}` : "";
    lines.push(
      `  [${d.ok ? "MATCH" : "DIFF"}] ${c.label} (engine=${c.engineId}${alignTag}): posRMS=${d.positionRmsM.toFixed(4)}m posMax=${d.positionMaxDeltaM.toFixed(4)}m velMax=${d.velocityMaxDeltaMps.toFixed(4)}m/s oriMax=${d.orientationMaxAngleDeg.toFixed(3)}deg speedMax=${d.speedMaxDeltaKmh.toFixed(3)}km/h driftMax=${d.driftGaugeMaxDelta.toFixed(3)} flagsDiff=${d.totalFlagMismatches}${thr}`
    );
  }
  if (report.emittedGhostKsvxPath) {
    lines.push(`  ghostKsvx : ${report.emittedGhostKsvxPath}`);
  }
  if (report.emittedReportPath) {
    lines.push(`  report    : ${report.emittedReportPath}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    ref: "",
    candidate: "",
    refCar: 0,
    candidateCar: 0,
    byoaPack: "",
    compareEngine: "",
    noRekart: false,
    tolerance: 0,
    emitGhostKsvx: "",
    out: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--ref" && argv[i + 1]) opts.ref = argv[++i];
    else if (a === "--candidate" && argv[i + 1]) opts.candidate = argv[++i];
    else if (a === "--ref-car" && argv[i + 1]) opts.refCar = Number.parseInt(argv[++i], 10);
    else if (a === "--candidate-car" && argv[i + 1]) opts.candidateCar = Number.parseInt(argv[++i], 10);
    else if (a === "--byoa-pack" && argv[i + 1]) opts.byoaPack = argv[++i];
    else if ((a === "--compare-engine" || a === "--compare-kartsim") && argv[i + 1]) opts.compareEngine = argv[++i];
    else if (a === "--no-rekart") opts.noRekart = true;
    else if (a === "--tolerance" && argv[i + 1]) opts.tolerance = Number(argv[++i]);
    else if (a === "--emit-ghost-ksvx" && argv[i + 1]) opts.emitGhostKsvx = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.ref) {
    console.log(
      [
        "ReKart Arena — Open .ksvx Physics Evaluation & Cross-Engine Diff CLI",
        "",
        "Usage:",
        "  # Direct .ksvx vs .ksvx comparison (any two engines or official-client trace):",
        "  node arena/verify-physics/compare-ksvx.mjs --ref <a.ksvx> --candidate <b.ksvx> [--emit-ghost-ksvx <diff.ksvx>] [--out <report.json>]",
        "",
        "  # Replay inputs from a reference .ksvx on ReKart (+ optional external engine adapter):",
        "  node arena/verify-physics/compare-ksvx.mjs --ref <ref.ksvx> [--byoa-pack <cache-dir>] [--compare-engine <adapter.mjs>] [--emit-ghost-ksvx <diff.ksvx>] [--out <report.json>]",
        "",
        "Options:",
        "  --ref <file.ksvx>             Reference .ksvx (or legacy .replay.json) file",
        "  --candidate <file.ksvx>       Second .ksvx file to compare directly (skips engine rollout)",
        "  --ref-car <index>             Car index in --ref (default: 0)",
        "  --candidate-car <index>       Car index in --candidate (default: 0)",
        "  --byoa-pack <cache-dir>       Local BYOA pack directory for official tracks/karts",
        "  --compare-engine <file.mjs>   External engine adapter exporting createSession(opts) (alias: --compare-kartsim)",
        "  --no-rekart                   Skip ReKart rollout when evaluating --compare-engine alone",
        "  --tolerance <num>             Numeric pass tolerance (default: 0)",
        "  --emit-ghost-ksvx <out.ksvx>  Export multi-car ghost .ksvx for visual 3D Replay Studio diffing",
        "  --out <report.json>           Write structured rekart-ksvx-comparison/v1 JSON report",
        "  --json                        Print machine-readable JSON output",
      ].join("\n")
    );
    process.exit(opts.help ? 0 : 1);
  }

  const refText = fs.readFileSync(path.resolve(opts.ref), "utf8");
  const candText = opts.candidate ? fs.readFileSync(path.resolve(opts.candidate), "utf8") : null;
  const result = await compareKsvx({
    referenceDoc: refText,
    candidateDoc: candText,
    referenceCarIndex: opts.refCar,
    candidateCarIndex: opts.candidateCar,
    runRekart: !opts.noRekart,
    compareEnginePath: opts.compareEngine || null,
    byoaPackDir: opts.byoaPack || null,
    tolerance: opts.tolerance,
    emitGhostKsvxPath: opts.emitGhostKsvx || null,
    outReportPath: opts.out || null,
  });

  if (opts.json) {
    const { ghostKsvxDoc: _omit, ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatKsvxComparisonSummary(result)}\n`);
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
