// Work order C26 — the pure JavaScript spatial kernel.
//
// This is the half of the work order that must be provable without a DCC: the
// four rejection categories, the support evidence, the density report and the
// zero-drift property on a locally edited surface.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ISLAND_REGION_ID,
  PLATFORM_HEIGHT,
  PLATFORM_REGION_ID,
  PLATFORM_SURFACE,
  ISLAND_SURFACE,
  analyticExclusionScenario,
  approvedAssets,
  baselineSpec,
  baselineSurfaces,
  catalogEntries,
  environmentOf,
  fullyExcludedScenario,
  meshExclusionScenario,
  modifiedSpec,
  modifiedSurfaces,
  noSupportScenario,
  overDenseScenario,
  poissonScenario,
  spacingScenario,
  steepScenario,
  unreachableDensityScenario,
} from './fixtures.mjs';
import {
  diffRegionSummaries,
  evaluateScatterCpu,
  planScatter,
  summarizeRegionTransforms,
} from '../../../plugins/blender/scatter/index.mjs';

const CLEARANCE = 1.6;

function summaryOf(evaluation) {
  return summarizeRegionTransforms(evaluation.instances.map((instance) => ({
    regionId: instance.regionId,
    instanceId: instance.instanceId,
    transform: {
      translation: instance.transform.translation,
      rotation: instance.transform.rotationDeg,
      scale: instance.transform.scale,
    },
  })));
}

function regionOf(evaluation, regionId) {
  return evaluation.regions.find((region) => region.regionId === regionId);
}

function minimumPairDistance(instances) {
  let minimum = Infinity;
  for (let left = 0; left < instances.length; left += 1) {
    for (let right = left + 1; right < instances.length; right += 1) {
      const a = instances[left].transform.translation;
      const b = instances[right].transform.translation;
      minimum = Math.min(minimum, Math.hypot(a[0] - b[0], a[1] - b[1]));
    }
  }
  return minimum;
}

test('the two-region scenario places every candidate on real support with evidence', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const plan = planScatter(baselineSpec(assets));
  const evaluation = evaluateScatterCpu(baselineSpec(assets), environmentOf(baselineSurfaces()), { plan });

  assert.equal(evaluation.statusType, 'Evaluated');
  assert.equal(evaluation.code, 'DensityTargetMet');
  assert.equal(evaluation.instanceCount, 36);
  assert.equal(evaluation.rejectionCounts.total, 0);
  assert.deepEqual([...evaluation.regionIds], ['island-plain', 'platform-terrace']);

  const platform = regionOf(evaluation, PLATFORM_REGION_ID);
  const island = regionOf(evaluation, ISLAND_REGION_ID);
  assert.equal(platform.placedCount, 24);
  assert.equal(island.placedCount, 12);
  assert.equal(platform.densityReport.statusType, 'Met');
  assert.equal(island.densityReport.statusType, 'Met');

  // The same rule drives a plant prototype and a prop prototype in one region.
  const platformAssets = new Set(platform.instances.map((instance) => instance.assetId));
  assert.equal(platformAssets.size, 2);
  assert.deepEqual([...new Set(island.instances.map((instance) => instance.assetId))], [assets.prop.assetId]);

  for (const instance of evaluation.instances) {
    const surface = instance.regionId === PLATFORM_REGION_ID ? PLATFORM_SURFACE : ISLAND_SURFACE;
    const height = instance.regionId === PLATFORM_REGION_ID ? PLATFORM_HEIGHT : 0.9;
    assert.equal(instance.support.objectName, surface);
    assert.ok(instance.support.slopeDeg < 1e-9);
    assert.ok(instance.support.footprintSpread < 1e-9);
    assert.equal(instance.support.supportedSampleCount, instance.support.sampleCount);
    assert.ok(Math.abs(instance.transform.translation[2] - height) <= 1e-9);
    assert.ok(Math.abs(instance.support.hitPoint[2] - height) <= 1e-9);
    assert.ok(instance.attributes.scale >= 0.8 && instance.attributes.scale <= 1.25);
    assert.ok(instance.attributes.yawDeg >= 0 && instance.attributes.yawDeg <= 360);
    assert.ok(instance.attributes.pitchDeg >= -4 && instance.attributes.pitchDeg <= 4);
  }

  // Placements respect the declared clearance in every region.
  assert.ok(minimumPairDistance(platform.instances) >= CLEARANCE - 1e-9);
  assert.ok(minimumPairDistance(island.instances) >= 1.8 - 1e-9);
});

test('a local support edit changes only the edited region (CPU zero drift)', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const baseline = evaluateScatterCpu(baselineSpec(assets), environmentOf(baselineSurfaces()));
  const modified = evaluateScatterCpu(modifiedSpec(assets), environmentOf(modifiedSurfaces()));

  const before = summaryOf(baseline);
  const after = summaryOf(modified);
  const diff = diffRegionSummaries(before, after);

  const islandDiff = diff.regions.find((region) => region.regionId === ISLAND_REGION_ID);
  assert.equal(islandDiff.statusType, 'Unchanged');
  assert.deepEqual([...islandDiff.instanceDiffs], []);
  assert.equal(islandDiff.beforeDigest, islandDiff.afterDigest);
  assert.deepEqual([...diff.unchangedRegionIds], [ISLAND_REGION_ID]);

  const platformDiff = diff.regions.find((region) => region.regionId === PLATFORM_REGION_ID);
  assert.equal(platformDiff.statusType, 'Changed');
  assert.ok(platformDiff.changedInstanceIds.length > 0);
  assert.ok(platformDiff.removedInstanceIds.length > 0);
  assert.deepEqual([...platformDiff.addedInstanceIds], []);

  // Every removed candidate is exactly a candidate the real geometry rejected,
  // with a recorded reason and its evidence.
  const modifiedPlatform = regionOf(modified, PLATFORM_REGION_ID);
  const rejectedIds = modifiedPlatform.rejections.map((rejection) => rejection.instanceId).sort();
  assert.deepEqual([...platformDiff.removedInstanceIds], rejectedIds);
  assert.equal(modifiedPlatform.rejectionCounts.total, rejectedIds.length);
  assert.ok(modifiedPlatform.rejectionCounts.NoSupport > 0);
  assert.ok(modifiedPlatform.rejectionCounts.ExclusionVolumeHit > 0);
  for (const rejection of modifiedPlatform.rejections) {
    assert.ok(['NoSupport', 'SlopeExceeded', 'ExclusionVolumeHit', 'SpacingOrOverlapConflict'].includes(rejection.code));
    assert.equal(typeof rejection.detailType, 'string');
    assert.equal(typeof rejection.message, 'string');
    assert.ok(Array.isArray(rejection.position));
  }

  // The raise moved every surviving platform instance by the declared delta; the
  // island instances kept their exact transform digests.
  const beforeIsland = before.regions.find((region) => region.regionId === ISLAND_REGION_ID);
  const afterIsland = after.regions.find((region) => region.regionId === ISLAND_REGION_ID);
  assert.deepEqual(afterIsland.instances, beforeIsland.instances);

  const beforePlatform = new Map(
    before.regions
      .find((region) => region.regionId === PLATFORM_REGION_ID)
      .instances.map((entry) => [entry.instanceId, entry.transformDigest]),
  );
  for (const instance of modifiedPlatform.instances) {
    if (!beforePlatform.has(instance.instanceId)) continue;
    assert.notEqual(instance.support.objectName, null);
    assert.equal(instance.transform.translation[2], PLATFORM_HEIGHT + 0.6);
  }

  // Density is still met, so the edit is a genuine change, not a failure.
  assert.equal(modified.statusType, 'Evaluated');
  assert.equal(modifiedPlatform.densityReport.statusType, 'Met');
});

test('negative: without support under the region every candidate is NoSupport and nothing floats', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = noSupportScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);

  assert.equal(evaluation.instanceCount, 0);
  assert.equal(evaluation.statusType, 'Incomplete');
  assert.equal(evaluation.code, 'DensityTargetUnmet');
  const region = evaluation.regions[0];
  assert.equal(region.rejectionCounts.NoSupport, region.candidateCount);
  assert.equal(region.rejectionCounts.total, region.candidateCount);
  assert.equal(region.rejectionDetailCounts.NoSurfaceUnderFootprint, region.candidateCount);
  assert.deepEqual(region.instances, []);
  assert.ok(evaluation.diagnostics.some((diagnostic) => diagnostic.code === 'DensityTargetUnmet'));
  assert.equal(region.densityReport.statusType, 'Unmet');
});

test('negative: an exclusion that covers the whole region leaves no instance and no fake density', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = fullyExcludedScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);

  assert.equal(evaluation.instanceCount, 0);
  const region = evaluation.regions[0];
  assert.equal(region.rejectionCounts.ExclusionVolumeHit, region.candidateCount);
  assert.equal(region.rejectionCounts.SpacingOrOverlapConflict, 0);
  assert.equal(region.rejectionDetailCounts.InsideExclusionVolume, region.candidateCount);
  assert.deepEqual(region.instances, []);
  assert.equal(region.densityReport.statusType, 'Unmet');
  assert.equal(evaluation.code, 'DensityTargetUnmet');
});

test('negative: a surface steeper than the limit is refused by the slope gate', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = steepScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);

  assert.equal(evaluation.instanceCount, 0);
  const region = evaluation.regions[0];
  assert.equal(region.rejectionCounts.SlopeExceeded, region.candidateCount);
  assert.equal(region.rejectionDetailCounts.NormalSlopeExceeded, region.candidateCount);
  for (const rejection of region.rejections) {
    assert.equal(rejection.code, 'SlopeExceeded');
    assert.ok(rejection.slopeDeg > rejection.maxSlopeDeg);
  }
});

test('a lattice closer than the clearance keeps the declared spacing', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = spacingScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.ok(region.rejectionCounts.SpacingOrOverlapConflict > 0);
  assert.equal(region.rejectionDetailCounts.PlacedInstanceConflict, region.rejectionCounts.SpacingOrOverlapConflict);
  assert.ok(region.placedCount > 0);
  assert.ok(minimumPairDistance(region.instances) >= 3.5 - 1e-9);
  assert.equal(region.placedCount + region.rejectionCounts.total, region.candidateCount);
});

test('the Poisson candidate field is thinned by stable dart throwing', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = poissonScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.ok(region.rejectionDetailCounts.CandidateThinning > 0);
  assert.equal(region.rejectionCounts.SpacingOrOverlapConflict, region.rejectionDetailCounts.CandidateThinning);
  assert.ok(minimumPairDistance(region.instances) >= 5 - 1e-9);
});

test('an unreachable density target is reported, never filled', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = unreachableDensityScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.equal(evaluation.statusType, 'Incomplete');
  assert.equal(evaluation.code, 'DensityTargetUnmet');
  assert.equal(region.placedCount, 6);
  assert.equal(region.rejectionCounts.total, 0, 'the shortfall must not be reported as rejections');
  assert.equal(region.densityReport.statusType, 'Unmet');
  assert.equal(region.densityReport.requiredCount, 60);
  assert.equal(region.densityReport.shortfall, 54);
  assert.ok(evaluation.diagnostics[0].message.includes('instead of being filled'));
});

test('a declared maximum density is reported, never satisfied by thinning the placement', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = overDenseScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.equal(region.placedCount, 6);
  assert.equal(region.rejectionCounts.total, 0, 'no instance may be dropped to satisfy a declared maximum');
  assert.equal(region.densityReport.statusType, 'Exceeded');
  assert.equal(region.densityReport.maximumCount, 3);
  assert.equal(region.densityReport.exceededBy, 3);
  assert.equal(evaluation.statusType, 'Incomplete');
  assert.equal(evaluation.code, 'DensityTargetExceeded');
  assert.ok(evaluation.diagnostics.some((diagnostic) => diagnostic.code === 'DensityTargetExceeded'));
});

test('a scene-mesh exclusion rejects the candidates whose footprint meets it', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = meshExclusionScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.equal(region.rejectionCounts.ExclusionVolumeHit, 4);
  assert.equal(region.rejectionDetailCounts.FootprintIntersectsExclusion, 4);
  assert.equal(region.placedCount, 20);
  for (const rejection of region.rejections) {
    assert.ok(Math.abs(rejection.position[0] - 6) <= 1e-9);
    assert.ok(rejection.exclusionDistance <= 0.45 + 1e-9);
  }
  assert.equal(region.densityReport.statusType, 'Met');
});

test('cylinder and sphere exclusions are queried analytically', async (t) => {
  const entries = await catalogEntries(t);
  const scenario = analyticExclusionScenario(approvedAssets(entries));
  const evaluation = evaluateScatterCpu(scenario.spec, scenario.scene);
  const region = evaluation.regions[0];

  assert.equal(region.rejectionCounts.ExclusionVolumeHit, 2);
  assert.equal(region.rejectionDetailCounts.InsideExclusionVolume, 2);
  assert.equal(region.placedCount, 22);
  const types = new Set(region.rejections.map((rejection) => rejection.exclusionType));
  assert.deepEqual([...types].sort(), ['Cylinder', 'Sphere']);
  assert.equal(region.densityReport.statusType, 'Met');
});

test('the evaluation is deterministic across repeated runs', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const first = evaluateScatterCpu(modifiedSpec(assets), environmentOf(modifiedSurfaces()));
  const second = evaluateScatterCpu(modifiedSpec(assets), environmentOf(modifiedSurfaces()));
  assert.equal(first.planDigest, second.planDigest);
  assert.equal(first.specDigest, second.specDigest);
  assert.deepEqual(
    first.instances.map((instance) => instance.transform),
    second.instances.map((instance) => instance.transform),
  );
  assert.deepEqual(first.rejectionCounts, second.rejectionCounts);
});
