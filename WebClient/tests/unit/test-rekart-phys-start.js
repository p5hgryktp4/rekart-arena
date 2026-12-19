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
const {
  REKART_PHYS_S7_FORWARD_ACCEL_FORCE,
  startForwardAccelForce: referenceStartForce,
} = require("../../public/engine/rekart-phys-rules.js");

const _f32Buf = new ArrayBuffer(4);
const _f32View = new DataView(_f32Buf);
function f32Hex(v) {
  _f32View.setFloat32(0, v, true);
  return "0x" + _f32View.getUint32(0, true).toString(16).padStart(8, "0");
}

let failures = 0;
function checkBits(name, actual, expectedHex) {
  const gotHex = f32Hex(actual);
  if (!Number.isFinite(actual) || actual !== Math.fround(actual) || gotHex !== expectedHex) {
    failures++;
    console.log(`FAIL ${name}: actual=${actual} (${gotHex}) expected=${expectedHex}`);
  } else {
    console.log(`PASS ${name}: ${actual} (${gotHex})`);
  }
}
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

// Golden bit-exact IEEE-754 float32 values for:
//   f32(f32(levelForward * f) + f32(kartForward / f))
checkTrue("S7 default levelForward is 2150", REKART_PHYS_S7_FORWARD_ACCEL_FORCE === 2150);
checkBits("factor 1.7 / base 2304 (2150 + 154)", referenceStartForce(1.7, 2304), "0x456a1969");
checkBits("factor 1.8 / base 2304 (2150 + 154)", referenceStartForce(1.8, 2304), "0x457738e4");
checkBits("factor 1.65 / base 2302 (2150 + 152)", referenceStartForce(1.65, 2302), "0x456379f0");
checkBits("factor 1.85 / base 2306 (2150 + 156)", referenceStartForce(1.85, 2306), "0x457ddd30");
checkBits("factor 1.9 / base 2304 (2150 + 154)", referenceStartForce(1.9, 2304), "0x4582306c");
checkBits("factor 2.1 / base 2298 (2150 + 148)", referenceStartForce(2.1, 2298), "0x458f4bcf");

// Factors outside the retired empirical table (previously erred by 32-59 N).
checkBits("out-of-table factor 1.2 / base 2288 (2150 + 138)", referenceStartForce(1.2, 2288), "0x45287000");
checkBits("out-of-table factor 1.2 / base 2290 (2150 + 140)", referenceStartForce(1.2, 2290), "0x45288aab");
checkBits("out-of-table factor 2.5 / base 2297 (2150 + 147)", referenceStartForce(2.5, 2297), "0x45a9ce66");
check("factor 1.6 / base 2290 (2150 + 140)", referenceStartForce(1.6, 2290), 3527.5);
check("factor 1.0 -> exact 1.0x baseForward / base 2304", referenceStartForce(1.0, 2304), 2304);
check("storm_z7n explicit factor 1.0 / base 2290", referenceStartForce(1.0, 2290), 2290);
check("explicit non-S7 levelForward (S1 1950 + 154, f=1.8)", referenceStartForce(1.8, 2104, 1950), Math.fround(Math.fround(1950 * Math.fround(1.8)) + Math.fround(154 / Math.fround(1.8))), 1e-6);
checkTrue(
  "all factors positive",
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

// Static drift check: shared rules module uses the float32 analytical formula,
// not the retired empirical lookup table or -58.8*f*f approximation.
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
  checkTrue("rules uses Math.fround float32 mul/div/add", helper.includes("Math.fround(lf * f)") && helper.includes("Math.fround(kf / f)"), helper.slice(0, 240));
  checkTrue("rules retired -58.8*f*f approximation", !helper.includes("58.8") && !helper.includes("-191.644"), helper.slice(0, 240));
  checkTrue(
    "rules default 1.0 (not legacy 1.7)",
    helper.includes("? Math.fround(factor) : 1.0") && !helper.includes(": 1.7"),
    helper.slice(0, 240)
  );
  checkTrue("rules factor 1.0 exact baseForward guard", helper.includes("f === 1"), helper.slice(0, 240));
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
