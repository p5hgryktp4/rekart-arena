#!/usr/bin/env node
/**
 * Simple, Deterministic 2D Top-Down Vector Circuit Map Generator (`P5RaceOpener`).
 *
 * Replaces the in-race KTKZ collision-mesh flood-fill rasterizer (which leaked
 * onto off-track terrain slabs underneath walls) with a clean, broadcast-grade
 * 2D vector SVG circuit ribbon built directly from the repository's single-truth
 * `.1s` course spline graph (`H7`):
 *   - `courseGraphToWorld` (`WebClient/public/engine/rekart-phys-course-actions.js`)
 *   - `extractCruiseInputFromWorldGraph` + `buildCruiseRoute`
 *     (`WebClient/src/spatial/track-route-cruise.ts`, audited across 443 tracks:
 *     trims `<road>` junction overshoots, preserves Cubic Hermite / Catmull-Rom
 *     curves, and isolates `warpnext` portal jumps)
 *   - `computeMinimapLayout` (`WebClient/public/play/track-minimap.js`, exact
 *     `mirrorX` screen-space parity with X-051 `TrackTopdownThumb.tsx`)
 *
 * Visual Layers (Pure Infinite-Resolution Vector SVG):
 *   1. Persona 5 Crimson offset comic drop-shadow (`#D90416`)
 *   2. Continuous Deep-Ink outer casing (`#07070A`) + secondary shortcut branches
 *   3. Crisp Paper-White main circuit ribbon (`#FAFAFA`) with adaptive road width
 *   4. True 3D Overpass Bridge Crossings: detects 2D crossings with `|dZ| >= 3.0m`
 *      and overdraws the upper bridge deck (`butt`-capped ink casing + seamless
 *      white core) in ascending `Z` order (zero seam rings, crisp bridge cuts)
 *   5. Explicit `warpnext` dashed cyan portal trajectories (for ski-lift / sky gates)
 *   6. Checkered Start/Finish Gate + Electric Yellow Direction Chevron (`➤`),
 *      plus Finish Flag marker on 1-lap open A-to-B sprint courses.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { courseGraphToWorld } from "../../../WebClient/public/engine/rekart-phys-course-actions.js";
import { railPolylineToWorld } from "../../../WebClient/public/engine/rekart-phys-rules.js";
import {
  computeMinimapLayout,
  decodeMinimapIndexEntry,
} from "../../../WebClient/public/play/track-minimap.js";
import {
  buildCruiseRoute,
  extractCruiseInputFromWorldGraph,
} from "../../../WebClient/src/spatial/track-route-cruise.ts";

const require = createRequire(import.meta.url);
const { resolveAssetPath } = require("../../../WebClient/scripts/lib/assets-resolver.js");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "..", "..");
const TRACK_POOLS_PATH = path.join(REPO_ROOT, "arena", "byoa", "track-pools.json");

export const P5_MINIMAP_WIDTH = 960;
export const P5_MINIMAP_HEIGHT = 700;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
}

function clamp(v, lo, hi) {
  return v <= lo ? lo : v >= hi ? hi : v;
}

function loadAssetJson(relPath) {
  const resolved = resolveAssetPath(relPath);
  if (!resolved || !fs.existsSync(resolved)) return null;
  return JSON.parse(fs.readFileSync(resolved, "utf8"));
}

let cachedContext = null;
function getTrackAssetContext() {
  if (cachedContext) return cachedContext;
  const tracksJson = loadAssetJson("tracks.json") || {};
  const propsJson = loadAssetJson("track-properties.json") || {};
  const railJson = loadAssetJson("rail-polyline.json") || {};
  const minimapIndexJson = loadAssetJson("track-minimap-index.json") || {};
  const poolsJson = fs.existsSync(TRACK_POOLS_PATH)
    ? JSON.parse(fs.readFileSync(TRACK_POOLS_PATH, "utf8"))
    : {};

  const poolLapsById = new Map();
  for (const list of [
    poolsJson.allNormalRaceTracks?.details,
    poolsJson.popularPool?.details,
    poolsJson.classicRandomPool?.details,
    poolsJson.hardRandomPool?.details,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item?.id && Number.isFinite(item.laps) && !poolLapsById.has(item.id)) {
        poolLapsById.set(item.id, Number(item.laps));
      }
    }
  }

  cachedContext = {
    trackMap: tracksJson.tracks || tracksJson || {},
    propTracks: propsJson.tracks || {},
    railTracks: railJson.tracks || {},
    railElementGraphs: railJson.elementGraphs || {},
    minimapIndexTracks: minimapIndexJson.tracks || {},
    poolLapsById,
    poolsJson,
  };
  return cachedContext;
}

function computeTrackTransform(meta) {
  const min = meta && (meta.cMin || (meta.bounds && meta.bounds.min));
  const max = meta && (meta.cMax || (meta.bounds && meta.bounds.max));
  if (!Array.isArray(min) || min.length < 2 || !Array.isArray(max) || max.length < 2) {
    return null;
  }
  const centerX = (Number(min[0]) + Number(max[0])) * 0.5;
  const centerY = (Number(min[1]) + Number(max[1])) * 0.5;
  const groundZ = meta && Number.isFinite(meta.cGroundZ) ? Number(meta.cGroundZ) : 0;
  const mirrorX = meta ? meta.mirrorX !== false : true;
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) return null;
  return { centerX, centerY, groundZ, mirrorX };
}

/**
 * Extract official secondary shortcut / split-road chains from `worldGraph`
 * (elements not visited on the primary course traversal).
 */
function extractShortcutBranches(worldGraph) {
  const elements = Array.isArray(worldGraph?.elements) ? worldGraph.elements : null;
  if (!elements || elements.length === 0) return [];

  const startId =
    Number.isInteger(worldGraph.startElementId) &&
    worldGraph.startElementId >= 0 &&
    worldGraph.startElementId < elements.length
      ? worldGraph.startElementId
      : 0;

  const primaryVisited = new Set();
  let cur = startId;
  while (
    Number.isInteger(cur) &&
    cur >= 0 &&
    cur < elements.length &&
    !primaryVisited.has(cur)
  ) {
    primaryVisited.add(cur);
    const el = elements[cur];
    if (el && el.finishGate === true) {
      const hasGoalin = elements.some(
        (e) => e && typeof e.nodeName === "string" && e.nodeName.toLowerCase().includes("goalin")
      );
      if (!hasGoalin) break;
    }
    const nextList = Array.isArray(el?.next) ? el.next : [];
    const nxt = nextList.find(
      (id) => Number.isInteger(id) && id >= 0 && id < elements.length && !primaryVisited.has(id)
    );
    cur = nxt !== undefined ? nxt : -1;
  }

  const branchUsed = new Set();
  const branches = [];

  for (let i = 0; i < elements.length; i += 1) {
    if (primaryVisited.has(i) || branchUsed.has(i)) continue;
    const el = elements[i];
    if (!el || !Array.isArray(el.path) || el.path.length === 0) continue;
    if (typeof el.name === "string" && /warp/i.test(el.name)) continue;

    // Walk backward if there is an unvisited predecessor so we start at the branch fork
    let head = i;
    const guardBack = new Set([head]);
    while (true) {
      const hEl = elements[head];
      const prevList = Array.isArray(hEl?.prev) ? hEl.prev : [];
      const unvisPrev = prevList.find(
        (p) =>
          Number.isInteger(p) &&
          p >= 0 &&
          p < elements.length &&
          !primaryVisited.has(p) &&
          !branchUsed.has(p) &&
          !guardBack.has(p)
      );
      if (unvisPrev === undefined) break;
      guardBack.add(unvisPrev);
      head = unvisPrev;
    }

    const chainEls = [];
    let walk = head;
    while (
      Number.isInteger(walk) &&
      walk >= 0 &&
      walk < elements.length &&
      !primaryVisited.has(walk) &&
      !branchUsed.has(walk)
    ) {
      branchUsed.add(walk);
      const wEl = elements[walk];
      if (!wEl || (typeof wEl.name === "string" && /warp/i.test(wEl.name))) break;
      chainEls.push(wEl);
      const nextList = Array.isArray(wEl.next) ? wEl.next : [];
      const nxt = nextList.find(
        (n) =>
          Number.isInteger(n) &&
          n >= 0 &&
          n < elements.length &&
          !primaryVisited.has(n) &&
          !branchUsed.has(n)
      );
      walk = nxt !== undefined ? nxt : -1;
    }

    if (chainEls.length === 0) continue;

    const firstEl = chainEls[0];
    const lastEl = chainEls[chainEls.length - 1];
    const parentId = Array.isArray(firstEl.prev)
      ? firstEl.prev.find((p) => primaryVisited.has(p))
      : undefined;
    const childId = Array.isArray(lastEl.next)
      ? lastEl.next.find((n) => primaryVisited.has(n))
      : undefined;

    // A genuine shortcut / split branch must both fork from and rejoin the primary course
    // (excludes post-finish-line cooldown dummy tails on single-lap open courses).
    if (parentId === undefined || childId === undefined) continue;

    const rawPts = [];
    if (Array.isArray(elements[parentId]?.path)) {
      const pPath = elements[parentId].path;
      const pLast = pPath[pPath.length - 1];
      const cFirst = firstEl.path[0];
      if (
        Array.isArray(pLast) &&
        Array.isArray(cFirst) &&
        Math.hypot(pLast[0] - cFirst[0], pLast[1] - cFirst[1], pLast[2] - cFirst[2]) < 35
      ) {
        rawPts.push(pLast);
      }
    }

    for (const cEl of chainEls) {
      for (const pt of cEl.path || []) {
        if (Array.isArray(pt) && pt.length >= 3) {
          rawPts.push(pt);
        }
      }
    }

    if (Array.isArray(elements[childId]?.path)) {
      const chFirst = elements[childId].path[0];
      const cLast = rawPts[rawPts.length - 1];
      if (
        Array.isArray(chFirst) &&
        Array.isArray(cLast) &&
        Math.hypot(chFirst[0] - cLast[0], chFirst[1] - cLast[1], chFirst[2] - cLast[2]) < 35
      ) {
        rawPts.push(chFirst);
      }
    }

    // Filter any internal >90m jump artifacts inside branch elements
    const cleanInput = [];
    for (let k = 0; k < rawPts.length; k += 1) {
      const p = rawPts[k];
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
      const posThree = [p[0], p[2], -p[1]];
      if (cleanInput.length > 0) {
        const prev = cleanInput[cleanInput.length - 1].pos;
        const dist = Math.hypot(
          posThree[0] - prev[0],
          posThree[1] - prev[1],
          posThree[2] - prev[2]
        );
        if (dist > 90) break;
        if (dist < 0.2) continue;
      }
      const tanThree =
        p.length >= 6 && Number.isFinite(p[3]) && Number.isFinite(p[4]) && Number.isFinite(p[5])
          ? [p[3], p[5], -p[4]]
          : null;
      cleanInput.push({ pos: posThree, tan: tanThree, up: [0, 1, 0] });
    }

    if (cleanInput.length >= 2) {
      const built = buildCruiseRoute(cleanInput, { closed: false, spacingM: 2.0 });
      if (built && built.samples.length >= 3 && built.lapLengthM >= 18) {
        branches.push(
          built.samples.map((s) => ({
            pos: [s.pos[0], -s.pos[2], s.pos[1]],
          }))
        );
      }
    }
  }

  return branches;
}

/**
 * Extract explicit authored `warpnext` portal jumps (`[fromWorldPos, toWorldPos]`).
 */
function extractWarpPortalLinks(worldGraph) {
  const elements = Array.isArray(worldGraph?.elements) ? worldGraph.elements : null;
  if (!elements) return [];
  const links = [];
  for (const el of elements) {
    if (!el || typeof el.name !== "string" || !/warp/i.test(el.name)) continue;
    if (!Array.isArray(el.path) || el.path.length === 0) continue;
    const fromPt = el.path[0];
    const targetId = Array.isArray(el.next) ? el.next[0] : -1;
    const targetEl =
      Number.isInteger(targetId) && targetId >= 0 && targetId < elements.length
        ? elements[targetId]
        : null;
    const toPt =
      targetEl && Array.isArray(targetEl.path) && targetEl.path.length > 0
        ? targetEl.path[0]
        : el.path[el.path.length - 1];
    if (!Array.isArray(fromPt) || !Array.isArray(toPt)) continue;
    const dist2d = Math.hypot(toPt[0] - fromPt[0], toPt[1] - fromPt[1]);
    if (dist2d >= 35) {
      links.push({
        from: [fromPt[0], fromPt[1], fromPt[2] || 0],
        to: [toPt[0], toPt[1], toPt[2] || 0],
      });
    }
  }
  return links;
}

/**
 * Build clean 2D+Z topological circuit geometry for `trackId`.
 */
export function buildClean2dCircuitData(trackId) {
  const ctx = getTrackAssetContext();
  const meta = ctx.trackMap[trackId] || null;
  const transform = computeTrackTransform(meta);
  const officialLaps =
    ctx.poolLapsById.get(trackId) ||
    ctx.propTracks[trackId]?.lapCount ||
    2;

  if (transform) {
    const rawGraph =
      loadAssetJson(`tracks/graph_${trackId}.json`) ||
      ctx.railElementGraphs[trackId] ||
      null;

    if (rawGraph && Array.isArray(rawGraph.elements) && rawGraph.elements.length > 0) {
      const worldGraph = courseGraphToWorld(rawGraph, transform);
      const extracted = worldGraph ? extractCruiseInputFromWorldGraph(worldGraph) : null;
      const route = extracted
        ? buildCruiseRoute(extracted.points, {
            closed: extracted.closed,
            spacingM: 2.0,
          })
        : null;

      if (route && route.samples.length >= 4) {
        const chains = [];
        let cur = [];
        for (let i = 0; i < route.samples.length; i += 1) {
          if (i > 0 && route.cutFlags[i] === 1 && cur.length > 0) {
            chains.push(cur);
            cur = [];
          }
          const s = route.samples[i];
          cur.push({
            pos: [s.pos[0], -s.pos[2], s.pos[1]],
            tan: [s.tan[0], -s.tan[2], s.tan[1]],
          });
        }
        if (cur.length > 0) chains.push(cur);

        let isClosedLoop = Boolean(route.closed && chains.length === 1);
        // If a multi-lap warp circuit (like `ice_R01`) ends its final chain within
        // 55m of start along the same forward heading, bridge the finish straight cleanly.
        if (!isClosedLoop && chains.length >= 1 && officialLaps >= 2) {
          const firstPt = chains[0][0];
          const lastChain = chains[chains.length - 1];
          const lastPt = lastChain[lastChain.length - 1];
          const gap = Math.hypot(
            firstPt.pos[0] - lastPt.pos[0],
            firstPt.pos[1] - lastPt.pos[1]
          );
          const dotTan =
            firstPt.tan[0] * lastPt.tan[0] + firstPt.tan[1] * lastPt.tan[1];
          if (gap > 0.5 && gap < 55 && dotTan > 0.65) {
            lastChain.push({
              pos: [...firstPt.pos],
              tan: [...firstPt.tan],
            });
          }
        }

        const branches = extractShortcutBranches(worldGraph);
        const warpLinks = extractWarpPortalLinks(worldGraph);

        return {
          trackId,
          sourceKind: "1s-course-spline",
          mirrorX: transform.mirrorX,
          closed: isClosedLoop,
          isOpenSprint: !route.closed && officialLaps === 1 && chains.length === 1,
          lapLengthM: Math.round(route.lapLengthM),
          sampleCount: route.samples.length,
          chains,
          branches,
          warpLinks,
        };
      }
    }

    // Fallback A: `rail-polyline.json`
    const railEntry = ctx.railTracks[trackId];
    if (railEntry && typeof railEntry === "object") {
      let longest = null;
      for (const val of Object.values(railEntry)) {
        if (!val || !Array.isArray(val.polylines)) continue;
        const worldPolys = railPolylineToWorld(val.polylines, transform);
        for (const poly of worldPolys || []) {
          if (Array.isArray(poly) && poly.length >= 3) {
            if (!longest || poly.length > longest.length) longest = poly;
          }
        }
      }
      if (longest) {
        const inputPts = longest.map((p) => ({
          pos: [p[0], p[2] || 0, -p[1]],
          up: [0, 1, 0],
        }));
        const closed =
          Math.hypot(
            longest[0][0] - longest[longest.length - 1][0],
            longest[0][1] - longest[longest.length - 1][1]
          ) < 35;
        const route = buildCruiseRoute(inputPts, { closed, spacingM: 2.0 });
        if (route && route.samples.length >= 4) {
          const pts = route.samples.map((s) => ({
            pos: [s.pos[0], -s.pos[2], s.pos[1]],
            tan: [s.tan[0], -s.tan[2], s.tan[1]],
          }));
          return {
            trackId,
            sourceKind: "rail-polyline-spline",
            mirrorX: transform.mirrorX,
            closed,
            isOpenSprint: !closed,
            lapLengthM: Math.round(route.lapLengthM),
            sampleCount: pts.length,
            chains: [pts],
            branches: [],
            warpLinks: [],
          };
        }
      }
    }
  }

  // Fallback B: `track-minimap-index.json` (`X-051`)
  const idxEntry = ctx.minimapIndexTracks[trackId];
  if (idxEntry) {
    const decoded = decodeMinimapIndexEntry(idxEntry);
    if (decoded && decoded.centerline.points.length >= 2) {
      const pts = decoded.centerline.points.map((p) => {
        const pos = Array.isArray(p) ? p : p.pos;
        const tan = !Array.isArray(p) && Array.isArray(p.tan) ? p.tan : [1, 0, 0];
        return { pos: [pos[0], pos[1], pos[2] || 0], tan };
      });
      return {
        trackId,
        sourceKind: "minimap-index-v1",
        mirrorX: decoded.mirrorX,
        closed: decoded.centerline.closed,
        isOpenSprint: !decoded.centerline.closed,
        lapLengthM: 0,
        sampleCount: pts.length,
        chains: [pts],
        branches: [],
        warpLinks: [],
      };
    }
  }

  throw new Error(`No 2D course spline data found for trackId="${trackId}"`);
}

/**
 * 2D line-segment intersection test (`AB` vs `CD`).
 * Returns `{ x, y, t, u }` if strictly/inclusively intersecting, else `null`.
 */
function intersectSegments2d(ax, ay, bx, by, cx, cy, dx, dy) {
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-8) return null;
  const qpX = cx - ax;
  const qpY = cy - ay;
  const t = (qpX * sY - qpY * sX) / denom;
  const u = (qpX * rY - qpY * rX) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return {
      x: ax + t * rX,
      y: ay + t * rY,
      t,
      u,
    };
  }
  return null;
}

/**
 * Extract a local sub-polyline centered at sample `centerFloatIdx` spanning `±halfLenPx`
 * in 2D screen pixels along `screenChain`.
 */
function extractScreenSubspan(screenChain, closed, centerFloatIdx, halfLenPx) {
  const n = screenChain.length;
  if (n < 2) return [];
  const i0 = clamp(Math.floor(centerFloatIdx), 0, n - 1);
  const i1 = closed ? (i0 + 1) % n : Math.min(n - 1, i0 + 1);
  const frac = clamp(centerFloatIdx - Math.floor(centerFloatIdx), 0, 1);
  const cx = screenChain[i0].x + (screenChain[i1].x - screenChain[i0].x) * frac;
  const cy = screenChain[i0].y + (screenChain[i1].y - screenChain[i0].y) * frac;

  const backPts = [];
  let remBack = halfLenPx;
  let prevX = cx;
  let prevY = cy;
  let cursor = i0;
  let steps = 0;
  while (remBack > 0 && steps < n - 1) {
    const px = screenChain[cursor].x;
    const py = screenChain[cursor].y;
    const seg = Math.hypot(px - prevX, py - prevY);
    if (seg >= remBack && seg > 1e-6) {
      const f = remBack / seg;
      backPts.push({
        x: prevX + (px - prevX) * f,
        y: prevY + (py - prevY) * f,
      });
      remBack = 0;
      break;
    }
    if (seg > 1e-4) {
      backPts.push({ x: px, y: py });
      remBack -= seg;
      prevX = px;
      prevY = py;
    }
    if (!closed && cursor === 0) break;
    cursor = (cursor - 1 + n) % n;
    steps += 1;
  }

  const fwdPts = [];
  let remFwd = halfLenPx;
  prevX = cx;
  prevY = cy;
  cursor = i1;
  steps = 0;
  while (remFwd > 0 && steps < n - 1) {
    const px = screenChain[cursor].x;
    const py = screenChain[cursor].y;
    const seg = Math.hypot(px - prevX, py - prevY);
    if (seg >= remFwd && seg > 1e-6) {
      const f = remFwd / seg;
      fwdPts.push({
        x: prevX + (px - prevX) * f,
        y: prevY + (py - prevY) * f,
      });
      remFwd = 0;
      break;
    }
    if (seg > 1e-4) {
      fwdPts.push({ x: px, y: py });
      remFwd -= seg;
      prevX = px;
      prevY = py;
    }
    if (!closed && cursor === n - 1) break;
    cursor = (cursor + 1) % n;
    steps += 1;
  }

  backPts.reverse();
  return [...backPts, { x: cx, y: cy }, ...fwdPts];
}

function buildSvgPathD(pts, closed = false) {
  if (!Array.isArray(pts) || pts.length < 2) return "";
  const parts = new Array(pts.length);
  for (let i = 0; i < pts.length; i += 1) {
    parts[i] = `${i === 0 ? "M" : "L"}${fmt(pts[i].x)} ${fmt(pts[i].y)}`;
  }
  return closed ? `${parts.join(" ")} Z` : parts.join(" ");
}

/**
 * Detect genuine 3D overpass crossings (`|zA - zB| >= 3.0m`) in projected 2D screen space
 * and return upper-deck bridge overdraw descriptors sorted bottom-to-top by `upperZ`.
 */
function findOverpassBridges(screenChains, closedMain, roadWidthPx) {
  const segments = [];
  for (let c = 0; c < screenChains.length; c += 1) {
    const chain = screenChains[c];
    const isClosed = c === 0 && closedMain;
    const segCount = isClosed ? chain.length : chain.length - 1;
    for (let i = 0; i < segCount; i += 1) {
      const a = chain[i];
      const b = chain[(i + 1) % chain.length];
      segments.push({
        chainIdx: c,
        segIdx: i,
        chainLen: chain.length,
        isClosed,
        ax: a.x,
        ay: a.y,
        az: a.z,
        bx: b.x,
        by: b.y,
        bz: b.z,
      });
    }
  }

  const rawHits = [];
  const minIndexSeparation = 18; // >= 36m along the same chain so tight hairpins never self-trigger
  for (let i = 0; i < segments.length; i += 1) {
    const s1 = segments[i];
    for (let j = i + 1; j < segments.length; j += 1) {
      const s2 = segments[j];
      if (s1.chainIdx === s2.chainIdx) {
        const diff = Math.abs(s1.segIdx - s2.segIdx);
        const cycDiff = s1.isClosed ? Math.min(diff, s1.chainLen - diff) : diff;
        if (cycDiff < minIndexSeparation) continue;
      }
      // Fast AABB reject
      if (
        Math.max(s1.ax, s1.bx) < Math.min(s2.ax, s2.bx) ||
        Math.min(s1.ax, s1.bx) > Math.max(s2.ax, s2.bx) ||
        Math.max(s1.ay, s1.by) < Math.min(s2.ay, s2.by) ||
        Math.min(s1.ay, s1.by) > Math.max(s2.ay, s2.by)
      ) {
        continue;
      }
      const hit = intersectSegments2d(
        s1.ax,
        s1.ay,
        s1.bx,
        s1.by,
        s2.ax,
        s2.ay,
        s2.bx,
        s2.by
      );
      if (!hit) continue;

      // Require a genuine transverse bridge crossing angle (>= ~20 deg) so stacked
      // parallel multi-story coils (e.g. `beach_R04` Track 9) don't emit grazing cuts.
      const l1 = Math.hypot(s1.bx - s1.ax, s1.by - s1.ay);
      const l2 = Math.hypot(s2.bx - s2.ax, s2.by - s2.ay);
      if (l1 < 1e-5 || l2 < 1e-5) continue;
      const sinAngle =
        Math.abs((s1.bx - s1.ax) * (s2.by - s2.ay) - (s1.by - s1.ay) * (s2.bx - s2.ax)) /
        (l1 * l2);
      if (sinAngle < 0.34) continue;

      const z1 = s1.az + (s1.bz - s1.az) * hit.t;
      const z2 = s2.az + (s2.bz - s2.az) * hit.u;
      if (Math.abs(z1 - z2) < 3.0) continue;

      const s1IsUpper = z1 > z2;
      const upper = s1IsUpper ? s1 : s2;
      const upperT = s1IsUpper ? hit.t : hit.u;
      rawHits.push({
        x: hit.x,
        y: hit.y,
        upperZ: Math.max(z1, z2),
        dz: Math.abs(z1 - z2),
        chainIdx: upper.chainIdx,
        isClosed: upper.isClosed,
        centerFloatIdx: upper.segIdx + upperT,
      });
    }
  }

  // Deduplicate nearby crossing detections in 2D screen space (keep highest deck at stacked hubs)
  rawHits.sort((a, b) => b.upperZ - a.upperZ);
  const deduped = [];
  for (const h of rawHits) {
    const dup = deduped.some(
      (d) => Math.hypot(d.x - h.x, d.y - h.y) < roadWidthPx * 1.75
    );
    if (!dup) deduped.push(h);
  }
  deduped.sort((a, b) => a.upperZ - b.upperZ);

  const bridgeHalfCasingPx = Math.max(22, roadWidthPx * 1.45);
  const bridgeHalfCorePx = bridgeHalfCasingPx + 1.8;

  return deduped.map((h) => {
    const chain = screenChains[h.chainIdx];
    const casingPts = extractScreenSubspan(
      chain,
      h.isClosed,
      h.centerFloatIdx,
      bridgeHalfCasingPx
    );
    const corePts = extractScreenSubspan(
      chain,
      h.isClosed,
      h.centerFloatIdx,
      bridgeHalfCorePx
    );
    return {
      x: Number(h.x.toFixed(1)),
      y: Number(h.y.toFixed(1)),
      upperZ: Number(h.upperZ.toFixed(1)),
      casingPathD: buildSvgPathD(casingPts, false),
      corePathD: buildSvgPathD(corePts, false),
    };
  });
}

/**
 * Build a rotated checkered gate SVG group at `(cx, cy)` aligned perpendicular
 * to screen unit tangent `(tx, ty)`.
 */
function renderCheckeredGateSvg({
  cx,
  cy,
  tx,
  ty,
  halfWidthPx,
  halfDepthPx = 6.2,
  primaryFill = "#FFE600",
  secondaryFill = "#07070A",
  borderStroke = "#FF0F22",
}) {
  const angleDeg = (Math.atan2(ty, tx) * 180) / Math.PI;
  const cols = 2;
  const rows = 6;
  const totalW = halfDepthPx * 2;
  const totalH = halfWidthPx * 2;
  const cellW = totalW / cols;
  const cellH = totalH / rows;
  const cells = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const fill = (r + c) % 2 === 0 ? primaryFill : secondaryFill;
      cells.push(
        `<rect x="${fmt(-halfDepthPx + c * cellW)}" y="${fmt(-halfWidthPx + r * cellH)}" width="${fmt(cellW + 0.25)}" height="${fmt(cellH + 0.25)}" fill="${fill}" />`
      );
    }
  }
  return [
    `<g transform="translate(${fmt(cx)} ${fmt(cy)}) rotate(${fmt(angleDeg)})">`,
    `  <rect x="${fmt(-halfDepthPx - 2.5)}" y="${fmt(-halfWidthPx - 2.5)}" width="${fmt(totalW + 5)}" height="${fmt(totalH + 5)}" rx="2.5" fill="${secondaryFill}" stroke="${borderStroke}" stroke-width="3" />`,
    `  ${cells.join("")}`,
    `</g>`,
  ].join("\n");
}

/**
 * Render a standardized `960x700` Persona 5 2D Top-Down Vector SVG for `trackId`.
 * Returns transparent SVG (for Remotion `<Img>`) and dark-card framed SVG (for standalone viewing).
 */
export function renderP5TrackMinimap(
  trackId,
  {
    outWidth = P5_MINIMAP_WIDTH,
    outHeight = P5_MINIMAP_HEIGHT,
    style = "p5",
  } = {}
) {
  const isArena = String(style || "p5").toLowerCase() === "arena";
  const palette = isArena
    ? {
        shadow: "#0044FF",
        shadowDx: 5,
        shadowDy: 6,
        shadowOpacity: "0.75",
        casing: "#050914",
        road: "#FFFFFF",
        branchCore: "#93C5FD",
        warpStroke: "#38BDF8",
        warpEnd: "#00C47A",
        gatePrimary: "#FFFFFF",
        gateSecondary: "#050914",
        gateBorder: "#0044FF",
        chevronFill: "#00C47A",
        frameBg: "#050914",
        frameGrid: "#0F1B33",
        frameBorder: "#0044FF",
      }
    : {
        shadow: "#D90416",
        shadowDx: 8,
        shadowDy: 9,
        shadowOpacity: "0.94",
        casing: "#07070A",
        road: "#FAFAFA",
        branchCore: "#94A3B8",
        warpStroke: "#00E5FF",
        warpEnd: "#FFE600",
        gatePrimary: "#FFE600",
        gateSecondary: "#07070A",
        gateBorder: "#FF0F22",
        chevronFill: "#FFE600",
        frameBg: "#0C0C12",
        frameGrid: "#1C1C28",
        frameBorder: "#FF0F22",
      };

  const circuit = buildClean2dCircuitData(trackId);

  // Collect all 2D points across primary chains + shortcut branches for unified isotropic framing
  const allPointsForBounds = [];
  for (const ch of circuit.chains) {
    for (const pt of ch) allPointsForBounds.push(pt);
  }
  for (const br of circuit.branches) {
    for (const pt of br) allPointsForBounds.push(pt);
  }

  const padding = 68;
  const layout = computeMinimapLayout(
    { points: allPointsForBounds, closed: circuit.closed },
    {
      width: outWidth,
      height: outHeight,
      padding,
      mirrorX: circuit.mirrorX,
    }
  );
  if (!layout.valid) {
    throw new Error(`computeMinimapLayout returned invalid layout for "${trackId}"`);
  }

  const projectPt = (pt) => {
    const [sx, sy] = layout.project(pt.pos);
    return { x: sx, y: sy, z: pt.pos[2] || 0 };
  };

  const screenChains = circuit.chains.map((ch) => ch.map(projectPt));
  const screenBranches = circuit.branches.map((br) => br.map(projectPt));

  // Measure total projected 2D pixel arc length to adapt road ribbon thickness cleanly:
  // Compact circuits (~1,700px) get bold ~22px roads; dense 9km mountain tracks (~4,500px) get ~13px roads.
  let totalScreenLenPx = 0;
  for (let c = 0; c < screenChains.length; c += 1) {
    const ch = screenChains[c];
    for (let i = 1; i < ch.length; i += 1) {
      totalScreenLenPx += Math.hypot(ch[i].x - ch[i - 1].x, ch[i].y - ch[i - 1].y);
    }
  }
  const roadWidthPx = Number(
    clamp(27.5 - totalScreenLenPx / 340, 12.5, 22.5).toFixed(2)
  );
  const borderThicknessPx = Number(clamp(roadWidthPx * 0.34, 4.6, 7.2).toFixed(2));
  const casingWidthPx = Number((roadWidthPx + borderThicknessPx * 2).toFixed(2));
  const branchCoreWidthPx = Number((roadWidthPx * 0.64).toFixed(2));
  const branchCasingWidthPx = Number(
    (branchCoreWidthPx + borderThicknessPx * 1.65).toFixed(2)
  );

  const mainPaths = screenChains.map((ch, idx) =>
    buildSvgPathD(ch, idx === 0 && circuit.closed)
  );
  const branchPaths = screenBranches.map((br) => buildSvgPathD(br, false));

  // Detect genuine 3D overpass bridges
  const overpasses = findOverpassBridges(screenChains, circuit.closed, roadWidthPx);

  // Project explicit warp portal jumps (if any)
  const warpSvgElements = [];
  for (const w of circuit.warpLinks) {
    const [fx, fy] = layout.project(w.from);
    const [tx, ty] = layout.project(w.to);
    const mx = (fx + tx) * 0.5;
    const my = (fy + ty) * 0.5;
    const dx = tx - fx;
    const dy = ty - fy;
    const len = Math.hypot(dx, dy) || 1;
    // Subtle curved arc perpendicular offset so warp trajectory looks intentional & clean
    const curveOff = Math.min(44, len * 0.12);
    const qx = mx - (dy / len) * curveOff;
    const qy = my + (dx / len) * curveOff;
    const arcD = `M${fmt(fx)} ${fmt(fy)} Q${fmt(qx)} ${fmt(qy)} ${fmt(tx)} ${fmt(ty)}`;
    warpSvgElements.push(
      `<path d="${arcD}" fill="none" stroke="${palette.casing}" stroke-width="7.5" stroke-linecap="round" stroke-dasharray="11 11" opacity="0.85" />`,
      `<path d="${arcD}" fill="none" stroke="${palette.warpStroke}" stroke-width="3.6" stroke-linecap="round" stroke-dasharray="11 11" />`,
      `<circle cx="${fmt(fx)}" cy="${fmt(fy)}" r="${fmt(roadWidthPx * 0.48)}" fill="${palette.casing}" stroke="${palette.warpStroke}" stroke-width="3.5" />`,
      `<circle cx="${fmt(tx)}" cy="${fmt(ty)}" r="${fmt(roadWidthPx * 0.48)}" fill="${palette.casing}" stroke="${palette.warpEnd}" stroke-width="3.5" />`
    );
  }

  // Start / Finish Gate & Forward Direction Chevron
  const startWorld = circuit.chains[0][0];
  const [startX, startY] = layout.project(startWorld.pos);
  const [aheadX, aheadY] = layout.project([
    startWorld.pos[0] + startWorld.tan[0],
    startWorld.pos[1] + startWorld.tan[1],
    startWorld.pos[2],
  ]);
  let stx = aheadX - startX;
  let sty = aheadY - startY;
  const stLen = Math.hypot(stx, sty) || 1;
  stx /= stLen;
  sty /= stLen;

  const gateHalfWidthPx = clamp(roadWidthPx * 0.98, 14, 24);
  const startGateSvg = renderCheckeredGateSvg({
    cx: startX,
    cy: startY,
    tx: stx,
    ty: sty,
    halfWidthPx: gateHalfWidthPx,
    primaryFill: palette.gatePrimary,
    secondaryFill: palette.gateSecondary,
    borderStroke: palette.gateBorder,
  });

  // Forward Chevron (`➤`) placed cleanly ahead of the start gate
  const chevDist = gateHalfWidthPx * 0.42 + 20;
  const chevX = startX + stx * chevDist;
  const chevY = startY + sty * chevDist;
  const chevAngleDeg = (Math.atan2(sty, stx) * 180) / Math.PI;
  const startChevronSvg = [
    `<g transform="translate(${fmt(chevX)} ${fmt(chevY)}) rotate(${fmt(chevAngleDeg)})">`,
    `  <polygon points="15,0 -9,-12 -4,0 -9,12" fill="${palette.chevronFill}" stroke="${palette.casing}" stroke-width="4.2" stroke-linejoin="round" />`,
    `</g>`,
  ].join("\n");

  // Optional Finish Gate for 1-lap open A-to-B sprint courses (where finish != start)
  let openFinishGateSvg = "";
  if (circuit.isOpenSprint) {
    const lastChain = circuit.chains[circuit.chains.length - 1];
    const endWorld = lastChain[lastChain.length - 1];
    const [endX, endY] = layout.project(endWorld.pos);
    if (Math.hypot(endX - startX, endY - startY) > 28) {
      const [eAheadX, eAheadY] = layout.project([
        endWorld.pos[0] + endWorld.tan[0],
        endWorld.pos[1] + endWorld.tan[1],
        endWorld.pos[2],
      ]);
      let etx = eAheadX - endX;
      let ety = eAheadY - endY;
      const eLen = Math.hypot(etx, ety) || 1;
      etx /= eLen;
      ety /= eLen;
      openFinishGateSvg = renderCheckeredGateSvg({
        cx: endX,
        cy: endY,
        tx: etx,
        ty: ety,
        halfWidthPx: gateHalfWidthPx * 0.92,
        primaryFill: palette.road,
        secondaryFill: palette.casing,
        borderStroke: palette.warpEnd,
      });
    }
  }

  const coreLayers = [
    `  <!-- Layer 1: Accent Offset Shadow -->`,
    `  <g transform="translate(${palette.shadowDx} ${palette.shadowDy})" opacity="${palette.shadowOpacity}">`,
    ...branchPaths.map(
      (d) =>
        `    <path d="${d}" fill="none" stroke="${palette.shadow}" stroke-width="${fmt(branchCasingWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),
    ...mainPaths.map(
      (d) =>
        `    <path d="${d}" fill="none" stroke="${palette.shadow}" stroke-width="${fmt(casingWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),
    `  </g>`,

    `  <!-- Layer 2: Secondary Shortcut / Split Branches -->`,
    ...branchPaths.map(
      (d) =>
        `  <path d="${d}" fill="none" stroke="${palette.casing}" stroke-width="${fmt(branchCasingWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),
    ...branchPaths.map(
      (d) =>
        `  <path d="${d}" fill="none" stroke="${palette.branchCore}" stroke-width="${fmt(branchCoreWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),

    `  <!-- Layer 3: Main Circuit Continuous Casing & Crisp White Road -->`,
    ...mainPaths.map(
      (d) =>
        `  <path d="${d}" fill="none" stroke="${palette.casing}" stroke-width="${fmt(casingWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),
    ...mainPaths.map(
      (d) =>
        `  <path d="${d}" fill="none" stroke="${palette.road}" stroke-width="${fmt(roadWidthPx)}" stroke-linecap="round" stroke-linejoin="round" />`
    ),

    ...(overpasses.length > 0
      ? [
          `  <!-- Layer 4: Elevation-Sorted Overpass Bridge Crossings (Butt-Capped Zero-Seam) -->`,
          ...overpasses.flatMap((ov) => [
            `  <path d="${ov.casingPathD}" fill="none" stroke="${palette.casing}" stroke-width="${fmt(casingWidthPx + 1.2)}" stroke-linecap="butt" stroke-linejoin="round" />`,
            `  <path d="${ov.corePathD}" fill="none" stroke="${palette.road}" stroke-width="${fmt(roadWidthPx + 0.4)}" stroke-linecap="round" stroke-linejoin="round" />`,
          ]),
        ]
      : []),

    ...(warpSvgElements.length > 0
      ? [`  <!-- Layer 5: Warp Portal Trajectories -->`, ...warpSvgElements.map((s) => `  ${s}`)]
      : []),

    `  <!-- Layer 6: Checkered Start/Finish Gates & Driving Direction Chevron -->`,
    ...(openFinishGateSvg ? [openFinishGateSvg] : []),
    startGateSvg,
    startChevronSvg,
  ].join("\n");

  const transparentSvg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${outWidth} ${outHeight}" width="${outWidth}" height="${outHeight}">`,
    coreLayers,
    `</svg>`,
    ``,
  ].join("\n");

  // Dark-card framed SVG for direct standalone inspection in Finder / QuickLook / Browser
  const gridLines = [];
  for (let gx = 56; gx < outWidth; gx += 56) {
    gridLines.push(
      `    <line x1="${gx}" y1="0" x2="${gx}" y2="${outHeight}" stroke="${palette.frameGrid}" stroke-width="1.2" />`
    );
  }
  for (let gy = 56; gy < outHeight; gy += 56) {
    gridLines.push(
      `    <line x1="0" y1="${gy}" x2="${outWidth}" y2="${gy}" stroke="${palette.frameGrid}" stroke-width="1.2" />`
    );
  }

  const framedSvg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${outWidth} ${outHeight}" width="${outWidth}" height="${outHeight}">`,
    `  <rect x="0" y="0" width="${outWidth}" height="${outHeight}" fill="${palette.frameBg}" />`,
    `  <g>`,
    ...gridLines,
    `  </g>`,
    `  <rect x="2" y="2" width="${outWidth - 4}" height="${outHeight - 4}" fill="none" stroke="${palette.frameBorder}" stroke-width="4" />`,
    coreLayers,
    `</svg>`,
    ``,
  ].join("\n");

  return {
    trackId,
    width: outWidth,
    height: outHeight,
    sourceKind: circuit.sourceKind,
    closed: circuit.closed,
    isOpenSprint: circuit.isOpenSprint,
    lapLengthM: circuit.lapLengthM,
    sampleCount: circuit.sampleCount,
    chainCount: circuit.chains.length,
    shortcutCount: circuit.branches.length,
    overpassCount: overpasses.length,
    warpCount: circuit.warpLinks.length,
    roadWidthPx,
    screenLenPx: Math.round(totalScreenLenPx),
    startMarkerScreen: {
      x: Number(startX.toFixed(1)),
      y: Number(startY.toFixed(1)),
      forward: [Number(stx.toFixed(3)), Number(sty.toFixed(3))],
    },
    transparentSvg,
    framedSvg,
    sha256: sha256Hex(transparentSvg),
  };
}

/**
 * Ensure `arena/video/public/minimaps/[arena/]<trackId>.svg` exists for Remotion rendering.
 * Returns the Remotion-relative asset path (`minimaps/<trackId>.svg` or `minimaps/arena/<trackId>.svg`).
 */
export function ensureP5TrackMinimap(trackId, { force = false, style = "p5" } = {}) {
  const cleanId = String(trackId || "village_R01").trim() || "village_R01";
  const isArena = String(style || "p5").toLowerCase() === "arena";
  const dir = isArena
    ? path.join(VIDEO_ROOT, "public", "minimaps", "arena")
    : path.join(VIDEO_ROOT, "public", "minimaps");
  fs.mkdirSync(dir, { recursive: true });
  const relPath = isArena
    ? `minimaps/arena/${cleanId}.svg`
    : `minimaps/${cleanId}.svg`;
  const absPath = path.join(VIDEO_ROOT, "public", relPath);
  if (!force && fs.existsSync(absPath) && fs.statSync(absPath).size > 256) {
    return relPath;
  }
  const rendered = renderP5TrackMinimap(cleanId, { style });
  fs.writeFileSync(absPath, rendered.transparentSvg, "utf8");
  return relPath;
}

/**
 * Generate all 22 Popular Speed Tracks (`popular_speed`) into:
 *   - `arena/video/public/minimaps/<trackId>.svg`
 *   - `arena/video/out/popular-22-minimaps/<NN>-<trackId>.svg`
 *   - `arena/video/out/popular-22-minimaps/index.html`
 *   - `arena/video/out/popular-22-minimaps/manifest.json`
 */
export function generatePopular22Minimaps({
  inspectionOutDir = path.join(VIDEO_ROOT, "out", "popular-22-minimaps"),
  force = true,
} = {}) {
  const ctx = getTrackAssetContext();
  const popularDetails = ctx.poolsJson?.popularPool?.details;
  if (!Array.isArray(popularDetails) || popularDetails.length === 0) {
    throw new Error("Missing popularPool.details in arena/byoa/track-pools.json");
  }

  const publicMinimapDir = path.join(VIDEO_ROOT, "public", "minimaps");
  fs.mkdirSync(publicMinimapDir, { recursive: true });
  fs.mkdirSync(inspectionOutDir, { recursive: true });

  // Clean up legacy Turn-2 flood-fill raster `.png` thumbnails so only clean 2D vector maps remain
  for (const dir of [publicMinimapDir, inspectionOutDir]) {
    for (const name of fs.readdirSync(dir)) {
      if (
        name.endsWith(".png") &&
        name !== "popular-22-contact-sheet.png"
      ) {
        fs.rmSync(path.join(dir, name), { force: true });
      }
    }
  }

  const entries = [];
  for (let i = 0; i < popularDetails.length; i += 1) {
    const item = popularDetails[i];
    const idxStr = String(i + 1).padStart(2, "0");
    const rendered = renderP5TrackMinimap(item.id);

    const publicSvgPath = path.join(publicMinimapDir, `${item.id}.svg`);
    if (force || !fs.existsSync(publicSvgPath)) {
      fs.writeFileSync(publicSvgPath, rendered.transparentSvg, "utf8");
    }

    const framedFileName = `${idxStr}-${item.id}.svg`;
    const framedAbsPath = path.join(inspectionOutDir, framedFileName);
    fs.writeFileSync(framedAbsPath, rendered.framedSvg, "utf8");

    entries.push({
      index: i + 1,
      id: item.id,
      zhName: item.names?.zh || item.display || item.id,
      enName: item.names?.en || item.id,
      theme: item.theme || "",
      laps: item.laps || 2,
      difficulty: item.difficulty || 3,
      width: rendered.width,
      height: rendered.height,
      lapLengthM: rendered.lapLengthM,
      sampleCount: rendered.sampleCount,
      overpassCount: rendered.overpassCount,
      shortcutCount: rendered.shortcutCount,
      warpCount: rendered.warpCount,
      roadWidthPx: rendered.roadWidthPx,
      closed: rendered.closed,
      sourceKind: rendered.sourceKind,
      hasStartLine: Boolean(rendered.startMarkerScreen),
      sha256: rendered.sha256.slice(0, 16),
      framedFile: framedFileName,
      framedAbsPath,
      publicSvgPath,
    });
  }

  const manifestPath = path.join(inspectionOutDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schema: "rekart-p5-popular-minimaps/v2-vector-2d",
        poolId: ctx.poolsJson?.popularPool?.id || "popular_speed",
        count: entries.length,
        tracks: entries,
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const cardsHtml = entries
    .map(
      (e) => `
      <article class="card">
        <header class="card-head">
          <span class="badge">#${String(e.index).padStart(2, "0")}</span>
          <div class="titles">
            <div class="zh">${e.zhName}</div>
            <div class="meta">${e.id} · ${e.laps} LAPS · ${"★".repeat(e.difficulty)}</div>
          </div>
        </header>
        <a href="./${e.framedFile}" target="_blank" class="thumb-wrap">
          <img src="./${e.framedFile}" alt="${e.zhName} (${e.id})" loading="eager" />
        </a>
        <footer class="card-foot">
          <span>LEN: ${e.lapLengthM}m</span>
          <span>BRIDGES: ${e.overpassCount}${e.shortcutCount ? ` · CUTS: ${e.shortcutCount}` : ""}${e.warpCount ? ` · WARP: ${e.warpCount}` : ""}</span>
          <span>${e.closed ? "LOOP" : "SPRINT"}</span>
        </footer>
      </article>`
    )
    .join("\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>睿卡公开赛 · REKART ARENA · 22 热门赛道 2D 矢量顶视缩略图目视检验表</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 34px 48px;
      background: #07070A;
      color: #FAFAFA;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    }
    .hero {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 5px solid #D90416;
      padding-bottom: 18px;
      margin-bottom: 26px;
      gap: 16px;
      flex-wrap: wrap;
    }
    .hero h1 {
      margin: 0;
      font-size: 32px;
      font-weight: 900;
      letter-spacing: 0.03em;
    }
    .hero .brand {
      background: #D90416;
      color: #FAFAFA;
      border: 3px solid #FAFAFA;
      padding: 4px 14px;
      margin-right: 12px;
      display: inline-block;
      transform: skewX(-10deg);
    }
    .hero .legend {
      font-size: 15px;
      color: #E5E7EB;
      background: #12121A;
      border: 2px solid #FFE600;
      padding: 8px 16px;
      font-weight: 700;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
      gap: 22px;
    }
    .card {
      background: #101016;
      border: 3px solid #FAFAFA;
      box-shadow: 8px 8px 0 #D90416;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .card-head {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 14px;
      background: #07070A;
      border-bottom: 2px solid rgba(255,255,255,0.18);
    }
    .badge {
      background: #FFE600;
      color: #07070A;
      font-weight: 900;
      font-size: 20px;
      padding: 4px 10px;
      transform: skewX(-10deg);
      border: 2px solid #07070A;
    }
    .zh {
      font-size: 21px;
      font-weight: 900;
      line-height: 1.15;
    }
    .meta {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: #FFE600;
      margin-top: 2px;
      font-weight: 700;
    }
    .thumb-wrap {
      display: block;
      background: #0C0C12;
      line-height: 0;
    }
    .thumb-wrap img {
      width: 100%;
      height: auto;
      display: block;
    }
    .card-foot {
      display: flex;
      justify-content: space-between;
      padding: 8px 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #9CA3AF;
      background: #07070A;
      border-top: 1px solid rgba(255,255,255,0.12);
    }
  </style>
</head>
<body>
  <div class="hero">
    <h1><span class="brand">睿卡公开赛 · REKART ARENA</span>22 热门竞速赛道 · 2D 矢量顶视图（官方 .1s 中心线样条）</h1>
    <div class="legend">纯白主路 + 银灰捷径 ｜ 立体高架上下叠压 ｜ 青色虚线：传送门 ｜ 黄黑格 + ➤：发车线与方向</div>
  </div>
  <section class="grid">
    ${cardsHtml}
  </section>
</body>
</html>
`;

  const htmlPath = path.join(inspectionOutDir, "index.html");
  fs.writeFileSync(htmlPath, html, "utf8");

  return {
    count: entries.length,
    inspectionOutDir,
    htmlPath,
    manifestPath,
    entries,
  };
}

function main() {
  const args = process.argv.slice(2);
  const trackArg = args.find((a) => a.startsWith("--track="));
  if (trackArg) {
    const id = trackArg.slice("--track=".length).trim();
    const rel = ensureP5TrackMinimap(id, { force: true });
    console.log(`[P5 MINIMAP 2D] Generated ${id} -> public/${rel}`);
    return;
  }

  const t0 = Date.now();
  const res = generatePopular22Minimaps({ force: true });
  console.log(
    `[P5 MINIMAP 2D] Generated ${res.count} popular speed track 2D vector thumbnails in ${(
      (Date.now() - t0) /
      1000
    ).toFixed(2)}s:`
  );
  for (const e of res.entries) {
    console.log(
      `  #${String(e.index).padStart(2, "0")} ${e.id.padEnd(14)} | ${e.zhName.padEnd(16)} | len=${String(e.lapLengthM).padStart(4)}m | w=${String(e.roadWidthPx).padStart(5)}px | bridges=${String(e.overpassCount).padStart(2)} | cuts=${e.shortcutCount} | warps=${e.warpCount} | ${e.closed ? "LOOP  " : "SPRINT"} | sha=${e.sha256}`
    );
  }
  console.log(`  Gallery HTML : ${res.htmlPath}`);
  console.log(`  Manifest JSON: ${res.manifestPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
