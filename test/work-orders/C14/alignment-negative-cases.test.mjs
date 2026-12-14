import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildComparisonReport } from '../../../tools/review-report/index.mjs';
import {
  expectOk,
  findDiagnostic,
  pngFrame,
  revisionsOf,
  temporaryDirectory,
  writePngFile,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';
const TINTS = [
  [200, 40, 40],
  [40, 200, 40],
  [40, 40, 200],
  [200, 200, 40],
];

const FRONT = { viewId: 'front', cameraId: 'cam-front', label: '主视角' };
const SIDE = { viewId: 'side', cameraId: 'cam-side', label: '侧视角' };

function scene(t, specs, requestExtra = {}) {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const frames = specs.map((spec, index) => {
    const image = writePngFile(assets, `frames/${spec.frameId}.png`, { tint: TINTS[index % TINTS.length] });
    return pngFrame({ ...spec, assetPath: `frames/${spec.frameId}.png`, image });
  });
  return {
    root,
    assets,
    frames,
    request: {
      requestType: 'FrameComparisonRequest',
      title: 'C14 alignment',
      revisions: revisionsOf('rev-before', 'rev-after'),
      views: requestExtra.views ?? [FRONT],
      frames,
      ...requestExtra.request,
    },
  };
}

function join0(root, name) {
  return `${root}/${name}`;
}

async function build(sceneValue, extra = {}) {
  return buildComparisonReport({
    input: sceneValue.request,
    assetRoot: sceneValue.assets,
    at: FIXED_AT,
    ...extra,
  });
}

function frameOf(revisionId, viewId, overrides = {}) {
  const frameId = `${viewId}-${revisionId}`;
  return {
    frameId,
    revisionId,
    viewId,
    cameraId: viewId === 'side' ? 'cam-side' : 'cam-front',
    conditionKey: 'default',
    conditions: {},
    ...overrides,
  };
}

function groupOf(value, viewId, conditionKey = 'default') {
  const group = value.groups.find((entry) => entry.viewId === viewId && entry.conditionKey === conditionKey);
  assert.notEqual(group, undefined, `no group for ${viewId}/${conditionKey}`);
  return group;
}

test('C14 identical observation identity and conditions are Comparable', async (t) => {
  const value = expectOk(
    await build(
      scene(t, [frameOf('rev-before', 'front'), frameOf('rev-after', 'front')]),
    ),
  );
  const group = groupOf(value, 'front');
  assert.equal(group.comparabilityType, 'Comparable');
  assert.deepEqual(group.reasons, []);
  assert.equal(group.cells.length, 1);
  assert.equal(group.cells[0].comparabilityType, 'Comparable');
  assert.deepEqual(value.summary.comparabilityCounts, {
    UnapprovedAsset: 0,
    ViewMismatch: 0,
    ColorTransformMismatch: 0,
    ConditionMismatch: 0,
    MissingFrame: 0,
    Comparable: 1,
  });
});

test('C14 a view with no frame for one revision is MissingFrame and names that revision', async (t) => {
  const value = expectOk(
    await build(
      scene(t, [frameOf('rev-before', 'front'), frameOf('rev-after', 'front'), frameOf('rev-before', 'side')], {
        views: [FRONT, SIDE],
      }),
    ),
  );
  const side = groupOf(value, 'side');
  assert.equal(side.comparabilityType, 'MissingFrame');
  assert.deepEqual(side.missingRevisionIds, ['rev-after']);
  const reason = side.reasons.find((entry) => entry.reasonType === 'MissingFrame');
  assert.notEqual(reason, undefined);
  assert.deepEqual(reason.revisionIds, ['rev-after']);
  assert.equal(side.cells.length, 1);
  assert.equal(side.cells[0].comparabilityType, 'MissingFrame');
  assert.equal(groupOf(value, 'front').comparabilityType, 'Comparable');
  assert.deepEqual(value.summary.missingRevisionIds, ['rev-after']);
});

test('C14 a different camera in the same view is ViewMismatch, never a silent pair', async (t) => {
  const sceneValue = scene(t, [
    frameOf('rev-before', 'front', { cameraId: 'cam-front' }),
    frameOf('rev-after', 'front', { cameraId: 'cam-front-alt' }),
  ]);
  const value = expectOk(await build(sceneValue, { outDir: join(sceneValue.root, 'out') }));
  const group = groupOf(value, 'front');
  assert.equal(group.comparabilityType, 'ViewMismatch');
  const reason = group.reasons.find((entry) => entry.reasonCode === 'view.camera-mismatch');
  assert.notEqual(reason, undefined);
  assert.deepEqual(reason.cameraIds, ['cam-front', 'cam-front-alt']);
  assert.equal(group.cells[0].comparabilityType, 'ViewMismatch');
  assert.equal(group.cells[0].frames.length, 2, 'both frames stay visible as evidence of the mismatch');
  assert.equal(
    value.groups.some((entry) => entry.comparabilityType === 'Comparable'),
    false,
  );

  const manifest = JSON.parse(readFileSync(join(sceneValue.root, 'out', 'manifest.json'), 'utf8'));
  assert.equal(manifest.incomparabilityWarnings.length, 1);
  assert.equal(manifest.incomparabilityWarnings[0].comparabilityType, 'ViewMismatch');
  assert.equal(
    manifest.incomparabilityWarnings[0].reasons.some((entry) => entry.reasonCode === 'view.camera-mismatch'),
    true,
  );
  assert.equal(manifest.verification.statusType, 'Ok');
});

test('C14 a frame in an undeclared view is ViewMismatch and leaves the declared view empty', async (t) => {
  const value = expectOk(
    await build(
      scene(t, [frameOf('rev-before', 'front'), frameOf('rev-after', 'front-left')], { views: [FRONT] }),
    ),
  );
  const front = groupOf(value, 'front');
  assert.equal(front.comparabilityType, 'MissingFrame');
  const stray = groupOf(value, 'front-left');
  assert.equal(stray.comparabilityType, 'ViewMismatch');
  assert.equal(stray.reasons.some((entry) => entry.reasonCode === 'view.undeclared'), true);
});

test('C14 a different colour or display transform is ColorTransformMismatch', async (t) => {
  const colour = expectOk(
    await build(
      scene(t, [
        frameOf('rev-before', 'front', { conditions: { colorTransform: 'AgX' } }),
        frameOf('rev-after', 'front', { conditions: { colorTransform: 'Standard' } }),
      ]),
    ),
  );
  const colourGroup = groupOf(colour, 'front');
  assert.equal(colourGroup.comparabilityType, 'ColorTransformMismatch');
  const colourReason = colourGroup.reasons.find((entry) => entry.reasonType === 'ColorTransformMismatch');
  assert.equal(colourReason.field, 'colorTransform');
  assert.deepEqual(
    colourReason.revisions.map((entry) => entry.value),
    ['AgX', 'Standard'],
  );
  assert.equal(colour.summary.comparabilityCounts.Comparable, 0);

  const display = expectOk(
    await build(
      scene(t, [
        frameOf('rev-before', 'front', { conditions: { displayDevice: 'sRGB' } }),
        frameOf('rev-after', 'front', { conditions: { displayDevice: 'Linear' } }),
      ]),
    ),
  );
  const displayGroup = groupOf(display, 'front');
  assert.equal(displayGroup.comparabilityType, 'ColorTransformMismatch');
  assert.equal(displayGroup.reasons.some((entry) => entry.field === 'displayDevice'), true);
});

test('C14 resolution, samples and factor differences are ConditionMismatch', async (t) => {
  const resolution = expectOk(
    await build(
      scene(t, [
        frameOf('rev-before', 'front', { conditions: { resolution: { width: 1920, height: 1080 } } }),
        frameOf('rev-after', 'front', { conditions: { resolution: { width: 1280, height: 720 } } }),
      ]),
    ),
  );
  const resolutionGroup = groupOf(resolution, 'front');
  assert.equal(resolutionGroup.comparabilityType, 'ConditionMismatch');
  const resolutionReason = resolutionGroup.reasons.find((entry) => entry.reasonType === 'ConditionMismatch');
  assert.equal(resolutionReason.field, 'resolution');
  assert.deepEqual(
    resolutionReason.revisions.map((entry) => entry.value),
    ['1920x1080', '1280x720'],
  );

  const samples = expectOk(
    await build(
      scene(t, [
        frameOf('rev-before', 'front', { conditions: { samples: 64 } }),
        frameOf('rev-after', 'front', { conditions: { samples: 256 } }),
      ]),
    ),
  );
  assert.equal(groupOf(samples, 'front').reasons.some((entry) => entry.field === 'samples'), true);

  const factors = expectOk(
    await build(
      scene(t, [
        frameOf('rev-before', 'front', { conditions: { factors: { cloudEmission: 'off' } } }),
        frameOf('rev-after', 'front', { conditions: { factors: { cloudEmission: 'on' } } }),
      ]),
    ),
  );
  const factorGroup = groupOf(factors, 'front');
  assert.equal(factorGroup.comparabilityType, 'ConditionMismatch');
  assert.equal(
    factorGroup.reasons.some((entry) => entry.reasonCode === 'condition.factor-set'),
    true,
    'the two revisions must not be treated as one experiment condition',
  );
  assert.equal(
    factorGroup.cells.some((entry) => entry.comparabilityType === 'Comparable'),
    false,
  );
});

test('C14 a real factor grid produces one comparable cell per factor combination', async (t) => {
  const specs = [];
  for (const cloud of ['off', 'on']) {
    for (const revisionId of ['rev-before', 'rev-after']) {
      specs.push(
        frameOf(revisionId, 'front', {
          frameId: `front-${revisionId}-${cloud}`,
          conditionKey: 'cloud',
          conditions: { factors: { cloudEmission: cloud } },
        }),
      );
    }
  }
  const value = expectOk(await build(scene(t, specs)));
  const group = groupOf(value, 'front', 'cloud');
  assert.equal(group.cells.length, 2);
  assert.deepEqual(
    group.cells.map((entry) => entry.factorSignature),
    ['cloudEmission=off', 'cloudEmission=on'],
  );
  assert.equal(group.cells.every((entry) => entry.comparabilityType === 'Comparable'), true);
  assert.equal(group.comparabilityType, 'Comparable');
});

test('C14 two frames for the same revision in one cell is a hard ambiguity', async (t) => {
  const result = await build(
    scene(t, [
      frameOf('rev-before', 'front', { frameId: 'before-a' }),
      frameOf('rev-before', 'front', { frameId: 'before-b' }),
      frameOf('rev-after', 'front'),
    ]),
  );
  assert.equal(result.statusType, 'Rejected');
  const diagnostic = findDiagnostic(result, 'report.duplicate-frame-slot');
  assert.notEqual(diagnostic, null, JSON.stringify(result.diagnostics));
  assert.equal(diagnostic.severityType, 'Error');
});
