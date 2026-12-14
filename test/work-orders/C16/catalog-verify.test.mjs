import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { verifyAssetEntry } from '../../../plugins/asset-library/catalog/index.mjs';
import { checkArtifactRef, sha256Bytes } from '../../../sdk/index.mjs';
import {
  assetTree,
  catalogOf,
  createMemoryRepository,
  expectOk,
  expectRejected,
  localRepository,
  temporaryRoot,
  writeTree,
} from './fixtures.mjs';

async function buildFixture(t) {
  const workspace = temporaryRoot(t);
  const root = writeTree(join(workspace, 'bank'), assetTree());
  const repository = localRepository('bank', root);
  const catalog = await catalogOf([repository]);
  assert.equal(catalog.assets.length, 1);
  return { workspace, root, repository, catalog, entry: catalog.assets[0] };
}

function fileDigest(root, relativePath) {
  return sha256Bytes(readFileSync(join(root, ...relativePath.split('/'))));
}

test('a verified entry yields a protocol ArtifactRef for the evidence layer', async (t) => {
  const { root, repository, entry } = await buildFixture(t);

  const verified = expectOk(await verifyAssetEntry(entry, [repository]));

  assert.equal(verified.assetId, entry.assetId);
  assert.equal(verified.origins.length, 1);
  assert.deepEqual(verified.origins[0], {
    endpointId: 'bank',
    relativePath: 'props/crate/crate.glb',
    descriptorRelativePath: 'props/crate/crate.asset.json',
    contentDigest: entry.contentDigest,
    byteLength: entry.byteLength,
    descriptorDigest: verified.origins[0].descriptorDigest,
    verified: true,
  });

  const artifactRef = verified.artifactRef;
  assert.equal(artifactRef.content, fileDigest(root, 'props/crate/crate.glb'));
  assert.equal(artifactRef.bytes, entry.byteLength);
  assert.deepEqual(artifactRef.dependencies, [fileDigest(root, 'props/crate/textures/crate_albedo.png')]);
  // The host seals exactly this record with the evidence service, so it must be a
  // valid protocol ArtifactRef rather than a catalog-local shape.
  assert.equal(checkArtifactRef(artifactRef).statusType, 'Ok');
});

test('tampered primary bytes invalidate the entry', async (t) => {
  const { root, repository, entry } = await buildFixture(t);
  writeFileSync(join(root, 'props', 'crate', 'crate.glb'), 'tampered primary bytes');

  expectRejected(await verifyAssetEntry(entry, [repository]), 'AssetEntryChanged', 'verification');
});

test('a dependency that changed invalidates the entry', async (t) => {
  const { root, repository, entry } = await buildFixture(t);
  writeFileSync(join(root, 'props', 'crate', 'textures', 'crate_albedo.png'), 'tampered albedo bytes');

  expectRejected(await verifyAssetEntry(entry, [repository]), 'AssetEntryChanged', 'verification');
});

test('a deleted licence record invalidates the availability claim', async (t) => {
  const { root, repository, entry } = await buildFixture(t);
  rmSync(join(root, 'props', 'crate', 'license.json'));

  expectRejected(await verifyAssetEntry(entry, [repository]), 'AssetEntryChanged', 'verification');
});

test('a forged entry is refused field by field', async (t) => {
  const { repository, entry } = await buildFixture(t);

  expectRejected(
    await verifyAssetEntry({ ...entry, contentDigest: sha256Bytes(Buffer.from('other bytes', 'utf8')) }, [repository]),
    'AssetEntryChanged',
    'verification',
  );
  expectRejected(await verifyAssetEntry({ ...entry, tags: ['forged'] }, [repository]), 'AssetEntryChanged', 'verification');
  expectRejected(
    await verifyAssetEntry({ ...entry, usabilityType: 'Unknown' }, [repository]),
    'AssetEntryChanged',
    'verification',
  );
});

test('verification needs the endpoint that produced the entry', async (t) => {
  const { entry } = await buildFixture(t);
  expectRejected(await verifyAssetEntry(entry, []), 'EndpointNotProvided', 'verification');
});

test('a malformed entry is refused before any endpoint is touched', async (t) => {
  const { repository, entry } = await buildFixture(t);

  expectRejected(await verifyAssetEntry(null, [repository]), 'InvalidAssetEntry', 'verification');
  expectRejected(await verifyAssetEntry({ ...entry, assetId: 'asset:sha256:short' }, [repository]), 'InvalidAssetEntry', 'verification');
  expectRejected(await verifyAssetEntry({ ...entry, origins: [] }, [repository]), 'InvalidAssetEntry', 'verification');
  expectRejected(
    await verifyAssetEntry({ ...entry, artifactRef: undefined }, [repository]),
    'InvalidAssetEntry',
    'verification',
  );
  await assert.rejects(verifyAssetEntry(entry, 'not-a-list'), TypeError);
});

test('verification works over an in-memory port without touching the filesystem', async () => {
  const repository = createMemoryRepository({ endpointId: 'bank', files: assetTree() });
  const catalog = await catalogOf([repository]);

  const verified = expectOk(await verifyAssetEntry(catalog.assets[0], [repository]));

  assert.equal(verified.assetId, catalog.assets[0].assetId);
  assert.equal(verified.artifactRef.content, catalog.assets[0].contentDigest);
});
