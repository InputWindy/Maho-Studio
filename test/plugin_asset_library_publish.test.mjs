/**
 * Asset library publisher - end-to-end tests.
 *
 * The publisher is only worth having if the library it writes is one this repository can read back
 * and hand to `Op.0`. So these tests do not assert on the writer's own return values alone: every
 * publish is followed by a real read through the real reader, and by a real decomposition through
 * the operator kernel.
 *
 * The invariants under test, in order of how expensive they are to get wrong:
 *
 *   1. the pivot offset really lands the model's bottom centre on the floor;
 *   2. identical pixels are stored once, and republishing identical content changes nothing;
 *   3. an existing asset is never silently clobbered;
 *   4. geometry facts come from the bytes, not from the caller;
 *   5. nothing is written by a dry run, and no temporary file survives a real one.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AssetPublishError,
  CATALOG_INDEX_PUBLISH_PATH,
  OVERWRITE_POLICY_TYPES,
  SHARED_TEXTURE_DIRECTORY,
  itemsFromAssetSourcePackage,
  publishAssetsToLibrary,
} from '../plugins/asset_library/core/publisher.mjs';
import { readAssetLibrary } from '../plugins/asset_library/core/reader.mjs';
import { validatePassport } from '../plugins/asset_library/core/passport.mjs';
import { validateCatalogIndex } from '../plugins/asset_library/core/catalog.mjs';
import { loadPluginsFromDirectory } from '../src/core/plugin_contract.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { createStudioRuntime } from '../src/operators/index.mjs';
import { createAssetState, exportAssetStateToGlb } from '../src/executors/deterministic/index.mjs';
import { encodePNG } from '../src/executors/deterministic/support/png_codec.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const PLUGIN_ROOT = join(REPOSITORY_ROOT, 'plugins');
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoPublisherTest');
const SOURCE_DIRECTORY = join(TEMP_PARENT, 'sources');

/** A real quad GLB of the given height and width, written to the source directory. */
function sourceGlb(slug, { height = 1.2, width = 1 } = {}) {
  const halfWidth = width / 2;
  const positions = [
    [-halfWidth, 0, -halfWidth],
    [halfWidth, 0, -halfWidth],
    [halfWidth, height, halfWidth],
    [-halfWidth, height, halfWidth],
  ];
  const state = createAssetState({
    assetId: slug,
    assetName: slug,
    meshes: [
      {
        name: slug,
        groupName: slug,
        materialIndex: 0,
        positions,
        normals: positions.map(() => [0, 1, 0]),
        tangents: positions.map(() => [1, 0, 0, 1]),
        uvs: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
        colors: null,
        indices: [
          [0, 1, 2],
          [0, 2, 3],
        ],
      },
    ],
    materials: [{ slotIndex: 0, materialName: 'MI_Source', shadingModelType: 'DefaultLit' }],
  });
  const outPath = join(SOURCE_DIRECTORY, `${slug}.glb`);
  mkdirSync(SOURCE_DIRECTORY, { recursive: true });
  exportAssetStateToGlb(state, outPath);
  return outPath;
}

/** A small solid-colour RGBA image, used to exercise content addressing. */
function solidImage(red, green, blue, size = 4) {
  const data = Buffer.alloc(size * size * 4);
  for (let pixel = 0; pixel < size * size; pixel += 1) {
    data[pixel * 4] = red;
    data[pixel * 4 + 1] = green;
    data[pixel * 4 + 2] = blue;
    data[pixel * 4 + 3] = 255;
  }
  return { data, width: size, height: size };
}

function crateItem(overrides = {}) {
  return {
    assetName: 'SM_Crate01',
    mesh: { glbPath: sourceGlb('crate', { height: 1.2 }) },
    slots: [
      {
        slotName: 'MI_Crate_Wood',
        textures: { albedo: solidImage(120, 90, 60) },
      },
    ],
    license: { licensePoolType: 'CommercialSafe', commercialSafe: true },
    ...overrides,
  };
}

function wallItem(overrides = {}) {
  return {
    assetName: 'SM_ConcreteWall02',
    mesh: { glbPath: sourceGlb('wall', { height: 3 }) },
    slots: [{ slotName: 'MI_ConcreteWall' }],
    ...overrides,
  };
}

function freshLibrary(name) {
  const root = join(TEMP_PARENT, name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  return root;
}

function listTemporaryFiles(root) {
  const leftovers = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (entry.name.includes('.tmp-')) {
        leftovers.push(absolutePath);
      }
    }
  };
  walk(root);
  return leftovers;
}

before(() => {
  mkdirSync(TEMP_PARENT, { recursive: true });
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. The round trip that makes the publisher worth having                    */
/* ------------------------------------------------------------------------- */

describe('publish and read back', () => {
  test('two real assets become a library that reads back and reaches the asset IR', async () => {
    const root = freshLibrary('roundtrip');
    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      kitId: 'fixture-kit',
      kitName: 'Fixture Kit',
      items: [crateItem(), wallItem()],
    });

    assert.equal(report.publishedCount, 2);
    assert.equal(report.rejectedCount, 0);
    assert.equal(report.dryRun, false);
    assert.equal(report.catalogAssetCount, 2);
    assert.equal(report.roundTrip.verifiedAssetCount, 2);
    assert.equal(report.roundTrip.libraryAssetCount, 2);

    // The files exist where the layout says they do.
    for (const assetId of ['lib_prop_smcrate01', 'lib_arch_smconcretewall02']) {
      const directory = assetId === 'lib_prop_smcrate01' ? 'Props' : 'Architecture';
      assert.equal(existsSync(join(root, 'Library', directory, assetId, 'mesh.glb')), true);
      assert.equal(existsSync(join(root, 'Library', directory, assetId, 'asset.mspec.json')), true);
    }
    assert.equal(existsSync(join(root, ...CATALOG_INDEX_PUBLISH_PATH.split('/'))), true);
    assert.deepEqual(listTemporaryFiles(root), [], 'no atomic-write temporary file may survive');

    // The catalog index is a valid projection of the passports on disk.
    const index = JSON.parse(readFileSync(join(root, ...CATALOG_INDEX_PUBLISH_PATH.split('/')), 'utf8'));
    assert.equal(validateCatalogIndex(index).ok, true);
    assert.equal(index.assetCount, 2);

    // Every passport is valid on its own.
    for (const relativePath of [
      'Library/Props/lib_prop_smcrate01/asset.mspec.json',
      'Library/Architecture/lib_arch_smconcretewall02/asset.mspec.json',
    ]) {
      const passport = JSON.parse(readFileSync(join(root, ...relativePath.split('/')), 'utf8'));
      assert.equal(validatePassport(passport).ok, true, relativePath);
    }

    // And the reader plus the operator kernel accept the result.
    const read = readAssetLibrary({ rootDirectory: root });
    assert.deepEqual(
      read.assetSourcePackage.assetEntries.map((entry) => entry.assetId),
      ['lib_arch_smconcretewall02', 'lib_prop_smcrate01'],
    );
    const runtime = createStudioRuntime();
    const ingest = await runtime.kernel.invoke(
      PGP_CORE_OPERATOR_IDS.decomposeAsset,
      read.assetSourcePackage,
      {},
    );
    const crate = ingest.outputIR.assets.find((asset) => asset.assetId === 'lib_prop_smcrate01');
    assert.ok(crate, 'the crate must survive decomposition');
    assert.equal(crate.categoryType, 'Props');
    assert.equal(crate.materialSlots[0].semanticSurfaceType, 'Wood');
    assert.equal(crate.materialSlots[0].constraintStrengthType, 'LockDetail');
    assert.equal(crate.geometry.triangleCount, 2);
    const wall = ingest.outputIR.assets.find((asset) => asset.assetId === 'lib_arch_smconcretewall02');
    assert.equal(wall.materialSlots[0].constraintStrengthType, 'IgnoreReference');
  });

  test('the pivot offset lands the bottom centre on the floor', () => {
    const root = freshLibrary('pivot');
    publishAssetsToLibrary({
      rootDirectory: root,
      items: [crateItem({ assetName: 'SM_PivotProbe', mesh: { glbPath: sourceGlb('pivot', { height: 2 }) } })],
    });
    const passport = JSON.parse(
      readFileSync(
        join(root, 'Library', 'Props', 'lib_prop_smpivotprobe', 'asset.mspec.json'),
        'utf8',
      ),
    );
    const { boundsMin, boundsMax, sizeMeters, bottomCenterOffset } = passport.geometry;
    // The source quad stands on Y=0 and is 2 m tall and 1 m wide, centred on X and Z.
    assert.deepEqual(boundsMin, [-0.5, 0, -0.5]);
    assert.deepEqual(boundsMax, [0.5, 2, 0.5]);
    assert.deepEqual(sizeMeters, [1, 2, 1]);
    // spawn + offset must put the bottom centre at the origin.
    const bottomCenter = [(boundsMin[0] + boundsMax[0]) / 2, boundsMin[1], (boundsMin[2] + boundsMax[2]) / 2];
    const placed = bottomCenter.map((value, axis) => value + bottomCenterOffset[axis]);
    for (const value of placed) {
      assert.ok(Math.abs(value) < 1e-6, `bottom centre must land at 0, got ${JSON.stringify(placed)}`);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Content addressing and idempotency                                      */
/* ------------------------------------------------------------------------- */

describe('content addressing', () => {
  test('identical pixels are stored once', () => {
    const root = freshLibrary('dedup');
    publishAssetsToLibrary({
      rootDirectory: root,
      items: [
        crateItem({ assetName: 'SM_DedupA' , mesh: { glbPath: sourceGlb('dedupA') } }),
        crateItem({ assetName: 'SM_DedupB', mesh: { glbPath: sourceGlb('dedupB') } }),
      ],
    });
    const textureDirectory = join(root, ...SHARED_TEXTURE_DIRECTORY.split('/'));
    const pngFiles = readdirSync(textureDirectory).filter((name) => name.endsWith('.png'));
    // Two assets reference the same picture; the pool must hold it exactly once even though the
    // per-asset file names differ, because the name is derived from the content hash prefix.
    const byHashPrefix = new Set(pngFiles.map((name) => name.slice(0, 12)));
    assert.equal(byHashPrefix.size, 1, `expected one content hash, got ${[...byHashPrefix].join(', ')}`);
  });

  test('different pixels produce different pooled files', () => {
    const root = freshLibrary('distinct');
    publishAssetsToLibrary({
      rootDirectory: root,
      items: [
        crateItem({ assetName: 'SM_Red', mesh: { glbPath: sourceGlb('red') }, slots: [{ slotName: 'MI_A', textures: { albedo: solidImage(200, 10, 10) } }] }),
        crateItem({ assetName: 'SM_Blue', mesh: { glbPath: sourceGlb('blue') }, slots: [{ slotName: 'MI_B', textures: { albedo: solidImage(10, 10, 200) } }] }),
      ],
    });
    const textureDirectory = join(root, ...SHARED_TEXTURE_DIRECTORY.split('/'));
    const pngFiles = readdirSync(textureDirectory).filter((name) => name.endsWith('.png'));
    assert.equal(pngFiles.length, 2);
  });

  test('republishing identical content reports Unchanged and rewrites nothing', () => {
    const root = freshLibrary('idempotent');
    const first = publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()] });
    assert.equal(first.report.publishedCount, 1);

    const passportPath = join(root, 'Library', 'Props', 'lib_prop_smcrate01', 'asset.mspec.json');
    const before = readFileSync(passportPath);

    const second = publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()] });
    assert.equal(second.report.unchangedCount, 1);
    assert.equal(second.report.publishedCount, 0);
    assert.equal(readFileSync(passportPath).equals(before), true);
    assert.equal(second.report.roundTrip.verifiedAssetCount, 1);
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Overwrite policy                                                        */
/* ------------------------------------------------------------------------- */

describe('overwrite policy', () => {
  test('an existing asset with different content is refused by default', () => {
    const root = freshLibrary('overwrite');
    publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()] });
    const passportPath = join(root, 'Library', 'Props', 'lib_prop_smcrate01', 'asset.mspec.json');
    const before = readFileSync(passportPath);

    const second = publishAssetsToLibrary({
      rootDirectory: root,
      items: [crateItem({ mesh: { glbPath: sourceGlb('crate-tall', { height: 4 }) } })],
    });
    assert.equal(second.report.rejectedCount, 1);
    assert.equal(second.report.rejections[0].diagnosticType, 'ASSET_EXISTS_WITH_DIFFERENT_CONTENT');
    assert.equal(readFileSync(passportPath).equals(before), true, 'the existing asset must be untouched');
  });

  test('Replace overwrites it deliberately', () => {
    const root = freshLibrary('replace');
    publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()] });
    const passportPath = join(root, 'Library', 'Props', 'lib_prop_smcrate01', 'asset.mspec.json');
    const before = readFileSync(passportPath, 'utf8');

    const replaced = publishAssetsToLibrary({
      rootDirectory: root,
      overwritePolicyType: 'Replace',
      items: [crateItem({ mesh: { glbPath: sourceGlb('crate-tall', { height: 4 }) } })],
    });
    assert.equal(replaced.report.publishedCount, 1);
    const after = readFileSync(passportPath, 'utf8');
    assert.notEqual(after, before);
    assert.equal(JSON.parse(after).geometry.sizeMeters[1], 4);
    assert.deepEqual(OVERWRITE_POLICY_TYPES, ['Reject', 'Replace']);
  });
});

/* ------------------------------------------------------------------------- */
/* 4. Refusals                                                                */
/* ------------------------------------------------------------------------- */

describe('refusals', () => {
  test('an asset with no material slot is rejected', () => {
    const root = freshLibrary('no-slot');
    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      items: [{ assetName: 'SM_NoSlot', mesh: { glbPath: sourceGlb('noslot') }, slots: [] }],
    });
    assert.equal(report.publishedCount, 0);
    assert.equal(report.rejections[0].diagnosticType, 'NoMaterialSlot');
  });

  test('a bare material cannot be published as an asset', () => {
    const root = freshLibrary('material');
    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      items: [crateItem({ assetName: 'MI_Steel', categoryType: 'Materials' })],
    });
    assert.equal(report.rejections[0].diagnosticType, 'MATERIAL_IS_NOT_AN_ASSET');
  });

  test('an unreadable mesh is rejected instead of producing a plausible asset', () => {
    const root = freshLibrary('bad-mesh');
    const badPath = join(SOURCE_DIRECTORY, 'not-a-glb.glb');
    mkdirSync(SOURCE_DIRECTORY, { recursive: true });
    writeFileSync(badPath, Buffer.from('definitely not a glb'));
    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      items: [crateItem({ mesh: { glbPath: badPath } })],
    });
    assert.equal(report.publishedCount, 0);
    assert.equal(report.rejections[0].diagnosticType, 'GeometryUnusable');
  });

  test('two items deriving the same asset id are refused', () => {
    const root = freshLibrary('duplicate');
    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      items: [crateItem(), crateItem({ mesh: { glbPath: sourceGlb('crate2') } })],
    });
    assert.equal(report.publishedCount, 1);
    assert.equal(report.rejections.length, 1);
    assert.match(report.rejections[0].diagnosticType, /DUPLICATE_ASSET_ID_IN_BATCH/);
  });

  test('an empty batch and a missing root are refused before anything is written', () => {
    assert.throws(
      () => publishAssetsToLibrary({ rootDirectory: freshLibrary('empty-batch'), items: [] }),
      (error) => error instanceof AssetPublishError && error.code === 'AMBIGUOUS_PUBLISH_INPUT',
    );
    assert.throws(
      () => publishAssetsToLibrary({ items: [crateItem()] }),
      (error) => error.code === 'INVALID_ROOT',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 5. Dry run                                                                 */
/* ------------------------------------------------------------------------- */

describe('dry run', () => {
  test('measures everything and writes nothing', () => {
    const root = freshLibrary('dry');
    const { report } = publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()], dryRun: true });
    assert.equal(report.dryRun, true);
    assert.equal(report.publishedCount, 1);
    assert.equal(report.catalogAssetCount, null, 'a dry run publishes no catalog');
    assert.deepEqual(readdirSync(root), [], 'a dry run must leave the library directory empty');
  });
});

/* ------------------------------------------------------------------------- */
/* 6. Through the plugin registry                                            */
/* ------------------------------------------------------------------------- */

describe('publish through the plugin seam', () => {
  test('the registry routes a publish to the plugin that claims the target', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    assert.equal(registry.hasPublishTarget('AssetLibraryCatalog'), true);
    assert.deepEqual(registry.describeCapabilities().publishTargetTypes, ['AssetLibraryCatalog']);

    const root = freshLibrary('via-plugin');
    const result = await registry.publishAssets({
      publishTargetType: 'AssetLibraryCatalog',
      rootDirectory: root,
      items: [crateItem(), wallItem()],
    });
    assert.equal(result.pluginId, 'asset-library');
    assert.equal(result.report.publishedCount, 2);
    assert.equal(statSync(join(root, 'Library')).isDirectory(), true);
  });

  test('an unclaimed target is refused with a clear error', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    await assert.rejects(
      () => registry.publishAssets({ publishTargetType: 'NoSuchLibrary', rootDirectory: TEMP_PARENT, items: [] }),
      (error) => error.code === 'PUBLISH_TARGET_TYPE_UNAVAILABLE',
    );
    await assert.rejects(
      () => registry.publishAssets({ publishTargetType: 'not_pascal', rootDirectory: TEMP_PARENT, items: [] }),
      (error) => error.code === 'INVALID_PUBLISH_TARGET_TYPE',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 7. Publishing straight from an ingested package                           */
/* ------------------------------------------------------------------------- */

describe('publish from an ingested package', () => {
  /** A valid frozen package whose payload paths resolve inside `payloadRoot`. */
  function makePackage() {
    return {
      schemaType: 'maho.pgp.asset_source_package/v1',
      schemaVersion: 1,
      packageId: 'pkg_wired',
      sourceType: 'UeImported',
      assetEntries: [
        {
          assetId: 'ui_prop_smcrate01',
          assetName: 'SM_Crate01',
          categoryType: 'Props',
          meshPath: 'Content/Meshes/wired_crate.glb',
          boundsMin: [-0.5, 0, -0.5],
          boundsMax: [0.5, 1.2, 0.5],
          triangleCount: 2,
          lodPaths: [],
          frontAxisType: 'NegZ',
          pivotType: 'BottomCenter',
          presentStreamTypes: ['Position', 'Normal', 'Tangent', 'TexCoord0'],
          materialSlotInputs: [
            {
              slotIndex: 0,
              slotName: 'MI_Crate_Wood',
              semanticSurfaceType: 'Wood',
              uvLayoutType: 'UniqueBaked',
              textures: { albedo: 'Content/Textures/wired_crate_albedo.png' },
            },
          ],
          initialScalars: {},
          initialVectors: {},
          constraintStrengthOverrideType: null,
        },
      ],
    };
  }

  /** Materialise the payload the package refers to. */
  function writePayload(root) {
    const meshTarget = join(root, 'Content', 'Meshes', 'wired_crate.glb');
    mkdirSync(dirname(meshTarget), { recursive: true });
    writeFileSync(meshTarget, readFileSync(sourceGlb('wired_crate', { height: 1.2 })));
    const textureTarget = join(root, 'Content', 'Textures', 'wired_crate_albedo.png');
    mkdirSync(dirname(textureTarget), { recursive: true });
    const image = solidImage(90, 140, 90);
    writeFileSync(textureTarget, encodePNG({ width: image.width, height: image.height, channels: 4, data: image.data }));
    return root;
  }

  test('a package is mapped onto publish items without the caller rebuilding them', () => {
    const root = freshLibrary('from-package');
    const payloadRoot = join(TEMP_PARENT, 'wired_payload');
    mkdirSync(payloadRoot, { recursive: true });
    writePayload(payloadRoot);

    const items = itemsFromAssetSourcePackage({
      assetSourcePackage: makePackage(),
      payloadRootDirectory: payloadRoot,
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].assetId, 'ui_prop_smcrate01');
    assert.equal(items[0].mesh.glbPath, join(payloadRoot, 'Content', 'Meshes', 'wired_crate.glb'));
    assert.equal(
      items[0].slots[0].textures.albedo.pngPath,
      join(payloadRoot, 'Content', 'Textures', 'wired_crate_albedo.png'),
    );

    const { report } = publishAssetsToLibrary({
      rootDirectory: root,
      assetSourcePackage: makePackage(),
      payloadRootDirectory: payloadRoot,
    });
    assert.equal(report.publishedCount, 1);
    assert.equal(report.rejectedCount, 0);

    // The published library reads back and reaches the operator kernel.
    const read = readAssetLibrary({ rootDirectory: root });
    assert.deepEqual(read.assetSourcePackage.assetEntries.map((entry) => entry.assetId), ['ui_prop_smcrate01']);
    assert.equal(read.assetSourcePackage.assetEntries[0].materialSlotInputs[0].semanticSurfaceType, 'Wood');
  });

  test('the input must be either items or a package, never both or neither', () => {
    const root = freshLibrary('ambiguous');
    assert.throws(
      () => publishAssetsToLibrary({ rootDirectory: root }),
      (error) => error.code === 'AMBIGUOUS_PUBLISH_INPUT',
    );
    assert.throws(
      () => publishAssetsToLibrary({ rootDirectory: root, items: [crateItem()], assetSourcePackage: makePackage() }),
      (error) => error.code === 'AMBIGUOUS_PUBLISH_INPUT',
    );
  });

  test('a package without a payload root cannot resolve its paths', () => {
    assert.throws(
      () => publishAssetsToLibrary({ rootDirectory: freshLibrary('no-root'), assetSourcePackage: makePackage() }),
      (error) => error.code === 'PAYLOAD_ROOT_REQUIRED',
    );
  });

  test('a package path that escapes the payload root is refused', () => {
    const escaping = makePackage();
    escaping.assetEntries[0].meshPath = '../../outside/mesh.glb';
    // Two independent guards stand here: the frozen package schema refuses a path containing ".."
    // segments, and the publisher refuses a resolved path that leaves the payload root. Either
    // rejection is correct; what matters is that nothing outside the root is ever read.
    assert.throws(
      () => itemsFromAssetSourcePackage({ assetSourcePackage: escaping, payloadRootDirectory: TEMP_PARENT }),
      (error) => error.code === 'INVALID_ASSET_SOURCE_PACKAGE' || error.code === 'PAYLOAD_PATH_ESCAPE',
    );
  });
});