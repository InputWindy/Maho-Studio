/**
 * Plugin protocol and the bridge ingest adapter - contract tests.
 *
 * Two questions, in order:
 *
 *   1. Does the CORE hold the plugin seam without knowing any vendor? A registry that lets a
 *      plugin widen the frozen IR, or that quietly skips a plugin it cannot load, would make
 *      "add an ingest adapter" a way to fork the pipeline. The core contract tests pin that shut.
 *   2. Does the adapter actually turn a real export directory into a real package that `Op.0`
 *      accepts? The fixture below writes genuine GLB and PNG bytes, so nothing here is a mock: if
 *      the reader guesses a triangle count instead of measuring one, the chain fails.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  INGEST_SOURCE_TYPE_PATTERN,
  PGP_PLUGIN_CONTRACT_VERSION,
  PLUGIN_FAMILY_TYPES,
  PLUGIN_HOOK_NAMES,
  PLUGIN_MANIFEST_SCHEMA,
  PgpIngestSourceUnavailableError,
  PgpPluginError,
  PluginRegistry,
  createPluginRegistry,
  definePgpPlugin,
  loadPluginsFromDirectory,
  validatePluginManifest,
} from '../src/core/plugin_contract.mjs';
import { ASSET_SOURCE_PACKAGE_SCHEMA, validateAssetSourcePackage } from '../src/core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { createStudioRuntime } from '../src/operators/index.mjs';
import { createAssetState, exportAssetStateToGlb } from '../src/executors/deterministic/index.mjs';
import { encodePNG } from '../src/executors/deterministic/support/png_codec.mjs';
import { readUeBridgeExport } from '../plugins/ue_bridge/bridge_reader.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const PLUGIN_ROOT = join(REPOSITORY_ROOT, 'plugins');
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoPluginTest');
const EXPORT_ROOT = join(TEMP_PARENT, 'bridge_export');

/* ------------------------------------------------------------------------- */
/* Fixture: a real export directory                                          */
/* ------------------------------------------------------------------------- */

/** A real box: 4 quads, 12 indices-triangles worth of vertices, UVs and tangents. */
function createBoxState(assetName) {
  const corners = [
    [-0.5, 0, -0.5],
    [0.5, 0, -0.5],
    [0.5, 0, 0.5],
    [-0.5, 0, 0.5],
    [-0.5, 1, -0.5],
    [0.5, 1, -0.5],
    [0.5, 1, 0.5],
    [-0.5, 1, 0.5],
  ];
  const quads = [
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  const cornerUvs = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const positions = [];
  const normals = [];
  const uvs = [];
  const tangents = [];
  const indices = [];
  for (const quad of quads) {
    const base = positions.length;
    for (let corner = 0; corner < 4; corner += 1) {
      positions.push([...corners[quad[corner]]]);
      normals.push([0, 1, 0]);
      uvs.push([...cornerUvs[corner]]);
      tangents.push([1, 0, 0, 1]);
    }
    indices.push([base, base + 1, base + 2], [base, base + 2, base + 3]);
  }
  return createAssetState({
    assetId: assetName.toLowerCase(),
    assetName,
    meshes: [
      {
        name: assetName,
        groupName: assetName,
        materialIndex: 0,
        positions,
        normals,
        tangents,
        uvs,
        colors: null,
        indices,
      },
    ],
    materials: [{ slotIndex: 0, materialName: 'MI_Probe', shadingModelType: 'DefaultLit' }],
  });
}

/** Write one PNG so the texture reference resolves to a real file. */
function writePng(filePath, width, height, rgb) {
  const data = Buffer.alloc(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    data[pixel * 4] = rgb[0];
    data[pixel * 4 + 1] = rgb[1];
    data[pixel * 4 + 2] = rgb[2];
    data[pixel * 4 + 3] = 255;
  }
  writeFileSync(filePath, encodePNG({ width, height, channels: 4, data }));
}

function boxGlb(relativePath, assetName) {
  const state = createBoxState(assetName);
  const absolutePath = join(EXPORT_ROOT, ...relativePath.split('/'));
  mkdirSync(dirname(absolutePath), { recursive: true });
  exportAssetStateToGlb(state, absolutePath);
  return relativePath;
}

function buildExportFixture() {
  rmSync(EXPORT_ROOT, { recursive: true, force: true });
  const worldDirectory = join(EXPORT_ROOT, 'Content', 'Worlds', 'FixtureWorld');
  mkdirSync(worldDirectory, { recursive: true });
  const textureDirectory = join(EXPORT_ROOT, 'Content', 'Textures');
  mkdirSync(textureDirectory, { recursive: true });

  writePng(join(textureDirectory, 'T_Crate_BC.png'), 8, 8, [120, 90, 60]);
  writePng(join(textureDirectory, 'T_Crate_N.png'), 8, 8, [128, 128, 255]);
  writePng(join(textureDirectory, 'T_Crate_ORM.png'), 8, 8, [255, 180, 20]);

  const cratePath = boxGlb('Content/Meshes/SM_Crate01.glb', 'SM_Crate01');
  const wallPath = boxGlb('Content/Meshes/SM_ConcreteWall02.glb', 'SM_ConcreteWall02');
  const blockoutPath = boxGlb('Content/Meshes/SM_Whitebox03.glb', 'SM_Whitebox03');

  const manifest = {
    schemaType: 'maho.bridge.world_scene_manifest/v1',
    world: { worldName: 'FixtureWorld' },
    textures: [
      { textureId: 'T_Crate_BC', pngPath: 'Content/Textures/T_Crate_BC.png', srgb: true },
      { textureId: 'T_Crate_N', pngPath: 'Content/Textures/T_Crate_N.png', srgb: false, isNormalMap: true },
      { textureId: 'T_Crate_ORM', pngPath: 'Content/Textures/T_Crate_ORM.png', srgb: false },
    ],
    materials: [
      {
        materialId: 'M_Crate_Wood',
        materialName: 'MI_Crate_Wood',
        shadingModelType: 'DefaultLit',
        blendModeType: 'Opaque',
        albedoTextureId: 'T_Crate_BC',
        normalTextureId: 'T_Crate_N',
        ormTextureId: 'T_Crate_ORM',
        roughnessFactor: 0.72,
        metallicFactor: 0.05,
        emissiveIntensity: 0,
      },
      {
        materialId: 'M_Wall_Concrete',
        materialName: 'MI_ConcreteWall',
        shadingModelType: 'DefaultLit',
        blendModeType: 'Opaque',
        albedoTextureId: 'T_Crate_BC',
        roughnessFactor: 0.9,
        metallicFactor: 0,
        emissiveIntensity: 0,
      },
      {
        materialId: 'M_Blockout',
        materialName: 'MI_Blockout',
        isBlockoutMaterial: true,
        blendModeType: 'Opaque',
        shadingModelType: 'DefaultLit',
      },
    ],
    meshes: [
      {
        meshId: 'SM_Crate01',
        meshName: 'SM_Crate01',
        glbPath: cratePath,
        boundsMin: [-0.5, 0, -0.5],
        boundsMax: [0.5, 1, 0.5],
        materialSlots: [{ slotIndex: 0, materialId: 'M_Crate_Wood' }],
      },
      {
        meshId: 'SM_ConcreteWall02',
        meshName: 'SM_ConcreteWall02',
        glbPath: wallPath,
        boundsMin: [-0.5, 0, -0.5],
        boundsMax: [0.5, 1, 0.5],
        materialSlots: [{ slotIndex: 0, materialId: 'M_Wall_Concrete' }],
      },
      {
        meshId: 'SM_Whitebox03',
        meshName: 'SM_Whitebox03',
        glbPath: blockoutPath,
        boundsMin: [-0.5, 0, -0.5],
        boundsMax: [0.5, 1, 0.5],
        materialSlots: [{ slotIndex: 0, materialId: 'M_Blockout' }],
      },
      {
        meshId: 'SM_Missing04',
        meshName: 'SM_Missing04',
        glbPath: 'Content/Meshes/SM_Missing04.glb',
        boundsMin: [-0.5, 0, -0.5],
        boundsMax: [0.5, 1, 0.5],
        materialSlots: [{ slotIndex: 0, materialId: 'M_Crate_Wood' }],
      },
      {
        meshId: 'SM_Degenerate05',
        meshName: 'SM_Degenerate05',
        glbPath: cratePath,
        boundsMin: [0, 0, 0],
        boundsMax: [0, 0, 0],
        materialSlots: [{ slotIndex: 0, materialId: 'M_Crate_Wood' }],
      },
    ],
    instances: [],
    lights: [],
  };
  writeFileSync(
    join(worldDirectory, 'world_scene_manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  return EXPORT_ROOT;
}

/* ------------------------------------------------------------------------- */
/* Fixture lifecycle                                                         */
/* ------------------------------------------------------------------------- */

before(() => {
  mkdirSync(TEMP_PARENT, { recursive: true });
  buildExportFixture();
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. Core plugin protocol                                                   */
/* ------------------------------------------------------------------------- */

describe('core plugin protocol', () => {
  const validManifest = {
    schemaType: PLUGIN_MANIFEST_SCHEMA,
    schemaVersion: 1,
    pluginContractVersion: PGP_PLUGIN_CONTRACT_VERSION,
    pluginId: 'fixture-plugin',
    displayName: 'Fixture',
    pluginFamilyType: 'IngestSourceAdapter',
    entryModule: 'plugin.mjs',
    capabilities: {
      ingestSourceTypes: ['FixtureExport'],
      publishTargetTypes: [],
      viewTargetTypes: [],
      emittedSchemaTypes: [ASSET_SOURCE_PACKAGE_SCHEMA],
      requiresHostApplication: false,
      hostApplicationNote: 'none',
      isolationNote: 'reads one directory and emits one package, nothing else',
    },
  };

  test('the protocol surface is frozen and closed', () => {
    assert.equal(Object.isFrozen(PLUGIN_FAMILY_TYPES), true);
    assert.deepEqual([...PLUGIN_FAMILY_TYPES], [
      'IngestSourceAdapter',
      'LibraryPublisher',
      'LibraryViewer',
      'PreProductionDesk',
      'OperatorBackend',
      'EngineBackend',
    ]);
    assert.deepEqual([...PLUGIN_HOOK_NAMES], [
      'resolveIngestSource',
      'publishAssets',
      'serveLibraryView',
      'runPreProductionDesk',
    ]);
    assert.equal(PGP_PLUGIN_CONTRACT_VERSION, 1);
    assert.equal(INGEST_SOURCE_TYPE_PATTERN.test('UeBridgeExport'), true);
    assert.equal(INGEST_SOURCE_TYPE_PATTERN.test('ue_bridge'), false);
  });

  test('a well-formed manifest validates and a plugin definition freezes', () => {
    const check = validatePluginManifest(validManifest);
    assert.deepEqual(check.violations, []);
    assert.equal(check.valid, true);
    const plugin = definePgpPlugin({
      manifest: validManifest,
      hooks: { resolveIngestSource: () => ({}) },
    });
    assert.equal(Object.isFrozen(plugin), true);
    assert.equal(plugin.manifest.pluginId, 'fixture-plugin');
  });

  test('manifests that would widen the pipeline are rejected', () => {
    const cases = [
      [{ pluginFamilyType: 'SceneForker' }, /pluginFamilyType/],
      [{ entryModule: '../escape.mjs' }, /entryModule/],
      [{ entryModule: 'plugin.js' }, /entryModule/],
      [{ pluginContractVersion: 2 }, /pluginContractVersion/],
      [{ pluginId: 'Not_Kebab' }, /pluginId/],
      [{ schemaType: 'maho.other/v1' }, /schemaType/],
    ];
    for (const [patch, message] of cases) {
      const check = validatePluginManifest({ ...validManifest, ...patch });
      assert.equal(check.valid, false, `expected rejection for ${JSON.stringify(patch)}`);
      assert.match(JSON.stringify(check.violations), message);
    }
    const unknownKey = validatePluginManifest({ ...validManifest, extra: 1 });
    assert.equal(unknownKey.valid, false);
    const badFamily = validatePluginManifest({ ...validManifest, pluginFamilyType: 'SceneForker' });
    assert.equal(badFamily.valid, false);
  });

  test('a plugin may not declare an output the pipeline does not accept', () => {
    const check = validatePluginManifest({
      ...validManifest,
      capabilities: { ...validManifest.capabilities, emittedSchemaTypes: ['maho.pgp.invented_schema/v9'] },
    });
    assert.equal(check.valid, false);
    assert.match(JSON.stringify(check.violations), /emittedSchemaTypes/);
  });

  test('an ingest source type must be PascalCase, and must be unique across plugins', () => {
    const bad = validatePluginManifest({
      ...validManifest,
      capabilities: { ...validManifest.capabilities, ingestSourceTypes: ['lower_case'] },
    });
    assert.equal(bad.valid, false);

    const registry = new PluginRegistry();
    registry.register(definePgpPlugin({ manifest: validManifest, hooks: { resolveIngestSource: () => ({}) } }));
    assert.throws(
      () =>
        registry.register(
          definePgpPlugin({
            manifest: { ...validManifest, pluginId: 'second-plugin' },
            hooks: { resolveIngestSource: () => ({}) },
          }),
        ),
      (error) => error.code === 'DUPLICATE_INGEST_SOURCE_TYPE',
    );
    assert.throws(
      () => registry.register(definePgpPlugin({ manifest: validManifest, hooks: { resolveIngestSource: () => ({}) } })),
      (error) => error.code === 'DUPLICATE_PLUGIN_ID',
    );
  });

  test('a plugin must implement exactly the hooks its family requires', () => {
    assert.throws(
      () => definePgpPlugin({ manifest: validManifest, hooks: {} }),
      (error) => error.code === 'MISSING_PLUGIN_HOOK',
    );
    assert.throws(
      () => definePgpPlugin({ manifest: validManifest, hooks: { resolveIngestSource: () => ({}), backdoor: () => ({}) } }),
      (error) => error.code === 'UNKNOWN_PLUGIN_HOOK',
    );
  });

  test('a frozen registry refuses late registration and unknown sources', async () => {
    const registry = createPluginRegistry([
      definePgpPlugin({ manifest: validManifest, hooks: { resolveIngestSource: () => ({}) } }),
    ]);
    assert.equal(registry.isFrozen, true);
    assert.throws(
      () => registry.register(definePgpPlugin({ manifest: { ...validManifest, pluginId: 'late' }, hooks: { resolveIngestSource: () => ({}) } })),
      (error) => error.code === 'PLUGIN_REGISTRY_FROZEN',
    );
    await assert.rejects(
      () => registry.resolveIngestSource({ ingestSourceType: 'NoSuchExport' }),
      (error) => error instanceof PgpIngestSourceUnavailableError && error.code === 'INGEST_SOURCE_TYPE_UNAVAILABLE',
    );
    await assert.rejects(
      () => registry.resolveIngestSource({ ingestSourceType: 'not_pascal' }),
      (error) => error instanceof PgpPluginError,
    );
  });

  test('the registry validates a plugin output against the frozen schema', async () => {
    const broken = definePgpPlugin({
      manifest: validManifest,
      hooks: { resolveIngestSource: () => ({ assetSourcePackage: { schemaType: ASSET_SOURCE_PACKAGE_SCHEMA } }) },
    });
    const registry = createPluginRegistry([broken]);
    await assert.rejects(
      () => registry.resolveIngestSource({ ingestSourceType: 'FixtureExport' }),
      (error) => error.code === 'INVALID_PLUGIN_OUTPUT_SCHEMA',
    );

    const silent = definePgpPlugin({
      manifest: validManifest,
      hooks: { resolveIngestSource: () => ({}) },
    });
    const silentRegistry = createPluginRegistry([silent]);
    await assert.rejects(
      () => silentRegistry.resolveIngestSource({ ingestSourceType: 'FixtureExport' }),
      (error) => error.code === 'INVALID_PLUGIN_OUTPUT',
    );
  });

  test('the shipped plugin root loads and the bridge claims exactly one ingest source', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    const capabilities = registry.describeCapabilities();
    assert.equal(capabilities.pluginCount >= 1, true);
    assert.equal(capabilities.ingestSourceTypes.includes('UeBridgeExport'), true);
    const uePlugin = capabilities.plugins.find((plugin) => plugin.pluginId === 'ue-bridge');
    assert.ok(uePlugin, 'the ue-bridge plugin must be loadable');
    assert.equal(uePlugin.pluginFamilyType, 'IngestSourceAdapter');
    assert.equal(uePlugin.requiresHostApplication, false);
    assert.deepEqual(uePlugin.emittedSchemaTypes, [ASSET_SOURCE_PACKAGE_SCHEMA]);
    assert.deepEqual(uePlugin.ingestSourceTypes, ['UeBridgeExport'], 'one plugin, one claimed source');
  });
});

/* ------------------------------------------------------------------------- */
/* 2. The bridge adapter on a real export                                     */
/* ------------------------------------------------------------------------- */

describe('bridge ingest adapter', () => {
  test('a real export becomes a valid package with measured geometry', () => {
    const { assetSourcePackage, diagnostics } = readUeBridgeExport({ rootDirectory: EXPORT_ROOT });
    const check = validateAssetSourcePackage(assetSourcePackage);
    assert.equal(check.ok, true, JSON.stringify(check.errors.slice(0, 5)));
    assert.equal(assetSourcePackage.schemaType, ASSET_SOURCE_PACKAGE_SCHEMA);
    assert.equal(assetSourcePackage.sourceType, 'UeImported');
    assert.equal(assetSourcePackage.assetEntries.length, 2, 'only the two authored meshes may survive');

    const crate = assetSourcePackage.assetEntries.find((entry) => entry.assetName === 'SM_Crate01');
    assert.ok(crate);
    assert.equal(crate.triangleCount, 8, 'the triangle count is measured from the GLB container');
    assert.equal(crate.presentStreamTypes.includes('Position'), true);
    assert.equal(crate.presentStreamTypes.includes('TexCoord0'), true);
    assert.equal(crate.lodPaths.length, 0);
    assert.equal(crate.materialSlotInputs.length, 1);
    assert.equal(crate.materialSlotInputs[0].semanticSurfaceType, 'Wood');
    assert.equal(crate.materialSlotInputs[0].uvLayoutType, 'UniqueBaked');
    assert.equal(crate.materialSlotInputs[0].textures.albedo, 'Content/Textures/T_Crate_BC.png');

    const wall = assetSourcePackage.assetEntries.find((entry) => entry.assetName === 'SM_ConcreteWall02');
    assert.equal(wall.categoryType, 'Architecture');
    assert.equal(wall.materialSlotInputs[0].semanticSurfaceType, 'Concrete');

    const droppedTypes = diagnostics.droppedEntries.map((entry) => entry.diagnosticType).sort();
    assert.deepEqual(droppedTypes, ['BlockoutMaterialSkipped', 'ExtentOutOfRange', 'MeshFileMissing']);
    assert.equal(diagnostics.acceptedEntryCount, 2);
  });

  test('the same export always produces the same package', () => {
    const first = readUeBridgeExport({ rootDirectory: EXPORT_ROOT });
    const second = readUeBridgeExport({ rootDirectory: EXPORT_ROOT });
    assert.equal(first.diagnostics.schemaHash, second.diagnostics.schemaHash);
    assert.deepEqual(first.assetSourcePackage, second.assetSourcePackage);
  });

  test('per-slot material parameters are reported, not smuggled into the package', () => {
    const { assetSourcePackage, diagnostics } = readUeBridgeExport({ rootDirectory: EXPORT_ROOT });
    for (const entry of assetSourcePackage.assetEntries) {
      assert.deepEqual(entry.initialScalars, {});
      assert.deepEqual(entry.initialVectors, {});
      assert.equal(entry.constraintStrengthOverrideType, null);
    }
    assert.ok(diagnostics.nonRepresentableMaterialParameters.length >= 2);
    for (const record of diagnostics.nonRepresentableMaterialParameters) {
      assert.equal(record.reasonType, 'NoPerSlotParameterChannelInSchemaV1');
      assert.equal(Object.keys(record.parameters).length > 0, true);
    }
  });

  test('the plugin hook output feeds Op.0 through the kernel', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    const resolved = await registry.resolveIngestSource({
      ingestSourceType: 'UeBridgeExport',
      rootDirectory: EXPORT_ROOT,
    });
    const runtime = createStudioRuntime();
    const ingest = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.decomposeAsset, resolved.assetSourcePackage, {});
    const assetLibrary = ingest.outputIR;

    assert.equal(assetLibrary.assets.length, 2);
    const crate = assetLibrary.assets.find((asset) => asset.assetName === 'SM_Crate01');
    assert.ok(crate, 'the crate must survive Op.0');
    assert.equal(crate.categoryType, 'Props');
    assert.equal(crate.materialSlots[0].semanticSurfaceType, 'Wood');
    // A slot that carries authored textures must inherit the strongest constraint, or the
    // pipeline would be licensed to restyle an asset the export never agreed to restyle.
    assert.equal(crate.materialSlots[0].constraintStrengthType, 'LockDetail');
    assert.equal(crate.initialBindings.textures.albedo, 'Content/Textures/T_Crate_BC.png');
    assert.equal(crate.geometry.triangleCount, 8);
  });

  test('the plugin refuses an export it cannot ingest instead of emitting an empty package', () => {
    const emptyRoot = join(TEMP_PARENT, 'empty_export');
    mkdirSync(join(emptyRoot, 'Content', 'Worlds', 'Empty'), { recursive: true });
    writeFileSync(
      join(emptyRoot, 'Content', 'Worlds', 'Empty', 'world_scene_manifest.json'),
      `${JSON.stringify({ meshes: [], materials: [], textures: [] }, null, 2)}\n`,
      'utf8',
    );
    assert.throws(
      () => readUeBridgeExport({ rootDirectory: emptyRoot }),
      (error) => error.code === 'NO_INGESTIBLE_ASSET',
    );
    assert.throws(
      () => readUeBridgeExport({ rootDirectory: join(TEMP_PARENT, 'does_not_exist') }),
      (error) => error.code === 'WORLDS_DIRECTORY_MISSING',
    );
  });

  test('a manifest path that escapes the export is rejected', () => {
    assert.throws(
      () => readUeBridgeExport({ rootDirectory: EXPORT_ROOT, manifestPath: '../outside/world_scene_manifest.json' }),
      (error) => error.code === 'MANIFEST_PATH_ESCAPE',
    );
  });

  test('the core names no vendor while the plugin names exactly one', () => {
    // The seam must stay vendor-neutral: adding a second adapter may not require touching core.
    const coreSource = readTextFile('src/core/plugin_contract.mjs');
    for (const vendorToken of ['UeBridgeExport', 'Unreal', 'unreal', 'uasset', 'uproject']) {
      assert.equal(
        coreSource.includes(vendorToken),
        false,
        `the core plugin protocol must not mention "${vendorToken}"`,
      );
    }
    const pluginManifest = JSON.parse(readTextFile('plugins/ue_bridge/plugin.json'));
    assert.deepEqual(pluginManifest.capabilities.ingestSourceTypes, ['UeBridgeExport']);
  });
});

function readTextFile(relativePath) {
  return readFileSync(join(REPOSITORY_ROOT, ...relativePath.split('/')), 'utf8');
}