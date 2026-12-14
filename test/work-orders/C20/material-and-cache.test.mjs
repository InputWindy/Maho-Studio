import assert from 'node:assert/strict';
import test from 'node:test';

import { planPartialRebuild, verifyProtectedRegionsAndApprovals } from '../../../host/revisions/index.mjs';
import { NOW, PAST, cacheFor, digest, nodeOf, observedMaterial, revisionOf } from './fixtures.mjs';

test('negative 1: an undeclared material whose content changed blocks the candidate', () => {
  const wallV1 = nodeOf({
    nodeId: 'wall',
    version: 'v1',
    observedMaterials: [observedMaterial('textures/stone.png', digest('stone.bytes.v1'))],
  });
  const wallV2 = nodeOf({
    nodeId: 'wall',
    version: 'v2',
    observedMaterials: [observedMaterial('textures/stone.png', digest('stone.bytes.v2'))],
  });
  const previous = revisionOf('rev-1', [wallV1]);
  const next = revisionOf('rev-2', [wallV2]);

  const verification = verifyProtectedRegionsAndApprovals(previous, next);

  assert.equal(verification.statusType, 'Rejected');
  assert.ok(
    verification.blockingFindings.some(
      (finding) =>
        finding.code === 'UndeclaredMaterialDependency' &&
        finding.nodeId === 'wall' &&
        finding.materialId === 'textures/stone.png',
    ),
  );
  const check = verification.materialChecks.find((entry) => entry.nodeId === 'wall');
  assert.equal(check.statusType, 'UndeclaredChanged');
});

test('negative 1b: an undeclared material with identical content is recorded but does not block', () => {
  const material = observedMaterial('textures/stone.png', digest('stone.bytes.v1'));
  const wall = nodeOf({ nodeId: 'wall', version: 'v1', observedMaterials: [material] });
  const previous = revisionOf('rev-1', [wall]);
  const next = revisionOf('rev-2', [wall]);

  const verification = verifyProtectedRegionsAndApprovals(previous, next);

  assert.equal(verification.statusType, 'Verified');
  assert.deepEqual(verification.blockingFindings, []);
  assert.equal(verification.materialChecks[0].statusType, 'UndeclaredUnchanged');
});

test('negative 2: an expired cache entry is refused and blocks reuse', () => {
  const floor = nodeOf({ nodeId: 'floor', version: 'v1' });
  const previous = revisionOf('rev-1', [floor]);
  const next = revisionOf('rev-2', [floor]);
  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(floor, { expiresAt: PAST })],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Blocked');
  assert.deepEqual(plan.reusableNodes, []);
  assert.equal(plan.blockingFindings[0].code, 'StaleCacheEntry');
  assert.equal(plan.blockingFindings[0].reasonType, 'CacheExpired');
  assert.ok(plan.nonReusableNodes.some((entry) => entry.reasonType === 'StaleCacheEntry'));
});

test('negative 2b: a cache entry bound to an old tool or input condition is refused', () => {
  const floor = nodeOf({ nodeId: 'floor', version: 'v1' });
  const previous = revisionOf('rev-1', [floor]);
  const next = revisionOf('rev-2', [floor]);
  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(floor, { computeKeyDigest: digest('old.compute.condition') })],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Blocked');
  assert.equal(plan.blockingFindings[0].code, 'StaleCacheEntry');
  assert.equal(plan.blockingFindings[0].reasonType, 'ComputeKeyDigestChanged');
});

test('negative 2c: a cache entry without a verified content digest is refused', () => {
  const floor = nodeOf({ nodeId: 'floor', version: 'v1' });
  const previous = revisionOf('rev-1', [floor]);
  const next = revisionOf('rev-2', [floor]);
  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(floor, { integrityType: 'Failed' })],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Blocked');
  assert.equal(plan.blockingFindings[0].code, 'StaleCacheEntry');
  assert.equal(plan.blockingFindings[0].reasonType, 'ContentDigestUnverified');
});

test('negative 2d: a variable node is never reusable even with a cache entry', () => {
  const noise = nodeOf({ nodeId: 'noise', version: 'v1', repeatabilityType: 'Variable' });
  const previous = revisionOf('rev-1', [noise]);
  const next = revisionOf('rev-2', [noise]);
  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(noise)],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Planned');
  assert.deepEqual(plan.reusableNodes, []);
  assert.ok(plan.nonReusableNodes.some((entry) => entry.reasonType === 'VariableRepeatability'));
});
