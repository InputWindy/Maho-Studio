/**
 * UE bundle ingest plugin - conversion and end-to-end tests.
 *
 * The plugin exists to remove a second checkout from the import path, so the tests must prove the
 * conversion really happens: a bundle is generated in process (the same shape the editor-side export
 * writes), converted by the vendored core, read as a frozen package, published into a library, and
 * finally read back and decomposed. Anything less would only prove that a module imports.
 *
 * Also pinned here: the two behaviours that keep this adapter honest rather than convenient. It refuses
 * a directory that is not a bundle instead of converting nothing, and it refuses to write its export
 * tree over the bundle it just read.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUNDLE_REQUIRED_FILE_NAMES,
  UeBundleIngestError,
  ingestUeBundle,
} from '../plugins/ue_bundle/bundle_ingest.mjs';
import { generateMockBundle } from './fixtures/mock_ue_bundle.mjs';
import { readAssetLibrary } from '../plugins/asset_library/core/reader.mjs';
import { loadPluginsFromDirectory } from '../src/core/plugin_contract.mjs';
import { validateAssetSourcePackage } from '../src/core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { createStudioRuntime } from '../src/operators/index.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const PLUGIN_ROOT = join(REPOSITORY_ROOT, 'plugins');
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoBundleTest');
const BUNDLE_PARENT = join(TEMP_PARENT, 'generated');

before(() => {
  mkdirSync(BUNDLE_PARENT, { recursive: true });
  generateMockBundle({ outDir: BUNDLE_PARENT });
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. Conversion                                                              */
/* ------------------------------------------------------------------------- */

describe('bundle conversion', () => {
  test('a real bundle becomes a valid package with measured geometry', async () => {
    const result = await ingestUeBundle({ rootDirectory: join(BUNDLE_PARENT, 'ue_bundle') });
    const check = validateAssetSourcePackage(result.assetSourcePackage);
    assert.equal(check.ok, true, JSON.stringify(check.errors.slice(0, 5)));

    assert.ok(result.assetSourcePackage.assetEntries.length >= 6);
    assert.equal(result.assetSourcePackage.sourceType, 'UeImported');
    for (const entry of result.assetSourcePackage.assetEntries) {
      assert.ok(entry.triangleCount >= 1, `${entry.assetId} must have measured triangles`);
      assert.equal(entry.materialSlotInputs.length >= 1, true);
      assert.match(entry.meshPath, /\.glb$/);
    }

    // The converted tree is the payload root, and the paths resolve inside it.
    const payloadRoot = result.payloadRootDirectory;
    assert.equal(existsSync(payloadRoot), true);
    for (const entry of result.assetSourcePackage.assetEntries) {
      assert.equal(
        existsSync(join(payloadRoot, ...entry.meshPath.split('/'))),
        true,
        `${entry.meshPath} must exist under the reported payload root`,
      );
    }
  });

  test('the conversion is deterministic', async () => {
    const first = await ingestUeBundle({ rootDirectory: join(BUNDLE_PARENT, 'ue_bundle') });
    const second = await ingestUeBundle({ rootDirectory: join(BUNDLE_PARENT, 'ue_bundle') });
    assert.deepEqual(first.assetSourcePackage, second.assetSourcePackage);
    assert.equal(first.diagnostics.schemaHash, second.diagnostics.schemaHash);
  });

  test('the caller may declare the package source type', async () => {
    const result = await ingestUeBundle({
      rootDirectory: join(BUNDLE_PARENT, 'ue_bundle'),
      sourceType: 'ExternalDccImported',
    });
    assert.equal(result.assetSourcePackage.sourceType, 'ExternalDccImported');
  });

  test('an unknown source type is refused instead of being passed through', async () => {
    await assert.rejects(
      () => ingestUeBundle({ rootDirectory: join(BUNDLE_PARENT, 'ue_bundle'), sourceType: 'FromTheMoon' }),
      (error) => error.code === 'INVALID_SOURCE_TYPE',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Refusals                                                                */
/* ------------------------------------------------------------------------- */

describe('refusals', () => {
  test('a directory that is not a bundle is refused', async () => {
    const notABundle = join(TEMP_PARENT, 'not_a_bundle');
    mkdirSync(notABundle, { recursive: true });
    await assert.rejects(
      () => ingestUeBundle({ rootDirectory: notABundle }),
      (error) => error instanceof UeBundleIngestError && error.code === 'BUNDLE_INCOMPLETE',
    );
    assert.equal(BUNDLE_REQUIRED_FILE_NAMES.length, 3);
  });

  test('a missing root is refused', async () => {
    await assert.rejects(
      () => ingestUeBundle({ rootDirectory: join(TEMP_PARENT, 'nowhere') }),
      (error) => error.code === 'INVALID_ROOT',
    );
    await assert.rejects(() => ingestUeBundle({}), (error) => error.code === 'INVALID_ROOT');
  });

  test('the export tree may not be written over the bundle it reads', async () => {
    const bundleDirectory = join(BUNDLE_PARENT, 'ue_bundle');
    await assert.rejects(
      () => ingestUeBundle({ rootDirectory: bundleDirectory, outputDirectory: bundleDirectory }),
      (error) => error.code === 'OUTPUT_OVERWRITES_INPUT',
    );
  });

  test('a corrupt bundle document surfaces as a conversion failure, not a silent empty package', async () => {
    const broken = join(TEMP_PARENT, 'broken_bundle');
    mkdirSync(broken, { recursive: true });
    for (const fileName of BUNDLE_REQUIRED_FILE_NAMES) {
      writeFileSync(join(broken, fileName), '{ "not": a valid document }\n', 'utf8');
    }
    await assert.rejects(
      () => ingestUeBundle({ rootDirectory: broken }),
      (error) => error instanceof UeBundleIngestError,
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Through the registry, into a library                                     */
/* ------------------------------------------------------------------------- */

describe('bundle into a library', () => {
  test('one publish call takes a bundle to a readable library', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    assert.equal(registry.hasIngestSource('UeBundleExport'), true);

    const library = join(TEMP_PARENT, 'library');
    mkdirSync(library, { recursive: true });

    const resolved = await registry.resolveIngestSource({
      ingestSourceType: 'UeBundleExport',
      rootDirectory: join(BUNDLE_PARENT, 'ue_bundle'),
    });
    assert.ok(resolved.payloadRootDirectory, 'the bundle adapter must report where its payload lives');

    const published = await registry.publishAssets({
      publishTargetType: 'AssetLibraryCatalog',
      rootDirectory: library,
      assetSourcePackage: resolved.assetSourcePackage,
      payloadRootDirectory: resolved.payloadRootDirectory,
    });
    assert.equal(published.report.rejectedCount, 0);
    assert.equal(published.report.publishedCount, resolved.assetSourcePackage.assetEntries.length);
    assert.equal(published.report.roundTrip.verifiedAssetCount, published.report.publishedCount);

    // The library reads back as a package that the operator kernel accepts.
    const read = readAssetLibrary({ rootDirectory: library });
    assert.equal(read.assetSourcePackage.assetEntries.length, published.report.publishedCount);
    const runtime = createStudioRuntime();
    const ingest = await runtime.kernel.invoke(
      PGP_CORE_OPERATOR_IDS.decomposeAsset,
      read.assetSourcePackage,
      {},
    );
    assert.equal(ingest.outputIR.assets.length, published.report.publishedCount);
    for (const asset of ingest.outputIR.assets) {
      assert.ok(asset.geometry.triangleCount >= 1);
      assert.equal(asset.materialSlots.length >= 1, true);
      assert.notEqual(asset.categoryType, 'Materials');
    }
  });

  test('publishing the same bundle twice changes nothing the second time', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    const library = join(TEMP_PARENT, 'library_idempotent');
    mkdirSync(library, { recursive: true });

    const first = await registry.resolveIngestSource({
      ingestSourceType: 'UeBundleExport',
      rootDirectory: join(BUNDLE_PARENT, 'ue_bundle'),
      outputDirectory: join(TEMP_PARENT, 'tree_a'),
    });
    const firstPublish = await registry.publishAssets({
      publishTargetType: 'AssetLibraryCatalog',
      rootDirectory: library,
      assetSourcePackage: first.assetSourcePackage,
      payloadRootDirectory: first.payloadRootDirectory,
    });
    assert.equal(firstPublish.report.publishedCount > 0, true);

    const secondPublish = await registry.publishAssets({
      publishTargetType: 'AssetLibraryCatalog',
      rootDirectory: library,
      assetSourcePackage: first.assetSourcePackage,
      payloadRootDirectory: first.payloadRootDirectory,
    });
    assert.equal(secondPublish.report.publishedCount, 0);
    assert.equal(secondPublish.report.unchangedCount, firstPublish.report.publishedCount);
  });
});