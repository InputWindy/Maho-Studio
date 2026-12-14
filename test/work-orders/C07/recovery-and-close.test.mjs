// C07 - recovery of an interrupted attempt and the close barrier.
//
// A host that disappears while an attempt is in flight cannot know whether the
// work process is still alive, so replay isolates the node instead of
// re-dispatching it: the node is Suspended with an AttemptInterrupted gap, and a
// fresh authorization is required before a new attempt is created. `close` stays
// refused while any node is non-terminal or any intent is unconfirmed.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertOk,
  assertRejected,
  candidateValue,
  commandOf,
  composeOperator,
  createExecutors,
  finishOperator,
  grantFor,
  openFixture,
  planOf,
  producedCandidate,
  sceneValue,
  taskOf,
  valueBinding,
} from './fixtures.mjs';

function deferred() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('an attempt interrupted by a restart is isolated, not re-dispatched', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.compose', () => gate.promise);

  const fixture = await openFixture(t, { executors, label: 'c07-interrupted' });
  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await fixture.runtime.open('cmd.open.interrupted', plan, fixture.policy.digest));
  const request = assertOk(await fixture.runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await fixture.runtime.inspect(opened.runId));
  assertOk(await fixture.runtime.bind(
    commandOf(opened.runId, 'cmd.bind.interrupted', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.interrupted' }),
  ));
  const dispatched = assertOk(await fixture.runtime.dispatchReady(opened.runId));
  assert.equal(dispatched.dispatched.length, 1);
  const interruptedAttemptId = dispatched.dispatched[0].attemptId;

  // The host disappears: the store is closed while the attempt is still in
  // flight, which is exactly the state a crash leaves behind.
  const runtime = await fixture.restart();
  assert.deepEqual(await runtime.recoverFromStore(), [opened.runId]);

  const recovered = assertOk(await runtime.inspect(opened.runId));
  assert.equal(recovered.tasks['task.compose'], 'Suspended', 'an in-flight attempt is isolated after replay');
  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.compose'));
  assert.equal(inspection.gap.gapType, 'AttemptInterrupted');
  assert.equal(inspection.gap.resumeCondition.conditionType, 'InterruptionReviewed');
  assert.equal(inspection.attempts.length, 1);
  assert.equal(inspection.attempts[0].attemptId, interruptedAttemptId);
  assert.equal(executors.count('offer.compose'), 1, 'replay never calls a plugin');

  const quiet = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(quiet.view.tasks['task.compose'], 'Suspended');
  assert.equal(executors.count('offer.compose'), 1, 'an interrupted attempt is never re-dispatched automatically');

  const bare = await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.bare', quiet.seq),
    'task.compose',
  );
  assertRejected(bare, 'runtime.gap-not-cleared');

  const request2 = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.fresh', beforeBind2.seq),
    grantFor(request2, { grantId: 'grant.compose.fresh' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.fresh', beforeResume.seq),
    'task.compose',
  ));

  gate.release(producedCandidate('recovered'));
  const after = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(after.view.tasks['task.compose'], 'Succeeded');
  assert.equal(executors.count('offer.compose'), 2, 'a fresh attempt is a new dispatch, not a duplicate of the old one');
  const requests = executors.requests('offer.compose');
  assert.notEqual(requests[0].invocation.attempt.attemptId, requests[1].invocation.attempt.attemptId);
});

test('close is refused while a node is not terminal or an intent is unconfirmed', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose'));
  executors.setBehaviour('offer.finish', () => producedCandidate('finish'));
  const fixture = await openFixture(t, { executors, label: 'c07-close' });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
    taskOf({
      taskId: 'task.finish',
      operator: finishOperator,
      inputs: { candidate: valueBinding(candidateValue('unknown')) },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.close', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.compose', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.close' }),
  ));
  const run = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(run.view.tasks['task.compose'], 'Succeeded');
  assert.equal(run.view.tasks['task.finish'], 'Suspended');

  const blocked = await runtime.close(commandOf(opened.runId, 'cmd.close.blocked', run.view.seq));
  assertRejected(blocked, 'runtime.close-blocked');

  const cancelled = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.finish', run.view.seq),
    'task.finish',
  ));
  assert.equal(cancelled.tasks['task.finish'], 'Cancelled');
  const closed = assertOk(await runtime.close(
    commandOf(opened.runId, 'cmd.close.final', cancelled.seq),
  ));
  assert.equal(closed.statusType, 'Closed');

  const afterClose = await runtime.append(
    commandOf(opened.runId, 'cmd.append.closed', closed.seq),
    {
      runId: opened.runId,
      baseRevision: closed.revision,
      add: [],
      supersede: [],
      rationale: 'a closed run accepts no revision',
      evidence: [],
    },
  );
  assertRejected(afterClose, 'runtime.closed');
  const inspected = assertOk(await runtime.inspect(opened.runId));
  assert.equal(inspected.statusType, 'Closed');
});

test('open is idempotent across a restart, with and without an explicit replay', async (t) => {
  const executors = createExecutors();
  const fixture = await openFixture(t, { executors, label: 'c07-open-replay' });
  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await fixture.runtime.open('cmd.open.once', plan, fixture.policy.digest));

  const restarted = await fixture.restart();
  const again = assertOk(await restarted.open('cmd.open.once', plan, fixture.policy.digest));
  assert.equal(again.runId, opened.runId);
  assert.equal(again.seq, opened.seq, 'the original run view is returned, not a second run');

  const conflicting = await restarted.open(
    'cmd.open.once',
    planOf([
      taskOf({
        taskId: 'task.other',
        operator: composeOperator,
        inputs: { source: valueBinding(sceneValue('other')) },
      }),
    ]),
    fixture.policy.digest,
  );
  assertRejected(conflicting, 'runtime.command-conflict');
  assert.deepEqual(await restarted.recoverFromStore(), [opened.runId], 'no second run was created');
});
