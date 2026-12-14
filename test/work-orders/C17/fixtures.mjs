// Shared fixtures for the C17 bindings suite.
//
// Everything a test needs is built here from first principles, on purpose:
//
//   encodePng / gridMesh / buildGlb   construct *independent* glTF containers
//                                     with a hand written little-endian writer,
//                                     so the codec under test is never used to
//                                     produce its own input. A decoder validated
//                                     against its own encoder proves nothing.
//
//   temporaryDirectory / digestOf     are plain filesystem helpers; no fixture
//                                     writes anywhere except a temporary root.
//
// No machine path is written into this file: every absolute path comes from
// `node:os` at run time.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------
// Digests and temporary roots
// ---------------------------------------------------------------------------------------------

export function digestOf(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function digestOfFile(path) {
  return digestOf(readFileSync(path));
}

export function temporaryDirectory(t, label) {
  const root = mkdtempSync(join(tmpdir(), `maho c17 ${label} `));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function writeFileUnder(directory, relativePath, bytes) {
  const absolute = join(directory, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
  return absolute;
}

/** No delivered artefact may echo where it ran. */
export function assertNoMachinePath(value, forbidden = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const fragment of forbidden) {
    assert.equal(text.includes(fragment), false, `the result leaked a machine path fragment: ${fragment}`);
  }
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false, 'the result contains a drive letter path');
  assert.equal(text.includes('\\\\'), false, 'the result contains a network share path');
  const home = [process.env.USERPROFILE, process.env.HOME].filter((entry) => typeof entry === 'string' && entry.length > 3);
  for (const directory of home) {
    assert.equal(text.includes(directory), false, 'the result contains the running user directory');
  }
}

// ---------------------------------------------------------------------------------------------
// A real PNG
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.byteLength, 0);
  header.write(type, 4, 'ascii');
  const body = Buffer.concat([header.subarray(4), Buffer.from(data)]);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([header, Buffer.from(data), trailer]);
}

/**
 * Encode a true-colour-with-alpha PNG.
 *
 * `pixels` is `width * height * 4` RGBA bytes. The result is a real image that
 * an image loader will open: signature, IHDR, one deflated IDAT and IEND, with
 * every chunk carrying its CRC.
 */
export function encodePng({ width, height, pixels }) {
  if (pixels.byteLength !== width * height * 4) {
    throw new TypeError(`expected ${width * height * 4} RGBA bytes, received ${pixels.byteLength}`);
  }
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row += 1) {
    const rowStart = row * (width * 4 + 1);
    raw[rowStart] = 0; // filter type 0 (None)
    Buffer.from(pixels.buffer, pixels.byteOffset + row * width * 4, width * 4).copy(raw, rowStart + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

/**
 * A distinct, deterministic 8x8 texture.
 *
 * `tint` shifts both the base colour and the alpha ramp, so two textures in one
 * material differ in bytes *and* in appearance. The alpha ramp is what makes the
 * `MASK` case honest: the image really does carry varying opacity.
 */
export function makeTexture(tint) {
  const width = 8;
  const height = 8;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      pixels[index] = (x * 32 + tint * 7) & 0xff;
      pixels[index + 1] = (y * 32 + tint * 11) & 0xff;
      pixels[index + 2] = (tint * 40 + 10) & 0xff;
      pixels[index + 3] = x === 0 ? 0 : 255;
    }
  }
  return encodePng({ width, height, pixels });
}

// ---------------------------------------------------------------------------------------------
// Meshes
// ---------------------------------------------------------------------------------------------

/** A flat grid of `columns * rows` quads in the XY plane, with normals and UVs. */
export function gridMesh(columns = 2, rows = 2) {
  const positions = [];
  const normals = [];
  const uvs = [];
  for (let row = 0; row <= rows; row += 1) {
    for (let column = 0; column <= columns; column += 1) {
      const x = column / columns;
      const y = row / rows;
      positions.push([x - 0.5, y - 0.5, (column + row) % 2 === 0 ? 0.25 : -0.25]);
      normals.push([0, 0, 1]);
      uvs.push([x, y]);
    }
  }
  const indices = [];
  const stride = columns + 1;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const a = row * stride + column;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }
  return { positions, normals, uvSets: [uvs], indices };
}

/** The same mesh with a second UV channel that differs from the first. */
export function gridMeshWithSecondUv(columns = 2, rows = 2) {
  const mesh = gridMesh(columns, rows);
  const second = mesh.uvSets[0].map(([u, v]) => [v * 2, u * 2]);
  return { ...mesh, uvSets: [mesh.uvSets[0], second] };
}

/** De-index a mesh: every triangle corner becomes its own vertex. */
export function expandMesh(mesh) {
  const positions = [];
  const normals = mesh.normals === null ? null : [];
  const uvSets = mesh.uvSets.map(() => []);
  for (const index of mesh.indices) {
    positions.push(mesh.positions[index]);
    if (normals !== null) normals.push(mesh.normals[index]);
    for (const [channel, set] of mesh.uvSets.entries()) uvSets[channel].push(set[index]);
  }
  return { positions, normals, uvSets, indices: null };
}

// ---------------------------------------------------------------------------------------------
// An independent GLB writer
// ---------------------------------------------------------------------------------------------

const COMPONENT = {
  1: { ArrayType: Uint8Array, widthBytes: 1, code: 5121 },
  2: { ArrayType: Uint16Array, widthBytes: 2, code: 5123 },
  4: { ArrayType: Uint32Array, widthBytes: 4, code: 5125 },
};

function align4(value) {
  return (value + 3) & ~3;
}

/**
 * Build a GLB by hand.
 *
 * Written independently of `glb_codec.mjs`: this module owns its own chunk
 * assembler, its own accessor table and its own buffer layout, so a test that
 * compares the two is comparing two implementations rather than one
 * implementation with itself.
 *
 * Options worth knowing:
 *   `indexWidth`      1, 2 or 4 — the *container* difference the suite is about.
 *   `nonIndexed`      omit the index accessor entirely.
 *   `uintsAsFloat`    never used; positions stay FLOAT, as glTF requires.
 *   `interleaved`     pack POSITION, NORMAL and TEXCOORD_0 into one strided view.
 *   `triangleOrder`   `Forward` keeps triangle order, `Reversed` flips it.
 *   `bufferViewOrder` `AttributesFirst` or `IndicesFirst`.
 *   `primitiveMode`   the glTF primitive mode; 4 is TRIANGLES, 5/6 keep the
 *                     raw index list a strip or a fan expects.
 *   `uvChannelOffset` name the UV attributes from this channel onwards, which is
 *                     how a gap such as `TEXCOORD_1` without `TEXCOORD_0` is built.
 */
export function buildGlb(options) {
  const {
    indexWidth = 2,
    nonIndexed = false,
    interleaved = false,
    triangleOrder = 'Forward',
    bufferViewOrder = 'AttributesFirst',
    primitiveMode = 4,
    uvChannelOffset = 0,
    materialNames = ['MatSlot0'],
    materialIndex = 0,
    meshName = 'Mesh0',
    nodeName = 'Node0',
    extraMaterials = [],
    generator = 'c17-fixture-writer',
  } = options;
  const source = nonIndexed && options.indices !== null && options.indices !== undefined ? expandMesh(options) : options;
  const positions = source.positions;
  const normals = source.normals ?? null;
  const uvSets = source.uvSets ?? [];
  const indices = nonIndexed ? null : source.indices ?? null;

  if (interleaved && (normals === null || uvSets.length !== 1)) {
    throw new TypeError('interleaved fixtures need normals and exactly one UV set');
  }

  const binaryParts = [];
  let binaryLength = 0;
  const pushSection = (bytes) => {
    const offset = align4(binaryLength);
    if (offset > binaryLength) {
      binaryParts.push(Buffer.alloc(offset - binaryLength, 0));
      binaryLength = offset;
    }
    binaryParts.push(bytes);
    binaryLength += bytes.byteLength;
    return { buffer: 0, byteOffset: offset, byteLength: bytes.byteLength };
  };

  const bufferViews = [];
  const accessors = [];
  const addAccessor = (view, componentType, count, type) => {
    const accessor = { bufferView: bufferViews.indexOf(view), componentType, count, type };
    accessors.push(accessor);
    return accessors.length - 1;
  };

  const vertexCount = positions.length;
  const attributes = {};
  if (interleaved) {
    const stride = 32;
    const bytes = Buffer.alloc(align4(vertexCount * stride), 0);
    for (let index = 0; index < vertexCount; index += 1) {
      const base = index * stride;
      for (let axis = 0; axis < 3; axis += 1) bytes.writeFloatLE(positions[index][axis], base + axis * 4);
      for (let axis = 0; axis < 3; axis += 1) bytes.writeFloatLE(normals[index][axis], base + 12 + axis * 4);
      bytes.writeFloatLE(uvSets[0][index][0], base + 24);
      bytes.writeFloatLE(uvSets[0][index][1], base + 28);
    }
    const view = { buffer: 0, byteOffset: align4(binaryLength), byteLength: align4(vertexCount * stride), byteStride: stride };
    binaryParts.push(bytes);
    binaryLength = view.byteOffset + view.byteLength;
    bufferViews.push(view);
    for (const [offset, type] of [
      [0, 'VEC3'],
      [12, 'VEC3'],
      [24, 'VEC2'],
    ]) {
      const accessor = {
        bufferView: bufferViews.length - 1,
        byteOffset: offset,
        componentType: 5126,
        count: vertexCount,
        type,
      };
      accessors.push(accessor);
      const accessorIndex = accessors.length - 1;
      if (offset === 0) attributes.POSITION = accessorIndex;
      else if (offset === 12) attributes.NORMAL = accessorIndex;
      else attributes.TEXCOORD_0 = accessorIndex;
    }
  } else {
    const positionBytes = Buffer.alloc(vertexCount * 12);
    for (let index = 0; index < vertexCount; index += 1) {
      for (let axis = 0; axis < 3; axis += 1) positionBytes.writeFloatLE(positions[index][axis], index * 12 + axis * 4);
    }
    const positionView = pushSection(positionBytes);
    bufferViews.push(positionView);
    attributes.POSITION = addAccessor(positionView, 5126, vertexCount, 'VEC3');

    if (normals !== null) {
      const normalBytes = Buffer.alloc(vertexCount * 12);
      for (let index = 0; index < vertexCount; index += 1) {
        for (let axis = 0; axis < 3; axis += 1) normalBytes.writeFloatLE(normals[index][axis], index * 12 + axis * 4);
      }
      const normalView = pushSection(normalBytes);
      bufferViews.push(normalView);
      attributes.NORMAL = addAccessor(normalView, 5126, vertexCount, 'VEC3');
    }
    for (const [channel, uvSet] of uvSets.entries()) {
      const uvBytes = Buffer.alloc(vertexCount * 8);
      for (let index = 0; index < vertexCount; index += 1) {
        uvBytes.writeFloatLE(uvSet[index][0], index * 8);
        uvBytes.writeFloatLE(uvSet[index][1], index * 8 + 4);
      }
      const uvView = pushSection(uvBytes);
      bufferViews.push(uvView);
      attributes[`TEXCOORD_${channel + uvChannelOffset}`] = addAccessor(uvView, 5126, vertexCount, 'VEC2');
    }
  }

  let indexAccessor = null;
  if (!nonIndexed) {
    const flat = [...indices];
    if (triangleOrder === 'Reversed') {
      const flipped = [];
      for (let triangle = flat.length / 3 - 1; triangle >= 0; triangle -= 1) {
        flipped.push(flat[triangle * 3], flat[triangle * 3 + 1], flat[triangle * 3 + 2]);
      }
      flat.length = 0;
      flat.push(...flipped);
    }
    const component = COMPONENT[indexWidth];
    if (component === undefined) throw new TypeError(`index width ${indexWidth} is not a glTF index width`);
    const bytes = Buffer.alloc(align4(flat.length * component.widthBytes), 0);
    for (let index = 0; index < flat.length; index += 1) {
      const value = flat[index];
      if (value >= 2 ** (component.widthBytes * 8)) throw new TypeError(`vertex index ${value} does not fit in ${indexWidth} bytes`);
      if (indexWidth === 1) bytes.writeUInt8(value, index);
      else if (indexWidth === 2) bytes.writeUInt16LE(value, index * 2);
      else bytes.writeUInt32LE(value, index * 4);
    }
    const indexView = pushSection(bytes);
    bufferViews.push(indexView);
    indexAccessor = accessors.length;
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: component.code,
      count: flat.length,
      type: 'SCALAR',
    });
  }

  if (bufferViewOrder === 'IndicesFirst' && bufferViews.length > 1) {
    // Move the index bufferView to the front and renumber every reference. This
    // changes the container and nothing about the geometry.
    const last = bufferViews.length - 1;
    const moved = bufferViews[last];
    bufferViews.pop();
    bufferViews.unshift(moved);
    for (const accessor of accessors) {
      if (accessor.bufferView === last) accessor.bufferView = 0;
      else accessor.bufferView += 1;
    }
    // Keep the binary layout unchanged; only the view order moved, which is
    // exactly the "same bytes, different bookkeeping" case.
  }

  const binary = binaryParts.length === 0 ? null : Buffer.concat(binaryParts);
  const primitive = { attributes, mode: primitiveMode };
  if (indexAccessor !== null) primitive.indices = indexAccessor;
  if (materialIndex !== null) primitive.material = materialIndex;

  const document = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: nodeName, mesh: 0 }],
    meshes: [{ name: meshName, primitives: [primitive] }],
    buffers: [{ byteLength: binary === null ? 0 : binary.byteLength }],
    bufferViews,
    accessors,
    materials: materialNames.map((name) => ({
      name,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: 1 },
    })),
  };
  if (extraMaterials.length > 0) document.materials.push(...extraMaterials);

  return encodeContainer(document, binary);
}

/** Assemble a GLB container. Independent of the codec's encoder on purpose. */
export function encodeContainer(document, binary) {
  const json = Buffer.from(JSON.stringify(document), 'utf8');
  const payload = binary === null || binary === undefined ? null : Buffer.from(binary);
  const jsonLength = align4(json.byteLength);
  const binLength = payload === null ? 0 : align4(payload.byteLength);
  const total = 12 + 8 + jsonLength + (payload === null ? 0 : 8 + binLength);
  const out = Buffer.alloc(total, 0);
  out.write('glTF', 0, 'ascii');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLength, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  out.fill(0x20, 20, 20 + jsonLength);
  json.copy(out, 20);
  if (payload !== null) {
    const cursor = 20 + jsonLength;
    out.writeUInt32LE(binLength, cursor);
    out.writeUInt32LE(0x004e4942, cursor + 4);
    payload.copy(out, cursor + 8);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Corrupt one byte of a container while keeping its declared length intact. */
export function corruptByte(bytes, offset) {
  const copy = new Uint8Array(bytes);
  copy[offset] = copy[offset] ^ 0xff;
  return copy;
}
