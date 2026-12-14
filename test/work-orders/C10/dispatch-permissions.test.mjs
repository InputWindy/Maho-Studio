// C10 - positive case 2: priority, yield, cancel, and the separation of code
// generation from tool execution.
//
// First half: a high-priority request preempts a low-priority one by yield, the
// yielded request is resumed afterwards, and cancelling one request never
// disturbs another.
//
// Second half: a provider that may only generate code produces a script. The
// same provider cannot execute it; an executor provider cannot execute it before
// the host approved the exact bytes; an approval of different bytes does not
// transfer; and only after the host records an independent review of that digest
// does the executing stage run.

import assert from 'node:assert/strict';
import test from 'node:test';

import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import {
  baseDispatchRequest,
  createMeasuringExecutor,
  makeGate,
  makeHarness,
  makeProvider,
} from './fixtures.mjs';

const GPU_RESOURCE = { deviceId: 'gpu:0', reserved: { vramMib: 8000 } };

test('a high-priority request preempts a low one by yield; the yielded request resumes and a cancel leaves others intact', async () => {
  const provider = makeProvider('alpha');
  const harness = makeHarness({
    gate: makeGate({
      providers: [provider],
      permissions: { 'offer.alpha': ['ExecuteTool', 'ReadInput'] },
    }),
    executorOptions: {
      behaviour: (context) => ({
        durationMs: context.taskId === 'task.low' ? 150 : 30,
        peak: { vramMib: 7800 },
        budgetUnits: 1,
      }),
    },
  });
  const { dispatcher, pool, executor } = harness;

  try {
    const low = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dispatchId: 'dispatch.low',
        taskId: 'task.low',
        attemptId: 'attempt.low',
        resource: { ...GPU_RESOURCE, priority: 1 },
      }),
    );
    assert.equal(low.statusType, 'Ok');
    assert.equal(low.value.stateType, 'Running');

    const high = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dispatchId: 'dispatch.high',
        taskId: 'task.high',
        attemptId: 'attempt.high',
        resource: { ...GPU_RESOURCE, priority: 9 },
      }),
    );
    assert.equal(high.statusType, 'Ok');
    assert.equal(high.value.stateType, 'Queued');
    assert.equal(high.value.pendingReason.pendingReasonType, 'InsufficientDeviceCapacity');

    const yielded = await dispatcher.yieldDispatch('dispatch.low', { reasonType: 'PriorityYield' });
    assert.equal(yielded.statusType, 'Ok', JSON.stringify(yielded.diagnostics ?? yielded));
    assert.equal(yielded.value.stateType, 'Yielded');
    assert.equal(yielded.value.stopConfirmed, true);
    assert.equal(pool.getLease(yielded.value.leaseId).stateType, 'Yielded');
    assert.ok(executor.state.aborted.some((entry) => entry.dispatchId === 'dispatch.low'));

    const highRecord = await dispatcher.settle('dispatch.high');
    assert.equal(highRecord.stateType, 'Succeeded');

    // The yielded dispatch is resumed by the host, not silently restarted.
    const resumed = await dispatcher.resumeDispatch('dispatch.low');
    assert.equal(resumed.statusType, 'Ok', JSON.stringify(resumed.diagnostics ?? resumed));
    assert.ok(['Queued', 'Running'].includes(resumed.value.stateType));

    const lowRecord = await dispatcher.settle('dispatch.low');
    assert.equal(lowRecord.stateType, 'Succeeded');
    assert.equal(lowRecord.runOrdinal, 2);
    assert.equal(executor.state.peakConcurrent, 1);

    // A queued request can be cancelled without touching the active one. A
    // holder occupies the device so the two later requests really are queued.
    const holder = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dispatchId: 'dispatch.holder',
        taskId: 'task.holder',
        attemptId: 'attempt.holder',
        resource: { ...GPU_RESOURCE, priority: 1 },
        execution: { executionType: 'Hold' },
      }),
    );
    assert.equal(holder.value.stateType, 'Running');

    const queued = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dispatchId: 'dispatch.queued',
        taskId: 'task.queued',
        attemptId: 'attempt.queued',
        resource: { ...GPU_RESOURCE, priority: 1 },
      }),
    );
    assert.equal(queued.statusType, 'Ok');
    assert.equal(queued.value.stateType, 'Queued');

    const cancelling = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dispatchId: 'dispatch.cancelling',
        taskId: 'task.cancelling',
        attemptId: 'attempt.cancelling',
        resource: { ...GPU_RESOURCE, priority: 5 },
      }),
    );
    assert.equal(cancelling.value.stateType, 'Queued');

    const cancelledQueued = await dispatcher.cancel('dispatch.cancelling', { reasonType: 'UserCancelled' });
    assert.equal(cancelledQueued.statusType, 'Ok');
    assert.equal(cancelledQueued.value.stateType, 'Cancelled');
    assert.equal(dispatcher.describe('dispatch.queued').stateType, 'Queued');
    assert.equal(dispatcher.describe('dispatch.holder').stateType, 'Running');

    const cancelledSecond = await dispatcher.cancel('dispatch.queued', { reasonType: 'UserCancelled' });
    assert.equal(cancelledSecond.statusType, 'Ok');
    assert.equal(cancelledSecond.value.stateType, 'Cancelled');
    assert.equal(dispatcher.describe('dispatch.holder').stateType, 'Running');

    const cancelledActive = await dispatcher.cancel('dispatch.holder', { reasonType: 'UserCancelled' });
    assert.equal(cancelledActive.statusType, 'Ok');
    assert.equal(cancelledActive.value.stateType, 'Cancelled');
    assert.equal(cancelledActive.value.stopConfirmed, true);
    assert.equal(pool.summary().devices[0].activeLeaseCount, 0);
    assert.equal(pool.summary().queue.length, 0);

    const cancelledAgain = await dispatcher.cancel('dispatch.holder');
    assert.equal(cancelledAgain.statusType, 'Rejected');
    assert.equal(cancelledAgain.diagnostics[0].code, 'dispatch.not-cancellable');

    const summary = dispatcher.summary();
    assert.equal(summary.byState.Cancelled, 3);
    assert.equal(summary.byState.Succeeded, 2);
    assert.equal(summary.byState.Yielded, 0);
  } finally {
    dispatcher.close();
  }
});

test('code generation and tool execution are separate permissions, and execution needs an independent review of the exact bytes', async () => {
  const generator = makeProvider('gen');
  const executorProvider = makeProvider('exec');
  const contexts = [];
  const measuring = createMeasuringExecutor({
    behaviour: () => ({ durationMs: 5, peak: { vramMib: 64 }, budgetUnits: 1 }),
  });
  const harness = makeHarness({
    gate: makeGate({
      providers: [generator, executorProvider],
      permissions: {
        'offer.gen': ['GenerateCode', 'ReadInput'],
        'offer.exec': ['ExecuteTool', 'ReadInput'],
      },
      toolBindings: [{ toolId: 'blender', statusType: 'Verified' }],
    }),
    executor: {
      async run(context) {
        contexts.push(context);
        return measuring.run(context);
      },
    },
  });
  const { dispatcher, pool, gate, ledger } = harness;
  const script = 'def build(scene):\n    return scene\n';
  const scriptDigest = sha256Utf8(script);
  const cpuResource = { deviceId: 'cpu', reserved: { workerSlots: 1 } };

  try {
    // 1. The generator runs with GenerateCode only.
    const generated = await dispatcher.submit(
      baseDispatchRequest({
        provider: generator,
        dispatchId: 'dispatch.generate',
        taskId: 'task.generate',
        attemptId: 'attempt.generate',
        permissions: ['GenerateCode', 'ReadInput'],
        requiredTools: [],
        requestedWritePaths: ['notes/script.py'],
        resource: cpuResource,
        execution: { executionType: 'GenerateCode', scriptContent: script },
      }),
    );
    assert.equal(generated.statusType, 'Ok', JSON.stringify(generated.diagnostics ?? generated));
    assert.equal((await dispatcher.settle('dispatch.generate')).stateType, 'Succeeded');
    assert.deepEqual(contexts[0].permissions, ['GenerateCode', 'ReadInput']);

    // 2. The generator cannot execute what it generated: one permission never
    // implies another.
    const generatorExecutes = await dispatcher.submit(
      baseDispatchRequest({
        provider: generator,
        dispatchId: 'dispatch.generate-execute',
        taskId: 'task.generate',
        attemptId: 'attempt.generate-execute',
        permissions: ['ExecuteTool', 'ReadInput'],
        requiredTools: ['blender'],
        requestedWritePaths: ['staging/build.py'],
        resource: cpuResource,
        generatedCode: { scriptContent: script, generatorProviderId: 'offer.gen' },
      }),
    );
    assert.equal(generatorExecutes.statusType, 'Rejected');
    assert.equal(generatorExecutes.diagnostics[0].code, 'PermissionDenied');
    assert.match(generatorExecutes.diagnostics[0].message, /ExecuteTool/);
    assert.equal(contexts.length, 1, 'the generator identity must not reach the executor with tool rights');

    // 3. An executor with ExecuteTool cannot run generated code before the host
    // reviewed it.
    const unreviewed = await dispatcher.submit(
      baseDispatchRequest({
        provider: executorProvider,
        dispatchId: 'dispatch.execute-unreviewed',
        taskId: 'task.execute',
        attemptId: 'attempt.execute-unreviewed',
        permissions: ['ExecuteTool', 'ReadInput'],
        requiredTools: ['blender'],
        requestedWritePaths: ['staging/build.py'],
        resource: cpuResource,
        generatedCode: { scriptContent: script, generatorProviderId: 'offer.gen' },
      }),
    );
    assert.equal(unreviewed.statusType, 'Rejected');
    assert.equal(unreviewed.diagnostics[0].code, 'CodeReviewMissing');

    // 4. An approval of different bytes does not transfer.
    const otherScript = 'def build(scene):\n    return None\n';
    const otherReview = gate.approveCodeReview({
      generatorProviderId: 'offer.gen',
      reviewerId: 'host.reviewer',
      scriptContent: otherScript,
      taskId: 'task.execute',
    });
    assert.equal(otherReview.statusType, 'Ok');
    const mismatched = await dispatcher.submit(
      baseDispatchRequest({
        provider: executorProvider,
        dispatchId: 'dispatch.execute-mismatch',
        taskId: 'task.execute',
        attemptId: 'attempt.execute-mismatch',
        permissions: ['ExecuteTool', 'ReadInput'],
        requiredTools: ['blender'],
        requestedWritePaths: ['staging/build.py'],
        resource: cpuResource,
        generatedCode: {
          scriptContent: script,
          codeReviewId: otherReview.value.codeReviewId,
          generatorProviderId: 'offer.gen',
        },
      }),
    );
    assert.equal(mismatched.statusType, 'Rejected');
    assert.equal(mismatched.diagnostics[0].code, 'CodeReviewDigestMismatch');

    // 5. The generator cannot approve its own code.
    const selfApproval = gate.approveCodeReview({
      generatorProviderId: 'offer.gen',
      reviewerId: 'offer.gen',
      scriptContent: script,
    });
    assert.equal(selfApproval.statusType, 'Rejected');
    assert.equal(selfApproval.diagnostics[0].code, 'CodeReviewSelfApproval');

    // 6. The host reviews exactly these bytes; the independent executor may run.
    const review = gate.approveCodeReview({
      generatorProviderId: 'offer.gen',
      reviewerId: 'host.reviewer',
      scriptContent: script,
      taskId: 'task.execute',
    });
    assert.equal(review.statusType, 'Ok');
    assert.equal(review.value.approvalSchema, 'maho.code-review-approval/1');
    assert.equal(review.value.scriptDigest, scriptDigest);
    assert.equal(review.value.stateType, 'Approved');
    assert.equal(review.value.scriptBytes, Buffer.byteLength(script, 'utf8'));

    const executed = await dispatcher.submit(
      baseDispatchRequest({
        provider: executorProvider,
        dispatchId: 'dispatch.execute-reviewed',
        taskId: 'task.execute',
        attemptId: 'attempt.execute-reviewed',
        permissions: ['ExecuteTool', 'ReadInput'],
        requiredTools: ['blender'],
        requestedWritePaths: ['staging/build.py'],
        resource: cpuResource,
        generatedCode: {
          scriptContent: script,
          codeReviewId: review.value.codeReviewId,
          generatorProviderId: 'offer.gen',
        },
        execution: { executionType: 'ExecuteTool', scriptDigest },
      }),
    );
    assert.equal(executed.statusType, 'Ok', JSON.stringify(executed.diagnostics ?? executed));
    const executedRecord = await dispatcher.settle('dispatch.execute-reviewed');
    assert.equal(executedRecord.stateType, 'Succeeded');
    assert.equal(executedRecord.policyDecision.codeReview.codeReviewId, review.value.codeReviewId);
    assert.equal(executedRecord.policyDecision.codeReview.scriptDigest, scriptDigest);
    assert.equal(executedRecord.policyDecision.codeReview.reviewerId, 'host.reviewer');
    assert.ok(executedRecord.policyDecision.checks.includes('CodeReviewApproved'));
    assert.deepEqual(contexts.at(-1).permissions, ['ExecuteTool', 'ReadInput']);
    assert.equal(contexts.at(-1).codeReview.scriptDigest, scriptDigest);
    assert.equal(contexts.at(-1).provider.offerId, 'offer.exec');

    // 7. Rescinding the review stops further execution of those bytes.
    const revoked = gate.revokeCodeReview(review.value.codeReviewId);
    assert.equal(revoked.statusType, 'Ok');
    const afterRevoke = await dispatcher.submit(
      baseDispatchRequest({
        provider: executorProvider,
        dispatchId: 'dispatch.execute-revoked',
        taskId: 'task.execute',
        attemptId: 'attempt.execute-revoked',
        permissions: ['ExecuteTool', 'ReadInput'],
        requiredTools: ['blender'],
        requestedWritePaths: ['staging/build.py'],
        resource: cpuResource,
        generatedCode: {
          scriptContent: script,
          codeReviewId: review.value.codeReviewId,
          generatorProviderId: 'offer.gen',
        },
      }),
    );
    assert.equal(afterRevoke.statusType, 'Rejected');
    assert.equal(afterRevoke.diagnostics[0].code, 'CodeReviewRejected');

    // The successful executions left measured cost records behind.
    const costs = ledger.listRecords({ runId: 'run.c10' });
    assert.ok(costs.length >= 2);
    assert.equal(costs.every((record) => record.actualCost.costStatusType === 'Measured'), true);
    assert.equal(pool.summary().devices.find((device) => device.deviceId === 'cpu').activeLeaseCount, 0);
  } finally {
    dispatcher.close();
  }
});
