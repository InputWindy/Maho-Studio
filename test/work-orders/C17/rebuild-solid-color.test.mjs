// Work order C17 — positive case 2: a legitimate solid colour asset.
//
// The point of this file is not only that a colour-only material rebuilds. It is
// that nothing along the way invents a missing texture: the result carries no
// image, no texture reference, no `MissingUvChannel` and no "the base colour
// texture was absent so here is a default" anywhere in its structure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { detectBlenderBinary } from '../../../plugins/blender/session/index.mjs';
import {
  REBUILD_CODES,
  parseGlb,
  rebuildMaterialBindings,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import { buildSolidScene, codesOf } from './support.mjs';

const detection = detectBlenderBinary();

test('a solid colour asset rebuilds and is read back without inventing a texture', async (t) => {
  const scene = buildSolidScene(t);
  const result = await rebuildMaterialBindings({
    sourceGlbPath: scene.sourcePath,
    bindingTable: scene.table,
    outputDirectory: scene.outputDirectory(),
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  assert.deepEqual(codesOf(result.semanticLossReport), [REBUILD_CODES.blenderReadbackSkipped]);
  assert.equal(result.semanticLossReport.counts.error, 0);
  assert.deepEqual(result.diagnostics, []);

  const serialized = JSON.stringify({
    diagnostics: result.diagnostics,
    losses: result.semanticLossReport.entries.map((entry) => entry.code),
  });
  for (const code of [
    REBUILD_CODES.missingUvChannel,
    REBUILD_CODES.textureUnavailable,
    REBUILD_CODES.textureDigestMismatch,
    REBUILD_CODES.textureFormatUnsupported,
    REBUILD_CODES.textureChannelLost,
  ]) {
    assert.equal(serialized.includes(code), false, `a solid colour material must not report ${code}`);
  }

  assert.equal(result.packed.images.length, 0);
  assert.equal(result.sourceTable[0].channels.length, 0);
  assert.equal(result.sourceTable[0].modeType, 'SolidColor');
  assert.deepEqual(result.sourceTable[0].solidColorFactor, [0.55, 0.42, 0.31, 1]);
  assert.equal(result.sourceTable[0].roughness, 0.62);
  assert.equal(result.sourceTable[0].metallic, 0.08);
  assert.equal(result.verification.slots[0].observedChannels.length, 0);

  const document = parseGlb(new Uint8Array(readFileSync(result.packed.path))).document;
  assert.equal(document.images, undefined);
  assert.equal(document.textures, undefined);
  assert.equal(document.materials[0].pbrMetallicRoughness.baseColorTexture, undefined);
  assert.equal(document.materials[0].normalTexture, undefined);
  assert.deepEqual(document.materials[0].pbrMetallicRoughness.baseColorFactor, [0.55, 0.42, 0.31, 1]);
  assert.equal(document.materials[0].pbrMetallicRoughness.metallicFactor, 0.08);
  assert.equal(document.materials[0].pbrMetallicRoughness.roughnessFactor, 0.62);
  assert.equal(document.materials[0].alphaMode, 'OPAQUE');
  assert.equal(document.materials[0].doubleSided, false);

  assert.equal(result.verification.geometry.geometryEquivalent, true);
  assert.equal(result.source.unchanged, true);
});

if (detection.statusType === 'Found') {
  test('real: Blender reads the solid colour back with the same factors and no texture node', async (t) => {
    const scene = buildSolidScene(t);
    const result = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
      readback: { blenderPath: detection.binaryPath, timeoutMs: 300000 },
    });

    assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
    assert.deepEqual(result.semanticLossReport.entries, []);
    assert.equal(result.processes.length, 3);
    assert.deepEqual(result.processes.map((entry) => entry.roleType), ['NodeReadback', 'Package', 'Readback']);

    const material = result.verification.blenderReadback.report.materials[0];
    assert.equal(material.materialName, 'MatStone');
    assert.deepEqual(material.textures, [], 'a solid colour material has no texture node at all');
    assert.equal(material.normalMap, null);
    assert.equal(material.alphaModeType, 'Opaque');
    assert.equal(material.doubleSided, false);
    assert.equal(material.baseColor.linked, false);
    assert.equal(material.baseColor.factorBasis, 'SocketDefault');
    for (const [index, expected] of [0.55, 0.42, 0.31].entries()) {
      assert.ok(Math.abs(material.baseColor.factor[index] - expected) < 1e-4, `base colour ${index} drifted`);
    }
    assert.ok(Math.abs(material.principledFactors.roughness - 0.62) < 1e-4);
    assert.ok(Math.abs(material.principledFactors.metallic - 0.08) < 1e-4);
    assert.deepEqual(result.sourceTable[0].blender.baseColorFactor.slice(0, 3).length, 3);
  });
} else {
  test('real: without Blender the solid colour rebuild reports the missing evidence, not a missing texture', async (t) => {
    assert.equal(detection.statusType, 'Missing');
    const scene = buildSolidScene(t);
    const result = await rebuildMaterialBindings({
      sourceGlbPath: scene.sourcePath,
      bindingTable: scene.table,
      outputDirectory: scene.outputDirectory(),
    });
    assert.equal(result.statusType, 'Rebuilt');
    assert.equal(result.verification.blenderReadback, null);
    assert.deepEqual(codesOf(result.semanticLossReport), [REBUILD_CODES.blenderReadbackSkipped]);
    assert.equal(result.semanticLossReport.counts.error, 0);
  });
}
