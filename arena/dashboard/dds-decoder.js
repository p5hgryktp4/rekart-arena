/**
 * ReKart Arena Dashboard — Pure-JS DDS & TGA Texture Decoder
 *
 * Zero-dependency ES module compatible with both browsers and Node.js.
 * Decodes DDS textures (DXT1, DXT3, DXT5, and uncompressed 24/32-bit RGB/RGBA)
 * and TGA textures (uncompressed type 2 and RLE type 10, 24/32-bit) into
 * tightly packed top-down RGBA8 `Uint8Array` buffers.
 */

const DDS_MAGIC = 0x20534444;
const DDS_HEADER_SIZE = 124;
const DDS_DATA_OFFSET = 128;
const MAX_TEXTURE_DIM = 8192;

const DDSD_PITCH = 0x8;
const DDPF_ALPHAPIXELS = 0x1;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;

const FOURCC_DXT1 = 0x31545844;
const FOURCC_DXT3 = 0x33545844;
const FOURCC_DXT5 = 0x35545844;
const FOURCC_DX10 = 0x30315844;

function toUint8View(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new TypeError("Expected an ArrayBuffer or TypedArray");
}

/**
 * Check whether a buffer begins with a valid DDS header (`"DDS "` magic and
 * standard 124-byte header size).
 */
export function isDdsBuffer(buf) {
  if (!buf) return false;
  let bytes;
  try {
    bytes = toUint8View(buf);
  } catch {
    return false;
  }
  if (bytes.byteLength < DDS_DATA_OFFSET) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getUint32(0, true) === DDS_MAGIC && dv.getUint32(4, true) === DDS_HEADER_SIZE;
}

/**
 * Check whether a filename ends with `.tga` (case-insensitive).
 */
export function isTgaFileName(name) {
  return typeof name === "string" && /\.tga$/i.test(name.trim());
}

function unpackRgb565(c, out, offset) {
  const r5 = (c >>> 11) & 31;
  const g6 = (c >>> 5) & 63;
  const b5 = c & 31;
  out[offset] = (r5 << 3) | (r5 >>> 2);
  out[offset + 1] = (g6 << 2) | (g6 >>> 4);
  out[offset + 2] = (b5 << 3) | (b5 >>> 2);
}

function buildDxtColorTable(c0, c1, allowTransparent, table) {
  unpackRgb565(c0, table, 0);
  table[3] = 255;
  unpackRgb565(c1, table, 4);
  table[7] = 255;

  if (!allowTransparent || c0 > c1) {
    table[8] = ((2 * table[0] + table[4] + 1) / 3) | 0;
    table[9] = ((2 * table[1] + table[5] + 1) / 3) | 0;
    table[10] = ((2 * table[2] + table[6] + 1) / 3) | 0;
    table[11] = 255;

    table[12] = ((table[0] + 2 * table[4] + 1) / 3) | 0;
    table[13] = ((table[1] + 2 * table[5] + 1) / 3) | 0;
    table[14] = ((table[2] + 2 * table[6] + 1) / 3) | 0;
    table[15] = 255;
  } else {
    table[8] = (table[0] + table[4]) >>> 1;
    table[9] = (table[1] + table[5]) >>> 1;
    table[10] = (table[2] + table[6]) >>> 1;
    table[11] = 255;

    table[12] = 0;
    table[13] = 0;
    table[14] = 0;
    table[15] = 0;
  }
}

function decodeDxt1(bytes, dv, dataOffset, width, height) {
  const blocksX = Math.max(1, (width + 3) >> 2);
  const blocksY = Math.max(1, (height + 3) >> 2);
  const required = dataOffset + blocksX * blocksY * 8;
  if (bytes.byteLength < required) {
    throw new Error(`Truncated DXT1 DDS data (need ${required} bytes, got ${bytes.byteLength})`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const colors = new Uint8Array(16);
  let off = dataOffset;

  for (let by = 0; by < blocksY; by += 1) {
    const baseY = by << 2;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const baseX = bx << 2;
      const c0 = dv.getUint16(off, true);
      const c1 = dv.getUint16(off + 2, true);
      const bits = dv.getUint32(off + 4, true);
      off += 8;

      buildDxtColorTable(c0, c1, true, colors);

      for (let py = 0; py < 4; py += 1) {
        const y = baseY + py;
        if (y >= height) break;
        const rowOffset = y * width;
        const rowShift = py << 3;
        for (let px = 0; px < 4; px += 1) {
          const x = baseX + px;
          if (x >= width) break;
          const ci = ((bits >>> (rowShift + (px << 1))) & 3) << 2;
          const dst = (rowOffset + x) << 2;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = colors[ci + 3];
        }
      }
    }
  }
  return rgba;
}

function decodeDxt3(bytes, dv, dataOffset, width, height) {
  const blocksX = Math.max(1, (width + 3) >> 2);
  const blocksY = Math.max(1, (height + 3) >> 2);
  const required = dataOffset + blocksX * blocksY * 16;
  if (bytes.byteLength < required) {
    throw new Error(`Truncated DXT3 DDS data (need ${required} bytes, got ${bytes.byteLength})`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const colors = new Uint8Array(16);
  let off = dataOffset;

  for (let by = 0; by < blocksY; by += 1) {
    const baseY = by << 2;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const baseX = bx << 2;
      const alphaOff = off;
      const c0 = dv.getUint16(off + 8, true);
      const c1 = dv.getUint16(off + 10, true);
      const bits = dv.getUint32(off + 12, true);
      off += 16;

      // DXT3 always uses 4-color opaque interpolation for RGB, paired with explicit 4-bit alpha.
      buildDxtColorTable(c0, c1, false, colors);

      for (let py = 0; py < 4; py += 1) {
        const y = baseY + py;
        if (y >= height) break;
        const rowOffset = y * width;
        const rowShift = py << 3;
        const alphaRowOff = alphaOff + (py << 1);
        for (let px = 0; px < 4; px += 1) {
          const x = baseX + px;
          if (x >= width) break;
          const ci = ((bits >>> (rowShift + (px << 1))) & 3) << 2;
          const aByte = bytes[alphaRowOff + (px >> 1)];
          const a4 = (px & 1) === 0 ? (aByte & 15) : (aByte >>> 4);
          const dst = (rowOffset + x) << 2;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = (a4 << 4) | a4;
        }
      }
    }
  }
  return rgba;
}

function decodeDxt5(bytes, dv, dataOffset, width, height) {
  const blocksX = Math.max(1, (width + 3) >> 2);
  const blocksY = Math.max(1, (height + 3) >> 2);
  const required = dataOffset + blocksX * blocksY * 16;
  if (bytes.byteLength < required) {
    throw new Error(`Truncated DXT5 DDS data (need ${required} bytes, got ${bytes.byteLength})`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const colors = new Uint8Array(16);
  const alphaLut = new Uint8Array(8);
  let off = dataOffset;

  for (let by = 0; by < blocksY; by += 1) {
    const baseY = by << 2;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const baseX = bx << 2;
      const a0 = bytes[off];
      const a1 = bytes[off + 1];
      alphaLut[0] = a0;
      alphaLut[1] = a1;
      if (a0 > a1) {
        alphaLut[2] = ((6 * a0 + 1 * a1 + 3) / 7) | 0;
        alphaLut[3] = ((5 * a0 + 2 * a1 + 3) / 7) | 0;
        alphaLut[4] = ((4 * a0 + 3 * a1 + 3) / 7) | 0;
        alphaLut[5] = ((3 * a0 + 4 * a1 + 3) / 7) | 0;
        alphaLut[6] = ((2 * a0 + 5 * a1 + 3) / 7) | 0;
        alphaLut[7] = ((1 * a0 + 6 * a1 + 3) / 7) | 0;
      } else {
        alphaLut[2] = ((4 * a0 + 1 * a1 + 2) / 5) | 0;
        alphaLut[3] = ((3 * a0 + 2 * a1 + 2) / 5) | 0;
        alphaLut[4] = ((2 * a0 + 3 * a1 + 2) / 5) | 0;
        alphaLut[5] = ((1 * a0 + 4 * a1 + 2) / 5) | 0;
        alphaLut[6] = 0;
        alphaLut[7] = 255;
      }

      const lo24 = bytes[off + 2] | (bytes[off + 3] << 8) | (bytes[off + 4] << 16);
      const hi24 = bytes[off + 5] | (bytes[off + 6] << 8) | (bytes[off + 7] << 16);

      const c0 = dv.getUint16(off + 8, true);
      const c1 = dv.getUint16(off + 10, true);
      const bits = dv.getUint32(off + 12, true);
      off += 16;

      // DXT5 always uses 4-color opaque interpolation for RGB, paired with interpolated alpha.
      buildDxtColorTable(c0, c1, false, colors);

      for (let py = 0; py < 4; py += 1) {
        const y = baseY + py;
        if (y >= height) break;
        const rowOffset = y * width;
        const rowBase = py << 2;
        const rowShift = py << 3;
        for (let px = 0; px < 4; px += 1) {
          const x = baseX + px;
          if (x >= width) break;
          const idx = rowBase + px;
          const aCode = idx < 8
            ? (lo24 >>> (idx * 3)) & 7
            : (hi24 >>> ((idx - 8) * 3)) & 7;
          const ci = ((bits >>> (rowShift + (px << 1))) & 3) << 2;
          const dst = (rowOffset + x) << 2;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = alphaLut[aCode];
        }
      }
    }
  }
  return rgba;
}

function analyzeBitMask(mask) {
  const m = mask >>> 0;
  if (m === 0) return { mask: 0, shift: 0, maxVal: 0 };
  let shift = 0;
  let shifted = m;
  while ((shifted & 1) === 0) {
    shifted >>>= 1;
    shift += 1;
  }
  return { mask: m, shift, maxVal: shifted };
}

function extractMaskedChannel(word, ch) {
  if (ch.maxVal === 0) return 0;
  const raw = (word & ch.mask) >>> ch.shift;
  if (ch.maxVal === 255) return raw;
  return Math.round((raw * 255) / ch.maxVal);
}

function decodeUncompressedDds(bytes, dv, dataOffset, width, height, flags, pitch, pfFlags, bpp, rMask, gMask, bMask, aMask) {
  if (bpp !== 24 && bpp !== 32 && bpp !== 16) {
    throw new Error(`Unsupported uncompressed DDS bit depth: ${bpp}`);
  }
  const bytesPerPixel = bpp >> 3;
  const tightStride = width * bytesPerPixel;
  let rowStride = tightStride;
  if (
    (flags & DDSD_PITCH) !== 0 &&
    pitch >= tightStride &&
    pitch <= tightStride + 256 &&
    dataOffset + pitch * height <= bytes.byteLength
  ) {
    rowStride = pitch;
  }

  const required = dataOffset + (height > 0 ? (height - 1) * rowStride + tightStride : 0);
  if (bytes.byteLength < required) {
    throw new Error(`Truncated uncompressed DDS data (need ${required} bytes, got ${bytes.byteLength})`);
  }

  const rCh = analyzeBitMask(rMask);
  const gCh = analyzeBitMask(gMask);
  const bCh = analyzeBitMask(bMask);
  const aCh = analyzeBitMask(aMask);
  const hasAlpha = (pfFlags & DDPF_ALPHAPIXELS) !== 0 && aCh.maxVal > 0;

  const rgba = new Uint8Array(width * height * 4);

  // Fast paths for common 24-bit and 32-bit byte-aligned layouts.
  const isRgba8 = bpp === 32 && rMask === 0x000000ff && gMask === 0x0000ff00 && bMask === 0x00ff0000;
  const isBgra8 = bpp === 32 && bMask === 0x000000ff && gMask === 0x0000ff00 && rMask === 0x00ff0000;
  const isRgb8 = bpp === 24 && rMask === 0x000000ff && gMask === 0x0000ff00 && bMask === 0x00ff0000;
  const isBgr8 = bpp === 24 && bMask === 0x000000ff && gMask === 0x0000ff00 && rMask === 0x00ff0000;

  let dst = 0;
  for (let y = 0; y < height; y += 1) {
    let src = dataOffset + y * rowStride;
    if (isRgba8) {
      for (let x = 0; x < width; x += 1) {
        rgba[dst] = bytes[src];
        rgba[dst + 1] = bytes[src + 1];
        rgba[dst + 2] = bytes[src + 2];
        rgba[dst + 3] = hasAlpha ? bytes[src + 3] : 255;
        src += 4;
        dst += 4;
      }
    } else if (isBgra8) {
      for (let x = 0; x < width; x += 1) {
        rgba[dst] = bytes[src + 2];
        rgba[dst + 1] = bytes[src + 1];
        rgba[dst + 2] = bytes[src];
        rgba[dst + 3] = hasAlpha ? bytes[src + 3] : 255;
        src += 4;
        dst += 4;
      }
    } else if (isRgb8) {
      for (let x = 0; x < width; x += 1) {
        rgba[dst] = bytes[src];
        rgba[dst + 1] = bytes[src + 1];
        rgba[dst + 2] = bytes[src + 2];
        rgba[dst + 3] = 255;
        src += 3;
        dst += 4;
      }
    } else if (isBgr8) {
      for (let x = 0; x < width; x += 1) {
        rgba[dst] = bytes[src + 2];
        rgba[dst + 1] = bytes[src + 1];
        rgba[dst + 2] = bytes[src];
        rgba[dst + 3] = 255;
        src += 3;
        dst += 4;
      }
    } else {
      for (let x = 0; x < width; x += 1) {
        let word = 0;
        if (bytesPerPixel === 4) {
          word = dv.getUint32(src, true);
        } else if (bytesPerPixel === 3) {
          word = bytes[src] | (bytes[src + 1] << 8) | (bytes[src + 2] << 16);
        } else {
          word = dv.getUint16(src, true);
        }
        rgba[dst] = extractMaskedChannel(word, rCh);
        rgba[dst + 1] = extractMaskedChannel(word, gCh);
        rgba[dst + 2] = extractMaskedChannel(word, bCh);
        rgba[dst + 3] = hasAlpha ? extractMaskedChannel(word, aCh) : 255;
        src += bytesPerPixel;
        dst += 4;
      }
    }
  }
  return rgba;
}

/**
 * Decode a DDS binary buffer into top-down RGBA8 pixels.
 * @param {ArrayBuffer | ArrayBufferView} arrayBuffer
 * @returns {{ width: number, height: number, rgba: Uint8Array }}
 */
export function decodeDds(arrayBuffer) {
  const bytes = toUint8View(arrayBuffer);
  if (bytes.byteLength < DDS_DATA_OFFSET) {
    throw new Error(`DDS buffer too short (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== DDS_MAGIC) {
    throw new Error("Invalid DDS magic header");
  }
  const headerSize = dv.getUint32(4, true);
  if (headerSize !== DDS_HEADER_SIZE) {
    throw new Error(`Invalid DDS header size: ${headerSize}`);
  }

  const flags = dv.getUint32(8, true);
  const height = dv.getUint32(12, true);
  const width = dv.getUint32(16, true);
  const pitch = dv.getUint32(20, true);
  if (width < 1 || width > MAX_TEXTURE_DIM || height < 1 || height > MAX_TEXTURE_DIM) {
    throw new Error(`Invalid DDS dimensions: ${width}x${height}`);
  }

  const pfFlags = dv.getUint32(80, true);
  const fourCC = dv.getUint32(84, true);
  const rgbBitCount = dv.getUint32(88, true);
  const rMask = dv.getUint32(92, true);
  const gMask = dv.getUint32(96, true);
  const bMask = dv.getUint32(100, true);
  const aMask = dv.getUint32(104, true);

  let rgba;
  if ((pfFlags & DDPF_FOURCC) !== 0) {
    if (fourCC === FOURCC_DXT1) {
      rgba = decodeDxt1(bytes, dv, DDS_DATA_OFFSET, width, height);
    } else if (fourCC === FOURCC_DXT3) {
      rgba = decodeDxt3(bytes, dv, DDS_DATA_OFFSET, width, height);
    } else if (fourCC === FOURCC_DXT5) {
      rgba = decodeDxt5(bytes, dv, DDS_DATA_OFFSET, width, height);
    } else if (fourCC === FOURCC_DX10) {
      if (bytes.byteLength < DDS_DATA_OFFSET + 20) {
        throw new Error("Truncated DX10 DDS extended header");
      }
      const dxgiFormat = dv.getUint32(DDS_DATA_OFFSET, true);
      const dx10DataOffset = DDS_DATA_OFFSET + 20;
      if (dxgiFormat === 71 || dxgiFormat === 72) {
        rgba = decodeDxt1(bytes, dv, dx10DataOffset, width, height);
      } else if (dxgiFormat === 74 || dxgiFormat === 75) {
        rgba = decodeDxt3(bytes, dv, dx10DataOffset, width, height);
      } else if (dxgiFormat === 77 || dxgiFormat === 78) {
        rgba = decodeDxt5(bytes, dv, dx10DataOffset, width, height);
      } else if (dxgiFormat === 28 || dxgiFormat === 29) {
        rgba = decodeUncompressedDds(
          bytes, dv, dx10DataOffset, width, height, flags, pitch,
          DDPF_RGB | DDPF_ALPHAPIXELS, 32, 0x000000ff, 0x0000ff00, 0x00ff0000, 0xff000000
        );
      } else if (dxgiFormat === 87 || dxgiFormat === 91) {
        rgba = decodeUncompressedDds(
          bytes, dv, dx10DataOffset, width, height, flags, pitch,
          DDPF_RGB | DDPF_ALPHAPIXELS, 32, 0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000
        );
      } else {
        throw new Error(`Unsupported DX10 DXGI format: ${dxgiFormat}`);
      }
    } else {
      const codeStr = String.fromCharCode(
        fourCC & 255,
        (fourCC >>> 8) & 255,
        (fourCC >>> 16) & 255,
        (fourCC >>> 24) & 255
      );
      throw new Error(`Unsupported DDS FourCC: ${codeStr}`);
    }
  } else if ((pfFlags & DDPF_RGB) !== 0) {
    rgba = decodeUncompressedDds(
      bytes, dv, DDS_DATA_OFFSET, width, height, flags, pitch,
      pfFlags, rgbBitCount, rMask, gMask, bMask, aMask
    );
  } else {
    throw new Error(`Unsupported DDS pixel format flags: ${pfFlags}`);
  }

  return { width, height, rgba };
}

/**
 * Decode an uncompressed (type 2) or RLE-compressed (type 10) 24/32-bit TGA
 * buffer into top-down RGBA8 pixels.
 * @param {ArrayBuffer | ArrayBufferView} arrayBuffer
 * @returns {{ width: number, height: number, rgba: Uint8Array }}
 */
export function decodeTga(arrayBuffer) {
  const bytes = toUint8View(arrayBuffer);
  if (bytes.byteLength < 18) {
    throw new Error(`TGA buffer too short (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const idLength = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const colorMapLength = dv.getUint16(5, true);
  const colorMapEntrySize = bytes[7];
  const width = dv.getUint16(12, true);
  const height = dv.getUint16(14, true);
  const pixelDepth = bytes[16];
  const descriptor = bytes[17];

  if (imageType !== 2 && imageType !== 10) {
    throw new Error(`Unsupported TGA image type: ${imageType}`);
  }
  if (width < 1 || width > MAX_TEXTURE_DIM || height < 1 || height > MAX_TEXTURE_DIM) {
    throw new Error(`Invalid TGA dimensions: ${width}x${height}`);
  }
  if (pixelDepth !== 24 && pixelDepth !== 32) {
    throw new Error(`Unsupported TGA pixel depth: ${pixelDepth}`);
  }

  const colorMapBytes = colorMapType === 1
    ? colorMapLength * Math.ceil(colorMapEntrySize / 8)
    : 0;
  let src = 18 + idLength + colorMapBytes;
  if (src > bytes.byteLength) {
    throw new Error("Truncated TGA header / color map");
  }

  const bpp = pixelDepth >> 3;
  const topOrigin = (descriptor & 0x20) !== 0;
  const rightOrigin = (descriptor & 0x10) !== 0;
  const totalPixels = width * height;
  const rgba = new Uint8Array(totalPixels * 4);

  const writePixel = (pixelIndex, b, g, r, a) => {
    const srcY = (pixelIndex / width) | 0;
    const srcX = pixelIndex - srcY * width;
    const dstY = topOrigin ? srcY : (height - 1 - srcY);
    const dstX = rightOrigin ? (width - 1 - srcX) : srcX;
    const dst = (dstY * width + dstX) << 2;
    rgba[dst] = r;
    rgba[dst + 1] = g;
    rgba[dst + 2] = b;
    rgba[dst + 3] = a;
  };

  if (imageType === 2) {
    const required = src + totalPixels * bpp;
    if (bytes.byteLength < required) {
      throw new Error(`Truncated uncompressed TGA data (need ${required} bytes, got ${bytes.byteLength})`);
    }
    for (let i = 0; i < totalPixels; i += 1) {
      const b = bytes[src];
      const g = bytes[src + 1];
      const r = bytes[src + 2];
      const a = bpp === 4 ? bytes[src + 3] : 255;
      src += bpp;
      writePixel(i, b, g, r, a);
    }
  } else {
    let pixelIndex = 0;
    while (pixelIndex < totalPixels) {
      if (src >= bytes.byteLength) {
        throw new Error("Truncated RLE TGA packet header");
      }
      const header = bytes[src++];
      const count = (header & 127) + 1;
      if ((header & 128) !== 0) {
        if (src + bpp > bytes.byteLength) {
          throw new Error("Truncated RLE TGA run pixel");
        }
        const b = bytes[src];
        const g = bytes[src + 1];
        const r = bytes[src + 2];
        const a = bpp === 4 ? bytes[src + 3] : 255;
        src += bpp;
        const limit = Math.min(totalPixels, pixelIndex + count);
        for (; pixelIndex < limit; pixelIndex += 1) {
          writePixel(pixelIndex, b, g, r, a);
        }
      } else {
        const needed = count * bpp;
        if (src + needed > bytes.byteLength) {
          throw new Error("Truncated RLE TGA raw packet");
        }
        const limit = Math.min(totalPixels, pixelIndex + count);
        for (; pixelIndex < limit; pixelIndex += 1) {
          const b = bytes[src];
          const g = bytes[src + 1];
          const r = bytes[src + 2];
          const a = bpp === 4 ? bytes[src + 3] : 255;
          src += bpp;
          writePixel(pixelIndex, b, g, r, a);
        }
      }
    }
  }

  return { width, height, rgba };
}
