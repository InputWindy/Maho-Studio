// C10 - positive case 1: one device, two requests that do not fit together.
//
// The pool is configured with a 12000 MiB GPU. Two dispatches each declare 8000
// MiB. The executor is a real asynchronous run that holds a timer and measures
// its own overlap, so "they never run together" is observed rather than assumed.
//
// The case also checks the artefacts a host has to be able to read afterwards:
// the pending reason with the available amount, the measured peak, the selection
// explanation and the cost records.

import assert from 'node:assert/strict';
import test from 'node:test';

import { baseDispatchRequest, makeHarness, makeProvider, providerIdOf } from './fixtures.mjs';

const SHORT_MS = 60;
const LONG_MS = 110;

test('two requests that do not fit on one GPU never run together, and the queue resumes the second', async () => {
  const provider = makeProvider('alpha');
  const harness = makeHarness({
    executorOptions: {
      behaviour: (context) =>
        context.taskId === 'task.a'
          ? { durationMs: SHORT_MS, peak: { vramMib: 7600 }, budgetUnits: 2 }
          : { durationMs: LONG_MS, peak: { vramMib: 7800 }, budgetUnits: 3 },
    },
  });
  const { dispatcher, pool, ledger, executor } = harness;

  try {
    const common = {
      provider,
      permissions: ['ExecuteTool', 'ReadInput'],
      resource: { deviceId: 'gpu:0', reserved: { vramMib: 8000 } },
    };
    const first = await dispatcher.submit(
      baseDispatchRequest({
        ...common,
        dispatchId: 'dispatch.a',
        taskId: 'task.a',
        attemptId: 'attempt.a',
        resource: { ...common.resource, priority: 2 },
      }),
    );
    assert.equal(first.statusType, 'Ok', JSON.stringify(first.diagnostics ?? first));
    assert.equal(first.value.stateType, 'Running');

    const second = await dispatcher.submit(
      baseDispatchRequest({
        ...common,
        dispatchId: 'dispatch.b',
        taskId: 'task.b',
        attemptId: 'attempt.b',
        resource: { ...common.resource, priority: 1 },
      }),
    );
    assert.equal(second.statusType, 'Ok', JSON.stringify(second.diagnostics ?? second));
    assert.equal(second.value.stateType, 'Queued');
    assert.equal(second.value.pendingReason.pendingReasonType, 'InsufficientDeviceCapacity');
    assert.deepEqual(second.value.pendingReason.available, { vramMib: 4000 });
    assert.deepEqual(second.value.pendingReason.demand, { vramMib: 8000 });
    assert.deepEqual(second.value.pendingReason.deficits, [
      { dimension: 'vramMib', required: 8000, available: 4000, shortfall: 4000 },
    ]);
    assert.equal(second.value.pendingReason.queuePosition, 1);

    // The first is genuinely running while the second waits.
    assert.equal(executor.state.active, 1);
    assert.equal(executor.state.calls.length, 1);
    assert.equal(executor.state.calls[0].taskId, 'task.a');
    assert.equal(dispatcher.describe('dispatch.b').stateType, 'Queued');

    const firstRecord = await dispatcher.settle('dispatch.a');
    assert.equal(firstRecord.stateType, 'Succeeded');
    assert.equal(firstRecord.stopConfirmed, true);
    assert.deepEqual(
      firstRecord.diagnostics.map((entry) => entry.severityType).filter((severityType) => severityType === 'Error'),
      [],
    );

    const secondRecord = await dispatcher.settle('dispatch.b');
    assert.equal(secondRecord.stateType, 'Succeeded');
    assert.equal(secondRecord.pendingReason, null);

    // Real overlap measurement: one attempt at a time, and B started only after
    // A had finished.
    assert.equal(executor.state.peakConcurrent, 1, 'two attempts were active at the same time');
    const callA = executor.state.calls.find((call) => call.taskId === 'task.a');
    const callB = executor.state.calls.find((call) => call.taskId === 'task.b');
    assert.ok(Number.isFinite(callA.finishedAt));
    assert.ok(Number.isFinite(callB.finishedAt));
    assert.ok(callB.at >= callA.finishedAt, `B started at ${callB.at} before A finished at ${callA.finishedAt}`);

    // Device accounting afterwards.
    const summary = pool.summary();
    assert.equal(summary.devices.length, 2);
    const gpu = summary.devices.find((device) => device.deviceId === 'gpu:0');
    assert.equal(gpu.capacity.vramMib, 12000);
    assert.equal(gpu.reservedNow.vramMib, 0);
    assert.equal(gpu.availableNow.vramMib, 12000);
    assert.equal(gpu.activeLeaseCount, 0);
    assert.equal(gpu.queuedLeaseCount, 0);
    assert.equal(gpu.peakReserved.vramMib, 8000);
    assert.equal(gpu.peakObservedSum.vramMib, 7800);
    assert.equal(gpu.overCapacity, false);
    assert.equal(summary.queue.length, 0);
    assert.equal(summary.leaseCounts.Released, 2);

    assert.equal(pool.getLease(firstRecord.leaseId).peakObserved.vramMib, 7600);
    assert.equal(pool.getLease(secondRecord.leaseId).peakObserved.vramMib, 7800);

    // Every dispatch left a cost record with a measured cost and an explanation.
    const costs = ledger.listRecords();
    assert.equal(costs.length, 2);
    assert.equal(costs.every((record) => record.stateType === 'Closed'), true);
    assert.equal(costs.every((record) => record.actualCost.costStatusType === 'Measured'), true);
    assert.equal(costs.every((record) => record.estimatedLimit.budgetUnits === 10), true);
    for (const record of costs) {
      assert.equal(record.selectionExplanation.policyType, 'DeterministicFirst');
      assert.equal(record.selectionExplanation.chosenProviderId, providerIdOf(provider));
      assert.ok(record.selectionExplanation.ruleNames.includes('PreferDeterministic'));
      assert.ok(record.selectionExplanation.ruleNames.includes('CanonicalProviderKeyTieBreak'));
      assert.equal(record.selectionExplanation.ranking[0].providerId, providerIdOf(provider));
      assert.ok(record.actualCost.values.wallMs > 0);
      assert.ok(record.actualCost.values.budgetUnits === 2 || record.actualCost.values.budgetUnits === 3);
    }
    const costSummary = ledger.summary();
    assert.equal(costSummary.measuredCount, 2);
    assert.equal(costSummary.unknownCount, 0);
    assert.equal(costSummary.openCount, 0);
    assert.equal(costSummary.estimatedLimitTotals.budgetUnits, 20);
    assert.equal(costSummary.measuredTotals.budgetUnits, 5);
    assert.equal(costSummary.measuredTotals.wallMs > 0, true);

    // The whole picture is readable from one call.
    const overall = dispatcher.summary();
    assert.equal(overall.byState.Succeeded, 2);
    assert.equal(overall.dispatchCount, 2);
    assert.equal(overall.quota.devices.length, 2);
    assert.equal(overall.cost.measuredCount, 2);
  } finally {
    dispatcher.close();
  }
});

test('a dispatch refused by the gate never requests a lease or calls the executor', async () => {
  const provider = makeProvider('alpha');
  const harness = makeHarness();
  const { dispatcher, pool, executor } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({ provider, requiredTools: ['never-bound'] }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'UnknownToolBinding');
    assert.equal(pool.summary().leaseCount, 0);
    assert.equal(executor.state.calls.length, 0);
    assert.equal(dispatcher.summary().dispatchCount, 0);
  } finally {
    dispatcher.close();
  }
});
