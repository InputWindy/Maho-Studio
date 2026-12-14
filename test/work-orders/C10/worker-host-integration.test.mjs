// C10 - the two host integrations.
//
// First: the dispatcher drives a real C09 WorkerHost. A real child process is
// launched inside the C09 isolation workspace, its receipt is mapped to a
// dispatch outcome, and its measured wall time reaches the cost ledger.
//
// Second: the C07 Runtime adapter. The runtime calls `executor.execute({...})`
// and expects a protocol Outcome; the adapter turns that call into a full
// dispatch (plan check, selection, policy, quota) and returns the Outcome the
// executor produced. A refused dispatch becomes a failed Outcome, never a throw.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createRuntimeDispatchExecutor, createWorkerHostExecutor } from '../../../host/dispatch/dispatcher.mjs';
import { PERMISSION as C09_PERMISSION, createFixture, requestFor } from '../C09/harness.mjs';
import {
  baseDispatchRequest,
  boundResolution,
  createMeasuringExecutor,
  makeGate,
  makeHarness,
  makePlan,
} from './fixtures.mjs';

test('a dispatch runs a real C09 worker process, maps its receipt and records the measured cost', async () => {
  const fixture = await createFixture({ label: 'c10-dispatch', sampleIntervalMs: 50 });
  const gate = makeGate({
    providers: [fixture.provider],
    permissions: { [fixture.provider.offerId]: ['ExecuteTool', 'ReadInput'] },
    toolBindings: [{ toolId: 'node', statusType: 'Verified' }],
    allowedWritePaths: ['staging'],
  });
  const executor = createWorkerHostExecutor({
    host: fixture.host,
    buildRequest: (context) => requestFor(fixture, context.attemptId, { requiredPermission: C09_PERMISSION }),
  });
  const harness = makeHarness({
    gate,
    devices: [{ deviceId: 'cpu', capacity: { ramMib: 8192, workerSlots: 4 } }],
    executor,
  });
  const { dispatcher, pool, ledger } = harness;

  try {
    const submitted = await dispatcher.submit(
      baseDispatchRequest({
        provider: fixture.provider,
        resolution: boundResolution(fixture.provider),
        resource: { deviceId: 'cpu', reserved: { ramMib: 512 }, priority: 1 },
        requiredTools: ['node'],
        permissions: ['ExecuteTool', 'ReadInput'],
        requestedWritePaths: ['staging/receipt.txt'],
        estimatedLimit: { budgetUnits: 1, wallMs: 30000 },
        execution: { fixture: 'c09' },
      }),
    );
    assert.equal(submitted.statusType, 'Ok', JSON.stringify(submitted.diagnostics ?? submitted));
    assert.equal(submitted.value.stateType, 'Running');

    const record = await dispatcher.settle(submitted.value.dispatchId);
    assert.equal(record.stateType, 'Succeeded', JSON.stringify(record.diagnostics));
    assert.equal(record.result.receipt.receiptStatusType, 'Produced');
    assert.equal(record.result.outcome.statusType, 'Produced');
    assert.equal(record.result.receipt.process.exitCode, 0);
    assert.equal(record.result.receipt.process.shellUsed, false);
    assert.equal(record.result.receipt.attempt.attemptId, 'attempt.c10');

    const cost = ledger.recordOf(record.costRecordIds[0]);
    assert.equal(cost.stateType, 'Closed');
    assert.equal(cost.actualCost.costStatusType, 'Measured');
    assert.ok(cost.actualCost.values.wallMs >= 0);
    assert.equal(cost.selectionExplanation.chosenProviderId.includes('offer.c09'), true);

    const released = pool.getLease(record.leaseId);
    assert.equal(released.stateType, 'Released');
    assert.equal(pool.summary().devices[0].activeLeaseCount, 0);
    assert.equal(pool.summary().queue.length, 0);
  } finally {
    dispatcher.close();
    fixture.dispose();
  }
});

test('the C07 runtime adapter returns the protocol outcome and turns a refusal into a failed outcome', async () => {
  const measuring = createMeasuringExecutor({
    behaviour: () => ({ durationMs: 5, budgetUnits: 1 }),
  });
  const harness = makeHarness({ executor: measuring });
  const { dispatcher } = harness;

  try {
    const adapter = createRuntimeDispatchExecutor({
      dispatcher,
      buildRequest: (runtimeRequest) => ({
        ...baseDispatchRequest({
          dispatchId: `dispatch.${runtimeRequest.invocation.attempt.attemptId}`,
          taskId: runtimeRequest.invocation.attempt.taskId,
          attemptId: runtimeRequest.invocation.attempt.attemptId,
          execution: { runtimeRequest },
        }),
        plan: makePlan({ taskId: runtimeRequest.invocation.attempt.taskId }),
      }),
    });

    const outcome = await adapter.execute({
      invocation: {
        attempt: { runId: 'run.runtime', taskId: 'task.runtime', attemptId: 'attempt.runtime', planRevision: 1 },
      },
      workspace: { relativePath: 'staging' },
    });
    assert.equal(outcome.statusType, 'Produced');
    assert.deepEqual(outcome.outputs, {});
    assert.equal(measuring.state.calls.length, 1);
    assert.equal(measuring.state.calls[0].taskId, 'task.runtime');

    const refusingAdapter = createRuntimeDispatchExecutor({
      dispatcher,
      buildRequest: () => baseDispatchRequest({ dispatchId: 'dispatch.refused', requiredTools: ['unbound-runtime'] }),
    });
    const refused = await refusingAdapter.execute({ invocation: {}, workspace: {} });
    assert.equal(refused.statusType, 'Failed');
    assert.equal(refused.diagnostics[0].code, 'UnknownToolBinding');
    assert.equal(measuring.state.calls.length, 1);
  } finally {
    dispatcher.close();
  }
});
