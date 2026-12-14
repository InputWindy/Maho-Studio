import assert from 'node:assert/strict';
import test from 'node:test';
import { planPartialRebuild } from '../../../host/revisions/index.mjs';
import { baseDispatchRequest, makeGate, makeHarness, makePlan, makeProvider } from '../../work-orders/C10/fixtures.mjs';
import { NOW, cacheFor, nodeOf, revisionOf } from '../../work-orders/C20/fixtures.mjs';

function reviewedTask(t) {
  const provider = makeProvider('worker');
  const gate = makeGate({ providers: [provider], permissions: { 'offer.worker': ['ExecuteTool'] } });
  const resource = { deviceId: 'cpu', reserved: { workerSlots: 1 } };
  const calls = [];
  const { dispatcher, pool } = makeHarness({
    gate, devices: [{ deviceId: 'cpu', capacity: resource.reserved }],
    executor: { async run(context) { calls.push(context); return { statusType: 'Succeeded' }; } },
  });
  t.after(() => dispatcher.close());
  const generated = { generatorProviderId: 'offer.author', scriptContent: 'return input;' };
  const review = gate.approveCodeReview({ ...generated, taskId: 'approved', reviewerId: 'independent' });
  assert.equal(review.statusType, 'Ok');
  const { codeReviewId } = review.value;
  function submit(taskId, generatorProviderId = generated.generatorProviderId) {
    return dispatcher.submit(baseDispatchRequest({
      taskId, plan: makePlan({ taskId }), provider, resource, requiredTools: [], permissions: ['ExecuteTool'],
      generatedCode: { ...generated, generatorProviderId, codeReviewId },
    }));
  }
  return { dispatcher, pool, gate, resource, codeReviewId, calls, submit };
}

test('A09 | identical bytes cannot transfer a scoped review to another task or generator', async (t) => {
  const { submit, dispatcher, calls } = reviewedTask(t);
  for (const args of [['unrelated'], ['approved', 'offer.other']]) {
    const denied = await submit(...args);
    assert.equal(denied.statusType, 'Rejected');
    assert.equal(denied.diagnostics[0].code, 'CodeReviewRejected');
  }
  assert.equal(calls.length, 0);
  const accepted = await submit('approved');
  assert.equal(accepted.statusType, 'Ok');
  assert.equal((await dispatcher.settle(accepted.value.dispatchId)).stateType, 'Succeeded');
  assert.equal(calls.length, 1);
});

test('A09 | revocation while waiting for quota blocks execution and frees the lease', async (t) => {
  const { submit, dispatcher, pool, gate, resource, codeReviewId, calls } = reviewedTask(t);
  const held = pool.requestLease({ runId: 'busy', taskId: 'occupied', attemptId: 'holding', ...resource });
  assert.equal(held.statusType, 'Ok');
  const queued = await submit('approved');
  assert.equal(queued.value.stateType, 'Queued');
  assert.equal(gate.revokeCodeReview(codeReviewId).statusType, 'Ok');
  assert.equal(pool.releaseLease(held.value.lease.leaseId).statusType, 'Ok');
  const stopped = await dispatcher.settle(queued.value.dispatchId);
  assert.equal(stopped.stateType, 'Failed');
  assert.equal(stopped.diagnostics[0].code, 'CodeReviewRejected');
  assert.equal(calls.length, 0);
  assert.deepEqual(stopped.costRecordIds, []);
  assert.equal(pool.summary().devices[0].activeLeaseCount, 0);
});

test('A07 | a configured content verifier must positively confirm reuse', () => {
  const node = nodeOf({ nodeId: 'entry', version: 'v1' });
  const rebuild = (result) => planPartialRebuild(revisionOf('old', [node]), revisionOf('new', [node]), {
    now: NOW, cacheEntries: [cacheFor(node)], verifyContentDigest: () => result,
  });
  for (const response of [undefined, null, false, { statusType: 'Unknown' }, Promise.resolve(false)]) {
    const plan = rebuild(response);
    assert.equal(plan.statusType, 'Blocked');
    assert.deepEqual(plan.reusableNodes, []);
    assert.equal(plan.blockingFindings[0].reasonType, 'ContentDigestVerificationFailed');
  }
  for (const response of [true, { statusType: 'Verified' }]) {
    assert.deepEqual(rebuild(response).reusableNodes.map((entry) => entry.nodeId), ['entry']);
  }
});
