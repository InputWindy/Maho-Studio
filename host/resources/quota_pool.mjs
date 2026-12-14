// Device resource pool and quota leases.
//
// One pool owns the capacity of this machine, device by device, dimension by
// dimension. A dispatch asks for a lease before it starts, never after: the
// capacity is subtracted at admission time and returned when the work is
// released, yielded, cancelled or expired.
//
// The invariant this module exists for is the one a scheduler cannot get for
// free: two requests whose declared demand does not fit together on one device
// must never both be Active. A request that cannot fit does not fail and does
// not spin - it enters a priority queue (higher priority first, FIFO inside one
// priority) with a `pendingReasonType: "InsufficientDeviceCapacity"` record that
// states the current available amount and the demand, and it is woken by the
// next release, yield, cancellation or expiry.
//
// Two quantities are kept apart on purpose:
//   * `reserved`   what the dispatch declared it would use, subtracted at
//                  admission and returned at release;
//   * `peakObserved` what the run actually peaked at, reported by the executor
//                  while it runs. Exceeding the reservation is recorded as
//                  overuse instead of being silently reclassified as capacity.
//
// A quantity that was never measured is never reported as zero: the pool only
// ever stores numbers its caller supplied.

import { isSafeUInt } from '../../src/core/validators.mjs';
import { deepFreeze } from '../../src/registry/index.mjs';
import { isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';

// The closed dimension set. A device may declare any subset; a request may only
// name dimensions its device declares.
export const RESOURCE_DIMENSIONS = Object.freeze([
  'budgetUnits',
  'cpuCores',
  'ramMib',
  'vramMib',
  'workerSlots',
]);

export const LEASE_STATE_TYPES = Object.freeze([
  'Queued',
  'Active',
  'Yielded',
  'Released',
  'Cancelled',
  'Expired',
]);

export const PENDING_REASON_TYPES = Object.freeze(['InsufficientDeviceCapacity']);

export const QUOTA_CODES = Object.freeze({
  requestInvalid: 'quota.request-invalid',
  deviceInvalid: 'quota.device-invalid',
  deviceUnknown: 'quota.device-unknown',
  deviceExists: 'quota.device-exists',
  leaseUnknown: 'quota.lease-unknown',
  leaseState: 'LeaseStateInvalid',
  exceedsCapacity: 'QuotaExceedsDeviceCapacity',
  timeInvalid: 'quota.time-invalid',
  usageInvalid: 'quota.usage-invalid',
});

const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REASON_TYPE = /^[A-Za-z][A-Za-z0-9._-]*$/;

function isDimension(value) {
  return typeof value === 'string' && RESOURCE_DIMENSIONS.includes(value);
}

function isReasonType(value) {
  return typeof value === 'string' && REASON_TYPE.test(value);
}

function quote(value) {
  return JSON.stringify(value);
}

// Is one quantity map a valid dimension->non-negative-integer table?
function normalizeQuantities(value, path, options = {}) {
  if (!isPlainObject(value)) return { error: `${path} must be a plain object` };
  const entries = Object.entries(value);
  if (entries.length === 0 && options.nonEmpty !== false) return { error: `${path} must name at least one dimension` };
  const normalized = {};
  for (const [dimension, amount] of entries) {
    if (!isDimension(dimension)) {
      return { error: `${path}.${dimension} is not one of ${RESOURCE_DIMENSIONS.join(', ')}` };
    }
    if (!isSafeUInt(amount)) return { error: `${path}.${dimension} must be a non-negative safe integer` };
    if (options.positive === true && amount === 0) return { error: `${path}.${dimension} must be greater than zero` };
    normalized[dimension] = amount;
  }
  return { quantities: normalized };
}

function normalizeDevice(input, path) {
  if (!isPlainObject(input)) throw new TypeError(`${path} must be a plain object`);
  const deviceId = input.deviceId;
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) {
    throw new TypeError(`${path}.deviceId must be an ASCII device identifier such as "gpu:0" or "cpu"`);
  }
  if (!isPlainObject(input.capacity)) throw new TypeError(`${path}.capacity must be a plain object`);
  const capacityResult = normalizeQuantities(input.capacity, `${path}.capacity`, { positive: true });
  if (capacityResult.error !== undefined) throw new TypeError(capacityResult.error);
  const capacity = capacityResult.quantities;

  let reserve = {};
  if (input.reserve !== undefined) {
    if (!isPlainObject(input.reserve)) throw new TypeError(`${path}.reserve must be a plain object`);
    const reserveResult = normalizeQuantities(input.reserve, `${path}.reserve`, { nonEmpty: false });
    if (reserveResult.error !== undefined) throw new TypeError(reserveResult.error);
    reserve = reserveResult.quantities;
    for (const [dimension, amount] of Object.entries(reserve)) {
      if (capacity[dimension] === undefined) {
        throw new TypeError(`${path}.reserve.${dimension} has no capacity to reserve from`);
      }
      if (amount >= capacity[dimension]) {
        throw new TypeError(`${path}.reserve.${dimension} must leave capacity usable, but ${amount} of ${capacity[dimension]} is reserved`);
      }
    }
  }
  return { deviceId, capacity, reserve };
}

function normalizeLeaseRequest(input) {
  if (!isPlainObject(input)) return { error: 'the lease request must be a plain object' };
  for (const field of ['runId', 'taskId', 'attemptId']) {
    if (input[field] !== undefined && (typeof input[field] !== 'string' || input[field].length === 0)) {
      return { error: `$request.${field} must be a non-empty string when present` };
    }
  }
  if (typeof input.taskId !== 'string' || input.taskId.length === 0) return { error: '$request.taskId is required' };
  if (typeof input.attemptId !== 'string' || input.attemptId.length === 0) return { error: '$request.attemptId is required' };
  if (typeof input.deviceId !== 'string' || !DEVICE_ID.test(input.deviceId)) {
    return { error: '$request.deviceId must be an ASCII device identifier such as "gpu:0"' };
  }
  const reservedResult = normalizeQuantities(input.reserved, '$request.reserved', { positive: true });
  if (reservedResult.error !== undefined) return { error: reservedResult.error };
  const priority = input.priority === undefined ? 0 : input.priority;
  if (!isSafeUInt(priority)) return { error: '$request.priority must be a non-negative safe integer' };
  let ttlMs = null;
  if (input.ttlMs !== undefined) {
    if (!isSafeUInt(input.ttlMs) || input.ttlMs === 0) return { error: '$request.ttlMs must be a positive safe integer' };
    ttlMs = input.ttlMs;
  }
  return {
    request: {
      runId: input.runId ?? null,
      taskId: input.taskId,
      attemptId: input.attemptId,
      deviceId: input.deviceId,
      reserved: reservedResult.quantities,
      priority,
      ttlMs,
    },
  };
}

export function createQuotaPool(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createQuotaPool expects an options object');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();

  const devices = new Map();
  const leases = new Map();
  const queue = [];
  const listeners = new Set();
  const events = [];
  const stats = new Map();
  let leaseSequence = 0;
  let queueOrdinal = 0;
  let promoting = false;

  for (const [index, entry] of (options.devices ?? []).entries()) {
    const device = normalizeDevice(entry, `options.devices[${index}]`);
    if (devices.has(device.deviceId)) {
      throw new TypeError(`options.devices[${index}] repeats the device ${device.deviceId}`);
    }
    devices.set(device.deviceId, device);
    stats.set(device.deviceId, { peakReserved: {}, peakObservedSum: {} });
  }

  function at() {
    const value = clock();
    return value instanceof Date ? value.toISOString() : String(value);
  }

  function event(eventType, lease, extra = {}) {
    events.push({ at: at(), eventType, leaseId: lease === null ? null : lease.leaseId, ...extra });
    if (events.length > 4096) events.splice(0, events.length - 4096);
  }

  function usableOf(device) {
    const usable = {};
    for (const [dimension, amount] of Object.entries(device.capacity)) {
      usable[dimension] = amount - (device.reserve[dimension] ?? 0);
    }
    return usable;
  }

  function reservedOn(deviceId) {
    const used = {};
    for (const lease of leases.values()) {
      if (lease.deviceId !== deviceId || lease.stateType !== 'Active') continue;
      for (const [dimension, amount] of Object.entries(lease.reserved)) {
        used[dimension] = (used[dimension] ?? 0) + amount;
      }
    }
    return used;
  }

  function fits(deviceId, reserved) {
    const device = devices.get(deviceId);
    const usable = usableOf(device);
    const used = reservedOn(deviceId);
    for (const [dimension, amount] of Object.entries(reserved)) {
      if (usable[dimension] === undefined) return false;
      if ((used[dimension] ?? 0) + amount > usable[dimension]) return false;
    }
    return true;
  }

  function orderedQueueIds() {
    return [...queue].sort((leftId, rightId) => {
      const left = leases.get(leftId);
      const right = leases.get(rightId);
      if (right.priority !== left.priority) return right.priority - left.priority;
      return left.queueOrdinal - right.queueOrdinal;
    });
  }

  function pendingReasonFor(lease) {
    const device = devices.get(lease.deviceId);
    const usable = usableOf(device);
    const used = reservedOn(lease.deviceId);
    const position = orderedQueueIds().indexOf(lease.leaseId) + 1;
    const demand = { ...lease.reserved };
    const available = {};
    const deficits = [];
    for (const [dimension, required] of Object.entries(lease.reserved)) {
      const free = Math.max(0, (usable[dimension] ?? 0) - (used[dimension] ?? 0));
      available[dimension] = free;
      if (required > free) {
        deficits.push({ dimension, required, available: free, shortfall: required - free });
      }
    }
    return {
      pendingReasonType: 'InsufficientDeviceCapacity',
      deviceId: lease.deviceId,
      queuePosition: position === 0 ? null : position,
      aheadCount: position === 0 ? null : position - 1,
      demand,
      available,
      deficits,
      activeLeaseIds: [...leases.values()].filter((entry) => entry.deviceId === lease.deviceId && entry.stateType === 'Active').map((entry) => entry.leaseId).sort(),
    };
  }

  function snapshotOf(lease) {
    return deepFreeze({
      leaseId: lease.leaseId,
      runId: lease.runId,
      taskId: lease.taskId,
      attemptId: lease.attemptId,
      deviceId: lease.deviceId,
      reserved: { ...lease.reserved },
      priority: lease.priority,
      stateType: lease.stateType,
      queueOrdinal: lease.queueOrdinal,
      requestedAt: lease.requestedAt,
      activatedAt: lease.activatedAt,
      resumedAt: lease.resumedAt,
      yieldedAt: lease.yieldedAt,
      releasedAt: lease.releasedAt,
      expiresAt: lease.expiresAt,
      peakObserved: { ...lease.peakObserved },
      releaseReasonType: lease.releaseReasonType,
      activationCount: lease.activationCount,
      pendingReason: lease.stateType === 'Queued' ? pendingReasonFor(lease) : null,
      history: lease.history.map((entry) => ({ ...entry })),
    });
  }

  function pushHistory(lease, stateType, reasonType) {
    lease.history.push({ stateType, at: at(), reasonType: reasonType ?? null });
  }

  function updatePeakReserved(deviceId) {
    const bucket = stats.get(deviceId);
    const used = reservedOn(deviceId);
    for (const [dimension, amount] of Object.entries(used)) {
      const previous = bucket.peakReserved[dimension] ?? 0;
      if (amount > previous) bucket.peakReserved[dimension] = amount;
    }
  }

  // The device-level observed peak is the sum of the per-lease peaks of every
  // lease active at that moment. It is a conservative ceiling of concurrent use:
  // each term is measured, and the sum can only overstate a coincidence, never
  // hide one.
  function updatePeakObserved(deviceId) {
    const bucket = stats.get(deviceId);
    const device = devices.get(deviceId);
    const sum = {};
    for (const lease of leases.values()) {
      if (lease.deviceId !== deviceId || lease.stateType !== 'Active') continue;
      for (const [dimension, amount] of Object.entries(lease.peakObserved)) {
        sum[dimension] = (sum[dimension] ?? 0) + amount;
      }
    }
    for (const [dimension, amount] of Object.entries(sum)) {
      if (device.capacity[dimension] === undefined) continue;
      const previous = bucket.peakObservedSum[dimension] ?? 0;
      if (amount > previous) bucket.peakObservedSum[dimension] = amount;
    }
  }

  function activate(lease, reasonType) {
    lease.stateType = 'Active';
    lease.activatedAt = at();
    lease.activationCount += 1;
    pushHistory(lease, 'Active', reasonType ?? 'CapacityAvailable');
    event('LeaseActivated', lease, { deviceId: lease.deviceId });
    updatePeakReserved(lease.deviceId);
  }

  function notify(lease) {
    // Listeners describe promotions out of the queue. A request that is admitted
    // immediately is answered synchronously by requestLease and does not fire
    // them, so a host never learns about its own admission twice.
    const snapshot = snapshotOf(lease);
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        event('ActivationListenerFailed', lease, { message: String(error && error.message ? error.message : error) });
      }
    }
  }

  // Scan the queue in priority order (FIFO inside one priority) and activate
  // every request that fits. A request that cannot fit is skipped, not a
  // head-of-line blocker: a later, smaller request may legitimately go first.
  function tryActivate() {
    if (promoting) return [];
    promoting = true;
    const activated = [];
    try {
      const ordered = orderedQueueIds();
      queue.length = 0;
      for (const leaseId of ordered) {
        const lease = leases.get(leaseId);
        if (lease === undefined || lease.stateType !== 'Queued') continue;
        if (fits(lease.deviceId, lease.reserved)) {
          activate(lease);
          activated.push(lease);
        } else {
          queue.push(leaseId);
        }
      }
    } finally {
      promoting = false;
    }
    for (const lease of activated) notify(lease);
    return activated;
  }

  function enqueue(lease) {
    lease.stateType = 'Queued';
    queueOrdinal += 1;
    lease.queueOrdinal = queueOrdinal;
    pushHistory(lease, 'Queued', 'InsufficientDeviceCapacity');
    queue.push(lease.leaseId);
    event('LeaseQueued', lease, { deviceId: lease.deviceId });
  }

  function defineDevice(input) {
    let device;
    try {
      device = normalizeDevice(input, '$device');
    } catch (error) {
      return rejected(QUOTA_CODES.deviceInvalid, error.message);
    }
    if (devices.has(device.deviceId)) {
      return rejected(QUOTA_CODES.deviceExists, `the device ${device.deviceId} is already defined`);
    }
    devices.set(device.deviceId, device);
    stats.set(device.deviceId, { peakReserved: {}, peakObservedSum: {} });
    return ok(deepFreeze({ deviceId: device.deviceId, capacity: { ...device.capacity }, reserve: { ...device.reserve } }));
  }

  function requestLease(input) {
    const normalized = normalizeLeaseRequest(input);
    if (normalized.error !== undefined) return rejected(QUOTA_CODES.requestInvalid, normalized.error);
    const request = normalized.request;
    const device = devices.get(request.deviceId);
    if (device === undefined) {
      return rejected(QUOTA_CODES.deviceUnknown, `no device ${quote(request.deviceId)} is defined; a request is never routed to a device the host did not declare`);
    }

    // A single request above the usable capacity of its device can never run.
    // It is refused at once instead of waiting in a queue that cannot drain.
    const usable = usableOf(device);
    const impossible = [];
    for (const [dimension, amount] of Object.entries(request.reserved)) {
      if (usable[dimension] === undefined) {
        impossible.push({ dimension, required: amount, available: 0, reasonType: 'DeviceLacksDimension' });
        continue;
      }
      if (amount > usable[dimension]) {
        impossible.push({ dimension, required: amount, available: usable[dimension], reasonType: 'ExceedsUsableCapacity' });
      }
    }
    if (impossible.length > 0) {
      return rejected(
        QUOTA_CODES.exceedsCapacity,
        `the request needs more than the device ${request.deviceId} can ever provide: ${impossible
          .map((entry) => `${entry.dimension} ${entry.required} > ${entry.available}`)
          .join(', ')}`,
      );
    }

    leaseSequence += 1;
    const lease = {
      leaseId: `lease-${leaseSequence}`,
      runId: request.runId,
      taskId: request.taskId,
      attemptId: request.attemptId,
      deviceId: request.deviceId,
      reserved: request.reserved,
      priority: request.priority,
      stateType: 'Queued',
      queueOrdinal: 0,
      requestedAt: at(),
      activatedAt: null,
      resumedAt: null,
      yieldedAt: null,
      releasedAt: null,
      expiresAt: request.ttlMs === null ? null : new Date(Date.parse(at()) + request.ttlMs).toISOString(),
      peakObserved: {},
      releaseReasonType: null,
      activationCount: 0,
      history: [],
    };
    leases.set(lease.leaseId, lease);
    pushHistory(lease, 'Requested', null);
    event('LeaseRequested', lease, { deviceId: lease.deviceId, priority: lease.priority });

    if (fits(lease.deviceId, lease.reserved)) {
      activate(lease, 'CapacityAvailable');
      const snapshot = snapshotOf(lease);
      return ok(deepFreeze({ admissionStatusType: 'Active', lease: snapshot, pendingReason: null }));
    }
    enqueue(lease);
    const snapshot = snapshotOf(lease);
    return ok(
      deepFreeze({ admissionStatusType: 'Queued', lease: snapshot, pendingReason: snapshot.pendingReason }),
    );
  }

  function requireLease(leaseId) {
    if (typeof leaseId !== 'string' || leaseId.length === 0) {
      return rejected(QUOTA_CODES.leaseUnknown, 'leaseId must be a non-empty string');
    }
    const lease = leases.get(leaseId);
    if (lease === undefined) return rejected(QUOTA_CODES.leaseUnknown, `no lease ${quote(leaseId)} is tracked`);
    return null;
  }

  function releaseLease(leaseId, options = {}) {
    const failure = requireLease(leaseId);
    if (failure !== null) return failure;
    const lease = leases.get(leaseId);
    if (lease.stateType !== 'Active' && lease.stateType !== 'Yielded') {
      return rejected(
        QUOTA_CODES.leaseState,
        `lease ${leaseId} is ${lease.stateType}; only an Active or Yielded lease can be released`,
      );
    }
    const reasonType = isReasonType(options.reasonType) ? options.reasonType : 'Completed';
    lease.stateType = 'Released';
    lease.releasedAt = at();
    lease.releaseReasonType = reasonType;
    const position = queue.indexOf(lease.leaseId);
    if (position >= 0) queue.splice(position, 1);
    pushHistory(lease, 'Released', reasonType);
    event('LeaseReleased', lease, { deviceId: lease.deviceId, reasonType });
    updatePeakReserved(lease.deviceId);
    const activated = tryActivate();
    return ok(
      deepFreeze({
        lease: snapshotOf(lease),
        activated: activated.map((entry) => snapshotOf(entry)),
        queuedCount: queue.length,
      }),
    );
  }

  // Yield gives capacity back while keeping the request alive: the lease is no
  // longer Active, so the queue can promote someone else. A yielded lease is not
  // re-activated automatically - the host decides when it is fair to resume it,
  // which is what keeps a preempted dispatch from immediately taking the device
  // back from the dispatch that preempted it.
  function yieldLease(leaseId, options = {}) {
    const failure = requireLease(leaseId);
    if (failure !== null) return failure;
    const lease = leases.get(leaseId);
    if (lease.stateType !== 'Active') {
      return rejected(QUOTA_CODES.leaseState, `lease ${leaseId} is ${lease.stateType}; only an Active lease can yield`);
    }
    const reasonType = isReasonType(options.reasonType) ? options.reasonType : 'PriorityYield';
    lease.stateType = 'Yielded';
    lease.yieldedAt = at();
    lease.releaseReasonType = reasonType;
    pushHistory(lease, 'Yielded', reasonType);
    event('LeaseYielded', lease, { deviceId: lease.deviceId, reasonType });
    updatePeakReserved(lease.deviceId);
    const activated = tryActivate();
    return ok(
      deepFreeze({
        lease: snapshotOf(lease),
        activated: activated.map((entry) => snapshotOf(entry)),
        queuedCount: queue.length,
      }),
    );
  }

  function resumeYieldedLease(leaseId) {
    const failure = requireLease(leaseId);
    if (failure !== null) return failure;
    const lease = leases.get(leaseId);
    if (lease.stateType !== 'Yielded') {
      return rejected(QUOTA_CODES.leaseState, `lease ${leaseId} is ${lease.stateType}; only a Yielded lease can be resumed`);
    }
    lease.resumedAt = at();
    lease.releaseReasonType = null;
    pushHistory(lease, 'ResumeRequested', null);
    if (fits(lease.deviceId, lease.reserved)) {
      activate(lease, 'Resume');
      const snapshot = snapshotOf(lease);
      return ok(deepFreeze({ admissionStatusType: 'Active', lease: snapshot, pendingReason: null }));
    }
    enqueue(lease);
    const activated = tryActivate();
    const snapshot = snapshotOf(lease);
    return ok(
      deepFreeze({
        admissionStatusType: snapshot.stateType === 'Active' ? 'Active' : 'Queued',
        lease: snapshot,
        pendingReason: snapshot.stateType === 'Queued' ? snapshot.pendingReason : null,
        activated: activated.map((entry) => snapshotOf(entry)),
      }),
    );
  }

  function cancelQueuedOrActive(leaseId, options = {}) {
    const failure = requireLease(leaseId);
    if (failure !== null) return failure;
    const lease = leases.get(leaseId);
    if (!['Queued', 'Active', 'Yielded'].includes(lease.stateType)) {
      return rejected(
        QUOTA_CODES.leaseState,
        `lease ${leaseId} is ${lease.stateType}; only a Queued, Active or Yielded lease can be cancelled`,
      );
    }
    const reasonType = isReasonType(options.reasonType) ? options.reasonType : 'Cancelled';
    const wasActive = lease.stateType === 'Active';
    lease.stateType = 'Cancelled';
    lease.releasedAt = at();
    lease.releaseReasonType = reasonType;
    const position = queue.indexOf(lease.leaseId);
    if (position >= 0) queue.splice(position, 1);
    pushHistory(lease, 'Cancelled', reasonType);
    event('LeaseCancelled', lease, { deviceId: lease.deviceId, reasonType });
    if (wasActive) updatePeakReserved(lease.deviceId);
    const activated = tryActivate();
    return ok(
      deepFreeze({
        lease: snapshotOf(lease),
        activated: activated.map((entry) => snapshotOf(entry)),
        queuedCount: queue.length,
      }),
    );
  }

  function expireLeases(nowValue) {
    const now = nowValue ?? at();
    if (typeof now !== 'string' || Number.isNaN(Date.parse(now))) {
      return rejected(QUOTA_CODES.timeInvalid, 'the expiry instant must be an ISO timestamp');
    }
    const nowMs = Date.parse(now);
    const expired = [];
    for (const lease of leases.values()) {
      if (lease.expiresAt === null) continue;
      if (!['Queued', 'Active', 'Yielded'].includes(lease.stateType)) continue;
      if (Date.parse(lease.expiresAt) > nowMs) continue;
      const wasActive = lease.stateType === 'Active';
      lease.stateType = 'Expired';
      lease.releasedAt = now;
      lease.releaseReasonType = 'LeaseExpired';
      const position = queue.indexOf(lease.leaseId);
      if (position >= 0) queue.splice(position, 1);
      pushHistory(lease, 'Expired', 'LeaseExpired');
      event('LeaseExpired', lease, { deviceId: lease.deviceId });
      if (wasActive) updatePeakReserved(lease.deviceId);
      expired.push(lease);
    }
    const activated = tryActivate();
    return ok(
      deepFreeze({
        expired: expired.map((entry) => snapshotOf(entry)),
        activated: activated.map((entry) => snapshotOf(entry)),
        queuedCount: queue.length,
      }),
    );
  }

  function recordPeakUsage(leaseId, usage, options = {}) {
    const failure = requireLease(leaseId);
    if (failure !== null) return failure;
    const lease = leases.get(leaseId);
    if (lease.stateType !== 'Active' && lease.stateType !== 'Yielded') {
      return rejected(
        QUOTA_CODES.leaseState,
        `lease ${leaseId} is ${lease.stateType}; a peak can only be recorded while the lease is Active or Yielded`,
      );
    }
    const normalized = normalizeQuantities(usage, '$usage', { nonEmpty: false });
    if (normalized.error !== undefined) return rejected(QUOTA_CODES.usageInvalid, normalized.error);
    for (const [dimension, amount] of Object.entries(normalized.quantities)) {
      if (lease.reserved[dimension] === undefined) {
        return rejected(
          QUOTA_CODES.usageInvalid,
          `the lease did not reserve "${dimension}", so a peak for it cannot be attributed to this lease`,
        );
      }
      if (amount > 0) lease.peakObserved[dimension] = Math.max(lease.peakObserved[dimension] ?? 0, amount);
    }
    updatePeakObserved(lease.deviceId);
    event('PeakRecorded', lease, { deviceId: lease.deviceId, usage: { ...normalized.quantities } });
    const overReserved = [];
    for (const [dimension, peak] of Object.entries(lease.peakObserved)) {
      const reserved = lease.reserved[dimension] ?? 0;
      if (peak > reserved) overReserved.push({ dimension, reserved, peak, excess: peak - reserved });
    }
    return ok(
      deepFreeze({
        lease: snapshotOf(lease),
        overReserved,
        recordedAt: options.recordedAt ?? at(),
      }),
    );
  }

  function getLease(leaseId) {
    const lease = leases.get(leaseId);
    return lease === undefined ? null : snapshotOf(lease);
  }

  function listLeases(filter = {}) {
    const stateType = filter.stateType ?? null;
    return [...leases.values()]
      .filter((lease) => stateType === null || lease.stateType === stateType)
      .sort((left, right) => Number(left.leaseId.split('-')[1]) - Number(right.leaseId.split('-')[1]))
      .map((lease) => snapshotOf(lease));
  }

  function summary() {
    const now = at();
    const devicesView = [];
    for (const [deviceId, device] of devices) {
      const usable = usableOf(device);
      const used = reservedOn(deviceId);
      const bucket = stats.get(deviceId);
      const active = [...leases.values()].filter((lease) => lease.deviceId === deviceId && lease.stateType === 'Active');
      const queued = [...leases.values()].filter((lease) => lease.deviceId === deviceId && lease.stateType === 'Queued');
      const yielded = [...leases.values()].filter((lease) => lease.deviceId === deviceId && lease.stateType === 'Yielded');
      const reservedNow = {};
      const availableNow = {};
      const utilization = {};
      for (const [dimension, amount] of Object.entries(device.capacity)) {
        const current = used[dimension] ?? 0;
        reservedNow[dimension] = current;
        availableNow[dimension] = Math.max(0, usable[dimension] - current);
        utilization[dimension] = usable[dimension] === 0 ? 0 : Number((current / usable[dimension]).toFixed(4));
      }
      const overCapacityDimensions = Object.entries(bucket.peakObservedSum)
        .filter(([dimension, peak]) => peak > usable[dimension])
        .map(([dimension]) => dimension)
        .sort();
      devicesView.push({
        deviceId,
        capacity: { ...device.capacity },
        reserve: { ...device.reserve },
        usable,
        reservedNow,
        availableNow,
        utilization,
        activeLeaseCount: active.length,
        queuedLeaseCount: queued.length,
        yieldedLeaseCount: yielded.length,
        peakReserved: { ...bucket.peakReserved },
        peakObservedSum: { ...bucket.peakObservedSum },
        overCapacityDimensions,
        overCapacity: overCapacityDimensions.length > 0,
      });
    }
    const counts = {};
    for (const stateType of LEASE_STATE_TYPES) counts[stateType] = 0;
    for (const lease of leases.values()) counts[lease.stateType] += 1;
    return deepFreeze({
      at: now,
      devices: devicesView,
      queue: orderedQueueIds().map((leaseId, index) => {
        const lease = leases.get(leaseId);
        return {
          queuePosition: index + 1,
          leaseId,
          taskId: lease.taskId,
          priority: lease.priority,
          deviceId: lease.deviceId,
          reserved: { ...lease.reserved },
        };
      }),
      leaseCounts: counts,
      leaseCount: leases.size,
      activationListenerCount: listeners.size,
      eventCount: events.length,
    });
  }

  function onActivation(listener) {
    if (typeof listener !== 'function') throw new TypeError('onActivation expects a function');
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function eventsOf() {
    return deepFreeze(events.map((entry) => ({ ...entry })));
  }

  return Object.freeze({
    defineDevice,
    requestLease,
    releaseLease,
    yieldLease,
    resumeYieldedLease,
    cancelQueuedOrActive,
    expireLeases,
    recordPeakUsage,
    getLease,
    listLeases,
    summary,
    onActivation,
    events: eventsOf,
    deviceIds: () => [...devices.keys()].sort(),
  });
}

/**
 * Build the device list a cost-free host starts from, using the read-only probe
 * of C02. Only numbers the probe actually measured become capacity: a missing
 * GPU, a failed disk query or an unknown memory total never turns into a
 * fabricated quota. `reserve` and the worker-slot counts are host choices and are
 * therefore explicit options, not guesses.
 */
export function devicesFromProbe(deviceReport, options = {}) {
  if (!isPlainObject(deviceReport)) throw new TypeError('devicesFromProbe expects a device report');
  const bytesPerMib = 1024 * 1024;
  const reserve = isPlainObject(options.reserve) ? options.reserve : {};
  const devices = [];

  const cpu = isPlainObject(deviceReport.cpu) ? deviceReport.cpu : {};
  const memory = isPlainObject(deviceReport.memory) ? deviceReport.memory : {};
  const cpuCapacity = {};
  if (isSafeUInt(memory.totalBytes) && memory.totalBytes > 0) cpuCapacity.ramMib = Math.floor(memory.totalBytes / bytesPerMib);
  if (isSafeUInt(cpu.logicalCoreCount) && cpu.logicalCoreCount > 0) {
    cpuCapacity.cpuCores = cpu.logicalCoreCount;
    cpuCapacity.workerSlots = options.cpuWorkerSlots ?? cpu.logicalCoreCount;
  }
  if (Object.keys(cpuCapacity).length > 0) {
    devices.push(withReserve({ deviceId: options.cpuDeviceId ?? 'cpu', capacity: cpuCapacity }, reserve));
  }

  const gpu = isPlainObject(deviceReport.gpu) ? deviceReport.gpu : {};
  const gpuDevices = Array.isArray(gpu.devices) ? gpu.devices : [];
  for (const [index, entry] of gpuDevices.entries()) {
    if (!isPlainObject(entry)) continue;
    const totalMib = entry.memoryTotalMib;
    if (!isSafeUInt(totalMib) || totalMib <= 0) continue;
    devices.push(
      withReserve(
        {
          deviceId: `gpu:${index}`,
          capacity: { vramMib: totalMib, workerSlots: options.gpuWorkerSlots ?? 1 },
        },
        reserve,
      ),
    );
  }
  return deepFreeze(devices.map((entry) => ({
    deviceId: entry.deviceId,
    capacity: { ...entry.capacity },
    reserve: { ...entry.reserve },
  })));
}

function withReserve(device, reserve) {
  const applied = {};
  for (const [dimension, amount] of Object.entries(reserve)) {
    if (device.capacity[dimension] === undefined) continue;
    if (!isSafeUInt(amount) || amount >= device.capacity[dimension]) continue;
    applied[dimension] = amount;
  }
  return { deviceId: device.deviceId, capacity: { ...device.capacity }, reserve: applied };
}
