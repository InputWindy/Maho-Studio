// Shared fixtures for the C10 work order.
//
// Everything here is synthetic: a small frozen contract set, two providers that
// differ only in host-supplied metadata, and an executor that measures real time.
// Nothing names a model, a vendor, a price or a machine path. Timing fixtures use
// the monotonic clock Node exposes through `performance`, and every directory a
// case needs is created at run time under the platform temporary directory.

import { performance } from 'node:perf_hooks';

import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { createQuotaPool } from '../../../host/resources/quota_pool.mjs';
import { createCostLedger } from '../../../host/resources/cost_ledger.mjs';
import { createDispatcher } from '../../../host/dispatch/dispatcher.mjs';
import { createPolicyGate } from '../../../host/dispatch/policy_gate.mjs';
import { createSelector } from '../../../host/dispatch/selector.mjs';

export const digestOf = (text) => sha256Utf8(text);

// ---------------------------------------------------------------------------------------------
// Frozen contract set and a one-task plan
// ---------------------------------------------------------------------------------------------

export const noteType = {
  id: 'c10.note',
  version: '1.0.0',
  semantics: digestOf('c10:semantics:note'),
  storageType: 'Inline',
  shape: { shapeType: 'Text' },
};

export const artifactType = {
  id: 'c10.artifact',
  version: '1.0.0',
  semantics: digestOf('c10:semantics:artifact'),
  storageType: 'Artifact',
};

export const computeOperator = {
  id: 'c10.compute',
  version: '1.0.0',
  semantics: digestOf('c10:semantics:compute'),
  inputs: { source: { type: computeRef(noteType), optional: false } },
  outputs: { result: { type: computeRef(artifactType), optional: false } },
  effectType: 'Compute',
};

export const observeOperator = {
  id: 'c10.observe',
  version: '1.0.0',
  semantics: digestOf('c10:semantics:observe'),
  inputs: { source: { type: computeRef(noteType), optional: false } },
  outputs: { observation: { type: computeRef(artifactType), optional: false } },
  effectType: 'Observe',
};

export function contractsOf() {
  return {
    types: [noteType, artifactType],
    operators: [computeOperator, observeOperator],
  };
}

export function makeTask(taskId = 'task.c10', options = {}) {
  const operator = options.operator ?? computeOperator;
  return {
    taskId,
    need: { operator: computeRef(operator), features: [] },
    inputs: {
      source: {
        sourceType: 'Value',
        value: {
          type: computeRef(noteType),
          storageType: 'Inline',
          value: options.text ?? '山月',
        },
      },
    },
    after: [],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 60000,
  };
}

export function makePlan(options = {}) {
  return {
    contracts: contractsOf(),
    plan: {
      budget: { budgetUnits: 100 },
      tasks: [makeTask(options.taskId ?? 'task.c10', options)],
    },
  };
}

// A structurally invalid plan: the task names an operator that the contract set
// does not contain. The core check must refuse it before anything is selected.
export function makeBrokenPlan() {
  const plan = makePlan();
  plan.plan.tasks[0].need.operator = {
    id: 'c10.missing',
    version: '1.0.0',
    digest: digestOf('c10:missing'),
  };
  return plan;
}

// ---------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------

export function makeProvider(label = 'alpha', overrides = {}) {
  return {
    manifest: digestOf(`c10:manifest:${label}`),
    packageDigest: digestOf(`c10:package:${label}`),
    offerId: `offer.${label}`,
    environment: digestOf('c10:environment'),
    ...overrides,
  };
}

export function providerIdOf(provider) {
  return `${provider.offerId}|${provider.manifest}|${provider.environment}|${provider.packageDigest}`;
}

export function boundResolution(provider) {
  return { statusType: 'Bound', provider };
}

export function choiceResolution(candidates) {
  return { statusType: 'Choice', candidates };
}

export function missingResolution() {
  return {
    statusType: 'Missing',
    need: { operator: computeRef(computeOperator), features: [] },
    diagnostics: [
      {
        code: 'resolution.no-providers',
        severityType: 'Error',
        message: 'no provider is registered for this operator',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Policy gate
// ---------------------------------------------------------------------------------------------

export const ALLOWED_WRITE_PATHS = Object.freeze(['staging', 'notes']);

export function makeGate(options = {}) {
  const providers = options.providers ?? [makeProvider('alpha')];
  const permissions = options.permissions ?? {
    'offer.alpha': ['GenerateCode', 'ExecuteTool', 'ReadInput'],
  };
  return createPolicyGate({
    allowedProviders: providers,
    toolBindings: options.toolBindings ?? [
      { toolId: 'blender', statusType: 'Verified' },
      { toolId: 'stale-probe', statusType: 'Unverified' },
    ],
    providerPermissions: permissions,
    allowedWritePaths: options.allowedWritePaths ?? ALLOWED_WRITE_PATHS,
    dataEgressType: options.dataEgressType ?? 'LocalOnly',
  });
}

// The part of a dispatch request every case shares: a valid plan, a verified
// tool, a write inside the granted set, and no external egress.
export function baseDispatchRequest(options = {}) {
  const provider = options.provider ?? makeProvider('alpha');
  const resolution = options.resolution ?? boundResolution(provider);
  return {
    dispatchId: options.dispatchId ?? 'dispatch.c10',
    runId: options.runId ?? 'run.c10',
    taskId: options.taskId ?? 'task.c10',
    attemptId: options.attemptId ?? 'attempt.c10',
    plan: options.plan ?? makePlan(),
    selection: {
      resolution,
      policy: options.policy ?? { policyType: 'DeterministicFirst' },
      metadata: options.metadata ?? {},
    },
    requiredTools: options.requiredTools ?? ['blender'],
    permissions: options.permissions ?? ['ExecuteTool', 'ReadInput'],
    dataEgressType: options.dataEgressType ?? 'LocalOnly',
    providerEgressType: options.providerEgressType ?? 'Local',
    requestedWritePaths: options.requestedWritePaths ?? ['staging/candidate.c10'],
    assets: options.assets ?? [],
    ...(options.generatedCode === undefined ? {} : { generatedCode: options.generatedCode }),
    resource: options.resource ?? {
      deviceId: 'gpu:0',
      reserved: { vramMib: 1024 },
      priority: 1,
    },
    estimatedLimit: options.estimatedLimit ?? { budgetUnits: 10, wallMs: 60000 },
    execution: options.execution ?? { note: 'fixture' },
  };
}

// ---------------------------------------------------------------------------------------------
// Executor: real timers, real overlap measurement
// ---------------------------------------------------------------------------------------------

function sleepUntilAborted(signal, milliseconds) {
  return new Promise((resolveSleep) => {
    if (signal !== undefined && signal.aborted) {
      resolveSleep('Aborted');
      return;
    }
    let settled = false;
    const finish = (reasonType) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      resolveSleep(reasonType);
    };
    const timer = setTimeout(() => finish('Elapsed'), milliseconds);
    const onAbort = () => finish('Aborted');
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * An executor that holds a real timer per attempt and records the true overlap:
 * `active` is incremented when a run begins and decremented when it ends, and the
 * peak is the maximum observed at any instant. It also reports a measured cost
 * and a measured peak, exactly as an instrumented executor would.
 */
export function createMeasuringExecutor(options = {}) {
  const behaviourOf = options.behaviour ?? (() => ({ durationMs: 40, peak: { vramMib: 900 }, budgetUnits: 2 }));
  const state = {
    calls: [],
    active: 0,
    peakConcurrent: 0,
    perTask: new Map(),
    startedAt: new Map(),
    finishedAt: new Map(),
    aborted: [],
  };

  function enter(dispatchId, taskId) {
    const call = { dispatchId, taskId, at: performance.now(), finishedAt: null };
    state.calls.push(call);
    state.active += 1;
    state.peakConcurrent = Math.max(state.peakConcurrent, state.active);
    if (!state.startedAt.has(taskId)) state.startedAt.set(taskId, performance.now());
    return call;
  }

  function leave(call, taskId) {
    state.active -= 1;
    call.finishedAt = performance.now();
    state.finishedAt.set(taskId, call.finishedAt);
    const previous = state.perTask.get(taskId) ?? { runCount: 0 };
    state.perTask.set(taskId, { runCount: previous.runCount + 1 });
  }

  return {
    state,
    async run(context) {
      const behaviour = behaviourOf(context);
      const durationMs = behaviour.durationMs ?? 40;
      const call = enter(context.dispatchId, context.taskId);
      const startedAt = performance.now();
      try {
        const reasonType = await sleepUntilAborted(context.signal, durationMs);
        if (reasonType === 'Aborted') {
          state.aborted.push({ dispatchId: context.dispatchId, taskId: context.taskId });
          return {
            statusType: 'Cancelled',
            diagnostics: [
              { code: 'ExecutorCancelled', severityType: 'Warning', message: 'the attempt observed the abort signal' },
            ],
          };
        }
        if (behaviour.statusType !== undefined && behaviour.statusType !== 'Succeeded') {
          return {
            statusType: behaviour.statusType,
            diagnostics: [
              {
                code: behaviour.diagnosticCode ?? 'ExecutorFailed',
                severityType: 'Error',
                message: behaviour.diagnosticMessage ?? 'the fixture executor was told to fail',
              },
            ],
            usage: {
              actualCost: {
                costStatusType: 'Measured',
                values: { wallMs: Math.round(performance.now() - startedAt) },
                measuredAt: new Date().toISOString(),
                sourceType: 'FixtureTimer',
              },
            },
          };
        }
        return {
          statusType: 'Succeeded',
          diagnostics: [],
          outcome: {
            statusType: 'Produced',
            outputs: {},
            diagnostics: [],
          },
          usage: {
            peak: behaviour.peak ?? { vramMib: 900 },
            actualCost: {
              costStatusType: 'Measured',
              values: {
                wallMs: Math.round(performance.now() - startedAt),
                ...(behaviour.budgetUnits === undefined ? {} : { budgetUnits: behaviour.budgetUnits }),
              },
              measuredAt: new Date().toISOString(),
              sourceType: 'FixtureTimer',
            },
          },
        };
      } finally {
        leave(call, context.taskId);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Dispatcher harness
// ---------------------------------------------------------------------------------------------
export function makeHarness(options = {}) {
  const pool = createQuotaPool({
    devices: options.devices ?? [
      { deviceId: 'gpu:0', capacity: { vramMib: 12000, workerSlots: 2 } },
      { deviceId: 'cpu', capacity: { ramMib: 32768, cpuCores: 16, workerSlots: 8 } },
    ],
  });
  const ledger = createCostLedger();
  const gate = options.gate ?? makeGate();
  const selector = createSelector();
  const executor = options.executor ?? createMeasuringExecutor(options.executorOptions);
  const dispatcher = createDispatcher({
    policyGate: gate,
    selector,
    quotaPool: pool,
    costLedger: ledger,
    executor,
    ...(options.dispatcherOptions ?? {}),
  });
  return { pool, ledger, gate, selector, executor, dispatcher };
}
