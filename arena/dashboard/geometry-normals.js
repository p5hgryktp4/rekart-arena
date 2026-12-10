/**
 * ReKart Arena Dashboard — Pure-JS Canonical CCW Winding, Normal & Lighting Math
 *
 * Shared zero-dependency ES module imported by:
 *   - Browser 3D Replay Viewer (`replay-viewer.js`)
 *   - Node.js Local Art Bridge (`art-bridge.mjs`)
 *   - Unit & regression test suite (`test-dashboard.mjs`)
 *
 * Convention (Right-Handed Z-Up, matching native physics & Three.js front faces):
 *   - Front-facing triangles are counter-clockwise (CCW): `normalize((p1 - p0) x (p2 - p0))`
 *     points outward (for closed volumes, signed volume > 0) and upward (`+Z`) for horizontal roads.
 *   - Reflecting X (`mirrorX = true`, `x' = centerX - x`) reverses triangle parity, so every
 *     triangle's `(i1, i2)` indices are swapped synchronously to preserve CCW front faces.
 *   - When transforming normals by an affine matrix `M`, the exact cofactor / inverse-transpose
 *     of the upper-left 3x3 block is used so non-uniform scales and reflections keep normals
 *     orthogonal to surface tangents.
 */

export const KART_NORMALS_FRAME_ZUP_CCW = "local-zup-ccw";

function roundTo(v, scale) {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * scale) / scale;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Swap `(i1, i2)` on every triangle in place, reversing CW <-> CCW winding.
 */
export function swapTriangleWindingInPlace(indices) {
  if (!indices || indices.length < 3) return indices;
  const end = indices.length - (indices.length % 3);
  for (let i = 0; i < end; i += 3) {
    const tmp = indices[i + 1];
    indices[i + 1] = indices[i + 2];
    indices[i + 2] = tmp;
  }
  return indices;
}

/**
 * Return a copied index buffer with `(i1, i2)` swapped on every triangle.
 */
export function swapTriangleWinding(indices) {
  if (!indices) return new Uint32Array(0);
  const copy = ArrayBuffer.isView(indices)
    ? new Uint32Array(indices)
    : Array.from(indices);
  return swapTriangleWindingInPlace(copy);
}

/**
 * Compute exact signed volume `sum(v0 . (v1 x v2)) / 6` centered around the mesh centroid.
 * Positive for closed outward-CCW meshes; negative for inward-CW meshes.
 */
export function computeSignedVolume(positions, indices) {
  if (!positions || !indices || positions.length < 9 || indices.length < 3) return 0;
  const vc = Math.floor(positions.length / 3);
  if (vc === 0) return 0;

  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < vc; i += 1) {
    cx += positions[i * 3];
    cy += positions[i * 3 + 1];
    cz += positions[i * 3 + 2];
  }
  cx /= vc;
  cy /= vc;
  cz /= vc;

  let vol6 = 0;
  const end = indices.length - (indices.length % 3);
  for (let t = 0; t < end; t += 3) {
    const i0 = indices[t];
    const i1 = indices[t + 1];
    const i2 = indices[t + 2];
    if (i0 >= vc || i1 >= vc || i2 >= vc) continue;
    const ax = positions[i0 * 3] - cx;
    const ay = positions[i0 * 3 + 1] - cy;
    const az = positions[i0 * 3 + 2] - cz;
    const bx = positions[i1 * 3] - cx;
    const by = positions[i1 * 3 + 1] - cy;
    const bz = positions[i1 * 3 + 2] - cz;
    const dx = positions[i2 * 3] - cx;
    const dy = positions[i2 * 3 + 1] - cy;
    const dz = positions[i2 * 3 + 2] - cz;
    vol6 +=
      ax * (by * dz - bz * dy) +
      ay * (bz * dx - bx * dz) +
      az * (bx * dy - by * dx);
  }
  return vol6 / 6;
}

/**
 * Inspect horizontal triangles (`|nz| >= minAbsZ`) and return area-weighted upward-Z stats.
 */
export function computeHorizontalNormalZStats(positions, indices, minAbsZ = 0.5) {
  let upCount = 0;
  let downCount = 0;
  let weightedNz = 0;
  let totalArea2 = 0;

  if (!positions || !indices || positions.length < 9 || indices.length < 3) {
    return { upCount: 0, downCount: 0, totalHoriz: 0, avgNz: 0, weightedNz: 0 };
  }

  const vc = Math.floor(positions.length / 3);
  const end = indices.length - (indices.length % 3);
  for (let t = 0; t < end; t += 3) {
    const i0 = indices[t];
    const i1 = indices[t + 1];
    const i2 = indices[t + 2];
    if (i0 >= vc || i1 >= vc || i2 >= vc) continue;

    const p0x = positions[i0 * 3];
    const p0y = positions[i0 * 3 + 1];
    const p0z = positions[i0 * 3 + 2];
    const e1x = positions[i1 * 3] - p0x;
    const e1y = positions[i1 * 3 + 1] - p0y;
    const e1z = positions[i1 * 3 + 2] - p0z;
    const e2x = positions[i2 * 3] - p0x;
    const e2y = positions[i2 * 3 + 1] - p0y;
    const e2z = positions[i2 * 3 + 2] - p0z;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-10) continue;

    const unitNz = nz / len;
    if (Math.abs(unitNz) >= minAbsZ) {
      if (unitNz > 0) upCount += 1;
      else downCount += 1;
      weightedNz += nz;
      totalArea2 += len;
    }
  }

  const totalHoriz = upCount + downCount;
  return {
    upCount,
    downCount,
    totalHoriz,
    avgNz: totalArea2 > 1e-10 ? weightedNz / totalArea2 : 0,
    weightedNz,
  };
}

/**
 * Compute area-weighted smooth vertex normals from CCW triangles `(p1 - p0) x (p2 - p0)`,
 * matching `THREE.BufferGeometry.prototype.computeVertexNormals()`.
 */
export function computeSmoothNormalsCcw(
  positions,
  indices,
  { asArray = false, roundDigits = null } = {}
) {
  const vc = positions ? Math.floor(positions.length / 3) : 0;
  const accum = new Float64Array(vc * 3);
  const end = indices ? indices.length - (indices.length % 3) : 0;

  for (let i = 0; i < end; i += 3) {
    const i0 = indices[i];
    const i1 = indices[i + 1];
    const i2 = indices[i + 2];
    if (i0 >= vc || i1 >= vc || i2 >= vc) continue;

    const p0x = positions[i0 * 3];
    const p0y = positions[i0 * 3 + 1];
    const p0z = positions[i0 * 3 + 2];
    const e1x = positions[i1 * 3] - p0x;
    const e1y = positions[i1 * 3 + 1] - p0y;
    const e1z = positions[i1 * 3 + 2] - p0z;
    const e2x = positions[i2 * 3] - p0x;
    const e2y = positions[i2 * 3 + 1] - p0y;
    const e2z = positions[i2 * 3 + 2] - p0z;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    accum[i0 * 3] += nx;
    accum[i0 * 3 + 1] += ny;
    accum[i0 * 3 + 2] += nz;
    accum[i1 * 3] += nx;
    accum[i1 * 3 + 1] += ny;
    accum[i1 * 3 + 2] += nz;
    accum[i2 * 3] += nx;
    accum[i2 * 3 + 1] += ny;
    accum[i2 * 3 + 2] += nz;
  }

  const out = asArray ? new Array(vc * 3) : new Float32Array(vc * 3);
  const scale = Number.isInteger(roundDigits) && roundDigits > 0 ? 10 ** roundDigits : 0;

  for (let v = 0; v < vc; v += 1) {
    const nx = accum[v * 3];
    const ny = accum[v * 3 + 1];
    const nz = accum[v * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      const ux = nx / len;
      const uy = ny / len;
      const uz = nz / len;
      out[v * 3] = scale ? roundTo(ux, scale) : ux;
      out[v * 3 + 1] = scale ? roundTo(uy, scale) : uy;
      out[v * 3 + 2] = scale ? roundTo(uz, scale) : uz;
    } else {
      out[v * 3] = 0;
      out[v * 3 + 1] = 0;
      out[v * 3 + 2] = 1;
    }
  }
  return out;
}

/**
 * Transform a normal vector by the exact cofactor / inverse-transpose of the upper-left
 * 3x3 block of a row-major 4x4 matrix `m`. Preserves orthogonality under non-uniform scales
 * and reflections (multiplying by `sign(det)` so outward orientation stays consistent when
 * paired with winding flip on `det < 0`).
 */
export function transformNormalInverseTranspose(m, nx, ny, nz) {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[4], a11 = m[5], a12 = m[6];
  const a20 = m[8], a21 = m[9], a22 = m[10];

  // Cofactor matrix C = det(A) * A^{-T}
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;

  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);

  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const sign = det < 0 ? -1 : 1;

  const tx = (c00 * nx + c01 * ny + c02 * nz) * sign;
  const ty = (c10 * nx + c11 * ny + c12 * nz) * sign;
  const tz = (c20 * nx + c21 * ny + c22 * nz) * sign;
  const len = Math.hypot(tx, ty, tz);
  if (len > 1e-12) {
    return [tx / len, ty / len, tz / len];
  }
  return [0, 0, 1];
}

/**
 * Transform positions (with optional `mirrorX`), synchronize triangle winding to canonical
 * right-handed CCW, optionally enforce upward `+Z` ground or outward closed-volume winding,
 * and compute smooth vertex normals.
 */
export function normalizeMeshGeometryCcw({
  positions,
  indices,
  mirrorX = false,
  centerX = 0,
  centerY = 0,
  groundZ = 0,
  ensureUpwardZ = false,
  ensureOutwardClosed = false,
  closedVolumeThreshold = 1e-5,
  computeNormals = true,
} = {}) {
  const vc = positions ? Math.floor(positions.length / 3) : 0;
  const outPos = new Float32Array(vc * 3);
  for (let v = 0; v < vc; v += 1) {
    const x = positions[v * 3];
    const y = positions[v * 3 + 1];
    const z = positions[v * 3 + 2];
    outPos[v * 3] = mirrorX ? centerX - x : x - centerX;
    outPos[v * 3 + 1] = y - centerY;
    outPos[v * 3 + 2] = z - groundZ;
  }

  const outIdx = new Uint32Array(indices || 0);
  let flippedForMirror = false;
  let flippedForCanonicalCcw = false;

  if (mirrorX && outIdx.length >= 3) {
    swapTriangleWindingInPlace(outIdx);
    flippedForMirror = true;
  }

  let upStats = null;
  let signedVolume = 0;

  if (ensureUpwardZ && outIdx.length >= 3) {
    upStats = computeHorizontalNormalZStats(outPos, outIdx);
    if (upStats.totalHoriz > 0 && upStats.weightedNz < -1e-6) {
      swapTriangleWindingInPlace(outIdx);
      flippedForCanonicalCcw = true;
      upStats = computeHorizontalNormalZStats(outPos, outIdx);
    }
  } else if (ensureOutwardClosed && outIdx.length >= 3) {
    signedVolume = computeSignedVolume(outPos, outIdx);
    if (signedVolume < -closedVolumeThreshold) {
      swapTriangleWindingInPlace(outIdx);
      flippedForCanonicalCcw = true;
      signedVolume = -signedVolume;
    }
  }

  const normals = computeNormals ? computeSmoothNormalsCcw(outPos, outIdx) : null;
  return {
    positions: outPos,
    indices: outIdx,
    normals,
    flippedForMirror,
    flippedForCanonicalCcw,
    signedVolume,
    upStats,
  };
}

/**
 * Align a 3D light position vector with `mirrorX` so mirrored and unmirrored tracks
 * receive symmetric directional illumination.
 */
export function alignLightPositionForMirrorX(pos, mirrorX = false) {
  const x = Number(pos && pos[0]) || 0;
  const y = Number(pos && pos[1]) || 0;
  const z = Number(pos && pos[2]) || 0;
  return [mirrorX ? -x : x, y, z];
}

/**
 * Parse `?debug=...` query flags for the 3D Replay Viewer.
 * Supports single or comma-separated tokens: `normals`, `frontside`, `litwhite` / `brightness`.
 */
export function parseDebugQueryParams(searchStr = "") {
  const raw = String(searchStr || "").trim();
  if (!raw) {
    return { hasDebugParam: false, mode: "standard", forceFrontSide: false };
  }
  const qs = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
  const val = qs.get("debug");
  if (val === null) {
    return { hasDebugParam: false, mode: "standard", forceFrontSide: false };
  }
  const tokens = String(val)
    .toLowerCase()
    .split(/[,\s+|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let mode = "standard";
  let forceFrontSide = false;
  for (const tok of tokens) {
    if (tok === "normals" || tok === "normal") mode = "normals";
    else if (tok === "litwhite" || tok === "brightness" || tok === "light") mode = "litwhite";
    else if (tok === "frontside" || tok === "front" || tok === "cull") forceFrontSide = true;
  }
  return {
    hasDebugParam: tokens.length > 0,
    mode,
    forceFrontSide,
  };
}
