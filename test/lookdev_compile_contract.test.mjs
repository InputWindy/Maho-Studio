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
 *
 * The fourth block extends the same architectural claim to the mesh side of a compiled unit. A slot
 * bakes onto a *different* mesh than the one it was handed, because tangents, the COLOR_0 semantic
 * masks and the octahedral outline normal are written by the vertex-stream operators. So the compile
 * has to return that completed mesh - as GLB bytes, a collision proxy and an explicit AuxSlot
 * declaration - and it still has to write nothing: the bytes are the project's to store.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPILE_REQUEST_SCHEMA,
  describeCompileRequest,
} from '../src/operators/op_stage4_compile_dcc.mjs';
import {
  COLLISION_PROXY_MAX_BOXES,
  GENERIC_VERTEX_SLOT_BINDINGS,
  LookDevCompileError,
  MESH_ARTIFACT_DIRECTORY,
  compileLookDevRequest,
  meshArtifactPathFor,
  partitionByCache,
} from '../src/executors/lookdev_compiler.mjs';
import { GLB_MAGIC, unpackGLB } from '../src/executors/deterministic/support/glb_codec.mjs';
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

/* ------------------------------------------------------------------------- */
/* 4. The mesh side of a compiled unit                                       */
/* ------------------------------------------------------------------------- */

/**
 * Snapshot a directory tree as `relative/path|size|mtime` lines.
 *
 * Name, size and mtime are together what a write changes, so a compile that quietly cached a byte to
 * disk - even the very byte an earlier compile produced - shows up as a difference rather than as a
 * coincidence.
 *
 * @param {string} rootDirectory
 * @returns {string[]}
 */
function snapshotTree(rootDirectory) {
  const entries = [];
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        entries.push(`${relativePath}/`);
        walk(absolutePath, relativePath);
        continue;
      }
      const stats = statSync(absolutePath);
      entries.push(`${relativePath}|${stats.size}|${Math.round(stats.mtimeMs)}`);
    }
  };
  if (!existsSync(rootDirectory)) {
    return entries;
  }
  walk(rootDirectory, '');
  return entries.sort();
}

/**
 * Read a GLB back through the real codec rather than eyeballing offsets, so "it is a valid GLB" is a
 * parsed fact: the container length check, the JSON chunk and the BIN chunk all have to agree.
 *
 * @param {Buffer} bytes
 * @returns {{ json: object, binary: Buffer }}
 */
function readGlbContainer(bytes) {
  const unpacked = unpackGLB(bytes);
  return { json: unpacked.json, binary: unpacked.binary };
}

describe('compiled mesh: GLB bytes, collision proxies and generic slot bindings', () => {
  let described = null;
  let compiled = null;
  let treeBeforeCompile = null;
  let treeAfterCompile = null;

  before(async () => {
    described = describeCompileRequest({ declaredScene, assets });
    treeBeforeCompile = snapshotTree(TEMP_PARENT);
    compiled = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: described.units.map((unit) => unit.compileCacheKey),
    });
    treeAfterCompile = snapshotTree(TEMP_PARENT);
  });

  test('every compiled unit carries its completed mesh as in-memory GLB bytes', () => {
    assert.equal(compiled.units.length, described.units.length);
    assert.equal(compiled.meshArtifactCount, compiled.units.length);
    for (const unit of compiled.units) {
      assert.equal(unit.statusType, 'Compiled');
      const { meshArtifact } = unit;
      assert.ok(Buffer.isBuffer(meshArtifact.bytes), `${unit.assetId} must return mesh bytes`);
      assert.deepEqual(
        [...meshArtifact.bytes.subarray(0, 4)],
        [0x67, 0x6c, 0x54, 0x46],
        `${meshArtifact.artifactPath} must start with the glTF magic`,
      );
      assert.equal(meshArtifact.bytes.readUInt32LE(0), GLB_MAGIC);
      assert.equal(
        meshArtifact.bytes.readUInt32LE(8),
        meshArtifact.bytes.length,
        'the container length must describe the whole buffer',
      );
      assert.equal(meshArtifact.byteLength, meshArtifact.bytes.length);
      assert.match(meshArtifact.byteHash, /^[0-9a-f]{64}$/);
      assert.equal(meshArtifact.byteHash, createHash('sha256').update(meshArtifact.bytes).digest('hex'));
      assert.match(meshArtifact.artifactPath, /^meshes\/compiled\/.+_[0-9a-f]{12}\.glb$/);
      // The path is a pure function of the unit, so a project can predict it without compiling.
      assert.equal(meshArtifact.artifactPath, meshArtifactPathFor(unit));

      // The mesh must actually hold the streams the plan said were missing, not the source geometry.
      const { json } = readGlbContainer(meshArtifact.bytes);
      const primitives = json.meshes.flatMap((mesh) => mesh.primitives);
      assert.ok(primitives.length > 0, `${unit.assetId} must export at least one primitive`);
      const attributeNames = new Set(primitives.flatMap((primitive) => Object.keys(primitive.attributes)));
      for (const baseAttribute of ['POSITION', 'NORMAL', 'TEXCOORD_0']) {
        assert.equal(attributeNames.has(baseAttribute), true, `${unit.assetId} must carry ${baseAttribute}`);
      }
      for (const binding of unit.vertexSlotBindings) {
        assert.equal(
          attributeNames.has(binding.gltfAttribute),
          true,
          `${unit.assetId} declares slot ${binding.slotIndex} as ${binding.gltfAttribute} but the GLB does not carry it`,
        );
      }
    }
  });

  test('the same unit compiles to byte-identical mesh bytes every time', async () => {
    const [first] = compiled.units;
    const repeated = await compileLookDevRequest({
      declaredScene,
      assets,
      payloadRootDirectory,
      missKeys: [first.compileCacheKey],
    });
    assert.equal(repeated.units.length, compiled.units.length);
    assert.equal(repeated.compiledUnitCount, 1);
    // The units the caller already holds stay summaries: no bytes, no proxies, no bindings.
    for (const skipped of repeated.units.filter((unit) => unit.statusType === 'Skipped')) {
      for (const absentField of ['artifacts', 'meshArtifact', 'collisionProxies', 'vertexSlotBindings']) {
        assert.equal(skipped[absentField], undefined, 'a skipped unit must not pay for compile work');
      }
    }
    const [repeat] = repeated.units.filter((unit) => unit.statusType === 'Compiled');
    assert.equal(repeat.meshArtifact.byteHash, first.meshArtifact.byteHash);
    assert.ok(
      repeat.meshArtifact.bytes.equals(first.meshArtifact.bytes),
      'the same key must always mean the same GLB bytes',
    );
    // The sibling products of the same state must be deterministic for the same reason.
    assert.deepEqual(repeat.collisionProxies, first.collisionProxies);
    assert.deepEqual(repeat.vertexSlotBindings, first.vertexSlotBindings);
    assert.deepEqual(
      repeat.artifacts.map((artifact) => artifact.byteHash),
      first.artifacts.map((artifact) => artifact.byteHash),
    );
  });

  test('collisionProxies are non-empty local-space AABBs that frame the exported geometry', () => {
    for (const unit of compiled.units) {
      const { collisionProxies } = unit;
      assert.ok(Array.isArray(collisionProxies), `${unit.assetId} must report a proxy list`);
      assert.ok(collisionProxies.length > 0, `${unit.assetId} has vertices, so it must have at least one box`);
      assert.ok(collisionProxies.length <= COLLISION_PROXY_MAX_BOXES);
      for (const proxy of collisionProxies) {
        assert.deepEqual(Object.keys(proxy).sort(), ['max', 'min'], 'a proxy carries the AABB and nothing else');
        assert.equal(proxy.min.length, 3);
        assert.equal(proxy.max.length, 3);
        for (let axis = 0; axis < 3; axis += 1) {
          assert.ok(Number.isFinite(proxy.min[axis]), 'proxy min must be finite');
          assert.ok(Number.isFinite(proxy.max[axis]), 'proxy max must be finite');
          assert.ok(proxy.min[axis] <= proxy.max[axis], 'a proxy box must be non-inverted');
        }
      }

      // Local space is a claim about the numbers, so it is checked against the positions the GLB
      // carries: the boxes and the vertices must describe the same extents.
      const { json } = readGlbContainer(unit.meshArtifact.bytes);
      const positionAccessors = json.meshes
        .flatMap((mesh) => mesh.primitives)
        .map((primitive) => json.accessors[primitive.attributes.POSITION]);
      const meshMin = [Infinity, Infinity, Infinity];
      const meshMax = [-Infinity, -Infinity, -Infinity];
      for (const accessor of positionAccessors) {
        for (let axis = 0; axis < 3; axis += 1) {
          meshMin[axis] = Math.min(meshMin[axis], accessor.min[axis]);
          meshMax[axis] = Math.max(meshMax[axis], accessor.max[axis]);
        }
      }
      const proxyMin = [0, 1, 2].map((axis) => Math.min(...collisionProxies.map((proxy) => proxy.min[axis])));
      const proxyMax = [0, 1, 2].map((axis) => Math.max(...collisionProxies.map((proxy) => proxy.max[axis])));
      for (let axis = 0; axis < 3; axis += 1) {
        assert.ok(
          Math.abs(proxyMin[axis] - meshMin[axis]) <= 1e-6,
          `${unit.assetId} proxy min${axis} ${proxyMin[axis]} is not the mesh bound ${meshMin[axis]}`,
        );
        assert.ok(
          Math.abs(proxyMax[axis] - meshMax[axis]) <= 1e-6,
          `${unit.assetId} proxy max${axis} ${proxyMax[axis]} is not the mesh bound ${meshMax[axis]}`,
        );
      }
    }
  });

  test('vertexSlotBindings declare the exact generic AuxSlot mapping', () => {
    const expected = [
      {
        slotIndex: 0,
        gltfAttribute: 'TANGENT',
        roleType: 'Tangent',
        interpolationType: 'TangentVec4',
        transformType: 'Tangent4',
      },
      {
        slotIndex: 1,
        gltfAttribute: 'COLOR_0',
        roleType: 'SemanticMask',
        interpolationType: 'Linear',
        transformType: 'None',
      },
      {
        slotIndex: 2,
        gltfAttribute: 'TEXCOORD_1',
        roleType: 'OutlineNormal',
        interpolationType: 'Linear',
        transformType: 'None',
      },
    ];
    assert.deepEqual(GENERIC_VERTEX_SLOT_BINDINGS, expected);
    assert.equal(Object.isFrozen(GENERIC_VERTEX_SLOT_BINDINGS), true);
    for (const unit of compiled.units) {
      assert.deepEqual(
        unit.vertexSlotBindings,
        expected,
        `${unit.assetId} must declare exactly slots 0, 1 and 2 in that order`,
      );
      for (let slotIndex = 0; slotIndex < unit.vertexSlotBindings.length; slotIndex += 1) {
        // A copy, not the frozen table: a caller annotating its report must not change everyone's.
        assert.notEqual(unit.vertexSlotBindings[slotIndex], GENERIC_VERTEX_SLOT_BINDINGS[slotIndex]);
      }
    }
  });

  test('compileLookDevRequest writes zero files to disk', () => {
    assert.deepEqual(
      treeAfterCompile,
      treeBeforeCompile,
      'a stateless compile must not add, remove or rewrite a byte under the payload tree',
    );
    assert.deepEqual(
      treeAfterCompile.filter((entry) => entry.startsWith(`${MESH_ARTIFACT_DIRECTORY}/`)),
      [],
      'no compiled mesh folder may appear under the payload root',
    );
    for (const unit of compiled.units) {
      const { artifactPath } = unit.meshArtifact;
      assert.equal(existsSync(join(payloadRootDirectory, ...artifactPath.split('/'))), false);
      assert.equal(existsSync(join(REPOSITORY_ROOT, ...artifactPath.split('/'))), false);
    }
    assert.equal(
      existsSync(join(payloadRootDirectory, ...MESH_ARTIFACT_DIRECTORY.split('/'))),
      false,
      'the caller owns the destination tree; the compiler must not create it',
    );
  });
});
