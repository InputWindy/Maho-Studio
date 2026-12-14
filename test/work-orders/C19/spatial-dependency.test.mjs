// Negative case 1: a real change of the bridge support geometry is allowed to
// move bridge instances, but the far island must stay untouched and every
// changed instance must be reported exactly.

import assert from 'node:assert/strict';
import test from 'node:test';
import { diffRegionSummaries, summarizeRegionTransforms } from '../../../sdk/random/index.mjs';
import {
  BRIDGE_REGION_ID,
  FAR_ISLAND_PLANT_COUNT,
  FAR_ISLAND_REGION_ID,
  buildVegetationScene,
} from './helpers/scenario.mjs';

const regionOf = (summary, regionId) => summary.regions.find((region) => region.regionId === regionId);
const diffOf = (diff, regionId) => diff.regions.find((region) => region.regionId === regionId);

test('negative: moving the bridge pier changes bridge instances and is recorded as structured differences', () => {
  const baselineScene = buildVegetationScene();
  const movedScene = buildVegetationScene({ bridgeSupportOffset: 3, displayNameTag: 'moved-support' });
  const before = summarizeRegionTransforms(baselineScene.instances);
  const after = summarizeRegionTransforms(movedScene.instances);
  const diff = diffRegionSummaries(before, after);

  // The independent far island is not allowed to notice the bridge edit at all.
  const farIslandDiff = diffOf(diff, FAR_ISLAND_REGION_ID);
  assert.equal(farIslandDiff.statusType, 'Unchanged');
  assert.deepEqual([...farIslandDiff.instanceDiffs], []);
  assert.equal(farIslandDiff.beforeDigest, farIslandDiff.afterDigest);
  assert.equal(diff.changedRegionIds.includes(FAR_ISLAND_REGION_ID), false);
  assert.ok(diff.unchangedRegionIds.includes(FAR_ISLAND_REGION_ID));

  // The bridge region is genuinely affected: support height and therefore the
  // landing test both moved.
  const beforeBridge = regionOf(before, BRIDGE_REGION_ID);
  const afterBridge = regionOf(after, BRIDGE_REGION_ID);
  const bridgeDiff = diffOf(diff, BRIDGE_REGION_ID);
  assert.equal(bridgeDiff.statusType, 'Changed');
  assert.notEqual(bridgeDiff.beforeDigest, bridgeDiff.afterDigest);
  assert.ok(movedScene.rejectedCandidates > baselineScene.rejectedCandidates);

  const beforeDigests = new Map(beforeBridge.instances.map((entry) => [entry.instanceId, entry.transformDigest]));
  const afterDigests = new Map(afterBridge.instances.map((entry) => [entry.instanceId, entry.transformDigest]));
  const expectedRemoved = [...beforeDigests.keys()].filter((id) => !afterDigests.has(id)).sort();
  const expectedAdded = [...afterDigests.keys()].filter((id) => !beforeDigests.has(id)).sort();
  const expectedChanged = [...beforeDigests.keys()]
    .filter((id) => afterDigests.has(id) && afterDigests.get(id) !== beforeDigests.get(id))
    .sort();

  assert.deepEqual([...bridgeDiff.removedInstanceIds], expectedRemoved);
  assert.deepEqual([...bridgeDiff.addedInstanceIds], expectedAdded);
  assert.deepEqual([...bridgeDiff.changedInstanceIds], expectedChanged);
  assert.ok(expectedRemoved.length > 0);
  assert.ok(expectedChanged.length > 0);
  assert.equal(
    bridgeDiff.instanceDiffs.length,
    expectedRemoved.length + expectedAdded.length + expectedChanged.length,
  );

  // Each record must point at the exact digests on both sides.
  for (const record of bridgeDiff.instanceDiffs) {
    assert.equal(record.beforeDigest, beforeDigests.get(record.instanceId) ?? null, record.instanceId);
    assert.equal(record.afterDigest, afterDigests.get(record.instanceId) ?? null, record.instanceId);
    if (record.changeType === 'Removed') assert.equal(record.afterDigest, null);
    if (record.changeType === 'Added') assert.equal(record.beforeDigest, null);
    if (record.changeType === 'TransformChanged') assert.notEqual(record.beforeDigest, record.afterDigest);
  }

  // Exactly the far island instances are stable; every surviving bridge plant moved.
  assert.equal(diff.unchangedInstanceCount, FAR_ISLAND_PLANT_COUNT);
  assert.equal(
    diff.changedInstanceCount,
    expectedRemoved.length + expectedAdded.length + expectedChanged.length,
  );
});

test('negative: the same bridge edit is reported identically when the scene is rebuilt in another order', () => {
  const first = buildVegetationScene();
  const firstMoved = buildVegetationScene({ bridgeSupportOffset: 3 });
  const second = buildVegetationScene({ traversalOrder: 'reverse', attributeOrder: 'reverse', displayNameTag: 'other-order' });
  const secondMoved = buildVegetationScene({
    traversalOrder: 'interleaved',
    attributeOrder: 'reverse',
    displayNameTag: 'other-order',
    bridgeSupportOffset: 3,
  });

  const firstDiff = diffRegionSummaries(
    summarizeRegionTransforms(first.instances),
    summarizeRegionTransforms(firstMoved.instances),
  );
  const secondDiff = diffRegionSummaries(
    summarizeRegionTransforms(second.instances),
    summarizeRegionTransforms(secondMoved.instances),
  );
  assert.deepEqual(secondDiff, firstDiff);
});
