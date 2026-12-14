// Positive case 1: stable-identity isolation under reordering, renames and a
// different number of local candidates.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RANDOM_ALGO_VERSION,
  createAttributeStream,
  diffRegionSummaries,
  deriveUnitFloat,
  summarizeRegionTransforms,
} from '../../../sdk/random/index.mjs';
import {
  BRIDGE_REGION_ID,
  FAR_ISLAND_PLANT_COUNT,
  FAR_ISLAND_REGION_ID,
  buildVegetationScene,
  computeBridgeCandidate,
  computeFarIslandPlant,
  regionInstances,
} from './helpers/scenario.mjs';

const baselineScene = buildVegetationScene();
const baselineSummary = summarizeRegionTransforms(baselineScene.instances);
const summaryOf = (scene) => summarizeRegionTransforms(scene.instances);
const regionOf = (summary, regionId) => summary.regions.find((region) => region.regionId === regionId);
const diffOf = (diff, regionId) => diff.regions.find((region) => region.regionId === regionId);

test('positive: 245 far-island plants are summarised by stable identity, not by visit order', () => {
  assert.equal(baselineScene.farIslandCount, FAR_ISLAND_PLANT_COUNT);
  const farIsland = regionOf(baselineSummary, FAR_ISLAND_REGION_ID);
  assert.equal(farIsland.instanceCount, FAR_ISLAND_PLANT_COUNT);
  assert.deepEqual(
    farIsland.instances.map((instance) => instance.instanceId),
    [...farIsland.instances.map((instance) => instance.instanceId)].sort(),
  );
});

test('positive: traversal order, attribute order, candidate count and display names leave the far island bit-identical', () => {
  const variants = [
    buildVegetationScene({ traversalOrder: 'reverse', attributeOrder: 'reverse', displayNameTag: 'renamed' }),
    buildVegetationScene({
      traversalOrder: 'interleaved',
      attributeOrder: 'reverse',
      displayNameTag: 'renamed-again',
      bridgeCandidateCount: 60,
    }),
    buildVegetationScene({ traversalOrder: 'reverse', displayNameTag: 'short-list', bridgeCandidateCount: 32 }),
  ];

  for (const variant of variants) {
    const variantSummary = summaryOf(variant);
    assert.deepEqual(regionOf(variantSummary, FAR_ISLAND_REGION_ID), regionOf(baselineSummary, FAR_ISLAND_REGION_ID));

    const diff = diffRegionSummaries(baselineSummary, variantSummary);
    const farIslandDiff = diffOf(diff, FAR_ISLAND_REGION_ID);
    assert.equal(farIslandDiff.statusType, 'Unchanged');
    assert.deepEqual([...farIslandDiff.instanceDiffs], []);
    assert.deepEqual([...farIslandDiff.addedInstanceIds], []);
    assert.deepEqual([...farIslandDiff.removedInstanceIds], []);
    assert.deepEqual([...farIslandDiff.changedInstanceIds], []);
    assert.ok(diff.unchangedRegionIds.includes(FAR_ISLAND_REGION_ID));
    assert.equal(diff.changedRegionIds.includes(FAR_ISLAND_REGION_ID), false);
    assert.ok(diff.unchangedInstanceCount >= FAR_ISLAND_PLANT_COUNT);

    // The rename really happened, so the summary ignoring it is a decision, not a no-op.
    assert.notEqual(
      regionInstances(variant, FAR_ISLAND_REGION_ID)[0].displayName,
      regionInstances(baselineScene, FAR_ISLAND_REGION_ID)[0].displayName,
    );
  }
});

test('positive: a longer candidate list only adds bridge instances and never moves an existing one', () => {
  const widerScene = buildVegetationScene({ bridgeCandidateCount: 60, displayNameTag: 'wider-list' });
  const widerSummary = summaryOf(widerScene);
  const beforeBridge = regionOf(baselineSummary, BRIDGE_REGION_ID);
  const afterBridge = regionOf(widerSummary, BRIDGE_REGION_ID);
  const afterDigests = new Map(afterBridge.instances.map((entry) => [entry.instanceId, entry.transformDigest]));

  for (const entry of beforeBridge.instances) {
    assert.equal(afterDigests.get(entry.instanceId), entry.transformDigest, entry.instanceId);
  }

  const bridgeDiff = diffOf(diffRegionSummaries(baselineSummary, widerSummary), BRIDGE_REGION_ID);
  assert.equal(bridgeDiff.statusType, 'Changed');
  assert.deepEqual([...bridgeDiff.removedInstanceIds], []);
  assert.deepEqual([...bridgeDiff.changedInstanceIds], []);
  assert.ok(bridgeDiff.addedInstanceIds.length > 0);
  assert.ok(widerScene.bridgeCount > baselineScene.bridgeCount);

  const farIslandDiff = diffOf(diffRegionSummaries(baselineSummary, widerSummary), FAR_ISLAND_REGION_ID);
  assert.equal(farIslandDiff.statusType, 'Unchanged');
});

test('positive: one attribute stream advances only itself', () => {
  const projectSeed = 'cloud-bridge-world-tree/stream-isolation';
  const instanceId = 'island-plant-0042';
  const identityOf = (attributeId) => ({
    algoVersion: RANDOM_ALGO_VERSION,
    projectSeed,
    regionId: FAR_ISLAND_REGION_ID,
    instanceId,
    attributeId,
  });

  const yaw = createAttributeStream(identityOf('scatter.yaw'));
  const scale = createAttributeStream(identityOf('scatter.scale'));
  const yawValues = [];
  for (let draw = 0; draw < 8; draw += 1) yawValues.push(yaw.nextUnitFloat());

  const scaleValues = [];
  for (let draw = 0; draw < 8; draw += 1) {
    scaleValues.push(scale.nextUnitFloat());
    // Consuming the scale stream must not disturb the yaw attribute.
    assert.equal(deriveUnitFloat(identityOf('scatter.yaw'), draw), yawValues[draw]);
  }

  const freshYaw = createAttributeStream(identityOf('scatter.yaw'));
  for (let draw = 0; draw < 8; draw += 1) {
    assert.equal(freshYaw.nextUnitFloat(), yawValues[draw]);
  }
  assert.notDeepEqual(scaleValues, yawValues);
  assert.equal(yaw.drawIndex, 8);
  assert.equal(freshYaw.drawIndex, 8);
});

test('positive: concurrent completion order does not change any far-island digest', async () => {
  const indices = Array.from({ length: 40 }, (_, index) => index + 1).reverse();
  const concurrent = await Promise.all(indices.map(async (index) => {
    await new Promise((resolve) => {
      setTimeout(resolve, index % 3);
    });
    return computeFarIslandPlant(index, {
      attributeOrder: index % 2 === 0 ? 'reverse' : 'forward',
      displayNameTag: 'concurrent',
    });
  }));
  const concurrentSummary = summarizeRegionTransforms(concurrent);
  const sequentialSummary = summarizeRegionTransforms(indices.map((index) => computeFarIslandPlant(index)));
  assert.deepEqual(concurrentSummary, sequentialSummary);
});

test('positive: the whole two-region scene builds concurrently, with failures and renames, to the same summary', async () => {
  const farIslandIndices = Array.from({ length: FAR_ISLAND_PLANT_COUNT }, (_, index) => index + 1).reverse();
  const bridgeIndices = Array.from({ length: 48 }, (_, index) => index + 1);
  const tasks = [
    ...farIslandIndices.map((index) => ({ region: FAR_ISLAND_REGION_ID, index })),
    ...bridgeIndices.map((index) => ({ region: BRIDGE_REGION_ID, index })),
  ];
  const concurrent = await Promise.all(tasks.map(async ({ region, index }) => {
    // Deterministic but uneven completion order; derivation itself stays pure.
    await new Promise((resolve) => {
      setTimeout(resolve, (index * 7) % 5);
    });
    if (region === FAR_ISLAND_REGION_ID) {
      return computeFarIslandPlant(index, { displayNameTag: 'concurrent-full' });
    }
    return computeBridgeCandidate(index, { displayNameTag: 'concurrent-full' });
  }));
  const instances = concurrent.filter((instance) => instance !== null);
  assert.deepEqual(summarizeRegionTransforms(instances), baselineSummary);
});

test('positive: a different project seed changes the far island, proving the identity actually reaches the key', () => {
  const reseeded = buildVegetationScene({ projectSeed: 'cloud-bridge-world-tree/other-seed' });
  const reseededSummary = summarizeRegionTransforms(reseeded.instances);
  assert.notEqual(
    regionOf(reseededSummary, FAR_ISLAND_REGION_ID).regionDigest,
    regionOf(baselineSummary, FAR_ISLAND_REGION_ID).regionDigest,
  );
  assert.equal(reseeded.farIslandCount, FAR_ISLAND_PLANT_COUNT);
});
