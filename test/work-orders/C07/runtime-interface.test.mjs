// C07 - interface conformance.
//
// The scheduler must expose exactly the eleven methods of the frozen Runtime
// interface in src/runtime/host-v1.d.ts and return exactly the six fields of
// RunView. The driver and recovery entry points are deliberately separate names,
// so a host can tell "the protocol surface" from "the host convenience surface".

import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOk, openFixture, planOf, sceneValue, taskOf, valueBinding, composeOperator } from './fixtures.mjs';

const RUNTIME_METHODS = ['open', 'append', 'bind', 'revoke', 'review', 'decide', 'suspend', 'resume', 'cancel', 'close', 'inspect'];
const DRIVER_METHODS = ['dispatchReady', 'step', 'runUntilQuiescent', 'reconcilePending', 'recoverRun', 'recoverFromStore'];
const RUN_VIEW_FIELDS = ['remaining', 'revision', 'runId', 'seq', 'statusType', 'tasks'];

test('the runtime exposes the frozen Runtime interface and a RunView with exactly its declared fields', async (t) => {
  const fixture = await openFixture(t, { label: 'c07-interface' });
  const runtime = fixture.runtime;
  for (const name of RUNTIME_METHODS) {
    assert.equal(typeof runtime[name], 'function', `Runtime.${name} must be a function`);
  }
  for (const name of DRIVER_METHODS) {
    assert.equal(typeof runtime[name], 'function', `the host driver needs ${name}`);
  }

  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.interface', plan, fixture.policy.digest));
  assert.deepEqual(Object.keys(opened).sort(), RUN_VIEW_FIELDS);
  assert.equal(opened.runId, 'run.cmd.open.interface');
  assert.equal(opened.revision, 1, 'open fixes graph revision 1');
  assert.equal(opened.seq, 1, 'open is the first run event');
  assert.equal(opened.statusType, 'Open');
  assert.deepEqual(opened.tasks, { 'task.compose': 'Pending' });
  assert.deepEqual(opened.remaining, { attempts: 10 });

  const inspected = assertOk(await runtime.inspect(opened.runId));
  assert.deepEqual(Object.keys(inspected).sort(), RUN_VIEW_FIELDS);
  assert.deepEqual(inspected, opened, 'inspect returns the same view at the same sequence');
});
