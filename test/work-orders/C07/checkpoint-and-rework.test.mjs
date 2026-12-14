// C07 - positive case 2.
//
// Two distinct continuations are exercised and kept apart:
//
//   * a plugin hands back a checkpoint; the host resumes with a new attemptId and
//     a new grant, and the executor receives the checkpoint because contract,
//     provider, inputs, environment and checkpoint type all still match;
//   * a node that failed retryably is superseded by a successor node through
//     `append`. The old node keeps its terminal state and its evidence, and the
//     successor reuses the same input edge.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  artifactRef,
  assertOk,
  assertRejected,
  candidateValue,
  checkpointValue,
  commandOf,
  composeOperator,
  createExecutors,
  drive,
  failedOutcome,
  finishOperator,
  grantFor,
  openFixture,
  outputBinding,
  planOf,
  producedCandidate,
  refineCatalog,
  refineOperator,
  sceneValue,
  suspendedOutcome,
  taskOf,
  valueBinding,
} from './fixtures.mjs';

test('a compatible checkpoint resumes with a new attempt and a new grant', async (t) => {
  const executors = createExecutors();
  const checkpoint = checkpointValue('checkpoint.refine.1');
  let calls = 0;
  executors.setBehaviour('offer.refine', () => {
    calls += 1;
    if (calls === 1) {
      return suspendedOutcome(checkpoint, [{
        code: 'plugin.checkpoint',
        severityType: 'Info',
        message: 'the tool saved a resumable checkpoint',
      }]);
    }
    return producedCandidate('refined');
  });

  const fixture = await openFixture(t, {
    executors,
    catalog: refineCatalog(),
    label: 'c07-checkpoint',
  });
  const runtime = fixture.runtime;
  const plan = planOf([
    taskOf({
      taskId: 'task.refine',
      operator: refineOperator,
      inputs: { candidate: valueBinding(candidateValue('seed')) },
      maxAttempts: 3,
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.checkpoint', plan, fixture.policy.digest));

  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.refine'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.refine.1', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.1' }),
  ));

  const firstRun = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(firstRun.view.tasks['task.refine'], 'Suspended');
  const firstInspection = assertOk(await runtime.inspectGap(opened.runId, 'task.refine'));
  assert.equal(firstInspection.attempts.length, 1);
  assert.ok(firstInspection.checkpoint !== null, 'the checkpoint is recorded with its compatibility fingerprint');
  assert.deepEqual(firstInspection.checkpoint.value, checkpoint);
  assert.equal(firstInspection.checkpoint.attemptId, firstInspection.attempts[0].attemptId);
  assert.match(firstInspection.checkpoint.fingerprint, /^sha256:[0-9a-f]{64}$/);
  for (const field of ['contract', 'provider', 'inputs', 'environment', 'checkpointType']) {
    assert.match(firstInspection.checkpoint.components[field], /^sha256:[0-9a-f]{64}$/, `${field} is part of the fingerprint`);
  }

  // Resuming without a fresh grant must not start a new attempt: the wake-up is
  // allowed, the dispatch is not.
  const beforeBareResume = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.resume(commandOf(opened.runId, 'cmd.resume.bare', beforeBareResume.seq), 'task.refine'));
  const afterBare = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(afterBare.view.tasks['task.refine'], 'Suspended');
  assert.equal(executors.count('offer.refine'), 1, 'a resume without a grant never dispatches');
  const blocked = assertOk(await runtime.inspectGap(opened.runId, 'task.refine'));
  assert.equal(blocked.gap.gapType, 'AuthorizationMissing');

  const request2 = assertOk(await runtime.grantRequest(opened.runId, 'task.refine'));
  assert.equal(request2.subject, request.subject, 'the same inputs, provider, policy and decisions yield the same grant subject');
  const beforeBind2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.refine.2', beforeBind2.seq),
    grantFor(request2, { grantId: 'grant.refine.2' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(opened.runId));
  const resumed = assertOk(await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.refine.2', beforeResume.seq),
    'task.refine',
  ));
  assert.equal(resumed.tasks['task.refine'], 'Pending');
  assert.equal(resumed.seq, beforeResume.seq + 1);

  const secondRun = await drive(runtime, opened.runId);
  assert.equal(secondRun.tasks['task.refine'], 'Succeeded');
  assert.equal(executors.count('offer.refine'), 2, 'exactly one new attempt was made');
  const requests = executors.requests('offer.refine');
  assert.equal(requests[0].invocation.checkpoint, undefined, 'the first attempt started from scratch');
  assert.deepEqual(requests[1].invocation.checkpoint, checkpoint, 'the resumed attempt received the checkpoint');
  assert.notEqual(
    requests[0].invocation.attempt.attemptId,
    requests[1].invocation.attempt.attemptId,
    'resume uses a new attemptId',
  );
  assert.notEqual(requests[0].invocation.grantId, requests[1].invocation.grantId, 'resume uses a new grant');

  const finalInspection = assertOk(await runtime.inspectGap(opened.runId, 'task.refine'));
  assert.equal(finalInspection.attempts.length, 2);
  assert.equal(finalInspection.checkpoint, null, 'the checkpoint is consumed by the attempt that used it');
  assert.equal(finalInspection.gap, null);

  const events = assertOk(await fixture.evidence.read(opened.runId, 0));
  const receipts = events.filter((event) => event.eventType === 'receipt');
  assert.equal(receipts.length, 2, 'each attempt keeps its own receipt');
  assert.equal(new Set(receipts.map((event) => event.attemptId)).size, 2);
});

test('rework appends a successor node and keeps the terminal predecessor and its evidence', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.finish', () => failedOutcome('the tool cannot process this candidate'));
  executors.setBehaviour('offer.refine', () => producedCandidate('reworked'));

  const fixture = await openFixture(t, {
    executors,
    catalog: refineCatalog(),
    label: 'c07-rework',
  });
  const runtime = fixture.runtime;
  const candidate = candidateValue('seed');
  const plan = planOf([
    taskOf({
      taskId: 'task.finish',
      operator: finishOperator,
      inputs: { candidate: valueBinding(candidate) },
      maxAttempts: 2,
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.rework', plan, fixture.policy.digest));

  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.finish'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.finish', beforeBind.seq),
    grantFor(request, { grantId: 'grant.finish.1' }),
  ));
  const failed = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(failed.view.tasks['task.finish'], 'Suspended', 'a retryable failure suspends instead of failing');
  const failedGap = assertOk(await runtime.inspectGap(opened.runId, 'task.finish'));
  assert.equal(failedGap.gap.gapType, 'RetryableFailure');
  assert.equal(failedGap.attempts.length, 1);

  const proposal = {
    runId: opened.runId,
    baseRevision: failed.view.revision,
    add: [
      taskOf({
        taskId: 'task.finish2',
        operator: refineOperator,
        inputs: { candidate: valueBinding(candidate) },
        maxAttempts: 1,
      }),
    ],
    supersede: ['task.finish'],
    rationale: 'the first implementation cannot process this candidate; the successor keeps the same input',
    evidence: [],
  };
  const appended = assertOk(await runtime.append(
    commandOf(opened.runId, 'cmd.append.rework', failed.view.seq),
    proposal,
  ));
  assert.equal(appended.revision, failed.view.revision + 1, 'the graph revision advances atomically');
  assert.equal(appended.tasks['task.finish'], 'Superseded');
  assert.equal(appended.tasks['task.finish2'], 'Pending');

  const preserved = assertOk(await runtime.inspectGap(opened.runId, 'task.finish'));
  assert.equal(preserved.state, 'Superseded');
  assert.equal(preserved.attempts.length, 1, 'the superseded node keeps its attempt record');
  const events = assertOk(await fixture.evidence.read(opened.runId, 0));
  assert.equal(
    events.filter((event) => event.eventType === 'receipt' && event.taskId === 'task.finish').length,
    1,
    'the old attempt keeps its receipt in the journal',
  );

  const finished = await drive(runtime, opened.runId);
  assert.equal(finished.tasks['task.finish2'], 'Succeeded', 'the successor completes');
  assert.equal(finished.tasks['task.finish'], 'Superseded', 'the predecessor is never revived');
  assert.equal(executors.count('offer.finish'), 1, 'the superseded node never runs again');
  assert.equal(executors.count('offer.refine'), 1);

  const terminal = await runtime.append(
    commandOf(opened.runId, 'cmd.append.illegal', finished.seq),
    {
      runId: opened.runId,
      baseRevision: finished.revision,
      add: [],
      supersede: ['task.finish2'],
      rationale: 'try to rewrite a completed node',
      evidence: [],
    },
  );
  assertRejected(terminal, 'runtime.supersede-terminal');
  const unchanged = assertOk(await runtime.inspect(opened.runId));
  assert.equal(unchanged.revision, finished.revision, 'a refused append leaves the revision untouched');
  assert.equal(unchanged.tasks['task.finish2'], 'Succeeded');
});

test('rework must reference the evidence the superseded node already produced', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => ({
    statusType: 'Suspended',
    artifacts: [artifactRef('partial-candidate')],
    diagnostics: [{ code: 'plugin.partial', severityType: 'Info', message: 'a partial candidate was saved before suspending' }],
  }));
  const fixture = await openFixture(t, { executors, label: 'c07-rework-evidence' });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.evidence', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.evidence', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.evidence' }),
  ));
  const suspended = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(suspended.view.tasks['task.compose'], 'Suspended');

  const successor = taskOf({
    taskId: 'task.compose2',
    operator: composeOperator,
    inputs: { source: valueBinding(sceneValue('successor')) },
  });
  const unlinked = await runtime.append(
    commandOf(opened.runId, 'cmd.append.unlinked', suspended.view.seq),
    {
      runId: opened.runId,
      baseRevision: suspended.view.revision,
      add: [successor],
      supersede: ['task.compose'],
      rationale: 'rework without pointing at what the old attempt produced',
      evidence: [],
    },
  );
  assertRejected(unlinked, 'runtime.supersede-evidence');

  const linked = assertOk(await runtime.append(
    commandOf(opened.runId, 'cmd.append.linked', suspended.view.seq),
    {
      runId: opened.runId,
      baseRevision: suspended.view.revision,
      add: [successor],
      supersede: ['task.compose'],
      rationale: 'the successor references the partial candidate the old attempt saved',
      evidence: [artifactRef('partial-candidate')],
    },
  ));
  assert.equal(linked.revision, suspended.view.revision + 1);
  assert.equal(linked.tasks['task.compose'], 'Superseded');
  assert.equal(linked.tasks['task.compose2'], 'Pending');
});
