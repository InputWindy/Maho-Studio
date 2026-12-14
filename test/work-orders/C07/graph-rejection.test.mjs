// C07 - negative case 1.
//
// A cyclic or ill-typed graph is refused as a whole batch: no run is created, no
// node is dispatched, and an appended revision that would introduce a cycle or a
// port violation leaves the current revision, sequence and node states untouched.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertOk,
  assertRejected,
  branchPlan,
  candidateValue,
  commandOf,
  composeOperator,
  createExecutors,
  createPublisher,
  finishOperator,
  grantFor,
  openFixture,
  outputBinding,
  planOf,
  policyOf,
  producedCandidate,
  publishOperator,
  sceneValue,
  taskOf,
  valueBinding,
} from './fixtures.mjs';

function sceneTask(taskId, after = []) {
  return taskOf({
    taskId,
    operator: composeOperator,
    inputs: { source: valueBinding(sceneValue()) },
    after,
  });
}

test('an initial cycle is refused for the whole graph and nothing is dispatched', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('x'));
  executors.setBehaviour('offer.finish', () => producedCandidate('y'));
  const fixture = await openFixture(t, { executors, label: 'c07-cycle-open' });
  const runtime = fixture.runtime;

  const cyclic = planOf([sceneTask('task.one', ['task.two']), sceneTask('task.two', ['task.one'])]);
  const rejected = await runtime.open('cmd.open.cyclic', cyclic, fixture.policy.digest);
  assertRejected(rejected, 'runtime.plan-invalid');
  assert.ok(
    rejected.diagnostics.some((diagnostic) => diagnostic.code === 'graph.cycle'),
    'the core cycle diagnostic is preserved',
  );

  const missing = await runtime.inspect('run.cmd.open.cyclic');
  assertRejected(missing, 'runtime.run-not-found');
  assert.equal(executors.count('offer.compose'), 0, 'no executor was called');

  // A cycle through data edges is refused the same way.
  const dataCycle = planOf([
    taskOf({
      taskId: 'task.left',
      operator: finishOperator,
      inputs: { candidate: outputBinding('task.right', 'candidate') },
    }),
    taskOf({
      taskId: 'task.right',
      operator: finishOperator,
      inputs: { candidate: outputBinding('task.left', 'candidate') },
    }),
  ]);
  const dataRejected = await runtime.open('cmd.open.datacycle', dataCycle, fixture.policy.digest);
  assertRejected(dataRejected, 'runtime.plan-invalid');
  assert.ok(dataRejected.diagnostics.some((diagnostic) => diagnostic.code === 'graph.cycle'));

  // A port type mismatch rejects the batch as well.
  const mistyped = planOf([
    taskOf({
      taskId: 'task.badport',
      operator: composeOperator,
      inputs: { source: valueBinding(candidateValue('wrong-type')) },
    }),
  ]);
  const portRejected = await runtime.open('cmd.open.badport', mistyped, fixture.policy.digest);
  assertRejected(portRejected, 'runtime.plan-invalid');
  assert.ok(portRejected.diagnostics.some((diagnostic) => diagnostic.code === 'value.type-mismatch'));
  assert.equal(executors.count('offer.compose'), 0);
});

test('an append that would introduce a cycle or a port violation is refused atomically', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose'));
  executors.setBehaviour('offer.finish', () => producedCandidate('finish'));
  const fixture = await openFixture(t, { executors, label: 'c07-cycle-append' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open('cmd.open.base', branchPlan(), fixture.policy.digest));
  const before = assertOk(await runtime.inspect(opened.runId));

  const cyclicAppend = await runtime.append(
    commandOf(opened.runId, 'cmd.append.cycle', before.seq),
    {
      runId: opened.runId,
      baseRevision: before.revision,
      add: [sceneTask('task.x', ['task.y']), sceneTask('task.y', ['task.x'])],
      supersede: [],
      rationale: 'two new nodes that would close a cycle',
      evidence: [],
    },
  );
  assertRejected(cyclicAppend, 'runtime.plan-invalid');
  assert.ok(cyclicAppend.diagnostics.some((diagnostic) => diagnostic.code === 'graph.cycle'));

  // One valid and one invalid addition: the valid one must not sneak in.
  const partialAppend = await runtime.append(
    commandOf(opened.runId, 'cmd.append.partial', before.seq),
    {
      runId: opened.runId,
      baseRevision: before.revision,
      add: [
        sceneTask('task.valid'),
        taskOf({
          taskId: 'task.invalid',
          operator: finishOperator,
          inputs: { candidate: valueBinding(sceneValue('wrong-type')) },
        }),
      ],
      supersede: [],
      rationale: 'only one of the two additions is well typed',
      evidence: [],
    },
  );
  assertRejected(partialAppend, 'runtime.plan-invalid');

  const after = assertOk(await runtime.inspect(opened.runId));
  assert.equal(after.revision, before.revision, 'the graph revision did not move');
  assert.equal(after.seq, before.seq, 'no journal record was written for a refused batch');
  assert.deepEqual(after.tasks, before.tasks, 'no node was added or changed');
  assert.equal(executors.count('offer.compose'), 0);
});

test('a review edge that closes a cycle is refused at admission', async (t) => {
  const executors = createExecutors();
  const policy = policyOf({
    mandatoryGates: ['gate.review'],
    gateSources: { 'gate.review': 'task.audit' },
  });
  const fixture = await openFixture(t, { executors, policy, label: 'c07-gate-cycle' });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.publish',
      operator: publishOperator,
      inputs: { candidate: valueBinding(candidateValue('publish')) },
      target: { resourceId: 'resource.scene', expectedRevision: null },
    }),
    taskOf({
      taskId: 'task.audit',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
      requires: ['gate.review'],
    }),
  ]);
  const rejected = await runtime.open('cmd.open.gatecycle', plan, policy.digest);
  assertRejected(rejected, 'runtime.gate-cycle');
  assert.equal(executors.count('offer.compose'), 0);
});

test('a publish task cannot drop the host mandatory gate from its own requires', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.publish', () => ({
    statusType: 'Failed',
    diagnostics: [{ code: 'plugin.not-run', severityType: 'Error', message: 'the tool was asked to run' }],
  }));
  const policy = policyOf({ mandatoryGates: ['gate.review'] });
  const fixture = await openFixture(t, {
    executors,
    policy,
    publisher: createPublisher({ commit: 'Applied' }),
    label: 'c07-gate-mandatory',
  });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.publish',
      operator: publishOperator,
      inputs: { candidate: valueBinding(candidateValue('publish')) },
      requires: [],
      target: { resourceId: 'resource.scene', expectedRevision: null },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.gate', plan, policy.digest));

  const blocked = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(blocked.view.tasks['task.publish'], 'Suspended');
  assert.equal(executors.count('offer.publish'), 0, 'the mandatory gate still blocks dispatch');
  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.publish'));
  assert.equal(inspection.gap.gapType, 'VerificationRequired');
  assert.deepEqual(inspection.gap.resumeCondition.gateIds, ['gate.review']);
  assert.equal(inspection.attempts.length, 0);

  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.publish'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  const bindBeforeApproval = await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.before-approval', beforeBind.seq),
    grantFor(request, { grantId: 'grant.publish.1' }),
  );
  assertRejected(bindBeforeApproval, 'runtime.gate-unsatisfied');

  const review = assertOk(await runtime.review(opened.runId, 'task.publish', 'gate.review'));
  assert.deepEqual(review.subjects, [candidateValue('publish')]);
  assert.equal(review.policy, policy.digest);

  const copied = await runtime.decide(
    commandOf(opened.runId, 'cmd.decide.copied', assertOk(await runtime.inspect(opened.runId)).seq),
    {
      runId: opened.runId,
      taskId: 'task.publish',
      decisionId: 'decision.copied',
      gateId: 'gate.review',
      subject: 'sha256:' + '1'.repeat(64),
      policy: policy.digest,
      verdictType: 'Approve',
      reviewerId: 'reviewer.c07',
      evidence: review.evidence,
    },
  );
  assertRejected(copied, 'runtime.decision-subject');

  const seqAfterReview = assertOk(await runtime.inspect(opened.runId)).seq;
  const approval = assertOk(await runtime.decide(
    commandOf(opened.runId, 'cmd.decide.approve', seqAfterReview),
    {
      runId: opened.runId,
      taskId: 'task.publish',
      decisionId: 'decision.publish.review.1',
      gateId: 'gate.review',
      subject: review.subject,
      policy: policy.digest,
      verdictType: 'Approve',
      reviewerId: 'reviewer.c07',
      evidence: review.evidence,
    },
  ));
  assert.equal(approval.tasks['task.publish'], 'Suspended', 'approval alone does not dispatch');

  const request2 = assertOk(await runtime.grantRequest(opened.runId, 'task.publish'));
  assert.notEqual(request2.subject, request.subject, 'the decision changes the grant subject');
  const beforeBind2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.publish.2', beforeBind2.seq),
    grantFor(request2, { grantId: 'grant.publish.2' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.publish', beforeResume.seq),
    'task.publish',
  ));
  const after = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(executors.count('offer.publish'), 1, 'the node runs only after the mandatory gate is approved');
  assert.equal(after.view.tasks['task.publish'], 'Suspended', 'the fixture plugin failed, so the node is retryable');
});

test('a gate cannot be reviewed before its independent review source finished', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('audit'));
  executors.setBehaviour('offer.publish', () => ({ statusType: 'Suspended', diagnostics: [] }));
  const policy = policyOf({
    mandatoryGates: ['gate.review'],
    gateSources: { 'gate.review': 'task.audit' },
  });
  const fixture = await openFixture(t, {
    executors,
    policy,
    publisher: createPublisher({ commit: 'Applied' }),
    label: 'c07-gate-source',
  });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.publish',
      operator: publishOperator,
      inputs: { candidate: valueBinding(candidateValue('publish')) },
      target: { resourceId: 'resource.scene', expectedRevision: null },
    }),
    taskOf({
      taskId: 'task.audit',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.gatesource', plan, policy.digest));

  const early = await runtime.review(opened.runId, 'task.publish', 'gate.review');
  assertRejected(early, 'runtime.review-source-pending');

  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.audit'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.audit', beforeBind.seq),
    grantFor(request, { grantId: 'grant.audit.1' }),
  ));
  const run = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(run.view.tasks['task.audit'], 'Succeeded');
  assert.equal(run.view.tasks['task.publish'], 'Suspended');
  assert.equal(executors.count('offer.publish'), 0, 'a gated node waits for its review evidence');

  const review = assertOk(await runtime.review(opened.runId, 'task.publish', 'gate.review'));
  assert.deepEqual(review.subjects, [candidateValue('publish')]);
  assert.equal(review.gateId, 'gate.review');
});
