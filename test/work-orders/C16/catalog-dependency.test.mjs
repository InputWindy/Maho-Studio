import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { assetTree, catalogOf, createMemoryRepository, localRepository, temporaryRoot, writeTree } from './fixtures.mjs';

test('a missing dependency makes the asset incomplete and unavailable', async (t) => {
  const workspace = temporaryRoot(t);
  const root = writeTree(
    join(workspace, 'bank'),
    assetTree({ metadata: { dependencies: [{ relativePath: 'textures/missing.png', roleType: 'Albedo' }] } }),
  );
  const catalog = await catalogOf([localRepository('bank', root)]);
  assert.equal(catalog.assets.length, 1, 'the primary file is readable, so the asset is still catalogued');
  const [entry] = catalog.assets;

  assert.equal(entry.dependencyStatusType, 'Incomplete');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.deepEqual(entry.dependencyBindings, [
    { relativePath: 'props/crate/textures/missing.png', roleType: 'Albedo', resolutionType: 'Missing' },
  ]);
  assert.deepEqual(entry.artifactRef.dependencies, [], 'nothing was hashed for the missing dependency');
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'MissingDependency'));
  assert.ok(
    entry.unknowns.some((unknown) => unknown.unknownType === 'Dependency' && unknown.code === 'MissingDependency'),
  );
});

test('a dependency reference that escapes the endpoint root is refused', async (t) => {
  const workspace = temporaryRoot(t);
  const root = writeTree(
    join(workspace, 'bank'),
    assetTree({ metadata: { dependencies: [{ relativePath: '../../../outside.png', roleType: 'Albedo' }] } }),
  );
  const catalog = await catalogOf([localRepository('bank', root)]);
  const [entry] = catalog.assets;

  assert.equal(entry.dependencyStatusType, 'Incomplete');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.deepEqual(entry.dependencyBindings, [
    { dependencyIndex: 0, roleType: 'Albedo', resolutionType: 'Escaping' },
  ]);
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'EscapingDependency'));
  assert.equal(
    JSON.stringify(catalog).includes('outside.png'),
    false,
    'a refused reference is never echoed into the catalog',
  );
});

test('an unreadable dependency is reported as unreadable, not as missing', async (t) => {
  const workspace = temporaryRoot(t);
  writeTree(join(workspace, 'bank'), {});
  const repository = createMemoryRepository({
    endpointId: 'memory-bank',
    files: assetTree(),
    unreadable: ['props/crate/textures/crate_albedo.png'],
  });
  const catalog = await catalogOf([repository]);
  const [entry] = catalog.assets;

  assert.equal(entry.dependencyStatusType, 'Incomplete');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.deepEqual(entry.dependencyBindings, [
    {
      relativePath: 'props/crate/textures/crate_albedo.png',
      roleType: 'Albedo',
      resolutionType: 'Unreadable',
    },
  ]);
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'UnreadableDependency'));
});

test('a broken copy never merges into, or poisons, the healthy copy', async (t) => {
  const workspace = temporaryRoot(t);
  const healthyRoot = writeTree(join(workspace, 'healthy'), assetTree());
  const brokenRoot = writeTree(
    join(workspace, 'broken'),
    assetTree({ metadata: { dependencies: [{ relativePath: 'textures/missing.png', roleType: 'Albedo' }] } }),
  );

  const catalog = await catalogOf([
    localRepository('healthy-bank', healthyRoot),
    localRepository('broken-bank', brokenRoot),
  ]);

  assert.equal(catalog.assets.length, 2, 'a different dependency closure is a different asset');
  const healthy = catalog.assets.find((entry) => entry.usabilityType === 'Ready');
  const broken = catalog.assets.find((entry) => entry.usabilityType === 'Unavailable');
  assert.ok(healthy, 'the healthy copy must stay usable');
  assert.ok(broken, 'the broken copy must be reported as unavailable');
  assert.notEqual(healthy.assetId, broken.assetId);
  assert.equal(healthy.dependencyStatusType, 'Complete');
  assert.equal(broken.dependencyStatusType, 'Incomplete');
  assert.equal(healthy.origins.length, 1);
  assert.equal(broken.origins.length, 1);
  assert.equal(healthy.nameConflictType, 'SameNameDifferentContent');
  assert.equal(broken.nameConflictType, 'SameNameDifferentContent');
});

test('a relative dependency that stays inside the endpoint is resolved and complete', async (t) => {
  const workspace = temporaryRoot(t);
  const root = writeTree(
    join(workspace, 'bank'),
    assetTree({
      metadata: { dependencies: [{ relativePath: '../shared/wood.material.json', roleType: 'Material' }] },
      extra: { 'props/shared/wood.material.json': '{ "material": "oak" }\n' },
    }),
  );
  const catalog = await catalogOf([localRepository('bank', root)]);
  const [entry] = catalog.assets;

  assert.equal(entry.dependencyStatusType, 'Complete');
  assert.equal(entry.usabilityType, 'Ready');
  assert.deepEqual(
    entry.dependencyBindings.map((binding) => [binding.relativePath, binding.roleType, binding.resolutionType]),
    [['props/shared/wood.material.json', 'Material', 'Read']],
  );
  assert.equal(entry.artifactRef.dependencies.length, 1);
  assert.deepEqual(entry.unknowns, []);
});
