// Test-only helpers for work order C13.
//
// Two jobs:
//
//   * a minimal, dependency free PNG encoder/decoder, so a test can fabricate a
//     frame for a unit case and can read a real Blender frame back down to
//     pixels. The decoder supports what Blender writes (8-bit, non-interlaced,
//     GREY/RGB/RGBA) and all five PNG row filters; it is deliberately not a
//     general image library.
//   * an honest temporary directory that never touches the repository.
//
// Nothing here is shipped by the plugin: it exists so the assertions are made
// against real bytes rather than against a process's own report.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * Encode an RGBA PNG.
 *
 * `fill` is either a colour `{ r, g, b, a }` or a function `(x, y) => colour`.
 */
export function createPng(options) {
  const width = options.width;
  const height = options.height;
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new Error('createPng needs positive integer width and height');
  }
  const fill = options.fill ?? { r: 0, g: 0, b: 0, a: 255 };
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(width * 4 + 1);
    for (let x = 0; x < width; x += 1) {
      const colour = typeof fill === 'function' ? fill(x, y) : fill;
      row[1 + x * 4] = colour.r ?? 0;
      row[1 + x * 4 + 1] = colour.g ?? 0;
      row[1 + x * 4 + 2] = colour.b ?? 0;
      row[1 + x * 4 + 3] = colour.a ?? 255;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

function paeth(left, up, upLeft) {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  if (distanceUp <= distanceUpLeft) return up;
  return upLeft;
}

/** Decode the PNG subset Blender writes, down to RGBA bytes. */
export function decodePng(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length < 8 || !PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    throw new Error('decodePng: not a PNG');
  }
  let offset = 8;
  let header = null;
  const idat = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('latin1');
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (header === null) throw new Error('decodePng: no IHDR');
  if (header.bitDepth !== 8 || header.interlace !== 0) throw new Error('decodePng: only 8-bit non-interlaced frames are supported');
  const channels = header.colorType === 6 ? 4 : header.colorType === 2 ? 3 : header.colorType === 0 ? 1 : -1;
  if (channels === -1) throw new Error(`decodePng: unsupported colour type ${header.colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = header.width * channels;
  if (raw.length !== header.height * (stride + 1)) throw new Error('decodePng: unexpected raw length');
  const restored = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? restored[y * stride + x - channels] : 0;
      const up = y === 0 ? 0 : restored[(y - 1) * stride + x];
      const upLeft = y === 0 || x < channels ? 0 : restored[(y - 1) * stride + x - channels];
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) value += paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error(`decodePng: unsupported row filter ${filter}`);
      restored[y * stride + x] = value & 0xff;
    }
  }
  const pixels = new Uint8Array(header.width * header.height * 4);
  for (let index = 0; index < header.width * header.height; index += 1) {
    pixels[index * 4] = restored[index * channels];
    pixels[index * 4 + 1] = channels === 1 ? restored[index * channels] : restored[index * channels + 1];
    pixels[index * 4 + 2] = channels <= 2 ? restored[index * channels] : restored[index * channels + 2];
    pixels[index * 4 + 3] = channels === 4 ? restored[index * channels + 3] : 255;
  }
  return { width: header.width, height: header.height, colorType: header.colorType, pixels };
}

export function readPngFile(filePath) {
  return decodePng(readFileSync(filePath));
}

/** Rec. 709 luminance in the 0..255 domain. */
export function meanLuminance(decoded) {
  let total = 0;
  const pixels = decoded.pixels;
  for (let index = 0; index < pixels.length; index += 4) {
    total += 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
  }
  return total / (pixels.length / 4);
}

/** How many pixels differ by more than `threshold` on any channel. */
export function differingPixelCount(left, right, threshold = 2) {
  if (left.width !== right.width || left.height !== right.height) return Number.POSITIVE_INFINITY;
  let count = 0;
  for (let index = 0; index < left.pixels.length; index += 4) {
    if (
      Math.abs(left.pixels[index] - right.pixels[index]) > threshold ||
      Math.abs(left.pixels[index + 1] - right.pixels[index + 1]) > threshold ||
      Math.abs(left.pixels[index + 2] - right.pixels[index + 2]) > threshold
    ) {
      count += 1;
    }
  }
  return count;
}

export function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function digestOfFile(filePath) {
  return digestOfBytes(readFileSync(filePath));
}

export function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c13 ${label} `));
}

export function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

/** A frame record shaped like the one the runner produces, for unit cases. */
export function syntheticFrameRecord(condition, options) {
  const bytes = options.bytes;
  if (!Number.isInteger(options.width) || !Number.isInteger(options.height)) {
    throw new Error('syntheticFrameRecord needs the integer width and height of the frame');
  }
  return {
    conditionKey: condition.conditionKey,
    cameraName: condition.cameraName,
    conditionDigest: condition.conditionDigest,
    cameraDigest: options.cameraDigest,
    fixedConditionsDigest: options.fixedConditionsDigest,
    sourceSha256: options.sourceSha256,
    frameFileName: options.frameFileName ?? 'frames/test.png',
    framePath: options.framePath,
    frameBytes: bytes.length,
    frameSha256: digestOfBytes(bytes),
    resolution: { width: options.width, height: options.height },
    executionModeType: options.executionModeType ?? 'Rendered',
    reusedFromPath: null,
    appliedVariables: options.appliedVariables ?? [],
    openedSourceSha256: options.sourceSha256,
    durationMs: 0,
    renderDurationMs: 0,
  };
}
