// Work order C26 — asset approval and the missing-tool answer.
//
// Two rules are asserted here:
//
//   1. An asset reference that is missing, unreadable in the sense that it cannot
//      prove its bytes, not approved, not Ready or not licence-declared is
//      refused *before* any process starts. No substitute model is chosen.
//   2. A machine without Blender answers `ToolMissing` honestly: the CPU
//      evaluation is returned as CPU evidence and nothing is reported as a
//      native placement.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ScatterValidationError,
  executeScatter,
} from '../../../plugins/blender/scatter/index.mjs';
import {
  approvedAssets,
  baselineSpec,
  baselineSurfaces,
  catalogEntries,
  environmentOf,
  missingAssets,
  temporaryDirectory,
  unusableAssets,
} from './fixtures.mjs';

test('an unavailable asset is refused before any process is spawned', async (t) => {
  const entries = await catalogEntries(t);
  const outputDirectory = temporaryDirectory(t, 'refused');
  let spawnCount = 0;
  const runner = async () => {
    spawnCount += 1;
    throw new Error('the process port must not be reached for an unapproved asset');
  };
  const caught = await executeScatter({
    spec: baselineSpec(unusableAssets(entries)),
    scene: environmentOf(baselineSurfaces()),
    outputDirectory,
    runner,
  }).then(
    () => assert.fail('an unavailable asset must be refused'),
    (error) => error,
  );
  assert.ok(caught instanceof ScatterValidationError, String(caught));
  assert.equal(caught.code, 'UnapprovedOrMissingAsset');
  assert.equal(caught.details.reasonType, 'AssetNotReady');
  assert.equal(spawnCount, 0);
});

test('an asset reference without bytes is refused before any process is spawned', async (t) => {
  const entries = await catalogEntries(t);
  const outputDirectory = temporaryDirectory(t, 'refused-digest');
  let spawnCount = 0;
  const runner = async () => {
    spawnCount += 1;
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const caught = await executeScatter({
    spec: baselineSpec(missingAssets(entries)),
    scene: environmentOf(baselineSurfaces()),
    outputDirectory,
    runner,
  }).then(
    () => assert.fail('a reference without content digest must be refused'),
    (error) => error,
  );
  assert.ok(caught instanceof ScatterValidationError, String(caught));
  assert.equal(caught.code, 'UnapprovedOrMissingAsset');
  assert.equal(caught.details.reasonType, 'ContentDigestMissing');
  assert.equal(spawnCount, 0);
});

test('without a reachable Blender the answer is ToolMissing and only CPU evidence is claimed', async (t) => {
  const entries = await catalogEntries(t);
  const outputDirectory = temporaryDirectory(t, 'missing-tool');
  let spawnCount = 0;
  const runner = async () => {
    spawnCount += 1;
    throw new Error('no process may start when no Blender executable was found');
  };
  const result = await executeScatter({
    spec: baselineSpec(approvedAssets(entries)),
    scene: environmentOf(baselineSurfaces()),
    outputDirectory,
    processEnvironment: { PATH: '', Path: '' },
    runner,
  });

  assert.equal(result.statusType, 'Unavailable');
  assert.equal(result.code, 'ToolMissing');
  assert.equal(result.nativeExecuted, false);
  assert.equal(result.blenderDetection.statusType, 'Missing');
  assert.equal(spawnCount, 0);
  assert.equal(result.summary, null);
  assert.equal(result.readback, null);
  assert.equal(result.verification, null);

  // The deterministic half is still reported, clearly labelled as CPU evidence.
  assert.equal(result.cpuEvaluation.instanceCount, 36);
  assert.equal(result.cpuEvaluation.statusType, 'Evaluated');
  assert.equal(result.cpuSummary.instanceCount, 36);
  assert.deepEqual(result.groundingEvidence, []);
  assert.deepEqual(result.commands, []);
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'ToolMissing'));
});

test('executeScatter refuses a relative output directory', async (t) => {
  const entries = await catalogEntries(t);
  await assert.rejects(
    () => executeScatter({
      spec: baselineSpec(approvedAssets(entries)),
      scene: environmentOf(baselineSurfaces()),
      outputDirectory: 'relative/output',
    }),
    TypeError,
  );
});
