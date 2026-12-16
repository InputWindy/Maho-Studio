// Contact sheets for C13-verified frames. PNG 3 §§8–11 (https://www.w3.org/TR/png-3/).
// The caller checks the C13 chunk allowlist. Bind the bytes actually decoded
// to that audit and only copy pixels, never the source metadata.
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { sha256Bytes } from '../../sdk/index.mjs';
import { PNG_SIGNATURE } from '../../plugins/blender/render/index.mjs';

const signature = Buffer.from(PNG_SIGNATURE);
export const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const cellWidth = 384;
const cellHeight = 256;

function check(ok, message, code = 'InvalidPng') {
  if (!ok) throw Object.assign(new Error(message), { code });
}

function compressedPixels(bytes) {
  let packed;
  let size = 0;
  let ended = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + length + 8;
    check(end + 4 <= bytes.length && crc32(bytes.subarray(offset + 4, end)) === bytes.readUInt32BE(end),
      'Truncated PNG or invalid checksum');
    if (offset === 8) {
      check(type === 'IHDR' && length === 13, 'Invalid PNG header');
    } else if (type === 'IDAT') {
      check(!ended, 'Nonconsecutive PNG data');
      // One contiguous allocation even for a stream split into many small chunks.
      packed ??= Buffer.allocUnsafe(bytes.length - offset);
      size += bytes.copy(packed, size, offset + 8, end);
    } else if (type === 'IEND') {
      check(length === 0 && end + 4 === bytes.length && size > 0, 'Invalid PNG end or missing pixels');
      return packed.subarray(0, size);
    } else {
      check(/^[a-z]/.test(type) && !['tRNS', 'acTL', 'fcTL', 'fdAT'].includes(type), 'Unsupported PNG chunk');
      ended = packed !== undefined;
    }
    offset = end + 4;
  }
  check(false, 'Missing PNG end');
}

function unpack(frame) {
  const { bytes, width, height, sha256 } = frame ?? {};
  check(Buffer.isBuffer(bytes), 'Missing PNG bytes');
  // Match the local image reviewer budgets and C13 resolution bounds.
  check(bytes.length <= MAX_FRAME_BYTES, 'Input image exceeds 128 MiB', 'ImageLimit');
  check(sha256Bytes(bytes) === sha256, 'Frame digest mismatch', 'FrameChanged');
  check(bytes.length >= 33 && bytes.subarray(0, 8).equals(signature), 'Invalid PNG signature');
  check(width === bytes.readUInt32BE(16) && height === bytes.readUInt32BE(20) && width > 0 && height > 0,
    'PNG dimensions mismatch');
  check(bytes[24] === 8 && [2, 6].includes(bytes[25]) && !bytes[26] && !bytes[27] && !bytes[28],
    'Expected non-interlaced 8-bit RGB or RGBA', 'UnsupportedPng');
  const channels = bytes[25] === 6 ? 4 : 3;
  const stride = 1 + width * channels;
  const length = stride * height;
  check(width <= 16384 && height <= 16384 && length <= 512 * 1024 * 1024, 'Raster exceeds limits', 'ImageLimit');
  const packed = compressedPixels(bytes);
  let result;
  try {
    result = inflateSync(packed, { info: true, maxOutputLength: length });
  } catch {
    check(false, 'Invalid or oversized compressed PNG data');
  }
  const raw = result.buffer;
  check(raw.length === length && result.engine.bytesWritten === packed.length, 'PNG pixel data length mismatch');
  for (let i = 0; i < length; i += stride) check(raw[i] <= 4, 'Invalid PNG scanline filter');
  return { raw, stride, channels };
}

// Validation needs the full stream and all filter tags, but no pixel reconstruction.
export function validateRaster(frame) {
  unpack(frame);
}

// C13 harness Paeth predictor and scanline reconstruction, in place.
function paeth(left, up, corner) {
  const p = left + up - corner;
  const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

function unfilter({ raw, stride, channels }) {
  for (let row = 0; row < raw.length; row += stride) {
    const filter = raw[row];
    if (!filter) continue;
    for (let i = row + 1; i < row + stride; i++) {
      const hasLeft = i > row + channels;
      const left = hasLeft ? raw[i - channels] : 0;
      const up = row ? raw[i - stride] : 0;
      const corner = row && hasLeft ? raw[i - stride - channels] : 0;
      raw[i] += filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
    }
  }
}

function place(output, pitch, column, row, frame) {
  const raster = unpack(frame);
  unfilter(raster);
  const { raw, stride, channels } = raster;
  const { width, height } = frame;
  const scale = Math.min(1, cellWidth / width, cellHeight / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const x0 = column * cellWidth + Math.floor((cellWidth - w) / 2);
  const y0 = row * cellHeight + Math.floor((cellHeight - h) / 2);

  // Box filter in integer coordinates. A source pixel spans w × h units
  // and a destination pixel width × height. Accumulate premultiplied RGB.
  for (let y = 0; y < h; y++) {
    const top = y * height, bottom = top + height;
    for (let x = 0; x < w; x++) {
      const left = x * width, right = left + width;
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = Math.floor(top / h); sy * h < bottom; sy++) {
        const dy = Math.min(bottom, (sy + 1) * h) - Math.max(top, sy * h);
        for (let sx = Math.floor(left / w); sx * w < right; sx++) {
          const dx = Math.min(right, (sx + 1) * w) - Math.max(left, sx * w);
          const i = sy * stride + 1 + sx * channels;
          const weight = dx * dy * (channels === 4 ? raw[i + 3] : 255);
          r += weight * raw[i];
          g += weight * raw[i + 1];
          b += weight * raw[i + 2];
          a += weight;
        }
      }
      const index = (y0 + y) * pitch + 1 + (x0 + x) * 4;
      output[index + 3] = Math.round(a / (width * height));
      if (output[index + 3]) {
        output[index] = Math.round(r / a);
        output[index + 1] = Math.round(g / a);
        output[index + 2] = Math.round(b / a);
      }
    }
  }
}

function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4, 'latin1');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function composeSheet(rows) {
  const valid = list => Array.isArray(list) && list.length >= 1 && list.length <= 3;
  check(valid(rows) && Array.from(rows).every(valid), 'Expected 1–3 rows of 1–3 frames', 'InvalidSheet');
  const width = Math.max(...rows.map(row => row.length)) * cellWidth;
  const height = rows.length * cellHeight;
  const pitch = width * 4 + 1;
  const pixels = Buffer.alloc(pitch * height);
  for (const [y, row] of rows.entries()) {
    for (const [x, frame] of row.entries()) place(pixels, pitch, x, y, frame);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
