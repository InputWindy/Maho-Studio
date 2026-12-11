/**
 * Pure Node.js 8-bit PNG codec.
 *
 * Supported: grayscale (colour type 0), grayscale + alpha (4), RGB (2), RGBA (6), bit
 * depth 8, non-interlaced, all five PNG scanline filters (None/Sub/Up/Average/Paeth),
 * CRC-32 verification and zlib inflate/deflate. The encoder uses a deterministic
 * minimum-sum-of-absolute-differences filter heuristic unless a fixed filter is requested.
 */

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PNG_FILTER_NONE = 0;
export const PNG_FILTER_SUB = 1;
export const PNG_FILTER_UP = 2;
export const PNG_FILTER_AVERAGE = 3;
export const PNG_FILTER_PAETH = 4;
export const PNG_FILTER_NAMES = Object.freeze(['None', 'Sub', 'Up', 'Average', 'Paeth']);

const COLOR_TYPE_CHANNELS = Object.freeze({ 0: 1, 2: 3, 4: 2, 6: 4 });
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
 * CRC-32 of `type + data`, exactly as PNG specifies.
 *
 * `crc32(data, seed)` here finalizes (XOR-out) its result, so continuing a CRC means feeding the
 * *un-finalized* register of the previous part as the seed and keeping the finalization of the
 * last part. Re-finalizing here would flip every bit of the stored CRC and make the file
 * unreadable by every conforming decoder (and make a conforming - e.g. engine-rendered - PNG
 * unreadable by this one).
 */
function crc32Chunk(typeBuffer, data) {
  return crc32(data, crc32(typeBuffer) ^ 0xffffffff);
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
 * @param {Buffer} data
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
 * Reverse one PNG filter for a single scanline (in place, returns a new buffer).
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
 * Apply a PNG filter to one scanline.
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
 * Decode a PNG buffer.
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
  if (header.bitDepth !== 8) {
    throw new Error(`Only 8-bit PNG images are supported, got ${header.bitDepth}`);
  }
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
  const compressed = Buffer.concat(idatParts);
  let raw;
  try {
    raw = inflateSync(compressed);
  } catch (error) {
    throw new Error(`PNG zlib inflate failed: ${error.message}`);
  }
  const bytesPerPixel = channels;
  const rowBytes = header.width * bytesPerPixel;
  if (raw.length !== (rowBytes + 1) * header.height) {
    throw new Error('PNG inflated data length does not match its dimensions');
  }
  const output = Buffer.allocUnsafe(rowBytes * header.height);
  const filterTypes = [];
  let previous = null;
  for (let row = 0; row < header.height; row += 1) {
    const rowOffset = row * (rowBytes + 1);
    const filterType = raw[rowOffset];
    filterTypes.push(filterType);
    const filtered = raw.subarray(rowOffset + 1, rowOffset + 1 + rowBytes);
    const reconstructed = unfilterScanline(filterType, filtered, previous, bytesPerPixel);
    reconstructed.copy(output, row * rowBytes);
    previous = reconstructed;
  }
  return {
    width: header.width,
    height: header.height,
    channels,
    colorType: header.colorType,
    data: output,
    filterTypes,
  };
}

/**
 * Encode an 8-bit PNG. Set `filterType` to 0..4 to force one filter, or leave
 * `filterStrategy` as "adaptive" to choose the minimum absolute-sum filter per row.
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
  const strategy = options.filterStrategy ?? (fixedFilter === undefined ? 'adaptive' : 'fixed');
  if (strategy !== 'adaptive' && strategy !== 'fixed') {
    throw new TypeError('PNG filterStrategy must be "adaptive" or "fixed"');
  }
  const rowBytes = normalized.width * normalized.channels;
  const raw = Buffer.allocUnsafe((rowBytes + 1) * normalized.height);
  let previous = null;
  const filterTypes = [];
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
    filterTypes.push(selectedFilter);
    previous = scanline;
  }
  const idat = deflateSync(raw, {
    level: options.compressionLevel ?? 9,
    memLevel: 9,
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
 * Expand 1/2/3-channel images to 8-bit straight RGBA.
 *
 * @param {{ width: number, height: number, channels?: number, data: Buffer }} image
 * @returns {{ width: number, height: number, channels: 4, data: Buffer }}
 */
export function imageToRGBA(image) {
  const normalized = assertImage(image);
  if (normalized.channels === 4) {
    return { width: normalized.width, height: normalized.height, channels: 4, data: Buffer.from(normalized.data) };
  }
  const pixelCount = normalized.width * normalized.height;
  const output = Buffer.allocUnsafe(pixelCount * 4);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const sourceOffset = pixel * normalized.channels;
    const targetOffset = pixel * 4;
    if (normalized.channels === 1) {
      const grey = normalized.data[sourceOffset];
      output[targetOffset] = grey;
      output[targetOffset + 1] = grey;
      output[targetOffset + 2] = grey;
      output[targetOffset + 3] = 255;
    } else if (normalized.channels === 2) {
      const grey = normalized.data[sourceOffset];
      output[targetOffset] = grey;
      output[targetOffset + 1] = grey;
      output[targetOffset + 2] = grey;
      output[targetOffset + 3] = normalized.data[sourceOffset + 1];
    } else {
      output[targetOffset] = normalized.data[sourceOffset];
      output[targetOffset + 1] = normalized.data[sourceOffset + 1];
      output[targetOffset + 2] = normalized.data[sourceOffset + 2];
      output[targetOffset + 3] = 255;
    }
  }
  return { width: normalized.width, height: normalized.height, channels: 4, data: output };
}

/**
 * Convert an RGBA image to another supported channel layout.
 *
 * @param {{ width: number, height: number, data: Buffer }} rgbaImage
 * @param {number} channels
 * @returns {{ width: number, height: number, channels: number, data: Buffer }}
 */
export function rgbaToImage(rgbaImage, channels) {
  if (![1, 2, 3, 4].includes(channels)) {
    throw new RangeError('Target channel count must be 1..4');
  }
  const source = imageToRGBA(rgbaImage);
  if (channels === 4) {
    return source;
  }
  const pixelCount = source.width * source.height;
  const output = Buffer.allocUnsafe(pixelCount * channels);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const sourceOffset = pixel * 4;
    const targetOffset = pixel * channels;
    const luminance = Math.round(
      0.2126 * source.data[sourceOffset] +
        0.7152 * source.data[sourceOffset + 1] +
        0.0722 * source.data[sourceOffset + 2],
    );
    if (channels === 1) {
      output[targetOffset] = luminance;
    } else if (channels === 2) {
      output[targetOffset] = luminance;
      output[targetOffset + 1] = source.data[sourceOffset + 3];
    } else {
      output[targetOffset] = source.data[sourceOffset];
      output[targetOffset + 1] = source.data[sourceOffset + 1];
      output[targetOffset + 2] = source.data[sourceOffset + 2];
    }
  }
  return { width: source.width, height: source.height, channels, data: output };
}

/**
 * Flip a normal map's green channel (DirectX -Y <-> OpenGL +Y). RGB and RGBA inputs are
 * supported; alpha and all other channels are preserved byte-for-byte.
 *
 * @param {{ width: number, height: number, channels?: number, colorType?: number, data: Buffer }} image
 * @returns {{ width: number, height: number, channels: number, colorType: number, data: Buffer }}
 */
export function flipNormalGreenChannel(image) {
  const normalized = assertImage(image);
  if (normalized.channels < 3) {
    throw new TypeError('Normal map must have at least RGB channels');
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
 * Build a solid-colour RGBA test image without any external dependency.
 *
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number, number]} rgba
 * @returns {{ width: number, height: number, channels: 4, data: Buffer }}
 */
export function createSolidRGBA(width, height, rgba) {
  const data = Buffer.alloc(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    data[pixel * 4] = rgba[0];
    data[pixel * 4 + 1] = rgba[1];
    data[pixel * 4 + 2] = rgba[2];
    data[pixel * 4 + 3] = rgba[3];
  }
  return { width, height, channels: 4, data };
}
