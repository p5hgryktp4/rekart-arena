const __WEBCLIENT_DIR__ = require("path").resolve(__dirname, "..", "..");
﻿const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const WEB_ROOT = __WEBCLIENT_DIR__;
const BUILD_WASM_PATH = path.join(WEB_ROOT, "rekart_phys", "build", "rekart_phys.wasm");
const PRODUCT_WASM_PATH = path.join(WEB_ROOT, "public", "assets", "rekart_phys.wasm");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : (fs.existsSync(BUILD_WASM_PATH) ? BUILD_WASM_PATH : PRODUCT_WASM_PATH);
const ASSETS = path.join(WEB_ROOT, "public", "assets");
const RAIL_PATH = path.join(ASSETS, "rail-polyline.json");

if (!fs.existsSync(WASM_PATH)) {
  throw new Error(`rekart_phys core wasm not found at ${WASM_PATH}`);
}

const railBlob = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-rail-blob.js"));

const u32 = (value) => value >>> 0;
const f32 = (value) => Math.fround(value);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function near(actual, expected, tolerance, label) {
  assert.ok(Number.isFinite(actual), `${label}: non-finite ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} vs ${expected}`);
}

function nearVec(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < actual.length; i++) {
    near(actual[i], expected[i], tolerance, `${label}[${i}]`);
  }
}

function loadRailBlob(exports, bytes) {
  const pointer = u32(exports.rekart_phys_rail_staging_ptr());
  const capacity = u32(exports.rekart_phys_rail_staging_capacity());
  assert.ok(bytes.length > 0 && bytes.length <= capacity,
    `rail blob ${bytes.length} > staging ${capacity}`);
  new Uint8Array(exports.memory.buffer, pointer, bytes.length).set(bytes);
  return u32(exports.rekart_phys_rail_load_blob(pointer, bytes.length));
}

function gateCross(element, reverse = false, distance = 1.0) {
  const point = element.path[0];
  const tangent = element.gate.tangent;
  const direction = reverse ? -1 : 1;
  return [
    [
      point[0] - tangent[0] * distance * direction,
      point[1] - tangent[1] * distance * direction,
      point[2] - tangent[2] * distance * direction,
    ],
    [
      point[0] + tangent[0] * distance * direction,
      point[1] + tangent[1] * distance * direction,
      point[2] + tangent[2] * distance * direction,
    ],
  ];
}

function railUpdate(exports, prev, cur) {
  return u32(exports.rekart_phys_rail_update(
    prev[0], prev[1], prev[2], cur[0], cur[1], cur[2]));
}

function crossElement(exports, element, reverse = false) {
  const [prev, cur] = gateCross(element, reverse);
  return {
    bits: railUpdate(exports, prev, cur),
    current: u32(exports.rekart_phys_rail_current_element()),
    counter: u32(exports.rekart_phys_rail_counter()),
    dist: Number(exports.rekart_phys_rail_dist()),
    contact: u32(exports.rekart_phys_rail_contact()),
  };
}

function crossEdgeGate(exports, sourceElement, edgeGate) {
  const points = sourceElement.points || sourceElement.path;
  const point = points[points.length - 1];
  const tangent = edgeGate.tangent;
  const bits = railUpdate(exports,
    [point[0] - tangent[0], point[1] - tangent[1], point[2] - tangent[2]],
    [point[0] + tangent[0], point[1] + tangent[1], point[2] + tangent[2]]);
  return {
    bits,
    current: u32(exports.rekart_phys_rail_current_element()),
    dist: Number(exports.rekart_phys_rail_dist()),
  };
}

function seedTo(exports, graph, targetId) {
  const start = u32(exports.rekart_phys_rail_start_element());
  assert.notEqual(start, 0xFFFFFFFF, "official start element");
  const parent = new Map();
  const queue = [start];
  const seen = new Set([start]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === targetId) break;
    for (const next of graph.elements[current].next) {
      if (!seen.has(next)) {
        seen.add(next);
        parent.set(next, current);
        queue.push(next);
      }
    }
  }
  assert.ok(seen.has(targetId), `graph path to ${targetId}`);
  const chain = [];
  let cursor = targetId;
  while (cursor !== start) {
    chain.push(cursor);
    cursor = parent.get(cursor);
  }
  chain.reverse();
  for (const id of chain) {
    const result = crossElement(exports, graph.elements[id]);
    assert.equal(result.current, id, `seed transition to ${id}`);
  }
  return u32(exports.rekart_phys_rail_current_element());
}

function findSidecarRailTracks(sidecar) {
  const keys = Object.keys(sidecar.elementGraphs || {});
  const overrideTrackId = keys.find((k) => sidecar.elementGraphs[k] && sidecar.elementGraphs[k].graphVersion === 9);
  const standardTrackId = keys.find((k) => sidecar.elementGraphs[k] && sidecar.elementGraphs[k].graphVersion === 8);
  assert.ok(overrideTrackId && standardTrackId, "expected v9 override and v8 target-gate graphs");
  return { overrideTrackId, standardTrackId };
}

function testSidecar(sidecar) {
  const { overrideTrackId, standardTrackId } = findSidecarRailTracks(sidecar);
  assert.equal(sidecar.version, 8, "sidecar version 8");
  assert.equal(Object.keys(sidecar.elementGraphs).length, 12, "12 playable graphs");
  for (const trackId of [overrideTrackId, standardTrackId]) {
    const graph = sidecar.elementGraphs[trackId];
    const expectedVersion = trackId === overrideTrackId ? 9 : 8;
    const expectedBinding = trackId === overrideTrackId
      ? "target-gate+edge-override" : "target-gate";
    assert.equal(graph.graphVersion, expectedVersion,
      `${trackId} graphVersion`);
    assert.equal(graph.edgeBinding, expectedBinding,
      `${trackId} edge binding`);
    assert.ok(Number.isInteger(graph.startElementId), `${trackId} start id`);
    assert.ok(Number.isInteger(graph.finishElementId), `${trackId} finish id`);
    assert.equal(graph.startElementId, 0, `${trackId} start element 0`);
    assert.equal(graph.finishElementId, graph.elementCount - 1,
      `${trackId} finish is the last course element`);
    for (const element of graph.elements) {
      assert.equal(element.gate.triA.length, 3, `${trackId} ${element.id} triA`);
      assert.equal(element.gate.triB.length, 3, `${trackId} ${element.id} triB`);
      assert.equal(element.gate.tangent.length, 3, `${trackId} ${element.id} tangent`);
      assert.ok(Number.isFinite(element.length), `${trackId} ${element.id} length`);
      assert.equal(typeof element.finishGate, "boolean", `${trackId} ${element.id} finishGate`);
      for (const triangle of [element.gate.triA, element.gate.triB]) {
        for (const vertex of triangle) {
          nearVec(vertex, vertex.map(Number), 0, `${trackId} ${element.id} gate finite`);
        }
      }
    }
  }
  const mine = sidecar.elementGraphs[overrideTrackId];
  const mineRail = mine.elements[12];
  assert.equal(mineRail.name, "rail", "mine rail name");
  assert.equal(mineRail.finishGate, false, "mine rail is not its road end");
  assert.deepEqual(mineRail.next, [13], "mine rail next is the native target 13");
  assert.deepEqual(mine.elements[13].prev, [11, 12],
    "mine target 13 reverse includes the rail branch");
  assert.equal(mine.elements[14].finishGate, false,
    "mine continuation 14 is not a road end");
  assert.equal(mine.elements[40].finishGate, false, "mine main end child finishGate (native-vector-v1)");
  assert.ok(mineRail.edgeGates && mineRail.edgeGates.next[0],
    "mine rail per-edge gate present");
  assert.equal(mineRail.edgeGates.next[0].finishGate, false,
    "mine rail edge gate finishGate runtime 0");
  assert.ok(mineRail.edgeGates.prev[0],
    "mine rail reverse per-edge gate present");
  nearVec(mineRail.edgeGates.prev[0].triA[0],
    [971.250183, 595.942932, 77.31649], 1e-3,
    "mine rail reverse edge gate triA0 = native reverse gate");
  nearVec(mineRail.edgeGates.prev[0].tangent,
    [0.983568, 0.006106, 0.180436], 1e-5,
    "mine rail reverse edge gate tangent = native reverse tangent");
  assert.equal(mineRail.edgeGates.prev[0].finishGate, false,
    "mine rail reverse edge gate finishGate runtime 0");
  assert.equal(mine.elements.filter((element) => element.edgeGates
    && (element.edgeGates.next.some(Boolean)
      || element.edgeGates.prev.some(Boolean))).length, 4,
  "mine four elements carry native-vector-v1 edge gates (11,12,13,14)");
  near(mineRail.length, 177.2365, 1e-3, "mine rail length");
  nearVec(mineRail.gate.tangent, [0.983568, 0.006106, 0.180436], 1e-5,
    "mine rail gate tangent = path[0] tangent");
  nearVec(mineRail.gate.triA[0], [971.250183, 595.942932, 77.316490], 1e-3,
    "mine rail triA vertex 0");
  nearVec(mineRail.gate.triA[1], [969.337524, 605.902161, 87.142281], 1e-3,
    "mine rail triA vertex 1");
  const beach = sidecar.elementGraphs[standardTrackId];
  const beachRail = beach.elements[21];
  assert.equal(beachRail.name, "rail", "beach rail name");
  nearVec(beachRail.gate.tangent, [-0.999721, -0.006889, -0.022574], 1e-5,
    "beach rail gate tangent");
  assert.equal(beach.elements.filter((element) => element.name === "rail").length,
    8, "beach 8 rail elements");
  assert.equal(beach.elements[36].finishGate, true, "beach end child finishGate");
  for (const [trackId, graph] of Object.entries(sidecar.elementGraphs)) {
    if (graph.graphFlags === 0) {
      assert.equal(graph.elementCount, 0, `${trackId} empty graph`);
      assert.deepEqual(graph.elements, [], `${trackId} no elements`);
    }
  }
}

function testBlobRoundTrip(sidecar) {
  const { overrideTrackId } = findSidecarRailTracks(sidecar);
  const mine = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: sidecar.elementGraphs[overrideTrackId],
    graphMode: "official",
  });
  assert.equal(mine.version, 5, "official blob v5");
  assert.equal(mine.header.gateTableBytes,
    sidecar.elementGraphs[overrideTrackId].elementCount * railBlob.REKART_PHYS_RAIL_GATE_BYTES,
    "mine gate table bytes");
  const parsed = railBlob.parseRailGateBlob(mine.bytes);
  assert.equal(parsed.version, 5, "parsed v5");
  assert.equal(parsed.graph.graphVersion, 9, "parsed graph v9");
  assert.equal(parsed.graph.startElementId, 0, "parsed start");
  assert.equal(parsed.graph.finishElementId, 40, "parsed finish");
  nearVec(parsed.graph.elements[12].gate.triA[0],
    sidecar.elementGraphs[overrideTrackId].elements[12].gate.triA[0], 1e-5,
    "v3 triA round-trip");
  nearVec(parsed.graph.elements[12].gate.tangent,
    sidecar.elementGraphs[overrideTrackId].elements[12].gate.tangent, 1e-5,
    "v3 tangent round-trip");
  assert.equal(parsed.graph.elements[14].finishGate, false,
    "v5 continuation finishGate round-trip");
  assert.equal(parsed.graph.elements[40].finishGate, false,
    "v5 finish finishGate round-trip (native-vector-v1)");
  near(parsed.graph.elements[12].length, 177.2365, 1e-2,
    "v5 length round-trip");
  assert.equal(parsed.graph.graphVersion, 9, "parsed v5 graphVersion 9");
  assert.equal(parsed.graph.edgeBinding, "target-gate+edge-override",
    "parsed v5 edge binding");
  assert.equal(parsed.graph.edgeGateCount, 6, "parsed v5 edge gate count");
  const parsedEdge = parsed.graph.elements[12].edgeGates.next[0];
  assert.ok(parsedEdge, "parsed rail edge gate");
  nearVec(parsedEdge.gate.triA[0], [1133.508545, 602.770508, 76.209511],
    1e-5, "v5 edge gate triA0 round-trip");
  nearVec(parsedEdge.gate.tangent, [0.999829, -0.002144, -0.01837], 1e-6,
    "v5 edge gate tangent round-trip");
  assert.equal(parsedEdge.finishGate, false, "v5 edge gate finishGate round-trip");
  const parsedReverse = parsed.graph.elements[12].edgeGates.prev[0];
  assert.ok(parsedReverse, "parsed rail reverse edge gate");
  nearVec(parsedReverse.gate.triA[0], [971.250183, 595.942932, 77.31649],
    1e-5, "v5 reverse edge gate triA0 round-trip");
  nearVec(parsedReverse.gate.tangent, [0.983568, 0.006106, 0.180436], 1e-6,
    "v5 reverse edge gate tangent round-trip");
  assert.equal(parsedReverse.finishGate, false,
    "v5 reverse edge gate finishGate round-trip");

  /* graph-invalid: a missing gate is rejected by the official builder and is
   * never silently downgraded to the proxy. */
  const invalid = JSON.parse(JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  delete invalid.elements[12].gate;
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalid,
    graphMode: "official",
  }), /graph-invalid|missing gate|triangles/, "missing gate is graph-invalid");

  /* an edge gate list that does not align with the edge list, or a
   * malformed override gate, is graph-invalid; never a silent v3 downgrade. */
  const invalidEdge = JSON.parse(JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  invalidEdge.elements[12].edgeGates.next = [];
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalidEdge,
    graphMode: "official",
  }), /edgeGates\.next|align|graph-invalid/, "misaligned edge gate invalid");
  const invalidEdgeGate = JSON.parse(
    JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  invalidEdgeGate.elements[12].edgeGates.next[0].triA = [[0, 0, 0]];
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalidEdgeGate,
    graphMode: "official",
  }), /graph-invalid|triangles|edgeGates/, "bad edge gate invalid");
  const invalidPrevEdge = JSON.parse(
    JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  invalidPrevEdge.elements[12].edgeGates.prev = [];
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalidPrevEdge,
    graphMode: "official",
  }), /edgeGates\.prev|align|graph-invalid/,
  "misaligned reverse edge gate invalid");
  const invalidPrevGate = JSON.parse(
    JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  invalidPrevGate.elements[12].edgeGates.prev[0].triB = [[0, 0, 0]];
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalidPrevGate,
    graphMode: "official",
  }), /graph-invalid|triangles|edgeGates/, "bad reverse edge gate invalid");

  /* an unknown non-null surface string is graph-invalid; it must not
   * silently become the normal/default surface. */
  const invalidSurface = JSON.parse(JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  invalidSurface.elements[12].surface = "bogus";
  assert.throws(() => railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: invalidSurface,
    graphMode: "official",
  }), /graph-invalid element 12 surface/, "unknown surface is graph-invalid");

  /* The explicit proxy mode still builds the v2 manual fallback once
   * v5 runtime fields are stripped (unstripped v5 fails closed per schema). */
  const stripRuntime = (g) => {
    const copy = JSON.parse(JSON.stringify(g));
    for (const k of Object.keys(copy)) if (k.startsWith("runtime")) delete copy[k];
    for (const el of copy.elements || []) {
      for (const k of Object.keys(el)) if (k.startsWith("runtime")) delete el[k];
    }
    return copy;
  };
  const proxy = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: stripRuntime(sidecar.elementGraphs[overrideTrackId]),
    graphMode: "proxy",
  });
  assert.equal(proxy.version, 2, "proxy blob v2");
  assert.equal(proxy.header.gateTableBytes, 0, "proxy has no gates");
}

async function testCore(sidecar) {
  const { overrideTrackId, standardTrackId } = findSidecarRailTracks(sidecar);
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(WASM_PATH), {});
  const ex = instance.exports;
  for (const trackId of [overrideTrackId, standardTrackId]) {
    const graph = sidecar.elementGraphs[trackId];
    const built = railBlob.buildRailGateBlob({
      trackId,
      entries: sidecar.tracks[trackId],
      graph,
      graphMode: "official",
    });
    assert.equal(loadRailBlob(ex, built.bytes), 0, `${trackId} v3 load`);
    assert.equal(u32(ex.rekart_phys_rail_graph_state()), 1, `${trackId} official state`);
    assert.equal(u32(ex.rekart_phys_rail_graph_available()), 1, `${trackId} available`);
    assert.equal(u32(ex.rekart_phys_rail_start_element()), 0, `${trackId} start`);
    assert.equal(u32(ex.rekart_phys_rail_finish_element()),
      graph.elementCount - 1, `${trackId} finish`);
    assert.equal(u32(ex.rekart_phys_rail_edge_gate_count()),
      trackId === overrideTrackId ? 6 : 0, `${trackId} edge gate count`);
    assert.equal(u32(ex.rekart_phys_rail_current_element()), 0,
      `${trackId} current initializes to the start element`);
    const expectedGate = graph.elements[21].gate.triA.flat().concat(
      graph.elements[21].gate.triB.flat(), graph.elements[21].gate.tangent);
    for (let index = 0; index < 21; index++) {
      near(ex.rekart_phys_rail_element_gate_value(21, index),
        expectedGate[index], 1e-3, `${trackId} gate value ${index}`);
    }
    assert.equal(u32(ex.rekart_phys_rail_element_active_flag(graph.finishElementId)),
      trackId === overrideTrackId ? 0 : 1,
      `${trackId} finish finishGate`);
  }

  const graph = sidecar.elementGraphs[overrideTrackId];
  const built = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph,
    graphMode: "official",
  });
  assert.equal(loadRailBlob(ex, built.bytes), 0, "mine official reload");
  /* Seed away from the start element before tampering: a rejected load that
   * reset current to 0 would otherwise be indistinguishable from the fresh
   * load's 0 -> 0. */
  assert.equal(seedTo(ex, graph, 10), 10, "seed to fork owner 10");

  /* the C loader must reject a tampered v3 graph with
   * INVALID_BLOB (6), never downgrade to the proxy and never partially apply.
   * Every mutation is applied to a copy of the validated mine blob; the
   * previously loaded blob must remain active (same state/available/current
   * = 10/generation). */
  {
    const baseBytes = built.bytes;
    const baseState = u32(ex.rekart_phys_rail_graph_state());
    assert.equal(u32(ex.rekart_phys_rail_current_element()), 10,
      "tamper base current is the seeded fork owner 10");
    const expectInvalid = (label, mutate) => {
      const bytes = baseBytes.slice();
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      mutate(view, bytes);
      assert.equal(loadRailBlob(ex, bytes), 6, `${label}: INVALID_BLOB (6)`);
      assert.equal(u32(ex.rekart_phys_rail_graph_available()), 1,
        `${label}: previous blob stays available`);
      assert.equal(u32(ex.rekart_phys_rail_graph_state()), baseState,
        `${label}: previous graph state unchanged`);
      assert.equal(u32(ex.rekart_phys_rail_current_element()), 10,
        `${label}: previous current element stays 10`);
      assert.equal(u32(ex.rekart_phys_rail_blob_current()), 1,
        `${label}: previous blob generation still current`);
    };
    expectInvalid("clear GATE_SWEEP", (view) => {
      view.setUint32(44, view.getUint32(44, true) & ~0x8, true);
    });
    expectInvalid("unknown graph flag", (view) => {
      view.setUint32(44, view.getUint32(44, true) | 0x10, true);
    });
    expectInvalid("nonzero reserved header", (view) => {
      view.setUint32(40, 1, true);
    });
    expectInvalid("start element out of range", (view) => {
      view.setUint32(92, view.getUint32(48, true), true);
    });
    expectInvalid("finish element out of range", (view) => {
      view.setUint32(96, view.getUint32(48, true), true);
    });
    expectInvalid("short gate table", (view) => {
      view.setUint32(88, view.getUint32(88, true) - 92, true);
    });
    expectInvalid("gate table not after points", (view) => {
      view.setUint32(84, view.getUint32(84, true) - 4, true);
    });
    expectInvalid("NaN gate float", (view) => {
      view.setFloat32(built.header.gateTableOffset, NaN, true);
    });
    expectInvalid("finishGate out of range", (view) => {
      view.setUint32(built.header.gateTableOffset + 84, 2, true);
    });
    expectInvalid("negative gate length", (view) => {
      view.setFloat32(built.header.gateTableOffset + 88, -1, true);
    });
    /* v4 edge gate table: count/bytes/source/child/NaN are fail-closed. */
    expectInvalid("edge gate count out of range", (view) => {
      view.setUint32(100, 65, true);
    });
    expectInvalid("edge gate bytes mismatch", (view) => {
      view.setUint32(104, view.getUint32(104, true) - 104, true);
    });
    expectInvalid("edge gate source out of range", (view) => {
      const offset = view.getUint32(84, true) + view.getUint32(88, true);
      view.setUint32(offset + 0, graph.elementCount, true);
    });
    expectInvalid("edge gate child out of range", (view) => {
      const offset = view.getUint32(84, true) + view.getUint32(88, true);
      view.setUint32(offset + 4, 1, true);
    });
    expectInvalid("edge gate direction out of range", (view) => {
      const offset = view.getUint32(84, true) + view.getUint32(88, true);
      view.setUint32(offset + 8, 2, true);
    });
    expectInvalid("prev edge gate child out of range", (view) => {
      const offset = view.getUint32(84, true) + view.getUint32(88, true) +
        railBlob.REKART_PHYS_RAIL_EDGE_GATE_BYTES;
      view.setUint32(offset + 4, 1, true);
    });
    expectInvalid("edge gate NaN", (view) => {
      const offset = view.getUint32(84, true) + view.getUint32(88, true) + 12;
      view.setFloat32(offset, NaN, true);
    });
  }

  assert.equal(u32(ex.rekart_phys_rail_current_element()), 10,
    "tamper block leaves the seeded fork owner 10");

  /* Forward table order: crossing the first child 11 accepts 11. */
  let result = crossElement(ex, graph.elements[11]);
  assert.equal(result.current, 11, "fork first child 11");
  assert.equal(result.bits, 0, "empty-name fork child emits no event");

  /* Reload and cross the second child (rail) 12 from the fork owner. */
  assert.equal(loadRailBlob(ex, built.bytes), 0, "mine official reload 2");
  assert.equal(seedTo(ex, graph, 10), 10, "seed to 10 again");
  result = crossElement(ex, graph.elements[12]);
  assert.equal(result.current, 12, "fork rail child 12");
  assert.equal(result.bits & 2, 2, "rail child IN_NEXT");
  assert.equal(result.contact, 1, "gate contact flag");

  /* 2-level look-ahead: from element 10 the first child 11 gate is missed but
   * the grandchild 13 gate hits, so the child 11 is accepted. */
  assert.equal(loadRailBlob(ex, built.bytes), 0, "mine official reload 3");
  assert.equal(seedTo(ex, graph, 10), 10, "seed to 10 third");
  result = crossElement(ex, graph.elements[13]);
  /* Child 11's gate is missed, grandchild 13's gate hits: the look-ahead
   * accepts the child, then the same motion segment crosses 13's gate and the
   * normal chain continues to 13.  Without the look-ahead the update would
   * stay at 10. */
  assert.equal(result.current, 13, "2-level look-ahead accepts through child 11");

  /* Rail -> native target 13 emits OUT_NEXT only (the target has an empty
   * name).  The edge gate override is the native rail forward gate. */
  assert.equal(loadRailBlob(ex, built.bytes), 0, "mine official reload 4");
  assert.equal(u32(ex.rekart_phys_rail_edge_gate_count()), 6,
    "mine official edge gate count");
  const railFwdEdgeIdx = graph.elements
    .slice(0, 12)
    .reduce((sum, el) => sum + (el.edgeGates ? el.edgeGates.next.filter(Boolean).length + el.edgeGates.prev.filter(Boolean).length : 0), 0);
  assert.ok(railFwdEdgeIdx >= 0);
  near(ex.rekart_phys_rail_edge_gate_value(12, 0, 0, 0), 1133.508545, 1e-3,
    "mine official edge gate triA0 x");
  assert.equal(u32(ex.rekart_phys_rail_edge_gate_active_flag(12, 0, 0)), 0,
    "mine official edge gate finishGate");
  assert.equal(seedTo(ex, graph, 12), 12, "seed to rail 12");
  result = crossEdgeGate(ex, graph.elements[12],
    graph.elements[12].edgeGates.next[0]);
  assert.equal(result.current, 13, "rail leaves to native target 13 via edge gate");
  assert.equal(result.bits & 1, 1, "rail -> empty OUT_NEXT");
  assert.equal(result.bits & 2, 0, "rail -> empty no IN_NEXT");
  assert.equal(u32(ex.rekart_phys_rail_last_old_name_has_rail()), 1,
    "OUT_NEXT old name rail");
  near(result.dist, graph.elements[12].length, 1e-3, "forward dist old length");

  /* Reverse local table (target-gate fallback): the v3 control has no
   * per-edge gates, so from 13 crossing rail 12's gate backwards accepts 12
   * and emits IN_PREV only (13.prev includes the rail branch). */
  const v3Graph = JSON.parse(JSON.stringify(graph));
  for (const el of v3Graph.elements) {
    delete el.edgeGates;
    for (const k of Object.keys(el)) {
      if (k.startsWith("runtime")) delete el[k];
    }
  }
  for (const k of Object.keys(v3Graph)) {
    if (k.startsWith("runtime")) delete v3Graph[k];
  }
  v3Graph.graphVersion = 8;
  v3Graph.edgeBinding = "target-gate";
  const v3Built = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: v3Graph,
    graphMode: "official",
  });
  assert.equal(v3Built.version, 3, "stripped control builds v3 blob");
  assert.equal(loadRailBlob(ex, v3Built.bytes), 0, "v3 reverse control load");
  assert.equal(seedTo(ex, v3Graph, 13), 13, "v3 reverse control seed 13");
  let reverse = crossElement(ex, v3Graph.elements[12], true);
  assert.equal(reverse.current, 12, "v3 reverse returns to rail 12");
  assert.equal(reverse.bits & 4, 0, "v3 reverse no OUT_PREV (old name empty)");
  assert.equal(reverse.bits & 8, 8, "v3 reverse IN_PREV");
  near(reverse.dist, -v3Graph.elements[12].length, 1e-3,
    "v3 reverse dist = -new element length");

  /* the v5 product graph has 13.prev[1]->12 using element 12's forward edge
   * gate (at rail end x≈1133.5), while the synthetic 2 m reverse motion here
   * is at rail start (x≈971.25), so from 13 it does not cross 13->12; pin
   * the direct reverse edge gate on 12 -> 10 below. */
  assert.equal(loadRailBlob(ex, built.bytes), 0, "v5 reverse chain reload");
  assert.equal(seedTo(ex, graph, 13), 13, "v5 reverse chain seed 13");
  const reverseAtRailEnd = crossEdgeGate(ex, graph.elements[12],
    { tangent: graph.elements[13].edgeGates.prev[1].tangent.map((v) => -v) });
  assert.equal(reverseAtRailEnd.current, 12,
    "v5 reverse edge gate 13 -> 12 at rail end accepts 12");

  /* Reverse edge gate: from rail 12 the reverse table targets 10.  The
   * v3 control tests target 10's gate (the main-road gate ~18 m away) and
   * misses the rail start; the v5 prev edge gate accepts the same reverse
   * motion and leaves to 10. */
  assert.equal(loadRailBlob(ex, v3Built.bytes), 0, "v3 reverse edge reload");
  assert.equal(seedTo(ex, v3Graph, 12), 12, "v3 reverse edge seed 12");
  const v3Reverse = crossElement(ex, v3Graph.elements[12], true);
  assert.equal(v3Reverse.bits, 0, "v3 target-10 gate misses at the rail start");
  assert.equal(v3Reverse.current, 12,
    "v3 stays on rail after reverse target-gate miss");

  assert.equal(loadRailBlob(ex, built.bytes), 0, "v5 reverse reload");
  assert.equal(u32(ex.rekart_phys_rail_edge_gate_count()), 6,
    "v5 reverse edge gate count");
  near(ex.rekart_phys_rail_edge_gate_value(12, 1, 0, 0), 971.250183, 1e-3,
    "v5 prev edge gate triA0 x");
  assert.equal(u32(ex.rekart_phys_rail_edge_gate_active_flag(12, 1, 0)), 0,
    "v5 prev edge gate finishGate");
  assert.equal(seedTo(ex, graph, 12), 12, "v5 reverse seed 12");
  const v4Reverse = crossElement(ex, graph.elements[12], true);
  assert.equal(v4Reverse.current, 10, "reverse edge gate returns to 10");
  assert.equal(v4Reverse.bits & 4, 4, "reverse edge gate OUT_PREV");
  assert.equal(v4Reverse.bits & 8, 0, "reverse edge gate no IN_PREV");
  near(v4Reverse.dist, -graph.elements[10].length, 1e-3,
    "reverse edge gate dist = -new element length");

  /* Beach same-name chain: 21 -> 22 both "rail" advances current without an
   * event (the native name comparison suppresses OUT/IN). */
  const beach = sidecar.elementGraphs[standardTrackId];
  const beachBuilt = railBlob.buildRailGateBlob({
    trackId: standardTrackId,
    entries: sidecar.tracks[standardTrackId],
    graph: beach,
    graphMode: "official",
  });
  assert.equal(loadRailBlob(ex, beachBuilt.bytes), 0, "beach official load");
  assert.equal(seedTo(ex, beach, 20), 20, "seed beach to 20");
  result = crossElement(ex, beach.elements[21]);
  assert.equal(result.current, 21, "beach enters rail 21");
  assert.equal(result.bits & 2, 2, "beach ground -> rail IN_NEXT");
  result = crossElement(ex, beach.elements[22]);
  assert.equal(result.current, 22, "beach same-name chain advances to 22");
  assert.equal(result.bits, 0, "beach rail -> rail no event");

  /* 0 -> 1 from outside the rail gate, not a fixture on the path: seed to the
   * predecessor 20, then approach the rail 21 gate from 2 m before it. */
  assert.equal(loadRailBlob(ex, beachBuilt.bytes), 0, "beach official reload");
  assert.equal(seedTo(ex, beach, 20), 20, "seed beach predecessor 20");
  const [prev, cur] = gateCross(beach.elements[21], false, 2.0);
  result = { bits: railUpdate(ex, prev, cur), current: u32(ex.rekart_phys_rail_current_element()) };
  assert.equal(result.current, 21, "beach 0->1 from outside the gate");
  assert.equal(result.bits & 2, 2, "beach 0->1 IN_NEXT");

  /* v1/no graph -> state 0, no transition; v2 proxy is a distinct manual
   * state, never the default. */
  const v1 = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: null,
    graphMode: "none",
  });
  assert.equal(loadRailBlob(ex, v1.bytes), 0, "v1 loads");
  assert.equal(u32(ex.rekart_phys_rail_graph_state()), 0, "v1 graph state none");
  assert.equal(u32(ex.rekart_phys_rail_graph_available()), 0, "v1 unavailable");
  result = railUpdate(ex, [0, 0, 0], [1, 0, 0]);
  assert.equal(result, 0, "v1 no transition");
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 0xFFFFFFFF,
    "v1 current none");

  const proxyGraph = JSON.parse(JSON.stringify(sidecar.elementGraphs[overrideTrackId]));
  for (const k of Object.keys(proxyGraph)) if (k.startsWith("runtime")) delete proxyGraph[k];
  for (const el of proxyGraph.elements || []) {
    for (const k of Object.keys(el)) if (k.startsWith("runtime")) delete el[k];
  }
  const proxy = railBlob.buildRailGateBlob({
    trackId: overrideTrackId,
    entries: sidecar.tracks[overrideTrackId],
    graph: proxyGraph,
    graphMode: "proxy",
  });
  assert.equal(loadRailBlob(ex, proxy.bytes), 0, "proxy loads");
  assert.equal(u32(ex.rekart_phys_rail_graph_state()), 3, "proxy graph state");
  assert.equal(u32(ex.rekart_phys_rail_graph_available()), 1, "proxy available");
  assert.equal(u32(ex.rekart_phys_rail_edge_gate_count()), 0,
    "proxy manual has no edge gates");
}

function testSyntheticOutIn() {
  /* Counter first condition: linear synthetic
   * 0(start) -> 1 -> 2(finish).  The counter target must be element 0
   * (course start element = first/start), never the finish element 2.  The
   * second condition (segment active flag + visited count) remains unimplemented.  Each gate
   * sits on its element's path x. */
  const makeElement = (id, name, x) => ({
    id,
    name,
    path: [[x, 0, 0, 1, 0, 0, 0, 0, 1], [x + 1, 0, 0, 1, 0, 0, 0, 0, 1]],
    gate: {
      triA: [[x, -1, -1], [x, 1, -1], [x, 0, 1]],
      triB: [[x, -1, -1], [x, 0, 1], [x, 1, -1]],
      tangent: [1, 0, 0],
    },
    next: id < 2 ? [id + 1] : [],
    prev: id > 0 ? [id - 1] : [],
    parent: null,
    roadIndex: 0,
    childIndex: id,
    surface: null,
    meshEntry: null,
    finishGate: id === 2,
    length: 1,
  });
  const graph = {
    graphFlags: 1,
    graphVersion: 8,
    edgeBinding: "target-gate",
    startElementId: 0,
    finishElementId: 2,
    elements: [
      makeElement(0, "rail", 10),
      makeElement(1, "", 20),
      makeElement(2, "rail", 30),
    ],
  };
  return railBlob.buildRailGateBlob({
    trackId: "synthetic",
    entries: {},
    graph,
    graphMode: "official",
  }).bytes;
}

function testSyntheticStartCounter() {
  /* Counter fixture (first condition only: target = start).
   * The second condition (segment active flag + visited count)
   * remains blocked and is not exercised here.
   * Cyclic synthetic 0(start) -> 1 -> 2 -> 0.  Element 0's gate sits at
   * x=40 (synthetic-only) so it can be crossed after element 2; each update
   * below crosses exactly one gate, avoiding the 2-level look-ahead. */
  const makeElement = (id, name, x, gateX) => ({
    id,
    name,
    path: [[x, 0, 0, 1, 0, 0, 0, 0, 1], [x + 1, 0, 0, 1, 0, 0, 0, 0, 1]],
    gate: {
      triA: [[gateX, -1, -1], [gateX, 1, -1], [gateX, 0, 1]],
      triB: [[gateX, -1, -1], [gateX, 0, 1], [gateX, 1, -1]],
      tangent: [1, 0, 0],
    },
    next: [id === 2 ? 0 : id + 1],
    prev: [id === 0 ? 2 : id - 1],
    parent: null,
    roadIndex: 0,
    childIndex: id,
    surface: null,
    meshEntry: null,
    finishGate: id === 2,
    length: 1,
  });
  const graph = {
    graphFlags: 1,
    graphVersion: 8,
    edgeBinding: "target-gate",
    startElementId: 0,
    finishElementId: 2,
    elements: [
      makeElement(0, "rail", 10, 40),
      makeElement(1, "", 20, 20),
      makeElement(2, "rail", 30, 30),
    ],
  };
  return railBlob.buildRailGateBlob({
    trackId: "synthetic-cycle",
    entries: {},
    graph,
    graphMode: "official",
  }).bytes;
}

async function testSynthetic() {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(WASM_PATH), {});
  const ex = instance.exports;
  const blob = testSyntheticOutIn();
  assert.equal(loadRailBlob(ex, blob), 0, "synthetic v3 load");
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 0, "synthetic start 0");
  /* Counter first condition: a single motion segment
   * crosses element 1 and 2 gates; the chain emits OUT_NEXT (rail 0 ->
   * empty 1) then IN_NEXT (empty 1 -> rail 2).  Element 2 is the finish;
   * counter must not increment the counter on it.  The native second
   * condition (segment active flag + visited count) remains unimplemented. */
  const result = {
    bits: railUpdate(ex, [20 - 1, 0, 0], [30 + 1, 0, 0]),
    current: u32(ex.rekart_phys_rail_current_element()),
    counter: u32(ex.rekart_phys_rail_counter()),
    dist: Number(ex.rekart_phys_rail_dist()),
  };
  assert.equal(result.current, 2, "synthetic chain current 2");
  assert.equal(result.bits & 1, 1, "synthetic OUT_NEXT");
  assert.equal(result.bits & 2, 2, "synthetic IN_NEXT");
  assert.equal(result.counter, 0, "synthetic finish is not a counter target");
  near(result.dist, 2, 1e-6, "synthetic forward dist 1+1");

  /* Reverse from finish: crossing element 1's gate backwards is a transition,
   * but the old current is the finish element, so counter does not decrement.
   * It subtracts the new element length. */
  const reverse = {
    bits: railUpdate(ex, [20 + 1, 0, 0], [20 - 1, 0, 0]),
    current: u32(ex.rekart_phys_rail_current_element()),
    counter: u32(ex.rekart_phys_rail_counter()),
    dist: Number(ex.rekart_phys_rail_dist()),
  };
  assert.equal(reverse.current, 1, "synthetic reverse current 1");
  assert.equal(reverse.counter, 0, "synthetic reverse from finish does not count");
  near(reverse.dist, -1, 1e-6, "synthetic reverse dist -new length");

  /* Cyclic graph: walk 0 -> 1 -> 2 one gate per update, then cross the start
   * element's gate forward: only the start accept increments the counter. */
  assert.equal(loadRailBlob(ex, testSyntheticStartCounter()), 0,
    "synthetic counter v3 load");
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 0,
    "synthetic counter start 0");
  assert.equal(u32(ex.rekart_phys_rail_counter()), 0,
    "synthetic counter starts 0");
  railUpdate(ex, [20 - 1, 0, 0], [20 + 1, 0, 0]);
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 1,
    "synthetic cycle step 1 current 1");
  railUpdate(ex, [30 - 1, 0, 0], [30 + 1, 0, 0]);
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 2,
    "synthetic cycle step 2 current 2");
  const startForward = {
    bits: railUpdate(ex, [40 - 1, 0, 0], [40 + 1, 0, 0]),
    current: u32(ex.rekart_phys_rail_current_element()),
    counter: u32(ex.rekart_phys_rail_counter()),
    dist: Number(ex.rekart_phys_rail_dist()),
  };
  assert.equal(startForward.current, 0, "synthetic start re-entry current 0");
  assert.equal(startForward.counter, 1, "synthetic start counter +1");
  near(startForward.dist, 1, 1e-6, "synthetic start forward dist");

  /* Reverse out of the start element: the old current is the start element,
   * so the counter decrements.  The exported counter is uint32, so the
   * second counter assertion intentionally records the API's uint32 wrap
   * (0 - 1 = 0xFFFFFFFF); it is not a signed counter.  The new element
   * length is subtracted. */
  const startReverse = {
    bits: railUpdate(ex, [30 + 1, 0, 0], [30 - 1, 0, 0]),
    current: u32(ex.rekart_phys_rail_current_element()),
    counter: u32(ex.rekart_phys_rail_counter()),
    dist: Number(ex.rekart_phys_rail_dist()),
  };
  assert.equal(startReverse.current, 2, "synthetic start reverse current 2");
  assert.equal(startReverse.counter, u32(-1),
    "synthetic start reverse counter -1");
  near(startReverse.dist, -1, 1e-6, "synthetic start reverse dist -new length");
}

async function testLookaheadAndMissingRail() {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(WASM_PATH), {});
  const ex = instance.exports;
  const makeElem = (id, name, x0, x1, next) => ({
    id,
    name,
    path: [[x0, 0, 0, 1, 0, 0, 0, 0, 1], [x1, 0, 0, 1, 0, 0, 0, 0, 1]],
    gate: {
      triA: [[x0, -1, -1], [x0, 1, -1], [x0, 0, 1]],
      triB: [[x0, -1, -1], [x0, 0, 1], [x0, 1, -1]],
      tangent: [1, 0, 0],
    },
    next,
    prev: id > 0 ? [id - 1] : [],
    parent: null,
    roadIndex: 0,
    childIndex: id,
    surface: null,
    meshEntry: null,
    finishGate: false,
    length: x1 - x0,
  });

  // 0 ("rail", 10..15) -> 1 ("rail", 15..20) -> 2 ("", non-rail, 20..25)
  const chainBlob = railBlob.buildRailGateBlob({
    trackId: "synthetic-lookahead",
    entries: {},
    graph: {
      graphFlags: 1,
      graphVersion: 8,
      edgeBinding: "target-gate",
      startElementId: 0,
      finishElementId: 2,
      elements: [
        makeElem(0, "rail", 10, 15, [1]),
        makeElem(1, "rail", 15, 20, [2]),
        makeElem(2, "", 20, 25, []),
      ],
    },
    graphMode: "official",
  }).bytes;
  assert.equal(loadRailBlob(ex, chainBlob), 0, "lookahead chain load");

  // 1) Lookahead across next[0] into rail child 1 (no wrap modulo element 0).
  assert.equal(u32(ex.rekart_phys_rail_gate_element(0, 14.5, 0, 0)), 0,
    "lookahead into rail child returns OK (0)");
  assert.equal(u32(ex.rekart_phys_rail_gate_element_index()), 0,
    "preserves queried element 0");
  near(Number(ex.rekart_phys_rail_gate_proj_x()), 15.5, 1e-4,
    "lookahead 1.0 m from 14.5 advances into element 1 at x=15.5 (no wrap)");

  // 2) Lookahead into non-rail child 2 returns MISSING_ENTRY (2) while keeping element_index=1.
  assert.equal(u32(ex.rekart_phys_rail_gate_element(1, 19.5, 0, 0)), 2,
    "non-rail lookahead returns MISSING_ENTRY (2)");
  assert.equal(u32(ex.rekart_phys_rail_gate_element_index()), 1,
    "missing-rail preserves last_element_index=1");

  // 3) Isolated single rail element (next=[]): non-wrap clamps proj at element end (15.0).
  const singleBlob = railBlob.buildRailGateBlob({
    trackId: "synthetic-nowrap",
    entries: {},
    graph: {
      graphFlags: 1,
      graphVersion: 8,
      edgeBinding: "target-gate",
      startElementId: 0,
      finishElementId: 0,
      elements: [makeElem(0, "rail", 10, 15, [])],
    },
    graphMode: "official",
  }).bytes;
  assert.equal(loadRailBlob(ex, singleBlob), 0, "single nowrap load");
  assert.equal(u32(ex.rekart_phys_rail_gate_element(0, 14.5, 0, 0)), 0,
    "isolated element gate returns OK (0)");
  near(Number(ex.rekart_phys_rail_gate_proj_x()), 15.0, 1e-4,
    "wrap=false clamps proj at end of chain x=15.0 (never wraps to 10.5)");

  // 4) Rail gate query has NO upper bound on projection distance:
  // lateral offset 1.5 m (> 1.0 m legacy proxy guard) still permits graph rail clamp
  // whenever dist >= 0.3f and dot(proj - pos, tan) >= 0.0f.
  assert.equal(u32(ex.rekart_phys_rail_current_element()), 0,
    "single nowrap current element is 0 (rail)");
  assert.equal(u32(ex.rekart_phys_rail_gate_element(0, 12.0, 1.5, 0)), 0,
    "gate query at 1.5 m lateral offset returns OK (0)");
  near(Number(ex.rekart_phys_rail_gate_projection_distance()), 1.5, 1e-4,
    "projection_distance is 1.5 m (> 1.0 m)");
  assert.equal(u32(ex.rekart_phys_rail_gate_ok()), 1,
    "gate_ok === 1 at 1.5 m lateral offset");
  assert.equal(u32(ex.rekart_phys_rail_graph_clamp_allowed()), 1,
    "rekart_phys_rail_graph_clamp_allowed() === 1 with projection_distance > 1.0 m");

  // 5) Genuine rail gate failures (dot < 0 and dist < 0.3f) still block clamp.
  assert.equal(u32(ex.rekart_phys_rail_gate_element(0, 15.5, 0, 0)), 0,
    "past-end query returns OK (0)");
  assert.equal(u32(ex.rekart_phys_rail_gate_dot_ok()), 0,
    "past-end query fails dot >= 0.0f");
  assert.equal(u32(ex.rekart_phys_rail_gate_ok()), 0,
    "past-end query sets gate_ok === 0");
  assert.equal(u32(ex.rekart_phys_rail_graph_clamp_allowed()), 0,
    "dot < 0 blocks rekart_phys_rail_graph_clamp_allowed()");

  assert.equal(u32(ex.rekart_phys_rail_gate_element(0, 14.8, 0, 0)), 0,
    "near-end (< 0.3 m) query returns OK (0)");
  assert.equal(u32(ex.rekart_phys_rail_gate_ok()), 0,
    "dist < 0.3 m sets gate_ok === 0");
  assert.equal(u32(ex.rekart_phys_rail_graph_clamp_allowed()), 0,
    "dist < 0.3 m blocks rekart_phys_rail_graph_clamp_allowed()");
}

async function main() {
  const requireAssets =
    process.argv.includes("--require-assets") || process.env.REKART_REQUIRE_ASSETS === "1";
  let sidecar = null;
  try {
    sidecar = readJson(RAIL_PATH);
  } catch (err) {
    if (requireAssets || !err || (err.code !== "ENOENT" && err.code !== "EPERM" && err.code !== "EACCES")) {
      throw err;
    }
  }
  if (sidecar !== null) {
    testSidecar(sidecar);
    console.log("PASS sidecar v8: gates/lengths/finishGate/start-finish");
    testBlobRoundTrip(sidecar);
    console.log("PASS v3 blob round-trip + graph-invalid + proxy v2");
    await testCore(sidecar);
    console.log("PASS C official state/gates/sweep/reverse/0->1");
  } else {
    console.log("SKIP external rail sidecar checks (clean checkout / CAS sandbox)");
  }
  await testSynthetic();
  console.log("PASS synthetic OUT|IN + first-condition counter (second blocked)");
  await testLookaheadAndMissingRail();
  console.log("PASS rail lookahead + missing-rail + non-wrap end clamp");
  console.log("PASS rail official: pass");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
