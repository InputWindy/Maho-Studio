/**
 * Pure Node.js 8-bit PNG codec plus the DirectX -> OpenGL normal-map green-channel flip.
 *
 * Supported: colour types 0 (grey), 2 (RGB), 4 (grey+alpha) and 6 (RGBA) at bit depth 8, all five
 * scanline filters, CRC-32 verification, zlib inflate/deflate. No third-party dependency and no
 * native addon.
 *
 * The UE 5.6 default normal-map convention is DirectX (green = `-Y`); Maho samples OpenGL-style
 * normal maps (green = `+Y`), so the converter flips the green channel byte-exactly
 * `G' = 255 - G` and leaves red / blue / alpha untouched. A texture already tagged `OpenGL` is
 * copied through unchanged.
 */

import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PNG_FILTER_NONE = 0;
export const PNG_FILTER_SUB = 1;
export const PNG_FILTER_UP = 2;
export const PNG_FILTER_AVERAGE = 3;
export const PNG_FILTER_PAETH = 4;
export const PNG_FILTER_NAMES = Object.freeze(['None', 'Sub', 'Up', 'Average', 'Paeth']);

/** Frozen mapping between PNG colour type and channel count. */
export const COLOR_TYPE_CHANNELS = Object.freeze({ 0: 1, 2: 3, 4: 2, 6: 4 });
const CHANNELS_COLOR_TYPE = Object.freeze({ 1: 0, 2: 4, 3: 2, 4: 6 });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/**
 * CRC-32 as specified by PNG (ISO 3309 / ITU-T V.42).
 *
 * @param {Buffer | Uint8Array} data
 * @param {number} [seed]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(data, seed = 0xffffffff) {
  let crc = seed >>> 0;
  for (let index = 0; index < data.length; index += 1) {
    crc = CRC_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * CRC-32 over a chunk's `type + data`, as PNG specifies (the length field is excluded).
 *
 * `crc32()` finalizes with `^ 0xffffffff`; feeding its *un-finalized* state as the seed for the
 * data run is what makes the two segments one continuous CRC (the trailing finalization happens
 * exactly once, inside the second `crc32()` call).
 *
 * @param {Buffer} typeBuffer four ASCII bytes
 * @param {Buffer} data
 * @returns {number} unsigned 32-bit CRC
 */
function crc32Chunk(typeBuffer, data) {
  const runningState = (crc32(typeBuffer) ^ 0xffffffff) >>> 0;
  return crc32(data, runningState);
}

function writeUInt32BE(value) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

/**
 * Construct one PNG chunk. `type` must be exactly four ASCII letters.
 *
 * @param {string} type
 * @param {Buffer} [data]
 * @returns {Buffer}
 */
export function makeChunk(type, data = Buffer.alloc(0)) {
  if (typeof type !== 'string' || !/^[A-Za-z]{4}$/.test(type)) {
    throw new TypeError('PNG chunk type must be four ASCII letters');
  }
  const typeBuffer = Buffer.from(type, 'ascii');
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const payload = Buffer.concat([typeBuffer, body]);
  return Buffer.concat([writeUInt32BE(body.length), payload, writeUInt32BE(crc32Chunk(typeBuffer, body))]);
}

function paethPredictor(left, above, upperLeft) {
  const prediction = left + above - upperLeft;
  const distanceLeft = Math.abs(prediction - left);
  const distanceAbove = Math.abs(prediction - above);
  const distanceUpperLeft = Math.abs(prediction - upperLeft);
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) {
    return left;
  }
  if (distanceAbove <= distanceUpperLeft) {
    return above;
  }
  return upperLeft;
}

/**
 * Reverse one PNG filter for a single scanline.
 *
 * @param {number} filterType
 * @param {Buffer} filtered
 * @param {Buffer | null} previous
 * @param {number} bytesPerPixel
 * @returns {Buffer}
 */
export function unfilterScanline(filterType, filtered, previous, bytesPerPixel) {
  const output = Buffer.allocUnsafe(filtered.length);
  switch (filterType) {
    case PNG_FILTER_NONE:
      filtered.copy(output);
      break;
    case PNG_FILTER_SUB:
      for (let index = 0; index < filtered.length; index += 1) {
        const left = index >= bytesPerPixel ? output[index - bytesPerPixel] : 0;
        output[index] = (filtered[index] + left) & 0xff;
      }
      break;
    case PNG_FILTER_UP:
      for (let index = 0; index < filtered.length; index += 1) {
        const above = previous === null ? 0 : previous[index];
        output[index] = (filtered[index] + above) & 0xff;
      }
      break;
    case PNG_FILTER_AVERAGE:
      for (let index = 0; index < filtered.length; index += 1) {
        const left = index >= bytesPerPixel ? output[index - bytesPerPixel] : 0;
        const above = previous === null ? 0 : previous[index];
        output[index] = (filtered[index] + Math.floor((left + above) / 2)) & 0xff;
      }
      break;
    case PNG_FILTER_PAETH:
      for (let index = 0; index < filtered.length; index += 1) {
        const left = index >= bytesPerPixel ? output[index - bytesPerPixel] : 0;
        const above = previous === null ? 0 : previous[index];
        const upperLeft = previous === null || index < bytesPerPixel ? 0 : previous[index - bytesPerPixel];
        output[index] = (filtered[index] + paethPredictor(left, above, upperLeft)) & 0xff;
      }
      break;
    default:
      throw new Error(`Unsupported PNG filter type ${filterType}`);
  }
  return output;
}

/**
 * Apply one PNG filter to a single scanline.
 *
 * @param {number} filterType
 * @param {Buffer} scanline
 * @param {Buffer | null} previous
 * @param {number} bytesPerPixel
 * @returns {Buffer}
 */
export function filterScanline(filterType, scanline, previous, bytesPerPixel) {
  const output = Buffer.allocUnsafe(scanline.length);
  for (let index = 0; index < scanline.length; index += 1) {
    const value = scanline[index];
    const left = index >= bytesPerPixel ? scanline[index - bytesPerPixel] : 0;
    const above = previous === null ? 0 : previous[index];
    const upperLeft = previous === null || index < bytesPerPixel ? 0 : previous[index - bytesPerPixel];
    let prediction = 0;
    switch (filterType) {
      case PNG_FILTER_NONE:
        prediction = 0;
        break;
      case PNG_FILTER_SUB:
        prediction = left;
        break;
      case PNG_FILTER_UP:
        prediction = above;
        break;
      case PNG_FILTER_AVERAGE:
        prediction = Math.floor((left + above) / 2);
        break;
      case PNG_FILTER_PAETH:
        prediction = paethPredictor(left, above, upperLeft);
        break;
      default:
        throw new Error(`Unsupported PNG filter type ${filterType}`);
    }
    output[index] = (value - prediction) & 0xff;
  }
  return output;
}

function summarizeFilterScore(filtered) {
  let score = 0;
  for (const value of filtered) {
    score += value < 128 ? value : 256 - value;
  }
  return score;
}

function assertImage(image) {
  if (!image || typeof image !== 'object') {
    throw new TypeError('PNG image must be an object');
  }
  const { width, height, data } = image;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new TypeError('PNG image width and height must be positive integers');
  }
  if (width > 16_384 || height > 16_384) {
    throw new RangeError('PNG dimensions exceed the 16384 pixel safety ceiling');
  }
  let channels = image.channels;
  if (channels === undefined && image.colorType !== undefined) {
    channels = COLOR_TYPE_CHANNELS[image.colorType];
  }
  if (![1, 2, 3, 4].includes(channels)) {
    throw new TypeError('PNG image channels must be 1, 2, 3 or 4');
  }
  if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
    throw new TypeError('PNG image data must be a byte buffer');
  }
  if (data.length !== width * height * channels) {
    throw new RangeError(`PNG data length ${data.length} does not match ${width}x${height}x${channels}`);
  }
  return { width, height, channels, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
}

/**
 * Decode an 8-bit PNG buffer.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {{ width: number, height: number, channels: number, colorType: number, data: Buffer, filterTypes: number[] }}
 */
export function decodePNG(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let offset = PNG_SIGNATURE.length;
  let header = null;
  const idatParts = [];
  let sawEnd = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = buffer.readUInt32BE(offset + 8 + length);
    const actualCrc = crc32Chunk(buffer.subarray(offset + 4, offset + 8), data);
    if (expectedCrc !== actualCrc) {
      throw new Error(`PNG CRC mismatch in chunk ${type}`);
    }
    offset += 12 + length;
    if (type === 'IHDR') {
      if (header !== null) {
        throw new Error('PNG contains more than one IHDR chunk');
      }
      if (data.length !== 13) {
        throw new Error('IHDR chunk must be 13 bytes');
      }
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
  }
  if (header === null) {
    throw new Error('PNG is missing IHDR');
  }
  if (!sawEnd) {
    throw new Error('PNG is missing IEND');
  }
  if (header.width <= 0 || header.height <= 0) {
    throw new Error('PNG dimensions must be positive');
  }
  // UE's texture exporter happily writes a 16-bit PNG for a 16-bit source texture, and a level that
  // contains one must not fail the whole conversion. 16-bit samples are unfiltered exactly like
  // 8-bit ones (the filter operates on BYTES, so the bpp simply doubles) and then reduced to the high
  // byte, which is a plain `value >> 8` for PNG's big-endian sample order.
  if (header.bitDepth !== 8 && header.bitDepth !== 16) {
    throw new Error(`Only 8-bit and 16-bit PNG images are supported, got ${header.bitDepth}`);
  }
  const sampleBytes = header.bitDepth === 16 ? 2 : 1;
  const channels = COLOR_TYPE_CHANNELS[header.colorType];
  if (channels === undefined) {
    throw new Error(`Unsupported PNG colour type ${header.colorType}`);
  }
  if (header.compression !== 0 || header.filter !== 0) {
    throw new Error('Unsupported PNG compression or filter method');
  }
  if (header.interlace !== 0) {
    throw new Error('Interlaced PNG images are not supported');
  }
  if (idatParts.length === 0) {
    throw new Error('PNG is missing IDAT');
  }
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idatParts));
  } catch (error) {
    throw new Error(`PNG zlib inflate failed: ${error.message}`);
  }
  const bytesPerPixel = channels * sampleBytes;
  const rowBytes = header.width * bytesPerPixel;
  if (raw.length !== (rowBytes + 1) * header.height) {
    throw new Error('PNG inflated data length does not match its dimensions');
  }
  const unfiltered = Buffer.allocUnsafe(rowBytes * header.height);
  const filterTypes = [];
  let previous = null;
  for (let row = 0; row < header.height; row += 1) {
    const rowOffset = row * (rowBytes + 1);
    const filterType = raw[rowOffset];
    filterTypes.push(filterType);
    const filtered = raw.subarray(rowOffset + 1, rowOffset + 1 + rowBytes);
    const reconstructed = unfilterScanline(filterType, filtered, previous, bytesPerPixel);
    reconstructed.copy(unfiltered, row * rowBytes);
    previous = reconstructed;
  }
  if (sampleBytes === 1) {
    return {
      width: header.width,
      height: header.height,
      channels,
      colorType: header.colorType,
      bitDepth: header.bitDepth,
      data: unfiltered,
      filterTypes,
    };
  }
  const output = Buffer.allocUnsafe(header.width * header.height * channels);
  for (let pixel = 0; pixel < header.width * header.height; pixel += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      output[pixel * channels + channel] = unfiltered[pixel * channels * 2 + channel * 2];
    }
  }
  return {
    width: header.width,
    height: header.height,
    channels,
    colorType: header.colorType,
    bitDepth: header.bitDepth,
    sourceBitDepth: 16,
    data: output,
    filterTypes,
  };
}

/**
 * Encode an 8-bit PNG. Pass `filterType` 0..4 to force a filter, or leave the strategy adaptive.
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} image
 * @param {{ filterType?: number, filterStrategy?: 'adaptive' | 'fixed', compressionLevel?: number }} [options]
 * @returns {Buffer}
 */
export function encodePNG(image, options = {}) {
  const normalized = assertImage(image);
  const colorType = image.colorType ?? CHANNELS_COLOR_TYPE[normalized.channels];
  if (COLOR_TYPE_CHANNELS[colorType] !== normalized.channels) {
    throw new TypeError('PNG colour type does not match channel count');
  }
  const fixedFilter = options.filterType;
  if (fixedFilter !== undefined && (!Number.isInteger(fixedFilter) || fixedFilter < 0 || fixedFilter > 4)) {
    throw new RangeError('PNG filterType must be an integer in 0..4');
  }
  const isLargeImage = normalized.width * normalized.height > 262_144;
  const strategy =
    options.filterStrategy ?? (fixedFilter === undefined ? (isLargeImage ? 'fixed' : 'adaptive') : 'fixed');
  if (strategy !== 'adaptive' && strategy !== 'fixed') {
    throw new TypeError('PNG filterStrategy must be "adaptive" or "fixed"');
  }
  const rowBytes = normalized.width * normalized.channels;
  const raw = Buffer.allocUnsafe((rowBytes + 1) * normalized.height);
  let previous = null;
  for (let row = 0; row < normalized.height; row += 1) {
    const scanline = normalized.data.subarray(row * rowBytes, (row + 1) * rowBytes);
    let selectedFilter = fixedFilter ?? PNG_FILTER_SUB;
    let filtered = filterScanline(selectedFilter, scanline, previous, normalized.channels);
    if (strategy === 'adaptive') {
      let bestScore = Number.POSITIVE_INFINITY;
      for (let candidate = 0; candidate <= 4; candidate += 1) {
        const candidateBytes = filterScanline(candidate, scanline, previous, normalized.channels);
        const score = summarizeFilterScore(candidateBytes);
        if (score < bestScore) {
          bestScore = score;
          selectedFilter = candidate;
          filtered = candidateBytes;
        }
      }
    }
    const outputOffset = row * (rowBytes + 1);
    raw[outputOffset] = selectedFilter;
    filtered.copy(raw, outputOffset + 1);
    previous = scanline;
  }
  const idat = deflateSync(raw, {
    level: options.compressionLevel ?? (isLargeImage ? 3 : 9),
    memLevel: 8,
    strategy: zlibConstants.Z_DEFAULT_STRATEGY,
  });
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(normalized.width, 0);
  ihdr.writeUInt32BE(normalized.height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Read and decode a PNG file.
 *
 * @param {string} filePath
 * @returns {ReturnType<typeof decodePNG>}
 */
export function readPNG(filePath) {
  return decodePNG(readFileSync(filePath));
}

/**
 * @param {string} filePath
 * @param {Parameters<typeof encodePNG>[0]} image
 * @param {Parameters<typeof encodePNG>[1]} [options]
 */
export function writePNG(filePath, image, options = {}) {
  writeFileSync(filePath, encodePNG(image, options));
}

/**
 * Flip a normal map's green channel (`G' = 255 - G`). RGB and RGBA inputs are supported; red,
 * blue and alpha are preserved byte-for-byte, so the flip is its own inverse.
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} image
 * @returns {{ width: number, height: number, channels: number, colorType: number, data: Buffer }}
 */
export function flipNormalGreenChannel(image) {
  const normalized = assertImage(image);
  if (normalized.channels < 3) {
    throw new TypeError('A normal map must carry at least RGB channels');
  }
  const output = Buffer.from(normalized.data);
  for (let offset = 0; offset < output.length; offset += normalized.channels) {
    output[offset + 1] = 255 - output[offset + 1];
  }
  return {
    width: normalized.width,
    height: normalized.height,
    channels: normalized.channels,
    colorType: image.colorType ?? CHANNELS_COLOR_TYPE[normalized.channels],
    data: output,
  };
}

/**
 * Flip the green channel of an encoded PNG buffer (decodes, flips, re-encodes deterministically).
 *
 * @param {Buffer | Uint8Array} pngBuffer
 * @param {{ filterType?: number, compressionLevel?: number }} [options]
 * @returns {{ buffer: Buffer, width: number, height: number, channels: number }}
 */
export function flipNormalMapPNG(pngBuffer, options = {}) {
  const decoded = decodePNG(pngBuffer);
  const flipped = flipNormalGreenChannel(decoded);
  const isLarge = flipped.width * flipped.height > 262_144;
  return {
    buffer: encodePNG(flipped, {
      filterType: options.filterType ?? PNG_FILTER_UP,
      compressionLevel: options.compressionLevel ?? (isLarge ? 3 : 9),
    }),
    width: flipped.width,
    height: flipped.height,
    channels: flipped.channels,
  };
}

/**
 * Read only the IHDR dimensions/channels of a PNG buffer in O(1) without inflating megabytes of pixels.
 *
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number, channels: number }}
 */
function readPngHeaderFast(buffer) {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  const type = buffer.toString('ascii', 12, 16);
  if (type !== 'IHDR') {
    const full = decodePNG(buffer);
    return { width: full.width, height: full.height, channels: full.channels };
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const colorType = buffer[25];
  const channels = COLOR_TYPE_CHANNELS[colorType];
  if (width <= 0 || height <= 0 || channels === undefined) {
    const full = decodePNG(buffer);
    return { width: full.width, height: full.height, channels: full.channels };
  }
  return { width, height, channels };
}

/**
 * Normal-map conversion entry point driven by the Bundle's `normalConventionType`.
 *
 * @param {Buffer | Uint8Array} pngBuffer
 * @param {{ normalConventionType?: string, isNormalMap?: boolean }} texture
 * @param {{ filterType?: number, compressionLevel?: number }} [options]
 * @returns {{ buffer: Buffer, flipped: boolean, width: number, height: number, channels: number }}
 */
export function convertNormalMap(pngBuffer, texture = {}, options = {}) {
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  const isNormalMap = texture.isNormalMap === true;
  const convention = texture.normalConventionType ?? 'DirectX';
  if (!isNormalMap || convention !== 'DirectX') {
    const header = readPngHeaderFast(buf);
    return {
      buffer: buf,
      flipped: false,
      width: header.width,
      height: header.height,
      channels: header.channels,
    };
  }
  const decoded = decodePNG(buf);
  const flipped = flipNormalGreenChannel(decoded);
  const isLarge = flipped.width * flipped.height > 262_144;
  return {
    buffer: encodePNG(flipped, {
      filterType: options.filterType ?? PNG_FILTER_UP,
      compressionLevel: options.compressionLevel ?? (isLarge ? 3 : 9),
    }),
    flipped: true,
    width: flipped.width,
    height: flipped.height,
    channels: flipped.channels,
  };
}

/**
 * Measure the alpha channel of one decoded image.
 *
 * A Masked / Translucent material only needs a baked mask when its own colour map is FULLY opaque, so
 * the caller needs a cheap, exact answer to "does this image already carry real cutouts?".
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} image
 * @returns {{ width: number, height: number, channels: number, hasAlphaChannel: boolean,
 *   minAlpha: number, maxAlpha: number, transparentPixelCount: number, opaque: boolean }}
 */
export function imageAlphaStats(image) {
  const normalized = assertImage(image);
  const { width, height, channels, data } = normalized;
  // Colour types 0 (grey) and 2 (RGB) carry no alpha sample at all: every pixel is opaque.
  if (channels !== 2 && channels !== 4) {
    return {
      width,
      height,
      channels,
      hasAlphaChannel: false,
      minAlpha: 255,
      maxAlpha: 255,
      transparentPixelCount: 0,
      opaque: true,
    };
  }
  const alphaOffset = channels - 1;
  let minAlpha = 255;
  let maxAlpha = 0;
  let transparentPixelCount = 0;
  for (let offset = alphaOffset; offset < data.length; offset += channels) {
    const alpha = data[offset];
    if (alpha < minAlpha) {
      minAlpha = alpha;
    }
    if (alpha > maxAlpha) {
      maxAlpha = alpha;
    }
    if (alpha < 255) {
      transparentPixelCount += 1;
    }
  }
  return {
    width,
    height,
    channels,
    hasAlphaChannel: true,
    minAlpha,
    maxAlpha,
    transparentPixelCount,
    opaque: minAlpha === 255,
  };
}

/**
 * Measure one channel of one decoded image (used to prove a `Mask` map really contains a cutout).
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} image
 * @param {number} [channel] 0-based channel index
 * @returns {{ channel: number, min: number, max: number, lowPixelCount: number, highPixelCount: number, pixelCount: number }}
 */
export function imageChannelStats(image, channel = 0) {
  const normalized = assertImage(image);
  const { width, height, channels, data } = normalized;
  if (!Number.isInteger(channel) || channel < 0 || channel >= channels) {
    throw new RangeError(`channel ${channel} is out of range for an image with ${channels} channel(s)`);
  }
  let min = 255;
  let max = 0;
  let lowPixelCount = 0;
  let highPixelCount = 0;
  for (let offset = channel; offset < data.length; offset += channels) {
    const value = data[offset];
    if (value < min) {
      min = value;
    }
    if (value > max) {
      max = value;
    }
    if (value < 128) {
      lowPixelCount += 1;
    } else {
      highPixelCount += 1;
    }
  }
  return { channel, min, max, lowPixelCount, highPixelCount, pixelCount: width * height };
}

/**
 * Bilinearly sample one channel of a decoded image at normalised source coordinates.
 *
 * A `Mask` map is often authored at another resolution than the colour map it masks, so it is
 * resampled in CHANNEL space (never through a colour conversion) before it becomes an alpha value.
 *
 * @param {ReturnType<typeof decodePNG>} source
 * @param {number} channel
 * @param {number} sampleX
 * @param {number} sampleY
 * @returns {number} 0..255
 */
function bilinearSampleChannel(source, channel, sampleX, sampleY) {
  const { width, height, channels, data } = source;
  const x0 = Math.min(width - 1, Math.max(0, Math.floor(sampleX)));
  const y0 = Math.min(height - 1, Math.max(0, Math.floor(sampleY)));
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = Math.min(1, Math.max(0, sampleX - x0));
  const fy = Math.min(1, Math.max(0, sampleY - y0));
  const sample = (x, y) => data[(y * width + x) * channels + channel];
  const top = sample(x0, y0) + (sample(x1, y0) - sample(x0, y0)) * fx;
  const bottom = sample(x0, y1) + (sample(x1, y1) - sample(x0, y1)) * fx;
  const value = top + (bottom - top) * fy;
  return Math.min(255, Math.max(0, Math.round(value)));
}

/**
 * Bake the red channel of an independent mask map into the alpha channel of a colour map.
 *
 * This is the fix for UE Masked / Translucent art whose `..._BC` alpha is uniformly 255 while the real
 * cutout lives in a separate `Mask` image (`t_metalgrid01_msk`, `t_chainlinkfence_msk`,
 * `t_showerdecals01_id1`). The output is a plain RGBA image: RGB comes from the albedo, A from the mask
 * red channel, resampled to the albedo resolution. The ORIGINAL albedo image is never mutated, so an
 * opaque material that shares it keeps a fully opaque texture.
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} albedo
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} mask
 * @param {{ maskChannel?: number }} [options]
 * @returns {{ width: number, height: number, channels: 4, colorType: 6, data: Buffer }}
 */
export function bakeMaskIntoAlphaChannel(albedo, mask, options = {}) {
  const albedoImage = assertImage(albedo);
  const maskImage = assertImage(mask);
  const maskChannel = options.maskChannel ?? 0;
  if (!Number.isInteger(maskChannel) || maskChannel < 0 || maskChannel >= maskImage.channels) {
    throw new RangeError(`mask channel ${maskChannel} is out of range for ${maskImage.channels} channel(s)`);
  }
  const { width, height } = albedoImage;
  const output = Buffer.allocUnsafe(width * height * 4);
  const scaleX = maskImage.width / width;
  const scaleY = maskImage.height / height;
  const sameSize = maskImage.width === width && maskImage.height === height;
  for (let y = 0; y < height; y += 1) {
    const sampleY = (y + 0.5) * scaleY - 0.5;
    for (let x = 0; x < width; x += 1) {
      const sourceOffset = (y * width + x) * albedoImage.channels;
      const targetOffset = (y * width + x) * 4;
      if (albedoImage.channels <= 2) {
        // Grey (colour type 0) / grey+alpha (colour type 4): replicate the single colour sample.
        output[targetOffset] = albedoImage.data[sourceOffset];
        output[targetOffset + 1] = albedoImage.data[sourceOffset];
        output[targetOffset + 2] = albedoImage.data[sourceOffset];
      } else {
        output[targetOffset] = albedoImage.data[sourceOffset];
        output[targetOffset + 1] = albedoImage.data[sourceOffset + 1];
        output[targetOffset + 2] = albedoImage.data[sourceOffset + 2];
      }
      output[targetOffset + 3] = sameSize
        ? maskImage.data[(y * width + x) * maskImage.channels + maskChannel]
        : bilinearSampleChannel(maskImage, maskChannel, (x + 0.5) * scaleX - 0.5, sampleY);
    }
  }
  return { width, height, channels: 4, colorType: 6, data: output };
}

/**
 * sRGB 8-bit -> linear `[0, 1]` (IEC 61966-2-1), the transfer UE colour maps are authored in.
 *
 * A `..._BC` map sampled by the runtime is decoded as sRGB, so any multiply that has to look like the
 * material graph's multiply must happen in LINEAR space. A 256-entry table makes that exact and cheap.
 */
const SRGB_DECODE_LUT = (() => {
  const table = new Float64Array(256);
  for (let value = 0; value < 256; value += 1) {
    const channel = value / 255;
    table[value] = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }
  return table;
})();

/** Resolution of the linear -> sRGB encode table (`1/8192` of a channel step, far below 8-bit). */
const SRGB_ENCODE_STEPS = 8192;

/** linear `[0, 1]` -> sRGB 8-bit byte, quantised through a fixed table so the bake is deterministic. */
const SRGB_ENCODE_LUT = (() => {
  const table = new Uint8Array(SRGB_ENCODE_STEPS + 1);
  for (let index = 0; index <= SRGB_ENCODE_STEPS; index += 1) {
    const value = index / SRGB_ENCODE_STEPS;
    const encoded = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
    table[index] = Math.min(255, Math.max(0, Math.round(encoded * 255)));
  }
  return table;
})();

/**
 * Quantise one linear channel to an sRGB byte (clamped, so a tint brighter than white saturates to 255).
 *
 * @param {number} linear
 * @returns {number} 0..255
 */
function linearToSrgbByte(linear) {
  if (!(linear > 0)) {
    return 0;
  }
  if (linear >= 1) {
    return 255;
  }
  return SRGB_ENCODE_LUT[Math.round(linear * SRGB_ENCODE_STEPS)];
}

/**
 * Bake a UE `M_3ColorsMaskBase`-style three-channel mask into a derived albedo image.
 *
 * The factory's `*_BC` maps are deliberately GREY (measured saturation 0.02-0.05): all of the colour
 * lives in the material graph, which samples a `Mask` image and blends three vector parameters
 *
 *     BaseColor = lerp(lerp(lerp(BC.rgb, ColorA, Mask.R), ColorB, Mask.G), ColorC, Mask.B)
 *
 * The engine samples ONE albedo texture and ONE `baseColorFactor`, which is why 1,640 instanced props
 * used to render grey-white: the RGB mask was never resolved into pixels. This function resolves it, in
 * LINEAR space, once per `(albedo, mask, colours)` triple.
 *
 * ── THE TOPOLOGY IS A REPLACEMENT, NOT A MODULATION (Top-3 fix) ──────────────────────────────────
 *
 * What shipped before this fix was `albedo * lerp(lerp(lerp(1, A, r), B, g), C, b)`: the mask was a
 * MULTIPLIER on the concrete map. That is a different material. A UE `Lerp` node's `A` input is the
 * base colour and its `B` input the paint, so `Mask.R = 1` yields `ColorA` EXACTLY -- a painted band is
 * flat paint with no concrete grain in it -- while `Mask.R = 0` yields `BC` exactly. Multiplying instead
 * darkens every painted texel by the concrete underneath (this factory's `T_ConcretePillar01_BC` has a
 * mean of `0.50`), which is why the foreground pillar rendered as a dark RUST-ORANGE column while the
 * source project shows a flat painted surface: the hue was right and the value was ~2x too low, and the
 * concrete's mottling bled through paint that is 100 % opaque in the material graph.
 *
 * The same three `mix` steps are used (`base += (target - base) * w`) because that is the exact GLSL/UE
 * `Lerp` arithmetic in the exact graph order, and it keeps the cost at one multiply-add per channel.
 *
 * Where the whole mask is black the output IS the input, so an unmasked pixel keeps the authored
 * `..._BC` luminance detail exactly. RGB of the source image is never mutated (the derived image is a
 * NEW buffer and the shared `..._BC` PNG stays byte-identical for every other material), and the source
 * alpha channel -- the real cutout of a Masked material -- is carried through unchanged.
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} albedo
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} mask
 * @param {{ colorA: ArrayLike<number>, colorB: ArrayLike<number>, colorC: ArrayLike<number> }} colors
 *   the three LINEAR vector parameters (UE vector parameters are linear, 0..1 by authoring convention)
 * @returns {{ width: number, height: number, channels: 4, colorType: 6, data: Buffer }}
 */
export function bakeThreeColorMaskAlbedo(albedo, mask, colors) {
  const albedoImage = assertImage(albedo);
  const maskImage = assertImage(mask);
  const readColor = (value, label) => {
    if (value === null || value === undefined || typeof value.length !== 'number' || value.length < 3) {
      throw new TypeError(`${label} must be an array-like of at least three components`);
    }
    const components = [Number(value[0]), Number(value[1]), Number(value[2])];
    if (!components.every((component) => Number.isFinite(component))) {
      throw new TypeError(`${label} has a non-finite component`);
    }
    // A negative linear colour is not a colour; `NaN` was rejected above, so this is a pure clamp.
    return components.map((component) => Math.max(0, component));
  };
  const colorA = readColor(colors?.colorA, 'colorA');
  const colorB = readColor(colors?.colorB, 'colorB');
  const colorC = readColor(colors?.colorC, 'colorC');

  const { width, height } = albedoImage;
  const output = Buffer.allocUnsafe(width * height * 4);
  const scaleX = maskImage.width / width;
  const scaleY = maskImage.height / height;
  const sameSize = maskImage.width === width && maskImage.height === height;
  const maskChannels = maskImage.channels;
  const maskGrey = maskChannels <= 2;
  const albedoChannels = albedoImage.channels;
  const albedoGrey = albedoChannels <= 2;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    const sampleY = (y + 0.5) * scaleY - 0.5;
    for (let x = 0; x < width; x += 1) {
      const pixel = rowOffset + x;
      const sourceOffset = pixel * albedoChannels;
      const targetOffset = pixel * 4;
      const albedoR = SRGB_DECODE_LUT[albedoImage.data[sourceOffset]];
      const albedoG = albedoGrey ? albedoR : SRGB_DECODE_LUT[albedoImage.data[sourceOffset + 1]];
      const albedoB = albedoGrey ? albedoR : SRGB_DECODE_LUT[albedoImage.data[sourceOffset + 2]];

      let maskR;
      let maskG;
      let maskB;
      if (sameSize) {
        const maskOffset = pixel * maskChannels;
        maskR = maskImage.data[maskOffset];
        maskG = maskGrey ? maskR : maskImage.data[maskOffset + 1];
        maskB = maskGrey ? maskR : maskImage.data[maskOffset + 2];
      } else {
        const sampleX = (x + 0.5) * scaleX - 0.5;
        maskR = bilinearSampleChannel(maskImage, 0, sampleX, sampleY);
        maskG = maskGrey ? maskR : bilinearSampleChannel(maskImage, 1, sampleX, sampleY);
        maskB = maskGrey ? maskR : bilinearSampleChannel(maskImage, 2, sampleX, sampleY);
      }
      // `lerp(lerp(lerp(BC, A, r), B, g), C, b)` as three successive `base + (target - base) * t` steps:
      // identical arithmetic to UE's three `Lerp` nodes, three multiply-adds per channel, and the paint
      // REPLACES the concrete where the mask is on -- the whole point of the graph.
      const weightR = maskR / 255;
      const weightG = maskG / 255;
      const weightB = maskB / 255;
      let baseR = albedoR + (colorA[0] - albedoR) * weightR;
      let baseG = albedoG + (colorA[1] - albedoG) * weightR;
      let baseB = albedoB + (colorA[2] - albedoB) * weightR;
      baseR += (colorB[0] - baseR) * weightG;
      baseG += (colorB[1] - baseG) * weightG;
      baseB += (colorB[2] - baseB) * weightG;
      baseR += (colorC[0] - baseR) * weightB;
      baseG += (colorC[1] - baseG) * weightB;
      baseB += (colorC[2] - baseB) * weightB;

      output[targetOffset] = linearToSrgbByte(baseR);
      output[targetOffset + 1] = linearToSrgbByte(baseG);
      output[targetOffset + 2] = linearToSrgbByte(baseB);
      output[targetOffset + 3] =
        albedoChannels === 4
          ? albedoImage.data[sourceOffset + 3]
          : albedoChannels === 2
            ? albedoImage.data[sourceOffset + 1]
            : 255;
    }
  }
  return { width, height, channels: 4, colorType: 6, data: output };
}

/**
 * Bake a `MD_DeferredDecal` colour + independent mask into ONE RGBA albedo image.
 *
 * A UE deferred decal very often has NO colour map at all: `M_DecalMapMaster`-style graphs feed
 * BaseColor from a `Color` VECTOR parameter and take Opacity from a separate `Mask` / `Opacity` /
 * `Alpha` / `ID mask` image. The runtime samples exactly one albedo texture whose alpha is the
 * coverage, so a material like `MI_DecalLine17` (yellow safety line) reached Maho with
 * `albedoTextureId: null` and rendered as a flat 38 %-opaque quad instead of a painted line.
 *
 * This function resolves the pair into the one texture the runtime can consume:
 *
 *   RGB = the authored colour, encoded to sRGB bytes (UE vector parameters are LINEAR)
 *   A   = the mask's COVERAGE
 *
 * Coverage is read from whichever channel the mask actually authors it in:
 *   * a mask whose alpha channel really carries holes (`T_TrainDecals01_Msk` puts 3.27 M pixels at
 *     alpha 0) states its cutout in A, so A is copied straight through;
 *   * a mask that is uniformly opaque (`T_GraphicDecalsSheet01_MSK` and `T_Decals_Puddles_Alpha` keep
 *     alpha at 255 everywhere) states it in RGB, so `max(R, G, B)` is the coverage — which is also how
 *     the graphs sample it (`M_DecalMapMaster.expressionGraph.opacity -> TextureSample "Opacity"`).
 *
 * Two colour modes, matching the two decal families the Bundle carries:
 *
 *   * `SingleColor` — one `Color` vector (the line / sign / number decals): RGB is that colour flat.
 *   * `ThreeColorMask` — `Color A/B/C` selected by the R/G/B channels of an `ID mask` (the train
 *     decals): RGB is the channel-weighted sum `A*r + B*g + C*b`, which is what an ID mask means once
 *     the base map is absent (a fully-black mask texel is black paint, not white paint).
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} mask
 * @param {{ modeType?: 'SingleColor'|'ThreeColorMask', color?: ArrayLike<number>,
 *   colorA?: ArrayLike<number>, colorB?: ArrayLike<number>, colorC?: ArrayLike<number> }} colours
 * @returns {{ width: number, height: number, channels: 4, colorType: 6, data: Buffer }}
 */
export function bakeDecalColourAlbedo(mask, colours) {
  const maskImage = assertImage(mask);
  const modeType = colours?.modeType === 'ThreeColorMask' ? 'ThreeColorMask' : 'SingleColor';
  const readColour = (value, fallback, label) => {
    if (value === null || value === undefined) {
      return fallback;
    }
    if (typeof value.length !== 'number' || value.length < 3) {
      throw new TypeError(`${label} must be an array-like of at least three components`);
    }
    const components = [Number(value[0]), Number(value[1]), Number(value[2])];
    if (!components.every((component) => Number.isFinite(component))) {
      throw new TypeError(`${label} has a non-finite component`);
    }
    // A negative linear colour is not a colour; a component above 1 is HDR luminance, which cannot be
    // stored in an 8-bit albedo — both are clamped, exactly like the three-colour mask bake.
    return components.map((component) => Math.max(0, Math.min(1, component)));
  };
  const color = readColour(colours?.color, [1, 1, 1], 'color');
  const colorA = readColour(colours?.colorA, [1, 1, 1], 'colorA');
  const colorB = readColour(colours?.colorB, [1, 1, 1], 'colorB');
  const colorC = readColour(colours?.colorC, [1, 1, 1], 'colorC');

  const { width, height, channels, data } = maskImage;
  const grey = channels <= 2;
  const output = Buffer.allocUnsafe(width * height * 4);
  // Which channel states the decal's COVERAGE:
  //   * a mask whose own alpha channel really carries holes (`T_TrainDecals01_Msk`: 3.27 M pixels at
  //     alpha 0) states its cutout in A, so A is the coverage;
  //   * a mask that is uniformly opaque (`T_GraphicDecalsSheet01_MSK`, `T_Decals_Puddles_Alpha`: alpha
  //     is 255 everywhere) states it in RGB, so `max(R, G, B)` is the coverage.
  const coverageFromAlpha = channels >= 4 && imageAlphaStats(maskImage).opaque === false;
  const flatColor =
    modeType === 'SingleColor'
      ? [linearToSrgbByte(color[0]), linearToSrgbByte(color[1]), linearToSrgbByte(color[2])]
      : null;
  const pixelCount = width * height;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const sourceOffset = pixel * channels;
    const maskR = data[sourceOffset];
    const maskG = grey ? maskR : data[sourceOffset + 1];
    const maskB = grey ? maskR : data[sourceOffset + 2];
    const targetOffset = pixel * 4;
    if (flatColor !== null) {
      output[targetOffset] = flatColor[0];
      output[targetOffset + 1] = flatColor[1];
      output[targetOffset + 2] = flatColor[2];
    } else {
      const weightR = maskR / 255;
      const weightG = maskG / 255;
      const weightB = maskB / 255;
      output[targetOffset] = linearToSrgbByte(
        colorA[0] * weightR + colorB[0] * weightG + colorC[0] * weightB,
      );
      output[targetOffset + 1] = linearToSrgbByte(
        colorA[1] * weightR + colorB[1] * weightG + colorC[1] * weightB,
      );
      output[targetOffset + 2] = linearToSrgbByte(
        colorA[2] * weightR + colorB[2] * weightG + colorC[2] * weightB,
      );
    }
    output[targetOffset + 3] = coverageFromAlpha
      ? data[sourceOffset + channels - 1]
      : Math.max(maskR, maskG, maskB);
  }
  return { width, height, channels: 4, colorType: 6, data: output };
}

/**
 * Build a deterministic RGBA test image.
 *
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number, number] | ((x: number, y: number) => [number, number, number, number])} rgba
 * @returns {{ width: number, height: number, channels: 4, data: Buffer }}
 */
export function createRGBAImage(width, height, rgba) {
  const data = Buffer.alloc(width * height * 4);
  const sample = typeof rgba === 'function' ? rgba : () => rgba;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const [r, g, b, a] = sample(x, y);
      data[offset] = r & 0xff;
      data[offset + 1] = g & 0xff;
      data[offset + 2] = b & 0xff;
      data[offset + 3] = a & 0xff;
    }
  }
  return { width, height, channels: 4, data };
}
