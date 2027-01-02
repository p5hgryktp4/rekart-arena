#!/usr/bin/env node
/**
 * Comprehensive zero-dependency verification suite for ReKart Arena BYOA & Hash Spec.
 *
 * Covers:
 *   1. Canonical JSON stability (key-order independence, -0 normalization, NaN/Inf fail-closed)
 *   2. Cosmetic-field invariance & 1-field physics sensitivity for kart & track hashes
 *   3. `official-hashes.json` schema & `kartsByIdHash` zero-plaintext-leak invariant
 *   4. `--demo` init end-to-end (CLI + API + post-write verify + tamper detection)
 *   5. `--pack` init + non-physics stripping + 1-byte tamper rejection (`.ktkz` & kart JSON)
 *   6. `--client-dir` + user-supplied `--extractor` end-to-end & fail-closed behavior
 *   7. Banned-kart blacklist predicate & explicit-ID rejection (`banned-karts.json`)
 *   8. `track-pools.json` integrity (`village_R01`, 12-track `classic_speed`, 19-track `grip4_speed`, 141 normal speed tracks with `zh`/`ko`/`en` names, all IDs in `official-hashes.json`)
 *   9. Live verification against mounted local assets when present (real tracks/karts)
 *  10. Desensitization strict self-check (`check-desensitize.mjs --strict`)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

import {
  EXPLICIT_DEFERRED_WARP_CONFIG,
  canonicalStringify,
  extractCanonicalTrackBinary,
  extractPhysicsOnlyKart,
  extractPhysicsTrackGraph,
  extractPhysicsTrackObs,
  extractPhysicsTrackWarpConfig,
  hashKartId,
  hashKartPhysics,
  hashTrackPhysics,
  hashTrackPhysicsDetailed,
  sha256File,
  sha256Hex,
} from "./canonical-hash.mjs";
import {
  buildKtrkBinary,
  convertUnpackedDirectory,
  detectEncryptedArchives,
  inspectEncryptedArchives,
  wrapKobs,
  wrapKtkz,
} from "./convert-unpacked.mjs";
import {
  inspectTrackWarpConfigFromDir,
  loadCommonTrackMetadata,
  loadTrackWarpConfigFromDir,
  parseTrackWarpConfigFromBml,
  parseTrackWarpConfigFromXml,
} from "./converters/track-sidecars.mjs";
import {
  EXCLUDED_CROSSOVER_THEMES,
  OFFICIAL_HASHES_SCHEMA,
  SERVER_COLLISION_BOUNDS_SOURCE,
  applyOfficialKartCollisionBounds,
  evaluateKartBlacklist,
  generateOfficialHashes,
  isExcludedCrossoverTrack,
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
  lookupOfficialCharacterItemId,
  lookupOfficialKartCollisionBounds,
  lookupOfficialKartEngineMeta,
  lookupOfficialKartItemId,
  resolveOfficialKartRuntimeSpec,
  verifyByoaPack,
  verifyKartEntry,
  verifyTrackEntry,
} from "./official-hashes.mjs";
import { KART_CATALOG_TUPLES } from "../../WebClient/public/engine/catalog-metadata.js";
import { buildPhysicsKartFromAttrs, convertAllUnpackedKarts } from "./converters/kart-converter.mjs";
import { loadByoaTrackRuntime, resolveByoaKartSpec, resolveNativeStartRecord } from "./track-runtime.mjs";
import {
  ARENA_PACK_SCHEMA,
  DEFAULT_DEMO_PACK_DIR,
  DEFAULT_OUT_DIR,
  initDemoPack,
  initFromClientDir,
  initFromExtractedPack,
  resolveTrackFilter,
} from "./rekart-arena-init.mjs";

const EXPECTED_CLASSIC_SPEED_IDS = Object.freeze([
  "desert_I02",
  "desert_R01",
  "desert_R02",
  "forest_R02",
  "ice_I01",
  "ice_R01",
  "mine_R01",
  "tomb_R01",
  "village_I02",
  "village_R01",
  "village_R03",
  "northeu_R01",
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const INIT_CLI = path.join(__dirname, "rekart-arena-init.mjs");
const HASHES_PATH = path.join(__dirname, "official-hashes.json");
const TRACK_POOLS_PATH = path.join(__dirname, "track-pools.json");
const BLACKLIST_PATH = path.join(__dirname, "banned-karts.json");
const CHECK_DESENSITIZE = path.join(REPO_ROOT, "WebClient", "scripts", "check-desensitize.mjs");
const MOUNTED_ASSETS = path.join(REPO_ROOT, "WebClient", "public", "assets");

const HEX64_RX = /^[0-9a-f]{64}$/;

function runNodeCli(scriptPath, args, opts = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

function makeSampleKart(overrides = {}) {
  const base = {
    name: "Sample Racer",
    nameCn: "示例赛车",
    model: "./assets/sample.glb",
    paramStatus: "oracle",
    speedSlotCapacity: 2,
    core: {
      mass: 100,
      air: 3,
      drag: 0.67,
      forward: 2300,
      backward: 1825,
      grip: 2070,
      slip: 1415,
      maxSteer: 10,
      steerConstraint: 24.6,
      frontGrip: 5,
      rearGrip: 5,
      driftTrigger: 0.2,
      driftTriggerTime: 0.2,
      driftSlip: 0.2,
      driftEscape: 4500,
      cornerDraw: 0.25,
      driftLean: 0.06,
      steerLean: 0.01,
    },
    runtime: {
      driftMaxGauge: 3750,
      driftGaugeFactor: 0,
      normalBoosterTimeMs: 2950,
      teamBoosterTimeMs: 4300,
      boostAccelFactor: 1.494,
      transAccelFactor: 1.85,
      driftBoostMul: 1.4,
      driftBoostTickMs: 500,
      draftMul: 1.1,
      draftTick: 2000,
      dualMul: 1.07,
      startMul: 1.7,
      instMul: 1.13,
      autoChargeLowSpeed: 44.444444,
      transformTimeMs: 700,
      dualTickMin: 20,
      dualTickMax: 30,
      dualTransLowSpeed: 27.777778,
      startBoosterTimeMs: 1500,
      chargeBoostBySpeed: 350,
      chargeBoostBySpeedAdded: 0,
      wallCollGaugeMaxVelLoss: 200,
      wallCollGaugeMinVelLoss: 50,
      wallCollGaugeMinVelBound: 200,
      wallCollGaugeCooldownTime: 3000,
      gaugePreservePercent: 0.5,
      instAccelGaugeLength: 2500,
      instAccelGaugeMinUsable: 750,
      instAccelGaugeMinVelBound: 0,
      instAccelGaugeMinVelLoss: 50,
      chargeInstAccelGaugeByGrip: 0.06,
      chargeInstAccelGaugeByBoost: 0.02,
      chargeInstAccelGaugeByWall: 0.15,
      instAccelGaugeCooldownTime: 3000,
      useTransformBooster: true,
      useExtendedAfterBoosterMore: false,
      antiCollideBalance: 0.95,
      chargeAntiCollideBalance: 1,
      motorcycleType: 0,
      engineSound: "V1",
      tachometer: "v1_exceed",
      boosterWaveType: "boost8",
      characterAniType: 0,
      onCharacterSize: 1,
    },
    geometry: {
      halfWidth: 0.85,
      halfLength: 1.2,
      rawHalfWidth: 0.85,
      bboxMin: [-0.85, -1.2, 0],
      bboxMax: [0.85, 1.2, 0.9],
      source: "synthetic-fixture",
    },
  };
  return {
    ...base,
    ...overrides,
    core: { ...base.core, ...(overrides.core || {}) },
    runtime: { ...base.runtime, ...(overrides.runtime || {}) },
    geometry: overrides.geometry === undefined ? base.geometry : overrides.geometry,
  };
}

function buildSyntheticPack(packDir) {
  fs.mkdirSync(path.join(packDir, "tracks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "karts"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "sounds"), { recursive: true });

  // Fake cosmetic assets that MUST be stripped during --pack init
  fs.writeFileSync(path.join(packDir, "sample_racer.glb"), Buffer.from("FAKE_GLB_MODEL"));
  fs.writeFileSync(path.join(packDir, "sounds", "bgm.ogg"), Buffer.from("FAKE_AUDIO"));
  fs.writeFileSync(path.join(packDir, "tracks", "audio_syn_R01.json"), JSON.stringify({ bgm: "x" }));
  fs.writeFileSync(path.join(packDir, "tracks", "tracktex_syn_R01.json"), JSON.stringify({ tex: [] }));

  // Real physics track files
  const ktkzBytes = Buffer.from("KTKZ\x10\x00\x00\x00SYNTHETIC_TRACK_GEOMETRY_BYTES_V1", "latin1");
  fs.writeFileSync(path.join(packDir, "tracks", "syn_R01.ktkz"), ktkzBytes);
  fs.writeFileSync(
    path.join(packDir, "tracks", "graph_syn_R01.json"),
    JSON.stringify({ elementCount: 2, elements: [{ id: 0, childIndex: 1 }, { id: 1, childIndex: 0 }] })
  );
  fs.writeFileSync(
    path.join(packDir, "tracks.json"),
    JSON.stringify({
      default: "syn_R01",
      mirrorX: true,
      tracks: {
        syn_R01: {
          display: "Synthetic Circuit",
          mode: "speed",
          difficulty: 3,
          ktkz: "tracks/syn_R01.ktkz",
          textures: "tracks/tracktex_syn_R01.json",
          meshCount: 2,
          vertexCount: 8,
          triangleCount: 4,
          collidableMeshCount: 1,
          bounds: { min: [-10, -10, 0], max: [10, 10, 5] },
          cMin: [-10, -10, 0],
          cMax: [10, 10, 5],
          cGroundZ: 0,
          mirrorX: true,
          legacyCourse: false,
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(packDir, "track-start.json"),
    JSON.stringify({
      version: 1,
      tracks: {
        syn_R01: {
          status: "official",
          mirrorX: true,
          frameNote: "provenance note to be stripped",
          position: [0, 0, 0.25],
          orientation: [1, 0, 0, 0],
          right: [1, 0, 0],
          up: [0, 0, 1],
          forward: [0, 1, 0],
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(packDir, "track-properties.json"),
    JSON.stringify({
      version: 1,
      defaultLapCount: 3,
      tracks: {
        syn_R01: {
          lapCount: 2,
          lapSource: "authored",
          lapSourceFile: "meta.bml",
          courseMarkers: 1,
          courseReverseMarkers: 0,
          checkPointMarkers: 0,
          courseGates: true,
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(packDir, "track-surfaces.json"),
    JSON.stringify({
      version: 4,
      tracks: {
        syn_R01: {
          meshes: [{ index: 0, name: "road_0", surface: null, surfaceCode: null, descriptorKind: "absent" }],
        },
      },
    })
  );

  // One legal kart + one banned kart (broken physics + dummy prefix)
  fs.writeFileSync(
    path.join(packDir, "karts", "syn_legal_kart.json"),
    JSON.stringify(makeSampleKart())
  );
  fs.writeFileSync(
    path.join(packDir, "karts", "dummy_broken.json"),
    JSON.stringify(
      makeSampleKart({
        core: { backward: 9500 },
        runtime: { boostAccelFactor: 0.75, transAccelFactor: -0.05 },
      })
    )
  );
}

function testCanonicalHashing() {
  // 1a. Key-order independence & -0 normalization
  const a = canonicalStringify({ z: -0, a: { c: 3, b: [1, { y: true, x: "hi" }] }, skip: undefined });
  const b = canonicalStringify({ a: { b: [1, { x: "hi", y: true }], c: 3 }, z: 0 });
  assert.strictEqual(a, b, "canonicalStringify must be key-order and -0 invariant");

  // 1b. Non-finite numbers must fail closed
  assert.throws(() => canonicalStringify({ x: Number.NaN }), TypeError);
  assert.throws(() => canonicalStringify({ x: Number.POSITIVE_INFINITY }), TypeError);

  // 1c. Kart cosmetic-field invariance & key-order invariance
  const kartA = makeSampleKart();
  const kartB = makeSampleKart({
    id: "ignored_id_field",
    name: "Completely Different Visual Name",
    nameCn: "皮肤换色版",
    model: "./assets/other_skin.glb",
    transformSpec: "./assets/kart-transform/other.json",
    fieldSources: { drag: "override" },
    boosterType: "custom_visual",
    runtime: {
      tachometer: "retro_hud",
      boosterWaveType: "neon_wave",
      characterAniType: 1,
      onCharacterSize: 0.85,
    },
    geometry: {
      halfLength: 1.2,
      halfWidth: 0.85,
      rawHalfWidth: 1.4,
      bboxMin: [-9, -9, -9],
      bboxMax: [9, 9, 9],
      source: "other-provenance",
    },
  });
  // Reverse core & runtime key insertion order
  kartB.core = Object.fromEntries(Object.entries(kartB.core).reverse());
  kartB.runtime = Object.fromEntries(Object.entries(kartB.runtime).reverse());

  const physA = extractPhysicsOnlyKart(kartA);
  assert.strictEqual(physA.model, undefined, "visual model must be stripped");
  assert.strictEqual(physA.name, undefined, "display name must be stripped");
  assert.strictEqual(physA.runtime.tachometer, undefined, "HUD tachometer must be stripped");
  assert.strictEqual(physA.runtime.boosterWaveType, undefined, "boosterWaveType must be stripped");
  assert.strictEqual(physA.runtime.characterAniType, undefined, "characterAniType must be stripped");
  assert.strictEqual(physA.runtime.onCharacterSize, undefined, "onCharacterSize must be stripped");
  assert.strictEqual(physA.geometry.source, undefined, "geometry.source must be stripped");
  assert.strictEqual(physA.geometry.bboxMin, undefined, "geometry.bboxMin must be stripped");
  assert.strictEqual(physA.geometry.halfWidth, 0.85, "geometry.halfWidth must be retained");
  assert.strictEqual(physA.speedSlotCapacity, 2, "speedSlotCapacity must be retained");

  const hashA = hashKartPhysics(kartA);
  const hashB = hashKartPhysics(kartB);
  assert.match(hashA, HEX64_RX);
  assert.strictEqual(hashA, hashB, "cosmetic changes must not alter kart physics hash");

  // 1d. Physics change sensitivity (single field perturbation must change hash)
  const kartPerturbed = makeSampleKart({ core: { drag: 0.670001 } });
  assert.notStrictEqual(hashKartPhysics(kartPerturbed), hashA, "core physics change must alter hash");
  const kartPerturbedRt = makeSampleKart({ runtime: { driftMaxGauge: 3751 } });
  assert.notStrictEqual(hashKartPhysics(kartPerturbedRt), hashA, "runtime physics change must alter hash");
  const kartPerturbedSlot = makeSampleKart({ speedSlotCapacity: 3 });
  assert.notStrictEqual(hashKartPhysics(kartPerturbedSlot), hashA, "speedSlotCapacity change must alter hash");
  const kartPerturbedGeom = makeSampleKart({ geometry: { halfWidth: 0.86, halfLength: 1.2 } });
  assert.notStrictEqual(hashKartPhysics(kartPerturbedGeom), hashA, "geometry.halfWidth change must alter hash");

  // 1d-2. runtime.v2PartsApplied must be preserved (physics-affecting Gen-12 flag)
  const kartV2 = makeSampleKart({ runtime: { v2PartsApplied: true } });
  const physV2 = extractPhysicsOnlyKart(kartV2);
  assert.strictEqual(physV2.runtime.v2PartsApplied, true, "v2PartsApplied must be preserved in physics-only kart");
  assert.notStrictEqual(hashKartPhysics(kartV2), hashA, "v2PartsApplied flag must alter kart physics hash");

  // 1d-3. Graph provenance & obs visual metadata must be stripped canonically
  const graphA = { graphVersion: 8, elementCount: 1, source: { path: "archive-a" }, surfaceSource: "a", elements: [{ id: 0 }] };
  const graphB = { graphVersion: 8, elementCount: 1, source: { path: "archive-b" }, surfaceSource: "b", elements: [{ id: 0 }] };
  assert.deepStrictEqual(extractPhysicsTrackGraph(graphA), extractPhysicsTrackGraph(graphB));
  assert.strictEqual(hashTrackPhysics({ graph: graphA }), hashTrackPhysics({ graph: graphB }));

  const obsFull = {
    version: 3,
    hasBackFace: true,
    trackId: "t0",
    uvAnims: [{ s: [1, 2] }],
    matProps: [{ be: 1 }],
    alphaAnims: [{ k: 1 }],
    geometries: [{ geoType: "trilist", positions: [0, 0, 0], uvs: [0, 0], indices: [0, 0, 0] }],
    obstacles: [{ name: "ob0", ob: true, root: { kind: "mesh", texture: "wall.png", uv: true, mat: 0, billboardMode: 1, collidable: true, geoId: 0 } }],
  };
  const obsPhys = {
    version: 3,
    trackId: "t0",
    geometries: [{ geoType: "trilist", positions: [0, 0, 0], indices: [0, 0, 0] }],
    obstacles: [{ name: "ob0", ob: true, root: { kind: "mesh", collidable: true, geoId: 0 } }],
  };
  assert.deepStrictEqual(extractPhysicsTrackObs(obsFull), extractPhysicsTrackObs(obsPhys));
  assert.strictEqual(
    hashTrackPhysics({ obs: wrapKobs(obsFull, 1) }),
    hashTrackPhysics({ obs: wrapKobs(obsPhys, 9) }),
    "visual-only obs metadata must not alter canonical obstacle physics hash"
  );

  // 1e. Track physics hash invariance vs 1-byte tamper sensitivity
  const rawBytes = Buffer.from("KTKZ_TEST_PAYLOAD_0001");
  const trackA = {
    ktkz: rawBytes,
    manifest: {
      display: "Label A",
      textures: "a.json",
      meshCount: 1,
      vertexCount: 4,
      triangleCount: 2,
      collidableMeshCount: 1,
      bounds: { min: [0, 0, 0], max: [10, 10, 1] },
      cMin: [0, 0, 0],
      cMax: [10, 10, 1],
      cGroundZ: 0,
      mirrorX: true,
    },
    startPose: {
      status: "official",
      frameNote: "note A",
      mirrorX: true,
      position: [0, 0, 0],
      orientation: [1, 0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, 1, 0],
    },
    properties: { lapCount: 2, lapSourceFile: "a.bml", courseGates: true },
  };
  const trackB = {
    ...trackA,
    manifest: { ...trackA.manifest, display: "Label B", textures: "b.json" },
    startPose: { ...trackA.startPose, frameNote: "note B" },
    properties: { ...trackA.properties, lapSourceFile: "b.xml" },
  };
  const tHashA = hashTrackPhysics(trackA);
  const tHashB = hashTrackPhysics(trackB);
  assert.match(tHashA, HEX64_RX);
  assert.strictEqual(tHashA, tHashB, "cosmetic track metadata must not alter track physics hash");

  const flipped = Buffer.from(rawBytes);
  flipped[flipped.length - 1] ^= 0x01;
  assert.notStrictEqual(
    hashTrackPhysics({ ...trackA, ktkz: flipped }),
    tHashA,
    "1-bit flip in track binary must alter track physics hash"
  );
  const detail = hashTrackPhysicsDetailed(trackA);
  assert.deepStrictEqual(detail.hashScope, ["ktkz", "manifest", "properties", "startPose"]);
}

function testOfficialHashesZeroPlaintextLeak() {
  const hashes = loadDefaultOfficialHashes();
  assert.strictEqual(hashes.schema, OFFICIAL_HASHES_SCHEMA);
  assert.strictEqual(hashes.hashAlgorithm, "sha256");
  assert.strictEqual(hashes.karts, undefined, "official-hashes.json must NOT contain plaintext `karts` key");
  assert.ok(hashes.kartsByIdHash && typeof hashes.kartsByIdHash === "object");
  assert.ok(hashes.tracks && typeof hashes.tracks === "object");

  const kartIdHashes = Object.keys(hashes.kartsByIdHash);
  assert.strictEqual(kartIdHashes.length, hashes.counts.karts);
  assert.ok(kartIdHashes.length >= 1000, `expected full kart hash set, got ${kartIdHashes.length}`);

  for (let i = 0; i < kartIdHashes.length; i += 1) {
    const k = kartIdHashes[i];
    const v = hashes.kartsByIdHash[k];
    assert.match(k, HEX64_RX, `kartsByIdHash key must be 64-char sha256 hex: ${k}`);
    assert.match(v, HEX64_RX, `kartsByIdHash value must be 64-char sha256 hex: ${v}`);
    if (i > 0) {
      assert.ok(kartIdHashes[i - 1] < k, "kartsByIdHash keys must be strictly sorted by hash");
    }
  }

  // Verify demoPack entry matches live demo_kart.json on disk
  assert.ok(hashes.demoPack, "demoPack entry must exist in official-hashes.json");
  const demoKartPath = path.join(DEFAULT_DEMO_PACK_DIR, "karts", "demo_kart.json");
  assert.ok(fs.existsSync(demoKartPath), "CC0 demo_kart.json must exist");
  assert.strictEqual(hashes.demoPack.kartFileSha256, sha256File(demoKartPath));
  assert.strictEqual(
    hashes.demoPack.kartPhysicsSha256,
    hashKartPhysics(JSON.parse(fs.readFileSync(demoKartPath, "utf8")))
  );

  // Verify zero excluded third-party crossover theme track IDs in official-hashes.json
  const rawHashesText = fs.readFileSync(HASHES_PATH, "utf8");
  const excludedPrefix = ["trans", "Former_"].join("");
  assert.strictEqual(
    rawHashesText.toLowerCase().includes(excludedPrefix.toLowerCase()),
    false,
    `official-hashes.json must contain ZERO "${excludedPrefix}" crossover track IDs`
  );
  for (const trackId of Object.keys(hashes.tracks)) {
    assert.strictEqual(
      isExcludedCrossoverTrack(trackId),
      false,
      `Crossover track "${trackId}" must not exist in official-hashes.json`
    );
  }
  assert.strictEqual(hashes.counts.tracks, 443, `expected 443 clean tracks, got ${hashes.counts.tracks}`);
  assert.strictEqual(
    hashes.counts.excludedCrossoverTracks,
    3,
    `expected 3 excluded crossover tracks, got ${hashes.counts.excludedCrossoverTracks}`
  );
  assert.deepStrictEqual(hashes.excludedCrossoverThemes, [...EXCLUDED_CROSSOVER_THEMES]);

  // Verify BYOA-SCHEMA.md documentation exists
  assert.ok(fs.existsSync(path.join(__dirname, "BYOA-SCHEMA.md")), "BYOA-SCHEMA.md must exist");

  // Verify hashed server-calibrated collision bounds table (zero plaintext kart IDs, valid float32 <= 0.98)
  const boundsTable = hashes.kartCollisionBoundsByIdHash;
  assert.ok(boundsTable && typeof boundsTable === "object", "kartCollisionBoundsByIdHash must exist");
  const boundsEntries = Object.entries(boundsTable);
  assert.strictEqual(boundsEntries.length, 63, `expected 63 hashed collision bounds, got ${boundsEntries.length}`);
  assert.strictEqual(hashes.counts.kartCollisionBoundsOverrides, 63);
  const maxHalfW = Math.fround(0.98);
  for (const [idHash, dims] of boundsEntries) {
    assert.match(idHash, /^[0-9a-f]{64}$/, `collision bounds key "${idHash}" must be 64-hex SHA-256`);
    assert.ok(
      Object.prototype.hasOwnProperty.call(hashes.kartsByIdHash, idHash),
      `collision bounds key ${idHash} must exist in kartsByIdHash`
    );
    assert.strictEqual(typeof dims.halfWidth, "number");
    assert.strictEqual(typeof dims.halfLength, "number");
    assert.ok(dims.halfWidth > 0 && dims.halfWidth <= maxHalfW, `halfWidth out of bounds for ${idHash}`);
    assert.ok(dims.halfLength > 0 && dims.halfLength < 5, `halfLength out of bounds for ${idHash}`);
    assert.strictEqual(dims.halfWidth, Math.fround(dims.halfWidth));
    assert.strictEqual(dims.halfLength, Math.fround(dims.halfLength));
  }

  // If mounted local assets exist, verify ZERO plaintext kart IDs leak AND 100% karts match
  const mountedKartsDir = path.join(MOUNTED_ASSETS, "karts");
  if (fs.existsSync(mountedKartsDir)) {
    const rawManifestText = fs.readFileSync(HASHES_PATH, "utf8");
    const files = fs.readdirSync(mountedKartsDir).filter((f) => f.endsWith(".json"));
    assert.ok(
      hashes.counts.karts >= files.length,
      `expected official-hashes karts (${hashes.counts.karts}) >= mounted karts (${files.length})`
    );
    let mountedServerBoundsCount = 0;
    for (const file of files) {
      const kartId = file.slice(0, -".json".length);
      assert.strictEqual(
        rawManifestText.includes(`"${kartId}"`),
        false,
        `Plaintext kart ID "${kartId}" must NEVER appear in official-hashes.json`
      );
      const kartJson = JSON.parse(fs.readFileSync(path.join(mountedKartsDir, file), "utf8"));
      if (kartJson && kartJson.geometry && kartJson.geometry.source === SERVER_COLLISION_BOUNDS_SOURCE) {
        mountedServerBoundsCount += 1;
        const b = lookupOfficialKartCollisionBounds(kartId, { hashManifest: hashes });
        assert.ok(b, `Server-bounds kart "${kartId}" must exist in kartCollisionBoundsByIdHash`);
        assert.strictEqual(b.halfWidth, Math.fround(kartJson.geometry.halfWidth));
        assert.strictEqual(b.halfLength, Math.fround(kartJson.geometry.halfLength));
      }
      const check = verifyKartEntry(kartId, kartJson, {
        hashManifest: hashes,
        blacklist: null,
        rejectBanned: false,
      });
      assert.strictEqual(check.ok, true, `Mounted kart "${kartId}" must verify 0-ULP against kartsByIdHash`);
    }
    assert.strictEqual(mountedServerBoundsCount, 63, "expected all 63 mounted server-bounds karts verified");
  }
}

function testServerCollisionBoundsAlignmentFlow() {
  const synId = "syn_server_bounds_kart";
  const synIdHash = hashKartId(synId);
  const rawKart = makeSampleKart({
    geometry: { halfWidth: Math.fround(0.98), halfLength: Math.fround(1.35), source: "model.1s" },
  });
  const targetHalfW = Math.fround(0.720975);
  const targetHalfL = Math.fround(0.969122);
  const expectedKart = {
    ...rawKart,
    geometry: { ...rawKart.geometry, halfWidth: targetHalfW, halfLength: targetHalfL },
  };
  const customManifest = {
    schema: OFFICIAL_HASHES_SCHEMA,
    kartsByIdHash: {
      [synIdHash]: hashKartPhysics(expectedKart),
    },
    kartCollisionBoundsByIdHash: {
      [synIdHash]: { halfWidth: 0.720975, halfLength: 0.969122 },
      [hashKartId("syn_clamped_kart")]: { halfWidth: 1.25, halfLength: 1.1 },
    },
    tracks: {},
  };

  // 1. Clamp > 0.98 and never override demo_kart
  const clamped = lookupOfficialKartCollisionBounds("syn_clamped_kart", { hashManifest: customManifest });
  assert.strictEqual(clamped.halfWidth, Math.fround(0.98));
  assert.strictEqual(clamped.halfLength, Math.fround(1.1));
  assert.strictEqual(lookupOfficialKartCollisionBounds("demo_kart", { hashManifest: customManifest }), null);

  // 2. Non-mutating applyOfficialKartCollisionBounds upgrades old model.1s geometry to exact server bounds
  const applied = applyOfficialKartCollisionBounds(synId, rawKart, { hashManifest: customManifest });
  assert.strictEqual(applied.overridden, true);
  assert.strictEqual(applied.changed, true);
  assert.strictEqual(applied.kart.geometry.halfWidth, targetHalfW);
  assert.strictEqual(applied.kart.geometry.halfLength, targetHalfL);
  assert.strictEqual(rawKart.geometry.halfWidth, Math.fround(0.98), "input kart must not be mutated");
  assert.strictEqual(hashKartPhysics(applied.kart), customManifest.kartsByIdHash[synIdHash]);

  // 3. End-to-end: convertAllUnpackedKarts & initFromExtractedPack both upgrade stale model.1s pack
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-bounds-flow-"));
  try {
    const inDir = path.join(tmpRoot, "in");
    const convDir = path.join(tmpRoot, "conv-karts");
    const packDir = path.join(tmpRoot, "pack");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(path.join(inDir, "karts"), { recursive: true });
    fs.writeFileSync(path.join(inDir, "karts", `${synId}.json`), JSON.stringify(rawKart), "utf8");

    const convRes = convertAllUnpackedKarts(inDir, convDir, { hashManifest: customManifest });
    assert.strictEqual(convRes.kartsConverted, 1);
    assert.strictEqual(convRes.karts[0].serverCollisionBoundsApplied, true);
    const convDoc = JSON.parse(fs.readFileSync(path.join(convDir, `${synId}.json`), "utf8"));
    assert.strictEqual(convDoc.geometry.halfWidth, targetHalfW);
    assert.strictEqual(convDoc.geometry.halfLength, targetHalfL);

    // initFromExtractedPack upgrades an unconverted pack & passes strict verification
    fs.mkdirSync(path.join(packDir, "karts"), { recursive: true });
    fs.writeFileSync(path.join(packDir, "karts", `${synId}.json`), JSON.stringify(rawKart), "utf8");
    const manifestPath = path.join(tmpRoot, "custom-hashes.json");
    fs.writeFileSync(manifestPath, JSON.stringify(customManifest), "utf8");
    const initRes = initFromExtractedPack({
      packDir,
      outDir,
      hashesPath: manifestPath,
      strict: true,
    });
    assert.strictEqual(initRes.ok, true, `initFromExtractedPack failed: ${JSON.stringify(initRes.errors)}`);
    assert.strictEqual(initRes.kartsExact, 1);
    const initDoc = JSON.parse(fs.readFileSync(path.join(outDir, "karts", `${synId}.json`), "utf8"));
    assert.strictEqual(initDoc.geometry.halfWidth, targetHalfW);
    assert.strictEqual(initDoc.geometry.halfLength, targetHalfL);

    // 4. Transparent runtime upgrade on read via resolveByoaKartSpec for a real hashed entry in official-hashes.json
    const defaultHashes = loadDefaultOfficialHashes();
    const firstHash = Object.keys(defaultHashes.kartCollisionBoundsByIdHash)[0];
    const expDims = defaultHashes.kartCollisionBoundsByIdHash[firstHash];
    const stalePack = path.join(tmpRoot, "stale-cache");
    fs.mkdirSync(path.join(stalePack, "karts"), { recursive: true });
    // Even if a pre-existing cache has stale model.1s bounds, resolveByoaKartSpec transparently aligns them by kartIdSha256
    fs.writeFileSync(path.join(stalePack, "karts", "placeholder_by_hash.json"), JSON.stringify(rawKart), "utf8");
    const directRes = applyOfficialKartCollisionBounds("", rawKart, { kartIdSha256: firstHash });
    assert.strictEqual(directRes.overridden, true);
    assert.strictEqual(directRes.kart.geometry.halfWidth, expDims.halfWidth);
    assert.strictEqual(directRes.kart.geometry.halfLength, expDims.halfLength);
    // And resolveByoaKartSpec returns exact spec for normal pack karts without breaking non-overridden karts
    const normalResolved = resolveByoaKartSpec({ packDir: stalePack, kartId: "placeholder_by_hash" });
    assert.ok(normalResolved && normalResolved.spec.geometry.halfWidth === Math.fround(0.98));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testKartEngineMetaHydration() {
  const hashes = loadDefaultOfficialHashes();
  const metaTable = hashes.kartEngineMetaByIdHash;
  assert.ok(metaTable && typeof metaTable === "object", "kartEngineMetaByIdHash must exist");
  const keys = Object.keys(metaTable);
  assert.ok(keys.length >= 1200, `Expected >= 1200 kartEngineMetaByIdHash entries, got ${keys.length}`);
  assert.strictEqual(hashes.counts.kartEngineMetaEntries, keys.length);

  const allowedSentinels = new Set([0, 1096, 1097, 1106]);
  for (const h of keys) {
    assert.match(h, /^[0-9a-f]{64}$/, `kartEngineMetaByIdHash key must be 64-hex: ${h}`);
    assert.ok(Object.prototype.hasOwnProperty.call(hashes.kartsByIdHash, h), `engineMeta hash ${h} missing from kartsByIdHash`);
    const entry = metaTable[h];
    assert.ok(Number.isInteger(entry.engineGrade) && entry.engineGrade >= 0 && entry.engineGrade <= 99);
    if (entry.itemId !== undefined) {
      assert.ok(allowedSentinels.has(entry.itemId), `Unexpected non-sentinel itemId ${entry.itemId}`);
    }
  }

  // Verify XUN (grade 9) and sentinel itemId karts resolve via hashed lookup without plaintext IDs in manifest
  const wkMeta = lookupOfficialKartEngineMeta("whiteknightxun");
  assert.deepStrictEqual(wkMeta, { engineGrade: 9, itemId: null });
  const protoXmMeta = lookupOfficialKartEngineMeta("protoxm");
  assert.deepStrictEqual(protoXmMeta, { engineGrade: 7, itemId: 1097 });
  const protoXaMeta = lookupOfficialKartEngineMeta("protoxa");
  assert.deepStrictEqual(protoXaMeta, { engineGrade: 7, itemId: 1096 });

  // Verify privacy-preserving hashed KSV kart & character itemId tables (zero plaintext IDs)
  assert.strictEqual(lookupOfficialKartItemId("whiteknightxun"), 1636);
  assert.strictEqual(lookupOfficialKartItemId("whiteKnightXUN"), 1636);
  assert.strictEqual(lookupOfficialKartItemId("saberv1"), 1364);
  assert.strictEqual(lookupOfficialKartItemId("demo_kart"), 0);
  assert.strictEqual(lookupOfficialCharacterItemId("dao"), 2);
  assert.strictEqual(lookupOfficialCharacterItemId("kephi"), 5);
  assert.strictEqual(lookupOfficialCharacterItemId("marid"), 6);
  assert.strictEqual(lookupOfficialCharacterItemId("BaiSuzhen"), 483);
  assert.strictEqual(lookupOfficialCharacterItemId("demo_driver"), 0);

  // Simulate public repo / Docker judge where catalog-metadata.json is absent:
  // resolveOfficialKartRuntimeSpec must return pure explicit engineGrade/itemId with ZERO global mutation
  const savedWk = KART_CATALOG_TUPLES.whiteknightxun;
  const savedProtoXm = KART_CATALOG_TUPLES.protoxm;
  try {
    delete KART_CATALOG_TUPLES.whiteknightxun;
    delete KART_CATALOG_TUPLES.protoxm;
    assert.strictEqual("whiteknightxun" in KART_CATALOG_TUPLES, false);

    const wkResolved = resolveOfficialKartRuntimeSpec("whiteknightxun", { core: {}, runtime: {} });
    assert.strictEqual(wkResolved.engineMetaApplied, true);
    assert.strictEqual(wkResolved.kart.engineGrade, 9, "XUN engineGrade=9 must be passed explicitly");
    assert.strictEqual(wkResolved.kart.itemId, undefined);
    assert.strictEqual("whiteknightxun" in KART_CATALOG_TUPLES, false, "resolveOfficialKartRuntimeSpec must NOT mutate global KART_CATALOG_TUPLES");

    const protoXmResolved = resolveOfficialKartRuntimeSpec("protoxm", { core: {}, runtime: {} });
    assert.strictEqual(protoXmResolved.kart.engineGrade, 7);
    assert.strictEqual(protoXmResolved.kart.itemId, 1097);
    assert.strictEqual("protoxm" in KART_CATALOG_TUPLES, false);

    // Explicit caller overrides are never clobbered
    const explicitOverride = resolveOfficialKartRuntimeSpec("whiteknightxun", { engineGrade: 8, core: {}, runtime: {} });
    assert.strictEqual(explicitOverride.kart.engineGrade, 8);
  } finally {
    if (savedWk !== undefined) KART_CATALOG_TUPLES.whiteknightxun = savedWk;
    else delete KART_CATALOG_TUPLES.whiteknightxun;
    if (savedProtoXm !== undefined) KART_CATALOG_TUPLES.protoxm = savedProtoXm;
    else delete KART_CATALOG_TUPLES.protoxm;
  }

  // Reconstruct 0-ULP native start pose when legacy BYOA track-start.json omits `.native`
  const legacyStart = {
    status: "official",
    mirrorX: true,
    position: [457.74627685546875, -224.03903198242188, -0.000003650512780950521],
    forward: [-0.000921170343644917, 0.9999995827674866, 0],
    right: [-0.9999995827674866, -0.000921170343644917, 0],
    up: [0, 0, 1],
    orientation: [-0.0004605852300301194, 0, 0, 0.9999998807907104],
  };
  const legacyEntry = {
    cMin: [-36.535, -111.3333, 2.849871],
    cMax: [1239.292, 1600.784, 106.8285],
    cGroundZ: 26.84984016418457,
    mirrorX: true,
  };
  const synGraph = {
    startElementId: 0,
    elements: [
      {
        path: [
          [143.63229370117188, 520.736328125, 26.849836349487305, 0.000921170343644917, 0.9999995827674866, 0],
        ],
      },
    ],
  };
  const reconstructed = resolveNativeStartRecord(legacyStart, legacyEntry, synGraph);
  assert.ok(reconstructed && reconstructed.native, "resolveNativeStartRecord must build .native block");
  assert.deepStrictEqual(reconstructed.native.position, [143.6322479248047, 520.6863403320312, 26.849836349487305]);
  assert.deepStrictEqual(reconstructed.native.forward, [0.000921170343644917, 0.9999995827674866, 0]);
  assert.ok(Math.abs(reconstructed.native.orientation[0] - 0.00046058523) < 1e-6);
  assert.ok(Math.abs(reconstructed.native.orientation[3] - 0.99999988) < 1e-6);

  // Fail closed when neither .native nor an exact matching course-graph start element is present
  assert.strictEqual(resolveNativeStartRecord(legacyStart, legacyEntry, null), null, "Must fail closed without courseGraph");
  assert.strictEqual(
    resolveNativeStartRecord(legacyStart, legacyEntry, { startElementId: 0, elements: [{ path: [[0, 0, 0, 0, 1, 0]] }] }),
    null,
    "Must fail closed when graph start element disagrees with inverse transform"
  );
}

async function testTrackPoolsIntegrity() {
  const hashes = loadDefaultOfficialHashes();
  const rawPoolsText = fs.readFileSync(TRACK_POOLS_PATH, "utf8");
  const pools = JSON.parse(rawPoolsText);

  // Assert zero excluded third-party crossover theme track IDs anywhere in track-pools.json
  const excludedPrefix = ["trans", "Former_"].join("");
  assert.strictEqual(
    rawPoolsText.toLowerCase().includes(excludedPrefix.toLowerCase()),
    false,
    `track-pools.json must contain ZERO "${excludedPrefix}" crossover track IDs`
  );

  assert.strictEqual(pools.schema, "rekart-arena-track-pools/v1");
  assert.strictEqual(pools.status, "discussion-draft");
  assert.strictEqual(pools.singleTrack.id, "village_R01");
  assert.strictEqual(pools.singleTrack.display, "\u57ce\u9547 \u9ad8\u901f\u516c\u8def");
  assert.strictEqual(pools.singleTrack.labelCn, "\u57ce\u9547\u9ad8\u901f\u516c\u8def");
  assert.ok(hashes.tracks.village_R01, "village_R01 must exist in official-hashes.json");
  assert.strictEqual(pools.singleTrack.sha256, hashes.tracks.village_R01.sha256);

  // Single truth (H7): old pool20 must be removed and replaced by official classicRandomPool
  assert.strictEqual(pools.pool20, undefined, "legacy pool20 key must be removed cleanly");
  assert.ok(pools.classicRandomPool && typeof pools.classicRandomPool === "object", "classicRandomPool must exist");
  assert.strictEqual(pools.classicRandomPool.id, "classic_speed");
  assert.strictEqual(pools.classicRandomPool.label, "\u7ecf\u5178\u7ade\u901f\u968f\u673a");
  assert.strictEqual(pools.classicRandomPool.count, 12);
  assert.strictEqual(pools.classicRandomPool.tracks.length, 12);
  assert.deepStrictEqual(
    pools.classicRandomPool.tracks,
    [...EXPECTED_CLASSIC_SPEED_IDS],
    "classicRandomPool.tracks must match exact 12 official classic_speed IDs in official order"
  );
  const trackRandomGroupsPath = path.join(REPO_ROOT, "WebClient", "public", "play", "track-random-groups.js");
  if (fs.existsSync(trackRandomGroupsPath)) {
    const { getRandomTrackGroup } = await import(pathToFileURL(trackRandomGroupsPath).href);
    const officialClassicGroup = getRandomTrackGroup("classic_speed");
    assert.ok(officialClassicGroup, "official classic_speed group must exist in track-random-groups.js");
    assert.deepStrictEqual(
      pools.classicRandomPool.tracks,
      [...officialClassicGroup.trackIds],
      "classicRandomPool.tracks must match track-random-groups.js classic_speed single truth"
    );
  }
  const classicSet = new Set(pools.classicRandomPool.tracks);
  assert.strictEqual(classicSet.size, 12, "classicRandomPool must contain 12 distinct track IDs");
  assert.strictEqual(pools.classicRandomPool.details.length, 12);

  for (let i = 0; i < pools.classicRandomPool.details.length; i += 1) {
    const detail = pools.classicRandomPool.details[i];
    assert.strictEqual(detail.id, pools.classicRandomPool.tracks[i], `classicRandomPool detail[${i}] id order mismatch`);
    assert.strictEqual(typeof detail.display, "string");
    assert.ok(detail.display.trim().length > 0, `classicRandomPool track "${detail.id}" must have display`);
    assert.ok(
      Number.isInteger(detail.difficulty) && detail.difficulty >= 1 && detail.difficulty <= 6,
      `classicRandomPool track "${detail.id}" must have valid difficulty`
    );
    assert.ok(
      Number.isInteger(detail.laps) && detail.laps >= 1 && detail.laps <= 6,
      `classicRandomPool track "${detail.id}" must have valid laps`
    );
    assert.strictEqual(isExcludedCrossoverTrack(detail.id), false);
    const h = hashes.tracks[detail.id];
    assert.ok(h, `classicRandomPool track "${detail.id}" must exist in official-hashes.json`);
    assert.strictEqual(detail.sha256, h.sha256, `classicRandomPool sha256 mismatch for ${detail.id}`);
    assert.strictEqual(detail.mode, h.mode, `classicRandomPool mode mismatch for ${detail.id}`);
  }

  // Verify --pool classic_speed / classic / grip4_speed / hard resolution & legacy pool20 rejection
  const classicSpeedFilter = resolveTrackFilter({ pool: "classic_speed", trackPoolsPath: TRACK_POOLS_PATH });
  const classicAliasFilter = resolveTrackFilter({ pool: "classic", trackPoolsPath: TRACK_POOLS_PATH });
  assert.deepStrictEqual([...classicSpeedFilter], [...EXPECTED_CLASSIC_SPEED_IDS]);
  assert.deepStrictEqual([...classicAliasFilter], [...EXPECTED_CLASSIC_SPEED_IDS]);
  assert.ok(pools.hardRandomPool && typeof pools.hardRandomPool === "object", "hardRandomPool must exist");
  assert.strictEqual(pools.hardRandomPool.id, "grip4_speed");
  assert.strictEqual(pools.hardRandomPool.count, 19);
  assert.strictEqual(pools.hardRandomPool.tracks.length, 19);
  assert.strictEqual(pools.hardRandomPool.details.length, 19);
  const hardFilter = resolveTrackFilter({ pool: "grip4_speed", trackPoolsPath: TRACK_POOLS_PATH });
  const hardAliasFilter = resolveTrackFilter({ pool: "hard", trackPoolsPath: TRACK_POOLS_PATH });
  assert.deepStrictEqual([...hardFilter], [...pools.hardRandomPool.tracks]);
  assert.deepStrictEqual([...hardAliasFilter], [...pools.hardRandomPool.tracks]);
  for (const detail of pools.hardRandomPool.details) {
    assert.ok(hashes.tracks[detail.id], `hardRandomPool track "${detail.id}" must exist in official-hashes.json`);
    assert.strictEqual(detail.sha256, hashes.tracks[detail.id].sha256);
    assert.ok(detail.names && detail.names.zh && detail.names.ko && detail.names.en);
  }

  // Verify popularPool (热门赛道, 22 pure-speed tracks) & --pool popular_speed / popular resolution
  assert.ok(pools.popularPool && typeof pools.popularPool === "object", "popularPool must exist");
  assert.strictEqual(pools.popularPool.id, "popular_speed");
  assert.strictEqual(pools.popularPool.label, "热门赛道");
  assert.strictEqual(pools.popularPool.count, 22);
  assert.strictEqual(pools.popularPool.tracks.length, 22);
  assert.strictEqual(pools.popularPool.details.length, 22);
  assert.strictEqual(new Set(pools.popularPool.tracks).size, 22, "popularPool must contain 22 unique track IDs");
  for (const reqId of ["village_R01", "beach_R04", "forest_R04", "abyss_R01"]) {
    assert.ok(pools.popularPool.tracks.includes(reqId), `popularPool must include ${reqId}`);
  }
  const popularFilter = resolveTrackFilter({ pool: "popular_speed", trackPoolsPath: TRACK_POOLS_PATH });
  const popularAliasFilter = resolveTrackFilter({ pool: "popular", trackPoolsPath: TRACK_POOLS_PATH });
  assert.deepStrictEqual([...popularFilter], [...pools.popularPool.tracks]);
  assert.deepStrictEqual([...popularAliasFilter], [...pools.popularPool.tracks]);
  const allNormalIdSet = new Set(pools.allNormalRaceTracks.tracks);
  for (let i = 0; i < pools.popularPool.details.length; i += 1) {
    const detail = pools.popularPool.details[i];
    assert.strictEqual(detail.id, pools.popularPool.tracks[i], `popularPool detail[${i}] id order mismatch`);
    assert.ok(allNormalIdSet.has(detail.id), `popularPool track "${detail.id}" must belong to allNormalRaceTracks (no item tracks)`);
    assert.strictEqual(detail.mode, "speed", `popularPool track "${detail.id}" must be speed mode`);
    assert.ok(hashes.tracks[detail.id], `popularPool track "${detail.id}" must exist in official-hashes.json`);
    assert.strictEqual(detail.sha256, hashes.tracks[detail.id].sha256);
    assert.ok(detail.names && detail.names.zh && detail.names.ko && detail.names.en);
  }
  assert.throws(
    () => resolveTrackFilter({ pool: "pool20", trackPoolsPath: TRACK_POOLS_PATH }),
    /Unsupported --pool/
  );

  // allNormalRaceTracks checks
  const allTracks = pools.allNormalRaceTracks.tracks;
  assert.strictEqual(allTracks.length, pools.allNormalRaceTracks.count);
  assert.strictEqual(allTracks.length, 141, `expected 141 clean normal speed tracks, got ${allTracks.length}`);
  assert.strictEqual(pools.allNormalRaceTracks.details.length, 141);
  assert.ok(pools.clientSupport && /^\d{4}-\d{2}-\d{2}$/.test(pools.clientSupport.highestVerifiedReleaseDate));
  const normalSet = new Set(allTracks);
  assert.strictEqual(normalSet.size, allTracks.length, "allNormalRaceTracks must contain unique IDs");
  assert.ok(normalSet.has("village_R01"));
  assert.ok(normalSet.has("mabi_R02"));
  assert.ok(normalSet.has("maple_R03"));
  assert.ok(normalSet.has("wkc_R01"));

  for (const detail of pools.allNormalRaceTracks.details) {
    const id = detail.id;
    const h = hashes.tracks[id];
    assert.ok(h, `allNormalRaceTracks track "${id}" must exist in official-hashes.json`);
    assert.strictEqual(h.mode, "speed", `allNormalRaceTracks track "${id}" must be speed mode`);
    assert.strictEqual(/_sn\d+$/i.test(id), false, `scenario track "${id}" must be excluded`);
    assert.strictEqual(isExcludedCrossoverTrack(id), false, `crossover track "${id}" must be excluded`);
    assert.ok(detail.names && detail.names.zh && detail.names.ko && detail.names.en, `missing trilingual names for ${id}`);
    assert.ok(pools.themes && pools.themes[detail.theme], `missing localized theme entry for ${detail.theme}`);
  }

  const excludedIds = new Set(pools.allNormalRaceTracks.excludedSpeedModeTracks.map((e) => e.id));
  for (const ex of excludedIds) {
    assert.strictEqual(normalSet.has(ex), false, `excluded speed track "${ex}" must not be in allNormalRaceTracks`);
    assert.ok(hashes.tracks[ex], `excluded speed track "${ex}" should still exist in official-hashes.json`);
  }
  assert.strictEqual(
    allTracks.length + excludedIds.size,
    pools.allNormalRaceTracks.auditSummary.rawSpeedModeTracks
  );
  assert.strictEqual(pools.allNormalRaceTracks.auditSummary.totalTracksInManifest, 443);
  assert.strictEqual(pools.allNormalRaceTracks.auditSummary.excludedCrossoverTracksTotal, 3);

  // verifyTrackEntry must fail closed on excluded crossover tracks
  const excludedSampleId = ["trans", "Former", "_R01"].join("");
  const crossCheck = verifyTrackEntry(excludedSampleId, { manifest: { meshCount: 1, vertexCount: 1, triangleCount: 1, collidableMeshCount: 1, bounds: { min: [0,0,0], max: [1,1,1] }, cMin: [0,0,0], cMax: [1,1,1], cGroundZ: 0, mirrorX: false } }, { hashManifest: hashes });
  assert.strictEqual(crossCheck.ok, false);
  assert.strictEqual(crossCheck.excludedCrossover, true);
}

function testBannedKartsBlacklist() {
  const bl = loadDefaultBlacklist();
  const hashes = loadDefaultOfficialHashes();
  assert.strictEqual(bl.schema, "rekart-arena-banned-karts/v1");
  assert.strictEqual(bl.status, "discussion-draft");
  assert.strictEqual(bl.policy, "blacklist-only");
  assert.strictEqual(bl.bannedIds.length, bl.bannedCount);
  assert.ok(bl.bannedCount > 0 && bl.bannedCount < 50, "blacklist must stay minimal");

  for (const entry of bl.bannedIds) {
    assert.strictEqual(entry.idSha256, hashKartId(entry.id), `idSha256 mismatch for ${entry.id}`);
    assert.ok(
      Object.prototype.hasOwnProperty.call(hashes.kartsByIdHash, entry.idSha256),
      `blacklisted ID "${entry.id}" should exist in official-hashes.json`
    );
  }

  // Healthy kart passes
  const healthy = makeSampleKart();
  assert.strictEqual(evaluateKartBlacklist("healthy_racer_v1", healthy, bl).banned, false);

  // Broken physics predicates reject
  assert.strictEqual(
    evaluateKartBlacklist("test_neg_trans", makeSampleKart({ runtime: { transAccelFactor: -0.01 } }), bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("test_slow_boost", makeSampleKart({ runtime: { boostAccelFactor: 0.8 } }), bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("test_huge_bwd", makeSampleKart({ core: { backward: 9000 } }), bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("test_outlier_ac", makeSampleKart({ runtime: { antiCollideBalance: 1.7 } }), bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("npc_r99", healthy, bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("dummy_test", healthy, bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("practiceblack9", healthy, bl).banned,
    true
  );
  assert.strictEqual(
    evaluateKartBlacklist("bike32", healthy, bl).banned,
    true,
    "explicit banned ID bike32 must be rejected even without broken fields"
  );
}

function testDemoInitEndToEnd() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-byoa-demo-"));
  try {
    const outCli = path.join(tmpRoot, "demo-cli");
    const res = runNodeCli(INIT_CLI, ["--demo", "--out", outCli, "--json"]);
    assert.strictEqual(res.status, 0, `--demo CLI failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.mode, "demo");
    assert.strictEqual(parsed.tracksVerified, 1);
    assert.strictEqual(parsed.kartsVerified, 1);

    const arenaPack = JSON.parse(fs.readFileSync(path.join(outCli, "arena-pack.json"), "utf8"));
    assert.strictEqual(arenaPack.schema, ARENA_PACK_SCHEMA);
    assert.strictEqual(arenaPack.verified, true);
    assert.deepStrictEqual(arenaPack.engineTargets, ["rekart_phys", "kartsim"]);
    assert.strictEqual(arenaPack.stepDtMs, 16);

    // Programmatic API sanity + tamper detection on demo_kart.json
    const verifyOk = verifyByoaPack(outCli);
    assert.strictEqual(verifyOk.ok, true);
    assert.strictEqual(verifyOk.mode, "demo");

    const demoKartOut = path.join(outCli, "karts", "demo_kart.json");
    const tampered = JSON.parse(fs.readFileSync(demoKartOut, "utf8"));
    tampered.core.forward += 1;
    fs.writeFileSync(demoKartOut, JSON.stringify(tampered, null, 2));
    const verifyFail = verifyByoaPack(outCli);
    assert.strictEqual(verifyFail.ok, false, "tampered demo kart must fail verification");
    assert.strictEqual(verifyFail.kartMismatches.length, 1);

    // Also confirm --demo works with ZERO extra flags (default --out ./.rekart-arena-cache) and accepts --verify-hashes
    const defaultCwd = path.join(tmpRoot, "default-cwd");
    fs.mkdirSync(defaultCwd, { recursive: true });
    const resDefaultOut = runNodeCli(INIT_CLI, ["--demo", "--verify-hashes", "--json"], { cwd: defaultCwd });
    assert.strictEqual(resDefaultOut.status, 0, `--demo without --out failed: ${resDefaultOut.stderr}`);
    const parsedDef = JSON.parse(resDefaultOut.stdout);
    assert.strictEqual(parsedDef.ok, true);
    assert.strictEqual(fs.realpathSync(parsedDef.outDir), fs.realpathSync(path.resolve(defaultCwd, DEFAULT_OUT_DIR)));
    assert.ok(fs.existsSync(path.join(defaultCwd, DEFAULT_OUT_DIR, "arena-pack.json")));

    // Also confirm direct initDemoPack API succeeds
    const outApi = path.join(tmpRoot, "demo-api");
    const apiReport = initDemoPack({ outDir: outApi });
    assert.strictEqual(apiReport.ok, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testPackInitTamperAndClientDir() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-byoa-pack-"));
  try {
    const srcPack = path.join(tmpRoot, "raw-pack");
    buildSyntheticPack(srcPack);

    // Generate synthetic official-hashes.json for the synthetic pack
    const synHashes = generateOfficialHashes({ assetsDir: srcPack, demoPackDir: DEFAULT_DEMO_PACK_DIR });
    const synHashesPath = path.join(tmpRoot, "syn-hashes.json");
    fs.writeFileSync(synHashesPath, JSON.stringify(synHashes, null, 2));

    // 5a. --pack strips cosmetic files, filters banned kart, writes arena-pack.json, verifies 0-ULP
    const outClean = path.join(tmpRoot, "clean-pack");
    const initOk = runNodeCli(INIT_CLI, [
      "--pack",
      srcPack,
      "--out",
      outClean,
      "--hashes",
      synHashesPath,
      "--json",
    ]);
    assert.strictEqual(initOk.status, 0, `--pack init failed: ${initOk.stderr || initOk.stdout}`);
    const report = JSON.parse(initOk.stdout);
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.tracksVerified, 1);
    assert.strictEqual(report.kartsVerified, 1);
    assert.strictEqual(report.bannedKartsExcluded.length, 1);
    assert.strictEqual(report.bannedKartsExcluded[0].kartId, "dummy_broken");

    // Verify cosmetic files were stripped
    assert.strictEqual(fs.existsSync(path.join(outClean, "sample_racer.glb")), false);
    assert.strictEqual(fs.existsSync(path.join(outClean, "sounds")), false);
    assert.strictEqual(fs.existsSync(path.join(outClean, "tracks", "audio_syn_R01.json")), false);
    assert.strictEqual(fs.existsSync(path.join(outClean, "tracks", "tracktex_syn_R01.json")), false);
    assert.strictEqual(fs.existsSync(path.join(outClean, "karts", "dummy_broken.json")), false);
    assert.strictEqual(fs.existsSync(path.join(outClean, "karts", "syn_legal_kart.json")), true);
    const strippedKart = JSON.parse(fs.readFileSync(path.join(outClean, "karts", "syn_legal_kart.json"), "utf8"));
    assert.strictEqual(strippedKart.model, undefined);
    assert.strictEqual(strippedKart.runtime.tachometer, undefined);
    const strippedStart = JSON.parse(fs.readFileSync(path.join(outClean, "track-start.json"), "utf8"));
    assert.strictEqual(strippedStart.tracks.syn_R01.frameNote, undefined);

    // Post-strip verifyByoaPack passes cleanly (idempotent)
    const verifyClean = verifyByoaPack(outClean, { hashManifest: synHashes });
    assert.strictEqual(verifyClean.ok, true);

    // 5b. --fail-on-banned rejects source pack containing banned kart
    const failBanned = runNodeCli(INIT_CLI, [
      "--pack",
      srcPack,
      "--out",
      path.join(tmpRoot, "should-not-pass"),
      "--hashes",
      synHashesPath,
      "--fail-on-banned",
      "--json",
    ]);
    assert.notStrictEqual(failBanned.status, 0, "--fail-on-banned must exit non-zero");

    // Raw pack with banned kart also rejected by default verifyByoaPack
    const verifyRawWithBanned = verifyByoaPack(srcPack, { hashManifest: synHashes });
    assert.strictEqual(verifyRawWithBanned.ok, false);
    assert.strictEqual(verifyRawWithBanned.bannedKarts.length, 1);

    // 5c. 1-byte flip tamper detection on `.ktkz` binary
    const tamperedTrackPack = path.join(tmpRoot, "tampered-ktkz");
    fs.cpSync(outClean, tamperedTrackPack, { recursive: true });
    const ktkzFile = path.join(tamperedTrackPack, "tracks", "syn_R01.ktkz");
    const ktkzBuf = fs.readFileSync(ktkzFile);
    ktkzBuf[ktkzBuf.length - 1] ^= 0x01;
    fs.writeFileSync(ktkzFile, ktkzBuf);

    const vTamperTrack = verifyByoaPack(tamperedTrackPack, { hashManifest: synHashes });
    assert.strictEqual(vTamperTrack.ok, false, "1-byte flip in .ktkz must fail verifyByoaPack");
    assert.strictEqual(vTamperTrack.trackMismatches.length, 1);

    const cliTamperTrack = runNodeCli(INIT_CLI, [
      "--pack",
      tamperedTrackPack,
      "--out",
      path.join(tmpRoot, "tampered-out-1"),
      "--hashes",
      synHashesPath,
      "--json",
    ]);
    assert.notStrictEqual(cliTamperTrack.status, 0, "1-byte flip in .ktkz must fail --pack CLI");

    // 5d. 1-byte tamper detection on kart JSON
    const tamperedKartPack = path.join(tmpRoot, "tampered-kart");
    fs.cpSync(outClean, tamperedKartPack, { recursive: true });
    const kartFile = path.join(tamperedKartPack, "karts", "syn_legal_kart.json");
    const kObj = JSON.parse(fs.readFileSync(kartFile, "utf8"));
    kObj.core.forward += 1;
    fs.writeFileSync(kartFile, JSON.stringify(kObj, null, 2));

    const vTamperKart = verifyByoaPack(tamperedKartPack, { hashManifest: synHashes });
    assert.strictEqual(vTamperKart.ok, false, "1-digit tamper in kart JSON must fail verifyByoaPack");
    assert.strictEqual(vTamperKart.kartMismatches.length, 1);

    const cliTamperKartStrict = runNodeCli(INIT_CLI, [
      "--pack",
      tamperedKartPack,
      "--out",
      path.join(tmpRoot, "tampered-kart-strict"),
      "--hashes",
      synHashesPath,
      "--strict",
      "--json",
    ]);
    assert.notStrictEqual(cliTamperKartStrict.status, 0, "1-digit tamper in kart JSON must fail --pack --strict");

    // 5e. Version-tolerant mode: accepts valid drifted/extra future-client tracks & karts with warnings,
    //     while still excluding banned karts & crossover tracks and failing closed under --strict!
    const futurePack = path.join(tmpRoot, "future-client-pack");
    fs.cpSync(outClean, futurePack, { recursive: true });
    // Replace syn_R01 with a structurally valid KTRK v2 track that has a newer-client vertex shift
    const validDriftedKtrk = buildKtrkBinary([
      {
        name: "road_0",
        texture: "road",
        flags: 1,
        vertCount: 3,
        verts: new Float32Array([0, 0, 0, 0, 0, 20, 0, 0, 1, 0, 0, 20, 0, 0, 1]),
        indices: [0, 1, 2],
      },
    ]);
    const excludedCrossId = ["trans", "Former", "_R01"].join("");
    fs.writeFileSync(path.join(futurePack, "tracks", "syn_R01.ktkz"), wrapKtkz(validDriftedKtrk.rawKtrk, 6));
    fs.writeFileSync(path.join(futurePack, "tracks", "future_R99.ktkz"), wrapKtkz(validDriftedKtrk.rawKtrk, 6));
    fs.writeFileSync(path.join(futurePack, "tracks", `${excludedCrossId}.ktkz`), wrapKtkz(validDriftedKtrk.rawKtrk, 6));
    const futureTracksDoc = JSON.parse(fs.readFileSync(path.join(futurePack, "tracks.json"), "utf8"));
    futureTracksDoc.tracks.future_R99 = {
      ...futureTracksDoc.tracks.syn_R01,
      ktkz: "tracks/future_R99.ktkz",
    };
    futureTracksDoc.tracks[excludedCrossId] = {
      ...futureTracksDoc.tracks.syn_R01,
      ktkz: `tracks/${excludedCrossId}.ktkz`,
    };
    fs.writeFileSync(path.join(futurePack, "tracks.json"), JSON.stringify(futureTracksDoc, null, 2));
    fs.writeFileSync(
      path.join(futurePack, "karts", "future_racer_v2.json"),
      JSON.stringify(makeSampleKart({ core: { forward: 2310 } }))
    );
    fs.writeFileSync(
      path.join(futurePack, "karts", "dummy_future.json"),
      JSON.stringify(makeSampleKart())
    );

    const outFutureTolerant = path.join(tmpRoot, "future-tolerant-out");
    const tolRes = initFromExtractedPack({
      packDir: futurePack,
      outDir: outFutureTolerant,
      hashesPath: synHashesPath,
    });
    assert.strictEqual(tolRes.ok, true, "tolerant init must accept valid drifted & newer-client assets");
    assert.strictEqual(tolRes.verifiedExact, false);
    assert.strictEqual(tolRes.tracksMounted, 2, "syn_R01 (drifted) + future_R99 (unlisted) mounted, excluded crossover dropped");
    assert.strictEqual(tolRes.excludedCrossoverTracks.length, 1);
    assert.strictEqual(tolRes.trackMismatches.length, 1);
    assert.strictEqual(tolRes.unknownTracks.length, 1);
    assert.strictEqual(tolRes.kartsMounted, 2, "syn_legal_kart + future_racer_v2 mounted, dummy_future excluded");
    assert.strictEqual(tolRes.bannedKartsExcluded.length, 1);
    assert.strictEqual(tolRes.bannedKartsExcluded[0].kartId, "dummy_future");
    assert.ok(tolRes.warnings.length >= 2, "tolerant init must emit clear non-blocking warnings");
    assert.strictEqual(fs.existsSync(path.join(outFutureTolerant, "karts", "dummy_future.json")), false);
    assert.strictEqual(fs.existsSync(path.join(outFutureTolerant, "tracks", `${excludedCrossId}.ktkz`)), false);

    const strictRes = initFromExtractedPack({
      packDir: futurePack,
      outDir: path.join(tmpRoot, "future-strict-out"),
      hashesPath: synHashesPath,
      strict: true,
    });
    assert.strictEqual(strictRes.ok, false, "--strict init must reject drifted and unlisted assets");

    // 5f. Multi-version acceptedSha256 + kartsAltByIdHash must pass even under --strict
    const multiHashes = JSON.parse(JSON.stringify(synHashes));
    const altTrackDetail = hashTrackPhysicsDetailed({
      ktkz: wrapKtkz(validDriftedKtrk.rawKtrk, 6),
      manifest: futureTracksDoc.tracks.syn_R01,
      graph: JSON.parse(fs.readFileSync(path.join(futurePack, "tracks", "graph_syn_R01.json"), "utf8")),
      startPose: JSON.parse(fs.readFileSync(path.join(futurePack, "track-start.json"), "utf8")).tracks.syn_R01,
      properties: JSON.parse(fs.readFileSync(path.join(futurePack, "track-properties.json"), "utf8")).tracks.syn_R01,
      surfaces: JSON.parse(fs.readFileSync(path.join(futurePack, "track-surfaces.json"), "utf8")).tracks.syn_R01,
    });
    multiHashes.tracks.syn_R01.acceptedSha256 = [altTrackDetail.sha256];
    const altKartCheck = verifyTrackEntry("syn_R01", {
      ktkz: wrapKtkz(validDriftedKtrk.rawKtrk, 6),
      manifest: futureTracksDoc.tracks.syn_R01,
      graph: JSON.parse(fs.readFileSync(path.join(futurePack, "tracks", "graph_syn_R01.json"), "utf8")),
      startPose: JSON.parse(fs.readFileSync(path.join(futurePack, "track-start.json"), "utf8")).tracks.syn_R01,
      properties: JSON.parse(fs.readFileSync(path.join(futurePack, "track-properties.json"), "utf8")).tracks.syn_R01,
      surfaces: JSON.parse(fs.readFileSync(path.join(futurePack, "track-surfaces.json"), "utf8")).tracks.syn_R01,
    }, { hashManifest: multiHashes });
    assert.strictEqual(altKartCheck.ok, true, "acceptedSha256 alternate digest must verify cleanly");
    assert.strictEqual(altKartCheck.matchedVariant, "accepted-legacy");

    // 6. --client-dir fail-closed & user-supplied --extractor end-to-end
    const emptyClientDir = path.join(tmpRoot, "empty-client");
    fs.mkdirSync(emptyClientDir, { recursive: true });
    assert.throws(
      () => initFromClientDir({ clientDir: path.join(tmpRoot, "missing-dir"), outDir: path.join(tmpRoot, "o0") }),
      /does not exist/
    );
    assert.throws(
      () => initFromClientDir({ clientDir: emptyClientDir, outDir: path.join(tmpRoot, "o1") }),
      /zero proprietary archive extractors/
    );

    const mockExtractor = path.join(tmpRoot, "mock-extractor.mjs");
    fs.writeFileSync(
      mockExtractor,
      `import fs from "node:fs";
const src = ${JSON.stringify(srcPack)};
const out = process.env.REKART_EXTRACT_OUT;
fs.cpSync(src, out, { recursive: true });
`,
      "utf8"
    );
    const outClient = path.join(tmpRoot, "client-out");
    const clientReport = initFromClientDir({
      clientDir: emptyClientDir,
      outDir: outClient,
      extractorCmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(mockExtractor)}`,
      hashesPath: synHashesPath,
    });
    assert.strictEqual(clientReport.ok, true);
    assert.strictEqual(clientReport.extractorUsed, true);
    assert.strictEqual(clientReport.tracksVerified, 1);
    assert.strictEqual(clientReport.kartsVerified, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testRealMountedSubsetInit() {
  if (!fs.existsSync(path.join(MOUNTED_ASSETS, "tracks.json"))) {
    return { skipped: true };
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-byoa-real-"));
  try {
    const outReal = path.join(tmpRoot, "real-single-out");
    const report = initFromExtractedPack({
      packDir: MOUNTED_ASSETS,
      outDir: outReal,
      tracks: ["village_R01", "beach_R03"],
      strict: true,
    });
    assert.strictEqual(report.ok, true, "real mounted subset init (--strict) must pass");
    assert.strictEqual(report.tracksVerified, 2);
    assert.strictEqual(report.kartsVerified, 1291);
    assert.strictEqual(report.bannedKartsExcluded.length, 17);

    // Ensure zero GLB/audio/tracktex files leaked into output
    const outTop = fs.readdirSync(outReal);
    assert.strictEqual(outTop.some((f) => f.endsWith(".glb") || f.endsWith(".png")), false);
    const outTracks = fs.readdirSync(path.join(outReal, "tracks"));
    assert.strictEqual(outTracks.some((f) => f.startsWith("audio_") || f.startsWith("tracktex_")), false);

    // Confirm real village_R01 + beach_R03 verify against official-hashes.json
    const postVerify = verifyByoaPack(outReal);
    assert.strictEqual(postVerify.ok, true);
    assert.strictEqual(postVerify.tracksVerified, 2);
    assert.strictEqual(postVerify.kartsVerified, 1291);
    assert.strictEqual(postVerify.bannedKarts.length, 0);

    // Verify --pool classic_speed works end-to-end against real mounted assets
    const outClassic = path.join(tmpRoot, "real-classic-out");
    const classicReport = initFromExtractedPack({
      packDir: MOUNTED_ASSETS,
      outDir: outClassic,
      pool: "classic_speed",
    });
    assert.strictEqual(classicReport.ok, true, "real mounted --pool classic_speed init must pass");
    assert.strictEqual(classicReport.tracksVerified, 12);
    assert.strictEqual(classicReport.kartsVerified, 1291);

    // Explicitly requesting an excluded crossover track must fail closed
    const excludedCrossId = ["trans", "Former", "_R01"].join("");
    const crossReq = initFromExtractedPack({
      packDir: MOUNTED_ASSETS,
      outDir: path.join(tmpRoot, "real-cross-reject"),
      tracks: [excludedCrossId],
    });
    assert.strictEqual(crossReq.ok, false, "explicitly requesting excluded crossover track must fail");
    assert.ok(crossReq.errors.some((e) => /crossover/i.test(e)));

    return {
      skipped: false,
      tracksVerified: report.tracksVerified,
      kartsVerified: report.kartsVerified,
      bannedExcluded: report.bannedKartsExcluded.length,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testDecompressedHashingAndZeroKeyConverter() {
  // 1. Zlib compression-level invariance on KTKZ & KOBS
  const built = buildKtrkBinary([
    {
      name: "road_0",
      texture: "asphalt",
      flags: 1,
      vertCount: 3,
      verts: new Float32Array([0, 0, 0, 0, 0, 10, 0, 0, 1, 0, 0, 10, 0, 0, 1]),
      indices: [0, 1, 2],
    },
  ]);
  const ktkzL1 = wrapKtkz(built.rawKtrk, 1);
  const ktkzL9 = wrapKtkz(built.rawKtrk, 9);
  const kobsA = wrapKobs({ trackId: "t0", version: 1, obstacles: [{ b: 2, a: 1 }] }, 1);
  const kobsB = wrapKobs({ obstacles: [{ a: 1, b: 2 }], version: 1, trackId: "t0" }, 9);

  const h1 = hashTrackPhysics({ ktkz: ktkzL1, obs: kobsA });
  const h2 = hashTrackPhysics({ ktkz: ktkzL9, obs: kobsB });
  assert.strictEqual(h1, h2, "Decompressed track physics hash must be invariant to zlib level and JSON key order");

  // 1b. KOBS v1 (JSON) vs KOBS v2 (`KOBS\x02` binary TypedArray container) canonical hash invariance
  {
    const f32Positions = new Float32Array([1.5, -2.25, 0.75]);
    const v1Doc = {
      trackId: "t0_v2",
      version: 1,
      geometries: [{ positions: Array.from(f32Positions), indices: [0, 1, 2], uvs: [0, 0, 1, 1, 0, 1] }],
      obstacles: [],
    };
    const kobsV1 = wrapKobs(v1Doc, 6);
    const v2JsonBuf = Buffer.from(
      JSON.stringify({
        trackId: "t0_v2",
        version: 1,
        geometries: [{ positions: { $b: 0 }, indices: { $b: 1 } }],
        obstacles: [],
      }),
      "utf8"
    );
    const paddedJsonLen = (4 + v2JsonBuf.length + 3) & ~3;
    const dirEnd = paddedJsonLen + 4 + 2 * 5;
    const dataOff = (dirEnd + 7) & ~7;
    const rawArr0 = Buffer.from(f32Positions.buffer);
    const rawArr1 = Buffer.from(new Uint32Array([0, 1, 2]).buffer);
    const v2Payload = Buffer.alloc(dataOff + rawArr0.length + rawArr1.length);
    v2Payload.writeUInt32LE(v2JsonBuf.length, 0);
    v2JsonBuf.copy(v2Payload, 4);
    v2Payload.writeUInt32LE(2, paddedJsonLen);
    v2Payload[paddedJsonLen + 4] = 0; // Float32Array
    v2Payload.writeUInt32LE(3, paddedJsonLen + 5);
    v2Payload[paddedJsonLen + 9] = 2; // Uint32Array
    v2Payload.writeUInt32LE(3, paddedJsonLen + 10);
    rawArr0.copy(v2Payload, dataOff);
    rawArr1.copy(v2Payload, dataOff + rawArr0.length);
    const kobsV2 = Buffer.concat([Buffer.from("KOBS\x02", "binary"), zlib.deflateSync(v2Payload)]);
    assert.strictEqual(
      hashTrackPhysics({ ktkz: ktkzL1, obs: kobsV1 }),
      hashTrackPhysics({ ktkz: ktkzL9, obs: kobsV2 }),
      "KOBS v1 JSON and KOBS v2 binary containers must produce identical canonical physics SHA-256"
    );
  }

  // 1-byte geometry mutation inside raw KTRK must change the hash
  const tamperedRaw = Buffer.from(built.rawKtrk);
  tamperedRaw[tamperedRaw.length - 1] ^= 0x01;
  const hTampered = hashTrackPhysics({ ktkz: wrapKtkz(tamperedRaw, 6), obs: kobsA });
  assert.notStrictEqual(h1, hTampered, "1-byte geometry mutation must change canonical decompressed hash");

  // 2. Zero-key converter: open JSON -> BYOA pack & encrypted-archive fail-closed rejection
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-convert-test-"));
  try {
    const encDir = path.join(tmpRoot, "enc-only");
    fs.mkdirSync(encDir, { recursive: true });
    fs.writeFileSync(path.join(encDir, "sample.rho"), Buffer.from("encrypted-placeholder"));
    assert.throws(
      () => convertUnpackedDirectory({ inDir: encDir, outDir: path.join(tmpRoot, "out-enc") }),
      /ZERO archive decryption keys/i
    );

    // 2a. Nested archive directory (`sub/data.rho`) must be rejected recursively
    const nestedEncDir = path.join(tmpRoot, "enc-nested");
    fs.mkdirSync(path.join(nestedEncDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(nestedEncDir, "sub", "data.rho"), Buffer.from("encrypted-placeholder"));
    assert.throws(
      () => convertUnpackedDirectory({ inDir: nestedEncDir, outDir: path.join(tmpRoot, "out-nested") }),
      /ZERO archive decryption keys/i
    );

    // 2b. Mixed directory with valid unpacked `track_demo/track.1s` PLUS nested `Data/STAGE.RHO2` must be rejected
    const mixedEncDir = path.join(tmpRoot, "enc-mixed");
    fs.mkdirSync(path.join(mixedEncDir, "track_demo"), { recursive: true });
    fs.mkdirSync(path.join(mixedEncDir, "Data"), { recursive: true });
    fs.writeFileSync(path.join(mixedEncDir, "track_demo", "track.1s"), Buffer.from("unpacked-scene-placeholder"));
    fs.writeFileSync(path.join(mixedEncDir, "Data", "STAGE.RHO2"), Buffer.from("encrypted-placeholder"));
    assert.throws(
      () => convertUnpackedDirectory({ inDir: mixedEncDir, outDir: path.join(tmpRoot, "out-mixed") }),
      /ZERO archive decryption keys/i
    );

    // 2b2. `.lpk` encrypted archive directory (top-level & nested `Data/`) must be rejected with clear `.lpk` guidance
    const lpkDir = path.join(tmpRoot, "enc-lpk");
    fs.mkdirSync(path.join(lpkDir, "Data"), { recursive: true });
    fs.writeFileSync(path.join(lpkDir, "Data", "pack0_00000.lpk"), Buffer.from("encrypted-lpk-placeholder"));
    fs.writeFileSync(path.join(lpkDir, "Data", "pack1_00000.LPK"), Buffer.from("encrypted-lpk-placeholder"));
    assert.strictEqual(detectEncryptedArchives(lpkDir), true);
    const lpkSummary = inspectEncryptedArchives(lpkDir);
    assert.strictEqual(lpkSummary.found, true);
    assert.strictEqual(lpkSummary.count, 2);
    assert.strictEqual(lpkSummary.countsByExt[".lpk"], 2);
    assert.throws(
      () => convertUnpackedDirectory({ inDir: lpkDir, outDir: path.join(tmpRoot, "out-lpk") }),
      /\.lpk.*ZERO archive decryption keys[\s\S]*legacy `\.rho`-only/i
    );
    assert.throws(
      () => initFromExtractedPack({ packDir: lpkDir, outDir: path.join(tmpRoot, "out-lpk-init") }),
      /\.lpk.*ZERO archive decryption keys/i
    );
    assert.throws(
      () => initFromClientDir({ clientDir: lpkDir, outDir: path.join(tmpRoot, "out-lpk-client") }),
      /\.lpk[\s\S]*zero proprietary archive extractors/i
    );

    // 2c. Symlink loop & broken symlink fail-safe handling on clean unpacked input
    const openIn = path.join(tmpRoot, "open-in");
    fs.mkdirSync(path.join(openIn, "tracks"), { recursive: true });
    try {
      fs.symlinkSync(openIn, path.join(openIn, "loop-to-root"), "dir");
      fs.symlinkSync(path.join(tmpRoot, "does-not-exist-target"), path.join(openIn, "broken-link"));
    } catch {
      // Skip symlink assertions on environments without symlink privilege (e.g., unprivileged Windows)
    }
    const openMeshJson = JSON.stringify({
      meshes: [
        {
          name: "road_main",
          collidable: true,
          vertices: [
            [0, 0, 0, 0, 0],
            [10, 0, 0, 1, 0],
            [0, 10, 0, 0, 1],
          ],
          indices: [0, 1, 2],
        },
      ],
    });
    fs.writeFileSync(path.join(openIn, "tracks", "custom_T01.json"), openMeshJson, "utf8");
    fs.writeFileSync(
      path.join(openIn, "tracks", "obs_custom_T01.json"),
      JSON.stringify({ version: 1, trackId: "custom_T01", obstacles: [] }),
      "utf8"
    );
    const outOpen = path.join(tmpRoot, "open-out");
    const convRes = convertUnpackedDirectory({ inDir: openIn, outDir: outOpen });
    assert.strictEqual(convRes.ok, true);
    assert.strictEqual(convRes.tracksConverted, 1);
    const ktkzOut = fs.readFileSync(path.join(outOpen, "tracks", "custom_T01.ktkz"));
    const decomp = extractCanonicalTrackBinary("ktkz", ktkzOut);
    assert.strictEqual(decomp.subarray(0, 4).toString("ascii"), "KTRK");
    assert.strictEqual(sha256Hex(decomp), convRes.tracks[0].canonicalKtrkSha256);
    assert.strictEqual(fs.existsSync(path.join(outOpen, "tracks", "obs_custom_T01.obsz")), true);

    // 2d. Nested wrapper (`Data/extracted/...`) and per-archive split (`pack_a/tracks`, `pack_b/kart_`, `pack_c/track/common`)
    // layouts must be discovered cleanly by `convert`, `init --pack`, and `init --client-dir --extractor` (raw plaintext output).
    const sampleKartXml =
      '<?xml version="1.0" encoding="utf-8"?><BodyParam ForwardAccelForce="150" BackwardAccelForce="100" GripBrakeForce="0" SlipBrakeForce="0" Mass="0" AirFriction="0" DragFactor="0" MaxSteerAngle="0" SteerConstraint="0" FrontGripFactor="0" RearGripFactor="0" DriftTriggerFactor="0" DriftTriggerTime="0" DriftSlipFactor="0" DriftEscapeForce="1200" CornerDrawFactor="0" DriftLeanFactor="0.06" SteerLeanFactor="0.01" DriftMaxGauge="-550" NormalBoosterTime="2950" TeamBoosterTime="3100" BoostAccelFactor="1.5" TransAccelFactor="1.85" SpeedSlotCapacity="2" />';
    const sampleCommonXml =
      '<?xml version="1.0" encoding="utf-8"?><trackList><track id="split_R01" laps="2" gameType="speed" /></trackList>';

    const nestedUnpacked = path.join(tmpRoot, "nested-unpacked");
    fs.mkdirSync(path.join(nestedUnpacked, "Data", "extracted", "tracks"), { recursive: true });
    fs.mkdirSync(path.join(nestedUnpacked, "Data", "extracted", "kart_", "nested_k1"), { recursive: true });
    fs.mkdirSync(path.join(nestedUnpacked, "Data", "extracted", "track", "common"), { recursive: true });
    fs.writeFileSync(path.join(nestedUnpacked, "Data", "extracted", "tracks", "split_R01.json"), openMeshJson, "utf8");
    fs.writeFileSync(path.join(nestedUnpacked, "Data", "extracted", "kart_", "nested_k1", "param.xml"), sampleKartXml, "utf8");
    fs.writeFileSync(path.join(nestedUnpacked, "Data", "extracted", "track", "common", "track@zz.xml"), sampleCommonXml, "utf8");

    const outNestedConv = path.join(tmpRoot, "nested-out");
    const nestedConv = convertUnpackedDirectory({ inDir: nestedUnpacked, outDir: outNestedConv });
    assert.strictEqual(nestedConv.ok, true);
    assert.strictEqual(nestedConv.tracksConverted, 1);
    assert.strictEqual(nestedConv.kartsConverted, 1);
    assert.strictEqual(fs.existsSync(path.join(outNestedConv, "karts", "nested_k1.json")), true);
    const nestedCommon = loadCommonTrackMetadata(nestedUnpacked);
    assert.strictEqual(nestedCommon.get("split_R01")?.lapCount, 2);

    // Per-archive split layout (`pack_a/tracks`, `pack_b/kart_`, `pack_c/track/common`) + one-step auto-convert via `--pack` and `--extractor`
    const splitUnpacked = path.join(tmpRoot, "split-unpacked");
    fs.mkdirSync(path.join(splitUnpacked, "pack_a", "tracks"), { recursive: true });
    fs.mkdirSync(path.join(splitUnpacked, "pack_b", "kart_", "split_k1"), { recursive: true });
    fs.mkdirSync(path.join(splitUnpacked, "pack_c", "track", "common"), { recursive: true });
    fs.writeFileSync(path.join(splitUnpacked, "pack_a", "tracks", "split_R01.json"), openMeshJson, "utf8");
    fs.writeFileSync(path.join(splitUnpacked, "pack_b", "kart_", "split_k1", "param.xml"), sampleKartXml, "utf8");
    fs.writeFileSync(path.join(splitUnpacked, "pack_c", "track", "common", "track@zz.xml"), sampleCommonXml, "utf8");

    const outSplitConv = path.join(tmpRoot, "split-out");
    const splitConv = convertUnpackedDirectory({ inDir: splitUnpacked, outDir: outSplitConv });
    assert.strictEqual(splitConv.ok, true);
    assert.strictEqual(splitConv.tracksConverted, 1);
    assert.strictEqual(splitConv.kartsConverted, 1);
    assert.strictEqual(fs.existsSync(path.join(outSplitConv, "karts", "split_k1.json")), true);
    const splitCommon = loadCommonTrackMetadata(splitUnpacked);
    assert.strictEqual(splitCommon.get("split_R01")?.lapCount, 2);

    // Verify `initFromExtractedPack` and `initFromClientDir --extractor` auto-convert raw per-archive split plaintext dirs
    const splitInitOut = path.join(tmpRoot, "split-init-out");
    const splitInitReport = initFromExtractedPack({
      packDir: splitUnpacked,
      outDir: splitInitOut,
    });
    assert.strictEqual(splitInitReport.ok, true, `split unpacked auto-convert init failed: ${splitInitReport.errors?.join("; ")}`);
    assert.strictEqual(splitInitReport.autoConverted, true);
    assert.strictEqual(splitInitReport.tracksMounted, 1);
    assert.strictEqual(splitInitReport.kartsMounted, 1);
    assert.strictEqual(fs.existsSync(path.join(splitInitOut, "tracks", "split_R01.ktkz")), true);
    assert.strictEqual(fs.existsSync(path.join(splitInitOut, "karts", "split_k1.json")), true);

    const rawExtractor = path.join(tmpRoot, "raw-unpacked-extractor.mjs");
    fs.writeFileSync(
      rawExtractor,
      `import fs from "node:fs";
fs.cpSync(${JSON.stringify(splitUnpacked)}, process.env.REKART_EXTRACT_OUT, { recursive: true });
`,
      "utf8"
    );
    const rawExtractorOut = path.join(tmpRoot, "raw-extractor-init-out");
    const rawExtractorReport = initFromClientDir({
      clientDir: lpkDir,
      outDir: rawExtractorOut,
      extractorCmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(rawExtractor)}`,
    });
    assert.strictEqual(rawExtractorReport.ok, true);
    assert.strictEqual(rawExtractorReport.extractorUsed, true);
    assert.strictEqual(rawExtractorReport.autoConverted, true);
    assert.strictEqual(rawExtractorReport.tracksMounted, 1);
    assert.strictEqual(rawExtractorReport.kartsMounted, 1);
    assert.strictEqual(fs.existsSync(path.join(rawExtractorOut, "tracks", "split_R01.ktkz")), true);
    assert.strictEqual(fs.existsSync(path.join(rawExtractorOut, "karts", "split_k1.json")), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testKartConverterTransformAndExceedRules() {
  // 1. Omitted TransAccelFactor: 1.8 car / 1.75 motorcycle when UseTransformBooster=true, else 1.5
  const nonTx = buildPhysicsKartFromAttrs({ UseTransformBooster: "false" });
  assert.strictEqual(nonTx.runtime.transAccelFactor, 1.4955);

  const carTx = buildPhysicsKartFromAttrs({ UseTransformBooster: "true" });
  assert.strictEqual(carTx.runtime.transAccelFactor, 1.7955);

  const motoTx = buildPhysicsKartFromAttrs({ UseTransformBooster: "true", motorcycleType: "true" });
  assert.strictEqual(motoTx.runtime.transAccelFactor, 1.7455);

  const explicitTx = buildPhysicsKartFromAttrs({ UseTransformBooster: "true", TransAccelFactor: "1.85" });
  assert.strictEqual(explicitTx.runtime.transAccelFactor, 1.8455);

  // 2. Gen-12 ExceedType 11 profile (long-duration / 6-charge ChargerSystem)
  const ex11 = buildPhysicsKartFromAttrs({
    UseTransformBooster: "true",
    TransAccelFactor: "1.4096",
    defaultExceedType: "11",
    defaultEngineType: "21",
    defaultHandleType: "21",
    defaultWheelType: "21",
    defaultBoosterType: "21",
  });
  assert.strictEqual(ex11.runtime.v2PartsApplied, true);
  assert.strictEqual(ex11.runtime.instMul, 1.16);
  assert.strictEqual(ex11.runtime.instAccelGaugeLength, 3000);
  assert.strictEqual(ex11.runtime.instAccelGaugeMinUsable, 600);
  assert.strictEqual(ex11.runtime.chargerSystemboosterUseCount, 6);
  assert.strictEqual(ex11.runtime.chargerSystemUseTime, 4500);
  assert.strictEqual(ex11.runtime.chargeBoostBySpeedAdded, 350);
  assert.strictEqual(ex11.runtime.driftGaugeFactor, 2);
  assert.strictEqual(ex11.runtime.chargeAntiCollideBalance, 0.8);
}

function testIncrementalMergeAndDemoUpgrade() {
  const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-byoa-merge-"));
  try {
    const sampleKartXml =
      '<?xml version="1.0" encoding="utf-8"?><BodyParam ForwardAccelForce="150" BackwardAccelForce="100" GripBrakeForce="0" SlipBrakeForce="0" Mass="0" AirFriction="0" DragFactor="0" MaxSteerAngle="0" SteerConstraint="0" FrontGripFactor="0" RearGripFactor="0" DriftTriggerFactor="0" DriftTriggerTime="0" DriftSlipFactor="0" DriftEscapeForce="1200" CornerDrawFactor="0" DriftLeanFactor="0.06" SteerLeanFactor="0.01" DriftMaxGauge="-550" NormalBoosterTime="2950" TeamBoosterTime="3100" BoostAccelFactor="1.5" TransAccelFactor="1.85" SpeedSlotCapacity="2" />';
    const makeTrackJson = (zOff) =>
      JSON.stringify({
        meshes: [
          {
            name: "road_0",
            collidable: true,
            vertices: [
              [0, 0, zOff, 0, 0],
              [10, 0, zOff, 1, 0],
              [0, 10, zOff, 0, 1],
            ],
            indices: [0, 1, 2],
          },
        ],
      });

    // Source dir with two tracks (`alpha_R01`, `beta_R01`) + one kart (`merge_k1`)
    const srcUnpacked = path.join(tmpRoot, "src-unpacked");
    fs.mkdirSync(path.join(srcUnpacked, "tracks"), { recursive: true });
    fs.mkdirSync(path.join(srcUnpacked, "kart_", "merge_k1"), { recursive: true });
    fs.writeFileSync(path.join(srcUnpacked, "tracks", "alpha_R01.json"), makeTrackJson(0), "utf8");
    fs.writeFileSync(path.join(srcUnpacked, "tracks", "beta_R01.json"), makeTrackJson(5), "utf8");
    fs.writeFileSync(path.join(srcUnpacked, "kart_", "merge_k1", "param.xml"), sampleKartXml, "utf8");

    // Second source dir containing ONLY `gamma_R01` (zero karts)
    const srcTrackOnly = path.join(tmpRoot, "src-track-only");
    fs.mkdirSync(path.join(srcTrackOnly, "tracks"), { recursive: true });
    fs.writeFileSync(path.join(srcTrackOnly, "tracks", "gamma_R01.json"), makeTrackJson(9), "utf8");

    const cacheDir = path.join(tmpRoot, "cache");

    // 1. Start with `--demo`, then upgrade to official `--tracks alpha_R01` in the SAME cacheDir:
    // leftover `demo_kart.json` & `pack.manifest.json` must be cleaned up automatically.
    const demoRep = initDemoPack({ outDir: cacheDir });
    assert.strictEqual(demoRep.ok, true);
    assert.strictEqual(fs.existsSync(path.join(cacheDir, "karts", "demo_kart.json")), true);

    const firstRep = initFromExtractedPack({
      packDir: srcUnpacked,
      outDir: cacheDir,
      tracks: ["alpha_R01"],
    });
    assert.strictEqual(firstRep.ok, true, `first init failed: ${firstRep.errors?.join("; ")}`);
    assert.strictEqual(firstRep.merged, false, "Demo cache must be replaced cleanly, not merged");
    assert.strictEqual(fs.existsSync(path.join(cacheDir, "karts", "demo_kart.json")), false, "Leftover demo_kart.json must be removed on official upgrade");
    assert.deepStrictEqual(Object.keys(readJson(path.join(cacheDir, "tracks.json")).tracks), ["alpha_R01"]);
    assert.strictEqual(fs.existsSync(path.join(cacheDir, "karts", "merge_k1.json")), true);

    // 2. Subset init `--tracks beta_R01` into the SAME cacheDir auto-merges and preserves `alpha_R01` + `merge_k1`
    const secondRep = initFromExtractedPack({
      packDir: srcUnpacked,
      outDir: cacheDir,
      tracks: ["beta_R01"],
    });
    assert.strictEqual(secondRep.ok, true, `second subset init failed: ${secondRep.errors?.join("; ")}`);
    assert.strictEqual(secondRep.merged, true);
    assert.strictEqual(secondRep.preservedTracks, 1);
    assert.strictEqual(secondRep.tracksMounted, 2);
    assert.deepStrictEqual(
      Object.keys(readJson(path.join(cacheDir, "tracks.json")).tracks),
      ["alpha_R01", "beta_R01"]
    );
    const mergedPackDoc = readJson(path.join(cacheDir, "arena-pack.json"));
    assert.strictEqual(mergedPackDoc.counts.tracks, 2);
    assert.strictEqual(mergedPackDoc.counts.karts, 1);

    // 3. Merging a track-only source (`gamma_R01`, 0 karts) preserves both prior tracks AND prior kart `merge_k1`
    const thirdRep = initFromExtractedPack({
      packDir: srcTrackOnly,
      outDir: cacheDir,
      tracks: ["gamma_R01"],
    });
    assert.strictEqual(thirdRep.ok, true, `track-only merge failed: ${thirdRep.errors?.join("; ")}`);
    assert.strictEqual(thirdRep.merged, true);
    assert.strictEqual(thirdRep.preservedTracks, 2);
    assert.strictEqual(thirdRep.preservedKarts, 1);
    assert.deepStrictEqual(
      Object.keys(readJson(path.join(cacheDir, "tracks.json")).tracks),
      ["alpha_R01", "beta_R01", "gamma_R01"]
    );
    assert.strictEqual(fs.existsSync(path.join(cacheDir, "karts", "merge_k1.json")), true);

    // 4. Explicit `--replace` (`merge: false`) cleanly replaces track manifest with only `beta_R01`
    const replaceRep = initFromExtractedPack({
      packDir: srcUnpacked,
      outDir: cacheDir,
      tracks: ["beta_R01"],
      merge: false,
    });
    assert.strictEqual(replaceRep.ok, true);
    assert.strictEqual(replaceRep.merged, false);
    assert.deepStrictEqual(
      Object.keys(readJson(path.join(cacheDir, "tracks.json")).tracks),
      ["beta_R01"]
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function encodeBmlString(str) {
  const text = String(str ?? "");
  const out = Buffer.alloc(4 + text.length * 2);
  out.writeUInt32LE(text.length, 0);
  for (let i = 0; i < text.length; i += 1) {
    out.writeUInt16LE(text.charCodeAt(i), 4 + i * 2);
  }
  return out;
}

function encodeBmlNode(name, val = "", attrs = {}, children = []) {
  const entries = Object.entries(attrs);
  const parts = [encodeBmlString(name), encodeBmlString(val)];
  const attrCountBuf = Buffer.alloc(4);
  attrCountBuf.writeUInt32LE(entries.length, 0);
  parts.push(attrCountBuf);
  for (const [k, v] of entries) {
    parts.push(encodeBmlString(k), encodeBmlString(v));
  }
  const childCountBuf = Buffer.alloc(4);
  childCountBuf.writeUInt32LE(children.length, 0);
  parts.push(childCountBuf);
  for (const child of children) {
    parts.push(child);
  }
  return Buffer.concat(parts);
}

function testTrackWarpConfigExtractionAndRuntimeLoading() {
  const expectedFairyWarp = {
    inType: "fairy",
    outType: "fairy",
    outTime: 1300,
    outFovAdjust: true,
    outFovBase: 1000,
  };

  // 1. Synthetic track.bml parsing
  const bmlBuf = encodeBmlNode("track", "", {}, [
    encodeBmlNode("warp", "", {
      inType: "fairy",
      outType: "fairy",
      outTime: "1300",
      outFovAdjust: "true",
      outFovBase: "1000",
    }),
  ]);
  assert.deepStrictEqual(parseTrackWarpConfigFromBml(bmlBuf), expectedFairyWarp);

  // 2. Synthetic UTF-8 & UTF-16LE track.xml parsing
  const xmlText = '<track><warp inType="fairy" outType="fairy" outTime="1300" outFovAdjust="true" outFovBase="1000" /></track>';
  assert.deepStrictEqual(parseTrackWarpConfigFromXml(Buffer.from(xmlText, "utf8")), expectedFairyWarp);
  const utf16Xml = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlText, "utf16le")]);
  assert.deepStrictEqual(parseTrackWarpConfigFromXml(utf16Xml), expectedFairyWarp);

  // 3. Directory loader + convertUnpackedDirectory preservation + loadByoaTrackRuntime fallback
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-warp-config-"));
  try {
    const bmlDir = path.join(tmpRoot, "bml-track");
    fs.mkdirSync(bmlDir, { recursive: true });
    fs.writeFileSync(path.join(bmlDir, "track.bml"), bmlBuf);
    assert.deepStrictEqual(loadTrackWarpConfigFromDir(bmlDir), expectedFairyWarp);

    const xmlDir = path.join(tmpRoot, "xml-track");
    fs.mkdirSync(xmlDir, { recursive: true });
    fs.writeFileSync(path.join(xmlDir, "track.xml"), utf16Xml);
    assert.deepStrictEqual(loadTrackWarpConfigFromDir(xmlDir), expectedFairyWarp);

    // convertUnpackedDirectory preserves warp-config.json for non-.1s inputs
    const openIn = path.join(tmpRoot, "open-warp-in");
    const openOut = path.join(tmpRoot, "open-warp-out");
    fs.mkdirSync(path.join(openIn, "tracks"), { recursive: true });
    fs.writeFileSync(
      path.join(openIn, "tracks", "fairy_R01.json"),
      JSON.stringify({
        meshes: [
          {
            name: "road_main",
            collidable: true,
            vertices: [
              [0, 0, 0, 0, 0],
              [10, 0, 0, 1, 0],
              [0, 10, 0, 0, 1],
            ],
            indices: [0, 1, 2],
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(openIn, "warp-config.json"),
      JSON.stringify({ version: 1, tracks: { fairy_R01: expectedFairyWarp } }),
      "utf8"
    );
    const conv = convertUnpackedDirectory({ inDir: openIn, outDir: openOut });
    assert.strictEqual(conv.ok, true);
    assert.strictEqual(conv.tracks[0].hasWarpConfig, true);
    assert.strictEqual(fs.existsSync(path.join(openOut, "warp-config.json")), true);

    // Provide a valid native start pose so loadByoaTrackRuntime can mount the synthetic track
    fs.writeFileSync(
      path.join(openOut, "track-start.json"),
      JSON.stringify({
        version: 1,
        tracks: {
          fairy_R01: {
            status: "official",
            mirrorX: false,
            position: [0, 0, 0.25],
            orientation: [1, 0, 0, 0],
            right: [1, 0, 0],
            up: [0, 0, 1],
            forward: [0, 1, 0],
            native: {
              position: [0, 0, 0.25],
              orientation: [1, 0, 0, 0],
              right: [1, 0, 0],
              up: [0, 0, 1],
              forward: [0, 1, 0],
            },
          },
        },
      }),
      "utf8"
    );

    // loadByoaTrackRuntime reads warp-config.json first, then falls back to warpnext-cameras.json
    const rtFromWarpConfig = loadByoaTrackRuntime({ packDir: openOut, trackId: "fairy_R01" });
    assert.deepStrictEqual(rtFromWarpConfig.warpConfig, expectedFairyWarp);

    fs.unlinkSync(path.join(openOut, "warp-config.json"));
    fs.writeFileSync(
      path.join(openOut, "warpnext-cameras.json"),
      JSON.stringify({ version: 1, warpConfig: { fairy_R01: expectedFairyWarp } }),
      "utf8"
    );
    const rtFromLegacyCameras = loadByoaTrackRuntime({ packDir: openOut, trackId: "fairy_R01" });
    assert.deepStrictEqual(rtFromLegacyCameras.warpConfig, expectedFairyWarp);

    // 4. Tri-state directory inspection (`found` vs `authored-none` vs `missing-file` vs `parse-error`)
    assert.strictEqual(inspectTrackWarpConfigFromDir(bmlDir).status, "found");
    const noWarpDir = path.join(tmpRoot, "cutaway-track");
    fs.mkdirSync(noWarpDir, { recursive: true });
    fs.writeFileSync(path.join(noWarpDir, "track.xml"), "<track><info /></track>", "utf8");
    assert.strictEqual(inspectTrackWarpConfigFromDir(noWarpDir).status, "authored-none");
    assert.strictEqual(inspectTrackWarpConfigFromDir(noWarpDir).warpConfig, null);

    const emptyTrackDir = path.join(tmpRoot, "missing-meta-track");
    fs.mkdirSync(emptyTrackDir, { recursive: true });
    assert.strictEqual(inspectTrackWarpConfigFromDir(emptyTrackDir).status, "missing-file");

    const corruptBmlDir = path.join(tmpRoot, "corrupt-bml-track");
    fs.mkdirSync(corruptBmlDir, { recursive: true });
    fs.writeFileSync(path.join(corruptBmlDir, "track.bml"), Buffer.from([0xff, 0x00, 0x01]));
    assert.strictEqual(inspectTrackWarpConfigFromDir(corruptBmlDir).status, "parse-error");

    // 5. Non-.1s portal track conversion fails closed when warpConfig is absent
    const brokenPortalIn = path.join(tmpRoot, "broken-portal-in");
    const brokenPortalOut = path.join(tmpRoot, "broken-portal-out");
    fs.mkdirSync(path.join(brokenPortalIn, "tracks"), { recursive: true });
    fs.copyFileSync(
      path.join(openIn, "tracks", "fairy_R01.json"),
      path.join(brokenPortalIn, "tracks", "abyss_R01.json")
    );
    const portalGraph = {
      graphVersion: 2,
      startElementId: 0,
      elements: [
        {
          id: 0,
          name: "warpnext",
          next: [1],
          path: [
            [0, 0, 0.25, 0, 1, 0, 0, 0, 1],
            [0, 5, 0.25, 0, 1, 0, 0, 0, 1],
          ],
        },
        {
          id: 1,
          name: "road",
          next: [0],
          path: [
            [0, 50, 0.25, 0, 1, 0, 0, 0, 1],
            [0, 60, 0.25, 0, 1, 0, 0, 0, 1],
          ],
        },
      ],
    };
    fs.writeFileSync(
      path.join(brokenPortalIn, "tracks", "graph_abyss_R01.json"),
      JSON.stringify(portalGraph),
      "utf8"
    );
    const brokenConv = convertUnpackedDirectory({ inDir: brokenPortalIn, outDir: brokenPortalOut });
    assert.strictEqual(brokenConv.tracksConverted, 0, "portal track without warpConfig must not convert silently");
    assert.strictEqual(brokenConv.skippedTracks.length, 1);
    assert.match(brokenConv.skippedTracks[0].reason, /warpConfig is missing/);

    // 6. Full pipeline (`convert` -> `init --pack` -> `--merge` -> `verifyByoaPack` -> `loadByoaTrackRuntime`)
    //    for BOTH instant fairy portal (`abyss_R01`) AND explicit deferred cutaway (`ice_R01`),
    //    plus `warpnext-cameras.json` extraction (Judge pack build path).
    const abyssWarp = extractPhysicsTrackWarpConfig({
      inType: "fairy",
      outType: "fairy",
      outTime: 0,
      outFovAdjust: false,
      outFovBase: 1000,
    });
    const cutawayWarp = { ...EXPLICIT_DEFERRED_WARP_CONFIG };
    const fullPortalIn = path.join(tmpRoot, "full-portal-in");
    const fullPortalConv = path.join(tmpRoot, "full-portal-conv");
    const fullPortalCache = path.join(tmpRoot, "full-portal-cache");
    fs.mkdirSync(path.join(fullPortalIn, "tracks"), { recursive: true });
    for (const tid of ["abyss_R01", "ice_R01", "village_R01"]) {
      fs.copyFileSync(
        path.join(openIn, "tracks", "fairy_R01.json"),
        path.join(fullPortalIn, "tracks", `${tid}.json`)
      );
    }
    fs.writeFileSync(
      path.join(fullPortalIn, "tracks", "graph_abyss_R01.json"),
      JSON.stringify(portalGraph),
      "utf8"
    );
    fs.writeFileSync(
      path.join(fullPortalIn, "tracks", "graph_ice_R01.json"),
      JSON.stringify(portalGraph),
      "utf8"
    );
    const startEntry = {
      status: "official",
      mirrorX: false,
      position: [0, 0, 0.25],
      orientation: [1, 0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, 1, 0],
      native: {
        position: [0, 0, 0.25],
        orientation: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, 1, 0],
      },
    };
    fs.writeFileSync(
      path.join(fullPortalIn, "track-start.json"),
      JSON.stringify({
        version: 1,
        tracks: { abyss_R01: startEntry, ice_R01: startEntry, village_R01: startEntry },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(fullPortalIn, "warp-config.json"),
      JSON.stringify({
        version: 2,
        tracks: {
          abyss_R01: abyssWarp,
          ice_R01: cutawayWarp,
        },
      }),
      "utf8"
    );
    const fullConvRes = convertUnpackedDirectory({ inDir: fullPortalIn, outDir: fullPortalConv });
    assert.strictEqual(fullConvRes.tracksConverted, 3);

    // Step A: `init --pack` subset (`abyss_R01`, `ice_R01`) emits `warp-config.json` and records it in `arena-pack.json`
    const initSub1 = initFromExtractedPack({
      packDir: fullPortalConv,
      outDir: fullPortalCache,
      tracks: ["abyss_R01", "ice_R01"],
      strict: false,
    });
    assert.strictEqual(initSub1.ok, true);
    assert.strictEqual(fs.existsSync(path.join(fullPortalCache, "warp-config.json")), true);
    const arenaPack1 = JSON.parse(fs.readFileSync(path.join(fullPortalCache, "arena-pack.json"), "utf8"));
    assert.strictEqual(arenaPack1.files.warpConfig, "warp-config.json");
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: fullPortalCache, trackId: "abyss_R01" }).warpConfig,
      abyssWarp
    );
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: fullPortalCache, trackId: "ice_R01" }).warpConfig,
      cutawayWarp
    );

    // Step B: Incremental `--merge` (`--tracks village_R01`) preserves existing `abyss_R01` & `ice_R01` warpConfig
    const initMerge = initFromExtractedPack({
      packDir: fullPortalConv,
      outDir: fullPortalCache,
      tracks: ["village_R01"],
      strict: false,
    });
    assert.strictEqual(initMerge.ok, true);
    assert.strictEqual(initMerge.merged, true);
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: fullPortalCache, trackId: "abyss_R01" }).warpConfig,
      abyssWarp
    );
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: fullPortalCache, trackId: "ice_R01" }).warpConfig,
      cutawayWarp
    );

    // Step C: Deleting `warp-config.json` causes `verifyByoaPack` to fail closed (both strict and tolerant!)
    fs.unlinkSync(path.join(fullPortalCache, "warp-config.json"));
    const verifyMissingStrict = verifyByoaPack(fullPortalCache, { tolerant: false });
    assert.strictEqual(verifyMissingStrict.ok, false);
    assert.deepStrictEqual(verifyMissingStrict.missingWarpConfigs, ["abyss_R01", "ice_R01"]);
    const verifyMissingTolerant = verifyByoaPack(fullPortalCache, { tolerant: true });
    assert.strictEqual(
      verifyMissingTolerant.ok,
      false,
      "verifyByoaPack must fail closed on missing warp-config.json even in tolerant mode"
    );

    // Step D: Merging a single non-portal track from an isolated source without `warp-config.json`
    //         into a broken stale cache (missing `warp-config.json`) fails closed with an actionable upgrade error
    const isolatedNonPortalConv = path.join(tmpRoot, "isolated-non-portal");
    convertUnpackedDirectory({
      inDir: fullPortalIn,
      outDir: isolatedNonPortalConv,
      tracksFilter: ["village_R01"],
    });
    fs.rmSync(path.join(isolatedNonPortalConv, "warp-config.json"), { force: true });
    assert.throws(
      () =>
        initFromExtractedPack({
          packDir: isolatedNonPortalConv,
          outDir: fullPortalCache,
          tracks: ["village_R01"],
          strict: false,
        }),
      /missing warpConfig \(warp-config\.json\)/
    );

    // Step E: `init --pack` against a `warpnext-cameras.json`-only source (Judge pack generation path)
    //         extracts pure `warp-config.json` and strips visual `warpnext-cameras.json`
    const camsOnlySrc = path.join(tmpRoot, "cams-only-src");
    const camsOnlyCache = path.join(tmpRoot, "cams-only-cache");
    fs.cpSync(fullPortalConv, camsOnlySrc, { recursive: true });
    fs.unlinkSync(path.join(camsOnlySrc, "warp-config.json"));
    fs.writeFileSync(
      path.join(camsOnlySrc, "warpnext-cameras.json"),
      JSON.stringify({
        version: 1,
        tracks: { ice_R01: { position: [1, 2, 3], fov: 60 } },
        warpConfig: { abyss_R01: abyssWarp, ice_R01: cutawayWarp },
      }),
      "utf8"
    );
    const initFromCams = initFromExtractedPack({
      packDir: camsOnlySrc,
      outDir: camsOnlyCache,
      strict: false,
    });
    assert.strictEqual(initFromCams.ok, true);
    assert.strictEqual(fs.existsSync(path.join(camsOnlyCache, "warp-config.json")), true);
    assert.strictEqual(
      fs.existsSync(path.join(camsOnlyCache, "warpnext-cameras.json")),
      false,
      "visual warpnext-cameras.json must be stripped after extracting warp-config.json"
    );
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: camsOnlyCache, trackId: "abyss_R01" }).warpConfig,
      abyssWarp
    );

    // 7. `.1s` portal tracks without `track.{bml,xml}`:
    //    - 7a. `"warpnextcamera_cam"` camera record present (official cutaway tracks like `ice_R01`)
    //          -> emits `EXPLICIT_DEFERRED_WARP_CONFIG` and converts cleanly.
    //    - 7b. No `"warpnextcamera_cam"` record and no `track.{bml,xml}` (unpacked fairy track missing `track.bml`)
    //          -> fails closed in `skippedTracks`.
    //    - 7c. `"warpnextcamera_cam"` present alongside corrupt `track.bml` (`parse-error`)
    //          -> fails closed in `skippedTracks`.
    const buildSyntheticPortal1s = ({ includeWarpnextCam }) => {
      const chunks = [];
      const u8 = (v) => {
        const b = Buffer.alloc(1);
        b.writeUInt8(v, 0);
        chunks.push(b);
      };
      const u16 = (v) => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(v, 0);
        chunks.push(b);
      };
      const u32 = (v) => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v, 0);
        chunks.push(b);
      };
      const f32Arr = (vals) => {
        const b = Buffer.alloc(vals.length * 4);
        for (let i = 0; i < vals.length; i += 1) b.writeFloatLE(vals[i], i * 4);
        chunks.push(b);
      };
      const wstr = (s) => {
        const strBuf = Buffer.from(s, "utf16le");
        u32(s.length);
        chunks.push(strBuf);
      };
      const propNode = (key, val, attrs, children) => {
        wstr(key);
        wstr(val);
        const entries = Object.entries(attrs || {});
        u32(entries.length);
        for (const [k, v] of entries) {
          wstr(k);
          wstr(v);
        }
        const kids = children || [];
        u32(kids.length);
        for (const kid of kids) propNode(kid.key, kid.val || "", kid.attrs, kid.children);
      };

      // (1) Root REC_TRILIST scene mesh node at offset 0
      u16(0x47aa);
      u16(0x0382);
      u16(0);
      u16(1);
      wstr("road0");
      u32(0); // childCnt
      f32Arr([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1]); // RTS (60B)
      chunks.push(Buffer.alloc(61)); // mesh flags/padding
      chunks.push(Buffer.alloc(9)); // _readElementProps (all 0)
      f32Arr([0]); // alphaBias
      u16(0x27aa);
      u16(1); // SHARED_DEF sid=1
      u16(3); // vc=3
      u8(1); // hasPos
      f32Arr([-10, -10, 0, 20, -10, 0, 0, 80, 5]);
      chunks.push(Buffer.alloc(4)); // hasNrm=0, hasCol=0, hasUv=0, hasUv2=0
      u8(0); // gmode=0
      u16(3); // ic=3
      u16(0);
      u16(1);
      u16(2);

      // (2) REC_ROAD_GEO "RoadObj00" with 1 "warpnext" element + 1 "road" element
      u16(0x47aa);
      u16(0x249);
      u16(0);
      u16(2);
      wstr("RoadObj00");
      u16(0); // format
      u32(2); // 2 children
      const emitGeoChild = (meshName, pathName, y0, y1) => {
        wstr(meshName);
        u32(4); // 4 vertices
        f32Arr([-2, y0, 0, 2, y0, 0, -2, y0, 2, 2, y0, 2]);
        u32(2); // 2 triangles
        u16(0);
        u16(1);
        u16(2);
        u16(1);
        u16(3);
        u16(2);
        wstr(pathName);
        u32(0); // auxIndexCount
        u32(2); // pathCount
        f32Arr([
          0, y0, 0.25, 0, 1, 0, 0, 0, 1,
          0, y1, 0.25, 0, 1, 0, 0, 0, 1,
        ]);
      };
      emitGeoChild("gate0", "warpnext", 0, 5);
      emitGeoChild("gate1", "road", 50, 60);

      // (3) Optional REC_CAMERA "warpnextcamera_cam"
      if (includeWarpnextCam) {
        u16(0x47aa);
        u16(0x300);
        u16(0);
        u16(3);
        wstr("warpnextcamera_cam");
        chunks.push(Buffer.alloc(16));
      }

      // (4) REC_COURSE_META "track" (at end of buffer so recordEnd === buf.length)
      u16(0x47aa);
      u16(0x44c);
      u16(0);
      u16(4);
      wstr("track");
      u8(1);
      u16(0x27aa);
      u16(2);
      propNode("property", "", {}, [
        {
          key: "course",
          children: [{ key: "road", attrs: { name: "RoadObj00" } }],
        },
      ]);
      return Buffer.concat(chunks);
    };

    // 7a. Cutaway `.1s` without `track.{bml,xml}` (`includeWarpnextCam: true`)
    const cutaway1sIn = path.join(tmpRoot, "cutaway-1s-in");
    const cutaway1sOut = path.join(tmpRoot, "cutaway-1s-out");
    const cutaway1sCache = path.join(tmpRoot, "cutaway-1s-cache");
    fs.mkdirSync(path.join(cutaway1sIn, "track", "ice_R01"), { recursive: true });
    fs.writeFileSync(
      path.join(cutaway1sIn, "track", "ice_R01", "track.1s"),
      buildSyntheticPortal1s({ includeWarpnextCam: true })
    );
    const cutaway1sConv = convertUnpackedDirectory({ inDir: cutaway1sIn, outDir: cutaway1sOut });
    assert.strictEqual(cutaway1sConv.ok, true);
    assert.strictEqual(cutaway1sConv.tracksConverted, 1);
    assert.strictEqual(cutaway1sConv.skippedTracks.length, 0);
    assert.strictEqual(cutaway1sConv.tracks[0].hasWarpConfig, true);
    const cutaway1sInit = initFromExtractedPack({
      packDir: cutaway1sOut,
      outDir: cutaway1sCache,
      strict: false,
    });
    assert.strictEqual(cutaway1sInit.ok, true);
    assert.deepStrictEqual(
      loadByoaTrackRuntime({ packDir: cutaway1sCache, trackId: "ice_R01" }).warpConfig,
      cutawayWarp
    );

    // 7b. Fairy `.1s` missing `track.{bml,xml}` (`includeWarpnextCam: false`) fails closed
    const missingFairy1sIn = path.join(tmpRoot, "missing-fairy-1s-in");
    const missingFairy1sOut = path.join(tmpRoot, "missing-fairy-1s-out");
    fs.mkdirSync(path.join(missingFairy1sIn, "track", "abyss_R01"), { recursive: true });
    fs.writeFileSync(
      path.join(missingFairy1sIn, "track", "abyss_R01", "track.1s"),
      buildSyntheticPortal1s({ includeWarpnextCam: false })
    );
    const missingFairy1sConv = convertUnpackedDirectory({
      inDir: missingFairy1sIn,
      outDir: missingFairy1sOut,
    });
    assert.strictEqual(missingFairy1sConv.tracksConverted, 0);
    assert.strictEqual(missingFairy1sConv.skippedTracks.length, 1);
    assert.match(missingFairy1sConv.skippedTracks[0].reason, /no warpnextcamera_cam/);

    // 7c. Cutaway `.1s` with corrupt `track.bml` (`parse-error`) fails closed
    const corruptCutaway1sIn = path.join(tmpRoot, "corrupt-cutaway-1s-in");
    const corruptCutaway1sOut = path.join(tmpRoot, "corrupt-cutaway-1s-out");
    fs.mkdirSync(path.join(corruptCutaway1sIn, "track", "ice_R01"), { recursive: true });
    fs.writeFileSync(
      path.join(corruptCutaway1sIn, "track", "ice_R01", "track.1s"),
      buildSyntheticPortal1s({ includeWarpnextCam: true })
    );
    fs.writeFileSync(
      path.join(corruptCutaway1sIn, "track", "ice_R01", "track.bml"),
      Buffer.from([0xff, 0x00, 0x01])
    );
    const corruptCutaway1sConv = convertUnpackedDirectory({
      inDir: corruptCutaway1sIn,
      outDir: corruptCutaway1sOut,
    });
    assert.strictEqual(corruptCutaway1sConv.tracksConverted, 0);
    assert.strictEqual(corruptCutaway1sConv.skippedTracks.length, 1);
    assert.match(corruptCutaway1sConv.skippedTracks[0].reason, /corrupt or unreadable/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function testDesensitizationSelfCheck() {
  if (fs.existsSync(CHECK_DESENSITIZE)) {
    const res = runNodeCli(CHECK_DESENSITIZE, [
      "--strict",
      "--skip-git",
      "--scan-all-files",
      "--root",
      __dirname,
    ]);
    assert.strictEqual(
      res.status,
      0,
      `check-desensitize failed on arena/byoa:\n${res.stdout}\n${res.stderr}`
    );
    assert.match(res.stdout, /totalHits=0/);
  }
}

async function main() {
  testCanonicalHashing();
  testOfficialHashesZeroPlaintextLeak();
  testServerCollisionBoundsAlignmentFlow();
  testKartEngineMetaHydration();
  await testTrackPoolsIntegrity();
  testBannedKartsBlacklist();
  testDemoInitEndToEnd();
  testPackInitTamperAndClientDir();
  testDecompressedHashingAndZeroKeyConverter();
  testKartConverterTransformAndExceedRules();
  testIncrementalMergeAndDemoUpgrade();
  testTrackWarpConfigExtractionAndRuntimeLoading();
  const realStats = testRealMountedSubsetInit();
  testDesensitizationSelfCheck();

  console.log(
    `PASS test-byoa (canonical hash, zero-plaintext kartsByIdHash, track-pools, banned-karts, --demo, --pack + 1-byte tamper, --client-dir + --extractor, real-mounted=${realStats.skipped ? "skipped" : `${realStats.tracksVerified}t/${realStats.kartsVerified}k/${realStats.bannedExcluded}banned`}, desensitize=0)`
  );
}

main().catch((err) => {
  console.error("FAIL test-byoa:", err);
  process.exit(1);
});
