import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { queryAssetCatalog } from '../../../plugins/asset-library/catalog/index.mjs';
import { sha256Bytes } from '../../../sdk/index.mjs';
import { assetTree, catalogOf, expectOk, json, localRepository, temporaryRoot, writeTree } from './fixtures.mjs';

function licenseStatusOf(entry) {
  return {
    licenseStatusType: entry.licenseStatusType,
    usabilityType: entry.usabilityType,
    unknownTypes: entry.unknowns.map((unknown) => `${unknown.unknownType}:${unknown.code}`),
    codes: entry.diagnostics.map((diagnostic) => diagnostic.code),
  };
}

async function singleEntry(t, files, options = {}) {
  const workspace = temporaryRoot(t);
  const root = writeTree(join(workspace, 'bank'), files);
  const catalog = await catalogOf([localRepository('bank', root)]);
  assert.equal(catalog.assets.length, options.assetCount ?? 1);
  return { workspace, root, catalog, entry: catalog.assets[0] };
}

test('an asset without any licence record is unknown and unavailable', async (t) => {
  const { catalog, entry } = await singleEntry(t, assetTree({ withLicense: false, metadata: { license: undefined } }));

  assert.deepEqual(licenseStatusOf(entry), {
    licenseStatusType: 'Unknown',
    usabilityType: 'Unavailable',
    unknownTypes: ['License:LicenseRecordMissing'],
    codes: ['LicenseRecordMissing'],
  });
  assert.deepEqual(entry.licenseEvidence, []);
  assert.equal(entry.dependencyStatusType, 'Complete');

  const ready = expectOk(queryAssetCatalog(catalog, { usabilityType: 'Ready' }));
  assert.deepEqual(ready, [], 'an unlicensed asset must never appear among the ready candidates');
  const unknown = expectOk(queryAssetCatalog(catalog, { usabilityType: 'Unavailable' }));
  assert.deepEqual(
    unknown.map((candidate) => candidate.assetId),
    [entry.assetId],
  );
  assert.deepEqual(
    expectOk(queryAssetCatalog(catalog, { licenseStatusType: ['Unknown'] })).map((candidate) => candidate.assetId),
    [entry.assetId],
  );
});

test('a sibling license record is discovered and its original location is recorded', async (t) => {
  const files = assetTree({ metadata: { license: undefined } });
  const { root, entry } = await singleEntry(t, files);
  const recordedPath = 'props/crate/license.json';
  const recordedDigest = sha256Bytes(readFileSync(join(root, ...recordedPath.split('/'))));

  assert.equal(entry.licenseStatusType, 'Declared');
  assert.equal(entry.usabilityType, 'Ready');
  assert.deepEqual(entry.licenseEvidence, [
    { endpointId: 'bank', relativePath: recordedPath, contentDigest: recordedDigest, recordType: 'Json' },
  ]);
  assert.deepEqual(entry.licenseDeclarations, [{ licenseId: 'studio-demo', grantedUses: ['InternalReview'] }]);
  assert.deepEqual(entry.unknowns, []);
});

test('a plain text licence file is evidence only and leaves the asset unknown', async (t) => {
  const files = assetTree({
    withLicense: false,
    metadata: { license: undefined },
    extra: { 'props/crate/License.txt': 'All rights reserved by the original author.\n' },
  });
  const { entry } = await singleEntry(t, files);

  assert.equal(entry.licenseStatusType, 'Unknown');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.deepEqual(
    entry.licenseEvidence.map((record) => [record.relativePath, record.recordType]),
    [['props/crate/License.txt', 'Text']],
  );
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'LicenseNotMachineReadable'));
  assert.ok(entry.unknowns.some((unknown) => unknown.unknownType === 'License'));
  assert.deepEqual(entry.licenseDeclarations, [], 'free text is never parsed into a grant');
});

test('a licence record without granted uses is unknown, not assumed usable', async (t) => {
  const files = assetTree({ license: { licenseId: 'studio-demo' }, metadata: { license: undefined } });
  const { entry } = await singleEntry(t, files);

  assert.equal(entry.licenseStatusType, 'Unknown');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'LicenseDeclarationIncomplete'));
  assert.deepEqual(entry.licenseDeclarations, []);
});

test('two licence records that grant different uses are conflicting and unavailable', async (t) => {
  const files = assetTree({
    metadata: { license: undefined },
    extra: { 'props/crate/license-resale.json': json({ licenseId: 'resale-only', grantedUses: ['Resale'] }) },
  });
  const { entry } = await singleEntry(t, files);

  assert.equal(entry.licenseStatusType, 'Conflicting');
  assert.equal(entry.usabilityType, 'Unavailable');
  assert.equal(entry.licenseDeclarations.length, 2);
  assert.ok(entry.diagnostics.some((diagnostic) => diagnostic.code === 'LicenseConflicting'));
  assert.ok(entry.unknowns.some((unknown) => unknown.unknownType === 'License'));
});

test('a machine readable grant plus a full text record stays declared', async (t) => {
  const files = assetTree({
    metadata: { license: undefined },
    extra: { 'props/crate/License.txt': 'Full licence text.\n' },
  });
  const { entry } = await singleEntry(t, files);

  assert.equal(entry.licenseStatusType, 'Declared');
  assert.equal(entry.usabilityType, 'Ready');
  assert.deepEqual(
    entry.licenseEvidence.map((record) => [record.relativePath, record.recordType]),
    [
      ['props/crate/License.txt', 'Text'],
      ['props/crate/license.json', 'Json'],
    ],
  );
});

test('a declared licence record outside the family directory is used as declared', async (t) => {
  const files = assetTree({
    metadata: { license: { recordPath: '../licences/crate-terms.json' } },
    extra: {
      'props/licences/crate-terms.json': json({
        licenseId: 'studio-demo-internal',
        grantedUses: ['InternalReview', 'Prototype'],
        spdx: 'LicenseRef-Studio-Internal',
      }),
    },
    withLicense: false,
  });
  const { entry } = await singleEntry(t, files);

  assert.equal(entry.licenseStatusType, 'Declared');
  assert.deepEqual(entry.licenseEvidence.map((record) => record.relativePath), ['props/licences/crate-terms.json']);
  assert.deepEqual(entry.licenseDeclarations, [
    {
      licenseId: 'studio-demo-internal',
      grantedUses: ['InternalReview', 'Prototype'],
      spdx: 'LicenseRef-Studio-Internal',
    },
  ]);
});
