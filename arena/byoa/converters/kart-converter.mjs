/*
 * ReKart Arena — Clean-Room, Zero-Key, Zero-Dependency Unpacked Kart Converter
 *
 * Converts a user's locally unpacked kart parameter files (`param*.{xml,kml,bml,eml}`)
 * and optional binary model geometry (`model.1s`) into canonical physics-only
 * `karts/<kartId>.json` files compatible with ReKart Arena BYOA verification.
 *
 * Compliance & security invariants:
 *   - Zero external npm dependencies (Node.js built-ins only: `node:fs`, `node:path`).
 *   - Ships zero archive decryption keys, zero archive unpackers, and zero
 *     commercial asset tables or kart catalogs.
 *   - Uses exact IEEE-754 float32 (`Math.fround`) math for collision half-extents
 *     and Gen-12 part composition so converted physics specs achieve exact hash parity.
 */

import fs from "node:fs";
import path from "node:path";
import { applyOfficialKartCollisionBounds } from "../official-hashes.mjs";
import { collectUnpackedSearchRoots } from "./unpacked-layout.mjs";

const f32 = Math.fround;

const HALF_F32 = f32(0.5);
const MAX_HALF_WIDTH_F32 = f32(0.98);
const MODEL_HEADER_B0 = 0xaa;
const MODEL_HEADER_B1 = 0x47;
const MODEL_HEADER_B2 = 0x49;
const MODEL_HEADER_B3 = 0x02;

const MAX_BML_STRING_LEN = 1_000_000;
const MAX_BML_ATTR_COUNT = 10_000;
const MAX_BML_CHILD_COUNT = 10_000;
const MAX_BML_DEPTH = 64;

const KART_CONTAINER_NAMES = Object.freeze(["kart_", "kart", "karts"]);
const KART_CONTAINER_SET = new Set(KART_CONTAINER_NAMES);
const SKIPPED_JSON_FILENAMES = new Set(["karts-index.json"]);

/**
 * Exact case-insensitive parameter file resolution priority for raw unpacked
 * kart subdirectories. Unrelated files such as `iparam*` and `parameter.kml`
 * are excluded by exact allowlist matching.
 */
export const PARAM_FILE_PRIORITY = Object.freeze([
  "param@cn.xml",
  "param@cn.kml",
  "param@cn.bml",
  "param@cn.eml",
  "param.xml",
  "param.kml",
  "param.bml",
  "param.eml",
  "param@kr.xml",
  "param@kr.kml",
  "param@kr.bml",
  "param@tw.xml",
  "param@tw.kml",
  "param@tw.bml",
]);

/**
 * Standard speed-tier baseline added to relative kart body parameters.
 */
export const DEFAULT_SPEED_BASE = Object.freeze({
  Mass: 100,
  AirFriction: 3,
  DragFactor: 0.75,
  ForwardAccelForce: 2150,
  BackwardAccelForce: 1725,
  GripBrakeForce: 2070,
  SlipBrakeForce: 1415,
  MaxSteerAngle: 10,
  SteerConstraint: 22.25,
  FrontGripFactor: 5,
  RearGripFactor: 5,
  DriftTriggerFactor: 0.2,
  DriftTriggerTime: 0.2,
  DriftSlipFactor: 0.2,
  DriftEscapeForce: 2600,
  CornerDrawFactor: 0.18,
  DriftMaxGauge: 4300,
  TransAccelFactor: -0.0045,
  BoostAccelFactor: -0.006,
  NormalBoosterTime: 0,
  TeamBoosterTime: 0,
  SteerLeanFactor: 0,
});

/**
 * BodyParam attribute schema:
 *   - `fallback`: additive offset applied when an attribute is present and valid
 *   - `default`: value used when the attribute is absent or unparseable
 *   - `scale`: multiplier applied to the parsed numeric attribute before adding `fallback`
 *   - `scaleByLength`: multiplies `scale` by the raw `instAccelGaugeLength` attribute
 *   - `kind`: typed coercion (`float` | `int` | `byte` | `bool`)
 */
export const BODY_PARAM_SCHEMA = Object.freeze([
  Object.freeze({ name: "draftMulAccelFactor", fallback: 0, default: 1, scale: 1, kind: "float" }),
  Object.freeze({ name: "draftTick", fallback: 0, default: 0, scale: 1, kind: "int" }),
  Object.freeze({ name: "driftBoostMulAccelFactor", fallback: 0, default: 1, scale: 1, kind: "float" }),
  Object.freeze({ name: "driftBoostTick", fallback: 0, default: 0, scale: 1, kind: "int" }),
  Object.freeze({ name: "chargeBoostBySpeed", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "SpeedSlotCapacity", fallback: 0, default: 2, scale: 1, kind: "byte" }),
  Object.freeze({ name: "ItemSlotCapacity", fallback: 0, default: 2, scale: 1, kind: "byte" }),
  Object.freeze({ name: "SpecialSlotCapacity", fallback: 0, default: 1, scale: 1, kind: "byte" }),
  Object.freeze({ name: "UseTransformBooster", fallback: 0, default: 0, scale: 1, kind: "bool" }),
  Object.freeze({ name: "motorcycleType", fallback: 0, default: 0, scale: 1, kind: "bool" }),
  Object.freeze({ name: "BikeRearWheel", fallback: 0, default: 1, scale: 1, kind: "byte" }),
  Object.freeze({ name: "Mass", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "AirFriction", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DragFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "ForwardAccelForce", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "BackwardAccelForce", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "GripBrakeForce", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "SlipBrakeForce", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "MaxSteerAngle", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "SteerConstraint", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "FrontGripFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "RearGripFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftTriggerFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftTriggerTime", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftSlipFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftEscapeForce", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "CornerDrawFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftLeanFactor", fallback: 0.07, default: 0.07, scale: 1, kind: "float" }),
  Object.freeze({ name: "SteerLeanFactor", fallback: 0.01, default: 0.01, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftMaxGauge", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "NormalBoosterTime", fallback: 3000, default: 3000, scale: 1, kind: "float" }),
  Object.freeze({ name: "ItemBoosterTime", fallback: 3000, default: 3000, scale: 1, kind: "float" }),
  Object.freeze({ name: "TeamBoosterTime", fallback: 4500, default: 4500, scale: 1, kind: "float" }),
  Object.freeze({ name: "AnimalBoosterTime", fallback: 4000, default: 4000, scale: 1, kind: "float" }),
  Object.freeze({ name: "SuperBoosterTime", fallback: 3500, default: 3500, scale: 1, kind: "float" }),
  Object.freeze({ name: "TransAccelFactor", fallback: 0, default: 1.5, scale: 1, kind: "float" }),
  Object.freeze({ name: "BoostAccelFactor", fallback: 0, default: 1.5, scale: 1, kind: "float" }),
  Object.freeze({ name: "StartBoosterTimeItem", fallback: 0, default: 1000, scale: 1, kind: "float" }),
  Object.freeze({ name: "StartBoosterTimeSpeed", fallback: 0, default: 1000, scale: 1, kind: "float" }),
  Object.freeze({ name: "StartForwardAccelFactorItem", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "StartForwardAccelFactorSpeed", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "DriftGaguePreservePercent", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "UseExtendedAfterBooster", fallback: 0, default: 0, scale: 1, kind: "bool" }),
  Object.freeze({ name: "BoostAccelFactorOnlyItem", fallback: 0, default: 1.5, scale: 1, kind: "float" }),
  Object.freeze({ name: "antiCollideBalance", fallback: 0, default: 1, scale: 1, kind: "float" }),
  Object.freeze({ name: "dualBoosterSetAuto", fallback: 0, default: 0, scale: 1, kind: "bool" }),
  Object.freeze({ name: "dualBoosterTickMin", fallback: 0, default: 40, scale: 1, kind: "int" }),
  Object.freeze({ name: "dualBoosterTickMax", fallback: 0, default: 60, scale: 1, kind: "int" }),
  Object.freeze({ name: "dualMulAccelFactor", fallback: 0, default: 1.1, scale: 1, kind: "float" }),
  Object.freeze({ name: "dualTransLowSpeed", fallback: 0, default: 100, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeInstAccelGaugeByBoost", fallback: 0, default: 0.02, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeInstAccelGaugeByGrip", fallback: 0, default: 0.02, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeInstAccelGaugeByWall", fallback: 0, default: 0.2, scale: 1, kind: "float" }),
  Object.freeze({ name: "instAccelFactor", fallback: 0, default: 1.25, scale: 1, kind: "float" }),
  Object.freeze({ name: "instAccelGaugeCooldownTime", fallback: 0, default: 0, scale: 1000, kind: "int" }),
  Object.freeze({ name: "instAccelGaugeLength", fallback: 0, default: 0, scale: 1000, kind: "float" }),
  Object.freeze({ name: "instAccelGaugeMinUsable", fallback: 0, default: 0, scale: 1000, kind: "float", scaleByLength: true }),
  Object.freeze({ name: "instAccelGaugeMinVelBound", fallback: 0, default: 200, scale: 1, kind: "float" }),
  Object.freeze({ name: "instAccelGaugeMinVelLoss", fallback: 0, default: 50, scale: 1, kind: "float" }),
  Object.freeze({ name: "useExtendedAfterBoosterMore", fallback: 0, default: 0, scale: 1, kind: "bool" }),
  Object.freeze({ name: "wallCollGaugeCooldownTime", fallback: 0, default: 0, scale: 1000, kind: "int" }),
  Object.freeze({ name: "wallCollGaugeMaxVelLoss", fallback: 0, default: 200, scale: 1, kind: "float" }),
  Object.freeze({ name: "wallCollGaugeMinVelBound", fallback: 0, default: 200, scale: 1, kind: "float" }),
  Object.freeze({ name: "wallCollGaugeMinVelLoss", fallback: 0, default: 50, scale: 1, kind: "float" }),
  Object.freeze({ name: "defaultExceedType", fallback: 0, default: 0, scale: 1, kind: "int" }),
  Object.freeze({ name: "defaultEngineType", fallback: 0, default: 0, scale: 1, kind: "byte" }),
  Object.freeze({ name: "defaultHandleType", fallback: 0, default: 0, scale: 1, kind: "byte" }),
  Object.freeze({ name: "defaultWheelType", fallback: 0, default: 0, scale: 1, kind: "byte" }),
  Object.freeze({ name: "defaultBoosterType", fallback: 0, default: 0, scale: 1, kind: "byte" }),
  Object.freeze({ name: "chargeInstAccelGaugeByWallAdded", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeInstAccelGaugeByBoostAdded", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargerSystemboosterUseCount", fallback: 0, default: 0, scale: 1, kind: "int" }),
  Object.freeze({ name: "chargerSystemUseTime", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeBoostBySpeedAdded", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "driftGaugeFactor", fallback: 0, default: 0, scale: 1, kind: "float" }),
  Object.freeze({ name: "chargeAntiCollideBalance", fallback: 0, default: 1, scale: 1, kind: "float" }),
]);

/**
 * 21-field Gen-12 Exceed / Charger profile overrides keyed by `defaultExceedType`.
 * Unknown positive types fall back to `GEN12_EXCEED_DEFAULT_PROFILE`.
 */
export const GEN12_EXCEED_PROFILES = Object.freeze({
  1: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.016,
    chargeInstAccelGaugeByGrip: 0.06,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.3,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 1000,
    instAccelGaugeMinUsable: 300,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 1,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 160,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0,
    chargeInstAccelGaugeByBoostAdded: 0,
    chargerSystemboosterUseCount: 0,
    chargerSystemUseTime: 0,
    chargeBoostBySpeedAdded: 0,
    driftGaugeFactor: 0,
    chargeAntiCollideBalance: 0,
  }),
  2: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.29,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 1040,
    instAccelGaugeMinUsable: 208,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 4,
    chargerSystemUseTime: 3000,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  3: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.19,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 2000,
    instAccelGaugeMinUsable: 400,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 5,
    chargerSystemUseTime: 3750,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  4: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.16,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 2500,
    instAccelGaugeMinUsable: 500,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 6,
    chargerSystemUseTime: 4500,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  5: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.016,
    chargeInstAccelGaugeByGrip: 0.06,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.3,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 1000,
    instAccelGaugeMinUsable: 300,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0,
    chargeInstAccelGaugeByBoostAdded: 0,
    chargerSystemboosterUseCount: 0,
    chargerSystemUseTime: 0,
    chargeBoostBySpeedAdded: 0,
    driftGaugeFactor: 0,
    chargeAntiCollideBalance: 0,
  }),
  6: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.017,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.16,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 3000,
    instAccelGaugeMinUsable: 600,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.02,
    chargerSystemboosterUseCount: 6,
    chargerSystemUseTime: 4500,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  7: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.16,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 2500,
    instAccelGaugeMinUsable: 500,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.1,
    chargeInstAccelGaugeByBoostAdded: 0.04,
    chargerSystemboosterUseCount: 5,
    chargerSystemUseTime: 4750,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  8: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.32,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 1040,
    instAccelGaugeMinUsable: 260,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 4,
    chargerSystemUseTime: 2700,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  9: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.18,
    instAccelFactor: 1.19,
    instAccelGaugeCooldownTime: 2100,
    instAccelGaugeLength: 2000,
    instAccelGaugeMinUsable: 400,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.11,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 5,
    chargerSystemUseTime: 3750,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.6,
  }),
  10: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.03,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.1425,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 2000,
    instAccelGaugeMinUsable: 400,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 5,
    chargerSystemUseTime: 3750,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  11: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.02,
    chargeInstAccelGaugeByGrip: 0.07,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.16,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 3000,
    instAccelGaugeMinUsable: 600,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 6,
    chargerSystemUseTime: 4500,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  99: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.024,
    chargeInstAccelGaugeByGrip: 0.06,
    chargeInstAccelGaugeByWall: 0.15,
    instAccelFactor: 1.19,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 2400,
    instAccelGaugeMinUsable: 400,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 200,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 4,
    chargerSystemUseTime: 3000,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
  100: Object.freeze({
    chargeInstAccelGaugeByBoost: 0.03,
    chargeInstAccelGaugeByGrip: 0.06,
    chargeInstAccelGaugeByWall: 0.1,
    instAccelFactor: 1.18,
    instAccelGaugeCooldownTime: 3000,
    instAccelGaugeLength: 1500,
    instAccelGaugeMinUsable: 180,
    instAccelGaugeMinVelBound: 0,
    instAccelGaugeMinVelLoss: 50,
    useExtendedAfterBoosterMore: 0,
    wallCollGaugeCooldownTime: 3000,
    wallCollGaugeMaxVelLoss: 200,
    wallCollGaugeMinVelBound: 210,
    wallCollGaugeMinVelLoss: 50,
    chargeInstAccelGaugeByWallAdded: 0.09,
    chargeInstAccelGaugeByBoostAdded: 0.03,
    chargerSystemboosterUseCount: 4,
    chargerSystemUseTime: 3000,
    chargeBoostBySpeedAdded: 350,
    driftGaugeFactor: 2,
    chargeAntiCollideBalance: 0.8,
  }),
});

export const GEN12_EXCEED_DEFAULT_PROFILE = Object.freeze({
  chargeInstAccelGaugeByBoost: 0.02,
  chargeInstAccelGaugeByGrip: 0.06,
  chargeInstAccelGaugeByWall: 0.15,
  instAccelFactor: 1.11,
  instAccelGaugeCooldownTime: 3000,
  instAccelGaugeLength: 2500,
  instAccelGaugeMinUsable: 750,
  instAccelGaugeMinVelBound: 0,
  instAccelGaugeMinVelLoss: 50,
  useExtendedAfterBoosterMore: 0,
  wallCollGaugeCooldownTime: 3000,
  wallCollGaugeMaxVelLoss: 200,
  wallCollGaugeMinVelBound: 200,
  wallCollGaugeMinVelLoss: 50,
  chargeInstAccelGaugeByWallAdded: 0,
  chargeInstAccelGaugeByBoostAdded: 0,
  chargerSystemboosterUseCount: 0,
  chargerSystemUseTime: 0,
  chargeBoostBySpeedAdded: 0,
  driftGaugeFactor: 0,
  chargeAntiCollideBalance: 1,
});

// ---------------------------------------------------------------------------
// Internal Utilities
// ---------------------------------------------------------------------------

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeZero(v) {
  return Object.is(v, -0) ? 0 : v;
}

function round6(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new TypeError(`Non-finite numeric value: ${String(v)}`);
  }
  return normalizeZero(Math.round(n * 1e6) / 1e6);
}

function toBuffer(rawBuf) {
  if (Buffer.isBuffer(rawBuf)) return rawBuf;
  if (ArrayBuffer.isView(rawBuf)) {
    return Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  }
  if (rawBuf instanceof ArrayBuffer) {
    return Buffer.from(rawBuf);
  }
  return null;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function decodeParamText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2);
    return body.subarray(0, body.length & ~1).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length & ~1;
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  let nulCount = 0;
  const sampleLen = Math.min(64, buf.length);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) nulCount += 1;
  }
  if (nulCount > 8) {
    return buf.subarray(0, buf.length & ~1).toString("utf16le");
  }
  return buf.toString("utf8");
}

function looksLikeTextXml(buf) {
  if (buf.length === 0) return false;
  if (
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) ||
    (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) ||
    (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
  ) {
    return true;
  }
  const head = decodeParamText(buf.subarray(0, Math.min(buf.length, 512))).replace(/\0/g, "");
  return /<\?xml\b|<BodyParam\b/i.test(head);
}

function looksLikeBinaryBml(buf) {
  if (buf.length < 16) return false;
  const nameLen = buf.readUInt32LE(0);
  if (nameLen < 1 || nameLen > 256) return false;
  if (4 + nameLen * 2 + 12 > buf.length) return false;
  const name = buf.subarray(4, 4 + nameLen * 2).toString("utf16le");
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function paramKindForName(fileName) {
  return /\.(bml|eml)$/i.test(String(fileName || "")) ? "bml" : "xml";
}

function parseOptionalFiniteNumber(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (text === "") return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

// ---------------------------------------------------------------------------
// 1. Discovery
// ---------------------------------------------------------------------------

/**
 * Normalize a raw kart directory or file stem into a lowercase filesystem-safe ID.
 * Preserves clean `[a-z0-9_.-]+` identifiers as-is; sanitizes whitespace/special
 * characters to `_`; rejects empty strings and path-traversal segments.
 */
export function normalizeKartId(rawName) {
  const lowered = String(rawName || "").trim().toLowerCase();
  if (
    !lowered ||
    lowered === "." ||
    lowered === ".." ||
    lowered.includes("/") ||
    lowered.includes("\\") ||
    lowered.includes("\0")
  ) {
    return "";
  }
  const clean = /^[a-z0-9_.-]+$/.test(lowered)
    ? lowered
    : lowered.replace(/[^a-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!clean || clean === "." || clean === "..") {
    return "";
  }
  return clean;
}

function inspectUnpackedKartDir(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const filesByLower = new Map();
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    let isFile = ent.isFile();
    if (!isFile && ent.isSymbolicLink()) {
      const st = safeStat(full);
      isFile = Boolean(st && st.isFile());
    }
    if (!isFile) continue;
    const lower = ent.name.toLowerCase();
    if (!filesByLower.has(lower)) {
      filesByLower.set(lower, ent.name);
    }
  }

  const paramCandidates = [];
  for (const candidate of PARAM_FILE_PRIORITY) {
    const actual = filesByLower.get(candidate);
    if (!actual) continue;
    const fullPath = path.join(dirPath, actual);
    const st = safeStat(fullPath);
    if (!st || st.size <= 0) continue;
    paramCandidates.push({
      filePath: fullPath,
      paramKind: paramKindForName(actual),
    });
  }

  if (paramCandidates.length === 0) return null;

  const modelActual = filesByLower.get("model.1s");
  const modelFile = modelActual ? path.join(dirPath, modelActual) : null;
  const primary = paramCandidates[0];

  return {
    kind: "unpacked",
    dirPath,
    paramFile: primary.filePath,
    paramKind: primary.paramKind,
    modelFile,
    paramCandidates,
  };
}

function discoverInternal(inDir) {
  const resolvedIn = path.resolve(inDir);
  const rootStat = safeStat(resolvedIn);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Input directory does not exist: ${resolvedIn}`);
  }

  const found = new Map();
  const skippedDirs = [];

  function register(kartId, entry) {
    if (!kartId || found.has(kartId)) return;
    found.set(kartId, entry);
  }

  function scanContainer(containerPath) {
    let entries;
    try {
      entries = fs.readdirSync(containerPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));

    // Pass 1: raw unpacked kart subdirectories `<container>/<origName>/`
    for (const ent of entries) {
      const full = path.join(containerPath, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        const st = safeStat(full);
        isDir = Boolean(st && st.isDirectory());
      }
      if (!isDir) continue;

      const info = inspectUnpackedKartDir(full);
      if (!info) {
        skippedDirs.push({
          kartId: normalizeKartId(ent.name) || ent.name.toLowerCase(),
          sourcePath: full,
          reason: "no recognized parameter file",
        });
        continue;
      }
      const kartId = normalizeKartId(ent.name);
      if (!kartId) {
        skippedDirs.push({
          kartId: ent.name,
          sourcePath: full,
          reason: "invalid kart directory name",
        });
        continue;
      }
      register(kartId, {
        kind: "unpacked",
        dirPath: info.dirPath,
        paramFile: info.paramFile,
        paramKind: info.paramKind,
        modelFile: info.modelFile,
      });
    }

    // Pass 2: pre-converted JSON files `<container>/<id>.json`
    for (const ent of entries) {
      const full = path.join(containerPath, ent.name);
      let isFile = ent.isFile();
      if (!isFile && ent.isSymbolicLink()) {
        const st = safeStat(full);
        isFile = Boolean(st && st.isFile());
      }
      if (!isFile) continue;
      if (!ent.name.toLowerCase().endsWith(".json")) continue;
      if (SKIPPED_JSON_FILENAMES.has(ent.name.toLowerCase())) continue;

      const stem = ent.name.slice(0, -".json".length);
      const kartId = normalizeKartId(stem);
      if (!kartId) continue;
      register(kartId, {
        kind: "json",
        filePath: full,
      });
    }
  }

  // Case 0: single-kart direct directory `<inDir>/param*.{xml,kml,bml,eml}`
  const direct = inspectUnpackedKartDir(resolvedIn);
  if (direct) {
    const baseName = path.basename(resolvedIn).replace(/^kart_/i, "");
    const kartId = normalizeKartId(baseName);
    if (kartId) {
      register(kartId, {
        kind: "unpacked",
        dirPath: direct.dirPath,
        paramFile: direct.paramFile,
        paramKind: direct.paramKind,
        modelFile: direct.modelFile,
      });
    }
  }

  // Case 1: container subdirectories `<root>/kart_/`, `<root>/kart/`, `<root>/karts/`
  // across flat, nested wrapper (`Data/`, `extracted/`), and per-archive split layouts.
  let sawContainer = false;
  const searchRoots = collectUnpackedSearchRoots(resolvedIn);
  for (const rootDir of searchRoots) {
    for (const containerName of KART_CONTAINER_NAMES) {
      const containerPath = path.join(rootDir, containerName);
      const st = safeStat(containerPath);
      if (st && st.isDirectory()) {
        sawContainer = true;
        scanContainer(containerPath);
      }
    }
  }

  // Case 2: direct kart subdirectories inside `<inDir>` (e.g. caller passed `.../kart_` directly)
  if (!sawContainer) {
    let topEntries = [];
    try {
      topEntries = fs.readdirSync(resolvedIn, { withFileTypes: true });
    } catch {
      topEntries = [];
    }
    topEntries.sort((a, b) => compareAscii(a.name, b.name));
    const directCandidates = [];
    const directMissing = [];
    for (const ent of topEntries) {
      if (KART_CONTAINER_SET.has(ent.name.toLowerCase())) continue;
      const full = path.join(resolvedIn, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        const st = safeStat(full);
        isDir = Boolean(st && st.isDirectory());
      }
      if (!isDir) continue;
      const info = inspectUnpackedKartDir(full);
      if (info) {
        directCandidates.push({ name: ent.name, info });
      } else {
        directMissing.push({
          kartId: normalizeKartId(ent.name.replace(/^kart_/i, "")) || ent.name.toLowerCase(),
          sourcePath: full,
          reason: "no recognized parameter file",
        });
      }
    }
    if (directCandidates.length > 0) {
      for (const item of directCandidates) {
        const stripped = item.name.replace(/^kart_/i, "");
        const kartId = normalizeKartId(stripped);
        if (!kartId) {
          skippedDirs.push({
            kartId: item.name,
            sourcePath: item.info.dirPath,
            reason: "invalid kart directory name",
          });
          continue;
        }
        register(kartId, {
          kind: "unpacked",
          dirPath: item.info.dirPath,
          paramFile: item.info.paramFile,
          paramKind: item.info.paramKind,
          modelFile: item.info.modelFile,
        });
      }
      for (const m of directMissing) {
        skippedDirs.push(m);
      }
    }
  }

  return { found, skippedDirs };
}

/**
 * Discover unpacked kart directories and pre-converted kart JSONs under `inDir`.
 *
 * Returns a `Map<kartId, Entry>` where each entry is either:
 *   - `{ kind: "unpacked", dirPath, paramFile, paramKind, modelFile }`
 *   - `{ kind: "json", filePath }`
 */
export function discoverUnpackedKarts(inDir) {
  return discoverInternal(inDir).found;
}

// ---------------------------------------------------------------------------
// 2. Parameter & Model Collision Bounds Parsers
// ---------------------------------------------------------------------------

/**
 * Parse `<BodyParam ...>` attributes from an XML/KML parameter buffer.
 * Supports UTF-16LE/BE BOM, UTF-8 BOM, NUL-byte UTF-16LE heuristic, and strips
 * embedded NULs and XML comments before matching the `<BodyParam>` start tag.
 */
export function parseXmlBodyParam(rawBuf) {
  let text;
  if (typeof rawBuf === "string") {
    text = rawBuf;
  } else {
    const buf = toBuffer(rawBuf);
    if (!buf || buf.byteLength === 0) {
      throw new Error("parseXmlBodyParam requires a non-empty buffer or string");
    }
    text = decodeParamText(buf);
  }

  const cleaned = text.replace(/\0/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const match = cleaned.match(/<BodyParam\b([\s\S]*?)>/i);
  if (!match) {
    throw new Error("Missing <BodyParam> start tag in XML parameter data");
  }

  const tagBody = match[1];
  const attrs = {};
  const attrRx = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])([^'"]*)\2/g;
  let m;
  while ((m = attrRx.exec(tagBody)) !== null) {
    attrs[m[1]] = m[3];
  }
  return attrs;
}

/**
 * Parse `BodyParam` attributes from a little-endian binary XML tree (`.bml`/`.eml`).
 *
 * Binary node layout:
 *   `u32 nameLen`, `utf16le[nameLen]`, `u32 reserved`,
 *   `u32 attrCnt`, `attrCnt * (wstr key, wstr val)`,
 *   `u32 childCnt`, `childCnt * node`
 */
export function parseBmlBodyParam(rawBuf) {
  const buf = toBuffer(rawBuf);
  if (!buf || buf.byteLength < 16) {
    throw new Error("parseBmlBodyParam requires a binary buffer of at least 16 bytes");
  }

  const len = buf.byteLength;
  let offset = 0;

  function ensure(bytesNeeded) {
    if (offset + bytesNeeded > len) {
      throw new Error(`Truncated binary parameter data at byte ${offset} (need ${bytesNeeded}, len ${len})`);
    }
  }

  function readU32() {
    ensure(4);
    const val = buf.readUInt32LE(offset);
    offset += 4;
    return val;
  }

  function readWstr() {
    const charCount = readU32();
    if (charCount > MAX_BML_STRING_LEN) {
      throw new Error(`Implausible binary string length ${charCount} at byte ${offset - 4}`);
    }
    const byteCount = charCount * 2;
    ensure(byteCount);
    const str = buf.subarray(offset, offset + byteCount).toString("utf16le");
    offset += byteCount;
    return str;
  }

  function readNode(depth) {
    if (depth > MAX_BML_DEPTH) {
      throw new Error(`Binary parameter tree exceeded maximum depth ${MAX_BML_DEPTH}`);
    }
    const name = readWstr();
    readU32(); // reserved
    const attrCount = readU32();
    if (attrCount > MAX_BML_ATTR_COUNT) {
      throw new Error(`Implausible attribute count ${attrCount} on node "${name}"`);
    }
    const attrs = {};
    for (let i = 0; i < attrCount; i += 1) {
      const key = readWstr();
      const val = readWstr();
      attrs[key] = val;
    }
    const childCount = readU32();
    if (childCount > MAX_BML_CHILD_COUNT) {
      throw new Error(`Implausible child count ${childCount} on node "${name}"`);
    }
    const children = new Array(childCount);
    for (let i = 0; i < childCount; i += 1) {
      children[i] = readNode(depth + 1);
    }
    return { name, attrs, children };
  }

  const roots = [];
  while (offset < len) {
    const remaining = len - offset;
    if (remaining < 4) {
      let allZero = true;
      for (let i = offset; i < len; i += 1) {
        if (buf[i] !== 0) {
          allZero = false;
          break;
        }
      }
      if (allZero) break;
    }
    roots.push(readNode(0));
  }

  // Prefer exact top-level BodyParam, then case-insensitive top-level, then nested child
  for (const r of roots) {
    if (r.name === "BodyParam") return r.attrs;
  }
  for (const r of roots) {
    if (r.name.toLowerCase() === "bodyparam") return r.attrs;
  }

  const stack = [...roots];
  while (stack.length > 0) {
    const cur = stack.shift();
    for (const ch of cur.children) {
      if (ch.name.toLowerCase() === "bodyparam") return ch.attrs;
      stack.push(ch);
    }
  }

  throw new Error("Missing BodyParam node in binary parameter data");
}

/**
 * Auto-detect XML/KML vs binary BML/EML parameter payload by content sniffing
 * and filename extension, returning the parsed `BodyParam` attribute map.
 */
export function parseKartParamBuffer(rawBuf, fileName = "") {
  const buf = toBuffer(rawBuf);
  if (!buf || buf.byteLength === 0) {
    throw new Error(`Empty parameter buffer${fileName ? ` (${fileName})` : ""}`);
  }

  const textHint = looksLikeTextXml(buf);
  const binaryHint = looksLikeBinaryBml(buf);
  const bmlExt = /\.(bml|eml)$/i.test(String(fileName || ""));

  const tryBmlFirst = (binaryHint && !textHint) || (!textHint && !binaryHint && bmlExt);

  if (tryBmlFirst) {
    try {
      return parseBmlBodyParam(buf);
    } catch (bmlErr) {
      try {
        return parseXmlBodyParam(buf);
      } catch {
        throw bmlErr;
      }
    }
  }

  try {
    return parseXmlBodyParam(buf);
  } catch (xmlErr) {
    try {
      return parseBmlBodyParam(buf);
    } catch {
      throw xmlErr;
    }
  }
}

/**
 * Extract strict IEEE-754 float32 collision half-extents `{ halfWidth, halfLength }`
 * from an unpacked binary `model.1s` buffer.
 *
 * Returns `null` gracefully (never throws) if the buffer is missing, truncated,
 * uses an unrecognized header, or lacks a validated trailer bounding box.
 */
export function parseModelCollisionBounds(rawBuf) {
  const buf = toBuffer(rawBuf);
  if (!buf || buf.byteLength < 44) return null;

  if (
    buf[0] !== MODEL_HEADER_B0 ||
    buf[1] !== MODEL_HEADER_B1 ||
    buf[2] !== MODEL_HEADER_B2 ||
    buf[3] !== MODEL_HEADER_B3
  ) {
    return null;
  }

  const bboxStart = buf.byteLength - 40;
  const bboxEnd = buf.byteLength - 16;
  const bboxSlice = buf.subarray(bboxStart, bboxEnd);

  const minX = buf.readFloatLE(bboxStart);
  const minY = buf.readFloatLE(bboxStart + 4);
  const minZ = buf.readFloatLE(bboxStart + 8);
  const maxX = buf.readFloatLE(bboxStart + 12);
  const maxY = buf.readFloatLE(bboxStart + 16);
  const maxZ = buf.readFloatLE(bboxStart + 20);

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY) ||
    !Number.isFinite(maxZ)
  ) {
    return null;
  }

  if (!(minX < maxX && minY < maxY && minZ <= maxZ)) {
    return null;
  }

  if (buf.subarray(0, bboxStart).indexOf(bboxSlice) < 0) {
    return null;
  }

  const rawHalfWidth = f32(f32(maxX - minX) * HALF_F32);
  const halfWidth = rawHalfWidth < MAX_HALF_WIDTH_F32 ? rawHalfWidth : MAX_HALF_WIDTH_F32;
  const halfLength = f32(f32(maxY - minY) * HALF_F32);

  if (!Number.isFinite(halfWidth) || !Number.isFinite(halfLength) || halfWidth <= 0 || halfLength <= 0) {
    return null;
  }

  return {
    halfWidth: normalizeZero(halfWidth),
    halfLength: normalizeZero(halfLength),
  };
}

// ---------------------------------------------------------------------------
// 3. Physics Synthesis
// ---------------------------------------------------------------------------

/**
 * Compute the integer Gen-12 part curve value for a given part tier index:
 *   - index 1 -> 201
 *   - +23 per decade of 10
 *   - intra-decade step increments: 2, 2, 3, 3, 3, 4, 4, 4, 5
 */
export function getGen12PartValue(input) {
  const n = Math.trunc(Number(input) || 0);
  const decade = Math.trunc((n - 1) / 10);
  const step = (n - 1) % 10;
  let value = 201 + decade * 23;
  for (let i = 1; i <= step; i += 1) {
    if (i <= 2) value += 2;
    else if (i <= 5) value += 3;
    else if (i <= 8) value += 4;
    else if (i === 9) value += 5;
  }
  return value;
}

function coerceBodyParamAttr(attrs, descriptor) {
  const raw = attrs[descriptor.name];
  if (descriptor.kind === "bool") {
    if (raw === undefined || raw === null) return descriptor.default;
    const lowered = String(raw).trim().toLowerCase();
    if (lowered === "true") return 1;
    if (lowered === "false") return 0;
    return descriptor.default;
  }

  const num = parseOptionalFiniteNumber(raw);
  if (num === null) return descriptor.default;

  let scale = descriptor.scale;
  if (descriptor.scaleByLength) {
    const lenNum = parseOptionalFiniteNumber(attrs.instAccelGaugeLength);
    scale = descriptor.scale * (lenNum !== null ? lenNum : 0);
  }

  let value = num * scale + descriptor.fallback;
  if (descriptor.kind === "int") {
    value = Math.trunc(value);
  } else if (descriptor.kind === "byte") {
    value = Math.trunc(value) & 0xff;
  }
  return normalizeZero(value);
}

/**
 * Synthesize a canonical physics-only kart JSON object from parsed `BodyParam`
 * attributes and optional collision bounds `{ halfWidth, halfLength }`.
 */
export function buildPhysicsKartFromAttrs(attrs, geometry = null) {
  if (!isPlainObject(attrs)) {
    throw new TypeError("buildPhysicsKartFromAttrs requires a plain attrs object");
  }

  const ks = {};
  for (const descriptor of BODY_PARAM_SCHEMA) {
    ks[descriptor.name] = coerceBodyParamAttr(attrs, descriptor);
  }
  // When TransAccelFactor is omitted from BodyParam and UseTransformBooster is
  // enabled, the transform default is 1.75 for motorcycles and 1.8 for cars
  // (rather than the non-transform baseline 1.5).
  if (
    parseOptionalFiniteNumber(attrs.TransAccelFactor) === null &&
    ks.UseTransformBooster === 1
  ) {
    ks.TransAccelFactor = ks.motorcycleType === 1 ? 1.75 : 1.8;
  }

  const isGen12 = ks.defaultExceedType > 0;
  let v2TransAccel = 0;
  let v2SteerConstraint = 0;
  let v2DriftEscape = 0;
  let v2NormalBooster = 0;

  if (isGen12) {
    const profile =
      Object.prototype.hasOwnProperty.call(GEN12_EXCEED_PROFILES, ks.defaultExceedType)
        ? GEN12_EXCEED_PROFILES[ks.defaultExceedType]
        : GEN12_EXCEED_DEFAULT_PROFILE;
    Object.assign(ks, profile);

    v2TransAccel = f32((getGen12PartValue(ks.defaultEngineType) - 800) / 25000 + 0.4765);
    v2SteerConstraint = f32((getGen12PartValue(ks.defaultHandleType) - 800) / 250 + 2.7);
    v2DriftEscape = f32(getGen12PartValue(ks.defaultWheelType) * 2);
    v2NormalBooster = f32(getGen12PartValue(ks.defaultBoosterType) - 260);
  }

  const base = DEFAULT_SPEED_BASE;

  const core = {
    mass: round6(base.Mass + ks.Mass),
    air: round6(base.AirFriction + ks.AirFriction),
    drag: round6(base.DragFactor + ks.DragFactor),
    forward: round6(base.ForwardAccelForce + ks.ForwardAccelForce),
    backward: round6(base.BackwardAccelForce + ks.BackwardAccelForce),
    grip: round6(base.GripBrakeForce + ks.GripBrakeForce),
    slip: round6(base.SlipBrakeForce + ks.SlipBrakeForce),
    maxSteer: round6(base.MaxSteerAngle + ks.MaxSteerAngle),
    steerConstraint: isGen12
      ? normalizeZero(f32(f32(f32(base.SteerConstraint) + f32(ks.SteerConstraint)) + v2SteerConstraint))
      : round6(base.SteerConstraint + ks.SteerConstraint),
    frontGrip: round6(base.FrontGripFactor + ks.FrontGripFactor),
    rearGrip: round6(base.RearGripFactor + ks.RearGripFactor),
    driftTrigger: round6(base.DriftTriggerFactor + ks.DriftTriggerFactor),
    driftTriggerTime: round6(base.DriftTriggerTime + ks.DriftTriggerTime),
    driftSlip: round6(base.DriftSlipFactor + ks.DriftSlipFactor),
    driftEscape: isGen12
      ? normalizeZero(f32(f32(f32(base.DriftEscapeForce) + f32(ks.DriftEscapeForce)) + v2DriftEscape))
      : round6(base.DriftEscapeForce + ks.DriftEscapeForce),
    cornerDraw: round6(base.CornerDrawFactor + ks.CornerDrawFactor),
    driftLean: round6(ks.DriftLeanFactor),
    steerLean: round6(base.SteerLeanFactor + ks.SteerLeanFactor),
  };

  const rawStartMul = parseOptionalFiniteNumber(attrs.StartForwardAccelFactorSpeed);
  const startMul = rawStartMul !== null ? round6(rawStartMul) : 1;

  const rawAutoChargeKmh = parseOptionalFiniteNumber(attrs.autoChargeLowSpeed);
  const autoChargeLowSpeedKmh = rawAutoChargeKmh !== null ? round6(rawAutoChargeKmh) : 999999;
  const autoChargeLowSpeed = round6((rawAutoChargeKmh !== null ? rawAutoChargeKmh : 999999) / 3.6);

  const rawTransformTime = parseOptionalFiniteNumber(attrs.TransformTime);
  const transformTimeMs = rawTransformTime !== null ? round6(rawTransformTime) : 0;

  const dualTransLowSpeedKmh = round6(ks.dualTransLowSpeed);
  const dualTransLowSpeed = round6(ks.dualTransLowSpeed / 3.6);

  const rawAutoChargeFlag = attrs.isTransformAutoCharge;
  const isTransformAutoCharge =
    rawAutoChargeFlag === undefined || rawAutoChargeFlag === null
      ? true
      : String(rawAutoChargeFlag).trim().toLowerCase() !== "false";

  const engineSound =
    attrs.EngineSound !== undefined && attrs.EngineSound !== null
      ? String(attrs.EngineSound)
      : "";

  const runtime = {
    driftMaxGauge: round6(base.DriftMaxGauge + ks.DriftMaxGauge),
    normalBoosterTimeMs: isGen12
      ? normalizeZero(f32(f32(f32(base.NormalBoosterTime) + f32(ks.NormalBoosterTime)) + v2NormalBooster))
      : round6(ks.NormalBoosterTime),
    teamBoosterTimeMs: round6(ks.TeamBoosterTime),
    animalBoosterTimeMs: round6(ks.AnimalBoosterTime),
    boostAccelFactor: round6(base.BoostAccelFactor + ks.BoostAccelFactor),
    transAccelFactor: isGen12
      ? normalizeZero(f32(f32(f32(base.TransAccelFactor) + f32(ks.TransAccelFactor)) + v2TransAccel))
      : round6(base.TransAccelFactor + ks.TransAccelFactor),
    driftBoostMul: round6(ks.driftBoostMulAccelFactor),
    driftGaugeFactor: round6(ks.driftGaugeFactor),
    driftBoostTickMs: round6(ks.driftBoostTick),
    dualMul: round6(ks.dualMulAccelFactor),
    draftMul: round6(ks.draftMulAccelFactor),
    instMul: round6(ks.instAccelFactor),
    dualTickMin: round6(ks.dualBoosterTickMin),
    dualTickMax: round6(ks.dualBoosterTickMax),
    dualTransLowSpeed,
    dualTransLowSpeedKmh,
    startBoosterTimeMs: round6(ks.StartBoosterTimeSpeed),
    startMul,
    autoChargeLowSpeed,
    autoChargeLowSpeedKmh,
    transformTimeMs,
    chargeBoostBySpeed: round6(ks.chargeBoostBySpeed),
    draftTick: round6(ks.draftTick),
    chargeBoostBySpeedAdded: round6(ks.chargeBoostBySpeedAdded),
    chargeInstAccelGaugeByGrip: round6(ks.chargeInstAccelGaugeByGrip),
    chargeInstAccelGaugeByBoost: round6(ks.chargeInstAccelGaugeByBoost),
    chargeInstAccelGaugeByWall: round6(ks.chargeInstAccelGaugeByWall),
    instAccelGaugeLength: round6(ks.instAccelGaugeLength),
    instAccelGaugeCooldownTime: round6(ks.instAccelGaugeCooldownTime),
    instAccelGaugeMinUsable: round6(ks.instAccelGaugeMinUsable),
    instAccelGaugeMinVelBound: round6(ks.instAccelGaugeMinVelBound),
    instAccelGaugeMinVelLoss: round6(ks.instAccelGaugeMinVelLoss),
    chargeInstAccelGaugeByWallAdded: round6(ks.chargeInstAccelGaugeByWallAdded),
    chargeInstAccelGaugeByBoostAdded: round6(ks.chargeInstAccelGaugeByBoostAdded),
    gaugePreservePercent: round6(ks.DriftGaguePreservePercent),
    wallCollGaugeCooldownTime: round6(ks.wallCollGaugeCooldownTime),
    wallCollGaugeMaxVelLoss: round6(ks.wallCollGaugeMaxVelLoss),
    wallCollGaugeMinVelBound: round6(ks.wallCollGaugeMinVelBound),
    wallCollGaugeMinVelLoss: round6(ks.wallCollGaugeMinVelLoss),
    antiCollideBalance: round6(ks.antiCollideBalance),
    chargeAntiCollideBalance: round6(ks.chargeAntiCollideBalance),
    chargerSystemboosterUseCount: round6(ks.chargerSystemboosterUseCount),
    chargerSystemUseTime: round6(ks.chargerSystemUseTime),
    useTransformBooster: Boolean(ks.UseTransformBooster),
    useExtendedAfterBooster: Boolean(ks.UseExtendedAfterBooster),
    useExtendedAfterBoosterMore: Boolean(ks.useExtendedAfterBoosterMore),
    dualBoosterSetAuto: Boolean(ks.dualBoosterSetAuto),
    motorcycleType: String(attrs.motorcycleType || "").trim().toLowerCase() === "true" ? 1 : 0,
    isTransformAutoCharge,
    engineSound,
  };

  if (isGen12) {
    runtime.v2PartsApplied = true;
  }

  const out = {
    paramStatus: "oracle",
    speedSlotCapacity: Number(ks.SpeedSlotCapacity),
    core,
    runtime,
  };

  if (
    isPlainObject(geometry) &&
    typeof geometry.halfWidth === "number" &&
    Number.isFinite(geometry.halfWidth) &&
    geometry.halfWidth > 0 &&
    typeof geometry.halfLength === "number" &&
    Number.isFinite(geometry.halfLength) &&
    geometry.halfLength > 0
  ) {
    out.geometry = {
      halfWidth: normalizeZero(geometry.halfWidth),
      halfLength: normalizeZero(geometry.halfLength),
    };
  }

  return out;
}

// ---------------------------------------------------------------------------
// 4. Single-Kart & Batch Conversion
// ---------------------------------------------------------------------------

/**
 * Convert a single unpacked kart directory containing `param*.{xml,kml,bml,eml}`
 * and optional `model.1s` into a canonical physics-only kart object.
 */
export function convertUnpackedKartDir(dirPath, kartId = null, opts = {}) {
  const resolvedDir = path.resolve(dirPath);
  const st = safeStat(resolvedDir);
  if (!st || !st.isDirectory()) {
    throw new Error(`Kart directory does not exist: ${resolvedDir}`);
  }

  const resolvedId = kartId
    ? normalizeKartId(kartId)
    : normalizeKartId(path.basename(resolvedDir).replace(/^kart_/i, ""));
  if (!resolvedId) {
    throw new Error(`Unable to derive a valid kartId for directory: ${resolvedDir}`);
  }

  const info = inspectUnpackedKartDir(resolvedDir);
  if (!info) {
    throw new Error(`No recognized parameter file found in ${resolvedDir}`);
  }

  let attrs = null;
  let chosenCandidate = null;
  let firstError = null;
  for (const candidate of info.paramCandidates) {
    try {
      const rawBuf = fs.readFileSync(candidate.filePath);
      attrs = parseKartParamBuffer(rawBuf, path.basename(candidate.filePath));
      chosenCandidate = candidate;
      break;
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }

  if (!attrs || !chosenCandidate) {
    throw firstError || new Error(`Failed to parse parameter file in ${resolvedDir}`);
  }

  let geometry = null;
  if (info.modelFile) {
    try {
      const modelBuf = fs.readFileSync(info.modelFile);
      geometry = parseModelCollisionBounds(modelBuf);
    } catch {
      geometry = null;
    }
  }

  const rawKart = buildPhysicsKartFromAttrs(attrs, geometry);
  const boundsApplied =
    opts.applyCollisionBounds !== false
      ? applyOfficialKartCollisionBounds(resolvedId, rawKart, {
          hashManifest: opts.hashManifest || null,
        })
      : { kart: rawKart, overridden: false, changed: false, bounds: null };
  const kart = boundsApplied.kart;
  return {
    kartId: resolvedId,
    kart,
    paramFile: chosenCandidate.filePath,
    paramKind: chosenCandidate.paramKind,
    modelFile: info.modelFile,
    hasGeometry: Boolean(
      kart.geometry &&
        typeof kart.geometry.halfWidth === "number" &&
        typeof kart.geometry.halfLength === "number"
    ),
    serverCollisionBoundsApplied: boundsApplied.overridden,
    isGen12: kart.runtime.v2PartsApplied === true,
  };
}

function resolveSafeOutFile(baseDir, fileName) {
  const root = path.resolve(baseDir);
  const target = path.resolve(root, fileName);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refused unsafe output path: ${fileName}`);
  }
  return target;
}

/**
 * Batch-convert all unpacked karts (and pre-converted kart JSONs) discovered under
 * `inDir` into `outKartsDir/<kartId>.json`.
 *
 * Tolerant per-kart error isolation: unparseable karts are skipped with warnings
 * rather than aborting the batch.
 */
export function convertAllUnpackedKarts(inDir, outKartsDir, opts = {}) {
  if (!inDir) throw new Error("convertAllUnpackedKarts requires inDir");
  const shouldWrite = opts.write !== false && Boolean(outKartsDir);
  const resolvedIn = path.resolve(inDir);
  const resolvedOut = outKartsDir ? path.resolve(outKartsDir) : null;

  const filterSet =
    opts.kartsFilter && (Array.isArray(opts.kartsFilter) || opts.kartsFilter instanceof Set)
      ? new Set(
          Array.from(opts.kartsFilter)
            .map((id) => normalizeKartId(id))
            .filter(Boolean)
        )
      : null;
  const activeFilter = filterSet && filterSet.size > 0 ? filterSet : null;

  const requireGeometry = Boolean(opts.requireGeometry);
  const onWarning = typeof opts.onWarning === "function" ? opts.onWarning : null;

  const { found, skippedDirs } = discoverInternal(resolvedIn);

  const converted = [];
  const skipped = [];
  const warnings = [];
  let copiedFromJson = 0;
  let outDirCreated = false;

  function recordSkip(kartId, sourcePath, reason) {
    const entry = { kartId, sourcePath, reason };
    skipped.push(entry);
    const msg = `Skipped kart "${kartId}" (${sourcePath}): ${reason}`;
    warnings.push(msg);
    if (onWarning) onWarning(msg, entry);
  }

  for (const dirSkip of skippedDirs) {
    if (activeFilter && !activeFilter.has(dirSkip.kartId)) continue;
    recordSkip(dirSkip.kartId, dirSkip.sourcePath, dirSkip.reason);
  }

  const sortedIds = Array.from(found.keys()).sort(compareAscii);
  for (const kartId of sortedIds) {
    if (activeFilter && !activeFilter.has(kartId)) continue;
    const entry = found.get(kartId);

    try {
      if (entry.kind === "unpacked") {
        const res = convertUnpackedKartDir(entry.dirPath, kartId, {
          applyCollisionBounds: opts.applyCollisionBounds !== false,
          hashManifest: opts.hashManifest || null,
        });
        if (requireGeometry && !res.hasGeometry) {
          recordSkip(kartId, entry.dirPath, "missing valid model collision bounds");
          continue;
        }
        let outPath = null;
        if (shouldWrite && resolvedOut) {
          if (!outDirCreated) {
            fs.mkdirSync(resolvedOut, { recursive: true });
            outDirCreated = true;
          }
          outPath = resolveSafeOutFile(resolvedOut, `${kartId}.json`);
          fs.writeFileSync(outPath, JSON.stringify(res.kart, null, 2) + "\n", "utf8");
        }
        converted.push({
          kartId,
          sourceKind: "unpacked",
          paramFile: res.paramFile,
          paramKind: res.paramKind,
          hasGeometry: res.hasGeometry,
          serverCollisionBoundsApplied: res.serverCollisionBoundsApplied,
          isGen12: res.isGen12,
          outPath,
        });
      } else if (entry.kind === "json") {
        const rawText = fs.readFileSync(entry.filePath, "utf8");
        const parsedDoc = JSON.parse(rawText);
        if (!isPlainObject(parsedDoc) || !isPlainObject(parsedDoc.core) || !isPlainObject(parsedDoc.runtime)) {
          recordSkip(kartId, entry.filePath, "invalid pre-converted kart JSON (missing core/runtime)");
          continue;
        }
        const boundsApplied =
          opts.applyCollisionBounds !== false
            ? applyOfficialKartCollisionBounds(kartId, parsedDoc, {
                hashManifest: opts.hashManifest || null,
              })
            : { kart: parsedDoc, overridden: false, changed: false, bounds: null };
        const doc = boundsApplied.kart;
        const hasGeometry = Boolean(
          isPlainObject(doc.geometry) &&
            typeof doc.geometry.halfWidth === "number" &&
            Number.isFinite(doc.geometry.halfWidth) &&
            typeof doc.geometry.halfLength === "number" &&
            Number.isFinite(doc.geometry.halfLength)
        );
        if (requireGeometry && !hasGeometry) {
          recordSkip(kartId, entry.filePath, "missing valid geometry bounds");
          continue;
        }
        let outPath = null;
        if (shouldWrite && resolvedOut) {
          if (!outDirCreated) {
            fs.mkdirSync(resolvedOut, { recursive: true });
            outDirCreated = true;
          }
          outPath = resolveSafeOutFile(resolvedOut, `${kartId}.json`);
          if (boundsApplied.changed) {
            fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
          } else {
            fs.copyFileSync(entry.filePath, outPath);
          }
        }
        copiedFromJson += 1;
        converted.push({
          kartId,
          sourceKind: "json",
          filePath: entry.filePath,
          hasGeometry,
          serverCollisionBoundsApplied: boundsApplied.overridden,
          isGen12: doc.runtime.v2PartsApplied === true,
          outPath,
        });
      }
    } catch (err) {
      const sourcePath = entry.dirPath || entry.filePath || resolvedIn;
      const reason = err && err.message ? err.message : String(err);
      recordSkip(kartId, sourcePath, reason);
    }
  }

  return {
    ok: true,
    inDir: resolvedIn,
    outKartsDir: resolvedOut,
    kartsConverted: converted.length,
    kartsCopiedFromJson: copiedFromJson,
    kartsSkipped: skipped.length,
    karts: converted,
    skipped,
    warnings,
  };
}
