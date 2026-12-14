// Work order C17 鈥?positive case 3: the C16 asset catalog feeds this table.
//
// The two plugins stay strangers at compile time. This file is the wiring: it
// imports the C16 catalog, takes the asset identity and the per dependency
// content digests out of the catalog *result*, writes them into a C17 binding
// table, and then hands the C16 repository object to C17 as the texture port 鈥?// because a C16 endpoint already exposes exactly `endpointId` + `readFile`.
//
// Nothing in `plugins/asset-compiler/bindings/` imports `plugins/asset-library/`
// or `plugins/blender/`; the last test in this file asserts that from the source.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { buildAssetCatalog, createLocalFileRepository } from '../../../plugins/asset-library/catalog/index.mjs';
import {
  REBUILD_CODES,
  rebuildMaterialBindings,
  validateBindingTable,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import {
  buildGlb,
  digestOf,
  gridMesh,
  makeTexture,
  temporaryDirectory,
  writeFileUnder,
} from './fixtures.mjs';
import { codesOf } from './support.mjs';

const PLUGIN_ROOT = ['plugins', 'asset-compiler', 'bindings'];
const REPOSITORY_ROOT = join(import.meta.dirname, '..', '..', '..');

/** One complete, licensed, dependency-complete asset as C16 defines it. */
function writeWoodBank(root, textures) {
  const sources = {
    BaseColor: { relativePath: 'textures/albedo.png', roleType: 'Albedo', bytes: textures.albedo, colorSpaceType: 'sRGB' },
    Normal: { relativePath: 'textures/normal.png', roleType: 'Normal', bytes: textures.normal, colorSpaceType: 'NonColor' },
  };
  writeFileUnder(root, 'props/wood/wood.glb', buildGlb({ ...gridMesh(2, 2), indexWidth: 2, materialNames: ['MatWood'] }));
  for (const entry of Object.values(sources)) writeFileUnder(root, `props/wood/${entry.relativePath}`, entry.bytes);
  writeFileUnder(
    root,
    'props/wood/wood.asset.json',
    `${JSON.stringify(
      {
        descriptorVersion: 1,
        assetName: 'wood',
        primaryPath: 'wood.glb',
        formatType: 'glb',
        tags: ['prop', 'wood'],
        dependencies: Object.values(sources).map((entry) => ({ relativePath: entry.relativePath, roleType: entry.roleType })),
        license: { recordPath: 'license.json' },
      },
      null,
      2,
    )}\n`,
  );
  writeFileUnder(
    root,
    'props/wood/license.json',
    `${JSON.stringify({ licenseId: 'studio-demo', grantedUses: ['InternalReview'] }, null, 2)}\n`,
  );
  return sources;
}

function tableFromCatalog(entry, sources) {
  const bindingFor = (channelType, colorSpaceType) => {
    const roleType = sources[channelType].roleType;
    const binding = entry.dependencyBindings.find((candidate) => candidate.roleType === roleType);
    assert.ok(binding, `the catalog did not record a ${roleType} dependency`);
    assert.equal(binding.resolutionType, 'Read');
    return {
      assetId: entry.assetId,
      contentDigest: binding.contentDigest,
      sourceOrigin: { endpointId: entry.origins[0].endpointId, relativePath: binding.relativePath },
      colorSpaceType,
      uvChannel: 0,
      sampler: { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
      displayName: binding.relativePath.split('/').pop(),
    };
  };
  return {
    tableVersion: 1,
    assetId: entry.assetId,
    sourceAsset: {
      endpointId: entry.origins[0].endpointId,
      relativePath: entry.origins[0].relativePath,
      contentDigest: entry.contentDigest,
    },
    slots: [
      {
        slotIndex: 0,
        materialName: 'MatWood',
        modeType: 'Textured',
        alphaModeType: 'Opaque',
        doubleSided: false,
        textures: {
          BaseColor: bindingFor('BaseColor', 'sRGB'),
          Normal: bindingFor('Normal', 'NonColor'),
        },
      },
    ],
  };
}

test('the catalog identity and its dependency digests drive the rebuild', async (t) => {
  const workspace = temporaryDirectory(t, 'catalog-interop');
  const bankRoot = join(workspace, 'bank');
  const textures = { albedo: makeTexture(1), normal: makeTexture(2) };
  const sources = writeWoodBank(bankRoot, textures);

  const repository = createLocalFileRepository({ endpointId: 'bank', rootDir: bankRoot });
  assert.equal(repository.statusType, 'Ok', JSON.stringify(repository.diagnostics ?? []));
  const catalog = await buildAssetCatalog([repository.value]);
  assert.equal(catalog.statusType, 'Ok', JSON.stringify(catalog.diagnostics ?? []));
  assert.equal(catalog.value.assets.length, 1);

  const entry = catalog.value.assets[0];
  assert.equal(entry.usabilityType, 'Ready');
  assert.equal(entry.dependencyStatusType, 'Complete');
  assert.match(entry.assetId, /^asset:/);

  const table = tableFromCatalog(entry, sources);
  // The table is a fresh, explicit decision derived from the catalog; the
  // validator accepts it without any name matching taking place.
  const validated = validateBindingTable(table);
  assert.equal(validated.statusType, 'Ok', JSON.stringify(validated.diagnostics));

  const outputDirectory = join(workspace, 'out');
  const result = await rebuildMaterialBindings({
    sourceGlbPath: join(bankRoot, 'props', 'wood', 'wood.glb'),
    bindingTable: table,
    outputDirectory,
    // The C16 endpoint is the port. No adapter was written.
    texturePort: repository.value,
  });

  assert.equal(result.statusType, 'Rebuilt', JSON.stringify(result.semanticLossReport.entries));
  assert.equal(result.semanticLossReport.counts.error, 0);
  assert.deepEqual(codesOf(result.semanticLossReport), [REBUILD_CODES.blenderReadbackSkipped]);

  // The digests C17 embedded are the digests C16 computed, channel by channel.
  const [row] = result.sourceTable;
  assert.equal(row.channels.length, 2);
  for (const channel of row.channels) {
    const roleType = sources[channel.channelType].roleType;
    const catalogBinding = entry.dependencyBindings.find((candidate) => candidate.roleType === roleType);
    assert.equal(channel.declaredContentDigest, catalogBinding.contentDigest);
    assert.equal(channel.embeddedContentDigest, catalogBinding.contentDigest);
    assert.equal(channel.endpointId, entry.origins[0].endpointId);
    assert.equal(channel.relativePath, catalogBinding.relativePath);
    assert.equal(channel.assetId, entry.assetId);
    assert.equal(channel.digestVerified, true);
  }

  // The asset identity travelled with the table and is part of its digest.
  assert.equal(result.bindingTable.assetId, entry.assetId);
  assert.equal(result.bindingTable.sourceAsset.contentDigest, entry.contentDigest);
  assert.equal(result.bindingTableDigest, validated.digest);

  // The independent readback read the same bytes out of the rebuilt container.
  const reportImages = result.verification.nodeReadback.report.packed.images;
  assert.deepEqual(
    reportImages.map((image) => image.contentDigest).sort(),
    [digestOf(textures.albedo), digestOf(textures.normal)].sort(),
  );

  // Nothing was written into the bank.
  assert.deepEqual(readdirSync(join(bankRoot, 'props', 'wood')).sort(), [
    'license.json',
    'textures',
    'wood.asset.json',
    'wood.glb',
  ]);
});

test('a texture that the catalog recorded but that changed on disk is refused', async (t) => {
  const workspace = temporaryDirectory(t, 'catalog-stale');
  const bankRoot = join(workspace, 'bank');
  const textures = { albedo: makeTexture(1), normal: makeTexture(2) };
  const sources = writeWoodBank(bankRoot, textures);

  const repository = createLocalFileRepository({ endpointId: 'bank', rootDir: bankRoot }).value;
  const catalog = await buildAssetCatalog([repository]);
  const entry = catalog.value.assets[0];
  const table = tableFromCatalog(entry, sources);

  // Replace the albedo *after* the catalog was built: the declaration still holds
  // the old digest, so the rebuild must refuse rather than embed new bytes.
  writeFileUnder(bankRoot, 'props/wood/textures/albedo.png', makeTexture(9));

  const result = await rebuildMaterialBindings({
    sourceGlbPath: join(bankRoot, 'props', 'wood', 'wood.glb'),
    bindingTable: table,
    outputDirectory: join(workspace, 'out'),
    texturePort: repository,
  });

  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.code, REBUILD_CODES.textureDigestMismatch);
  assert.equal(result.packed, null);
  const [loss] = result.semanticLossReport.entries;
  assert.equal(loss.code, REBUILD_CODES.textureDigestMismatch);
  assert.equal(loss.detail.channelType, 'BaseColor');
  assert.notEqual(loss.detail.declaredContentDigest, loss.detail.actualContentDigest);
});

test('the plugin reaches no other plugin and no host layer', () => {
  // This restates `scripts/check.mjs`'s `layer.cross-plugin` inside the suite, so
  // a boundary violation fails a test as well as the delivery gate.
  const directory = join(REPOSITORY_ROOT, ...PLUGIN_ROOT);
  const files = readdirSync(directory, { recursive: true })
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => join(directory, name));
  assert.ok(files.length >= 6);

  const forbidden = ['plugins/asset-library', 'plugins/blender', 'src/runtime/', 'src/registry/', 'src/coordination/', 'src/evidence/', 'environment/', 'tools/', 'engine/'];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
      const specifier = match[1];
      assert.equal(specifier.startsWith('node:') || specifier.startsWith('.') || specifier === '../../../sdk/index.mjs', true, `${file} imports ${specifier}`);
      for (const prefix of forbidden) {
        assert.equal(specifier.includes(prefix), false, `${file} reaches into ${prefix}`);
      }
    }
    assert.equal(/\brequire\s*\(/.test(source), false, `${file} uses require()`);
  }
  // Every module names the SDK by its path rather than through a package export.
  assert.ok(files.some((file) => file.endsWith('binding_schema.mjs')));
});
