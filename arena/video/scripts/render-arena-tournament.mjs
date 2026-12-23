#!/usr/bin/env node
/**
 * Official ReKart Arena Website Style Adaptive 2..32 Entrant Tournament Pipeline (`render-arena-tournament.mjs`).
 * Thin entrypoint delegating to `runTournamentCli` with `defaultStyle: "arena"` (`H7 Single truth`).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTournamentCli } from "./render-p5-tournament.mjs";

const __filename = fileURLToPath(import.meta.url);

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runTournamentCli(process.argv.slice(2), { defaultStyle: "arena" })
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error("[ARENA TOURNAMENT ERROR]", err);
      process.exit(1);
    });
}
