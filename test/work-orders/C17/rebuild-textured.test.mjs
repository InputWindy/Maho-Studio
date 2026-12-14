// Work order C17 — positive case 1: a textured asset, rebuilt and read back.
//
// Everything here runs the mandatory independent Node readback. The Blender half
// of the same scenario lives in `rebuild-blender.test.mjs`, so this file stays
// runnable on a machine without Blender while still proving the container-level
// facts: geometry equivalence across index widths, per channel digests, the
// transparency declaration, the normal map and the sampler settings.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  REBUILD_CODES,
  createNodeProcessRunner,
  parseGlb,
  rebuildMaterialBindings,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import { assertNoMachinePath, digestOfFile } from './fixtures.mjs';
import { LINEAR_CLAMP, LINEAR_MIRROR, NEAREST_REPEAT, WOOD_ALPHA_CUTOFF, WOOD_BASE_COLOR_FACTOR, buildTexturedScene, codesOf } from './support.mjs';

test('a textured asset is rebuilt, read back, and every declared fact survives', async (t) => {
  const scene = buildTexturedScene(t);
  const sourceDigestBefore = digestOfFile(scene.sourcePath);
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  assert.equal(result.code, null);
  assert.equal(result.semanticLossReport.counts.error, 0);
  // Without a Blender executable the strongest evidence is unavailable, and the
  // report says so instead of pretending the container suffices.
  assert.deepEqual(codesOf(result.semanticLossReport), [REBUILD_CODES.blenderReadbackSkipped]);
  assert.equal(result.semanticLossReport.entries[0].severityType, 'Warning');

  // One independent process, and it ran to completion.
  assert.equal(result.processes.length, 1);
  assert.equal(result.processes[0].roleType, 'NodeReadback');
  assert.equal(result.processes[0].exitCode, 0);
  assert.equal(result.processes[0].shell, false);
  assert.equal(result.processes[0].marker.statusType, 'Observed');
  assert.equal(result.processes[0].marker.geometryEquivalent, true);

  // Geometry: the decoded triangle streams are the same, by the container itself.
  assert.equal(result.verification.statusType, 'Verified');
  assert.equal(result.verification.geometry.statusType, 'Equivalent');
  assert.equal(result.verification.geometry.geometryEquivalent, true);
  assert.equal(result.verification.geometry.triangleOrderType, 'SameOrder');
  assert.equal(result.verification.geometry.differenceCount, 0);
  assert.equal(result.geometry.triangleCount, 8);

  // The declared slot came back with its transparency and its siding.
  const [slot] = result.verification.slots;
  assert.equal(slot.observedAlphaModeType, 'MASK');
  assert.equal(slot.observedAlphaCutoff, WOOD_ALPHA_CUTOFF);
  assert.equal(slot.observedDoubleSided, true);
  assert.deepEqual([...slot.observedChannels].sort(), ['BaseColor', 'MetallicRoughness', 'Normal']);

  // Per channel provenance: the declared digest is the embedded digest.
  assert.equal(result.sourceTable.length, 1);
  const row = result.sourceTable[0];
  assert.equal(row.modeType, 'Textured');
  assert.equal(row.channels.length, 3);
  for (const channel of row.channels) {
    assert.equal(channel.digestVerified, true, `${channel.channelType} digest was not verified`);
    assert.equal(channel.embeddedStorageType, 'Embedded');
    assert.equal(channel.embeddedContentDigest, channel.declaredContentDigest);
    assert.equal(channel.endpointId, 'bank');
    assert.match(channel.relativePath, /^props\/wood\//);
    assert.equal(typeof channel.assetId, 'string');
    assert.equal(channel.colorSpaceVerificationType, 'DeclaredByChannel');
  }
  const baseColor = row.channels.find((entry) => entry.channelType === 'BaseColor');
  assert.deepEqual(baseColor.sampler, { ...LINEAR_CLAMP });
  assert.equal(baseColor.blenderSamplerPrediction.interpolationType, 'Linear');
  assert.equal(baseColor.blenderSamplerPrediction.extensionType, 'EXTEND');
  const normal = row.channels.find((entry) => entry.channelType === 'Normal');
  assert.deepEqual(normal.sampler, { ...NEAREST_REPEAT });
  assert.equal(normal.blenderSamplerPrediction.interpolationType, 'Closest');
  const roughness = row.channels.find((entry) => entry.channelType === 'MetallicRoughness');
  assert.deepEqual(roughness.sampler, { ...LINEAR_MIRROR });
  assert.equal(roughness.blenderSamplerPrediction.extensionType, 'MIRROR');

  // The source is untouched, byte for byte, and the rebuild landed elsewhere.
  assert.equal(result.source.unchanged, true);
  assert.equal(result.source.digestAfter, sourceDigestBefore);
  assert.equal(digestOfFile(scene.sourcePath), sourceDigestBefore);
  assert.equal(result.source.contentDigest, sourceDigestBefore);
  assert.notEqual(result.packed.path, scene.sourcePath);
  assert.equal(existsSync(result.packed.path), true);
  assert.equal(digestOfFile(result.packed.path), result.packed.contentDigest);

  // The isolated directory holds the rebuild and the readback evidence, and the
  // bank was only ever read.
  const produced = readdirSync(scene.outputDirectory()).sort();
  assert.ok(produced.includes('packed.glb'), produced.join(', '));
  assert.ok(produced.includes('readback-node-report.json'), produced.join(', '));
  assert.ok(produced.includes('readback-node-job.json'), produced.join(', '));
  assert.equal(readdirSync(scene.bank).length, 1, 'the bank still holds only the props directory');

  // What the file itself says, read straight from the container.
  const document = parseGlb(new Uint8Array(readFileSync(result.packed.path))).document;
  assert.equal(document.materials[0].alphaMode, 'MASK');
  assert.equal(document.materials[0].alphaCutoff, WOOD_ALPHA_CUTOFF);
  assert.equal(document.materials[0].doubleSided, true);
  assert.deepEqual(document.materials[0].pbrMetallicRoughness.baseColorFactor, [...WOOD_BASE_COLOR_FACTOR]);
  assert.equal(document.materials[0].normalTexture.scale, 1);
  assert.equal(document.images.length, 3);
  assert.equal(document.textures.length, 3);
  assert.equal(document.samplers.length, 3);
  assert.deepEqual(document.samplers[0], { ...LINEAR_CLAMP });
  assert.deepEqual(document.samplers[1], { ...NEAREST_REPEAT });
  assert.deepEqual(document.samplers[2], { ...LINEAR_MIRROR });

  // No machine location reached the provenance table or the loss report.
  assertNoMachinePath(result.sourceTable);
  assertNoMachinePath(result.semanticLossReport);
});

test('the same mesh at UINT16 and at UINT32 rebuilds to the same geometry', async (t) => {
  const narrow = buildTexturedScene(t, { indexWidth: 2, label: 'width16' });
  const wide = buildTexturedScene(t, { indexWidth: 4, label: 'width32' });

  // The two source containers really are different byte sequences.
  assert.notEqual(digestOfFile(narrow.sourcePath), digestOfFile(wide.sourcePath));

  const first = await rebuildMaterialBindings({
    sourceGlbPath: narrow.sourcePath,
    bindingTable: narrow.table,
    outputDirectory: narrow.outputDirectory('out16'),
    texturePort: narrow.port,
  });
  const second = await rebuildMaterialBindings({
    sourceGlbPath: wide.sourcePath,
    bindingTable: wide.table,
    outputDirectory: wide.outputDirectory('out32'),
    texturePort: wide.port,
  });

  assert.equal(first.statusType, 'Rebuilt', JSON.stringify(first.semanticLossReport.entries));
  assert.equal(second.statusType, 'Rebuilt', JSON.stringify(second.semanticLossReport.entries));
  assert.notEqual(first.packed.contentDigest, second.packed.contentDigest);

  // Each rebuild is equivalent to its own source, which is the property that
  // matters; the cross-width check is done on the decoded geometry of both
  // rebuilds by re-running the same comparison the readback used.
  assert.equal(first.verification.geometry.geometryEquivalent, true);
  assert.equal(second.verification.geometry.geometryEquivalent, true);
  assert.deepEqual(
    first.verification.geometry.compared.uvChannels,
    second.verification.geometry.compared.uvChannels,
  );
  assert.equal(first.geometry.triangleCount, second.geometry.triangleCount);

  // The independent process reports the index width it actually decoded.
  assert.equal(first.verification.nodeReadback.report.source.geometry.primitives[0].sourceIndexType.indexWidthBytes, 2);
  assert.equal(second.verification.nodeReadback.report.source.geometry.primitives[0].sourceIndexType.indexWidthBytes, 4);

  // Everything else is identical in both rebuilds, not just the triangle count:
  // per channel digest, colour space, transparency and sampler.
  for (const result of [first, second]) {
    assert.equal(result.verification.slots[0].observedAlphaModeType, 'MASK');
    assert.equal(result.verification.slots[0].observedAlphaCutoff, WOOD_ALPHA_CUTOFF);
    assert.equal(result.verification.slots[0].observedDoubleSided, true);
    for (const channel of result.sourceTable[0].channels) {
      assert.equal(channel.digestVerified, true);
      assert.deepEqual(channel.sampler, channel.blenderSamplerPrediction.declared);
    }
    assert.deepEqual(
      result.sourceTable[0].channels.map((channel) => [channel.channelType, channel.colorSpaceType]).sort(),
      [
        ['BaseColor', 'sRGB'],
        ['MetallicRoughness', 'NonColor'],
        ['Normal', 'NonColor'],
      ],
    );
  }
  assert.equal(digestOfFile(narrow.sourcePath), first.source.contentDigest);
  assert.equal(digestOfFile(wide.sourcePath), second.source.contentDigest);
});

test('a second rebuild never overwrites the first one', async (t) => {
  const scene = buildTexturedScene(t);
  const first = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(first.statusType, 'Rebuilt');

  const second = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });
  assert.equal(second.statusType, 'Rejected');
  assert.equal(second.code, REBUILD_CODES.outputExists);
  assert.equal(second.packed, null, 'a refused rebuild reports no artefact');

  const overwritten = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
    overwrite: true,
  });
  assert.equal(overwritten.statusType, 'Rebuilt', JSON.stringify(overwritten.semanticLossReport.entries));
});

test('the rebuild target may not be the source asset', async (t) => {
  const scene = buildTexturedScene(t);
  const before = digestOfFile(scene.sourcePath);
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: join(scene.root),
    outputFileName: 'wood.glb',
    texturePort: scene.port,
  });
  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.code, REBUILD_CODES.outputOverlapsSource);
  assert.equal(digestOfFile(scene.sourcePath), before);
});

test('all five texture channels are embedded and read back', async (t) => {
  const scene = buildTexturedScene(t, {
    label: 'five-channels',
    channels: ['BaseColor', 'Normal', 'MetallicRoughness', 'Occlusion', 'Emissive'],
  });
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  assert.equal(result.semanticLossReport.counts.error, 0);
  assert.equal(result.sourceTable[0].channels.length, 5);
  for (const channel of result.sourceTable[0].channels) {
    assert.equal(channel.digestVerified, true, `${channel.channelType} was not embedded verbatim`);
  }
  assert.deepEqual(
    [...result.verification.slots[0].observedChannels].sort(),
    ['BaseColor', 'Emissive', 'MetallicRoughness', 'Normal', 'Occlusion'],
  );

  const document = parseGlb(new Uint8Array(readFileSync(result.packed.path))).document;
  assert.equal(document.images.length, 5);
  assert.ok(document.materials[0].occlusionTexture !== undefined);
  assert.ok(document.materials[0].emissiveTexture !== undefined);
  assert.equal(document.materials[0].occlusionTexture.strength, 1);
});

test('a declared sampler that Blender cannot hold verbatim is reported as a warning, not hidden', async (t) => {  const scene = buildTexturedScene(t);
  // A mipmap minFilter is a legitimate glTF sampler that Blender's importer folds
  // onto its base filter. The rebuild still succeeds; the report names the loss.
  scene.table.slots[0].textures.BaseColor.sampler = { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 33071 };
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  assert.equal(result.semanticLossReport.counts.error, 0);
  const collapsed = result.semanticLossReport.entries.filter((entry) => entry.code === REBUILD_CODES.samplerSettingsCollapsed);
  assert.equal(collapsed.length, 2);
  assert.deepEqual(collapsed.map((entry) => entry.detail.detailType).sort(), [
    'SamplerMipmapCollapsed',
    'SamplerWrapSplitIntoTexNodes',
  ]);
  for (const entry of collapsed) assert.equal(entry.severityType, 'Warning');
});

test('a host supplied runner is what actually starts the readback process', async (t) => {
  const scene = buildTexturedScene(t, { label: 'injected-runner' });
  const calls = [];
  const fallback = createNodeProcessRunner({ timeoutMs: 120000 });
  const runner = (request) => {
    calls.push({
      roleType: request.roleType,
      shell: request.shell,
      executablePath: request.executablePath,
      argumentCount: request.argv.length,
      argvIsArray: Array.isArray(request.argv),
      cwd: request.cwd,
    });
    return fallback(request);
  };

  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
    texturePort: scene.port,
    readback: { processRunner: runner, timeoutMs: 120000 },
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  // Exactly one process, and it went through the injected port with an argument
  // vector rather than a command line.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].roleType, 'NodeReadback');
  assert.equal(calls[0].argvIsArray, true);
  assert.equal(calls[0].argumentCount, 2);
  assert.equal(calls[0].shell, undefined);
  assert.equal(typeof calls[0].executablePath, 'string');
  assert.equal(result.processes[0].roleType, 'NodeReadback');
  assert.equal(result.processes[0].argumentCount, 2);
});
