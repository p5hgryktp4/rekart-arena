#!/usr/bin/env node
/**
 * Pure-function golden test for the REKART_PHYS start-force formula.
 *
 * Tests `startForwardAccelForce(factor, baseForward)` directly from
 * `engine/rekart-phys-rules.js` without depending on page internals; a static
 * text check confirms the shared helper still carries the same constants and
 * formula. It is not called by the page-level test.
 *
 * Usage (from WebClient):
 *   node test-rekart-phys-start.js
 */
"use strict";
const __WEBCLIENT_DIR__ = require("path").resolve(__dirname, "..", "..");

const fs = require("fs");
const path = require("path");
const { startForwardAccelForce: referenceStartForce } =
  require("../../public/engine/rekart-phys-rules.js");

const TABLE = {
  1.65: -158.679,
  1.7: -171.212,
  1.8: -191.644,
  1.85: -204.276,
  1.9: -211.547,
  2.1: -240.324,
};

let failures = 0;
function check(name, actual, expected, eps = 1e-3) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= eps;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}: actual=${actual} expected=${expected}`);
  } else {
    console.log(`PASS ${name}: ${actual}`);
  }
}
function checkTrue(name, cond, detail) {
  if (!cond) {
    failures++;
    console.log(`FAIL ${name}: ${detail || ""}`);
  } else {
    console.log(`PASS ${name}`);
  }
}

// Golden values. baseForward is the kart's absolute ForwardAccelForce
// (S7 baseline + param delta), matching the server packet oracle.
check("factor 1.7 / base 2304", referenceStartForce(1.7, 2304), 3745.588);
check("factor 1.65 / base 2304", referenceStartForce(1.65, 2304), 3642.921);
check("factor 1.8 / base 2304", referenceStartForce(1.8, 2304), 3955.556);
check("factor 1.85 / base 2304", referenceStartForce(1.85, 2304), 4058.124);
check("factor 1.9 / base 2304", referenceStartForce(1.9, 2304), 4166.053);
check("factor 2.1 / base 2304", referenceStartForce(2.1, 2304), 4598.076);

// Out-of-table factors must stay positive (the old model's -58.8*base^2 bug
// produced ~-3.08e8 here). Factor 1.0 returns exact baseForward (no -58.8 penalty,
// under D-START-DEFAULT-1).
check("out-of-table 1.2 / base 2292", referenceStartForce(1.2, 2292), 2665.728);
check("out-of-table 1.6 / base 2290", referenceStartForce(1.6, 2290), 3513.472);
check("factor 1.0 -> exact 1.0x baseForward (no -58.8 penalty) / base 2304", referenceStartForce(1.0, 2304), 2304);
check("storm_z7n explicit factor 1.0 / base 2290", referenceStartForce(1.0, 2290), 2290);
check("out-of-table 2.5 / base 2300", referenceStartForce(2.5, 2300), 5382.5);
checkTrue(
  "out-of-table factors positive",
  [1.2, 1.6, 1.0, 2.5].every((f) => referenceStartForce(f, 2300) > 0),
  "one or more non-positive"
);

// Missing / non-positive factor (0 / undefined / negative) uses the official
// REKART_PHYS default 1.0 -> exact 1.0x baseForward (D-START-DEFAULT-1).
check("missing factor -> default 1.0 / base 2302", referenceStartForce(0, 2302), 2302);
check("undefined factor -> default 1.0 / base 2302", referenceStartForce(undefined, 2302), 2302);
check("negative factor -> default 1.0 / base 2302", referenceStartForce(-1, 2302), 2302);

// Degenerate base guard.
checkTrue("zero base returns base", referenceStartForce(1.7, 0) === 0, "nonzero");

// Static drift check: the shared rules module must still carry the same
// formula. This does not call the helper; it only checks the source text so a
// future edit cannot silently diverge from the golden values above.
const helperPath = path.join(__WEBCLIENT_DIR__, "public", "engine", "rekart-phys-rules.js");
let helperSrc = "";
try {
  helperSrc = fs.readFileSync(helperPath, "utf8");
} catch {
  helperSrc = "";
}
const helperStart = helperSrc.indexOf("function startForwardAccelForce(");
checkTrue("engine/rekart-phys-rules.js has startForwardAccelForce", helperStart !== -1, helperPath);
if (helperStart !== -1) {
  const helperEnd = helperSrc.indexOf("\n}", helperStart);
  const helper = helperSrc.slice(helperStart, helperEnd === -1 ? helperStart + 800 : helperEnd);
  for (const [k, v] of Object.entries(TABLE)) {
    checkTrue(`rules table ${k}=${v}`, helper.includes(`${k}: ${v}`), helper.slice(0, 120));
  }
  checkTrue("rules out-of-table -58.8*f*f", helper.includes("- 58.8 * f * f"), helper.slice(0, 120));
  checkTrue(
    "rules default 1.0 (not legacy 1.7)",
    (helper.includes("? factor : 1.0") || helper.includes("? factor : 1")) &&
      !helper.includes("? factor : 1.7"),
    helper.slice(0, 120)
  );
  checkTrue("rules factor 1.0 exact baseForward guard", helper.includes("f === 1"), helper.slice(0, 120));
}
const backendPath = path.join(__WEBCLIENT_DIR__, "public", "engine", "rekart-phys-backend.js");
let backendSrc = "";
try {
  backendSrc = fs.readFileSync(backendPath, "utf8");
} catch {
  backendSrc = "";
}
checkTrue("engine/rekart-phys-backend.js imports shared start rule",
  backendSrc.includes("startForwardAccelForce") &&
  backendSrc.includes("./rekart-phys-rules.js"), backendPath);

if (failures) {
  console.log(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log("\nALL PASS");
