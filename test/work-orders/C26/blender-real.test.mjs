// Work order C26 — the half that requires a real Blender.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// Every real case builds into a directory whose path contains a space and a
// Chinese segment, and every assertion is made against the *independent readback
// process*, never against the scatter process's own word. When no Blender is
// reachable this file still asserts one honest case: the answer is `ToolMissing`
// and nothing is fabricated. That fallback is an assertion, not a skip.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  detectBlenderBinary,
  executeBlenderBuild,
} from '../../../plugins/blender/session/index.mjs';
import {
  diffRegionSummaries,
  executeScatter,
} from '../../../plugins/blender/scatter/index.mjs';
import {
  ISLAND_REGION_ID,
  ISLAND_SURFACE,
  PLATFORM_HEIGHT,
  PLATFORM_REGION_ID,
  PLATFORM_SURFACE,
  PROTOTYPE_RECIPE,
  SURFACE_EDITS,
  analyticExclusionScenario,
  approvedAssets,
  baselineSpec,
  baselineSurfaces,
  blendFileAssets,
  catalogEntries,
  environmentOf,
  fullyExcludedScenario,
  meshExclusionScenario,
  missingPrototypeAssets,
  modifiedSpec,
  modifiedSurfaces,
  noSupportScenario,
  temporaryDirectory,
} from './fixtures.mjs';

const TIMEOUT_MS = 300000;

function sceneDirectory(container, label) {
  // A space and a Chinese segment, every time: the argument vector must never
  // depend on shell quoting.
  return path.join(container, '散布 输出', label);
}

function readbackInstanceOf(result, regionId, instanceId) {
  return result.readback.instances.find(
    (entry) => entry.regionId === regionId && entry.instanceId === instanceId,
  );
}

function instanceIds(instances) {
  return instances.map((entry) => entry.instanceId).sort();
}

function differenceRegionIds(diff, regionId) {
  return diff.regions.find((region) => region.regionId === regionId);
}

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;

  test('real: two asset categories scatter onto real support, and a local surface edit leaves the other region bit-identical', async (t) => {
    const container = temporaryDirectory(t, 'real positive');
    const entries = await catalogEntries(t);
    const assets = approvedAssets(entries);

    const baselineDirectory = sceneDirectory(container, 'baseline');
    const baseline = await executeScatter({
      spec: baselineSpec(assets),
      scene: environmentOf(baselineSurfaces()),
      outputDirectory: baselineDirectory,
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });
    assert.equal(baseline.statusType, 'Produced', JSON.stringify(baseline.diagnostics));
    assert.equal(baseline.code, 'Verified');
    assert.equal(baseline.nativeExecuted, true);
    assert.equal(baseline.verification.statusType, 'Verified');
    assert.equal(baseline.verification.failedCount, 0);
    assert.equal(baseline.verification.warningCount, 0);
    assert.ok(existsSync(path.join(baselineDirectory, 'scatter.blend')));
    assert.equal(baseline.readback.instances.length, 36);
    assert.equal(baseline.readback.fileSha256, baseline.targetSha256);

    // Two independent processes: the scatter process and the readback process,
    // each launched with the three isolation flags injected by the process port.
    assert.equal(baseline.commands.length, 2);
    assert.deepEqual(baseline.commands.map((entry) => entry.roleType), ['Build', 'Readback']);
    for (const command of baseline.commands) {
      assert.deepEqual(command.argv.slice(0, 5), [
        '--background',
        '--factory-startup',
        '--disable-autoexec',
        '--python-exit-code',
        '3',
      ]);
      assert.equal(command.shell, false);
    }
    assert.equal(baseline.processResults.length, 2);
    assert.equal(baseline.processResults[0].roleType, 'Build');
    assert.equal(baseline.processResults[1].roleType, 'Readback');
    // The readback opens the saved project *before* running its own script, so
    // it cannot observe the scatter process's in-memory state.
    const readbackArgv = baseline.commands[1].argv;
    const readbackBlendIndex = readbackArgv.findIndex((entry) => entry.endsWith('scatter.blend'));
    const readbackPythonIndex = readbackArgv.indexOf('--python');
    assert.ok(readbackBlendIndex > 0 && readbackBlendIndex < readbackPythonIndex);

    // The saved project really contains one Scatter/<regionId> collection per
    // region, and linked mesh data: two mesh datablocks for 36 instances.
    const collectionPaths = baseline.readback.collections.map((entry) => entry.path).sort();
    assert.ok(collectionPaths.includes(`Scatter/${PLATFORM_REGION_ID}`));
    assert.ok(collectionPaths.includes(`Scatter/${ISLAND_REGION_ID}`));
    assert.equal(baseline.readback.sharedMeshData.length, 2);
    for (const block of baseline.readback.sharedMeshData) {
      assert.equal(block.users, block.instanceCount);
      assert.ok(block.instanceCount > 1);
    }
    const platformAssets = new Set(
      baseline.readback.instances
        .filter((entry) => entry.regionId === PLATFORM_REGION_ID)
        .map((entry) => entry.assetId),
    );
    assert.equal(platformAssets.size, 2, 'the same rule must drive both asset categories in one region');

    // Every readback instance carries the stable properties and its support.
    for (const entry of baseline.readback.instances) {
      assert.equal(typeof entry.instanceId, 'string');
      assert.match(entry.instanceId, /^cell-u\d{4,}-v\d{4,}$/);
      assert.deepEqual([...entry.collectionPaths], [`Scatter/${entry.regionId}`]);
      assert.equal(entry.supportObject, entry.regionId === PLATFORM_REGION_ID ? PLATFORM_SURFACE : ISLAND_SURFACE);
      assert.equal(entry.supportZ, entry.regionId === PLATFORM_REGION_ID ? PLATFORM_HEIGHT : 0.9);
      assert.equal(entry.translation[2], entry.supportZ);
      assert.ok(entry.meshUsers >= 1);
    }

    // The independent readback and the CPU kernel agree on the accepted set.
    const baselineCpuIds = instanceIds(baseline.cpuEvaluation.instances);
    assert.deepEqual(instanceIds(baseline.readback.instances), baselineCpuIds);

    const modifiedDirectory = sceneDirectory(container, 'modified');
    const modified = await executeScatter({
      spec: modifiedSpec(assets),
      scene: environmentOf(modifiedSurfaces()),
      outputDirectory: modifiedDirectory,
      baselineBlendPath: path.join(baselineDirectory, 'scatter.blend'),
      surfaceEdits: SURFACE_EDITS,
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });
    assert.equal(modified.statusType, 'Produced', JSON.stringify(modified.diagnostics));
    assert.equal(modified.verification.statusType, 'Verified');
    assert.equal(modified.summary.surfaceEdits.length, 2);
    const raise = modified.summary.surfaceEdits.find((entry) => entry.editType === 'Raise');
    const hole = modified.summary.surfaceEdits.find((entry) => entry.editType === 'Hole');
    assert.equal(raise.deltaZ, 0.6);
    assert.ok(hole.removedFaceCount > 0);

    // The reopened project really contains the raised platform and the hole.
    const raised = readbackInstanceOf(modified, PLATFORM_REGION_ID, modified.summary.regions
      .find((region) => region.regionId === PLATFORM_REGION_ID).instances[0].instanceId);
    assert.equal(raised.supportZ, PLATFORM_HEIGHT + 0.6);
    const islandInstance = modified.summary.regions
      .find((region) => region.regionId === ISLAND_REGION_ID).instances[0];
    assert.equal(readbackInstanceOf(modified, ISLAND_REGION_ID, islandInstance.instanceId).supportZ, 0.9);

    // Zero drift: the untouched region is bit-identical, the edited one is not.
    const diff = diffRegionSummaries(baseline.readbackSummary, modified.readbackSummary);
    const islandDiff = differenceRegionIds(diff, ISLAND_REGION_ID);
    assert.equal(islandDiff.statusType, 'Unchanged');
    assert.equal(islandDiff.beforeDigest, islandDiff.afterDigest);
    assert.deepEqual([...islandDiff.instanceDiffs], []);
    assert.deepEqual([...diff.unchangedRegionIds], [ISLAND_REGION_ID]);
    assert.equal(diff.unchangedInstanceCount, 12);

    const platformDiff = differenceRegionIds(diff, PLATFORM_REGION_ID);
    assert.equal(platformDiff.statusType, 'Changed');
    assert.deepEqual([...platformDiff.addedInstanceIds], []);
    assert.ok(platformDiff.changedInstanceIds.length > 0);
    assert.ok(platformDiff.removedInstanceIds.length > 0);

    // Exactly the candidates the real geometry rejected disappear, each with a
    // recorded reason: the hole gives NoSupport, the new volume gives
    // ExclusionVolumeHit, and the raise moves every survivor.
    const platformRegion = modified.summary.regions.find((region) => region.regionId === PLATFORM_REGION_ID);
    const rejectionIds = platformRegion.rejections.map((entry) => entry.instanceId).sort();
    assert.deepEqual([...platformDiff.removedInstanceIds], rejectionIds);
    assert.ok(platformRegion.rejectionCounts.NoSupport > 0);
    assert.ok(platformRegion.rejectionCounts.ExclusionVolumeHit > 0);
    assert.equal(platformRegion.rejectionCounts.total, rejectionIds.length);
    for (const rejection of platformRegion.rejections) {
      assert.ok(['NoSupport', 'SlopeExceeded', 'ExclusionVolumeHit', 'SpacingOrOverlapConflict'].includes(rejection.code));
      assert.equal(typeof rejection.detailType, 'string');
      assert.ok(Array.isArray(rejection.position));
    }
    // The hole is where the surface edit put it.
    for (const rejection of platformRegion.rejections.filter((entry) => entry.code === 'NoSupport')) {
      assert.ok(Math.abs(rejection.position[0] - 12) <= 5.5 / 2 + 1.2);
      assert.ok(Math.abs(rejection.position[1] - 8) <= 4 / 2 + 1.2);
    }
    assert.equal(platformRegion.densityReport.statusType, 'Met');
    assert.equal(modified.cpuEvaluation.regions
      .find((region) => region.regionId === PLATFORM_REGION_ID).placedCount, platformRegion.placedCount);
    assert.deepEqual(
      instanceIds(modified.readback.instances),
      instanceIds(modified.cpuEvaluation.instances),
    );
  });

  test('real: mesh, cylinder and sphere exclusions are honored in the native path', async (t) => {
    const container = temporaryDirectory(t, 'real exclusions');
    const entries = await catalogEntries(t);
    const assets = approvedAssets(entries);

    const meshScenario = meshExclusionScenario(assets);
    const meshResult = await executeScatter({
      spec: meshScenario.spec,
      scene: meshScenario.scene,
      outputDirectory: sceneDirectory(container, 'mesh'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });
    assert.equal(meshResult.statusType, 'Produced', JSON.stringify(meshResult.diagnostics));
    const meshRegion = meshResult.summary.regions[0];
    assert.equal(meshRegion.placedCount, 20);
    assert.equal(meshRegion.rejectionCounts.ExclusionVolumeHit, 4);
    assert.equal(meshRegion.rejectionDetailCounts.FootprintIntersectsExclusion, 4);
    assert.equal(meshResult.readback.instances.length, 20);
    assert.deepEqual(instanceIds(meshResult.readback.instances), instanceIds(meshResult.cpuEvaluation.instances));

    const analyticScenario = analyticExclusionScenario(assets);
    const analyticResult = await executeScatter({
      spec: analyticScenario.spec,
      scene: analyticScenario.scene,
      outputDirectory: sceneDirectory(container, 'analytic'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });
    assert.equal(analyticResult.statusType, 'Produced', JSON.stringify(analyticResult.diagnostics));
    const analyticRegion = analyticResult.summary.regions[0];
    assert.equal(analyticRegion.placedCount, 22);
    assert.equal(analyticRegion.rejectionCounts.ExclusionVolumeHit, 2);
    assert.deepEqual(
      [...new Set(analyticRegion.rejections.map((entry) => entry.exclusionType))].sort(),
      ['Cylinder', 'Sphere'],
    );
    assert.deepEqual(instanceIds(analyticResult.readback.instances), instanceIds(analyticResult.cpuEvaluation.instances));
  });

  test('real: without support under the region nothing is placed and no instance floats', async (t) => {
    const container = temporaryDirectory(t, 'real no support');
    const entries = await catalogEntries(t);
    const scenario = noSupportScenario(approvedAssets(entries));
    const result = await executeScatter({
      spec: scenario.spec,
      scene: scenario.scene,
      outputDirectory: sceneDirectory(container, 'run'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });

    assert.equal(result.statusType, 'Incomplete');
    assert.equal(result.code, 'DensityTargetUnmet');
    assert.equal(result.verification.statusType, 'Verified');
    assert.equal(result.readback.instances.length, 0);
    const region = result.summary.regions[0];
    assert.equal(region.placedCount, 0);
    assert.equal(region.rejectionCounts.NoSupport, region.candidateCount);
    assert.equal(region.rejectionCounts.total, region.candidateCount);
    assert.equal(region.densityReport.statusType, 'Unmet');
    assert.ok(result.diagnostics.some((entry) => entry.code === 'DensityTargetUnmet'));
    assert.deepEqual([...result.groundingEvidence], []);
  });

  test('real: a region covered by an exclusion volume reports the rejection and the unmet density', async (t) => {
    const container = temporaryDirectory(t, 'real excluded');
    const entries = await catalogEntries(t);
    const scenario = fullyExcludedScenario(approvedAssets(entries));
    const result = await executeScatter({
      spec: scenario.spec,
      scene: scenario.scene,
      outputDirectory: sceneDirectory(container, 'run'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });

    assert.equal(result.statusType, 'Incomplete');
    assert.equal(result.code, 'DensityTargetUnmet');
    assert.equal(result.readback.instances.length, 0);
    const region = result.summary.regions[0];
    assert.equal(region.rejectionCounts.ExclusionVolumeHit, region.candidateCount);
    assert.equal(region.rejectionDetailCounts.InsideExclusionVolume, region.candidateCount);
    assert.equal(region.densityReport.statusType, 'Unmet');
    assert.ok(region.densityReport.shortfall > 0);
  });

  test('real: a prototype project that does not exist is refused instead of substituted', async (t) => {
    const container = temporaryDirectory(t, 'real missing prototype');
    const entries = await catalogEntries(t);
    const assets = missingPrototypeAssets(approvedAssets(entries), container);
    const result = await executeScatter({
      spec: baselineSpec(assets),
      scene: environmentOf(baselineSurfaces()),
      outputDirectory: sceneDirectory(container, 'run'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });

    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'PrototypeBlendMissing');
    assert.equal(result.summary.errorType, 'PrototypeBlendMissing');
    assert.equal(result.readback, null);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'PrototypeBlendMissing'));
    assert.equal(result.processResults.length, 1, 'the readback must not run after a failed scatter');
  });

  test('real: an approved prototype is appended from a real project and shared as linked mesh data', async (t) => {
    const container = temporaryDirectory(t, 'real library prototype');
    const entries = await catalogEntries(t);
    const library = await executeBlenderBuild({
      recipe: PROTOTYPE_RECIPE,
      outputDirectory: sceneDirectory(container, '原型'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });
    assert.equal(library.statusType, 'Produced', JSON.stringify(library.diagnostics));
    const assets = blendFileAssets(approvedAssets(entries), library.targetPath, 'ScatterPrototypeSource', 1.4);
    const result = await executeScatter({
      spec: baselineSpec(assets),
      scene: environmentOf(baselineSurfaces()),
      outputDirectory: sceneDirectory(container, '散布'),
      blenderPath,
      timeoutMs: TIMEOUT_MS,
    });

    assert.equal(result.statusType, 'Produced', JSON.stringify(result.diagnostics));
    assert.equal(result.verification.statusType, 'Verified');
    assert.equal(result.readback.instances.length, 36);
    const plantInstances = result.readback.instances.filter((entry) => entry.assetId === assets.plant.assetId);
    assert.ok(plantInstances.length > 0);
    const meshNames = new Set(plantInstances.map((entry) => entry.meshDataName));
    assert.equal(meshNames.size, 1);
    const block = result.readback.sharedMeshData.find((entry) => entry.meshDataName === [...meshNames][0]);
    assert.equal(block.users, plantInstances.length);
    assert.equal(block.instanceCount, plantInstances.length);
  });
} else {
  test('real: with no reachable Blender the scatter reports the missing tool honestly', async (t) => {
    const container = temporaryDirectory(t, 'real missing tool');
    const entries = await catalogEntries(t);
    let spawnCount = 0;
    const runner = async () => {
      spawnCount += 1;
      throw new Error('no process may start when no Blender executable was found');
    };
    const result = await executeScatter({
      spec: baselineSpec(approvedAssets(entries)),
      scene: environmentOf(baselineSurfaces()),
      outputDirectory: sceneDirectory(container, 'run'),
      processEnvironment: { PATH: '', Path: '' },
      runner,
    });
    assert.equal(result.statusType, 'Unavailable');
    assert.equal(result.code, 'ToolMissing');
    assert.equal(result.nativeExecuted, false);
    assert.equal(result.blenderDetection.statusType, 'Missing');
    assert.equal(spawnCount, 0);
    assert.equal(result.cpuEvaluation.instanceCount, 36);
    assert.equal(result.summary, null);
    assert.equal(result.readback, null);
  });
}
