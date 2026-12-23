import React, { useMemo } from "react";

/**
 * Zero-Dependency ISO/IEC 18004 Standard QR Code Matrix Generator (Byte Mode, EC Level M).
 *
 * Supports Versions 1..6 (up to 106 UTF-8 bytes at Error Correction Level M = 15% recovery),
 * evaluates all 8 standard data masks using ISO penalty rules, and renders crisp pure-vector SVG.
 */

interface QrVersionSpec {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocks: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Table 9 & Annex E — Error Correction Level M (format indicator bits = 0b00)
const QR_LEVEL_M_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 10, numBlocks: 1, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 16, numBlocks: 1, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 26, numBlocks: 1, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 18, numBlocks: 2, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 24, numBlocks: 2, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 16, numBlocks: 4, alignmentCenters: [6, 34] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildReedSolomonGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeReedSolomonRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildReedSolomonGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function utf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const arr: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    arr.push(input.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(arr);
}

function computeFormatBits(ecIndicator: number, maskPattern: number): number {
  const data = ((ecIndicator & 0x3) << 3) | (maskPattern & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return (((data << 10) | rem) ^ 0x5412) & 0x7fff;
}

function maskBit(maskPattern: number, row: number, col: number): boolean {
  switch (maskPattern) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function writeFormatModules(
  modules: Uint8Array[],
  isFunction: boolean[][],
  ecIndicator: number,
  maskPattern: number
): void {
  const size = modules.length;
  const bits = computeFormatBits(ecIndicator, maskPattern);
  const bitAt = (idx: number) => ((bits >> idx) & 1) === 1;

  const setFn = (r: number, c: number, dark: boolean) => {
    modules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = true;
  };

  // Top-left copy (ISO/IEC 18004 Fig. 25):
  //   col 8, rows 0..5 -> bits 0..5; (row 7, col 8) -> bit 6; (row 8, col 8) -> bit 7;
  //   (row 8, col 7) -> bit 8; row 8, cols 5..0 -> bits 9..14
  for (let i = 0; i <= 5; i += 1) setFn(i, 8, bitAt(i));
  setFn(7, 8, bitAt(6));
  setFn(8, 8, bitAt(7));
  setFn(8, 7, bitAt(8));
  for (let i = 9; i < 15; i += 1) setFn(8, 14 - i, bitAt(i));

  // Second copy:
  //   row 8, cols (size-1)..(size-8) -> bits 0..7
  //   col 8, rows (size-7)..(size-1) -> bits 8..14 + dark module at (row size-8, col 8)
  for (let i = 0; i < 8; i += 1) setFn(8, size - 1 - i, bitAt(i));
  for (let i = 8; i < 15; i += 1) setFn(size - 15 + i, 8, bitAt(i));
  setFn(size - 8, 8, true);
}

function computeMaskPenalty(modules: Uint8Array[]): number {
  const n = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < n; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = modules[r][c];
      if (
        modules[r][c + 1] === v &&
        modules[r + 1][c] === v &&
        modules[r + 1][c + 1] === v
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const matchesFinder = (line: number[], idx: number) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k += 1) {
      if (line[idx + k] !== p1[k]) m1 = false;
      if (line[idx + k] !== p2[k]) m2 = false;
    }
    return m1 || m2;
  };
  for (let r = 0; r < n; r += 1) {
    const rowArr = Array.from(modules[r]);
    for (let c = 0; c <= n - 11; c += 1) {
      if (matchesFinder(rowArr, c)) penalty += 40;
    }
  }
  for (let c = 0; c < n; c += 1) {
    const colArr: number[] = [];
    for (let r = 0; r < n; r += 1) colArr.push(modules[r][c]);
    for (let r = 0; r <= n - 11; r += 1) {
      if (matchesFinder(colArr, r)) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let darkCount = 0;
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = n * n;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const payload = utf8Bytes(String(text || "https://arena.rekart.racing"));

  const spec = QR_LEVEL_M_SPECS.find((cand) => {
    const dataCap = cand.totalCodewords - cand.ecCodewordsPerBlock * cand.numBlocks;
    // Byte mode header for V1..9: 4-bit mode (0100) + 8-bit length = 12 bits = 1.5 bytes
    return Math.ceil((12 + payload.length * 8) / 8) <= dataCap;
  });

  if (!spec) {
    throw new Error(`QR payload exceeds Version 6-M capacity (${payload.length} bytes)`);
  }

  const dataCapacity = spec.totalCodewords - spec.ecCodewordsPerBlock * spec.numBlocks;

  // Build bit stream: 0100 (Byte mode) + 8-bit length + data bytes + terminator + pad bytes
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i += 1) {
    pushBits(payload[i], 8);
  }
  const maxBits = dataCapacity * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(dataCapacity);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i * 8 + j];
    dataBytes[i] = b;
  }
  for (let i = byteLen; i < dataCapacity; i += 1) {
    dataBytes[i] = (i - byteLen) % 2 === 0 ? 0xec : 0x11;
  }

  // Split into equal blocks (Versions 1..6 Level M all divide evenly into `numBlocks`)
  const blockDataLen = dataCapacity / spec.numBlocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.numBlocks; b += 1) {
    const slice = dataBytes.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(computeReedSolomonRemainder(slice, spec.ecCodewordsPerBlock));
  }

  const finalCodewords: number[] = [];
  for (let i = 0; i < blockDataLen; i += 1) {
    for (let b = 0; b < spec.numBlocks; b += 1) {
      finalCodewords.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < spec.numBlocks; b += 1) {
      finalCodewords.push(ecBlocks[b][i]);
    }
  }

  const size = spec.version * 4 + 17;
  const baseModules: Uint8Array[] = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false)
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = true;
  };

  // Finder patterns + 1-module light separators
  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(top + dr, left + dc, inOuter && (onBorder || inCore));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of spec.alignmentCenters) {
    for (const ac of spec.alignmentCenters) {
      if (isFunction[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(ar + dr, ac + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info modules
  writeFormatModules(baseModules, isFunction, 0b00, 0);

  // Place data bits in upward/downward 2-column zig-zag
  let bitIdx = 0;
  const totalStreamBits = finalCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        if (isFunction[r][c]) continue;
        let dark = false;
        if (bitIdx < totalStreamBits) {
          const byteVal = finalCodewords[bitIdx >> 3];
          dark = ((byteVal >> (7 - (bitIdx & 7))) & 1) === 1;
        }
        baseModules[r][c] = dark ? 1 : 0;
        bitIdx += 1;
      }
    }
    upward = !upward;
  }

  // Choose optimal mask 0..7 with lowest ISO penalty
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestGrid: Uint8Array[] = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunction[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatModules(candidate, isFunction, 0b00, mask);
    const pen = computeMaskPenalty(candidate);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  void bestMask;
  return bestGrid.map((row) => Array.from(row, (v) => v === 1));
}

export function verifyAndDecodeQrMatrix(matrix: boolean[][]): {
  version: number;
  ecIndicator: number;
  maskPattern: number;
  text: string;
} {
  const size = matrix.length;
  const version = (size - 17) / 4;
  const spec = QR_LEVEL_M_SPECS.find((s) => s.version === version);
  if (!spec || !Number.isInteger(version)) {
    throw new Error(`Invalid QR matrix size: ${size}`);
  }
  if (!matrix[size - 8][8]) {
    throw new Error("Missing mandatory QR dark module at (size-8, 8)");
  }

  const bit = (r: number, c: number) => (matrix[r][c] ? 1 : 0);
  let fmt1 = 0;
  for (let i = 0; i <= 5; i += 1) fmt1 |= bit(i, 8) << i;
  fmt1 |= bit(7, 8) << 6;
  fmt1 |= bit(8, 8) << 7;
  fmt1 |= bit(8, 7) << 8;
  for (let i = 9; i < 15; i += 1) fmt1 |= bit(8, 14 - i) << i;

  let fmt2 = 0;
  for (let i = 0; i < 8; i += 1) fmt2 |= bit(8, size - 1 - i) << i;
  for (let i = 8; i < 15; i += 1) fmt2 |= bit(size - 15 + i, 8) << i;

  if (fmt1 !== fmt2) {
    throw new Error(`QR format copies mismatch: 0x${fmt1.toString(16)} vs 0x${fmt2.toString(16)}`);
  }
  const unmaskedFmt = fmt1 ^ 0x5412;
  const ecIndicator = (unmaskedFmt >> 13) & 0x3;
  const maskPattern = (unmaskedFmt >> 10) & 0x7;
  if (computeFormatBits(ecIndicator, maskPattern) !== fmt1) {
    throw new Error(`QR format BCH checksum failed: 0x${fmt1.toString(16)}`);
  }

  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false)
  );
  const markFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) isFunction[r][c] = true;
      }
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) {
    isFunction[6][i] = true;
    isFunction[i][6] = true;
  }
  for (const ar of spec.alignmentCenters) {
    for (const ac of spec.alignmentCenters) {
      if (isFunction[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) isFunction[ar + dr][ac + dc] = true;
      }
    }
  }
  for (let i = 0; i <= 8; i += 1) {
    isFunction[8][i] = true;
    isFunction[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    isFunction[8][size - 1 - i] = true;
    isFunction[size - 1 - i][8] = true;
  }

  const rawBits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        if (isFunction[r][c]) continue;
        const v = (matrix[r][c] ? 1 : 0) ^ (maskBit(maskPattern, r, c) ? 1 : 0);
        rawBits.push(v);
      }
    }
    upward = !upward;
  }

  const codewords = new Uint8Array(spec.totalCodewords);
  for (let i = 0; i < spec.totalCodewords; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | (rawBits[i * 8 + j] || 0);
    codewords[i] = b;
  }

  const dataCapacity = spec.totalCodewords - spec.ecCodewordsPerBlock * spec.numBlocks;
  const blockDataLen = dataCapacity / spec.numBlocks;
  const dataStream: number[] = [];

  for (let blk = 0; blk < spec.numBlocks; blk += 1) {
    const polyWords: number[] = [];
    for (let i = 0; i < blockDataLen; i += 1) {
      const w = codewords[i * spec.numBlocks + blk];
      polyWords.push(w);
      dataStream.push(w);
    }
    for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
      polyWords.push(codewords[dataCapacity + i * spec.numBlocks + blk]);
    }
    for (let s = 0; s < spec.ecCodewordsPerBlock; s += 1) {
      let syn = 0;
      const root = GF_EXP[s];
      for (let k = 0; k < polyWords.length; k += 1) {
        syn = gfMul(syn, root) ^ polyWords[k];
      }
      if (syn !== 0) {
        throw new Error(`QR Reed-Solomon syndrome S_${s} non-zero (${syn}) in block ${blk}`);
      }
    }
  }

  const dBits: number[] = [];
  for (const w of dataStream) {
    for (let j = 7; j >= 0; j -= 1) dBits.push((w >> j) & 1);
  }
  const readBits = (offset: number, len: number) => {
    let val = 0;
    for (let i = 0; i < len; i += 1) val = (val << 1) | dBits[offset + i];
    return val;
  };
  const mode = readBits(0, 4);
  if (mode !== 0b0100) {
    throw new Error(`Expected QR Byte mode (4), got ${mode}`);
  }
  const byteCount = readBits(4, 8);
  const outBytes = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i += 1) {
    outBytes[i] = readBits(12 + i * 8, 8);
  }
  const text = new TextDecoder("utf-8").decode(outBytes);
  return { version, ecIndicator, maskPattern, text };
}

export const QrCodeSvg: React.FC<{
  value: string;
  size?: number;
  fgColor?: string;
  bgColor?: string;
  quietZoneModules?: number;
}> = ({
  value,
  size = 216,
  fgColor = "#050914",
  bgColor = "#FFFFFF",
  quietZoneModules = 2,
}) => {
  const matrix = useMemo(() => encodeQrMatrix(value), [value]);
  const n = matrix.length;
  const total = n + quietZoneModules * 2;

  const pathData = useMemo(() => {
    const cmds: string[] = [];
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (matrix[r][c]) {
          cmds.push(`M${c + quietZoneModules},${r + quietZoneModules}h1v1h-1z`);
        }
      }
    }
    return cmds.join("");
  }, [matrix, n, quietZoneModules]);

  return React.createElement(
    "svg",
    {
      width: size,
      height: size,
      viewBox: `0 0 ${total} ${total}`,
      shapeRendering: "crispEdges",
      style: { display: "block" },
    },
    React.createElement("rect", { width: total, height: total, fill: bgColor }),
    React.createElement("path", { d: pathData, fill: fgColor })
  );
};
