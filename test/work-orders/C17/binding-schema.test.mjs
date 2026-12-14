// Work order C17 — the explicit material binding table.
//
// The point of these cases is the boundary: a slot is bound because the table
// says so, and every way of *not* saying so has to be refused by name instead of
// being filled in with a plausible default.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import {
  ALPHA_MODE_TYPES,
  BINDING_TABLE_VERSION,
  COLOR_SPACE_TYPES,
  MODE_TYPES,
  TEXTURE_CHANNEL_TYPES,
  bindingTableDigest,
  checkLogicalRelativePath,
  deriveBlenderSamplerView,
  requireValidBindingTable,
  validateBindingTable,
} from '../../../plugins/asset-compiler/bindings/index.mjs';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const SAMPLER = { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 };

function channel(overrides = {}) {
  return {
    assetId: 'asset:wood-albedo',
    contentDigest: DIGEST_A,
    sourceOrigin: { endpointId: 'bank', relativePath: 'props/wood/albedo.png' },
    colorSpaceType: 'sRGB',
    uvChannel: 0,
    sampler: { ...SAMPLER },
    ...overrides,
  };
}

function texturedSlot(overrides = {}) {
  return {
    slotIndex: 0,
    materialName: 'MatWood',
    modeType: 'Textured',
    alphaModeType: 'Opaque',
    doubleSided: false,
    textures: { BaseColor: channel() },
    ...overrides,
  };
}

function solidSlot(overrides = {}) {
  return {
    slotIndex: 0,
    materialName: 'MatStone',
    modeType: 'SolidColor',
    alphaModeType: 'Opaque',
    solidColorFactor: [0.5, 0.4, 0.3, 1],
    roughness: 0.6,
    metallic: 0.1,
    ...overrides,
  };
}

function table(slots) {
  return { tableVersion: BINDING_TABLE_VERSION, slots };
}

function expectRejected(result, code) {
  assert.notEqual(result.statusType, 'Ok', `expected a rejection, received ${result.statusType}`);
  const codes = result.diagnostics.map((entry) => entry.code);
  assert.ok(codes.includes(code), `expected ${code}, received ${codes.join(', ')}`);
  for (const entry of result.diagnostics) {
    assert.ok(['Info', 'Warning', 'Error'].includes(entry.severityType));
    assert.equal(typeof entry.message, 'string');
  }
  return result;
}

test('the vocabulary is exported and closed', () => {
  assert.deepEqual([...MODE_TYPES], ['Textured', 'SolidColor']);
  assert.deepEqual([...ALPHA_MODE_TYPES], ['Opaque', 'Mask', 'Blend']);
  assert.deepEqual([...COLOR_SPACE_TYPES], ['sRGB', 'NonColor']);
  assert.deepEqual([...TEXTURE_CHANNEL_TYPES], ['BaseColor', 'Normal', 'MetallicRoughness', 'Occlusion', 'Emissive']);
});

test('a complete Textured table is accepted and normalised', () => {
  const result = validateBindingTable(
    table([
      texturedSlot({
        alphaModeType: 'Mask',
        alphaCutoff: 0.35,
        doubleSided: true,
        baseColorFactor: [0.8, 0.75, 0.7, 0.6],
        textures: {
          BaseColor: channel({ displayName: 'albedo.png' }),
          Normal: channel({
            contentDigest: DIGEST_B,
            sourceOrigin: { endpointId: 'bank', relativePath: 'props/wood/normal.png' },
            colorSpaceType: 'NonColor',
            scale: 0.5,
          }),
        },
      }),
    ]),
  );

  assert.equal(result.statusType, 'Ok', JSON.stringify(result.diagnostics));
  const [slot] = result.value.slots;
  assert.equal(slot.modeType, 'Textured');
  assert.equal(slot.alphaModeType, 'Mask');
  assert.equal(slot.alphaCutoff, 0.35);
  assert.equal(slot.doubleSided, true);
  assert.deepEqual(slot.baseColorFactor, [0.8, 0.75, 0.7, 0.6]);
  assert.equal(slot.textures.Normal.colorSpaceType, 'NonColor');
  assert.equal(slot.textures.Normal.scale, 0.5);
  assert.equal(slot.textures.BaseColor.blenderSamplerView.interpolationType, 'Linear');
  assert.equal(slot.textures.BaseColor.blenderSamplerView.extensionType, 'EXTEND');
  assert.equal(slot.textures.BaseColor.blenderSamplerView.filterCollapseType, 'Lossless');
  assert.match(result.digest, /^sha256:[0-9a-f]{64}$/);
});

test('a complete SolidColor table is accepted and carries no texture', () => {
  const result = validateBindingTable(table([solidSlot()]));
  assert.equal(result.statusType, 'Ok', JSON.stringify(result.diagnostics));
  const [slot] = result.value.slots;
  assert.equal(slot.modeType, 'SolidColor');
  assert.deepEqual(slot.solidColorFactor, [0.5, 0.4, 0.3, 1]);
  assert.equal(slot.roughness, 0.6);
  assert.equal(slot.metallic, 0.1);
  assert.deepEqual(slot.textures, {});
});

test('a table that cannot be interpreted is rejected before anything is read', () => {
  expectRejected(validateBindingTable(null), 'InvalidBindingTable');
  expectRejected(validateBindingTable([]), 'InvalidBindingTable');
  expectRejected(validateBindingTable({ slots: [] }), 'InvalidBindingTable');
  expectRejected(validateBindingTable({ tableVersion: 99, slots: [] }), 'InvalidBindingTable');
  expectRejected(validateBindingTable(table([{ ...texturedSlot(), modeType: 'Painted' }])), 'ModeTypeInvalid');
  expectRejected(validateBindingTable(table([texturedSlot({ materialName: undefined })])), 'MaterialNameMissing');
  expectRejected(validateBindingTable(table([texturedSlot({ slotIndex: -1 })])), 'SlotIndexInvalid');
});

test('two slots may not claim the same index or the same name', () => {
  expectRejected(
    validateBindingTable(table([texturedSlot(), structuredClone(texturedSlot())])),
    'AmbiguousSlotMapping',
  );
  expectRejected(
    validateBindingTable(
      table([texturedSlot(), texturedSlot({ slotIndex: 1, materialName: 'MatWood' })]),
    ),
    'AmbiguousSlotMapping',
  );
  expectRejected(
    validateBindingTable(
      table([texturedSlot(), texturedSlot({ slotIndex: 2, materialName: 'MatOther' })]),
    ),
    'SlotIndexGap',
  );
});

test('a colour space that contradicts its channel is refused, never corrected', () => {
  expectRejected(
    validateBindingTable(
      table([texturedSlot({ textures: { BaseColor: channel({ colorSpaceType: 'NonColor' }) } })]),
    ),
    'ColorSpaceDeclarationMismatch',
  );
  expectRejected(
    validateBindingTable(
      table([
        texturedSlot({
          textures: {
            BaseColor: channel(),
            Normal: channel({ colorSpaceType: 'sRGB', sourceOrigin: { endpointId: 'bank', relativePath: 'n.png' } }),
          },
        }),
      ]),
    ),
    'ColorSpaceDeclarationMismatch',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { BaseColor: channel({ colorSpaceType: 'Linear' }) } })])),
    'ColorSpaceDeclarationInvalid',
  );
});

test('transparency semantics must be declared completely or not at all', () => {
  expectRejected(validateBindingTable(table([texturedSlot({ alphaModeType: undefined })])), 'AlphaSemanticsIncomplete');
  expectRejected(
    validateBindingTable(table([texturedSlot({ alphaModeType: 'Mask' })])),
    'AlphaSemanticsIncomplete',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ alphaModeType: 'Mask', alphaCutoff: 0 })])),
    'AlphaSemanticsIncomplete',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ alphaModeType: 'Opaque', alphaCutoff: 0.5 })])),
    'AlphaSemanticsIncomplete',
  );
});

test('a missing texture may not be replaced by a colour', () => {
  expectRejected(
    validateBindingTable(
      table([texturedSlot({ baseColorFactor: [1, 1, 1, 1], solidColorFactor: [0.5, 0.5, 0.5, 1] })]),
    ),
    'TexturedHasSolidColor',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: {} })])),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ modeType: 'SolidColor', textures: { BaseColor: channel() } })])),
    'SolidColorHasTexture',
  );
});

test('a SolidColor slot must state its colour, its roughness and its metallic', () => {
  expectRejected(
    validateBindingTable(table([{ ...solidSlot(), solidColorFactor: undefined }])),
    'SolidColorNotExplicit',
  );
  expectRejected(validateBindingTable(table([{ ...solidSlot(), roughness: undefined }])), 'SolidColorNotExplicit');
  expectRejected(validateBindingTable(table([{ ...solidSlot(), metallic: undefined }])), 'SolidColorNotExplicit');
  expectRejected(
    validateBindingTable(table([{ ...solidSlot(), solidColorFactor: [2, 0, 0, 1] }])),
    'SolidColorNotExplicit',
  );
});

test('a channel may not be half declared', () => {
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { BaseColor: channel({ assetId: undefined }) } })])),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { BaseColor: channel({ contentDigest: 'sha256:short' }) } })])),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { BaseColor: channel({ colorSpaceType: undefined }) } })])),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { BaseColor: channel({ uvChannel: undefined }) } })])),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(
      table([texturedSlot({ textures: { BaseColor: channel({ sampler: { magFilter: 9729 } }) } })]),
    ),
    'IncompleteChannelDeclaration',
  );
  expectRejected(
    validateBindingTable(table([texturedSlot({ textures: { Albedo: channel() } })])),
    'ChannelTypeUnknown',
  );
});

test('a declared origin must be a logical reference, not a machine location', () => {
  // A drive letter and a URI scheme both contain a colon, and the logical path
  // rule refuses either; the scheme form is the one that can be written down in
  // a delivered file without the text itself looking like a machine path.
  for (const relativePath of ['..\\escape.png', '/absolute.png', 'props/../escape.png', 'file:props/wood/albedo.png', 'props//a.png']) {
    expectRejected(
      validateBindingTable(
        table([texturedSlot({ textures: { BaseColor: channel({ sourceOrigin: { endpointId: 'bank', relativePath } }) } })]),
      ),
      'IncompleteChannelDeclaration',
    );
  }
  assert.equal(checkLogicalRelativePath('props/wood/albedo.png'), null);
  assert.equal(typeof checkLogicalRelativePath('../escape.png'), 'string');
  assert.equal(typeof checkLogicalRelativePath('a\\b.png'), 'string');
  // A path that really is absolute is refused at run time, built from the host.
  assert.equal(typeof checkLogicalRelativePath(join(process.cwd(), 'props', 'wood', 'albedo.png')), 'string');
});

test('candidates are handed back with their objective basis and never chosen', () => {
  const result = validateBindingTable(
    table([
      texturedSlot({
        textures: {
          BaseColor: {
            candidates: [
              {
                assetId: 'asset:one',
                contentDigest: DIGEST_A,
                sourceOrigin: { endpointId: 'bank-a', relativePath: 'wood/albedo.png' },
                displayName: 'albedo.png',
              },
              {
                assetId: 'asset:two',
                contentDigest: DIGEST_B,
                sourceOrigin: { endpointId: 'bank-b', relativePath: 'props/wood/albedo.png' },
                displayName: 'albedo.png',
              },
            ],
          },
        },
      }),
    ]),
  );

  assert.equal(result.statusType, 'Unresolved');
  assert.equal(result.value, null);
  const codes = result.diagnostics.map((entry) => entry.code);
  assert.deepEqual(codes, ['AmbiguousNameMapping']);
  assert.equal(result.unresolvedCandidates.length, 2);
  for (const candidate of result.unresolvedCandidates) {
    assert.equal(candidate.channelType, 'BaseColor');
    assert.equal(candidate.objectiveBasisType, 'SharedDeclaredName');
    assert.equal(candidate.sameNameAs.length, 1);
    assert.ok(candidate.objectiveBasis.length >= 3);
    assert.match(candidate.contentDigest, /^sha256:/);
    assert.equal(typeof candidate.sourceOrigin.endpointId, 'string');
  }
  assert.deepEqual(
    result.unresolvedCandidates.map((entry) => entry.assetId).sort(),
    ['asset:one', 'asset:two'],
  );
  // Nothing in the result identifies a winner.
  assert.equal(JSON.stringify(result).includes('selected'), false);
});

test('one candidate is still not a decision, and distinct names are not a name collision', () => {
  const single = validateBindingTable(
    table([
      texturedSlot({
        textures: {
          BaseColor: {
            candidates: [
              {
                assetId: 'asset:only',
                contentDigest: DIGEST_A,
                sourceOrigin: { endpointId: 'bank', relativePath: 'only.png' },
                displayName: 'only.png',
              },
            ],
          },
        },
      }),
    ]),
  );
  assert.equal(single.statusType, 'Unresolved');
  assert.equal(single.diagnostics[0].code, 'UnresolvedSlotMapping');
  assert.equal(single.unresolvedCandidates.length, 1);

  const distinct = validateBindingTable(
    table([
      texturedSlot({
        textures: {
          BaseColor: {
            candidates: [
              { assetId: 'asset:a', contentDigest: DIGEST_A, sourceOrigin: { endpointId: 'bank', relativePath: 'a.png' }, displayName: 'a.png' },
              { assetId: 'asset:b', contentDigest: DIGEST_B, sourceOrigin: { endpointId: 'bank', relativePath: 'b.png' }, displayName: 'b.png' },
            ],
          },
        },
      }),
    ]),
  );
  assert.equal(distinct.statusType, 'Unresolved');
  assert.equal(distinct.diagnostics[0].code, 'UnresolvedSlotMapping');
  assert.deepEqual(
    distinct.unresolvedCandidates.map((entry) => entry.objectiveBasisType),
    ['DistinctCandidate', 'DistinctCandidate'],
  );

  expectRejected(
    validateBindingTable(
      table([texturedSlot({ textures: { BaseColor: { ...channel(), candidates: [] } } })]),
    ),
    'ChannelDeclarationAmbiguous',
  );
  expectRejected(
    validateBindingTable(
      table([texturedSlot({ textures: { BaseColor: { candidates: [{ assetId: 'asset:a' }] } } })]),
    ),
    'CandidateInvalid',
  );
});

test('the sampler prediction states exactly what Blender cannot keep', () => {
  const lossless = deriveBlenderSamplerView(SAMPLER);
  assert.equal(lossless.filterCollapseType, 'Lossless');
  assert.deepEqual(lossless.lossCodes, []);
  assert.equal(lossless.interpolationType, 'Linear');
  assert.equal(lossless.extensionType, 'EXTEND');

  const nearest = deriveBlenderSamplerView({ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 });
  assert.equal(nearest.interpolationType, 'Closest');
  assert.equal(nearest.extensionType, 'REPEAT');

  const mirrored = deriveBlenderSamplerView({ magFilter: 9729, minFilter: 9729, wrapS: 33648, wrapT: 33648 });
  assert.equal(mirrored.extensionType, 'MIRROR');

  const mipmapped = deriveBlenderSamplerView({ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 });
  assert.equal(mipmapped.filterCollapseType, 'Collapsed');
  assert.deepEqual(mipmapped.lossCodes, ['SamplerMipmapCollapsed']);
  assert.equal(mipmapped.interpolationType, 'Linear');

  const splitWrap = deriveBlenderSamplerView({ magFilter: 9729, minFilter: 9729, wrapS: 10497, wrapT: 33071 });
  assert.equal(splitWrap.wrapAxisType, 'PerAxis');
  assert.deepEqual(splitWrap.lossCodes, ['SamplerWrapSplitIntoTexNodes']);
});

test('the table digest is a content identity, not a formatting identity', () => {
  const first = validateBindingTable(table([texturedSlot()]));
  const reordered = validateBindingTable({
    slots: [texturedSlot()],
    tableVersion: BINDING_TABLE_VERSION,
  });
  assert.equal(first.digest, reordered.digest);

  const changed = validateBindingTable(
    table([texturedSlot({ alphaModeType: 'Blend', baseColorFactor: [1, 1, 1, 0.5] })]),
  );
  assert.notEqual(first.digest, changed.digest);
  assert.equal(bindingTableDigest(first.value), first.digest);
});

test('requireValidBindingTable turns a rejection into an exception with the same result', () => {
  const valid = requireValidBindingTable(table([solidSlot()]));
  assert.equal(valid.statusType, 'Ok');
  assert.throws(
    () => requireValidBindingTable(table([texturedSlot({ textures: {} })])),
    (error) => {
      assert.equal(error.name, 'BindingTableRejected');
      assert.equal(error.result.diagnostics[0].code, 'IncompleteChannelDeclaration');
      return true;
    },
  );
});
