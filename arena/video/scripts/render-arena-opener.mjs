#!/usr/bin/env node
/**
 * Official ReKart Arena Website Style Single-Match Opener CLI (`ArenaRaceOpener`).
 * Thin entrypoint delegating to `runOpenerCli` with `defaultStyle: "arena"` (`H7 Single truth`).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { runOpenerCli } from "./render-p5-opener.mjs";

const __filename = fileURLToPath(import.meta.url);

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runOpenerCli(process.argv.slice(2), { defaultStyle: "arena" })
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error("[ARENA OPENER ERROR]", err);
      process.exit(1);
    });
}
