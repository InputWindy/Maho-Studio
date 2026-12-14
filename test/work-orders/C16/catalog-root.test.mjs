import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildAssetCatalog,
  createLocalFileRepository,
} from '../../../plugins/asset-library/catalog/index.mjs';
import {
  assetTree,
  createMemoryRepository,
  expectRejected,
  localRepository,
  temporaryRoot,
  writeTree,
} from './fixtures.mjs';

function assertNoPathLeak(diagnostics, forbidden) {
  for (const diagnostic of diagnostics) {
    assert.equal(typeof diagnostic.message, 'string');
    for (const fragment of forbidden) {
      assert.equal(
        diagnostic.message.includes(fragment),
        false,
        `diagnostic "${diagnostic.code}" leaked a machine path: ${diagnostic.message}`,
      );
    }
  }
}

test('a configured root that does not exist is a structured failure, never an empty catalog', (t) => {
  const workspace = temporaryRoot(t);
  const absentRoot = join(workspace, 'absent-bank');

  const created = createLocalFileRepository({ endpointId: 'bank', rootDir: absentRoot });

  expectRejected(created, 'CatalogRootUnavailable', 'repository factory');
  assertNoPathLeak(created.diagnostics, [workspace, absentRoot, 'absent-bank']);
});

test('a configured root that is a regular file is a structured failure', (t) => {
  const workspace = temporaryRoot(t);
  const fileRoot = join(workspace, 'not-a-directory');
  writeFileSync(fileRoot, 'plain file\n');

  const created = createLocalFileRepository({ endpointId: 'bank', rootDir: fileRoot });

  expectRejected(created, 'CatalogRootUnavailable', 'repository factory');
});

test('a root that becomes unreadable after creation fails the build', async (t) => {
  const workspace = temporaryRoot(t);
  const root = writeTree(join(workspace, 'bank'), assetTree());
  const repository = localRepository('bank', root);
  rmSync(root, { recursive: true, force: true });

  const result = await buildAssetCatalog([repository]);

  expectRejected(result, 'CatalogRootUnavailable', 'build');
  assertNoPathLeak(result.diagnostics, [workspace, root]);
  assert.equal('value' in result, false, 'a rejected build must not carry an empty catalog');
});

test('an injected port that reports itself unavailable fails the build', async (t) => {
  temporaryRoot(t);
  const repository = createMemoryRepository({
    endpointId: 'memory-bank',
    files: assetTree(),
    available: false,
  });

  const result = await buildAssetCatalog([repository]);

  expectRejected(result, 'CatalogRootUnavailable', 'build');
  assert.equal('value' in result, false);
});

test('two ports with the same endpointId are refused', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'bank-a'), assetTree());
  const rootB = writeTree(join(workspace, 'bank-b'), assetTree());

  const result = await buildAssetCatalog([
    localRepository('duplicated', rootA),
    localRepository('duplicated', rootB),
  ]);

  expectRejected(result, 'DuplicateEndpointId', 'build');
});

test('a malformed endpoint identifier is refused before any directory is read', (t) => {
  const created = createLocalFileRepository({ endpointId: 'bank/with/slash', rootDir: temporaryRoot(t) });
  expectRejected(created, 'InvalidEndpointId', 'repository factory');
});

test('a readable endpoint that holds no asset is still accepted', (t) => {
  const workspace = temporaryRoot(t);
  const root = join(workspace, 'bank');
  mkdirSync(root, { recursive: true });
  const created = createLocalFileRepository({ endpointId: 'bank', rootDir: root });
  assert.equal(created.statusType, 'Ok');
  assert.equal(created.value.endpointId, 'bank');
});
