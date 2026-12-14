// Work order C17 — positive case 1, the half that requires a real Blender.
//
// The executable is discovered from the environment at run time by C11's
// `detectBlenderBinary`, which this suite *injects* into the plugin. The plugin
// never looks for a tool itself: whether a Blender exists on this machine is a
// property of the environment, not of the compiler.
//
//   MAHO_BLENDER_BIN / MAHO_BLENDER_DIR / MAHO_PROBE_EXTRA_PATHS / PATH
//
// When no Blender is reachable the suite still asserts something true — the
// rebuild reports the strongest evidence as unavailable and says so — because a
// file that silently stops asserting is worse than one that fails.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import test from 'node:test';

import { detectBlenderBinary } from '../../../plugins/blender/session/index.mjs';
import {
  REBUILD_CODES,
  rebuildMaterialBindings,
  verifyPackedAsset,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import { digestOfFile } from './fixtures.mjs';
import { WOOD_ALPHA_CUTOFF, WOOD_BASE_COLOR_FACTOR, buildTexturedScene, codesOf } from './support.mjs';

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;

  test('real: a textured asset is rebuilt, packed into a .blend and read back out of that file', async (t) => {
    const scene = buildTexturedScene(t, { label: 'blender textured' });
    const sourceDigestBefore = digestOfFile(scene.sourcePath);
    const result = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
      texturePort: scene.port,
      readback: { blenderPath, timeoutMs: 300000 },
    });

    assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries, null, 2));
    assert.equal(result.semanticLossReport.statusType, 'Clean');
    assert.deepEqual(result.semanticLossReport.entries, []);
    assert.equal(result.verification.statusType, 'Verified');

    // Three processes: the Node readback, the Blender import that saves the
    // project, and the Blender readback that opens the saved project.
    assert.equal(result.processes.length, 3, JSON.stringify(result.processes.map((entry) => entry.roleType)));
    assert.deepEqual(result.processes.map((entry) => entry.roleType), ['NodeReadback', 'Package', 'Readback']);
    for (const process of result.processes) {
      assert.equal(process.exitCode, 0, `${process.roleType} exited ${process.exitCode}: ${process.stderrTail}`);
      assert.equal(process.shell, false);
    }
    assert.equal(result.processes[1].marker.statusType, 'Packaged');
    assert.equal(result.processes[2].marker.statusType, 'Read');
    assert.equal(result.processes[2].marker.sourceType, 'Blend');

    // The packaged project is a real file, and the readback read it.
    const blenderReadback = result.verification.blenderReadback;
    assert.equal(existsSync(blenderReadback.projectPath), true);
    assert.ok(statSync(blenderReadback.projectPath).size > 0);
    assert.equal(blenderReadback.report.sourceType, 'Blend');
    assert.equal(blenderReadback.report.fileByteLength, statSync(blenderReadback.projectPath).size);
    assert.equal(blenderReadback.report.fileByteLength, result.processes[1].marker.projectByteLength);
    assert.match(blenderReadback.report.blender.versionString, /^4\.\d+\.\d+/);
    assert.deepEqual(blenderReadback.report.blender.versionTuple.slice(0, 2), [4, 5]);

    // Blender's own view of the material.
    const report = blenderReadback.report;
    assert.equal(report.materials.length, 1);
    const material = report.materials[0];
    assert.equal(material.materialName, 'MatWood');
    assert.equal(material.doubleSided, true);
    assert.equal(material.alphaModeType, 'Mask');
    assert.ok(
      Math.abs(material.alphaCutoff - WOOD_ALPHA_CUTOFF) < 1e-6,
      `Blender reads the cutoff as ${material.alphaCutoff}`,
    );
    assert.equal(material.alpha.surfaceRenderMethod, 'DITHERED');
    // 4.5 keeps `blend_method` as a legacy field the importer does not write, so
    // the readback records it but never treats it as the answer.
    assert.equal(material.alpha.legacyBlendMethodAuthoritative, false);
    assert.equal(typeof material.alpha.legacyBlendMethod, 'string');
    assert.ok(Math.abs(material.alpha.alphaFactor - WOOD_BASE_COLOR_FACTOR[3]) < 1e-5);
    assert.equal(material.baseColor.factorBasis, 'ColorFactorMixNode');
    for (const [index, expected] of WOOD_BASE_COLOR_FACTOR.slice(0, 3).entries()) {
      assert.ok(Math.abs(material.baseColor.factor[index] - expected) < 1e-4, `base colour ${index} drifted`);
    }

    // The normal map is connected, its strength arrived, and it reads UV0.
    assert.equal(material.normalMap.present, true);
    assert.equal(material.normalMap.colorInputLinked, true);
    assert.ok(Math.abs(material.normalMap.strength - 1) < 1e-6);
    assert.equal(material.normalMap.uvChannel, 0);

    // Per channel: the image bytes Blender holds, the colour space it assigned,
    // the interpolation and the wrap it could keep.
    const byChannel = new Map(material.textures.map((entry) => [entry.channelType, entry]));
    assert.deepEqual([...byChannel.keys()].sort(), ['BaseColor', 'MetallicRoughness', 'Normal']);
    const expectations = {
      BaseColor: { colorspaceName: 'sRGB', colorspaceIsData: false, interpolation: 'Linear', extension: 'EXTEND' },
      Normal: { colorspaceName: 'Non-Color', colorspaceIsData: true, interpolation: 'Closest', extension: 'REPEAT' },
      MetallicRoughness: { colorspaceName: 'Non-Color', colorspaceIsData: true, interpolation: 'Linear', extension: 'MIRROR' },
    };
    for (const [channelType, expected] of Object.entries(expectations)) {
      const observed = byChannel.get(channelType);
      assert.equal(observed.colorspaceName, expected.colorspaceName, `${channelType} colour space`);
      assert.equal(observed.colorspaceIsData, expected.colorspaceIsData, `${channelType} is_data`);
      assert.equal(observed.interpolation, expected.interpolation, `${channelType} interpolation`);
      assert.equal(observed.extension, expected.extension, `${channelType} extension`);
      assert.equal(observed.uvChannel, 0, `${channelType} UV channel`);
      assert.equal(observed.packed, true, `${channelType} is packed inside the project`);
    }
    const row = result.sourceTable[0];
    for (const channel of row.channels) {
      const declared = scene.table.slots[0].textures[channel.channelType];
      assert.equal(channel.digestVerified, true);
      assert.equal(byChannel.get(channel.channelType).contentSha256, declared.contentDigest);
      assert.equal(channel.blender.digestVerified, true);
      assert.equal(channel.blender.colorSpaceType, channel.colorSpaceType);
    }

    // The mesh arrived with one UV layer and one material slot on one object.
    const meshObject = report.objects.find((entry) => entry.objectType === 'MESH');
    assert.equal(meshObject.materialNames.length, 1);
    assert.equal(meshObject.materialNames[0], 'MatWood');
    assert.deepEqual(meshObject.uvLayerNames, ['UVMap']);
    assert.equal(meshObject.triangleCount, 8);

    // The source is still the source.
    assert.equal(result.source.unchanged, true);
    assert.equal(digestOfFile(scene.sourcePath), sourceDigestBefore);
  });

  test('real: the same rebuilt file can be verified again from disk, without the rebuild', async (t) => {
    const scene = buildTexturedScene(t, { label: 'blender verify' });
    const rebuilt = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
      texturePort: scene.port,
      readback: { blenderPath, timeoutMs: 300000 },
    });
    assert.equal(rebuilt.statusType, 'Rebuilt', JSON.stringify(rebuilt.semanticLossReport.entries));

    const verification = await verifyPackedAsset({
      sourceGlbPath: scene.sourcePath,
      packedGlbPath: rebuilt.packed.path,
      bindingTable: scene.table,
      workDirectory: scene.outputDirectory('verify'),
      readback: { blenderPath, timeoutMs: 300000 },
    });

    assert.equal(verification.statusType, 'Verified', JSON.stringify(verification.semanticLossReport.entries));
    assert.equal(verification.verification.geometry.geometryEquivalent, true);
    assert.equal(verification.processes.length, 3);
    assert.equal(verification.verification.blenderReadback.report.materials[0].alphaModeType, 'Mask');
  });

  test('real: the packaging step can be skipped and Blender reads the GLB directly', async (t) => {
    const scene = buildTexturedScene(t, { label: 'blender direct' });
    const result = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
      texturePort: scene.port,
      readback: { blenderPath, writeBlenderProject: false, timeoutMs: 300000 },
    });

    assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
    assert.deepEqual(result.processes.map((entry) => entry.roleType), ['NodeReadback', 'Readback']);
    assert.equal(result.verification.blenderReadback.projectPath, null);
    assert.equal(result.verification.blenderReadback.sourceType, 'Gltf');
    assert.equal(result.verification.blenderReadback.report.sourceType, 'Gltf');
    // The evidence is the same either way: the readback re-reads the container.
    const material = result.verification.blenderReadback.report.materials[0];
    assert.equal(material.alphaModeType, 'Mask');
    assert.ok(Math.abs(material.alphaCutoff - WOOD_ALPHA_CUTOFF) < 1e-6);
    for (const channel of result.sourceTable[0].channels) {
      assert.equal(channel.blender.digestVerified, true);
    }
  });
} else {
  test('real: with no reachable Blender the rebuild still proves the container and says what is missing', async (t) => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.equal(detection.searchedSourceTypes.includes('PathEnvironment'), true, 'PATH is always searched and reported');

    const scene = buildTexturedScene(t, { label: 'blender missing' });
    const result = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
      texturePort: scene.port,
    });

    assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
    assert.equal(result.processes.length, 1);
    assert.equal(result.processes[0].roleType, 'NodeReadback');
    assert.equal(result.verification.blenderReadback, null);
    assert.deepEqual(codesOf(result.semanticLossReport), [REBUILD_CODES.blenderReadbackSkipped]);
    assert.equal(result.semanticLossReport.entries[0].severityType, 'Warning');
    assert.equal(result.verification.statusType, 'Verified');
    assert.equal(result.verification.geometry.geometryEquivalent, true);
  });
}
