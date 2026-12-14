// C10 - device quota pool and resource leases.
//
// These cases exercise the pool on its own, without a dispatcher: capacity,
// reservation, the priority queue, yield/cancel/release/expiry promotion, peak
// accounting and the invariant that the sum of active reservations never exceeds
// the usable capacity of a device.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LEASE_STATE_TYPES,
  RESOURCE_DIMENSIONS,
  createQuotaPool,
  devicesFromProbe,
} from '../../../host/resources/quota_pool.mjs';

function gpuPool(options = {}) {
  return createQuotaPool({
    devices: [
      {
        deviceId: 'gpu:0',
        capacity: { vramMib: options.vramMib ?? 12000, workerSlots: 2 },
        ...(options.reserve === undefined ? {} : { reserve: options.reserve }),
      },
    ],
  });
}

function request(overrides = {}) {
  return {
    taskId: overrides.taskId ?? 'task.a',
    attemptId: overrides.attemptId ?? 'attempt.a',
    deviceId: overrides.deviceId ?? 'gpu:0',
    reserved: overrides.reserved ?? { vramMib: 8000 },
    priority: overrides.priority ?? 0,
    ...(overrides.ttlMs === undefined ? {} : { ttlMs: overrides.ttlMs }),
  };
}

function activeVramOf(pool) {
  return pool
    .listLeases({ stateType: 'Active' })
    .reduce((total, lease) => total + (lease.reserved.vramMib ?? 0), 0);
}

test('the dimension set and the lease state set are closed', () => {
  assert.deepEqual([...RESOURCE_DIMENSIONS], ['budgetUnits', 'cpuCores', 'ramMib', 'vramMib', 'workerSlots']);
  assert.deepEqual([...LEASE_STATE_TYPES], ['Queued', 'Active', 'Yielded', 'Released', 'Cancelled', 'Expired']);
});

test('a second request that does not fit waits with the deficit stated and is promoted on release', () => {
  const pool = gpuPool();
  const first = pool.requestLease(request({ taskId: 'task.a' }));
  assert.equal(first.statusType, 'Ok');
  assert.equal(first.value.admissionStatusType, 'Active');
  assert.equal(first.value.lease.stateType, 'Active');

  const second = pool.requestLease(request({ taskId: 'task.b', attemptId: 'attempt.b' }));
  assert.equal(second.statusType, 'Ok');
  assert.equal(second.value.admissionStatusType, 'Queued');
  assert.equal(second.value.lease.stateType, 'Queued');
  const pending = second.value.pendingReason;
  assert.equal(pending.pendingReasonType, 'InsufficientDeviceCapacity');
  assert.equal(pending.deviceId, 'gpu:0');
  assert.equal(pending.queuePosition, 1);
  assert.equal(pending.aheadCount, 0);
  assert.deepEqual(pending.demand, { vramMib: 8000 });
  assert.deepEqual(pending.available, { vramMib: 4000 });
  assert.deepEqual(pending.deficits, [{ dimension: 'vramMib', required: 8000, available: 4000, shortfall: 4000 }]);
  assert.deepEqual(pending.activeLeaseIds, [first.value.lease.leaseId]);

  const before = pool.summary();
  assert.equal(before.devices[0].reservedNow.vramMib, 8000);
  assert.equal(before.devices[0].availableNow.vramMib, 4000);
  assert.equal(before.devices[0].utilization.vramMib, 0.6667);
  assert.equal(before.devices[0].activeLeaseCount, 1);
  assert.equal(before.devices[0].queuedLeaseCount, 1);

  const activated = [];
  pool.onActivation((lease) => activated.push(lease));
  const peak = pool.recordPeakUsage(first.value.lease.leaseId, { vramMib: 7600 });
  assert.equal(peak.statusType, 'Ok');
  assert.deepEqual(peak.value.overReserved, []);
  assert.equal(pool.getLease(first.value.lease.leaseId).peakObserved.vramMib, 7600);

  const released = pool.releaseLease(first.value.lease.leaseId, { reasonType: 'ShortTaskFinished' });
  assert.equal(released.statusType, 'Ok');
  assert.equal(released.value.lease.stateType, 'Released');
  assert.equal(released.value.lease.releaseReasonType, 'ShortTaskFinished');
  assert.equal(released.value.activated.length, 1);
  assert.equal(released.value.activated[0].leaseId, second.value.lease.leaseId);
  assert.equal(activated.length, 1);
  assert.equal(activated[0].stateType, 'Active');

  const after = pool.summary();
  assert.equal(after.devices[0].reservedNow.vramMib, 8000);
  assert.equal(after.devices[0].availableNow.vramMib, 4000);
  assert.equal(after.devices[0].peakReserved.vramMib, 8000);
  assert.equal(after.devices[0].queuedLeaseCount, 0);
  assert.equal(after.leaseCounts.Released, 1);
  assert.equal(after.leaseCounts.Active, 1);

  pool.releaseLease(second.value.lease.leaseId);
  assert.equal(pool.summary().devices[0].reservedNow.vramMib, 0);
});

test('a request above the usable capacity of its device is refused, never queued', () => {
  const pool = gpuPool();
  const tooLarge = pool.requestLease(request({ reserved: { vramMib: 16000 } }));
  assert.equal(tooLarge.statusType, 'Rejected');
  assert.equal(tooLarge.diagnostics[0].code, 'QuotaExceedsDeviceCapacity');
  assert.match(tooLarge.diagnostics[0].message, /vramMib 16000 > 12000/);
  assert.equal(pool.summary().leaseCount, 0);
  assert.equal(pool.summary().queue.length, 0);

  const reservedPool = gpuPool({ reserve: { vramMib: 2000 } });
  const overReserve = reservedPool.requestLease(request({ reserved: { vramMib: 11000 } }));
  assert.equal(overReserve.statusType, 'Rejected');
  assert.equal(overReserve.diagnostics[0].code, 'QuotaExceedsDeviceCapacity');
  const exact = reservedPool.requestLease(request({ reserved: { vramMib: 10000 } }));
  assert.equal(exact.statusType, 'Ok');
  assert.equal(exact.value.admissionStatusType, 'Active');
});

test('an unknown device, an unknown dimension and a zero reservation are refused explicitly', () => {
  const pool = gpuPool();
  const unknownDevice = pool.requestLease(request({ deviceId: 'gpu:9' }));
  assert.equal(unknownDevice.statusType, 'Rejected');
  assert.equal(unknownDevice.diagnostics[0].code, 'quota.device-unknown');

  const unknownDimension = pool.requestLease(request({ reserved: { tensorCores: 4 } }));
  assert.equal(unknownDimension.statusType, 'Rejected');
  assert.equal(unknownDimension.diagnostics[0].code, 'quota.request-invalid');

  const zero = pool.requestLease(request({ reserved: { vramMib: 0 } }));
  assert.equal(zero.statusType, 'Rejected');
  assert.equal(zero.diagnostics[0].code, 'quota.request-invalid');

  const deviceWithoutDimension = pool.requestLease(request({ reserved: { ramMib: 512 } }));
  assert.equal(deviceWithoutDimension.statusType, 'Rejected');
  assert.equal(deviceWithoutDimension.diagnostics[0].code, 'QuotaExceedsDeviceCapacity');
});

test('the queue is ordered by priority, FIFO inside one priority, and skips a request that cannot fit', () => {
  const pool = createQuotaPool({
    devices: [{ deviceId: 'gpu:0', capacity: { vramMib: 10000 } }],
  });
  const holder = pool.requestLease(request({ taskId: 'task.hold', reserved: { vramMib: 7000 } }));
  assert.equal(holder.value.admissionStatusType, 'Active');

  const low = pool.requestLease(request({ taskId: 'task.low', reserved: { vramMib: 5000 }, priority: 1 }));
  const highFirst = pool.requestLease(request({ taskId: 'task.high-1', reserved: { vramMib: 4000 }, priority: 5 }));
  const highSecond = pool.requestLease(request({ taskId: 'task.high-2', reserved: { vramMib: 4000 }, priority: 5 }));
  for (const result of [low, highFirst, highSecond]) assert.equal(result.value.admissionStatusType, 'Queued');
  assert.deepEqual(
    pool.summary().queue.map((entry) => entry.taskId),
    ['task.high-1', 'task.high-2', 'task.low'],
  );

  // Releasing the holder leaves 10000 free: both high requests fit together,
  // the low request still cannot, and the scan does not stop at the head.
  const released = pool.releaseLease(holder.value.lease.leaseId);
  assert.deepEqual(
    released.value.activated.map((lease) => lease.taskId),
    ['task.high-1', 'task.high-2'],
  );
  assert.equal(activeVramOf(pool), 8000);
  assert.deepEqual(
    pool.summary().queue.map((entry) => entry.taskId),
    ['task.low'],
  );
  assert.equal(pool.summary().queue[0].queuePosition, 1);

  // Freeing one high lease lets the low request in.
  const highLease = pool.listLeases().find((lease) => lease.taskId === 'task.high-1');
  const after = pool.releaseLease(highLease.leaseId);
  assert.deepEqual(after.value.activated.map((lease) => lease.taskId), ['task.low']);
  assert.equal(activeVramOf(pool), 9000);
});

test('yield frees capacity without re-activating the yielded lease, and resume queues it again', () => {
  const pool = gpuPool();
  const low = pool.requestLease(request({ taskId: 'task.low', reserved: { vramMib: 8000 }, priority: 1 }));
  const high = pool.requestLease(request({ taskId: 'task.high', reserved: { vramMib: 8000 }, priority: 9 }));
  assert.equal(low.value.admissionStatusType, 'Active');
  assert.equal(high.value.admissionStatusType, 'Queued');

  const yielded = pool.yieldLease(low.value.lease.leaseId, { reasonType: 'PriorityYield' });
  assert.equal(yielded.statusType, 'Ok');
  assert.equal(yielded.value.lease.stateType, 'Yielded');
  assert.equal(yielded.value.lease.releaseReasonType, 'PriorityYield');
  assert.deepEqual(yielded.value.activated.map((lease) => lease.taskId), ['task.high']);
  assert.equal(activeVramOf(pool), 8000);

  // Releasing the high lease must not silently take the device back for the
  // yielded request: a host decides when it is fair to resume.
  const highLease = pool.listLeases().find((lease) => lease.taskId === 'task.high');
  pool.releaseLease(highLease.leaseId);
  assert.equal(activeVramOf(pool), 0);
  assert.equal(pool.getLease(low.value.lease.leaseId).stateType, 'Yielded');
  assert.equal(pool.summary().devices[0].yieldedLeaseCount, 1);

  const resumed = pool.resumeYieldedLease(low.value.lease.leaseId);
  assert.equal(resumed.statusType, 'Ok');
  assert.equal(resumed.value.admissionStatusType, 'Active');
  assert.equal(activeVramOf(pool), 8000);
  assert.equal(pool.getLease(low.value.lease.leaseId).activationCount, 2);
  const history = pool.getLease(low.value.lease.leaseId).history.map((entry) => entry.stateType);
  assert.deepEqual(history, ['Requested', 'Active', 'Yielded', 'ResumeRequested', 'Active']);
});

test('cancelling a queued request leaves the others intact; cancelling an active one promotes the queue', () => {
  const pool = gpuPool();
  const active = pool.requestLease(request({ taskId: 'task.active', reserved: { vramMib: 8000 } }));
  const queuedA = pool.requestLease(request({ taskId: 'task.a', reserved: { vramMib: 8000 } }));
  const queuedB = pool.requestLease(request({ taskId: 'task.b', reserved: { vramMib: 8000 } }));
  assert.equal(queuedA.value.admissionStatusType, 'Queued');
  assert.equal(queuedB.value.admissionStatusType, 'Queued');

  const cancelled = pool.cancelQueuedOrActive(queuedA.value.lease.leaseId, { reasonType: 'UserCancelled' });
  assert.equal(cancelled.statusType, 'Ok');
  assert.equal(cancelled.value.lease.stateType, 'Cancelled');
  assert.equal(cancelled.value.activated.length, 0);
  assert.deepEqual(
    pool.summary().queue.map((entry) => entry.taskId),
    ['task.b'],
  );
  assert.equal(pool.getLease(active.value.lease.leaseId).stateType, 'Active');

  const promoted = pool.cancelQueuedOrActive(active.value.lease.leaseId, { reasonType: 'UserCancelled' });
  assert.equal(promoted.value.lease.stateType, 'Cancelled');
  assert.deepEqual(promoted.value.activated.map((lease) => lease.taskId), ['task.b']);

  const again = pool.cancelQueuedOrActive(active.value.lease.leaseId);
  assert.equal(again.statusType, 'Rejected');
  assert.equal(again.diagnostics[0].code, 'LeaseStateInvalid');
});

test('an expired lease returns its capacity and wakes the next request', () => {
  const pool = gpuPool();
  const shortLease = pool.requestLease(request({ taskId: 'task.expiring', reserved: { vramMib: 8000 }, ttlMs: 1000 }));
  const waiting = pool.requestLease(request({ taskId: 'task.waiting', reserved: { vramMib: 8000 } }));
  assert.equal(waiting.value.admissionStatusType, 'Queued');

  const now = new Date(Date.parse(shortLease.value.lease.expiresAt) + 1).toISOString();
  const expired = pool.expireLeases(now);
  assert.equal(expired.statusType, 'Ok');
  assert.deepEqual(expired.value.expired.map((lease) => lease.taskId), ['task.expiring']);
  assert.deepEqual(expired.value.activated.map((lease) => lease.taskId), ['task.waiting']);
  assert.equal(pool.getLease(shortLease.value.lease.leaseId).stateType, 'Expired');
  assert.equal(pool.getLease(shortLease.value.lease.leaseId).releaseReasonType, 'LeaseExpired');

  const nothingLeft = pool.expireLeases(now);
  assert.deepEqual(nothingLeft.value.expired, []);
});

test('measured peaks are recorded separately from reservations and overuse is reported', () => {
  const pool = gpuPool();
  const lease = pool.requestLease(request({ reserved: { vramMib: 8000 } }));
  const over = pool.recordPeakUsage(lease.value.lease.leaseId, { vramMib: 9000 });
  assert.equal(over.statusType, 'Ok');
  assert.deepEqual(over.value.overReserved, [{ dimension: 'vramMib', reserved: 8000, peak: 9000, excess: 1000 }]);
  assert.equal(over.value.lease.peakObserved.vramMib, 9000);

  // The peak is monotonic: a later, lower sample never erases the earlier high.
  pool.recordPeakUsage(lease.value.lease.leaseId, { vramMib: 5000 });
  assert.equal(pool.getLease(lease.value.lease.leaseId).peakObserved.vramMib, 9000);
  const summary = pool.summary();
  assert.equal(summary.devices[0].reservedNow.vramMib, 8000);
  assert.equal(summary.devices[0].peakReserved.vramMib, 8000);
  assert.equal(summary.devices[0].peakObservedSum.vramMib, 9000);
  assert.equal(summary.devices[0].overCapacity, false);

  const unattributed = pool.recordPeakUsage(lease.value.lease.leaseId, { ramMib: 4096 });
  assert.equal(unattributed.statusType, 'Rejected');
  assert.equal(unattributed.diagnostics[0].code, 'quota.usage-invalid');

  pool.releaseLease(lease.value.lease.leaseId);
  const afterRelease = pool.recordPeakUsage(lease.value.lease.leaseId, { vramMib: 1000 });
  assert.equal(afterRelease.statusType, 'Rejected');
  assert.equal(afterRelease.diagnostics[0].code, 'LeaseStateInvalid');
});

test('active reservations never exceed the usable capacity under a long interleaving', () => {
  const pool = createQuotaPool({ devices: [{ deviceId: 'gpu:0', capacity: { vramMib: 10000 } }] });
  const usable = 10000;
  const leases = [];
  for (let index = 0; index < 40; index += 1) {
    const result = pool.requestLease(
      request({
        taskId: `task.${index}`,
        attemptId: `attempt.${index}`,
        reserved: { vramMib: 3000 },
        priority: index % 3,
      }),
    );
    assert.equal(result.statusType, 'Ok');
    leases.push(result.value.lease.leaseId);
    assert.ok(activeVramOf(pool) <= usable, `active reservations exceeded ${usable} at step ${index}`);
    if (index % 2 === 1) {
      const active = pool.listLeases({ stateType: 'Active' });
      if (active.length > 0) {
        assert.equal(pool.releaseLease(active[0].leaseId).statusType, 'Ok');
        assert.ok(activeVramOf(pool) <= usable);
      }
    }
  }
  for (const leaseId of leases) {
    const lease = pool.getLease(leaseId);
    if (lease !== null && ['Active', 'Queued', 'Yielded'].includes(lease.stateType)) {
      pool.cancelQueuedOrActive(leaseId, { reasonType: 'TestCleanup' });
    }
  }
  assert.equal(activeVramOf(pool), 0);
  assert.equal(pool.summary().queue.length, 0);
});

test('the C02 probe seeds the pool without inventing capacity it did not measure', () => {
  const report = {
    cpu: { logicalCoreCount: 16, modelSummary: 'fixture' },
    memory: { totalBytes: 32 * 1024 * 1024 * 1024 },
    disk: { totalBytes: 1024 * 1024 * 1024 * 1024 },
    gpu: {
      gpuSupportType: 'NvidiaGpu',
      devices: [
        { modelSummary: 'fixture gpu', driverVersion: '1.0', memoryTotalMib: 12000, memoryFreeMib: 11000 },
        { modelSummary: 'fixture gpu', driverVersion: '1.0', memoryTotalMib: 8000, memoryFreeMib: 7000 },
      ],
    },
  };
  const devices = devicesFromProbe(report, { reserve: { vramMib: 1000 } });
  assert.deepEqual(devices.map((device) => device.deviceId), ['cpu', 'gpu:0', 'gpu:1']);
  assert.deepEqual(devices[0].capacity, { ramMib: 32768, cpuCores: 16, workerSlots: 16 });
  assert.deepEqual(devices[1].capacity, { vramMib: 12000, workerSlots: 1 });
  assert.deepEqual(devices[1].reserve, { vramMib: 1000 });
  assert.deepEqual(devices[2].reserve, { vramMib: 1000 });

  const pool = createQuotaPool({ devices });
  const gpu = pool.requestLease({
    taskId: 'task.gpu',
    attemptId: 'attempt.gpu',
    deviceId: 'gpu:1',
    reserved: { vramMib: 7000 },
  });
  assert.equal(gpu.statusType, 'Ok');
  assert.equal(gpu.value.admissionStatusType, 'Active');
  assert.equal(pool.summary().devices[2].availableNow.vramMib, 0);

  const cpuOnly = devicesFromProbe({
    cpu: { logicalCoreCount: 8 },
    memory: { totalBytes: 8 * 1024 * 1024 * 1024 },
    gpu: { gpuSupportType: 'CpuOnly', devices: [] },
  });
  assert.deepEqual(cpuOnly.map((device) => device.deviceId), ['cpu']);

  const unknown = devicesFromProbe({
    cpu: {},
    memory: {},
    gpu: { gpuSupportType: 'Unknown', devices: [] },
  });
  assert.deepEqual(unknown, []);
});
