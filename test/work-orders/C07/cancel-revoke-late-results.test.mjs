// C07 - negative case 4.
//
// A stop request is persisted before anything else happens, so a late answer can
// never move a node to Succeeded and never re-applies work. Anything that may
// already have written externally enters Reconciling instead: the original
// operation identity is queried, and no second write is ever sent. A started or
// completed node cannot be rewritten in place through `append`.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  artifactRef,
  assertOk,
  assertRejected,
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
  producedCandidate,
  publishOperator,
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

function singleTaskPlan(options) {
  return planOf([taskOf(options)]);
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('a late ordinary answer after cancel is discarded and cannot succeed the node', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.compose', () => gate.promise);
  const fixture = await openFixture(t, { executors, label: 'c07-cancel-late' });
  const runtime = fixture.runtime;

  const plan = singleTaskPlan({
    taskId: 'task.compose',
    operator: composeOperator,
    inputs: { source: valueBinding(sceneValue()) },
  });
  const opened = assertOk(await runtime.open('cmd.open.cancel', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.compose', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.1' }),
  ));

  const dispatched = assertOk(await runtime.dispatchReady(opened.runId));
  assert.equal(dispatched.dispatched.length, 1);
  const attemptId = dispatched.dispatched[0].attemptId;

  const beforeCancel = assertOk(await runtime.inspect(opened.runId));
  const stopping = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.compose', beforeCancel.seq),
    'task.compose',
  ));
  assert.equal(stopping.tasks['task.compose'], 'Stopping', 'the stop request is recorded before the answer arrives');
  assert.equal(executors.cancelCount('offer.compose'), 1, 'the executor was asked to stop');

  gate.release(producedCandidate('late'));
  const settled = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(settled.view.tasks['task.compose'], 'Cancelled', 'a late answer never succeeds a cancelled node');
  assert.equal(executors.count('offer.compose'), 1, 'nothing was re-dispatched');

  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.compose'));
  assert.equal(inspection.attempts.length, 1);
  assert.equal(inspection.attempts[0].attemptId, attemptId);
  assert.equal(inspection.gap, null);
  assert.ok(
    inspection.diagnostics.some((diagnostic) => diagnostic.code === 'runtime.late-result'),
    'the discarded answer is kept as a diagnostic',
  );

  const events = assertOk(await fixture.evidence.read(opened.runId, 0));
  const receiptEvents = events.filter((event) => event.eventType === 'receipt');
  assert.equal(receiptEvents.length, 1);
  const receipt = assertOk(await fixture.evidence.fetch(receiptEvents[0].payload));
  assert.equal(receipt.dispositionType, 'Interrupted');
  assert.equal(receipt.result, undefined, 'a discarded answer is not filed as a result');

  const cancelling = assertOk(await runtime.cancel(commandOf(opened.runId, 'cmd.cancel.run', settled.seq)));
  assert.equal(cancelling.statusType, 'Closed', 'a whole-run cancel converges to Closed once every node is terminal');
  const appendAfterClose = await runtime.append(
    commandOf(opened.runId, 'cmd.append.after-close', cancelling.seq),
    {
      runId: opened.runId,
      baseRevision: cancelling.revision,
      add: [],
      supersede: [],
      rationale: 'a closed run accepts no revision',
      evidence: [],
    },
  );
  assertRejected(appendAfterClose, 'runtime.closed');
});

test('revoking the authorization of a running attempt stops it and suspends the node', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.compose', () => gate.promise);
  const fixture = await openFixture(t, { executors, label: 'c07-revoke-late' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open(
    'cmd.open.revoke',
    singleTaskPlan({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
    fixture.policy.digest,
  ));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  const grant = grantFor(request, { grantId: 'grant.compose.revoke' });
  assertOk(await runtime.bind(commandOf(opened.runId, 'cmd.bind.revoke', beforeBind.seq), grant));
  assertOk(await runtime.dispatchReady(opened.runId));

  const beforeRevoke = assertOk(await runtime.inspect(opened.runId));
  const revoked = assertOk(await runtime.revoke(
    commandOf(opened.runId, 'cmd.revoke.grant', beforeRevoke.seq),
    grant.grantId,
  ));
  assert.equal(revoked.tasks['task.compose'], 'Stopping');
  await settle();
  assert.equal(executors.cancelCount('offer.compose'), 1);

  gate.release(producedCandidate('late-after-revoke'));
  const settled = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(settled.view.tasks['task.compose'], 'Suspended', 'the node waits for new authorization');
  assert.equal(executors.count('offer.compose'), 1, 'the in-flight attempt was not repeated');

  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.compose'));
  assert.ok(inspection.gap !== null);
  assert.equal(inspection.gap.gapType, 'AuthorizationRevoked');
  assert.equal(inspection.gap.resumeCondition.conditionType, 'AuthorizationBound');

  const resumeWithoutGrant = await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.without-grant', settled.seq),
    'task.compose',
  );
  assertRejected(resumeWithoutGrant, 'runtime.gap-not-cleared');
  assert.equal(executors.count('offer.compose'), 1, 'no authorization means no dispatch');

  const request2 = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.revoke.second', beforeBind2.seq),
    grantFor(request2, { grantId: 'grant.compose.second' }),
  ));
  const beforeResume2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.revoke.second', beforeResume2.seq),
    'task.compose',
  ));
  assert.equal(executors.count('offer.compose'), 1, 'the new authorization is not used until dispatch');
});

test('a cancelled publish enters Reconciling, never writes twice, and closes the old operation', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.publish', () => gate.promise);
  const publisher = createPublisher({
    resolutions: (count, state) => {
      if (count === 1) {
        return {
          statusType: 'Unknown',
          diagnostics: [{ code: 'provider.no-answer', severityType: 'Warning', message: 'the target did not answer yet' }],
        };
      }
      const intent = state.lastIntent;
      return {
        statusType: 'NotApplied',
        operationId: intent.operationId,
        request: intent.request,
        evidence: artifactRef('negative-proof'),
      };
    },
  });
  const fixture = await openFixture(t, { executors, publisher, label: 'c07-publish-reconcile' });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.publish',
      operator: publishOperator,
      inputs: { candidate: valueBinding(candidateValue('publish')) },
      target: { resourceId: 'resource.scene', expectedRevision: null },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.publish', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.publish'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.publish', beforeBind.seq),
    grantFor(request, { grantId: 'grant.publish.1' }),
  ));

  const dispatched = assertOk(await runtime.dispatchReady(opened.runId));
  assert.equal(dispatched.dispatched.length, 1);
  const intent = publisher.state.lastIntent;
  assert.ok(intent !== null, 'the intent was prepared before dispatch');

  const beforeCancel = assertOk(await runtime.inspect(opened.runId));
  const stopping = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.publish', beforeCancel.seq),
    'task.publish',
  ));
  assert.equal(stopping.tasks['task.publish'], 'Stopping');

  gate.release({
    statusType: 'Applied',
    proof: {
      operationId: intent.operationId,
      request: intent.request,
      revision: '1',
      evidence: artifactRef('late-proof'),
    },
  });
  const reconciling = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(reconciling.view.tasks['task.publish'], 'Reconciling', 'an uncertain write is verified, not cancelled');
  assert.equal(publisher.counters.commit, 0, 'a cancelled publish never commits again');
  assert.equal(publisher.counters.reconcile, 1);
  assert.equal(executors.count('offer.publish'), 1);

  const resolved = assertOk(await runtime.reconcilePending(opened.runId));
  assert.deepEqual(resolved.reconciled, ['task.publish']);
  assert.equal(publisher.counters.reconcile, 2);
  assert.equal(publisher.counters.commit, 0, 'the negative proof closes the operation without another write');
  assert.equal(executors.count('offer.publish'), 1, 'no second attempt was dispatched');
  assert.equal(publisher.state.intents.length, 1, 'the operationId was never replaced');

  const final = assertOk(await runtime.inspect(opened.runId));
  assert.equal(final.tasks['task.publish'], 'Cancelled');

  const intentEvents = assertOk(await fixture.evidence.read(opened.runId, 0))
    .filter((event) => event.eventType === 'intent');
  assert.equal(intentEvents.length, 1);
  const filedIntent = assertOk(await fixture.evidence.fetch(intentEvents[0].payload));
  assert.equal(filedIntent.operationId, intent.operationId);
});

test('append cannot rewrite a started node in place', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.compose', () => gate.promise);
  const fixture = await openFixture(t, { executors, label: 'c07-supersede-running' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open(
    'cmd.open.running',
    planOf([
      taskOf({
        taskId: 'task.compose',
        operator: composeOperator,
        inputs: { source: valueBinding(sceneValue()) },
      }),
      taskOf({
        taskId: 'task.finish',
        operator: finishOperator,
        inputs: { candidate: outputBinding('task.compose', 'candidate') },
        after: ['task.compose'],
      }),
    ]),
    fixture.policy.digest,
  ));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.running', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.1' }),
  ));
  assertOk(await runtime.dispatchReady(opened.runId));

  const view = assertOk(await runtime.inspect(opened.runId));
  assert.equal(view.tasks['task.compose'], 'Running');
  const refused = await runtime.append(
    commandOf(opened.runId, 'cmd.append.running', view.seq),
    {
      runId: opened.runId,
      baseRevision: view.revision,
      add: [],
      supersede: ['task.compose'],
      rationale: 'try to rewrite a node that has already started',
      evidence: [],
    },
  );
  assertRejected(refused, 'runtime.supersede-running');
  const unchanged = assertOk(await runtime.inspect(opened.runId));
  assert.equal(unchanged.tasks['task.compose'], 'Running');
  assert.equal(unchanged.revision, view.revision);

  gate.release(producedCandidate('compose'));
  const settled = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(settled.view.tasks['task.compose'], 'Succeeded');
  assert.equal(executors.count('offer.compose'), 1);
});

test('repeated stop requests keep one transition and one consumed authorization', async (t) => {
  const executors = createExecutors();
  const gate = deferred();
  executors.setBehaviour('offer.compose', () => gate.promise);
  const fixture = await openFixture(t, { executors, label: 'c07-repeat-stop' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open(
    'cmd.open.repeat-stop',
    planOf([
      taskOf({
        taskId: 'task.compose',
        operator: composeOperator,
        inputs: { source: valueBinding(sceneValue()) },
      }),
    ]),
    fixture.policy.digest,
  ));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  const grant = grantFor(request, { grantId: 'grant.compose.stop' });
  assertOk(await runtime.bind(commandOf(opened.runId, 'cmd.bind.stop', beforeBind.seq), grant));
  assertOk(await runtime.dispatchReady(opened.runId));

  const running = assertOk(await runtime.inspect(opened.runId));
  const stopping = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.first', running.seq),
    'task.compose',
  ));
  assert.equal(stopping.tasks['task.compose'], 'Stopping');

  const again = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.second', stopping.seq),
    'task.compose',
  ));
  assert.equal(again.tasks['task.compose'], 'Stopping', 'a second stop request does not invent a self transition');

  const revoked = assertOk(await runtime.revoke(
    commandOf(opened.runId, 'cmd.revoke.stopping', again.seq),
    grant.grantId,
  ));
  assert.equal(revoked.tasks['task.compose'], 'Stopping');
  await settle();
  assert.equal(executors.cancelCount('offer.compose'), 3, 'every stop request was forwarded to the in-flight attempt');

  gate.release(producedCandidate('late'));
  const settled = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(settled.view.tasks['task.compose'], 'Suspended', 'the latest durable reason wins');
  assert.equal(executors.count('offer.compose'), 1);

  const rebind = await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.consumed', settled.seq),
    grant,
  );
  assertRejected(rebind, 'runtime.grant-consumed');
});
