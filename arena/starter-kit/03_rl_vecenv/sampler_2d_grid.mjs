/*
 * ReKart Arena Starter Template 03 — 2D Local Heightfield & Obstacle Grid Sampler
 *
 * Proves how 2D CNN policies train and compete with ZERO commercial RGB textures,
 * using strictly the 4 official Arena v2 read-only geometry primitives:
 *   - `getStaticGeometry()`
 *   - `queryHeightfieldBatch(points)`
 *   - `queryRaysBatch(origins, dirs, maxDist)`
 *   - `queryCourseNearest(point)`
 *
 * Output tensor layout: NCHW Float32Array of shape `[3, 16, 16]`
 *   - 3 * 16 * 16 = 768 floats = 3,072 bytes (<= 256 KB obs budget)
 *   - Channel 0 (0..255)   : Ego-centric ground elevation delta (z - kart.z) / 5m in [-1, 1] (-1 = off-road void)
 *   - Channel 1 (256..511) : Ego-centric ray obstacle / barrier wall occupancy in [0, 1]
 *   - Channel 2 (512..767) : Ego-centric course centerline ribbon guidance in [0, 1]
 */

export const GRID_CHANNELS = 3;
export const GRID_HEIGHT = 16;
export const GRID_WIDTH = 16;
export const GRID_CELLS = GRID_HEIGHT * GRID_WIDTH; // 256
export const GRID_OBS_DIM = GRID_CHANNELS * GRID_CELLS; // 768
export const GRID_OBS_BYTES = GRID_OBS_DIM * 4; // 3,072 bytes

const FWD_MIN_M = -4.0;
const FWD_STEP_M = 4.0; // -4 m .. +56 m (16 rows)
const LAT_MIN_M = -18.75;
const LAT_STEP_M = 2.5; // -18.75 m .. +18.75 m (16 cols)
const MAX_RAY_DIST = 60.0;

const RAY_ANGLES_DEG = [
  -75, -60, -45, -30, -15, 0, 15, 30, 45, 60, 75,
];
const RAY_COUNT = RAY_ANGLES_DEG.length;
const RAY_COS = Float64Array.from(RAY_ANGLES_DEG, (d) => Math.cos((d * Math.PI) / 180));
const RAY_SIN = Float64Array.from(RAY_ANGLES_DEG, (d) => Math.sin((d * Math.PI) / 180));

const HF_ROWS = 5;
const HF_COLS = 5;
const HF_COUNT = HF_ROWS * HF_COLS; // 25 batched heightfield probes, bilinearly upsampled to 16x16
const HF_FWD = new Float64Array(HF_COUNT);
const HF_LAT = new Float64Array(HF_COUNT);
for (let r = 0; r < HF_ROWS; r += 1) {
  const df = FWD_MIN_M + (r * (GRID_HEIGHT - 1) / (HF_ROWS - 1)) * FWD_STEP_M;
  for (let c = 0; c < HF_COLS; c += 1) {
    const idx = r * HF_COLS + c;
    HF_FWD[idx] = df;
    HF_LAT[idx] = LAT_MIN_M + (c * (GRID_WIDTH - 1) / (HF_COLS - 1)) * LAT_STEP_M;
  }
}

// Reusable scratch buffers to keep per-step GC pressure near zero.
const SCRATCH_HF_POINTS = Array.from({ length: HF_COUNT }, () => [0, 0, 0]);
const SCRATCH_COARSE_Z = new Float32Array(HF_COUNT);
const SCRATCH_COARSE_HIT = new Uint8Array(HF_COUNT);
const SCRATCH_RAY_ORIGIN = [0, 0, 0];
const SCRATCH_RAY_ORIGINS = Array.from({ length: RAY_COUNT }, () => SCRATCH_RAY_ORIGIN);
const SCRATCH_RAY_DIRS = Array.from({ length: RAY_COUNT }, () => [0, 0, 0]);
const SCRATCH_EGO_SEGS = [];

const CELL_FWD = new Float64Array(GRID_CELLS);
const CELL_LAT = new Float64Array(GRID_CELLS);
for (let r = 0; r < GRID_HEIGHT; r += 1) {
  const df = FWD_MIN_M + r * FWD_STEP_M;
  for (let c = 0; c < GRID_WIDTH; c += 1) {
    const idx = r * GRID_WIDTH + c;
    CELL_FWD[idx] = df;
    CELL_LAT[idx] = LAT_MIN_M + c * LAT_STEP_M;
  }
}

// Precomputed flat route segment array [ax, ay, az, bx, by, bz, ...]
let cachedSegments = new Float32Array(0);
let cachedSegmentCount = 0;

function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [0, 1, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function pointToSegDistSq2D(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const len2 = abx * abx + aby * aby;
  if (len2 <= 1e-10) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = clamp(((px - ax) * abx + (py - ay) * aby) / len2, 0.0, 1.0);
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

export function precompute(staticGeometry) {
  const sections =
    staticGeometry && Array.isArray(staticGeometry.routeSections)
      ? staticGeometry.routeSections
      : [];
  const segList = [];
  for (let si = 0; si < sections.length; si += 1) {
    const pts = Array.isArray(sections[si].points) ? sections[si].points : [];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      segList.push(
        Number(a[0]) || 0,
        Number(a[1]) || 0,
        Number(a[2]) || 0,
        Number(b[0]) || 0,
        Number(b[1]) || 0,
        Number(b[2]) || 0
      );
    }
  }
  cachedSegments = Float32Array.from(segList);
  cachedSegmentCount = Math.floor(cachedSegments.length / 6);
  return {
    cacheBytes: Math.max(64, cachedSegments.byteLength),
    segmentCount: cachedSegmentCount,
    gridShape: [GRID_CHANNELS, GRID_HEIGHT, GRID_WIDTH],
  };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(GRID_OBS_DIM);
  const pos = frameState.position;
  const px = Number(pos[0]) || 0;
  const py = Number(pos[1]) || 0;
  const pz = Number(pos[2]) || 0;
  const fwd = norm3(frameState.forward);
  // Native basis: frameState.right = up x forward points to the kart's LEFT (+lat is leftward).
  const rgt = norm3(frameState.right);
  const up = norm3(frameState.up);

  if (cachedSegmentCount === 0 && queries && typeof queries.getStaticGeometry === "function") {
    const geo = queries.getStaticGeometry();
    if (geo && Array.isArray(geo.routeSections) && geo.routeSections.length > 0) {
      precompute(geo);
    }
  }

  // 1. Channel 0: Batched 5x5 ego-centric heightfield probes bilinearly rasterized onto 16x16 grid
  for (let i = 0; i < HF_COUNT; i += 1) {
    const df = HF_FWD[i];
    const dl = HF_LAT[i];
    const pt = SCRATCH_HF_POINTS[i];
    pt[0] = px + fwd[0] * df + rgt[0] * dl;
    pt[1] = py + fwd[1] * df + rgt[1] * dl;
    pt[2] = pz;
  }
  const hfHits = queries.queryHeightfieldBatch(SCRATCH_HF_POINTS);
  const coarseZ = SCRATCH_COARSE_Z;
  const coarseHit = SCRATCH_COARSE_HIT;
  for (let i = 0; i < HF_COUNT; i += 1) {
    const h = hfHits && hfHits[i];
    if (h && h.hit && Number.isFinite(h.z)) {
      coarseZ[i] = clamp((h.z - pz) / 5.0, -1.0, 1.0);
      coarseHit[i] = 1;
    } else {
      coarseZ[i] = -1.0;
      coarseHit[i] = 0;
    }
  }

  const ch1Offset = GRID_CELLS;
  const ch2Offset = GRID_CELLS * 2;
  const rScale = (HF_ROWS - 1) / (GRID_HEIGHT - 1);
  const cScale = (HF_COLS - 1) / (GRID_WIDTH - 1);
  for (let r = 0; r < GRID_HEIGHT; r += 1) {
    const rf = r * rScale;
    const r0 = Math.floor(rf);
    const r1 = Math.min(HF_ROWS - 1, r0 + 1);
    const tr = rf - r0;
    for (let c = 0; c < GRID_WIDTH; c += 1) {
      const cf = c * cScale;
      const c0 = Math.floor(cf);
      const c1 = Math.min(HF_COLS - 1, c0 + 1);
      const tc = cf - c0;
      const i00 = r0 * HF_COLS + c0;
      const i01 = r0 * HF_COLS + c1;
      const i10 = r1 * HF_COLS + c0;
      const i11 = r1 * HF_COLS + c1;
      const idx = r * GRID_WIDTH + c;
      if (coarseHit[i00] || coarseHit[i01] || coarseHit[i10] || coarseHit[i11]) {
        const top = coarseZ[i00] * (1 - tc) + coarseZ[i01] * tc;
        const bot = coarseZ[i10] * (1 - tc) + coarseZ[i11] * tc;
        obs[idx] = top * (1 - tr) + bot * tr;
      } else {
        obs[idx] = -1.0;
        obs[ch1Offset + idx] = 0.5; // Off-road void boundary hint on obstacle channel
      }
    }
  }

  // 2. Channel 1: 11-ray horizontal obstacle fan rasterized onto ego grid
  SCRATCH_RAY_ORIGIN[0] = px + up[0] * 0.6;
  SCRATCH_RAY_ORIGIN[1] = py + up[1] * 0.6;
  SCRATCH_RAY_ORIGIN[2] = pz + up[2] * 0.6;
  for (let i = 0; i < RAY_COUNT; i += 1) {
    const dx = fwd[0] * RAY_COS[i] + rgt[0] * RAY_SIN[i];
    const dy = fwd[1] * RAY_COS[i] + rgt[1] * RAY_SIN[i];
    const dz = fwd[2] * RAY_COS[i] + rgt[2] * RAY_SIN[i];
    const invLen = 1.0 / (Math.hypot(dx, dy, dz) || 1.0);
    const dst = SCRATCH_RAY_DIRS[i];
    dst[0] = dx * invLen;
    dst[1] = dy * invLen;
    dst[2] = dz * invLen;
  }
  const rayHits = queries.queryRaysBatch(SCRATCH_RAY_ORIGINS, SCRATCH_RAY_DIRS, MAX_RAY_DIST);
  for (let i = 0; i < RAY_COUNT; i += 1) {
    const h = rayHits && rayHits[i];
    if (!h || !h.hit || !Number.isFinite(h.distance)) continue;
    const hitDist = h.distance;
    const cAngle = RAY_COS[i];
    const sAngle = RAY_SIN[i];
    const hitF = hitDist * cAngle;
    const hitL = hitDist * sAngle;
    const hr = Math.round((hitF - FWD_MIN_M) / FWD_STEP_M);
    const hc = Math.round((hitL - LAT_MIN_M) / LAT_STEP_M);
    if (hr >= 0 && hr < GRID_HEIGHT && hc >= 0 && hc < GRID_WIDTH) {
      obs[ch1Offset + hr * GRID_WIDTH + hc] = 1.0;
    }
    // Mark occluded shadow cells behind the wall hit along this ray
    for (let step = 1; step <= 4; step += 1) {
      const sd = hitDist + step * 3.0;
      const sf = sd * cAngle;
      const sl = sd * sAngle;
      const sr = Math.round((sf - FWD_MIN_M) / FWD_STEP_M);
      const sc = Math.round((sl - LAT_MIN_M) / LAT_STEP_M);
      if (sr >= 0 && sr < GRID_HEIGHT && sc >= 0 && sc < GRID_WIDTH) {
        const cellIdx = ch1Offset + sr * GRID_WIDTH + sc;
        if (obs[cellIdx] < 0.75) obs[cellIdx] = 0.75;
      }
    }
  }

  // 3. Channel 2: Ego-centric course centerline ribbon from cached routeSections (fallback: queryCourseNearest)
  if (cachedSegmentCount > 0) {
    // Transform nearby route segments once into ego 2D (forward, lateral) coordinates
    SCRATCH_EGO_SEGS.length = 0;
    for (let s = 0; s < cachedSegmentCount; s += 1) {
      const base = s * 6;
      const dax = cachedSegments[base] - px;
      const day = cachedSegments[base + 1] - py;
      const daz = cachedSegments[base + 2] - pz;
      const dbx = cachedSegments[base + 3] - px;
      const dby = cachedSegments[base + 4] - py;
      const dbz = cachedSegments[base + 5] - pz;
      const af = dax * fwd[0] + day * fwd[1] + daz * fwd[2];
      const al = dax * rgt[0] + day * rgt[1] + daz * rgt[2];
      const bf = dbx * fwd[0] + dby * fwd[1] + dbz * fwd[2];
      const bl = dbx * rgt[0] + dby * rgt[1] + dbz * rgt[2];
      // Broadphase cull segments far outside the local 60m x 40m grid
      if (Math.max(af, bf) < FWD_MIN_M - 20 || Math.min(af, bf) > FWD_MIN_M + GRID_HEIGHT * FWD_STEP_M + 20) {
        continue;
      }
      if (Math.max(al, bl) < LAT_MIN_M - 20 || Math.min(al, bl) > LAT_MIN_M + GRID_WIDTH * LAT_STEP_M + 20) {
        continue;
      }
      SCRATCH_EGO_SEGS.push(af, al, bf, bl);
    }

    const nEgo = SCRATCH_EGO_SEGS.length;
    if (nEgo > 0) {
      for (let i = 0; i < GRID_CELLS; i += 1) {
        const cf = CELL_FWD[i];
        const cl = CELL_LAT[i];
        let minDist2 = Infinity;
        for (let k = 0; k < nEgo; k += 4) {
          const d2 = pointToSegDistSq2D(
            cf,
            cl,
            SCRATCH_EGO_SEGS[k],
            SCRATCH_EGO_SEGS[k + 1],
            SCRATCH_EGO_SEGS[k + 2],
            SCRATCH_EGO_SEGS[k + 3]
          );
          if (d2 < minDist2) minDist2 = d2;
        }
        obs[ch2Offset + i] = clamp(1.0 - Math.sqrt(minDist2) / 10.0, 0.0, 1.0);
      }
    }
  } else {
    // Fallback ribbon from local course tangent when static routeSections are unavailable
    let nearPoint = null;
    let nearTangent = null;
    try {
      const near = queries.queryCourseNearest(pos);
      if (near && Array.isArray(near.point) && Array.isArray(near.tangent)) {
        nearPoint = near.point;
        nearTangent = near.tangent;
      }
    } catch {
      nearPoint = null;
      nearTangent = null;
    }
    if (nearPoint && nearTangent) {
      const dpx = nearPoint[0] - px;
      const dpy = nearPoint[1] - py;
      const dpz = nearPoint[2] - pz;
      const nf = dpx * fwd[0] + dpy * fwd[1] + dpz * fwd[2];
      const nl = dpx * rgt[0] + dpy * rgt[1] + dpz * rgt[2];
      const tf = nearTangent[0] * fwd[0] + nearTangent[1] * fwd[1] + nearTangent[2] * fwd[2];
      const tl = nearTangent[0] * rgt[0] + nearTangent[1] * rgt[1] + nearTangent[2] * rgt[2];
      const af = nf - tf * 30.0;
      const al = nl - tl * 30.0;
      const bf = nf + tf * 80.0;
      const bl = nl + tl * 80.0;
      for (let i = 0; i < GRID_CELLS; i += 1) {
        const d2 = pointToSegDistSq2D(CELL_FWD[i], CELL_LAT[i], af, al, bf, bl);
        obs[ch2Offset + i] = clamp(1.0 - Math.sqrt(d2) / 10.0, 0.0, 1.0);
      }
    }
  }

  return obs;
}
