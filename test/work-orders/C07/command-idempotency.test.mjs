// C07 - negative case 3.
//
// Duplicate delivery is caught by (commandId, request digest), and a command
// that raced with the scheduler is caught by expectedSeq. Neither path may
// re-apply an effect: a replayed command returns the original RunView, a
// conflicting one is refused, and a stale one changes nothing.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertOk,
  assertRejected,
  branchPlan,
  commandOf,
  composeOperator,
  createExecutors,
  grantFor,
  openFixture,
  planOf,
  producedCandidate,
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

test('a commandId is idempotent for identical parameters and conflicting otherwise', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose'));
  const fixture = await openFixture(t, { executors, label: 'c07-idempotent' });
  const runtime = fixture.runtime;
  const plan = branchPlan();

  const first = assertOk(await runtime.open('cmd.open.once', plan, fixture.policy.digest));
  const second = assertOk(await runtime.open('cmd.open.once', plan, fixture.policy.digest));
  assert.deepEqual(second, first, 'the same open command returns the original run view');
  assert.deepEqual(await fixture.evidence.journalStore.runIds(), [first.runId], 'only one run was created');

  const changedPlan = planOf([taskOf({
    taskId: 'task.compose',
    operator: composeOperator,
    inputs: { source: valueBinding(sceneValue('other')) },
  })]);
  const conflict = await runtime.open('cmd.open.once', changedPlan, fixture.policy.digest);
  assertRejected(conflict, 'runtime.command-conflict');

  const request = assertOk(await runtime.grantRequest(first.runId, 'task.compose'));
  const grant = grantFor(request, { grantId: 'grant.compose.1' });
  const beforeBind = assertOk(await runtime.inspect(first.runId));
  const bound = assertOk(await runtime.bind(commandOf(first.runId, 'cmd.bind.once', beforeBind.seq), grant));
  const boundAgain = assertOk(await runtime.bind(commandOf(first.runId, 'cmd.bind.once', beforeBind.seq), grant));
  assert.deepEqual(boundAgain, bound, 'the same bind command returns the original result');
  assert.equal(boundAgain.seq, bound.seq, 're-delivery does not consume a sequence number');

  const otherGrant = grantFor(request, { grantId: 'grant.compose.other' });
  const grantConflict = await runtime.bind(
    commandOf(first.runId, 'cmd.bind.once', beforeBind.seq),
    otherGrant,
  );
  assertRejected(grantConflict, 'runtime.command-conflict');

  const stale = await runtime.bind(
    commandOf(first.runId, 'cmd.bind.stale', beforeBind.seq - 1),
    grant,
  );
  assertRejected(stale, 'runtime.seq-conflict');
  const view = assertOk(await runtime.inspect(first.runId));
  assert.equal(view.seq, bound.seq, 'a refused command leaves the sequence untouched');
  assert.equal(executors.count('offer.compose'), 0);
});

test('an append prepared against an older graph revision is refused', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose'));
  executors.setBehaviour('offer.finish', () => producedCandidate('finish'));
  const fixture = await openFixture(t, { executors, label: 'c07-revision-conflict' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open('cmd.open.revision', branchPlan(), fixture.policy.digest));
  const firstAppend = assertOk(await runtime.append(
    commandOf(opened.runId, 'cmd.append.first', opened.seq),
    {
      runId: opened.runId,
      baseRevision: opened.revision,
      add: [sceneTask('task.extra')],
      supersede: [],
      rationale: 'a first addition',
      evidence: [],
    },
  ));
  assert.equal(firstAppend.revision, opened.revision + 1);

  const staleAppend = await runtime.append(
    commandOf(opened.runId, 'cmd.append.stale', firstAppend.seq),
    {
      runId: opened.runId,
      baseRevision: opened.revision,
      add: [sceneTask('task.other')],
      supersede: [],
      rationale: 'prepared against the previous revision',
      evidence: [],
    },
  );
  assertRejected(staleAppend, 'runtime.revision-conflict');
  const view = assertOk(await runtime.inspect(opened.runId));
  assert.equal(view.revision, firstAppend.revision);
  assert.equal(view.tasks['task.other'], undefined, 'the refused revision added nothing');
});

test('repeating suspend and cancel never revives a node and re-delivery returns the original result', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose'));
  const fixture = await openFixture(t, { executors, label: 'c07-repeat-control' });
  const runtime = fixture.runtime;

  const opened = assertOk(await runtime.open('cmd.open.repeat', branchPlan(), fixture.policy.digest));
  const beforeSuspend = assertOk(await runtime.inspect(opened.runId));
  const suspended = assertOk(await runtime.suspend(
    commandOf(opened.runId, 'cmd.suspend.once', beforeSuspend.seq),
    'task.compose',
  ));
  assert.equal(suspended.tasks['task.compose'], 'Suspended');

  const repeated = assertOk(await runtime.suspend(
    commandOf(opened.runId, 'cmd.suspend.again', suspended.seq),
    'task.compose',
  ));
  assert.equal(repeated.tasks['task.compose'], 'Suspended', 'a second suspend does not wake or re-queue the node');
  assert.equal(repeated.seq, suspended.seq + 1, 'the accepted no-op is still filed for duplicate detection');

  const cancelled = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.once', repeated.seq),
    'task.compose',
  ));
  assert.equal(cancelled.tasks['task.compose'], 'Cancelled');
  const cancelledAgain = assertOk(await runtime.cancel(
    commandOf(opened.runId, 'cmd.cancel.once', repeated.seq),
    'task.compose',
  ));
  assert.deepEqual(cancelledAgain, cancelled, 're-delivered cancel returns the original view');
  assert.equal(cancelledAgain.tasks['task.compose'], 'Cancelled');

  const afterCancel = await runtime.suspend(
    commandOf(opened.runId, 'cmd.suspend.after-cancel', cancelled.seq),
    'task.compose',
  );
  assertRejected(afterCancel, 'runtime.task-terminal');

  const unknown = await runtime.inspect('run.does-not-exist');
  assertRejected(unknown, 'runtime.run-not-found');
  assert.equal(executors.count('offer.compose'), 0);
});
