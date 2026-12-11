/**
 * Look-dev compile contract - describe, cache, and compile-only-the-misses.
 *
 * The claim under test is an architectural one, not a performance one:
 *
 *     the operator pipeline answers REQUESTS and remembers no project,
 *     the project owns the bytes it already has.
 *
 * That only works if a caller can learn the identity of a compile result without paying for it. So
 * the first assertion is an identity - `describe(R).key === compile(R).key` - and the second is that a
 * project which holds every key causes zero compilation.
 *
 * Every fixture is real: a bundle is converted, published into a library, read back, run through the
 * operator kernel to a declared scene, described, and then compiled. Nothing here mocks the pipeline.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPILE_REQUEST_SCHEMA,
  describeCompileRequest,
} from '../src/operators/op_stage4_compile_dcc.mjs';
import {
  LookDevCompileError,
  compileLookDevRequest,
  partitionByCache,
} from '../src/executors/lookdev_compiler.mjs';
import { generateMockBundle } from './fixtures/mock_ue_bundle.mjs';
import { ingestUeBundle } from '../plugins/ue_bundle/bundle_ingest.mjs';
import { loadPluginsFromDirectory } from '../src/core/plugin_contract.mjs';
import { readAssetLibrary } from '../plugins/asset_library/core/reader.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { createSampleBlockoutGuideline, createStudioRuntime } from '../src/operators/index.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoCompileTest');
const BUNDLE_PARENT = join(TEMP_PARENT, 'generated');
const LIBRARY_ROOT = join(TEMP_PARENT, 'library');

let runtime = null;
let declaredScene = null;
let assets = null;
let payloadRootDirectory = null;

/** Drive a real bundle all the way to a DeclaredMaterialScene. */
async function buildDeclaredScene() {
  generateMockBundle({ outDir: BUNDLE_PARENT });
  const bundleResult = await ingestUeBundle({ rootDirectory: join(BUNDLE_PARENT, 'ue_bundle') });

  const registry = await loadPluginsFromDirectory({ rootDirectory: join(REPOSITORY_ROOT, 'plugins') });
  await registry.publishAssets({
    publishTargetType: 'AssetLibraryCatalog',
    rootDirectory: LIBRARY_ROOT,
    assetSourcePackage: bundleResult.assetSourcePackage,
    payloadRootDirectory: bundleResult.payloadRootDirectory,
  });

  const read = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
  runtime = createStudioRuntime();
  const ingest = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.decomposeAsset,
    read.assetSourcePackage,
    {},
  );
  assets = ingest.outputIR.assets;

  const blockout = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.stage1Blockout,
    createSampleBlockoutGuideline(),
    { params: {} },
  );
  const sculpt = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage2Sculpt, blockout.outputIR, {
    params: { maxDepth: 1 },
    context: { assets },
  });
  const declared = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials, sculpt.outputIR, {
    params: {},
    context: { assets },
  });
  declaredScene = declared.outputIR;
  payloadRootDirectory = LIBRARY_ROOT;
}

before(async () => {
  mkdirSync(TEMP_PARENT, { recursive: true });
  await buildDeclaredScene();
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. describe() is pure and matches the compile key                          */
/* ------------------------------------------------------------------------- */

describe('describe: the request without the work', () => {
  test('it names every compile unit with a key and its artifact paths', () => {
    const described = describeCompileRequest({ declaredScene, assets });
    assert.equal(described.schemaType, COMPILE_REQUEST_SCHEMA);
    assert.ok(described.units.length > 0, 'the probe scene must declare at least one unit');
    assert.equal(described.bakeResolution, 512);
    for (const unit of described.units) {
      assert.match(unit.compileCacheKey, /^[0-9a-f]{64}$/);
      assert.ok(unit.artifactPaths.length > 0);
      for (const artifactPath of unit.artifactPaths) {
        assert.match(artifactPath, /\.png$/);
        assert.equal(artifactPath.startsWith('/'), false, 'artifact paths are content-relative');
      }
    }
    // One unit per distinct compile key: the same material on many entities compiles once.
    const keys = described.units.map((unit) => unit.compileCacheKey);
    assert.equal(new Set(keys).size, keys.length);
  });

  test('describing twice gives byte-identical output', () => {
    const first = describeCompileRequest({ declaredScene, assets });
    const second = describeCompileRequest({ declaredScene, assets });
    assert.deepEqual(first, second);
  });

  test('the bake knobs are part of the key, so a different resolution is a different request', () => {
    const at512 = describeCompileRequest({ declaredScene, assets, bakeResolution: 512 });
    const at256 = describeCompileRequest({ declaredScene, assets, bakeResolution: 256 });
    assert.notEqual(at512.contentHash, at256.contentHash);
    assert.notEqual(at512.units[0].compileCacheKey, at256.units[0].compileCacheKey);
  });

  test('a scene that is not declared yet is refused', () => {
    assert.throws(
      () => describeCompileRequest({ declaredScene: { schemaType: 'maho.pgp.scene_hierarchy_ir/v1', stageType: 'SculptedGeometryScene' }, assets }),
      (error) => error.code === 'INVALID_INPUT_STAGE',
    );
    assert.throws(
      () => describeCompileRequest({ declaredScene, assets: [] }),
      (error) => error.code === 'ASSET_LIBRARY_REQUIRED',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 2. compile: bytes for the misses, nothing for the rest                     */
/* ------------------------------------------------------------------------- */

describe('compile: bytes only where asked', () => {
  test('compiling the misses produces real PNG bytes under the described keys', async () => {
    const described = describeCompileRequest({ declaredScene, assets });
    const result = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: described.units.map((unit) => unit.compileCacheKey),
    });

    assert.equal(result.compiledUnitCount, described.units.length);
    assert.equal(result.skippedUnitCount, 0);
    assert.ok(result.artifactCount > 0);

    // The identity the whole cache rests on: the compiled keys are the described keys.
    assert.deepEqual(
      result.units.map((unit) => unit.compileCacheKey).sort(),
      described.units.map((unit) => unit.compileCacheKey).sort(),
    );

    for (const unit of result.units) {
      assert.equal(unit.statusType, 'Compiled');
      for (const artifact of unit.artifacts) {
        assert.deepEqual(
          [...artifact.bytes.subarray(0, 8)],
          [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          `${artifact.artifactPath} must be a PNG`,
        );
      }
    }
  });

  test('a project that holds every key compiles nothing', async () => {
    const described = describeCompileRequest({ declaredScene, assets });
    const allKeys = described.units.map((unit) => unit.compileCacheKey);
    const result = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: [],
    });
    assert.equal(result.compiledUnitCount, 0);
    assert.equal(result.skippedUnitCount, allKeys.length);
    assert.equal(result.artifactCount, 0);
    for (const unit of result.units) {
      assert.equal(unit.statusType, 'Skipped');
      assert.equal(unit.artifacts, undefined);
    }
  });

  test('asking for one key compiles exactly one unit', async () => {
    const described = describeCompileRequest({ declaredScene, assets });
    const [first] = described.units;
    const result = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: [first.compileCacheKey],
    });
    assert.equal(result.compiledUnitCount, 1);
    assert.equal(result.skippedUnitCount, described.units.length - 1);
    assert.deepEqual(result.units.filter((unit) => unit.statusType === 'Compiled').map((unit) => unit.compileCacheKey), [first.compileCacheKey]);
  });

  test('a key that is not part of the request is refused', async () => {
    await assert.rejects(
      () =>
        compileLookDevRequest({
          declaredScene,
          assets,
          payloadRootDirectory,
          missKeys: ['0'.repeat(64)],
        }),
      (error) => error instanceof LookDevCompileError && error.code === 'UNKNOWN_MISS_KEY',
    );
  });

  test('a missing payload root is refused', async () => {
    await assert.rejects(
      () => compileLookDevRequest({ declaredScene, assets }),
      (error) => error.code === 'PAYLOAD_ROOT_REQUIRED',
    );
  });

  test('compiling the same unit twice is byte-identical', async () => {
    const described = describeCompileRequest({ declaredScene, assets });
    const [first] = described.units;
    const once = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: [first.compileCacheKey],
    });
    const twice = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: [first.compileCacheKey],
    });
    const onceHashes = once.units[0].artifacts.map((artifact) => artifact.byteHash);
    const twiceHashes = twice.units[0].artifacts.map((artifact) => artifact.byteHash);
    assert.deepEqual(onceHashes, twiceHashes, 'the same key must always mean the same bytes');
  });
});

/* ------------------------------------------------------------------------- */
/* 3. The project-side cache                                                 */
/* ------------------------------------------------------------------------- */

describe('project cache', () => {
  test('a project that wrote the bytes back considers every unit held', async () => {
    const contentRoot = join(TEMP_PARENT, 'project_content');
    rmSync(contentRoot, { recursive: true, force: true });
    mkdirSync(contentRoot, { recursive: true });

    const described = describeCompileRequest({ declaredScene, assets });
    const emptyProject = partitionByCache(described, (artifactPath) =>
      existsSync(join(contentRoot, ...artifactPath.split('/'))),
    );
    assert.equal(emptyProject.heldKeys.length, 0);
    assert.equal(emptyProject.missingKeys.length, described.units.length);

    // The project asks for exactly what it lacks, then stores what comes back in its own Content tree.
    const compiled = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: emptyProject.missingKeys,
    });
    for (const unit of compiled.units) {
      for (const artifact of unit.artifacts) {
        const absolutePath = join(contentRoot, ...artifact.artifactPath.split('/'));
        mkdirSync(dirname(absolutePath), { recursive: true });
        writeFileSync(absolutePath, artifact.bytes);
      }
    }

    const warmProject = partitionByCache(described, (artifactPath) =>
      existsSync(join(contentRoot, ...artifactPath.split('/'))),
    );
    assert.equal(warmProject.heldKeys.length, described.units.length);
    assert.equal(warmProject.missingKeys.length, 0);

    // And a warm project spends nothing.
    const nothing = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: warmProject.missingKeys,
    });
    assert.equal(nothing.compiledUnitCount, 0);
    assert.equal(nothing.artifactCount, 0);

    // The stored bytes are the bytes the pipeline produced.
    const cachedFile = join(
      contentRoot,
      ...compiled.units[0].artifacts[0].artifactPath.split('/'),
    );
    assert.equal(readFileSync(cachedFile).length, compiled.units[0].artifacts[0].byteLength);
  });

  test('a half-populated unit counts as a miss, because half a unit is not a unit', () => {
    const described = describeCompileRequest({ declaredScene, assets });
    const unitWithTwoArtifacts = described.units.find((unit) => unit.artifactPaths.length > 1);
    assert.ok(unitWithTwoArtifacts, 'the probe scene must contain a multi-channel unit');
    const [firstArtifact] = unitWithTwoArtifacts.artifactPaths;
    const partition = partitionByCache(described, (artifactPath) => artifactPath === firstArtifact);
    assert.equal(partition.heldKeys.includes(unitWithTwoArtifacts.compileCacheKey), false);
    assert.equal(partition.missingKeys.includes(unitWithTwoArtifacts.compileCacheKey), true);
    // The invariant that keeps the two lists honest.
    assert.equal(partition.heldKeys.length + partition.missingKeys.length, described.units.length);
  });
});