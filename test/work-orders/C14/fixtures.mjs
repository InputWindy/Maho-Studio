// Shared fixtures for the C14 comparison-report suite. Not a test file: the
// runner only discovers *.test.mjs, and every helper here is plain data.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { sha256Bytes } from '../../../src/core/canonical.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

// A real, decodable 8-bit truecolour PNG built only from `node:zlib`.
export function makePng(options = {}) {
  const width = options.width ?? 8;
  const height = options.height ?? 6;
  const tint = options.tint ?? [200, 40, 40];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 3;
      raw[at] = (tint[0] + x * 7) % 256;
      raw[at + 1] = (tint[1] + y * 11) % 256;
      raw[at + 2] = (tint[2] + x * y) % 256;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Independent read-back: every chunk CRC, the IHDR fields and the inflated
// scanline length. This is what makes the fixture a real image, not 8 magic
// bytes followed by noise.
export function inspectPng(bytes) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(bytes.subarray(0, 8).equals(signature), true, 'the fixture must carry the PNG signature');
  let offset = 8;
  let width = null;
  let height = null;
  let bitDepth = null;
  let colorType = null;
  const idat = [];
  const types = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const stored = bytes.readUInt32BE(offset + 8 + length);
    const computed = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    assert.equal(stored, computed, `the ${type} chunk must carry a correct CRC`);
    types.push(type);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    }
    if (type === 'IDAT') idat.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(
    raw.length,
    (width * 3 + 1) * height,
    'the inflated scanlines must match the declared truecolour geometry',
  );
  return { width, height, bitDepth, colorType, chunkTypes: types, scanlineBytes: raw.length };
}

export function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), 'c14-'));
  t.after(() => {
    if (!root.startsWith(tmpdir())) throw new Error('refusing to remove a directory outside the temporary root');
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

export function removeTree(directory) {
  if (!directory.startsWith(tmpdir())) throw new Error('refusing to remove a directory outside the temporary root');
  rmSync(directory, { recursive: true, force: true });
}

export function writePngFile(directory, relativePath, options = {}) {
  const bytes = makePng(options);
  const absolute = join(directory, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
  return { relativePath, absolute, bytes, sha256: sha256Bytes(bytes), byteLength: bytes.length };
}

export function defaultConditions(revisionId, overrides = {}) {
  return {
    revisionId,
    resolution: { width: 8, height: 6 },
    samples: 64,
    colorTransform: 'AgX',
    viewTransform: 'AgX',
    displayDevice: 'sRGB',
    exposure: 0,
    factors: {},
    ...overrides,
  };
}

export function pngFrame(options) {
  const {
    frameId,
    revisionId,
    viewId,
    cameraId = null,
    conditionKey = 'default',
    assetPath,
    image,
    conditions = {},
    approvedForShare = true,
    extra = {},
  } = options;
  const frame = {
    frameId,
    revisionId,
    viewId,
    conditionKey,
    approvedForShare,
    assetPath,
    bytes: image.byteLength,
    sha256: image.sha256,
    mimeType: 'image/png',
    conditions: defaultConditions(revisionId, conditions),
  };
  if (cameraId !== null) frame.cameraId = cameraId;
  return { ...frame, ...extra };
}

export function revisionsOf(...ids) {
  return ids.map((revisionId, index) => ({
    revisionId,
    label: revisionId,
    roleType: index === 0 ? 'Before' : index === ids.length - 1 ? 'After' : 'Revision',
  }));
}

export function findDiagnostic(result, code) {
  return result.diagnostics.find((entry) => entry.code === code) ?? null;
}

export function expectOk(result) {
  assert.equal(
    result.statusType,
    'Ok',
    `expected Ok, received ${JSON.stringify(result.diagnostics ?? [])}`,
  );
  return result.value;
}

// A machine-shaped path assembled at run time so no delivered source file
// carries a literal one.
export function machinePathLike(separator = '\\', ...segments) {
  const drive = String.fromCharCode(67) + ':';
  return [drive, ...segments].join(separator);
}

export function collectKeys(value, keys = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return keys;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      collectKeys(item, keys);
    }
  }
  return keys;
}
