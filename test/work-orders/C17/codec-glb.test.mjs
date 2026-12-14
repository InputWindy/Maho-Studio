// Work order C17 — the glTF 2.0 / GLB codec.
//
// Every fixture in this file is built by `fixtures.mjs`, which owns its own
// little-endian container writer. Nothing here feeds the codec its own output,
// so a passing test says something about the codec rather than about a shared
// convention between a writer and a reader that were written by the same hand.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GlbCodecError,
  compareDecodedGeometry,
  decodeDocumentGeometry,
  decodeGlbGeometry,
  encodeGlb,
  glbDigest,
  packGlb,
  parseGlb,
} from '../../../plugins/asset-compiler/bindings/glb_codec.mjs';
import {
  buildGlb,
  corruptByte,
  digestOf,
  encodeContainer,
  gridMesh,
  gridMeshWithSecondUv,
  makeTexture,
} from './fixtures.mjs';

function rejectsWith(code, run) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof GlbCodecError, `expected a GlbCodecError, received ${error && error.name}`);
    assert.equal(error.code, code, `expected ${code}, received ${error.code}: ${error.message}`);
    return true;
  });
}

const SAMPLER = { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 };

test('the container is parsed into its header, chunks and document', () => {
  const bytes = buildGlb({ ...gridMesh(1, 1), indexWidth: 2, materialNames: ['MatA'] });
  const parsed = parseGlb(bytes);

  assert.equal(parsed.header.magicText, 'glTF');
  assert.equal(parsed.header.version, 2);
  assert.equal(parsed.header.declaredLength, bytes.byteLength);
  assert.equal(parsed.document.asset.version, '2.0');
  assert.equal(parsed.chunks.length, 2);
  assert.deepEqual(parsed.chunks.map((chunk) => chunk.chunkTypeName), ['Json', 'Bin']);
  assert.ok(parsed.binary.byteLength > 0);
  assert.match(parsed.contentDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(glbDigest(bytes), parsed.contentDigest);
});

test('a malformed container is refused by name, not by accident', () => {
  const good = buildGlb({ ...gridMesh(1, 1) });

  rejectsWith('GlbMagic', () => parseGlb(corruptByte(good, 1)));
  rejectsWith('GlbVersion', () => {
    const bytes = new Uint8Array(good);
    new DataView(bytes.buffer).setUint32(4, 1, true);
    return parseGlb(bytes);
  });
  rejectsWith('GlbLength', () => parseGlb(good.subarray(0, good.byteLength - 8)));
  rejectsWith('GlbTruncated', () => parseGlb(good.subarray(0, 8)));
  rejectsWith('GlbBytes', () => parseGlb('not bytes'));
  rejectsWith('GlbChunkAlignment', () => {
    const bytes = new Uint8Array(good);
    const view = new DataView(bytes.buffer);
    view.setUint32(12, view.getUint32(12, true) - 2, true);
    return parseGlb(bytes);
  });
});

test('an accessor is decoded at its real component width', () => {
  const mesh = gridMesh(2, 2);
  for (const [width, name] of [
    [1, 'UNSIGNED_BYTE'],
    [2, 'UNSIGNED_SHORT'],
    [4, 'UNSIGNED_INT'],
  ]) {
    const geometry = decodeGlbGeometry(buildGlb({ ...mesh, indexWidth: width })).geometry;
    const primitive = geometry.primitives[0];
    assert.equal(primitive.sourceIndexType.indexed, true);
    assert.equal(primitive.sourceIndexType.indexComponentTypeName, name);
    assert.equal(primitive.sourceIndexType.indexWidthBytes, width);
    assert.equal(primitive.triangleCount, 8);
    assert.equal(primitive.cornerCount, 24);
    assert.equal(primitive.hasNormals, true);
    assert.deepEqual(primitive.uvChannels.map((entry) => entry.channel), [0]);
  }
});

test('different index widths, no index buffer at all, an interleaved stride and a reordered bufferView all decode to the same geometry', () => {
  const mesh = gridMesh(2, 2);
  const reference = decodeGlbGeometry(buildGlb({ ...mesh, indexWidth: 2 })).geometry;
  const variants = {
    uint8: buildGlb({ ...mesh, indexWidth: 1 }),
    uint32: buildGlb({ ...mesh, indexWidth: 4 }),
    nonIndexed: buildGlb({ ...mesh, nonIndexed: true }),
    interleaved: buildGlb({ ...mesh, interleaved: true }),
    reorderedViews: buildGlb({ ...mesh, bufferViewOrder: 'IndicesFirst' }),
  };

  for (const [label, bytes] of Object.entries(variants)) {
    const geometry = decodeGlbGeometry(bytes).geometry;
    const comparison = compareDecodedGeometry(reference, geometry);
    assert.equal(
      comparison.geometryEquivalent,
      true,
      `${label} was not equivalent: ${JSON.stringify(comparison.differences.slice(0, 3))}`,
    );
    assert.equal(comparison.triangleOrderType, 'SameOrder');
  }

  // The containers really are different byte sequences; equivalence is about the
  // decoded geometry, not about the file.
  const digests = new Set(Object.values(variants).map((bytes) => glbDigest(bytes)));
  assert.equal(digests.has(glbDigest(buildGlb({ ...mesh, indexWidth: 2 }))), false);
  assert.equal(digests.size, Object.keys(variants).length);
});

test('a reordered triangle list is recognised as the same geometry, and the order is reported', () => {
  const mesh = gridMesh(2, 2);
  const forward = decodeGlbGeometry(buildGlb({ ...mesh, indexWidth: 2 })).geometry;
  const reversed = decodeGlbGeometry(buildGlb({ ...mesh, indexWidth: 2, triangleOrder: 'Reversed' })).geometry;

  const comparison = compareDecodedGeometry(forward, reversed);
  assert.equal(comparison.geometryEquivalent, true);
  assert.equal(comparison.triangleOrderType, 'Permuted');
  assert.equal(comparison.differenceCount, 0);
});

test('a real geometric difference is reported with the primitive, the corner and the axis', () => {
  const mesh = gridMesh(2, 2);
  const reference = decodeGlbGeometry(buildGlb({ ...mesh, indexWidth: 2 })).geometry;

  const shifted = {
    ...mesh,
    positions: mesh.positions.map((position, index) => (index === 3 ? [position[0] + 0.5, position[1], position[2]] : position)),
  };
  const movedComparison = compareDecodedGeometry(reference, decodeGlbGeometry(buildGlb({ ...shifted })).geometry);
  assert.equal(movedComparison.statusType, 'Different');
  assert.equal(movedComparison.geometryEquivalent, false);
  const positionDifference = movedComparison.differences.find((entry) => entry.code === 'VertexPositionMismatch');
  assert.ok(positionDifference, JSON.stringify(movedComparison.differences));
  assert.equal(typeof positionDifference.cornerIndex, 'number');
  assert.equal(typeof positionDifference.axis, 'number');
  assert.ok(positionDifference.difference >= 0.499);

  const noNormals = decodeGlbGeometry(buildGlb({ ...mesh, normals: null })).geometry;
  assert.ok(
    compareDecodedGeometry(reference, noNormals).differences.some((entry) => entry.code === 'NormalPresenceMismatch'),
  );

  const otherUv = {
    ...mesh,
    uvSets: [mesh.uvSets[0].map(([u, v]) => [u, 1 - v])],
  };
  assert.ok(
    compareDecodedGeometry(reference, decodeGlbGeometry(buildGlb({ ...otherUv })).geometry).differences.some(
      (entry) => entry.code === 'VertexUvMismatch',
    ),
  );

  const otherSlot = decodeGlbGeometry(buildGlb({ ...mesh, materialIndex: 1, materialNames: ['A', 'B'] })).geometry;
  assert.ok(
    compareDecodedGeometry(reference, otherSlot).differences.some((entry) => entry.code === 'MaterialSlotMismatch'),
  );

  const fewerTriangles = { ...mesh, indices: mesh.indices.slice(0, 6) };
  assert.ok(
    compareDecodedGeometry(reference, decodeGlbGeometry(buildGlb({ ...fewerTriangles })).geometry).differences.some(
      (entry) => entry.code === 'TriangleCountMismatch',
    ),
  );
});

test('a tolerance is honoured exactly and a smaller epsilon separates the same pair', () => {
  const mesh = gridMesh(1, 1);
  const nudged = {
    ...mesh,
    positions: mesh.positions.map(([x, y, z]) => [x + 1e-5, y, z]),
  };
  const reference = decodeGlbGeometry(buildGlb({ ...mesh })).geometry;
  const other = decodeGlbGeometry(buildGlb({ ...nudged })).geometry;

  assert.equal(compareDecodedGeometry(reference, other, { epsilon: 1e-4 }).geometryEquivalent, true);
  assert.equal(compareDecodedGeometry(reference, other, { epsilon: 1e-6 }).geometryEquivalent, false);
  rejectsWith('CompareEpsilon', () => compareDecodedGeometry(reference, other, { epsilon: -1 }));
});

test('a texture coordinate gap is refused instead of silently shifting channels', () => {
  const mesh = gridMesh(1, 1);
  rejectsWith('UvChannelGap', () => decodeGlbGeometry(buildGlb({ ...mesh, uvChannelOffset: 1 })));
});

test('two UV channels are decoded in channel order', () => {
  const geometry = decodeGlbGeometry(buildGlb({ ...gridMeshWithSecondUv(1, 1) })).geometry;
  assert.deepEqual(geometry.uvChannels, [0, 1]);
  assert.deepEqual(geometry.primitives[0].uvChannels.map((entry) => entry.channel), [0, 1]);
  assert.notDeepEqual(
    Array.from(geometry.primitives[0].uvChannels[0].values),
    Array.from(geometry.primitives[0].uvChannels[1].values),
  );
});

test('a triangle strip and a triangle fan decode to the triangles they describe', () => {
  const quad = {
    positions: [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
    normals: [
      [0, 0, 1],
      [0, 0, 1],
      [0, 0, 1],
      [0, 0, 1],
    ],
    uvSets: [
      [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ],
    ],
    indices: [0, 1, 2, 3],
  };
  const strip = decodeGlbGeometry(buildGlb({ ...quad, primitiveMode: 5 })).geometry;
  const fan = decodeGlbGeometry(buildGlb({ ...quad, primitiveMode: 6 })).geometry;
  const stripAsTriangles = decodeGlbGeometry(buildGlb({ ...quad, indices: [0, 1, 2, 2, 1, 3], primitiveMode: 4 })).geometry;
  const fanAsTriangles = decodeGlbGeometry(buildGlb({ ...quad, indices: [0, 1, 2, 0, 2, 3], primitiveMode: 4 })).geometry;

  assert.equal(strip.primitives[0].modeType, 'TRIANGLE_STRIP');
  assert.equal(strip.primitives[0].triangleCount, 2);
  const stripComparison = compareDecodedGeometry(strip, stripAsTriangles);
  assert.equal(stripComparison.geometryEquivalent, true, JSON.stringify(stripComparison.differences));
  // The mode itself is reported as an observation, not as a geometry failure:
  // both primitives have already been expanded to the same three-corner list.
  assert.deepEqual(stripComparison.modeDifferences.map((entry) => entry.code), ['PrimitiveModeMismatch']);
  assert.equal(fan.primitives[0].modeType, 'TRIANGLE_FAN');
  assert.equal(compareDecodedGeometry(fan, fanAsTriangles).geometryEquivalent, true);
});

test('every glTF index width and every accessor type is bounded by the bufferView it lives in', () => {
  const bytes = buildGlb({ ...gridMesh(1, 1), indexWidth: 2 });
  const parsed = parseGlb(bytes);
  const document = JSON.parse(JSON.stringify(parsed.document));
  document.accessors[0].count = 100000;
  const broken = encodeContainer(document, parsed.binary);
  rejectsWith('AccessorOverrun', () => decodeDocumentGeometry(parseGlb(broken)));

  const danglingDocument = JSON.parse(JSON.stringify(parsed.document));
  danglingDocument.meshes[0].primitives[0].indices = 99;
  rejectsWith('AccessorMissing', () => decodeDocumentGeometry(parseGlb(encodeContainer(danglingDocument, parsed.binary))));

  const sparseDocument = JSON.parse(JSON.stringify(parsed.document));
  sparseDocument.accessors[0].sparse = { count: 1 };
  rejectsWith('AccessorSparseUnsupported', () =>
    decodeDocumentGeometry(parseGlb(encodeContainer(sparseDocument, parsed.binary))),
  );

  const outOfRange = JSON.parse(JSON.stringify(parsed.document));
  const indexAccessor = outOfRange.accessors[outOfRange.meshes[0].primitives[0].indices];
  indexAccessor.componentType = 5123;
  const overrun = new Uint8Array(parsed.binary);
  const view = new DataView(overrun.buffer);
  const bufferView = outOfRange.bufferViews[indexAccessor.bufferView];
  view.setUint16(bufferView.byteOffset, 60000, true);
  rejectsWith('IndexOutOfRange', () => decodeDocumentGeometry(parseGlb(encodeContainer(outOfRange, overrun))));
});

test('a document without POSITION or with a non-triangular mode is described, not guessed', () => {
  const parsed = parseGlb(buildGlb({ ...gridMesh(1, 1) }));
  const withoutPosition = JSON.parse(JSON.stringify(parsed.document));
  delete withoutPosition.meshes[0].primitives[0].attributes.POSITION;
  rejectsWith('MissingPositionAttribute', () =>
    decodeDocumentGeometry(parseGlb(encodeContainer(withoutPosition, parsed.binary))),
  );

  const asPoints = JSON.parse(JSON.stringify(parsed.document));
  asPoints.meshes[0].primitives[0].mode = 0;
  const geometry = decodeDocumentGeometry(parseGlb(encodeContainer(asPoints, parsed.binary)));
  assert.equal(geometry.primitives[0].modeType, 'POINTS');
  assert.equal(geometry.primitives[0].triangleCount, 0);
  assert.ok(geometry.diagnostics.some((entry) => entry.code === 'NonTriangularPrimitive'));
});

test('encoding the document again reproduces a parseable container', () => {
  const mesh = gridMesh(2, 2);
  const parsed = parseGlb(buildGlb({ ...mesh, indexWidth: 2 }));
  const encoded = encodeGlb(parsed.document, parsed.binary);
  const reparsed = parseGlb(encoded);
  assert.equal(reparsed.document.asset.version, '2.0');
  assert.equal(
    compareDecodedGeometry(decodeDocumentGeometry(parsed), decodeDocumentGeometry(reparsed)).geometryEquivalent,
    true,
  );
  // The JSON chunk is padded with spaces and the BIN chunk with zeros.
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const jsonLength = view.getUint32(12, true);
  assert.equal(jsonLength % 4, 0);
  assert.equal(encoded.byteLength % 4, 0);
});

test('the writer embeds image bytes, deduplicates identical ones and keeps the geometry', () => {
  const mesh = gridMesh(1, 1);
  const source = buildGlb({ ...mesh, materialNames: ['MatWood'] });
  const albedo = makeTexture(1);
  const normal = makeTexture(2);

  const packed = packGlb({
    source,
    images: [
      { logicalName: 'albedo', mimeType: 'image/png', bytes: albedo },
      { logicalName: 'albedo-again', mimeType: 'image/png', bytes: albedo },
      { logicalName: 'normal', mimeType: 'image/png', bytes: normal },
    ],
    samplers: [SAMPLER, { ...SAMPLER, wrapS: 10497, wrapT: 10497 }],
    materials: [
      {
        materialName: 'MatWood',
        modeType: 'Textured',
        alphaModeType: 'Mask',
        alphaCutoff: 0.35,
        doubleSided: true,
        baseColorFactor: [0.8, 0.75, 0.7, 0.6],
        metallicFactor: 0,
        roughnessFactor: 0.8,
        emissiveFactor: [0, 0, 0],
        textures: {
          BaseColor: { imageIndex: 0, samplerIndex: 0, uvChannel: 0 },
          Normal: { imageIndex: 2, samplerIndex: 1, uvChannel: 0, scale: 0.5 },
        },
      },
    ],
  });

  assert.equal(packed.images.length, 3);
  assert.equal(packed.images[1].deduplicated, true);
  assert.equal(packed.images[1].imageIndex, packed.images[0].imageIndex);
  assert.equal(packed.document.images.length, 2);
  assert.equal(packed.document.textures.length, 2);
  assert.deepEqual(packed.document.samplers[1], { magFilter: 9729, minFilter: 9729, wrapS: 10497, wrapT: 10497 });

  const material = packed.document.materials[0];
  assert.equal(material.alphaMode, 'MASK');
  assert.equal(material.alphaCutoff, 0.35);
  assert.equal(material.doubleSided, true);
  assert.deepEqual(material.pbrMetallicRoughness.baseColorFactor, [0.8, 0.75, 0.7, 0.6]);
  assert.equal(material.pbrMetallicRoughness.metallicFactor, 0);
  assert.equal(material.pbrMetallicRoughness.roughnessFactor, 0.8);
  assert.equal(material.normalTexture.scale, 0.5);
  assert.equal(material.normalTexture.index, 1);

  const reparsed = parseGlb(packed.bytes);
  assert.equal(reparsed.document.images[0].mimeType, 'image/png');
  const imageView = reparsed.document.bufferViews[reparsed.document.images[0].bufferView];
  const embedded = reparsed.binary.subarray(imageView.byteOffset, imageView.byteOffset + imageView.byteLength);
  assert.equal(digestOf(embedded), digestOf(albedo));

  const geometryComparison = compareDecodedGeometry(
    decodeDocumentGeometry(parseGlb(source)),
    decodeDocumentGeometry(reparsed),
  );
  assert.equal(geometryComparison.geometryEquivalent, true);
});

test('the writer refuses a declaration it cannot represent', () => {
  const source = buildGlb({ ...gridMesh(1, 1), materialNames: ['MatA'] });
  const texture = { imageIndex: 0, samplerIndex: 0, uvChannel: 0 };
  const images = [{ logicalName: 'a', mimeType: 'image/png', bytes: makeTexture(1) }];
  const base = {
    source,
    images,
    samplers: [SAMPLER],
  };

  rejectsWith('PackSolidColorTexture', () =>
    packGlb({
      ...base,
      materials: [{ materialName: 'MatA', modeType: 'SolidColor', textures: { BaseColor: texture } }],
    }),
  );
  rejectsWith('PackBaseColor', () =>
    packGlb({ ...base, materials: [{ materialName: 'MatA', modeType: 'Textured', textures: {} }] }),
  );
  rejectsWith('PackAlphaCutoff', () =>
    packGlb({
      ...base,
      materials: [
        { materialName: 'MatA', modeType: 'Textured', alphaModeType: 'Mask', alphaCutoff: 0, textures: { BaseColor: texture } },
      ],
    }),
  );
  rejectsWith('PackMode', () =>
    packGlb({ ...base, materials: [{ materialName: 'MatA', modeType: 'Emissive' }] }),
  );
  rejectsWith('PackImageIndex', () =>
    packGlb({
      ...base,
      materials: [
        { materialName: 'MatA', modeType: 'Textured', textures: { BaseColor: { imageIndex: 7, samplerIndex: 0, uvChannel: 0 } } },
      ],
    }),
  );
  rejectsWith('PackSamplerValue', () =>
    packGlb({
      ...base,
      samplers: [{ magFilter: 1234 }],
      materials: [{ materialName: 'MatA', modeType: 'Textured', textures: { BaseColor: texture } }],
    }),
  );
  rejectsWith('PackImageMime', () =>
    packGlb({
      source,
      images: [{ logicalName: 'a', mimeType: 'image/webp', bytes: makeTexture(1) }],
      samplers: [SAMPLER],
      materials: [{ materialName: 'MatA', modeType: 'Textured', textures: { BaseColor: texture } }],
    }),
  );
});

test('a SolidColor material carries its factors and no texture at all', () => {
  const source = buildGlb({ ...gridMesh(1, 1), materialNames: ['MatStone'] });
  const packed = packGlb({
    source,
    images: [],
    samplers: [],
    materials: [
      {
        materialName: 'MatStone',
        modeType: 'SolidColor',
        alphaModeType: 'Opaque',
        baseColorFactor: [0.5, 0.4, 0.3, 1],
        metallicFactor: 0.1,
        roughnessFactor: 0.6,
      },
    ],
  });
  const material = packed.document.materials[0];
  assert.equal(material.alphaMode, 'OPAQUE');
  assert.equal(material.pbrMetallicRoughness.baseColorTexture, undefined);
  // Nothing was referenced, so the container carries no empty image, texture or
  // sampler arrays: an empty array is legal glTF that states nothing.
  assert.equal(packed.document.images, undefined);
  assert.equal(packed.document.textures, undefined);
  assert.equal(packed.document.samplers, undefined);
  assert.deepEqual(material.pbrMetallicRoughness.baseColorFactor, [0.5, 0.4, 0.3, 1]);
  assert.equal(material.pbrMetallicRoughness.metallicFactor, 0.1);
  assert.equal(material.pbrMetallicRoughness.roughnessFactor, 0.6);
  assert.equal(
    compareDecodedGeometry(decodeDocumentGeometry(parseGlb(source)), decodeDocumentGeometry(parseGlb(packed.bytes)))
      .geometryEquivalent,
    true,
  );
});
