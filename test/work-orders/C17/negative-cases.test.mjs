// Work order C17 — the four negative cases.
//
// Each one is a fact the compiler must refuse, and each refusal has to be
// locatable: a code, the slot, the channel, and the objective evidence that
// produced the decision. The last two cases also cover the readback path, because
// a verification that cannot fail is not a verification.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  REBUILD_CODES,
  encodeGlb,
  parseGlb,
  rebuildMaterialBindings,
  verifyPackedAsset,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import { digestOf, writeFileUnder } from './fixtures.mjs';
import { buildTexturedScene } from './support.mjs';

function tamperedPath(scene, name) {
  const directory = scene.outputDirectory('tamper');
  mkdirSync(directory, { recursive: true });
  return join(directory, name);
}

/** Rewrite a packed container after mutating its document. */
function writeTamperedPacked(sourcePath, targetPath, mutate) {
  const parsed = parseGlb(new Uint8Array(readFileSync(sourcePath)));
  const document = JSON.parse(JSON.stringify(parsed.document));
  mutate(document);
  writeFileSync(targetPath, encodeGlb(document, parsed.binary));
}

// ---------------------------------------------------------------------------------------------
// 反例 1 — two same-named candidates and no explicit binding
// ---------------------------------------------------------------------------------------------

test('two candidates with the same declared name block the rebuild and are handed back as evidence', async (t) => {
  const scene = buildTexturedScene(t);
  scene.table.slots[0].textures.BaseColor = {
    candidates: [
      {
        assetId: 'asset:wood-albedo-a',
        contentDigest: scene.textures.BaseColor.contentDigest,
        sourceOrigin: { endpointId: 'bank', relativePath: 'props/wood/albedo.png' },
        displayName: 'albedo.png',
      },
      {
        assetId: 'asset:wood-albedo-b',
        contentDigest: digestOf(scene.textures.Normal.bytes),
        sourceOrigin: { endpointId: 'bank', relativePath: 'props/wood/normal.png' },
        displayName: 'albedo.png',
      },
    ],
  };

  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Unresolved');
  assert.equal(result.code, REBUILD_CODES.ambiguousNameMapping);
  assert.equal(result.packed, null, 'an unresolved mapping produces no artefact');
  assert.equal(existsSync(join(scene.outputDirectory(), 'packed.glb')), false);

  const codes = result.diagnostics.map((entry) => entry.code);
  assert.deepEqual(codes, [REBUILD_CODES.ambiguousNameMapping]);
  assert.equal(result.diagnostics[0].detail.candidateCount, 2);
  assert.deepEqual(result.diagnostics[0].detail.sharedNames, ['albedo.png']);

  // The candidates come back whole, with the objective basis that separates them
  // and with no ranking and no winner.
  assert.equal(result.unresolvedCandidates.length, 2);
  for (const candidate of result.unresolvedCandidates) {
    assert.equal(candidate.channelType, 'BaseColor');
    assert.equal(candidate.objectiveBasisType, 'SharedDeclaredName');
    assert.equal(candidate.displayName, 'albedo.png');
    assert.equal(candidate.sameNameAs.length, 1);
    assert.ok(candidate.objectiveBasis.length >= 3);
    assert.ok(candidate.objectiveBasis.some((line) => line.includes(candidate.contentDigest)));
  }
  assert.deepEqual(
    result.unresolvedCandidates.map((entry) => entry.contentDigest).sort(),
    [scene.textures.BaseColor.contentDigest, digestOf(scene.textures.Normal.bytes)].sort(),
  );
  assert.equal(result.semanticLossReport.entries[0].code, REBUILD_CODES.ambiguousNameMapping);
  assert.equal(result.semanticLossReport.statusType, 'Blocked');
  // No candidate was ranked, scored or picked: the entries carry evidence only.
  for (const candidate of result.unresolvedCandidates) {
    for (const forbidden of ['rank', 'score', 'selected', 'winner']) {
      assert.equal(Object.prototype.hasOwnProperty.call(candidate, forbidden), false, `a candidate carries ${forbidden}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// 反例 2 — a texture bound to a UV set the mesh does not carry
// ---------------------------------------------------------------------------------------------

test('a texture bound to a UV set the mesh does not have is refused, never defaulted to UV0', async (t) => {
  const scene = buildTexturedScene(t, { uvSetCount: 0, label: 'no-uv' });
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.code, REBUILD_CODES.missingUvChannel);
  assert.equal(result.packed, null);
  assert.equal(existsSync(join(scene.outputDirectory(), 'packed.glb')), false);

  const uvLosses = result.semanticLossReport.entries.filter((entry) => entry.code === REBUILD_CODES.missingUvChannel);
  assert.equal(uvLosses.length, 3, 'each textured channel is reported');
  for (const loss of uvLosses) {
    assert.equal(loss.severityType, 'Error');
    assert.equal(loss.detail.slotIndex, 0);
    assert.equal(loss.detail.uvChannel, 0);
    assert.deepEqual(loss.detail.availableUvChannels, []);
    assert.deepEqual(loss.detail.primitiveIndices, [0]);
  }
  assert.deepEqual(
    uvLosses.map((entry) => entry.detail.channelType).sort(),
    ['BaseColor', 'MetallicRoughness', 'Normal'],
  );
  assert.match(uvLosses[0].message, /no UV set/);

  // The refusal is about the missing UV set; no colour and no texture was
  // substituted to keep the rebuild alive.
  assert.equal(result.packed, null);
  assert.equal(existsSync(join(scene.outputDirectory(), 'packed.glb')), false);
  assert.equal(result.processes.length, 0, 'no readback process may run for a refused rebuild');
});

test('a channel bound to TEXCOORD_1 on a mesh with only TEXCOORD_0 is refused', async (t) => {
  const scene = buildTexturedScene(t, { uvSetCount: 1, label: 'one-uv' });
  scene.table.slots[0].textures.Normal.uvChannel = 1;
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.code, REBUILD_CODES.missingUvChannel);
  const [loss] = result.semanticLossReport.entries;
  assert.equal(loss.detail.channelType, 'Normal');
  assert.equal(loss.detail.uvChannel, 1);
  assert.deepEqual(loss.detail.availableUvChannels, [0]);
});

// ---------------------------------------------------------------------------------------------
// 反例 3 — the texture on disk is not the texture the table confirmed
// ---------------------------------------------------------------------------------------------

test('a texture that was replaced after the table was written is refused before it is embedded', async (t) => {
  const scene = buildTexturedScene(t);
  const declaredDigest = scene.table.slots[0].textures.BaseColor.contentDigest;
  const replacement = Buffer.from(scene.textures.BaseColor.bytes);
  replacement[replacement.length - 1] = replacement[replacement.length - 1] ^ 0xff;
  writeFileUnder(scene.bank, scene.textures.BaseColor.relativePath, replacement);

  const sourceDigestBefore = digestOf(readFileSync(scene.sourcePath));
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.code, REBUILD_CODES.textureDigestMismatch);
  assert.equal(result.packed, null);
  assert.equal(existsSync(join(scene.outputDirectory(), 'packed.glb')), false);

  const [loss] = result.semanticLossReport.entries;
  assert.equal(loss.code, REBUILD_CODES.textureDigestMismatch);
  assert.equal(loss.detail.channelType, 'BaseColor');
  assert.equal(loss.detail.declaredContentDigest, declaredDigest);
  assert.equal(loss.detail.actualContentDigest, digestOf(replacement));
  assert.notEqual(loss.detail.declaredContentDigest, loss.detail.actualContentDigest);
  assert.equal(digestOf(readFileSync(scene.sourcePath)), sourceDigestBefore, 'the source asset is untouched');
});

// ---------------------------------------------------------------------------------------------
// 反例 4 — the transparency semantics are lost or drift, and the readback says so
// ---------------------------------------------------------------------------------------------

test('a rebuild whose alpha mode regressed to OPAQUE is caught by the readback, not by trust', async (t) => {
  const scene = buildTexturedScene(t, { label: 'alpha-mode' });
  const rebuilt = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(rebuilt.statusType, 'Rebuilt', JSON.stringify(rebuilt.semanticLossReport.entries));

  // Control: the untouched file verifies.
  const clean = await verifyPackedAsset({
    sourceGlbPath: scene.sourcePath,
    packedGlbPath: rebuilt.packed.path,
    bindingTable: scene.table,
    workDirectory: scene.outputDirectory('verify-clean'),
  });
  assert.equal(clean.statusType, 'Verified', JSON.stringify(clean.semanticLossReport.entries));

  // Tamper: the material loses MASK and becomes OPAQUE.
  const tampered = tamperedPath(scene, 'alpha-opaque.glb');
  writeTamperedPacked(rebuilt.packed.path, tampered, (document) => {
    document.materials[0].alphaMode = 'OPAQUE';
    delete document.materials[0].alphaCutoff;
  });

  const broken = await verifyPackedAsset({
    sourceGlbPath: scene.sourcePath,
    packedGlbPath: tampered,
    bindingTable: scene.table,
    workDirectory: scene.outputDirectory('verify-broken'),
  });

  assert.equal(broken.statusType, 'Failed');
  assert.equal(broken.code, REBUILD_CODES.alphaSemanticsLost);
  assert.equal(broken.verification.statusType, 'Failed');
  assert.deepEqual(broken.semanticLossReport.blockingCodes, [REBUILD_CODES.alphaSemanticsLost]);
  const loss = broken.semanticLossReport.entries.find((entry) => entry.code === REBUILD_CODES.alphaSemanticsLost);
  assert.equal(loss.severityType, 'Error');
  assert.equal(loss.detail.detailType, 'AlphaModeRegressed');
  assert.equal(loss.detail.expectedAlphaModeType, 'MASK');
  assert.equal(loss.detail.observedAlphaModeType, 'OPAQUE');
  assert.equal(loss.detail.observedBy, 'NodeReadback');
  assert.equal(loss.detail.slotIndex, 0);
});

test('a rebuild whose alpha cutoff drifted is caught to the number', async (t) => {
  const scene = buildTexturedScene(t, { label: 'alpha-cutoff' });
  const rebuilt = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(rebuilt.statusType, 'Rebuilt');

  const tampered = tamperedPath(scene, 'alpha-cutoff.glb');
  writeTamperedPacked(rebuilt.packed.path, tampered, (document) => {
    document.materials[0].alphaCutoff = 0.2;
  });

  const broken = await verifyPackedAsset({
    sourceGlbPath: scene.sourcePath,
    packedGlbPath: tampered,
    bindingTable: scene.table,
    workDirectory: scene.outputDirectory('verify-drift'),
  });

  assert.equal(broken.statusType, 'Failed');
  assert.equal(broken.code, REBUILD_CODES.alphaSemanticsLost);
  const loss = broken.semanticLossReport.entries.find((entry) => entry.code === REBUILD_CODES.alphaSemanticsLost);
  assert.equal(loss.detail.detailType, 'AlphaCutoffDrifted');
  assert.equal(loss.detail.expectedAlphaCutoff, 0.35);
  assert.equal(loss.detail.observedAlphaCutoff, 0.2);
});

test('an embedded image whose bytes were replaced is caught by the readback digest', async (t) => {
  const scene = buildTexturedScene(t, { label: 'image-bytes' });
  const rebuilt = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(rebuilt.statusType, 'Rebuilt');

  const parsed = parseGlb(new Uint8Array(readFileSync(rebuilt.packed.path)));
  const imageView = parsed.document.bufferViews[parsed.document.images[0].bufferView];
  const binary = new Uint8Array(parsed.binary);
  const target = imageView.byteOffset + Math.floor(imageView.byteLength / 2);
  binary[target] = binary[target] ^ 0xff;
  const tampered = tamperedPath(scene, 'image-bytes.glb');
  writeFileSync(tampered, encodeGlb(parsed.document, binary));

  const broken = await verifyPackedAsset({
    sourceGlbPath: scene.sourcePath,
    packedGlbPath: tampered,
    bindingTable: scene.table,
    workDirectory: scene.outputDirectory('verify-image'),
  });

  assert.equal(broken.statusType, 'Failed');
  assert.equal(broken.code, REBUILD_CODES.textureDigestMismatch);
  const loss = broken.semanticLossReport.entries.find((entry) => entry.code === REBUILD_CODES.textureDigestMismatch);
  assert.equal(loss.detail.channelType, 'BaseColor');
  assert.equal(loss.detail.declaredContentDigest, scene.table.slots[0].textures.BaseColor.contentDigest);
  assert.notEqual(loss.detail.observedContentDigest, loss.detail.declaredContentDigest);
  assert.equal(loss.detail.observedBy, 'NodeReadback');
});

test('a rebuild whose geometry was altered is caught by the decoded comparison', async (t) => {
  const scene = buildTexturedScene(t, { label: 'geometry' });
  const rebuilt = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(rebuilt.statusType, 'Rebuilt');

  const parsed = parseGlb(new Uint8Array(readFileSync(rebuilt.packed.path)));
  const binary = new Uint8Array(parsed.binary);
  const positionView = parsed.document.bufferViews[parsed.document.accessors[0].bufferView];
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  view.setFloat32(positionView.byteOffset + 16, view.getFloat32(positionView.byteOffset + 16, true) + 0.25, true);
  const tampered = tamperedPath(scene, 'geometry.glb');
  writeFileSync(tampered, encodeGlb(parsed.document, binary));

  const broken = await verifyPackedAsset({
    sourceGlbPath: scene.sourcePath,
    packedGlbPath: tampered,
    bindingTable: scene.table,
    workDirectory: scene.outputDirectory('verify-geometry'),
  });

  assert.equal(broken.statusType, 'Failed');
  assert.ok(broken.semanticLossReport.blockingCodes.includes(REBUILD_CODES.geometryNotEquivalent));
  const loss = broken.semanticLossReport.entries.find((entry) => entry.code === REBUILD_CODES.geometryNotEquivalent);
  assert.ok(loss.detail.differenceCount > 0);
  assert.equal(loss.detail.observedBy, 'NodeReadback');
  assert.ok(loss.detail.differences.some((entry) => entry.code === 'VertexPositionMismatch'));
});
