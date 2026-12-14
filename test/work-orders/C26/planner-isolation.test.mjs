// Work order C26 — candidate identity and the independence of the random streams.
//
// The planner is the layer that makes "edit one region, keep the others" a
// property of the key space instead of a promise about call order. These cases
// attack it the way a real edit would: reorder arrays, change another region's
// candidate count, change one attribute's range and change the exclusion set.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  candidateInstanceId,
  planDigestOf,
  planScatter,
  validateScatterSpec,
  SCATTER_ATTRIBUTE_IDS,
} from '../../../plugins/blender/scatter/index.mjs';
import {
  ISLAND_REGION_ID,
  PLATFORM_REGION_ID,
  approvedAssets,
  baselineSpec,
  catalogEntries,
  modifiedSpec,
} from './fixtures.mjs';

function regionPlan(plan, regionId) {
  const region = plan.regions.find((entry) => entry.regionId === regionId);
  assert.ok(region !== undefined, `the plan has no region ${regionId}`);
  return region;
}

function attributesOf(region) {
  return region.candidates.map((candidate) => ({
    instanceId: candidate.instanceId,
    position: [...candidate.position],
    assetId: candidate.assetId,
    attributes: { ...candidate.attributes },
  }));
}

test('the plan is a pure function of the specification and its array order does not matter', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const first = planScatter(baselineSpec(assets));
  const reordered = baselineSpec(assets);
  reordered.approvedAssets = [...reordered.approvedAssets].reverse();
  reordered.regions = [...reordered.regions].reverse();
  const second = planScatter(reordered);

  assert.equal(planDigestOf(second), planDigestOf(first));
  assert.deepEqual(second.regionIds, ['island-plain', 'platform-terrace']);
  assert.equal(first.candidateCount, 24 + 12);
  assert.deepEqual(attributesOf(regionPlan(second, PLATFORM_REGION_ID)), attributesOf(regionPlan(first, PLATFORM_REGION_ID)));
});

test('candidate identity comes from the slot, never from traversal order or a display name', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const plan = planScatter(baselineSpec(assets));
  const platform = regionPlan(plan, PLATFORM_REGION_ID);
  const island = regionPlan(plan, ISLAND_REGION_ID);

  for (const region of [platform, island]) {
    const ids = region.candidates.map((candidate) => candidate.instanceId);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids, [...ids].sort(), 'candidates must be emitted in stable identity order');
    for (const instanceId of ids) {
      assert.match(instanceId, /^cell-u\d{4,}-v\d{4,}$/);
      assert.equal(instanceId.includes('display'), false);
      assert.equal(instanceId.includes('traversal'), false);
    }
  }
  assert.equal(candidateInstanceId(3, 7), 'cell-u0003-v0007');
  assert.equal(candidateInstanceId(12345, 2), 'cell-u12345-v00002');
});

test('the same slot in two regions is two different instances with different values', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const plan = planScatter(baselineSpec(assets));
  const platform = regionPlan(plan, PLATFORM_REGION_ID);
  const island = regionPlan(plan, ISLAND_REGION_ID);
  const platformFirst = platform.candidates.find((candidate) => candidate.instanceId === 'cell-u0000-v0000');
  const islandFirst = island.candidates.find((candidate) => candidate.instanceId === 'cell-u0000-v0000');
  assert.ok(platformFirst !== undefined && islandFirst !== undefined);
  assert.notDeepEqual({ ...platformFirst.attributes }, { ...islandFirst.attributes });
  assert.equal(platformFirst.objectName, `${PLATFORM_REGION_ID}.cell-u0000-v0000`);
  assert.equal(islandFirst.objectName, `${ISLAND_REGION_ID}.cell-u0000-v0000`);
});

test('changing one region\'s exclusion volumes leaves another region\'s plan untouched', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const baseline = planScatter(baselineSpec(assets));
  const modified = planScatter(modifiedSpec(assets));
  assert.notEqual(planDigestOf(modified), planDigestOf(baseline));
  assert.deepEqual(
    attributesOf(regionPlan(modified, ISLAND_REGION_ID)),
    attributesOf(regionPlan(baseline, ISLAND_REGION_ID)),
  );
  assert.deepEqual(
    attributesOf(regionPlan(modified, PLATFORM_REGION_ID)),
    attributesOf(regionPlan(baseline, PLATFORM_REGION_ID)),
  );
});

test('changing a region\'s candidate count does not move another region\'s candidates', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const baseline = planScatter(baselineSpec(assets));
  const shrunken = baselineSpec(assets);
  const platform = shrunken.regions.find((region) => region.regionId === PLATFORM_REGION_ID);
  platform.candidateRule = { ruleType: 'PoissonDisk', cellCount: [3, 2], jitterFraction: 0.9 };
  platform.attributeRanges.scale = { min: 0.4, max: 2.4 };
  const changed = planScatter(shrunken);

  assert.deepEqual(
    attributesOf(regionPlan(changed, ISLAND_REGION_ID)),
    attributesOf(regionPlan(baseline, ISLAND_REGION_ID)),
  );
  assert.equal(regionPlan(changed, PLATFORM_REGION_ID).candidateCount, 6);
  assert.notEqual(planDigestOf(changed), planDigestOf(baseline));
});

test('one attribute range moves only that attribute of the affected region', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const baseline = planScatter(baselineSpec(assets));
  const wider = baselineSpec(assets);
  const platform = wider.regions.find((region) => region.regionId === PLATFORM_REGION_ID);
  platform.attributeRanges.yawDeg = { min: -180, max: 180 };
  const changed = planScatter(wider);

  const before = new Map(regionPlan(baseline, PLATFORM_REGION_ID).candidates.map((candidate) => [candidate.instanceId, candidate]));
  let yawMoved = 0;
  for (const candidate of regionPlan(changed, PLATFORM_REGION_ID).candidates) {
    const previous = before.get(candidate.instanceId);
    assert.ok(previous !== undefined);
    assert.equal(candidate.attributes.posU, previous.attributes.posU);
    assert.equal(candidate.attributes.posV, previous.attributes.posV);
    assert.equal(candidate.attributes.pitchDeg, previous.attributes.pitchDeg);
    assert.equal(candidate.attributes.rollDeg, previous.attributes.rollDeg);
    assert.equal(candidate.attributes.scale, previous.attributes.scale);
    assert.equal(candidate.attributes.assetChoice, previous.attributes.assetChoice);
    assert.equal(candidate.assetId, previous.assetId);
    assert.deepEqual(candidate.position, previous.position);
    if (candidate.attributes.yawDeg !== previous.attributes.yawDeg) yawMoved += 1;
  }
  assert.ok(yawMoved > 0, 'the widened yaw range must actually move some yaw values');
  assert.deepEqual(
    attributesOf(regionPlan(changed, ISLAND_REGION_ID)),
    attributesOf(regionPlan(baseline, ISLAND_REGION_ID)),
  );
});

test('the declared attribute ids are the ones the plan derives', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const plan = planScatter(validateScatterSpec(baselineSpec(assets)));
  const candidate = regionPlan(plan, PLATFORM_REGION_ID).candidates[0];
  assert.deepEqual(
    Object.keys(candidate.attributes).sort(),
    ['assetChoice', 'pitchDeg', 'posU', 'posV', 'rollDeg', 'scale', 'yawDeg'],
  );
  assert.ok(Object.values(SCATTER_ATTRIBUTE_IDS).every((value) => value.startsWith('scatter.')));

  // Every asset choice is one of the region's approved weights, and the choice
  // is a deterministic unit float.
  const region = validateScatterSpec(baselineSpec(assets)).regions.find((entry) => entry.regionId === PLATFORM_REGION_ID);
  const allowed = new Set(region.attributeRanges.assetWeights.map((entry) => entry.assetId));
  for (const entry of regionPlan(plan, PLATFORM_REGION_ID).candidates) {
    assert.ok(allowed.has(entry.assetId));
    assert.ok(entry.attributes.assetChoice >= 0 && entry.attributes.assetChoice < 1);
  }
  // The scenario deliberately weights two categories of asset in one region.
  const used = new Set(regionPlan(plan, PLATFORM_REGION_ID).candidates.map((entry) => entry.assetId));
  assert.equal(used.size, 2);
});
