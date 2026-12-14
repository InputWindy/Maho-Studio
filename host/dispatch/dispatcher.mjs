// Host dispatcher: one attempt, admitted through policy, quota and budget, run
// by one executor, recorded with an explanation.
//
// The order of operations is the contract:
//
//   plan      the candidate graph is re-checked before anything is selected;
//   select    the registry supplies eligible providers and the selector picks
//             one under an explicit policy - a pending provider is reported, not
//             replaced;
//   policy    the gate re-checks tools, egress, write set and permissions for
//             the selected provider (C10 policy_gate);
//   quota     a lease is requested from the device pool. Either it is Active and
//             the attempt starts, or it is Queued with a pending reason - it
//             never starts beside a request that does not fit with it;
//   run       the executor runs inside the lease, its peak is sampled and its
//             measured cost is written to the ledger;
//   release   the lease is released exactly once, which wakes the next request
//             the device can hold.
//
// The dispatcher does not mint grants, does not write evidence records and does
// not run anything itself: those stay with C07 Runtime, C05 Evidence and the C09
// WorkerHost that is injected as the executor. Integrations are adapters
// (`createWorkerHostExecutor`, `createRuntimeDispatchExecutor`) rather than
// copies of that logic.

import { isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';
import { isValidId } from '../../src/core/validators.mjs';
import { createCore } from '../../src/core/index.mjs';
import { deepFreeze } from '../../src/registry/index.mjs';
import { resolveWithExplanations } from '../../src/registry/index.mjs';
import { COST_DIMENSION_TYPES } from '../resources/cost_ledger.mjs';
import { createPolicyGate } from './policy_gate.mjs';
import { selectProvider } from './selector.mjs';

export const DISPATCH_STATE_TYPES = Object.freeze([
  'Pending',
  'Queued',
  'Running',
  'Succeeded',
  'Failed',
  'Cancelled',
  'Yielded',
  'Unknown',
]);

export const TERMINAL_DISPATCH_STATE_TYPES = Object.freeze(['Succeeded', 'Failed', 'Cancelled', 'Unknown']);

export const PARKED_DISPATCH_STATE_TYPES = Object.freeze(['Pending', 'Yielded']);

export const DISPATCH_CODES = Object.freeze({
  requestInvalid: 'dispatch.request-invalid',
  duplicate: 'dispatch.duplicate',
  unknown: 'dispatch.unknown-dispatch',
  executorInvalid: 'dispatch.executor-invalid',
  runtimeUnavailable: 'dispatch.runtime-unavailable',
  runtimeNotOpen: 'dispatch.runtime-not-open',
  selectionInvalid: 'dispatch.selection-invalid',
  notCancellable: 'dispatch.not-cancellable',
  stopUnconfirmed: 'dispatch.stop-unconfirmed',
  ledgerUnavailable: 'dispatch.ledger-unavailable',
  outcomeMissing: 'dispatch.outcome-missing',
  leaseUnavailable: 'dispatch.lease-unavailable',
});

const OUTCOME_ALIASES = Object.freeze({
  Succeeded: 'Succeeded',
  Produced: 'Succeeded',
  Applied: 'Succeeded',
  Failed: 'Failed',
  Cancelled: 'Cancelled',
  Suspended: 'Cancelled',
  Unknown: 'Unknown',
  ReconcileApplied: 'Succeeded',
  ReconcileNotApplied: 'Failed',
  ReconcileUnknown: 'Unknown',
});

function at(clock) {
  const value = clock();
  return value instanceof Date ? value.toISOString() : String(value);
}

function validateEstimatedLimit(value) {
  if (!isPlainObject(value)) return { error: '$request.estimatedLimit must be a plain object' };
  const table = {};
  for (const [dimension, amount] of Object.entries(value)) {
    if (!COST_DIMENSION_TYPES.includes(dimension)) {
      return { error: `$request.estimatedLimit.${dimension} is not one of ${COST_DIMENSION_TYPES.join(', ')}` };
    }
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return { error: `$request.estimatedLimit.${dimension} must be a non-negative safe integer` };
    }
    table[dimension] = amount;
  }
  if (Object.keys(table).length === 0) return { error: '$request.estimatedLimit must name at least one dimension' };
  return { table };
}

function validateResource(value) {
  if (!isPlainObject(value)) return { error: '$request.resource must be a plain object' };
  if (typeof value.deviceId !== 'string' || value.deviceId.length === 0) {
    return { error: '$request.resource.deviceId is required' };
  }
  if (!isPlainObject(value.reserved)) return { error: '$request.resource.reserved must be a plain object' };
  return { resource: value };
}

function normalizeRequest(request) {
  if (!isPlainObject(request)) return { error: 'the dispatch request must be a plain object' };
  const allowed = new Set([
    'dispatchId',
    'runId',
    'taskId',
    'attemptId',
    'plan',
    'selection',
    'requiredTools',
    'permissions',
    'dataEgressType',
    'providerEgressType',
    'requestedWritePaths',
    'assets',
    'generatedCode',
    'resource',
    'estimatedLimit',
    'execution',
  ]);
  for (const key of Object.getOwnPropertyNames(request)) {
    if (!allowed.has(key)) return { error: `$request has unknown field "${key}"` };
  }
  for (const field of ['runId', 'taskId', 'attemptId']) {
    if (!isValidId(request[field])) return { error: `$request.${field} must be an ASCII identifier` };
  }
  if (request.dispatchId !== undefined && !isValidId(request.dispatchId)) {
    return { error: '$request.dispatchId must be an ASCII identifier when present' };
  }
  if (!isPlainObject(request.plan)) return { error: '$request.plan must be an object carrying contracts and plan' };
  if (request.plan.contracts === undefined || request.plan.plan === undefined) {
    return { error: '$request.plan must carry both contracts and plan' };
  }
  if (!isPlainObject(request.selection)) return { error: '$request.selection must be an object' };
  const selection = request.selection;
  if (selection.resolution === undefined && selection.search === undefined) {
    return { error: '$request.selection must carry a registry resolution or a search' };
  }
  if (selection.resolution !== undefined && selection.search !== undefined) {
    return { error: '$request.selection must carry either a resolution or a search, not both' };
  }
  if (selection.policy !== undefined && selection.selectionPolicy !== undefined) {
    return { error: '$request.selection must carry either policy or selectionPolicy, not both' };
  }
  if (selection.policy === undefined && selection.selectionPolicy === undefined) {
    return { error: '$request.selection.policy is required' };
  }
  const limit = validateEstimatedLimit(request.estimatedLimit);
  if (limit.error !== undefined) return { error: limit.error };
  const resource = validateResource(request.resource);
  if (resource.error !== undefined) return { error: resource.error };
  return {
    request: {
      ...request,
      requestedWritePaths: request.requestedWritePaths ?? [],
      requiredTools: request.requiredTools ?? [],
      permissions: request.permissions ?? [],
      assets: request.assets ?? [],
      estimatedLimit: limit.table,
      resource: resource.resource,
    },
  };
}

function filterReservedPeak(peak, reserved) {
  if (!isPlainObject(peak)) return null;
  const filtered = {};
  for (const [dimension, amount] of Object.entries(peak)) {
    if (reserved[dimension] === undefined) continue;
    if (!Number.isSafeInteger(amount) || amount < 0) continue;
    filtered[dimension] = amount;
  }
  return Object.keys(filtered).length === 0 ? null : filtered;
}

export function createDispatcher(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createDispatcher expects an options object');
  const core = options.core ?? createCore();
  const policyGate = options.policyGate ?? createPolicyGate({ core });
  const selector = options.selector ?? Object.freeze({ select: selectProvider });
  const quotaPool = options.quotaPool;
  const costLedger = options.costLedger;
  const executor = options.executor;
  const runtime = options.runtime ?? null;
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const cancelGraceMs = options.cancelGraceMs ?? 5000;
  const defaultPriority = options.defaultPriority ?? 0;
  const defaultLeaseTtlMs = options.defaultLeaseTtlMs ?? null;

  if (!quotaPool || typeof quotaPool.requestLease !== 'function') {
    throw new TypeError('createDispatcher needs a quotaPool from host/resources');
  }
  if (!costLedger || typeof costLedger.openRecord !== 'function') {
    throw new TypeError('createDispatcher needs a costLedger from host/resources');
  }
  if (!executor || typeof executor.run !== 'function') {
    throw new TypeError('createDispatcher needs an executor exposing run(context)');
  }
  if (!policyGate || typeof policyGate.evaluate !== 'function') {
    throw new TypeError('createDispatcher needs a policyGate from host/dispatch');
  }
  if (!selector || typeof selector.select !== 'function') {
    throw new TypeError('createDispatcher needs a selector from host/dispatch');
  }

  const entries = new Map();
  const leaseIndex = new Map();
  const unroutedActivations = [];
  let sequence = 0;

  const unsubscribe = quotaPool.onActivation((lease) => {
    const dispatchId = leaseIndex.get(lease.leaseId);
    if (dispatchId === undefined) {
      unroutedActivations.push({ leaseId: lease.leaseId, at: at(clock) });
      if (unroutedActivations.length > 256) unroutedActivations.shift();
      return;
    }
    const entry = entries.get(dispatchId);
    if (entry === undefined) return;
    if (entry.finalized) {
      quotaPool.releaseLease(lease.leaseId, { reasonType: 'DispatchAlreadyFinished' });
      return;
    }
    if (entry.running) return;
    if (entry.record.stateType !== 'Queued') return;
    entry.record.pendingReason = null;
    startExecution(entry);
  });

  function recordSnapshot(record) {
    return deepFreeze({
      dispatchId: record.dispatchId,
      runId: record.runId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      stateType: record.stateType,
      provider: record.provider === null ? null : { ...record.provider },
      selectionDecision: record.selectionDecision,
      selectionExplanation:
        record.selectionExplanation === null
          ? null
          : {
              ...record.selectionExplanation,
              ruleNames: [...record.selectionExplanation.ruleNames],
              ranking: record.selectionExplanation.ranking.map((entry) => ({ ...entry })),
              excluded: record.selectionExplanation.excluded.map((entry) => ({ ...entry })),
            },
      policyDecision: record.policyDecision,
      leaseId: record.leaseId,
      resource: record.resource === null ? null : { ...record.resource, reserved: { ...record.resource.reserved } },
      pendingReason: record.pendingReason === null ? null : deepFreeze(JSON.parse(JSON.stringify(record.pendingReason))),
      costRecordIds: [...record.costRecordIds],
      runOrdinal: record.runOrdinal,
      stopConfirmed: record.stopConfirmed,
      result: record.result,
      diagnostics: record.diagnostics.map((entry) => ({ ...entry })),
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      updatedAt: record.updatedAt,
    });
  }

  function finish(entry) {
    entry.record.updatedAt = at(clock);
    const waiters = entry.waiters;
    entry.waiters = [];
    for (const resolveWaiter of waiters) resolveWaiter(recordSnapshot(entry.record));
  }

  function isSettled(record) {
    return (
      TERMINAL_DISPATCH_STATE_TYPES.includes(record.stateType) ||
      PARKED_DISPATCH_STATE_TYPES.includes(record.stateType)
    );
  }

  function closeCost(entry, actualCost) {
    if (entry.costRecordId === null) return { statusType: 'Skipped' };
    const closed = costLedger.closeRecord(entry.costRecordId, actualCost);
    entry.costRecordId = null;
    if (closed.statusType !== 'Ok') {
      entry.record.diagnostics.push({
        code: DISPATCH_CODES.ledgerUnavailable,
        severityType: 'Warning',
        message: `the cost record could not be closed: ${closed.diagnostics[0].message}`,
      });
      return { statusType: 'Failed' };
    }
    return { statusType: 'Ok', record: closed.value };
  }

  function releaseLease(entry, reasonType) {
    if (entry.record.leaseId === null) return;
    const held = quotaPool.getLease(entry.record.leaseId);
    if (held === null) return;
    if (held.stateType === 'Active') {
      quotaPool.releaseLease(entry.record.leaseId, { reasonType });
    } else if (held.stateType === 'Queued' || held.stateType === 'Yielded') {
      quotaPool.cancelQueuedOrActive(entry.record.leaseId, { reasonType });
    }
  }

  function finalize(entry, outcome, options = {}) {
    if (entry.finalized) return;
    const record = entry.record;
    entry.finalized = true;
    entry.running = false;
    record.stateType = outcome.stateType;
    record.result = outcome.result ?? null;
    record.stopConfirmed = options.stopConfirmed ?? true;
    if (!Array.isArray(outcome.diagnostics) || outcome.diagnostics.length === 0) {
      if (outcome.stateType === 'Failed' || outcome.stateType === 'Unknown') {
        record.diagnostics.push({
          code: DISPATCH_CODES.outcomeMissing,
          severityType: 'Error',
          message: `the executor finished ${outcome.stateType} without a diagnostic`,
        });
      }
    } else {
      record.diagnostics.push(...outcome.diagnostics.map((entryDiagnostic) => ({ ...entryDiagnostic })));
    }
    record.finishedAt = at(clock);
    record.updatedAt = record.finishedAt;

    closeCost(entry, outcome.actualCost ?? { costStatusType: 'Unknown', reasonType: 'ExecutorDidNotReportCost' });

    if (options.keepLease !== true) {
      releaseLease(entry, outcome.releaseReasonType ?? outcome.stateType);
      entry.leaseHeld = false;
    } else {
      entry.leaseHeld = true;
    }
    finish(entry);
  }

  function settleRun(entry, raw) {
    if (!isPlainObject(raw)) {
      if (entry.finalized) return;
      finalize(entry, {
        stateType: 'Failed',
        diagnostics: [
          {
            code: DISPATCH_CODES.executorInvalid,
            severityType: 'Error',
            message: 'the executor resolved without an object; a dispatch never claims a result it did not receive',
          },
        ],
      });
      return;
    }
    const normalizedStatus = OUTCOME_ALIASES[raw.statusType] ?? null;
    if (normalizedStatus === null) {
      if (entry.finalized) return;
      finalize(entry, {
        stateType: 'Failed',
        diagnostics: [
          {
            code: DISPATCH_CODES.executorInvalid,
            severityType: 'Error',
            message: `the executor answered statusType ${JSON.stringify(raw.statusType)}, which is not a dispatch outcome`,
          },
        ],
      });
      return;
    }

    const usage = isPlainObject(raw.usage) ? raw.usage : {};
    let actualCost = isPlainObject(usage.actualCost)
      ? usage.actualCost
      : { costStatusType: 'Unknown', reasonType: 'ExecutorDidNotReportCost' };
    if (actualCost.costStatusType === 'Measured' && (!isPlainObject(actualCost.values) || !isPlainObject(usage.actualCost))) {
      actualCost = { costStatusType: 'Unknown', reasonType: 'ExecutorDidNotReportCost' };
    }

    // The stop intent wins over the executor's own classification: a cancelled
    // run is Cancelled even if it raced to a natural exit, and a stopped yield is
    // Yielded and keeps the lease identity without holding capacity.
    const stopType = entry.stopType;
    if (entry.finalized) {
      if (usage.peak !== undefined && entry.record.leaseId !== null) {
        const peak = filterReservedPeak(usage.peak, entry.record.resource === null ? {} : entry.record.resource.reserved);
        if (peak !== null) quotaPool.recordPeakUsage(entry.record.leaseId, peak);
      }
      if (entry.leaseHeld === true) {
        releaseLease(entry, 'ExecutorFinishedAfterStop');
        entry.leaseHeld = false;
      }
      return;
    }

    if (entry.record.leaseId !== null && usage.peak !== undefined) {
      const peak = filterReservedPeak(usage.peak, entry.record.resource === null ? {} : entry.record.resource.reserved);
      if (peak !== null) {
        const recorded = quotaPool.recordPeakUsage(entry.record.leaseId, peak);
        if (recorded.statusType === 'Ok' && recorded.value.overReserved.length > 0) {
          entry.record.diagnostics.push({
            code: 'PeakExceededReservation',
            severityType: 'Warning',
            message: `the measured peak exceeded the declared reservation: ${recorded.value.overReserved
              .map((item) => `${item.dimension} peak ${item.peak} > reserved ${item.reserved}`)
              .join(', ')}`,
          });
        }
      }
    }

    if (stopType === 'Yield' && normalizedStatus === 'Cancelled') {
      entry.stopType = null;
      const yielded = entry.record.leaseId === null ? null : quotaPool.yieldLease(entry.record.leaseId, { reasonType: 'PriorityYield' });
      entry.finalized = true;
      entry.running = false;
      entry.record.stateType = 'Yielded';
      entry.record.result = raw;
      entry.record.finishedAt = at(clock);
      entry.record.updatedAt = entry.record.finishedAt;
      entry.record.stopConfirmed = true;
      if (yielded === null || yielded.statusType !== 'Ok') {
        entry.record.diagnostics.push({
          code: DISPATCH_CODES.leaseUnavailable,
          severityType: 'Error',
          message: 'the lease could not be yielded after the executor stopped',
        });
      }
      closeCost(entry, actualCost);
      finish(entry);
      return;
    }

    entry.stopType = null;
    const diagnostics = Array.isArray(raw.diagnostics) ? raw.diagnostics : [];
    finalize(entry, {
      stateType: stopType === 'Cancel' ? 'Cancelled' : normalizedStatus,
      result: raw,
      diagnostics,
      actualCost,
      releaseReasonType: stopType === 'Cancel' ? 'Cancelled' : normalizedStatus,
    });
  }

  function startExecution(entry) {
    if (entry.running || entry.finalized) return;
    const record = entry.record;
    // A queued or yielded attempt can outlive the approval checked at submit.
    // Resolve the original review before consuming quota time or opening cost.
    const review = record.policyDecision?.codeReview;
    if (review && policyGate.reviewOf?.(review.codeReviewId)?.stateType !== 'Approved') {
      finalize(entry, {
        stateType: 'Failed',
        diagnostics: [{
          code: 'CodeReviewRejected',
          severityType: 'Error',
          message: `code review ${review.codeReviewId} is no longer approved`,
        }],
      });
      return;
    }
    entry.running = true;
    entry.stopType = null;
    entry.runOrdinal += 1;
    record.runOrdinal = entry.runOrdinal;
    record.stateType = 'Running';
    record.pendingReason = null;
    record.startedAt = record.startedAt ?? at(clock);
    record.updatedAt = at(clock);

    const opened = costLedger.openRecord({
      dispatchId: record.dispatchId,
      runId: record.runId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      attemptOrdinal: entry.runOrdinal,
      provider: record.provider,
      estimatedLimit: entry.request.estimatedLimit,
      selectionExplanation: record.selectionExplanation,
    });
    if (opened.statusType !== 'Ok') {
      entry.running = false;
      finalize(entry, {
        stateType: 'Failed',
        diagnostics: [
          {
            code: DISPATCH_CODES.ledgerUnavailable,
            severityType: 'Error',
            message: `the cost ledger refused the record: ${opened.diagnostics[0].message}`,
          },
        ],
      });
      return;
    }
    entry.costRecordId = opened.value.recordId;
    record.costRecordIds.push(opened.value.recordId);

    const controller = new AbortController();
    entry.controller = controller;
    const context = {
      dispatchId: record.dispatchId,
      runId: record.runId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      attemptOrdinal: entry.runOrdinal,
      provider: record.provider,
      leaseId: record.leaseId,
      lease: record.leaseId === null ? null : quotaPool.getLease(record.leaseId),
      permissions: record.policyDecision === null ? [] : [...record.policyDecision.permissions],
      codeReview: record.policyDecision === null ? null : record.policyDecision.codeReview,
      execution: entry.request.execution,
      signal: controller.signal,
    };

    // A rejection from the executor is a failed dispatch, never an unhandled
    // promise: the record is the only place a result may be observed.
    Promise.resolve()
      .then(() => executor.run(context))
      .then(
        (outcome) => settleRun(entry, outcome),
        (error) =>
          settleRun(entry, {
            statusType: 'Failed',
            diagnostics: [
              {
                code: 'ExecutorThrew',
                severityType: 'Error',
                message: `the executor threw: ${String(error && error.message ? error.message : error)}`,
              },
            ],
          }),
      )
      .catch(() => {});
  }

  async function submit(request) {
    const normalized = normalizeRequest(request);
    if (normalized.error !== undefined) return rejected(DISPATCH_CODES.requestInvalid, normalized.error);
    const normalizedRequest = normalized.request;

    // The runtime check runs before the dispatch identity is allocated, so two
    // concurrent submissions can never be handed the same generated id.
    if (runtime !== null) {
      let inspected;
      try {
        inspected = await runtime.inspect(normalizedRequest.runId);
      } catch (error) {
        return rejected(
          DISPATCH_CODES.runtimeUnavailable,
          `the runtime could not be asked about run ${normalizedRequest.runId}: ${String(error && error.message ? error.message : error)}`,
        );
      }
      if (inspected.statusType !== 'Ok') {
        return rejected(DISPATCH_CODES.runtimeUnavailable, `the runtime rejected the inspection of run ${normalizedRequest.runId}`);
      }
      if (inspected.value.statusType !== 'Open') {
        return rejected(
          DISPATCH_CODES.runtimeNotOpen,
          `run ${normalizedRequest.runId} is ${inspected.value.statusType}; a closed or stopping run accepts no new dispatch`,
        );
      }
    }

    const dispatchId = normalizedRequest.dispatchId ?? `dispatch-${sequence + 1}`;
    if (entries.has(dispatchId)) {
      return rejected(DISPATCH_CODES.duplicate, `a dispatch with id ${dispatchId} is already tracked`);
    }
    sequence += 1;

    // 1. Plan first: a malformed candidate graph is reported as such even when
    // no provider could have been selected for it.
    let graph;
    try {
      graph = core.checkGraph(normalizedRequest.plan.contracts, normalizedRequest.plan.plan);
    } catch (error) {
      return rejected(
        'InvalidTaskGraph',
        `the candidate plan could not be checked by the core: ${String(error && error.message ? error.message : error)}`,
      );
    }
    if (graph.statusType !== 'Ok') {
      return rejected(
        'InvalidTaskGraph',
        `the candidate plan was refused by the core graph check: ${graph.diagnostics.map((entry) => entry.message).join('; ')}`,
      );
    }

    // 2. Selection.
    let resolution;
    let registryExclusions = [];
    if (normalizedRequest.selection.resolution !== undefined) {
      resolution = normalizedRequest.selection.resolution;
    } else {
      const search = normalizedRequest.selection.search;
      if (!isPlainObject(search)) {
        return rejected(DISPATCH_CODES.requestInvalid, '$request.selection.search must be an object');
      }
      try {
        const resolved = resolveWithExplanations(
          search.catalog,
          search.need,
          search.allowed,
          search.options ?? {},
        );
        resolution = { ...resolved.resolution, exclusions: resolved.exclusions };
        registryExclusions = resolved.exclusions;
      } catch (error) {
        return rejected(
          DISPATCH_CODES.selectionInvalid,
          `the registry could not resolve the need: ${String(error && error.message ? error.message : error)}`,
        );
      }
    }
    const selection = selector.select({
      resolution,
      policy: normalizedRequest.selection.policy ?? normalizedRequest.selection.selectionPolicy,
      metadata: normalizedRequest.selection.metadata,
    });
    if (selection.statusType !== 'Ok') return selection;

    const selectionDecision = selection.value;
    if (selectionDecision.selectionStatusType !== 'Selected') {
      const pendingReason = {
        pendingReasonType: selectionDecision.pendingReasonType,
        message: selectionDecision.pendingReason,
        excluded: selectionDecision.excluded,
        registryExclusions: registryExclusions.map((entry) => ({ ...entry })),
      };
      const record = createRecord({
        dispatchId,
        request: normalizedRequest,
        provider: null,
        selectionDecision,
        policyDecision: null,
        stateType: 'Pending',
        pendingReason,
        leaseId: null,
        resource: normalizedRequest.resource,
      });
      record.diagnostics.push({
        code: selectionDecision.pendingReasonType ?? 'ProviderUnavailable',
        severityType: 'Error',
        message: selectionDecision.pendingReason ?? 'no eligible provider is available',
      });
      const entry = registerEntry(record, normalizedRequest, null);
      finish(entry);
      return ok(recordSnapshot(record));
    }

    const provider = selectionDecision.selectedProvider;

    // 3. Policy gate for the selected provider.
    const gate = policyGate.evaluate({
      runId: normalizedRequest.runId,
      taskId: normalizedRequest.taskId,
      attemptId: normalizedRequest.attemptId,
      plan: normalizedRequest.plan,
      provider,
      requiredTools: normalizedRequest.requiredTools,
      permissions: normalizedRequest.permissions,
      dataEgressType: normalizedRequest.dataEgressType,
      providerEgressType: normalizedRequest.providerEgressType,
      requestedWritePaths: normalizedRequest.requestedWritePaths,
      assets: normalizedRequest.assets,
      generatedCode: normalizedRequest.generatedCode,
    });
    if (gate.statusType !== 'Ok') return gate;
    const policyDecision = gate.value;
    if (policyDecision.decisionStatusType !== 'Approved') {
      const denial = policyDecision.denial;
      return rejected(denial.denialType, denial.message);
    }

    // 4. Quota.
    const priority = normalizedRequest.resource.priority ?? defaultPriority;
    const ttlMs = normalizedRequest.resource.ttlMs ?? defaultLeaseTtlMs ?? undefined;
    const leaseResult = quotaPool.requestLease({
      runId: normalizedRequest.runId,
      taskId: normalizedRequest.taskId,
      attemptId: normalizedRequest.attemptId,
      deviceId: normalizedRequest.resource.deviceId,
      reserved: normalizedRequest.resource.reserved,
      priority,
      ...(ttlMs === null || ttlMs === undefined ? {} : { ttlMs }),
    });
    if (leaseResult.statusType !== 'Ok') return leaseResult;

    const admission = leaseResult.value;
    const record = createRecord({
      dispatchId,
      request: normalizedRequest,
      provider,
      selectionDecision,
      policyDecision,
      stateType: admission.admissionStatusType === 'Active' ? 'Running' : 'Queued',
      pendingReason: admission.pendingReason,
      leaseId: admission.lease.leaseId,
      resource: { ...normalizedRequest.resource, priority },
    });
    leaseIndex.set(admission.lease.leaseId, dispatchId);
    const entry = registerEntry(record, normalizedRequest, admission.lease.leaseId);

    if (admission.admissionStatusType === 'Active') {
      startExecution(entry);
    }
    return ok(recordSnapshot(record));
  }

  function createRecord(input) {
    const now = at(clock);
    return {
      dispatchId: input.dispatchId,
      runId: input.request.runId,
      taskId: input.request.taskId,
      attemptId: input.request.attemptId,
      stateType: input.stateType,
      provider: input.provider === null ? null : { ...input.provider },
      selectionDecision: input.selectionDecision,
      selectionExplanation: {
        policyType: input.selectionDecision.policyType,
        chosenProviderId: input.selectionDecision.selectedProviderId,
        ruleNames: [...input.selectionDecision.ruleNames],
        ranking: input.selectionDecision.ranking.map((entry) => ({ ...entry })),
        excluded: input.selectionDecision.excluded.map((entry) => ({ ...entry })),
      },
      policyDecision: input.policyDecision,
      leaseId: input.leaseId,
      resource: input.resource === null ? null : { ...input.resource, reserved: { ...input.resource.reserved } },
      pendingReason: input.pendingReason,
      costRecordIds: [],
      runOrdinal: 0,
      stopConfirmed: true,
      result: null,
      diagnostics: [],
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      updatedAt: now,
    };
  }

  function registerEntry(record, request, leaseId) {
    const entry = {
      record,
      request,
      leaseId,
      costRecordId: null,
      running: false,
      finalized: false,
      leaseHeld: false,
      runOrdinal: 0,
      stopType: null,
      controller: null,
      waiters: [],
    };
    entries.set(record.dispatchId, entry);
    return entry;
  }

  function describe(dispatchId) {
    const entry = entries.get(dispatchId);
    return entry === undefined ? null : recordSnapshot(entry.record);
  }

  function list(filter = {}) {
    const wanted = ['runId', 'taskId', 'stateType'];
    return [...entries.values()]
      .filter((entry) => wanted.every((field) => filter[field] === undefined || entry.record[field] === filter[field]))
      .map((entry) => recordSnapshot(entry.record));
  }

  function pending() {
    return [...entries.values()]
      .filter((entry) => entry.record.pendingReason !== null && !entry.finalized)
      .map((entry) => recordSnapshot(entry.record));
  }

  function settle(dispatchId) {
    const entry = entries.get(dispatchId);
    if (entry === undefined) {
      return Promise.reject(new TypeError(`no dispatch ${JSON.stringify(dispatchId)} is tracked`));
    }
    if (isSettled(entry.record) || entry.finalized) return Promise.resolve(recordSnapshot(entry.record));
    return new Promise((resolveWaiter) => {
      entry.waiters.push(resolveWaiter);
    });
  }

  async function waitForStop(entry) {
    if (entry.running !== true) return true;
    let timer = null;
    const timedOut = new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), cancelGraceMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    const finished = new Promise((resolveDone) => {
      if (entry.running !== true) resolveDone(true);
      else entry.waiters.push(() => resolveDone(true));
    });
    const stopped = await Promise.race([finished, timedOut]);
    if (timer !== null) clearTimeout(timer);
    return stopped === true && entry.running !== true;
  }

  async function cancel(dispatchId, options = {}) {
    const entry = entries.get(dispatchId);
    if (entry === undefined) return rejected(DISPATCH_CODES.unknown, `no dispatch ${JSON.stringify(dispatchId)} is tracked`);
    const record = entry.record;
    if (entry.finalized || TERMINAL_DISPATCH_STATE_TYPES.includes(record.stateType)) {
      return rejected(DISPATCH_CODES.notCancellable, `dispatch ${dispatchId} is already ${record.stateType}`);
    }
    if (record.stateType === 'Pending') {
      record.stateType = 'Cancelled';
      record.pendingReason = null;
      record.finishedAt = at(clock);
      entry.finalized = true;
      finish(entry);
      return ok(recordSnapshot(record));
    }
    if (record.stateType === 'Queued') {
      if (record.leaseId !== null) {
        quotaPool.cancelQueuedOrActive(record.leaseId, { reasonType: options.reasonType ?? 'DispatchCancelled' });
      }
      record.stateType = 'Cancelled';
      record.pendingReason = null;
      record.finishedAt = at(clock);
      entry.finalized = true;
      finish(entry);
      return ok(recordSnapshot(record));
    }
    if (record.stateType !== 'Running') {
      return rejected(DISPATCH_CODES.notCancellable, `dispatch ${dispatchId} is ${record.stateType}`);
    }
    entry.stopType = 'Cancel';
    entry.controller.abort();
    const stopped = await waitForStop(entry);
    if (!stopped) {
      // A concurrent settle may have closed the record while the grace expired.
      if (entry.finalized) return ok(recordSnapshot(record));
      // The process did not confirm the stop. The record is closed, but the
      // device stays reserved until the process actually disappears: freeing it
      // now would let the next request start beside a live process.
      entry.running = false;
      entry.finalized = true;
      record.stateType = 'Cancelled';
      record.stopConfirmed = false;
      record.result = null;
      record.finishedAt = at(clock);
      record.updatedAt = record.finishedAt;
      record.diagnostics.push({
        code: DISPATCH_CODES.stopUnconfirmed,
        severityType: 'Warning',
        message: `the executor did not confirm the stop within ${cancelGraceMs} ms; the lease stays reserved until it finishes`,
      });
      closeCost(entry, { costStatusType: 'Unknown', reasonType: 'StopUnconfirmed' });
      entry.leaseHeld = true;
      finish(entry);
    }
    return ok(recordSnapshot(record));
  }

  async function yieldDispatch(dispatchId, options = {}) {
    const entry = entries.get(dispatchId);
    if (entry === undefined) return rejected(DISPATCH_CODES.unknown, `no dispatch ${JSON.stringify(dispatchId)} is tracked`);
    const record = entry.record;
    if (record.stateType !== 'Running' || entry.finalized) {
      return rejected(DISPATCH_CODES.notCancellable, `dispatch ${dispatchId} is ${record.stateType}; only a running dispatch can yield`);
    }
    entry.stopType = 'Yield';
    entry.controller.abort();
    const stopped = await waitForStop(entry);
    if (!stopped) {
      entry.stopType = null;
      return rejected(
        DISPATCH_CODES.stopUnconfirmed,
        `dispatch ${dispatchId} did not confirm the yield within ${cancelGraceMs} ms; its lease is still held and nothing was freed`,
      );
    }
    if (record.stateType !== 'Yielded') {
      return rejected(
        DISPATCH_CODES.stopUnconfirmed,
        `dispatch ${dispatchId} stopped but did not reach Yielded; it is ${record.stateType}`,
      );
    }
    return ok(recordSnapshot(record));
  }

  async function resumeDispatch(dispatchId) {
    const entry = entries.get(dispatchId);
    if (entry === undefined) return rejected(DISPATCH_CODES.unknown, `no dispatch ${JSON.stringify(dispatchId)} is tracked`);
    const record = entry.record;
    if (record.stateType !== 'Yielded' || record.leaseId === null) {
      return rejected(DISPATCH_CODES.notCancellable, `dispatch ${dispatchId} is ${record.stateType}; only a yielded dispatch can resume`);
    }
    entry.finalized = false;
    // The pool's activation listener only starts a dispatch that is Queued, so
    // the record is moved back into the queue before the lease is resumed.
    record.stateType = 'Queued';
    record.pendingReason = null;
    const resumed = quotaPool.resumeYieldedLease(record.leaseId);
    if (resumed.statusType !== 'Ok') {
      entry.finalized = true;
      record.stateType = 'Yielded';
      return resumed;
    }
    if (entry.finalized) return ok(recordSnapshot(record));
    if (resumed.value.admissionStatusType === 'Active') {
      if (!entry.running) startExecution(entry);
    } else {
      record.stateType = 'Queued';
      record.pendingReason = resumed.value.pendingReason;
    }
    record.updatedAt = at(clock);
    return ok(recordSnapshot(record));
  }

  async function dispatchAndSettle(request) {
    const submitted = await submit(request);
    if (submitted.statusType !== 'Ok') return submitted;
    const settled = await settle(submitted.value.dispatchId);
    return ok({ record: settled, result: settled.result });
  }

  function summary() {
    const byState = {};
    for (const stateType of DISPATCH_STATE_TYPES) byState[stateType] = 0;
    for (const entry of entries.values()) byState[entry.record.stateType] += 1;
    return deepFreeze({
      at: at(clock),
      dispatchCount: entries.size,
      byState,
      pendingCount: pending().length,
      unroutedActivationCount: unroutedActivations.length,
      quota: quotaPool.summary(),
      cost: costLedger.summary(),
    });
  }

  function close() {
    unsubscribe();
  }

  return Object.freeze({
    submit,
    settle,
    cancel,
    yieldDispatch,
    resumeDispatch,
    dispatchAndSettle,
    describe,
    list,
    pending,
    summary,
    close,
  });
}

// ---------------------------------------------------------------------------------------------
// Executor adapters
// ---------------------------------------------------------------------------------------------

/**
 * Adapt a C09 WorkerHost to the dispatcher's executor port.
 *
 * `buildRequest(context)` returns the complete `runAttempt` request (attempt,
 * provider, grant, invocation, inputs). The adapter only adds the abort signal
 * the dispatcher owns, maps the receipt status to a dispatch outcome, and
 * carries the measured process samples through: a value the sampler could not
 * measure stays Unknown instead of becoming zero.
 */
export function createWorkerHostExecutor(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWorkerHostExecutor expects an options object');
  const host = options.host;
  const buildRequest = options.buildRequest;
  if (host === null || typeof host !== 'object' || typeof host.runAttempt !== 'function') {
    throw new TypeError('createWorkerHostExecutor needs a worker host exposing runAttempt');
  }
  if (typeof buildRequest !== 'function') {
    throw new TypeError('createWorkerHostExecutor needs a buildRequest(context) function');
  }

  return Object.freeze({
    async run(context) {
      const request = buildRequest(context);
      if (!isPlainObject(request)) {
        return {
          statusType: 'Failed',
          diagnostics: [
            {
              code: 'ExecutorRequestMissing',
              severityType: 'Error',
              message: 'buildRequest did not return a worker request',
            },
          ],
        };
      }
      const result = await host.runAttempt({ ...request, signal: context.signal });
      if (result.statusType !== 'Ok') {
        return { statusType: 'Failed', diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [] };
      }
      const receipt = result.value;
      const statusType = OUTCOME_ALIASES[receipt.receiptStatusType] ?? 'Failed';
      const summary = isPlainObject(receipt.process) && isPlainObject(receipt.process.resourceSummary) ? receipt.process.resourceSummary : null;
      const usage = {};
      const values = {};
      if (Number.isSafeInteger(receipt.durationMs) && receipt.durationMs >= 0) values.wallMs = receipt.durationMs;
      if (summary !== null && summary.cpuTimeType === 'Measured' && Number.isSafeInteger(summary.cpuTimeMs)) {
        values.cpuCoreMs = summary.cpuTimeMs;
      }
      if (Object.keys(values).length > 0) {
        usage.actualCost = {
          costStatusType: 'Measured',
          values,
          measuredAt: typeof receipt.finishedAt === 'string' ? receipt.finishedAt : new Date().toISOString(),
          sourceType: 'WorkerProcessReceipt',
        };
      } else {
        usage.actualCost = { costStatusType: 'Unknown', reasonType: 'MeasurementUnavailable' };
      }
      if (summary !== null && summary.memoryType === 'Measured' && Number.isSafeInteger(summary.peakMemoryBytes)) {
        usage.peak = { ramMib: Math.ceil(summary.peakMemoryBytes / (1024 * 1024)) };
      }
      return {
        statusType,
        diagnostics: receipt.diagnostics,
        outcome: receipt.outcome ?? null,
        receipt,
        usage,
      };
    },
  });
}

/**
 * Adapt the dispatcher to the C07 Runtime executor interface.
 *
 * The runtime owns the task graph and calls `executor.execute({ invocation,
 * workspace })`. `buildRequest(runtimeRequest)` maps that invocation to a full
 * dispatch request (plan, selection, permissions, write set, resource demand,
 * cost ceiling, execution payload). The adapter returns the protocol Outcome the
 * executor produced, so the runtime settles the attempt exactly as it would with
 * any other executor.
 */
export function createRuntimeDispatchExecutor(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createRuntimeDispatchExecutor expects an options object');
  const dispatcher = options.dispatcher;
  const buildRequest = options.buildRequest;
  if (dispatcher === null || typeof dispatcher !== 'object' || typeof dispatcher.dispatchAndSettle !== 'function') {
    throw new TypeError('createRuntimeDispatchExecutor needs a dispatcher');
  }
  if (typeof buildRequest !== 'function') {
    throw new TypeError('createRuntimeDispatchExecutor needs a buildRequest(runtimeRequest) function');
  }
  return Object.freeze({
    async execute(runtimeRequest) {
      const dispatchRequest = buildRequest(runtimeRequest);
      if (!isPlainObject(dispatchRequest)) {
        return {
          statusType: 'Failed',
          diagnostics: [
            {
              code: 'DispatchRequestMissing',
              severityType: 'Error',
              message: 'buildRequest did not return a dispatch request for this invocation',
            },
          ],
        };
      }
      const result = await dispatcher.dispatchAndSettle(dispatchRequest);
      if (result.statusType !== 'Ok') return { statusType: 'Failed', diagnostics: result.diagnostics };
      const record = result.value.record;
      const outcome = record.result === null || record.result === undefined ? null : record.result.outcome;
      if (isPlainObject(outcome)) return outcome;
      return {
        statusType: 'Failed',
        diagnostics:
          record.diagnostics.length > 0
            ? record.diagnostics
            : [
                {
                  code: DISPATCH_CODES.outcomeMissing,
                  severityType: 'Error',
                  message: 'the dispatch finished without a protocol outcome',
                },
              ],
      };
    },
  });
}
