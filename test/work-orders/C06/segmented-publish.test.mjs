// C06 - segmented publish planning. A multi-tool write is never presented as
// one transaction: it becomes an ordered set of single-target segments, each
// with its own commit proof and its own compensation boundary.

import assert from 'node:assert/strict';
import test from 'node:test';
import { planSegmentedPublish } from '../../../src/coordination/segmented_publish.mjs';
import { assertOk, assertRejected } from './harness.mjs';

function step(stepId, resourceId, options = {}) {
  const entry = {
    stepId,
    target: { resourceId, expectedRevision: options.expectedRevision ?? null },
    compensable: options.compensable ?? true,
  };
  if (options.after !== undefined) entry.after = options.after;
  if (options.reads !== undefined) entry.reads = options.reads;
  if (options.toolId !== undefined) entry.toolId = options.toolId;
  return entry;
}

test('a multi-tool publish becomes ordered single-target segments with own compensation', () => {
  const plan = assertOk(planSegmentedPublish([
    step('publish-crown', 'resource.crown', { toolId: 'tool.blender', after: [] }),
    step('publish-collision', 'resource.collision', { toolId: 'tool.houdini', after: ['publish-crown'] }),
    step('publish-pointer', 'resource.pointer', {
      toolId: 'tool.host',
      after: ['publish-collision'],
      compensable: false,
    }),
  ]));
  assert.equal(plan.planType, 'SegmentedPublish');
  assert.equal(plan.atomicAcrossTools, false);
  assert.equal(plan.rollbackType, 'PerStepOnly');
  assert.deepEqual(plan.steps.map((entry) => entry.stepId), [
    'publish-crown',
    'publish-collision',
    'publish-pointer',
  ]);
  assert.deepEqual(plan.steps.map((entry) => entry.order), [0, 1, 2]);
  assert.deepEqual(plan.steps.map((entry) => entry.toolId), ['tool.blender', 'tool.houdini', 'tool.host']);
  for (const entry of plan.steps) {
    assert.equal(entry.proofRequired, 'CommitProof');
    assert.equal(entry.isolationType, 'AttemptWide');
    assert.equal(entry.verification.requireRevisionAdvance, true);
    assert.equal(entry.verification.requireIndependentProof, true);
    assert.deepEqual(entry.verification.reads, [entry.target.resourceId]);
    assert.equal(entry.compensation.boundaryStepId, entry.stepId);
    assert.equal(entry.compensation.grantRequired, true);
    assert.equal(entry.compensation.attemptRequired, true);
    assert.equal(entry.compensation.operationIdRequired, true);
    assert.equal(entry.compensation.evidenceRequired, true);
  }
  assert.equal(plan.steps[0].compensation.compensationType, 'ConditionalRevert');
  assert.equal(plan.steps[2].compensation.compensationType, 'ManualTakeover');
  assert.deepEqual(plan.steps[1].blockedUntilStepIds, ['publish-crown']);
  assert.deepEqual(plan.steps[2].blockedUntilStepIds, ['publish-collision']);
  assert.deepEqual(plan.barriers, [
    { fromStepId: 'publish-crown', toStepId: 'publish-collision' },
    { fromStepId: 'publish-collision', toStepId: 'publish-pointer' },
  ]);
  assert.match(plan.digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(assertOk(planSegmentedPublish([
    step('publish-crown', 'resource.crown', { toolId: 'tool.blender', after: [] }),
    step('publish-collision', 'resource.collision', { toolId: 'tool.houdini', after: ['publish-crown'] }),
    step('publish-pointer', 'resource.pointer', {
      toolId: 'tool.host',
      after: ['publish-collision'],
      compensable: false,
    }),
  ])), plan);
});

test('a segment must read its own target and an unordered pair on one resource is refused', () => {
  assertRejected(
    planSegmentedPublish([step('a', 'resource.one', { reads: ['resource.two'] })]),
    'segments.unverifiable',
  );
  const chained = assertOk(planSegmentedPublish([
    step('first', 'resource.one'),
    step('second', 'resource.one', { after: ['first'] }),
  ]));
  assert.deepEqual(chained.steps.map((entry) => entry.stepId), ['first', 'second']);
  assertRejected(
    planSegmentedPublish([step('first', 'resource.one'), step('second', 'resource.one')]),
    'segments.ambiguous-order',
  );
});

test('a plan that cannot be ordered or verified is refused', () => {
  assertRejected(planSegmentedPublish([]), 'segments.empty');
  assertRejected(planSegmentedPublish(undefined), 'segments.empty');
  assertRejected(planSegmentedPublish([step('a', 'resource.one'), step('a', 'resource.two')]), 'segments.duplicate-step');
  assertRejected(planSegmentedPublish([step('a', 'resource.one', { after: ['missing'] })]), 'segments.unknown-after');
  assertRejected(planSegmentedPublish([step('a', 'resource.one', { after: ['a'] })]), 'segments.self-edge');
  assertRejected(
    planSegmentedPublish([
      step('a', 'resource.one', { after: ['b'] }),
      step('b', 'resource.two', { after: ['a'] }),
    ]),
    'segments.cycle',
  );
  assertRejected(
    planSegmentedPublish([{ stepId: 'a', target: { resourceId: 'resource.one', expectedRevision: null }, compensable: true, extra: 1 }]),
    'segments.unknown-field',
  );
  assertRejected(
    planSegmentedPublish([{ stepId: 'a', target: { resourceId: 'resource.one', expectedRevision: null } }]),
    'segments.missing-field',
  );
  assertRejected(
    planSegmentedPublish([{ stepId: 'a', target: { resourceId: 'resource.one', expectedRevision: null }, compensable: 'yes' }]),
    'segments.compensable',
  );
  assertRejected(
    planSegmentedPublish([{ stepId: 'a', target: { resourceId: '', expectedRevision: null }, compensable: true }]),
    'segments.target',
  );
  assertRejected(
    planSegmentedPublish([step('a', 'resource.one', { after: ['b', 'a'] })]),
    'segments.order-set',
  );
});
