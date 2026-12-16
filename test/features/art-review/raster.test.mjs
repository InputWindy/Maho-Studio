import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { composeSheet, validateRaster } from '../../../tools/art-review/raster.mjs';
import { createPng, decodePng, digestOfBytes } from '../../work-orders/C13/harness.mjs';

function frame(bytes) {
  return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), sha256: digestOfBytes(bytes) };
}

const rgba = (width, height, fill) => frame(createPng({ width, height, fill }));
const clear = [0, 0, 0, 0];

function pixel({ pixels, width }, x, y) {
  const start = 4 * (y * width + x);
  return [...pixels.subarray(start, start + 4)];
}

// Build RGB fixtures with independently supplied scanline residuals. Split the
// stream inside its zlib header to exercise concatenation before decompression.
function rgb(raw, { width = 2, height = 1, field, value, tail = [], gap = [] } = {}) {
  const base = createPng({ width: 1, height: 1 });
  const header = base.subarray(0, 33);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[25] = 2;
  if (field) header[field] = value;
  header.writeUInt32BE(crc32(header.subarray(12, 29)), 29);
  const packed = Buffer.concat([deflateSync(Buffer.from(raw)), Buffer.from(tail)]);
  function chunk(type, data) {
    const tag = Buffer.from(type);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(data, crc32(tag)));
    return Buffer.concat([size, tag, data, crc]);
  }
  return frame(Buffer.concat([header, chunk('IDAT', packed.subarray(0, 1)), ...gap.map(data => chunk('pHYs', data)),
    chunk('IDAT', packed.subarray(1)), base.subarray(-12)]));
}

test('restores all five PNG scanline filters and centers a small RGB frame without enlargement', () => {
  const source = rgb([
    0, 90, 50, 140, 20, 210, 250,
    1, 22, 10, 255, 249, 61, 5,
    2, 30, 41, 6, 0, 5, 200,
    3, 65, 19, 22, 25, 18, 30,
    4, 240, 5, 16, 6, 250, 0,
  ], { height: 5 });
  validateRaster(source);
  const input = decodePng(source.bytes);
  const output = decodePng(composeSheet([[source]]));
  assert.deepEqual([output.width, output.height, output.colorType], [384, 256, 6]);
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 2; x++) assert.deepEqual(pixel(output, 191 + x, 125 + y), pixel(input, x, y));
  }
  assert.deepEqual(pixel(output, 190, 125), clear);
  assert.deepEqual(pixel(output, 193, 129), clear);
  assert.deepEqual(pixel(output, 191, 130), clear);
  assert.equal(digestOfBytes(source.bytes), source.sha256);
});

test('fits portrait and landscape cells, preserves row order and leaves unused cells transparent', () => {
  const tall = rgba(64, 512, { r: 80 });
  const wide = rgba(768, 256, { b: 200 });
  const dot = rgba(2, 2, { g: 75, a: 64 });
  const rows = [[tall], [dot, wide, tall], [wide, dot]];
  const bytes = composeSheet(rows);
  assert.deepEqual(bytes, composeSheet(rows));
  const output = decodePng(bytes);
  assert.deepEqual([output.width, output.height], [1152, 768]);
  assert.deepEqual(pixel(output, 175, 128), clear);
  assert.deepEqual(pixel(output, 176, 0), [80, 0, 0, 255]);
  assert.deepEqual(pixel(output, 207, 255), [80, 0, 0, 255]);
  assert.deepEqual(pixel(output, 208, 128), clear);
  assert.deepEqual(pixel(output, 576, 128), clear);
  assert.deepEqual(pixel(output, 192, 384), [0, 75, 0, 64]);
  assert.deepEqual(pixel(output, 384, 319), clear);
  assert.deepEqual(pixel(output, 384, 320), [0, 0, 200, 255]);
  assert.deepEqual(pixel(output, 767, 447), [0, 0, 200, 255]);
  assert.deepEqual(pixel(output, 767, 448), clear);
  assert.deepEqual(pixel(output, 960, 384), [80, 0, 0, 255]);
  assert.deepEqual(pixel(output, 576, 640), [0, 75, 0, 64]);
  assert.deepEqual(pixel(output, 960, 640), clear);
});

test('fractional box coverage weights both axes and ignores the hidden color of transparent pixels', () => {
  const source = rgba(576, 3, (x, y) => {
    if (y === 2) return { b: 255, a: 0 };
    if (x === 0) return { r: 240, a: 192 };
    if (x === 1) return { g: 240, a: 96 };
    return { b: 255, a: 0 };
  });
  const output = decodePng(composeSheet([[source]]));
  assert.deepEqual(pixel(output, 0, 127), [192, 48, 0, 160]);
  assert.deepEqual(pixel(output, 1, 127), [0, 240, 0, 32]);
  assert.deepEqual(pixel(output, 0, 128), [192, 48, 0, 53]);
  assert.deepEqual(pixel(output, 1, 128), [0, 240, 0, 11]);
  assert.deepEqual(pixel(output, 2, 127), clear);
});

test('sheet dimensions and frame evidence must be valid on every read', () => {
  const source = rgba(1, 1, { r: 1 });
  for (const rows of [null, [], [[]], [[source], []], [[source, source, source, source]], Array(4).fill([source])]) {
    assert.throws(() => composeSheet(rows), { code: 'InvalidSheet' });
  }
  const stale = { ...source, bytes: rgba(1, 1, { r: 2 }).bytes };
  assert.throws(() => validateRaster(stale), { code: 'FrameChanged' });
  assert.throws(() => composeSheet([[source], [stale]]), { code: 'FrameChanged' });
  assert.throws(() => validateRaster({ ...source, height: 2 }), { code: 'InvalidPng' });
  assert.throws(() => validateRaster(rgb([], { width: 16384, height: 16384 })), { code: 'ImageLimit' });
  for (const [field, value] of [[24, 16], [25, 3], [26, 1], [27, 1], [28, 1]]) {
    assert.throws(() => validateRaster(rgb([], { field, value })), { code: 'UnsupportedPng' });
  }
});

test('rejects malformed streams even when their file digest matches', () => {
  const row = [0, 255, 0, 42, 71, 2, 3];
  const corrupt = rgb(row).bytes;
  corrupt[41] ^= 1;
  for (const source of [
    frame(corrupt), frame(rgb(row).bytes.subarray(0, -12)), rgb(row, { gap: [Buffer.alloc(9)] }),
    rgb(row, { tail: [1] }), rgb(row.slice(1)), rgb([...row, 0]), rgb([5, ...row.slice(1)]),
  ]) {
    assert.throws(() => validateRaster(source), { code: 'InvalidPng' });
    assert.throws(() => composeSheet([[source]]), { code: 'InvalidPng' });
  }
});
