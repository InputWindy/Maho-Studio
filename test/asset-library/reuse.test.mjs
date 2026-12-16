import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PROTOCOL_V1, canonicalDigest, canonicalize, checkContractSet, checkOutputs, computeRef,
  sha256Bytes, sha256Utf8,
} from '../../sdk/index.mjs';
import { buildAssetCatalog, createLocalFileRepository } from '../../plugins/asset-library/catalog/index.mjs';
import {
  approvalSubject, batchType, contracts, createReuseExecutor, manifest, operator, planAssetReuse, reviewAssetSources,
} from '../../plugins/asset-library/reuse/index.mjs';

const request = (assetId, mountId, revision = '1') =>
  ({ assetId, mountId, revision, requirements: { unit: 'metre', sockets: ['top'] } });
const single = (batch) => planAssetReuse(batch).decisions[0];

async function inventory(t, names = ['lamp']) {
  const rootDir = mkdtempSync(join(tmpdir(), 'asset-planning-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const repository = createLocalFileRepository({ endpointId: 'fixtures', rootDir });
  assert.equal(repository.statusType, 'Ok');
  const repositories = [repository.value];
  for (const name of names) {
    writeFileSync(join(rootDir, name), name);
    writeFileSync(join(rootDir, name + '.asset.json'), JSON.stringify({
      descriptorVersion: 1, primaryPath: name, assetName: name, formatType: 'sample',
      license: { recordPath: 'license.json' },
    }));
  }
  writeFileSync(join(rootDir, 'license.json'), JSON.stringify({ licenseId: 'Lab', grantedUses: ['Lab'] }));
  const scan = await buildAssetCatalog(repositories);
  assert.equal(scan.statusType, 'Ok');
  const catalog = scan.value;
  assert.equal(catalog.assets.length, names.length);
  const review = await reviewAssetSources(catalog, repositories);
  const candidates = catalog.assets.map((entry) => ({
    assetId: entry.displayName, revision: '1', requirements: request('', '').requirements,
    catalogAssetId: entry.assetId,
    approval: {
      decisionType: 'Approved', producer: 'maker', reviewer: 'curator',
      evidenceDigest: sha256Utf8('signed'), subject: approvalSubject(request(entry.displayName, 'a'), entry, 'Lab'),
    },
  }));
  const scope = { statusType: 'Complete', catalogDigest: catalog.catalogDigest, evidenceDigest: sha256Utf8('survey') };
  const batch = { catalog, review, scope, candidates, intendedUse: 'Lab', requests: [request('lamp', 'a')] };
  return { batch, repositories, rootDir };
}

test('one order per revision retains all subscribers, then approved stock satisfies both', async (t) => {
  const { batch } = await inventory(t);
  const requests = [request('case', 'c'), request('case', 'a'), request('lamp', 'b')];
  const plan = planAssetReuse({ ...batch, requests });
  assert.deepEqual(plan.decisions.map((item) => [item.decisionType, item.mounts]), [
    ['Create', ['a', 'c']], ['Reuse', ['b']],
  ]);
  assert.deepEqual(plan, planAssetReuse({ ...batch, requests: requests.toReversed() }));
  const second = await inventory(t, ['lamp', 'case']);
  const replanned = planAssetReuse({ ...second.batch, requests });
  assert.deepEqual(replanned.decisions.map((item) => item.decisionType), ['Reuse', 'Reuse']);
  assert.deepEqual(replanned, planAssetReuse({
    ...second.batch, requests: requests.toReversed(), candidates: second.batch.candidates.toReversed(),
  }));
  const versions = planAssetReuse({ ...batch, requests: [request('lamp', 'a'), request('lamp', 'b', '2')] });
  assert.deepEqual(versions.decisions.map((item) => item.decisionType), ['Reuse', 'Create']);
});

test('conflicting requirements never merge, duplicate mount IDs and unknown hard fields fail closed', async (t) => {
  const { batch } = await inventory(t);
  assert.throws(() => planAssetReuse({ ...batch, requests: [...batch.requests, request('case', 'a')] }), /Duplicate/);
  const different = { ...request('lamp', 'b'), requirements: { unit: 'foot' } };
  assert.equal(single({ ...batch, requests: [different] }).reasonType, 'RequirementsMismatch');
  batch.requests.push(different);
  assert.equal(single(batch).reasonType, 'ConflictingRequirements');
  assert.deepEqual(single(batch), single({ ...batch, requests: batch.requests.toReversed() }));
  different.appearance = 'red';
  assert.throws(() => planAssetReuse(batch), /request/);
});

test('zero results, unclassified inventory and incomplete scope are never absence evidence', async (t) => {
  const empty = await inventory(t, []);
  assert.equal(single(empty.batch).reasonType, 'IncompleteInventory');
  const { batch } = await inventory(t);
  assert.equal(single({ ...batch, candidates: [] }).reasonType, 'IncompleteInventory');
  batch.requests = [request('other', 'a')];
  assert.equal(single({ ...batch, scope: null }).reasonType, 'IncompleteInventory');
  assert.equal(single({ ...batch, review: { reviews: [] } }).reasonType, 'IncompleteInventory');
  batch.scope.statusType = 'Partial';
  assert.equal(single(batch).reasonType, 'IncompleteInventory');
});

test('ambiguity, incompatible grants, missing approval and self-review are distinguished', async (t) => {
  const { batch } = await inventory(t, ['lamp', 'case']);
  assert.equal(single({ ...batch, intendedUse: 'Publish' }).reasonType, 'UseDenied');
  const choice = batch.candidates.find((item) => item.assetId === 'lamp');
  const alternate = batch.candidates.find((item) => item.assetId === 'case');
  choice.approval.reviewer = choice.approval.producer;
  assert.equal(single(batch).reasonType, 'IndependentReviewRequired');
  choice.approval.subject = sha256Utf8('old');
  assert.equal(single(batch).reasonType, 'ApprovalChanged');
  choice.approval = null;
  assert.equal(single(batch).reasonType, 'ApprovalMissing');
  alternate.assetId = 'lamp';
  assert.equal(single(batch).reasonType, 'AmbiguousSource');
});

test('re-reading changed content, metadata or rights blocks reuse and new work', async (t) => {
  for (const path of ['lamp', 'lamp.asset.json', 'license.json']) {
    const { batch, rootDir, repositories } = await inventory(t);
    assert.equal(single(batch).decisionType, 'Reuse');
    writeFileSync(join(rootDir, path), 'changed');
    const review = await reviewAssetSources(batch.catalog, repositories);
    assert.equal(review.reviews[0].statusType, 'Rejected');
    assert.equal(single({ ...batch, review }).reasonType, 'SourceChanged');
    assert.equal(single({ ...batch, review, requests: [request('other', 'a')] }).reasonType, 'IncompleteInventory');
    assert.equal(single(batch).decisionType, 'Reuse', 'the compute step does not observe ambient files');
  }
});

test('protocol contract and executor bind the reviewed bytes to a sealed plan', async (t) => {
  assert.equal(checkContractSet(contracts).statusType, 'Ok');
  const { batch } = await inventory(t);
  const environment = sha256Utf8('test');
  const bytes = Buffer.from(canonicalize(batch));
  const artifact = { content: sha256Bytes(bytes), bytes: bytes.length, dependencies: [] };
  const store = {
    async readArtifact() { return { bytes }; },
    async sealArtifact(output, dependencies) {
      assert.deepEqual(JSON.parse(new TextDecoder().decode(output)), planAssetReuse(batch));
      return { content: sha256Bytes(output), bytes: output.length, dependencies };
    },
  };
  const executor = createReuseExecutor({ environment, store });
  const offerId = manifest.offers[0].offerId;
  const session = await executor.hello({ protocols: [PROTOCOL_V1], maxFrameBytes: 8192 });
  assert.equal(session.manifest, canonicalDigest(manifest));
  assert.equal((await executor.probe(offerId)).availabilityType, 'Ready');
  const invocation = {
    provider: { offerId, manifest: session.manifest, environment, packageDigest: sha256Utf8('pkg') },
    operator: computeRef(operator), inputs: { batch: { storageType: 'Artifact', type: computeRef(batchType), artifact } },
    effectType: 'Compute',
  };
  const { statusType, ...output } = await executor.execute({ invocation });
  assert.equal(statusType, 'Produced', JSON.stringify(output));
  assert.equal(checkOutputs(operator, output, contracts).statusType, 'Ok');
  assert.deepEqual(output.outputs.plan.artifact.dependencies, []);
  assert.equal(output.outputs.plan.artifact.content, canonicalDigest(planAssetReuse(batch)));
  bytes[0] ^= 1;
  const failure = await executor.execute({ invocation });
  assert.equal(failure.statusType, 'Failed');
  assert.match(failure.diagnostics[0].message, /identity mismatch/);
});
