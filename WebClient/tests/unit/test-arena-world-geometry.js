#!/usr/bin/env node
"use strict";

/*
 * Unit & live-WASM parity tests for Data-First Pure-Physics Track World &
 * In-Sandbox Optional Geometry Engine (`WebClient/public/engine/arena-world-geometry.js`):
 *   1. KTRK v2 extraction: keeps ONLY physics-collidable + event/special/movable meshes,
 *      strips decorative non-collidable props, strips all names/UVs, and preserves mirrorX winding.
 *   2. Exact ray distance & face-normal parity vs live `rekart_phys.wasm` `queryTrackRay`
 *      (both mirrorX=false and mirrorX=true, plus VERTICAL_GATE |nz| >= 0.65).
 *   3. Anonymized full branching `courseGraph` extraction (forks, shortcuts, gate widths, zero names).
 *   4. Compact binary codecs (`RKW3` TrackWorld + `RKD1` DynamicWorld) bit-exact round-trip.
 *   5. No single-nearest-hit restriction: stacked multi-layer overpass `queryRaysAllBatch` &
 *      multi-layer `queryHeightfieldBatch(..., { allHits: true, zMin, zMax })` with surface/event semantics.
 *   6. Zero-ray & non-ray freedom: lazy BVH (`hasSpatialIndex() === false` until spatial query),
 *      `queryAabbTriangles`, `querySphereOverlap`, `queryNearestPoint`, `queryCourseNearest({ allBranches })`.
 *   7. Dynamic obstacles (default AABB proxy + opt-in exact triangles) & movable track surface override.
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { pathToFileURL } = require("node:url");

const WEBCLIENT = path.resolve(__dirname, "..", "..");
const WASM_PATH = path.join(WEBCLIENT, "public", "assets", "rekart_phys.wasm");
const DEMO_KART_PATH = path.join(WEBCLIENT, "public", "assets", "demo-pack", "karts", "demo_kart.json");

function near(a, b, eps = 1e-4, label = "") {
  assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${a} ~= ${b} (eps=${eps})`);
}

function wrapKtkz(raw) {
  const compressed = zlib.deflateRawSync(raw);
  const container = Buffer.alloc(8 + compressed.length);
  container.write("KTKZ", 0, "ascii");
  container.writeUInt32LE(raw.length, 4);
  compressed.copy(container, 8);
  return new Uint8Array(container);
}

function buildMultiMeshKtrk(meshDefs) {
  let totalVerts = 0;
  let totalTris = 0;
  let bodyBytes = 0;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const m of meshDefs) {
    totalVerts += m.vertices.length;
    totalTris += m.indices.length / 3;
    bodyBytes += 204 + m.vertices.length * 20 + m.indices.length * 4;
    for (const v of m.vertices) {
      if (v[0] < minX) minX = v[0];
      if (v[1] < minY) minY = v[1];
      if (v[2] < minZ) minZ = v[2];
      if (v[0] > maxX) maxX = v[0];
      if (v[1] > maxY) maxY = v[1];
      if (v[2] > maxZ) maxZ = v[2];
    }
  }

  const raw = Buffer.alloc(44 + bodyBytes);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(meshDefs.length, 8);
  raw.writeUInt32LE(totalVerts, 12);
  raw.writeUInt32LE(totalTris, 16);
  const bMin = [minX, minY, minZ];
  const bMax = [maxX, maxY, maxZ];
  for (let axis = 0; axis < 3; axis += 1) {
    raw.writeFloatLE(bMin[axis], 20 + axis * 4);
    raw.writeFloatLE(bMax[axis], 32 + axis * 4);
  }

  let off = 44;
  let flagCollidableCount = 0;
  for (const m of meshDefs) {
    raw.write(String(m.name || "MESH").slice(0, 95), off, 96, "ascii");
    raw.write(String(m.texture || "TEX").slice(0, 95), off + 96, 96, "ascii");
    const flags = m.collidable ? 1 : 0;
    if (flags & 1) flagCollidableCount += 1;
    raw.writeUInt32LE(flags, off + 192);
    raw.writeUInt32LE(m.vertices.length, off + 196);
    raw.writeUInt32LE(m.indices.length, off + 200);
    off += 204;
    for (const v of m.vertices) {
      raw.writeFloatLE(v[0], off);
      raw.writeFloatLE(v[1], off + 4);
      raw.writeFloatLE(v[2], off + 8);
      raw.writeFloatLE(v[3] || 0, off + 12);
      raw.writeFloatLE(v[4] || 0, off + 16);
      off += 20;
    }
    for (const idx of m.indices) {
      raw.writeUInt32LE(idx, off);
      off += 4;
    }
  }

  assert.strictEqual(off, raw.length);
  return { raw, bMin, bMax, totalVerts, totalTris, flagCollidableCount };
}

async function main() {
  const geom = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "arena-world-geometry.js")).href
  );
  const arenaMod = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "arena-engine-adapter.js")).href
  );
  const trackCodec = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-track.js")).href
  );

  // 1. Multi-layer track with:
  //    - mesh 0: collidable lower road at z=0 (surfaceCode=NONE)
  //    - mesh 1: decorative skybox prop (collidable=false, no event) -> MUST BE STRIPPED
  //    - mesh 2: collidable upper overpass at z=10 (surfaceCode=JM, eventKind=2)
  //    - mesh 3: non-collidable event boost-pad trigger at z=10.5 (surfaceCode=BS, eventKind=4)
  //    - mesh 4: collidable tilted wall at x=12 (normal.z=0 -> filtered by VERTICAL_GATE)
  const ktrk = buildMultiMeshKtrk([
    {
      name: "SECRET_ROAD_LOWER",
      texture: "secret_asphalt.png",
      collidable: true,
      vertices: [
        [-20, -20, 0, 0, 0],
        [20, -20, 0, 1, 0],
        [20, 20, 0, 1, 1],
        [-20, 20, 0, 0, 1],
      ],
      indices: [0, 1, 2, 0, 2, 3],
    },
    {
      name: "DECOR_TREE_PROP",
      texture: "secret_tree.png",
      collidable: false,
      vertices: [
        [-5, -5, 25, 0, 0],
        [5, -5, 25, 1, 0],
        [0, 5, 25, 0.5, 1],
      ],
      indices: [0, 1, 2],
    },
    {
      name: "OVERPASS_JUMP",
      texture: "secret_overpass.png",
      collidable: true,
      vertices: [
        [-10, -10, 10, 0, 0],
        [10, -10, 10, 1, 0],
        [10, 10, 10, 1, 1],
        [-10, 10, 10, 0, 1],
      ],
      indices: [0, 1, 2, 0, 2, 3],
    },
    {
      name: "EVENT_BOOST_PAD",
      texture: "secret_boost.png",
      collidable: false,
      vertices: [
        [-6, -6, 10.5, 0, 0],
        [6, -6, 10.5, 1, 0],
        [6, 6, 10.5, 1, 1],
        [-6, 6, 10.5, 0, 1],
      ],
      indices: [0, 1, 2, 0, 2, 3],
    },
    {
      name: "SIDE_WALL",
      texture: "secret_wall.png",
      collidable: true,
      vertices: [
        [12, -20, 0, 0, 0],
        [12, 20, 0, 1, 0],
        [12, 20, 8, 1, 1],
        [12, -20, 8, 0, 1],
      ],
      indices: [0, 1, 2, 0, 2, 3],
    },
  ]);

  const meshProperties = [
    { index: 2, surface: "JM10", eventKind: geom.ARENA_SURFACE_EVENT.JM_IMPULSE, eventV: [12, 0, 0, 0], railSurface: "highSpeed" },
    { index: 3, surface: "BS01", eventKind: geom.ARENA_SURFACE_EVENT.BS_IMPULSE, eventV: [30, 0, 0, 0] },
  ];

  // Branching course graph with fork (node 0 -> [1 (main), 2 (shortcut)])
  const rawGraph = {
    startElementId: 0,
    finishElementId: 0,
    nameTable: ["SECRET_NODE_NAME"],
    source: "internal_secret_source",
    elements: [
      {
        id: 0,
        name: "start_secret",
        nodeName: "en00",
        finishGate: true,
        next: [1, 2],
        flags: { branchFork: true, hasRail: false, official: true },
        length: 20,
        roadIndex: 0,
        path: [[0, -10, 0], [0, 0, 0]],
        gate: {
          tangent: [0, 1, 0],
          triA: [[-8, -10, 0], [8, -10, 0], [8, -10, 4]],
          triB: [[8, -10, 4], [-8, -10, 4], [-8, -10, 0]],
        },
      },
      {
        id: 1,
        name: "main_secret",
        nodeName: "en01",
        finishGate: false,
        next: [0],
        flags: { branchFork: false, hasRail: false, official: true },
        length: 20,
        roadIndex: 0,
        path: [[0, 0, 0], [0, 15, 0]],
        gate: null,
      },
      {
        id: 2,
        name: "shortcut_secret",
        nodeName: "en02",
        finishGate: false,
        next: [3],
        flags: { branchFork: false, hasRail: true, official: true },
        length: 18,
        roadIndex: 1,
        path: [[0, 0, 10], [8, 12, 10]],
        gate: null,
      },
      {
        id: 3,
        name: "warpnext:in:portal_secret",
        nodeName: "en03",
        finishGate: false,
        next: [0],
        flags: { branchFork: false, hasRail: false, official: true },
        length: 10,
        roadIndex: 1,
        path: [[8, 12, 10], [16, 18, 10]],
        gate: null,
      },
    ],
  };

  const transform = { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false };
  const world = geom.extractStaticTrackWorld({
    trackId: "test_overpass_branch",
    ktkzRawBytes: ktrk.raw,
    transform,
    meshProperties,
    graphJson: rawGraph,
    routeSections: [{ id: 0, points: [[0, -10, 0], [0, 15, 0]], next: [0], prev: [0], surfaceTag: "normal" }],
    startPose: { position: [0, -8, 0.25], orientation: [1, 0, 0, 0], forward: [0, 1, 0], right: [1, 0, 0], up: [0, 0, 1] },
    laps: 2,
  });

  // Verify decorative mesh 1 was stripped (4 physics/event meshes kept out of 5)
  assert.strictEqual(world.schema, geom.ARENA_WORLD_SCHEMA);
  assert.strictEqual(world.meshes.length, 4, "decorative non-collidable mesh must be stripped");
  assert.strictEqual(world.triangleCount, 8, "only 4 quads = 8 triangles kept");
  const serializedStr = JSON.stringify({ meshes: world.meshes, courseGraph: world.courseGraph });
  for (const forbidden of ["SECRET_ROAD_LOWER", "DECOR_TREE_PROP", "secret_asphalt", "start_secret", "en00", "SECRET_NODE_NAME", "warpnext", "portal_secret"]) {
    assert.strictEqual(serializedStr.includes(forbidden), false, `anonymized world must not contain "${forbidden}"`);
  }

  // Verify full branching courseGraph preserved both branches, gate width = 16, and anonymized isPortal boolean
  assert.strictEqual(world.courseGraph.elementCount, 4);
  assert.deepStrictEqual(world.courseGraph.elements[0].next, [1, 2]);
  assert.strictEqual(world.courseGraph.elements[0].branchFork, true);
  assert.strictEqual(world.courseGraph.elements[0].isPortal, false);
  assert.strictEqual(world.courseGraph.elements[2].isPortal, false);
  assert.strictEqual(world.courseGraph.elements[3].isPortal, true, "warpnext:* element must expose anonymized isPortal=true");
  near(world.courseGraph.elements[0].gate.width, 16, 1e-4, "gate width");
  assert.deepStrictEqual(world.courseGraph.elements[2].prev, [0]);

  // 2. Binary codec round-trip (`RKW3`)
  const binWorld = geom.encodeTrackWorldBinary(world);
  const decodedWorld = geom.decodeTrackWorldBinary(binWorld);
  assert.strictEqual(decodedWorld.triangleCount, world.triangleCount);
  assert.deepStrictEqual(Array.from(decodedWorld.positions), Array.from(world.positions));
  assert.deepStrictEqual(Array.from(decodedWorld.indices), Array.from(world.indices));
  assert.deepStrictEqual(Array.from(decodedWorld.triMeshIds), Array.from(world.triMeshIds));
  assert.deepStrictEqual(decodedWorld.courseGraph.elements[0].next, [1, 2]);
  assert.strictEqual(decodedWorld.courseGraph.elements[0].isPortal, false);
  assert.strictEqual(decodedWorld.courseGraph.elements[3].isPortal, true, "isPortal must survive RKW3 binary round-trip");

  // 3. Lazy BVH (zero-ray samplers incur 0 BVH build!)
  const qe = geom.createSandboxWorldQueryEngine(decodedWorld);
  assert.strictEqual(qe.hasSpatialIndex(), false, "BVH must remain unbuilt before spatial query");
  const branchNear = qe.queryCourseNearest([7, 11, 10], { allBranches: true });
  assert.strictEqual(branchNear.elementId, 2, "allBranches must find shortcut node 2");
  assert.strictEqual(branchNear.isPortal, false);
  const portalNear = qe.queryCourseNearest([15, 17, 10], { allBranches: true });
  assert.strictEqual(portalNear.elementId, 3, "allBranches must find portal node 3");
  assert.strictEqual(portalNear.isPortal, true, "queryCourseNearest must propagate isPortal=true");
  assert.strictEqual(qe.hasSpatialIndex(), false, "courseGraph query must NOT build triangle BVH");

  // 4. All-Hits Multi-Layer Raycast (no single-nearest-hit limit!) + surface/event semantics
  const allRayHits = qe.queryRaysAllBatch([[0, 0, 30]], [[0, 0, -1]], 50);
  assert.strictEqual(qe.hasSpatialIndex(), true, "spatial ray query builds lazy BVH");
  assert.strictEqual(allRayHits.length, 1);
  // Expect 3 hits: boost pad (z=10.5, d=19.5), overpass (z=10, d=20), lower road (z=0, d=30)
  // Decorative mesh at z=25 was stripped so it must NOT appear!
  assert.strictEqual(allRayHits[0].length, 3, `expected 3 stacked hits, got ${allRayHits[0].length}`);
  near(allRayHits[0][0].distance, 19.5, 1e-4, "hit 0 boost pad distance");
  assert.strictEqual(allRayHits[0][0].layer, geom.ARENA_GEOMETRY_LAYER.STATIC_EVENT);
  assert.strictEqual(allRayHits[0][0].surfaceCode, geom.ARENA_SURFACE_CODE.BS);
  assert.strictEqual(allRayHits[0][0].eventKind, geom.ARENA_SURFACE_EVENT.BS_IMPULSE);

  near(allRayHits[0][1].distance, 20.0, 1e-4, "hit 1 overpass distance");
  assert.strictEqual(allRayHits[0][1].surfaceCode, geom.ARENA_SURFACE_CODE.JM);
  assert.strictEqual(allRayHits[0][1].railSurfaceId, geom.ARENA_RAIL_SURFACE.HIGH_SPEED);

  near(allRayHits[0][2].distance, 30.0, 1e-4, "hit 2 lower road distance");
  assert.strictEqual(allRayHits[0][2].surfaceCode, geom.ARENA_SURFACE_CODE.NONE);

  // Multi-layer heightfield with zMin/zMax window
  const hfAll = qe.queryHeightfieldBatch([[0, 0, 0]], { zRefOffset: 30, maxDrop: 50, allHits: true });
  assert.strictEqual(hfAll[0].length, 3);
  near(hfAll[0][0].z, 10.5, 1e-4, "hf layer 0");
  near(hfAll[0][2].z, 0.0, 1e-4, "hf layer 2");

  const hfWindow = qe.queryHeightfieldBatch([[0, 0, 0]], {
    zRefOffset: 30,
    maxDrop: 50,
    allHits: true,
    zMin: -1,
    zMax: 5,
  });
  assert.strictEqual(hfWindow[0].length, 1, "zMin/zMax must isolate lower road under overpass");
  near(hfWindow[0][0].z, 0.0, 1e-4, "isolated lower road z");

  // VERTICAL_GATE flag (|nz| >= 0.65) filters out vertical wall at x=12
  const wallHitNoGate = qe.queryRaysBatch([[0, 0, 2]], [[1, 0, 0]], 30, geom.ARENA_RAY_FLAGS.NONE);
  assert.strictEqual(wallHitNoGate[0].hit, true);
  near(wallHitNoGate[0].distance, 12, 1e-4, "horizontal ray hits wall");
  const wallHitVGate = qe.queryRaysBatch([[0, 0, 2]], [[1, 0, 0]], 30, geom.ARENA_RAY_FLAGS.VERTICAL_GATE);
  assert.strictEqual(wallHitVGate[0].hit, false, "VERTICAL_GATE must reject vertical wall");

  // 5. Non-ray primitives: queryAabbTriangles, querySphereOverlap, queryNearestPoint
  const aabbTris = qe.queryAabbTriangles([-2, -2, 9.5], [2, 2, 11], { layerMask: geom.ARENA_GEOMETRY_LAYER.ALL });
  assert.ok(aabbTris.length >= 2, "AABB around overpass+boost pad must return triangles");
  assert.ok(aabbTris.some((t) => t.eventKind === geom.ARENA_SURFACE_EVENT.BS_IMPULSE));

  const sphereHits = qe.querySphereOverlap([10, 0, 2], 3.0);
  assert.ok(sphereHits.length >= 1, "sphere overlap must detect wall 2m away");
  near(sphereHits[0].distance, 2.0, 1e-4, "sphere overlap distance to wall");

  const nearestPt = qe.queryNearestPoint([9.5, 0, 2], { maxDist: 10 });
  assert.strictEqual(nearestPt.hit, true);
  near(nearestPt.distance, 2.0, 1e-4, "nearest point is lower road at z=0 (dist=2.0 vs wall 2.5)");

  // 6. Dynamic obstacles (default AABB proxy + opt-in exact triangles) + movable override + RKD1 round-trip
  const fakeObsRuntime = {
    obstacles: [{ colStart: 0, colEnd: 1 }],
    collidableMeshes: [{ worldTriOffset: 0, triCount: 1 }],
    // Single triangle blocking y=5 plane at z in [0..4], x in [-3..3]
    collidableTriangles: Float32Array.from([-3, 5, 0, 3, 5, 0, 0, 5, 4]),
    collidableTriangleMeta: Float32Array.from([2, 0, 0, 2]),
    collidableTriangleCount: 1,
    // Movable surface overrides original mesh 2 (overpass at z=10) and moves it to z=14!
    movableTrackTriCount: 2,
    movableTrackTriangles: Float32Array.from([
      -10, -10, 14, 10, -10, 14, 10, 10, 14,
      -10, -10, 14, 10, 10, 14, -10, 10, 14,
    ]),
    movableTrackVel: Float32Array.from([0, 0, 3, 0, 0, 3]),
    movableTrackMeshIndices: Uint32Array.from([2, 2]),
    eventTriangleCount: 0,
    events: [],
    eventTriangles: new Float32Array(0),
  };

  // Default (no opt-in): AABB proxy present, triangles null
  const dynDefaultRaw = geom.extractDynamicWorldSnapshot(fakeObsRuntime, {
    timeMs: 320,
    includeObstacleTriangles: false,
  });
  const dynDefault = geom.decodeDynamicWorldBinary(geom.encodeDynamicWorldBinary(dynDefaultRaw));
  assert.strictEqual(dynDefault.dynamicObstacles.count, 1);
  assert.strictEqual(dynDefault.dynamicObstacles.hasTriangles, false);
  assert.strictEqual(dynDefault.dynamicObstacles.triangles, null);
  near(dynDefault.dynamicObstacles.items[0].velocity[0], 2, 1e-4, "obstacle AABB velocity");

  qe.setDynamicWorld(dynDefault);
  const obsRayAabb = qe.queryRaysBatch([[0, 0, 1]], [[0, 1, 0]], 20);
  assert.strictEqual(obsRayAabb[0].hit, true, "default AABB mode must still hit dynamic obstacle");
  assert.strictEqual(obsRayAabb[0].layer, geom.ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE);
  assert.strictEqual(obsRayAabb[0].isAabbProxy, true);
  near(obsRayAabb[0].distance, 5.0, 1e-4, "AABB proxy hit distance");

  // Verify movable override skipped stale static overpass at z=10 and hit moving bridge at z=14!
  const movRay = qe.queryRaysAllBatch([[0, 0, 30]], [[0, 0, -1]], 50, {
    layerMask: geom.ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE,
  });
  assert.strictEqual(movRay[0].length, 2, "stale static overpass at z=10 must be skipped when movable override active");
  near(movRay[0][0].distance, 16.0, 1e-4, "movable bridge at z=14");
  assert.strictEqual(movRay[0][0].layer, geom.ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE);
  near(movRay[0][0].velocity[2], 3.0, 1e-4, "movable bridge velocity");
  near(movRay[0][1].distance, 30.0, 1e-4, "lower road at z=0");

  // Opt-in subscribe: exact dynamic obstacle triangles delivered via RKD1 binary codec
  const dynOptInRaw = geom.extractDynamicWorldSnapshot(fakeObsRuntime, {
    timeMs: 320,
    includeObstacleTriangles: true,
  });
  const dynOptIn = geom.decodeDynamicWorldBinary(geom.encodeDynamicWorldBinary(dynOptInRaw));
  assert.strictEqual(dynOptIn.dynamicObstacles.hasTriangles, true);
  assert.strictEqual(dynOptIn.dynamicObstacles.triangles.length, 9);
  qe.setDynamicWorld(dynOptIn);
  // Ray at x=2.5, z=3 misses triangle peak (0,5,4) even though it's inside the AABB [-3..3, 5, 0..4]!
  const missCorner = qe.queryRaysBatch([[2.5, 0, 3]], [[0, 1, 0]], 20);
  assert.strictEqual(missCorner[0].hit, false, "opt-in exact triangle mode must accurately miss empty corner of AABB");
  const hitCenter = qe.queryRaysBatch([[0, 0, 1]], [[0, 1, 0]], 20);
  assert.strictEqual(hitCenter[0].hit, true);
  assert.strictEqual(hitCenter[0].isAabbProxy, undefined);
  near(hitCenter[0].distance, 5.0, 1e-4, "exact dynamic obstacle triangle hit distance");

  // 7. Live `rekart_phys.wasm` raycast parity (both mirrorX=false and mirrorX=true!)
  if (fs.existsSync(WASM_PATH) && fs.existsSync(DEMO_KART_PATH)) {
    const wasmBytes = fs.readFileSync(WASM_PATH);
    const wasmSha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
    const demoKart = JSON.parse(fs.readFileSync(DEMO_KART_PATH, "utf8"));

    for (const mirrorX of [false, true]) {
      const rampKtrk = buildMultiMeshKtrk([
        {
          name: "RAMP",
          texture: "road",
          collidable: true,
          vertices: [
            [0, 0, 0, 0, 0],
            [40, 0, 4, 1, 0],
            [40, 40, 4, 1, 1],
            [0, 40, 0, 0, 1],
          ],
          indices: [0, 1, 2, 0, 2, 3],
        },
      ]);
      const entry = {
        id: `parity_${mirrorX ? "m" : "n"}`,
        ktkz: "tracks/parity.ktkz",
        textures: null,
        archive: null,
        meshCount: 1,
        vertexCount: 4,
        triangleCount: 2,
        collidableMeshCount: 1,
        bounds: { min: rampKtrk.bMin, max: rampKtrk.bMax },
        cMin: rampKtrk.bMin,
        cMax: rampKtrk.bMax,
        cGroundZ: 0,
        mirrorX,
      };
      const sidecarBytes = trackCodec.buildTrackSidecar({
        trackId: entry.id,
        entry,
        properties: null,
        meshProperties: [],
        railBlob: null,
        playable: true,
        isDefault: true,
      }).bytes;
      const tf = trackCodec.trackSceneTransform(entry);
      const parityWorld = geom.extractStaticTrackWorld({
        trackId: entry.id,
        ktkzRawBytes: rampKtrk.raw,
        transform: tf,
        meshProperties: [],
        routeSections: [{ id: 0, points: [[0, -10, 2], [0, 10, 2]], next: [], prev: [], surfaceTag: "normal" }],
      });

      const eng = await arenaMod.createArenaEngine({
        engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
        engineSha256: wasmSha,
        staticGeometry: parityWorld,
        backendContext: {
          purpose: "product",
          wasmBytes,
          sha256: (b) => crypto.createHash("sha256").update(b).digest("hex"),
          expected: { sha256: wasmSha },
          kart: {
            id: "demo_kart",
            core: demoKart.core,
            runtime: demoKart.runtime,
            geometry: demoKart.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
          },
          track: {
            id: entry.id,
            ktkzBytes: wrapKtkz(rampKtrk.raw),
            sidecarBytes,
            startPose: {
              position: [0, 0, 5],
              orientation: [1, 0, 0, 0],
              velocity: [0, 0, 0],
              forward: [0, -1, 0],
              right: [1, 0, 0],
              up: [0, 0, 1],
              bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            },
            lapCount: 1,
          },
          query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
          ground: { enabled: true },
          race: { lapCount: 1 },
        },
      });
      await eng.init();
      const wasmHit = eng.backend.queryTrackRay([5, 5, 20], [0, 0, -1], 50, 0);
      const jsEngine = geom.createSandboxWorldQueryEngine(parityWorld);
      const jsHit = jsEngine.queryRaysBatch([[5, 5, 20]], [[0, 0, -1]], 50, 0)[0];
      assert.strictEqual(jsHit.hit, wasmHit.hit, `mirrorX=${mirrorX} hit mismatch`);
      near(jsHit.distance, wasmHit.distance, 1e-4, `mirrorX=${mirrorX} distance parity`);
      for (let a = 0; a < 3; a += 1) {
        near(jsHit.normal[a], wasmHit.normal[a], 1e-4, `mirrorX=${mirrorX} normal[${a}] parity`);
      }
      eng.dispose();
    }
  }

  // 8. Zig WASM SIMD128 BVH (`arena_bvh.wasm`) parity vs JS BVH + movable-surface skip parity + <1ms 2048-ray speed
  {
    // Parity on multi-layer decodedWorld with movable-surface override active
    const qeWasm = geom.createSandboxWorldQueryEngine(decodedWorld, { useWasmBvh: true });
    const qeJs = geom.createSandboxWorldQueryEngine(decodedWorld, { useWasmBvh: false });
    qeWasm.prepareSpatialIndex();
    assert.strictEqual(qeWasm.hasWasmBvh(), true, "arena_bvh.wasm must load & activate in WASM SIMD mode");
    assert.strictEqual(qeJs.hasWasmBvh(), false, "useWasmBvh:false must stay on JS BVH");

    qeWasm.setDynamicWorld(dynOptIn);
    qeJs.setDynamicWorld(dynOptIn);

    const testOrigins = [
      [0, 0, 30],
      [0, 0, 2],
      [2.5, 0, 3],
      [0, 0, 1],
      [-5, 5, 15],
    ];
    const testDirs = [
      [0, 0, -1],
      [1, 0, 0],
      [0, 1, 0],
      [0, 1, 0],
      [0.3, -0.2, -0.9327],
    ];
    const wHits = qeWasm.queryRaysBatch(testOrigins, testDirs, 50, 0);
    const jHits = qeJs.queryRaysBatch(testOrigins, testDirs, 50, 0);
    assert.strictEqual(wHits.length, jHits.length);
    for (let i = 0; i < wHits.length; i += 1) {
      assert.strictEqual(wHits[i].hit, jHits[i].hit, `WASM vs JS hit[${i}] mismatch`);
      if (wHits[i].hit) {
        near(wHits[i].distance, jHits[i].distance, 1e-4, `WASM vs JS dist[${i}]`);
        assert.strictEqual(wHits[i].layer, jHits[i].layer, `WASM vs JS layer[${i}]`);
      }
    }

    // Flat Float32Array + packed:true parity & < 1ms 2048-ray benchmark on 4,000-tri wavy corridor
    const cols = 40;
    const rows = 50;
    const verts = [];
    const idxs = [];
    for (let r = 0; r <= rows; r += 1) {
      for (let c = 0; c <= cols; c += 1) {
        const x = (c - cols / 2) * 1.2;
        const y = r * 4.0;
        const z = Math.sin(r * 0.15) * 1.5 + (Math.abs(c - cols / 2) > cols * 0.42 ? 3.5 : 0);
        verts.push([x, y, z, 0, 0]);
      }
    }
    const stride = cols + 1;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const a = r * stride + c;
        const b = a + 1;
        const d = a + stride;
        const e = d + 1;
        idxs.push(a, b, e, a, e, d);
      }
    }
    const benchKtrk = buildMultiMeshKtrk([
      { name: "BENCH_CORRIDOR", texture: "t", collidable: true, vertices: verts, indices: idxs },
    ]);
    const benchWorld = geom.extractStaticTrackWorld({
      trackId: "bvh_bench_4k",
      ktkzRawBytes: benchKtrk.raw,
      transform: { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false },
      meshProperties: [],
      routeSections: [{ id: 0, points: [[0, 0, 0], [0, 200, 0]], next: [], prev: [], surfaceTag: "normal" }],
    });
    const bwWasm = geom.createSandboxWorldQueryEngine(benchWorld, { useWasmBvh: true });
    const bwJs = geom.createSandboxWorldQueryEngine(benchWorld, { useWasmBvh: false });
    bwWasm.prepareSpatialIndex();
    bwJs.prepareSpatialIndex();
    const rayCount = 2048;
    const flatOrigins = new Float32Array(rayCount * 3);
    const flatDirs = new Float32Array(rayCount * 3);
    for (let i = 0; i < rayCount; i += 1) {
      const yaw = ((i % 64) / 64 - 0.5) * Math.PI * 1.1;
      const pitch = (Math.floor(i / 64) / 31 - 0.55) * 0.7;
      flatOrigins[i * 3] = 0;
      flatOrigins[i * 3 + 1] = 20;
      flatOrigins[i * 3 + 2] = 1.2;
      const cp = Math.cos(pitch);
      flatDirs[i * 3] = Math.sin(yaw) * cp;
      flatDirs[i * 3 + 1] = Math.cos(yaw) * cp;
      flatDirs[i * 3 + 2] = Math.sin(pitch);
    }
    const packedWasm = bwWasm.queryRaysBatch(flatOrigins, flatDirs, 120, { flags: 0, packed: true });
    const packedJs = bwJs.queryRaysBatch(flatOrigins, flatDirs, 120, { flags: 0, packed: true });
    assert.strictEqual(packedWasm.count, rayCount);
    assert.strictEqual(packedJs.count, rayCount);
    let maxDistDiff = 0;
    let hitCount = 0;
    for (let i = 0; i < rayCount; i += 1) {
      const wHit = packedWasm.distances[i] >= 0;
      const jHit = packedJs.distances[i] >= 0;
      assert.strictEqual(wHit, jHit, `2048-ray packed hit[${i}] mismatch`);
      if (wHit) {
        hitCount += 1;
        const diff = Math.abs(packedWasm.distances[i] - packedJs.distances[i]);
        if (diff > maxDistDiff) maxDistDiff = diff;
      }
    }
    assert.ok(hitCount > 500, `expected > 500 hits on bench corridor, got ${hitCount}`);
    assert.ok(maxDistDiff < 1e-3, `WASM vs JS 2048-ray maxDistDiff=${maxDistDiff}`);
    // Warmed 2048-ray packed query latency sanity check (target < 1ms on modern CPU; allow generous 5ms CI guardrail)
    const { performance: perf } = require("node:perf_hooks");
    for (let w = 0; w < 3; w += 1) {
      bwWasm.queryRaysBatch(flatOrigins, flatDirs, 120, { flags: 0, packed: true });
    }
    const t0 = perf.now();
    const iters = 10;
    for (let w = 0; w < iters; w += 1) {
      bwWasm.queryRaysBatch(flatOrigins, flatDirs, 120, { flags: 0, packed: true });
    }
    const avgMs = (perf.now() - t0) / iters;
    assert.ok(avgMs < 5.0, `WASM SIMD BVH 2048-ray avg=${avgMs.toFixed(3)}ms exceeded 5ms guardrail`);

    // T2 Regression: NaN origins must return miss (-1) identically on both WASM SIMD BVH and JS BVH
    const nanOrig = new Float32Array([Number.NaN, Number.NaN, Number.NaN]);
    const nanDir = new Float32Array([0, 0, -1]);
    const nanW = bwWasm.queryRaysBatch(nanOrig, nanDir, 100, { flags: 0, packed: true });
    const nanJ = bwJs.queryRaysBatch(nanOrig, nanDir, 100, { flags: 0, packed: true });
    assert.strictEqual(nanW.triangles[0], -1, "WASM BVH must reject NaN origin as miss");
    assert.strictEqual(nanW.distances[0], -1, "WASM BVH must return distance=-1 on NaN origin");
    assert.strictEqual(nanJ.triangles[0], -1, "JS BVH must reject NaN origin as miss");
    assert.strictEqual(nanJ.distances[0], -1, "JS BVH must return distance=-1 on NaN origin");

    // T2 Regression: queryHeightfieldBatch(..., { packed: true }) must return packed object on JS fallback & dynamic-only layerMask
    const hfPts = new Float32Array([0, 0, 0, 5, 5, 0]);
    const hfPackedJs = qeJs.queryHeightfieldBatch(hfPts, { zRefOffset: 30, maxDrop: 50, packed: true });
    assert.strictEqual(hfPackedJs.count, 2);
    assert.ok(hfPackedJs.z instanceof Float32Array && Number.isFinite(hfPackedJs.z[0]));
    const hfPackedDynOnly = qeWasm.queryHeightfieldBatch(hfPts, {
      zRefOffset: 30,
      maxDrop: 50,
      layerMask: geom.ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE,
      packed: true,
    });
    assert.strictEqual(hfPackedDynOnly.count, 2);
    assert.ok(hfPackedDynOnly.z instanceof Float32Array);
    near(hfPackedDynOnly.z[0], 14.0, 1e-4, "dynamic-only packed heightfield must hit movable bridge at z=14");
  }

  console.log("PASS test-arena-world-geometry (extract+strip, isPortal, mirrorX WASM parity, WASM SIMD128 BVH, branching graph, RKW3/RKD1 codecs, all-hits, non-ray, dynamic obstacles & movable override)");
}

main().catch((err) => {
  console.error("FAIL test-arena-world-geometry:", err);
  process.exit(1);
});
