import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { queryAssetCatalog } from '../../../plugins/asset-library/catalog/index.mjs';
import {
  assetTree,
  catalogOf,
  createMemoryRepository,
  expectOk,
  expectRejected,
  json,
  localRepository,
  temporaryRoot,
  writeTree,
} from './fixtures.mjs';

const LANTERN_FILES = {
  'props/lantern/lantern.fbx': 'lantern-primary-bytes',
  'props/lantern/textures/lantern_metal.png': 'lantern-metal-bytes',
  'props/lantern/lantern.asset.json': json({
    descriptorVersion: 1,
    assetName: 'lantern',
    primaryPath: 'lantern.fbx',
    formatType: 'fbx',
    tags: ['prop', 'metal'],
    bounds: { min: [0, 0, 0], max: [0.5, 0.5, 0.5] },
    triangleCount: 300,
    dependencies: [{ relativePath: 'textures/lantern_metal.png', roleType: 'BaseColor' }],
    license: { recordPath: 'license.json' },
  }),
  'props/lantern/license.json': json({ licenseId: 'studio-demo', grantedUses: ['InternalReview'] }),
};

function entryByName(catalog, displayName) {
  const entry = catalog.assets.find((candidate) => candidate.displayName === displayName);
  assert.ok(entry, `the catalog has no asset named ${displayName}`);
  return entry;
}

function ids(entries) {
  return entries.map((entry) => entry.assetId).sort();
}

async function twoAssetCatalog(t) {
  const workspace = temporaryRoot(t);
  const root = writeTree(join(workspace, 'bank'), { ...assetTree(), ...LANTERN_FILES });
  const catalog = await catalogOf([localRepository('bank', root)]);
  assert.equal(catalog.assets.length, 2);
  return {
    workspace,
    root,
    catalog,
    crate: entryByName(catalog, 'crate'),
    lantern: entryByName(catalog, 'lantern'),
  };
}

test('every documented filter selects exactly the matching asset', async (t) => {
  const { catalog, crate, lantern } = await twoAssetCatalog(t);

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { tags: ['wood'] }))), [crate.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { tags: ['prop', 'metal'] }))), [lantern.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { tags: ['prop'] }))), ids([crate, lantern]));

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { formats: ['FBX'] }))), [lantern.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { formats: ['.glb'] }))), [crate.assetId]);
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { formats: ['obj'] })), []);

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { triangleRange: { minTriangleCount: 500 } }))), [
    crate.assetId,
  ]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { triangleRange: { maxTriangleCount: 500 } }))), [
    lantern.assetId,
  ]);
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { triangleRange: { minTriangleCount: 5000 } })), []);

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { byteRange: { maxBytes: crate.byteLength } }))), [
    crate.assetId,
  ]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { byteRange: { minBytes: lantern.byteLength } }))), [
    lantern.assetId,
  ]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { byteRange: { minBytes: 10 ** 6 } }))), []);

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { bounds: { min: [-1, -1, -1], max: [2, 2, 2] } }))), [
    lantern.assetId,
  ]);
  assert.deepEqual(
    ids(expectOk(queryAssetCatalog(catalog, { bounds: { min: [0, 0, 0], max: [4, 4, 4] } }))),
    ids([crate, lantern]),
  );

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { contentDigest: crate.contentDigest }))), [crate.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { assetId: [lantern.assetId] }))), [lantern.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { assetId: crate.assetId }))), [crate.assetId]);

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { usabilityType: ['Ready'] }))), ids([crate, lantern]));
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { usabilityType: ['Unavailable'] })), []);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { licenseStatusType: ['Declared'] }))), ids([crate, lantern]));
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { licenseStatusType: ['Unknown'] })), []);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { endpointId: ['bank'] }))), ids([crate, lantern]));
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { endpointId: ['other-bank'] })), []);

  assert.deepEqual(
    ids(expectOk(queryAssetCatalog(catalog, { tags: ['prop'], formats: ['glb'], usabilityType: ['Ready'] }))),
    [crate.assetId],
  );
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, {})), catalog.assets, 'an empty filter returns everything');
});

test('a filter the catalog cannot answer is rejected instead of silently ignored', async (t) => {
  const { catalog } = await twoAssetCatalog(t);

  expectRejected(queryAssetCatalog(catalog, { similarTo: 'a crate' }), 'UnknownQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { usabilityType: ['Available'] }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { tags: [] }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { contentDigest: ['not-a-digest'] }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { byteRange: { minBytes: 10, maxBytes: 1 } }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { byteRange: {} }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog(catalog, { bounds: { min: [0, 0, 0] } }), 'InvalidQueryFilter', 'query');
  expectRejected(queryAssetCatalog({ assets: 'nope' }, {}), 'InvalidCatalog', 'query');
});

test('the catalog and its query results do not depend on endpoint order', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'alpha'), assetTree());
  const rootB = writeTree(join(workspace, 'beta'), LANTERN_FILES);

  const forward = await catalogOf([localRepository('alpha', rootA), localRepository('beta', rootB)]);
  const reverse = await catalogOf([localRepository('beta', rootB), localRepository('alpha', rootA)]);

  assert.equal(forward.catalogDigest, reverse.catalogDigest);
  const filter = { tags: ['prop'], usabilityType: ['Ready'] };
  assert.deepEqual(ids(expectOk(queryAssetCatalog(forward, filter))), ids(expectOk(queryAssetCatalog(reverse, filter))));
  assert.doesNotThrow(() => JSON.stringify(forward));
});

test('an in-memory port needs no change in the scanner or the query layer', async (t) => {
  const files = { ...assetTree(), ...LANTERN_FILES };
  const memoryCatalog = await catalogOf([createMemoryRepository({ endpointId: 'bank', files })]);

  const workspace = temporaryRoot(t);
  const root = writeTree(join(workspace, 'bank'), files);
  const diskCatalog = await catalogOf([localRepository('bank', root)]);

  assert.equal(memoryCatalog.catalogDigest, diskCatalog.catalogDigest, 'both adapters describe the same bank');
  assert.deepEqual(
    memoryCatalog.assets.map((entry) => entry.assetId),
    diskCatalog.assets.map((entry) => entry.assetId),
  );
  assert.equal(memoryCatalog.endpoints[0].fileCount, diskCatalog.endpoints[0].fileCount);

  const filtered = expectOk(queryAssetCatalog(memoryCatalog, { formats: ['fbx'], usabilityType: 'Ready' }));
  assert.deepEqual(
    filtered.map((entry) => entry.displayName),
    ['lantern'],
  );
});

test('a merged entry is still reachable by either origin endpoint', async (t) => {
  const workspace = temporaryRoot(t);
  const rootA = writeTree(join(workspace, 'alpha'), assetTree());
  const rootB = writeTree(join(workspace, 'beta'), assetTree());
  const catalog = await catalogOf([localRepository('alpha', rootA), localRepository('beta', rootB)]);
  const [entry] = catalog.assets;

  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { endpointId: ['alpha'] }))), [entry.assetId]);
  assert.deepEqual(ids(expectOk(queryAssetCatalog(catalog, { endpointId: ['beta'] }))), [entry.assetId]);
  assert.deepEqual(expectOk(queryAssetCatalog(catalog, { endpointId: ['gamma'] })), []);
});
