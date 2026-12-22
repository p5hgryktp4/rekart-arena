#!/usr/bin/env node
/*
 * ReKart Arena — Unified CLI Entrypoint (`rekart-arena`)
 *
 * Subcommands:
 *   rekart-arena register  [args...] -> Anonymous GitHub Device Flow team registration & upload token
 *   rekart-arena init      [args...] -> BYOA local asset init & SHA-256 verification
 *   rekart-arena convert   [args...] -> Zero-key converter for locally unpacked geometry (.1s/.ktrk/JSON -> BYOA pack)
 *   rekart-arena export-rkpack [args...] -> Convert Demo or local BYOA pack into .rkpack for GPU VecEnv
 *   rekart-arena gpu-install   [args...] -> Download & SHA-256 verify prebuilt GPU accelerator binaries (Metal/CUDA)
 *   rekart-arena train     [args...] -> Zero-dependency starter policy trainer (exports verified submission)
 *   rekart-arena bc        [args...] -> Extract .ksvx BC dataset (.npz) & optional zero-PyTorch JS BC trainer
 *   rekart-arena dashboard [args...] -> Local Training Monitor & 3D Replay Studio (http://127.0.0.1:4180/)
 *   rekart-arena replay       [args...] -> Record AI replay (.ksvx) or import .ksvx/.ksv & open Local Replay Studio
 *   rekart-arena compare-ksvx [args...] -> Compare .ksvx telemetry across Official Client / ReKart / external engines
 *   rekart-arena prepare   [args...] -> Assemble submission dir from sampler + model.onnx (alias: scaffold)
 *   rekart-arena verify    [args...] -> Pre-flight static + isolated live verification
 *   rekart-arena pack <dir> --out <submission.zip> [--json]
 *                                    -> Pack deterministic submission.zip archive
 *   rekart-arena submit    [args...] -> Upload via required --privacy <standard|confidential> or offline TEE pack (alias: upload)
 *   rekart-arena submissions [args...] -> List your team's uploaded models, scores & active battle slots
 *   rekart-arena enter     [args...] -> Reuse an uploaded submission on another board/track without re-uploading
 *   rekart-arena battle-slot [args...] -> View, switch, or withdraw your active 8-car battle model per board
 *   rekart-arena delete    [args...] -> Delete a submission (with automatic Time Trial leaderboard rollback)
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SUBCOMMAND_SCRIPTS = Object.freeze({
  register: path.resolve(__dirname, "rekart-arena-register.mjs"),
  init: path.resolve(__dirname, "..", "byoa", "rekart-arena-init.mjs"),
  convert: path.resolve(__dirname, "..", "byoa", "convert-unpacked.mjs"),
  "export-rkpack": path.resolve(__dirname, "..", "byoa", "export-rkpack.mjs"),
  "gpu-install": path.resolve(__dirname, "..", "starter-kit", "04_gpu_vecenv", "fetch_gpu_runtime.mjs"),
  train: path.resolve(__dirname, "..", "dashboard", "train-starter.mjs"),
  bc: path.resolve(__dirname, "..", "starter-kit", "02_bc_imitation", "extract-ksvx-dataset.mjs"),
  dashboard: path.resolve(__dirname, "..", "dashboard", "serve-dashboard.mjs"),
  replay: path.resolve(__dirname, "..", "dashboard", "replay-cli.mjs"),
  "compare-ksvx": path.resolve(__dirname, "..", "verify-physics", "compare-ksvx.mjs"),
  "ksvx-pack": path.resolve(__dirname, "..", "verify-physics", "ksvx-pack.mjs"),
  prepare: path.resolve(__dirname, "rekart-arena-prepare.mjs"),
  scaffold: path.resolve(__dirname, "rekart-arena-prepare.mjs"),
  verify: path.resolve(__dirname, "rekart-arena-verify.mjs"),
  submit: path.resolve(__dirname, "rekart-arena-submit.mjs"),
  upload: path.resolve(__dirname, "rekart-arena-submit.mjs"),
});

const MANAGE_SUBCOMMANDS = new Set(["submissions", "enter", "battle-slot", "delete"]);
const MANAGE_SCRIPT_PATH = path.resolve(__dirname, "rekart-arena-manage.mjs");

function printHelp() {
  console.log(`ReKart Arena CLI (v0.9.0)

Usage:
  node arena/cli/rekart-arena.mjs <command> [options]
  rekart-arena <command> [options]

Commands:
  register   Register a team anonymously via GitHub Device Flow & mint REKART_ARENA_TOKEN
  init       Initialize local BYOA physics cache (--demo | --pack <dir> | --client-dir <dir>; tolerant across client versions, --strict for exact-only)
  convert    Convert locally unpacked tracks & karts (.1s / param*.xml/.kml/.bml / .ktrk / JSON) into BYOA pack (zero keys)
  export-rkpack Convert Demo or local BYOA pack into .rkpack track bundles for 0-ULP GPU VecEnv
  gpu-install   Install & SHA-256 verify prebuilt closed-source GPU accelerator binaries (Metal / CUDA)
  train      Run zero-dependency starter RL training on local rekart_phys.wasm and export submission
  bc         Extract .npz dataset from .ksvx replays & optional zero-PyTorch BC training + ONNX export
  dashboard  Launch local browser Training Monitor (read-only telemetry, curves, verify & 3D Replay)
  replay       Record AI replay (.ksvx) or import .ksvx / .ksv and launch Local Replay Studio
  compare-ksvx Evaluate .ksvx telemetry against ReKart or external physics engines (ghost .ksvx output)
  ksvx-pack    Losslessly pack/unpack .ksvx between KXB1 binary and UTF-8 JSON (--verify for 0-ULP check)
  prepare    Assemble a submission directory from --sampler + --model and auto-generate manifest.json (alias: scaffold)
  verify     Run static hygiene, ONNX audit, isolated live rollout & determinism replay
  pack       Pack a submission directory into a clean submission.zip archive
  submit     Upload via required --privacy <standard|confidential> (instant vs. daily 24h TEE batch) or offline TEE pack (alias: upload)
  submissions List your team's uploaded submissions, scores, and active battle slots
  enter      Reuse an already-uploaded model package on another board/track (zero re-upload)
  battle-slot View, switch, or withdraw your team's active 8-car battle model per battle board
  delete     Delete a submission (automatically rolls back Time Trial leaderboard to next-best model)

Examples:
  node arena/cli/rekart-arena.mjs register --team my-team --bio "Local RL bot"
  node arena/cli/rekart-arena.mjs init --demo
  node arena/cli/rekart-arena.mjs convert --in ./my-unpacked-tracks --out ./my-byoa-pack
  node arena/cli/rekart-arena.mjs export-rkpack --demo --out ./rkpacks
  node arena/cli/rekart-arena.mjs gpu-install --check
  node arena/cli/rekart-arena.mjs dashboard --port 4180
  node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 600 --no-serve
  node arena/cli/rekart-arena.mjs replay --ksvx ./race.ksvx
  node arena/cli/rekart-arena.mjs compare-ksvx --suite arena/verify-physics/golden --byoa-pack ./.rekart-arena-cache
  node arena/cli/rekart-arena.mjs bc --ksvx arena/verify-physics/golden/village_R01.ksvx --train-out ./my_bc_bot
  node arena/cli/rekart-arena.mjs train --team my-team --steps 4096 --envs 4
  node arena/cli/rekart-arena.mjs prepare --sampler ./sampler.mjs --model ./model.onnx --team my-team --out ./my_bot --verify
  node arena/cli/rekart-arena.mjs prepare --tas ./run.ksvx --team my-team --out ./my_tas --verify
  node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot
  node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out ./submission.zip
  node arena/cli/rekart-arena.mjs upload ./my_bot --privacy standard --endpoint https://api.arena.rekart.racing --board classic_tt
  node arena/cli/rekart-arena.mjs upload ./my_bot --privacy confidential --endpoint https://api.arena.rekart.racing --board classic_tt --expected-measurement <hex>
  node arena/cli/rekart-arena.mjs submissions
  node arena/cli/rekart-arena.mjs enter sub_20261210_xxxx --board single_tt --track forest_R02
  node arena/cli/rekart-arena.mjs battle-slot --list

Local Config & Environment Variables (CLI > Env > .rekart-arena.local.json > Auto):
  REKART_ARENA_PACK_DIR   Default BYOA physics pack directory (shared by dashboard, train, replay)
  REKART_ARENA_ART_DIR    Default locally unpacked official art directory (dashboard, replay)
  .rekart-arena.local.json Repo-root local config persisted via --save-config or Dashboard UI

Run \`rekart-arena <command> --help\` for command-specific options.`);
}

async function runPackSubcommand(argv) {
  let dirPath = "";
  let outPath = "";
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--json") json = true;
    else if (a === "--out" && argv[i + 1]) outPath = argv[++i];
    else if (!a.startsWith("-") && !dirPath) dirPath = a;
    else throw new Error(`Unknown argument for pack: ${a}`);
  }

  if (help || !dirPath) {
    console.log(`Usage:
  node arena/cli/rekart-arena.mjs pack <submission-dir> [--out <submission.zip>] [--json]

Options:
  --out <file>   Output .zip path (default: <submission-dir>.zip)
  --json         Print structured JSON summary`);
    process.exit(help ? 0 : 1);
  }

  const { packSubmissionZip } = await import("./rekart-arena-verify.mjs");
  const resolvedOut = outPath || `${path.resolve(dirPath)}.zip`;
  const packed = packSubmissionZip(dirPath, resolvedOut);
  if (json) {
    console.log(JSON.stringify({ ok: true, ...packed }, null, 2));
  } else {
    console.log(
      `PACKED ${packed.outPath} (${packed.fileCount} files, ${packed.zipBytes} bytes zip, sha256=${packed.sha256.slice(0, 16)}...)`
    );
  }
}

function forwardSubcommand(scriptPath, restArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...restArgs], {
      stdio: "inherit",
    });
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
      if (signal) {
        process.exit(128);
      } else {
        process.exit(code === null ? 1 : code);
      }
      resolve();
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "";
  const rest = argv.slice(1);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    process.exit(0);
  }

  if (cmd === "pack") {
    await runPackSubcommand(rest);
    return;
  }

  if (MANAGE_SUBCOMMANDS.has(cmd)) {
    await forwardSubcommand(MANAGE_SCRIPT_PATH, [cmd, ...rest]);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(SUBCOMMAND_SCRIPTS, cmd)) {
    await forwardSubcommand(SUBCOMMAND_SCRIPTS[cmd], rest);
    return;
  }

  console.error(`ERROR: Unknown rekart-arena subcommand "${cmd}". Run --help for usage.`);
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL rekart-arena: ${err.message || err}`);
    process.exit(1);
  });
}
