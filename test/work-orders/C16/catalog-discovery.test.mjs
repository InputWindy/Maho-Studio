import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  assertNoMachinePath,
  assetTree,
  catalogOf,
  copyTree,
  localRepository,
  temporaryRoot,
  writeTree,
} from './fixtures.mjs';

function rebase(files, from, to) {
  const rebased = {};
  for (const [key, value] of Object.entries(files)) {
    assert.ok(key.startsWith(from), `${key} is not below ${from}`);
    rebased[`${to}${key.slice(from.length)}`] = value;
  }
  return rebased;
}

test('two read-only roots holding the same bytes collapse into one identity with both origins', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'bank-a'), assetTree());
  const rootB = writeTree(join(workspace, 'bank-b'), assetTree());

  // The ports are configured in reverse endpoint order on purpose: the catalog
  // must not depend on the order the host happened to assemble them.
  const catalog = await catalogOf([localRepository('bank-b', rootB), localRepository('bank-a', rootA)]);

  assert.equal(catalog.assets.length, 1, 'identical bytes and closures must deduplicate to one asset');
  const [entry] = catalog.assets;
  assert.match(entry.assetId, /^asset:sha256:[0-9a-f]{64}$/);
  assert.equal(entry.displayName, 'crate');
  assert.equal(entry.formatType, 'glb');
  assert.equal(entry.byteLength, Buffer.byteLength('crate-primary-bytes'));
  assert.deepEqual(entry.origins.map((origin) => [origin.endpointId, origin.relativePath]), [
    ['bank-a', 'props/crate/crate.glb'],
    ['bank-b', 'props/crate/crate.glb'],
  ]);
  const originKeys = entry.origins.map((origin) => `${origin.endpointId}\u0000${origin.relativePath}`);
  assert.deepEqual(originKeys, [...originKeys].sort(), 'origins must be canonically ordered');
  assert.equal(entry.dependencyStatusType, 'Complete');
  assert.equal(entry.licenseStatusType, 'Declared');
  assert.equal(entry.usabilityType, 'Ready');
  assert.deepEqual(entry.tags, ['prop', 'wood']);
  assert.deepEqual(entry.bounds, { min: [0, 0, 0], max: [1, 2, 3] });
  assert.equal(entry.triangleCount, 1200);
  assert.equal(entry.origins.length, 2);
  assert.deepEqual(
    catalog.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.originCount, endpoint.assetCount]),
    [
      ['bank-a', 1, 1],
      ['bank-b', 1, 1],
    ],
  );
  assert.deepEqual(catalog.nameConflicts, []);
  assertNoMachinePath(catalog, [workspace, tmpdir(), rootA, rootB]);
});

test('the same bytes at different relative paths keep one identity', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'bank-a'), assetTree());
  const rootB = writeTree(join(workspace, 'bank-b'), rebase(assetTree(), 'props/crate/', 'archive/v2/crate/'));

  const catalog = await catalogOf([localRepository('bank-a', rootA), localRepository('bank-b', rootB)]);

  assert.equal(catalog.assets.length, 1, 'a directory move must not create a second asset');
  const [entry] = catalog.assets;
  assert.deepEqual(entry.origins.map((origin) => [origin.endpointId, origin.relativePath]), [
    ['bank-a', 'props/crate/crate.glb'],
    ['bank-b', 'archive/v2/crate/crate.glb'],
  ]);
  assert.deepEqual(entry.origins.map((origin) => origin.descriptorRelativePath), [
    'props/crate/crate.asset.json',
    'archive/v2/crate/crate.asset.json',
  ]);
});

test('relocating the whole tree keeps the asset identity and the catalog digest', async (t) => {
  const workspace = temporaryRoot(t);
  const originalRoot = writeTree(join(workspace, 'origin'), assetTree());
  const before = await catalogOf([localRepository('bank', originalRoot)]);

  const movedRoot = copyTree(originalRoot, join(workspace, 'moved'));
  const after = await catalogOf([localRepository('bank', movedRoot)]);

  assert.equal(after.catalogDigest, before.catalogDigest, 'a pure relocation must not change the catalog');
  assert.deepEqual(
    after.assets.map((entry) => entry.assetId),
    before.assets.map((entry) => entry.assetId),
  );

  const renamed = await catalogOf([localRepository('renamed-bank', movedRoot)]);
  assert.deepEqual(
    renamed.assets.map((entry) => entry.assetId),
    before.assets.map((entry) => entry.assetId),
    'the endpoint identifier is not part of the asset identity',
  );
  assert.notEqual(renamed.catalogDigest, before.catalogDigest);
  assert.equal(renamed.assets[0].origins[0].endpointId, 'renamed-bank');
});

test('the same name with different primary bytes is never merged', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'bank-a'), assetTree({ primary: 'crate-primary-bytes' }));
  const rootB = writeTree(join(workspace, 'bank-b'), assetTree({ primary: 'a different crate body' }));

  const catalog = await catalogOf([localRepository('bank-a', rootA), localRepository('bank-b', rootB)]);

  assert.equal(catalog.assets.length, 2, 'same name is not an identity');
  const assetIds = catalog.assets.map((entry) => entry.assetId);
  assert.equal(new Set(assetIds).size, 2);
  for (const entry of catalog.assets) {
    assert.equal(entry.displayName, 'crate');
    assert.equal(entry.nameConflictType, 'SameNameDifferentContent');
    assert.equal(entry.origins.length, 1);
    assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'SameNameDifferentContent'));
  }
  assert.deepEqual(catalog.nameConflicts, [{ displayName: 'crate', assetIds: [...assetIds].sort() }]);
});

test('the same name with a different dependency closure is never merged', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'bank-a'), assetTree({ albedo: 'first albedo bytes' }));
  const rootB = writeTree(join(workspace, 'bank-b'), assetTree({ albedo: 'second albedo bytes' }));

  const catalog = await catalogOf([localRepository('bank-a', rootA), localRepository('bank-b', rootB)]);

  assert.equal(catalog.assets.length, 2, 'a different dependency closure is a different asset');
  for (const entry of catalog.assets) {
    assert.equal(entry.nameConflictType, 'SameNameDifferentContent');
    assert.equal(entry.dependencyStatusType, 'Complete');
  }
  assert.equal(catalog.nameConflicts.length, 1);
  assert.equal(catalog.nameConflicts[0].assetIds.length, 2);
});

test('a readable but empty endpoint is an empty catalog, not an error', async (t) => {
  const workspace = temporaryRoot(t);
  const emptyRoot = writeTree(join(workspace, 'empty'), {});
  const catalog = await catalogOf([localRepository('empty-bank', emptyRoot)]);
  assert.deepEqual(catalog.assets, []);
  assert.deepEqual(catalog.nameConflicts, []);
  assert.deepEqual(
    catalog.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.fileCount]),
    [['empty-bank', 0]],
  );
});
