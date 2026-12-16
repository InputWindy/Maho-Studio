// Static project references. PNG 3, sections 8–11: https://www.w3.org/TR/png-3/
// The frame-summary helper in the rendering plugin reads paths and only inspects
// the signature, header and trailer. Here the same byte sequence is validated,
// hashed and later embedded in an offline document.
import { crc32, inflateSync } from 'node:zlib';
import { sha256Bytes } from '../../sdk/index.mjs';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
// Per-input budgets for the in-memory local reviewer, independent of the scene.
export const MAX_IMAGE_BYTES = 128 * 1024 * 1024;
const MAX_FILTERED_BYTES = 512 * 1024 * 1024;
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

function requirePng(condition, message, code = 'InvalidPng') {
  if (!condition) throw Object.assign(new TypeError(message), { code });
}

function layout(header) {
  requirePng(header.length === 13, 'Invalid IHDR length');
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, color, compression, filter, interlace] = header.subarray(8);
  requirePng(width > 0 && width <= 0x7fffffff && height > 0 && height <= 0x7fffffff, 'Invalid PNG dimensions');
  requirePng(channels.has(color) && (depth === 8 || (depth === 16 && color !== 3) ||
    ([1, 2, 4].includes(depth) && (color === 0 || color === 3))), 'Invalid PNG color type or bit depth');
  requirePng(compression === 0 && filter === 0 && interlace <= 1, 'Invalid PNG compression, filter or interlace');
  const passes = [];
  let byteLength = 0;
  for (const [x, y, dx, dy] of interlace ? adam7 : [[0, 0, 1, 1]]) {
    if (x >= width || y >= height) continue;
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    const stride = 1 + Math.ceil(columns * depth * channels.get(color) / 8);
    byteLength += rows * stride;
    requirePng(byteLength <= MAX_FILTERED_BYTES, 'Filtered image exceeds 512 MiB', 'ImageLimit');
    passes.push({ columns, rows, stride });
  }
  return { width, height, color, depth, passes, byteLength };
}

// Indexed PNG uses one previous byte for each filter, even for packed samples.
// W3C PNG section 9.4, Paeth predictor. Reconstruct only for short palettes.
function checkIndices(row, previous, filter, depth, columns, entries) {
  let left = 0;
  let corner = 0;
  for (let i = 0; i < row.length; i++) {
    const above = previous[i];
    let predictor = 0;
    if (filter === 1) predictor = left;
    if (filter === 2) predictor = above;
    if (filter === 3) predictor = Math.floor((left + above) / 2);
    if (filter === 4) {
      const p = left + above - corner;
      const a = Math.abs(p - left), b = Math.abs(p - above), c = Math.abs(p - corner);
      predictor = a <= b && a <= c ? left : b <= c ? above : corner;
    }
    corner = above;
    left = previous[i] = (row[i] + predictor) & 255;
    for (let bit = 8 - depth; bit >= 0 && columns > 0; bit -= depth, columns--) {
      requirePng(((left >> bit) & ((1 << depth) - 1)) < entries, 'Pixel outside PNG palette');
    }
  }
}

function checkPixels(header, parts, entries) {
  const packed = Buffer.concat(parts);
  let result;
  try {
    result = inflateSync(packed, { info: true, maxOutputLength: header.byteLength });
  } catch {
    requirePng(false, 'Invalid or oversized compressed PNG data');
  }
  const pixels = result.buffer;
  requirePng(result.engine.bytesWritten === packed.length && pixels.length === header.byteLength,
    'PNG pixel data does not match declared size');
  let cursor = 0;
  for (const { columns, rows, stride } of header.passes) {
    const previous = header.color === 3 && entries < 2 ** header.depth ? Buffer.alloc(stride - 1) : null;
    for (let y = 0; y < rows; y++, cursor += stride) {
      const filter = pixels[cursor];
      requirePng(filter <= 4, 'Invalid PNG scanline filter');
      if (previous) checkIndices(pixels.subarray(cursor + 1, cursor + stride), previous, filter, header.depth, columns, entries);
    }
  }
}

/** Inspect one static PNG. Ancillary metadata is opaque and never grants authority. */
export function inspectPng(bytes) {
  requirePng(bytes instanceof Uint8Array, 'Expected PNG bytes');
  requirePng(bytes.byteLength <= MAX_IMAGE_BYTES, 'Input image exceeds 128 MiB', 'ImageLimit');
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requirePng(png.subarray(0, 8).equals(signature), 'Expected a PNG signature');
  let header;
  let entries = 0;
  let endedData = false;
  const parts = [];
  for (let offset = 8; offset < png.length;) {
    requirePng(offset + 12 <= png.length, 'Truncated PNG chunk');
    const size = png.readUInt32BE(offset);
    const end = offset + 8 + size;
    requirePng(end + 4 <= png.length, 'Truncated PNG data');
    const type = png.toString('latin1', offset + 4, offset + 8);
    requirePng(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type), 'Invalid PNG chunk type');
    requirePng(crc32(png.subarray(offset + 4, end)) === png.readUInt32BE(end), 'PNG chunk checksum mismatch');
    const data = png.subarray(offset + 8, end);
    offset = end + 4;
    if (!header) {
      requirePng(type === 'IHDR', 'Missing PNG header');
      header = layout(data);
    } else if (type === 'IDAT') {
      requirePng(!endedData && (header.color !== 3 || entries > 0), 'Invalid PNG data order');
      parts.push(data);
    } else if (type === 'PLTE') {
      requirePng(!entries && !parts.length && header.color !== 0 && header.color !== 4 &&
        size > 0 && size % 3 === 0 && size <= 768 && (header.color !== 3 || size / 3 <= 2 ** header.depth),
        'Invalid PNG palette');
      entries = size / 3;
    } else if (type === 'IEND') {
      requirePng(!size && parts.length && offset === png.length, 'Invalid PNG end or missing image data');
      checkPixels(header, parts, entries);
      return { sha256: sha256Bytes(png), width: header.width, height: header.height };
    } else {
      requirePng(/^[a-z]/.test(type), 'Unexpected critical PNG chunk');
      requirePng(!['acTL', 'fcTL', 'fdAT'].includes(type), 'Animated reference images are unsupported', 'UnsupportedPng');
      if (parts.length) endedData = true;
    }
  }
  requirePng(false, 'Missing PNG end');
}
