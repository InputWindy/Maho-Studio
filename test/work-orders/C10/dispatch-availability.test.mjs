// C10 - negative case 4 (a quota that can never be met, a provider that is not
// available) and the selection policies that decide between eligible providers.
//
// The selection cases are data-driven on purpose: the same candidates win or
// lose depending only on the host-supplied cost and verification history, which
// is what keeps model names and prices out of the core. The last case runs the
// real C04 registry and feeds its resolution into the dispatcher.

import assert from 'node:assert/strict';
import test from 'node:test';

import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { resolveWithExplanations } from '../../../src/registry/index.mjs';
import { createPolicyGate } from '../../../host/dispatch/policy_gate.mjs';
import { selectProvider } from '../../../host/dispatch/selector.mjs';
import { baseCatalog, baseContracts, composeOperator, makeNeed, sceneType } from '../C04/fixtures.mjs';
import {
  baseDispatchRequest,
  choiceResolution,
  makeHarness,
  makeProvider,
  missingResolution,
  providerIdOf,
} from './fixtures.mjs';

test('a single request above the device capacity is refused at once instead of waiting forever', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({ resource: { deviceId: 'gpu:0', reserved: { vramMib: 16000 }, priority: 1 } }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'QuotaExceedsDeviceCapacity');
    assert.match(refused.diagnostics[0].message, /vramMib 16000 > 12000/);
    assert.equal(harness.pool.summary().leaseCount, 0);
    assert.equal(harness.pool.summary().queue.length, 0);
    assert.equal(harness.executor.state.calls.length, 0);
    assert.equal(dispatcher.summary().dispatchCount, 0);
  } finally {
    dispatcher.close();
  }
});

test('a provider that the registry cannot supply is Pending with ProviderUnavailable, never substituted', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const submitted = await dispatcher.submit(
      baseDispatchRequest({ dispatchId: 'dispatch.pending', resolution: missingResolution() }),
    );
    assert.equal(submitted.statusType, 'Ok', JSON.stringify(submitted.diagnostics ?? submitted));
    assert.equal(submitted.value.stateType, 'Pending');
    assert.equal(submitted.value.provider, null);
    assert.equal(submitted.value.selectionDecision.selectionStatusType, 'Pending');
    assert.equal(submitted.value.pendingReason.pendingReasonType, 'ProviderUnavailable');
    assert.equal(submitted.value.diagnostics[0].code, 'ProviderUnavailable');

    const settled = await dispatcher.settle('dispatch.pending');
    assert.equal(settled.stateType, 'Pending');
    assert.equal(harness.pool.summary().leaseCount, 0);
    assert.equal(harness.executor.state.calls.length, 0);
    assert.equal(dispatcher.pending().length, 1);

    // A host-marked unavailable provider is excluded; when nothing eligible is
    // left the dispatch stays Pending instead of being routed to a substitute.
    const unavailable = makeProvider('alpha');
    const marked = await dispatcher.submit(
      baseDispatchRequest({
        dispatchId: 'dispatch.marked',
        provider: unavailable,
        resolution: choiceResolution([unavailable]),
        metadata: { [providerIdOf(unavailable)]: { unavailable: true, unavailableReasonType: 'ProbeFailed' } },
      }),
    );
    assert.equal(marked.statusType, 'Ok', JSON.stringify(marked.diagnostics ?? marked));
    assert.equal(marked.value.selectionDecision.selectionStatusType, 'Pending');
    assert.equal(marked.value.selectionDecision.pendingReasonType, 'ProviderUnavailable');
    assert.equal(marked.value.provider, null);
    assert.ok(
      marked.value.selectionDecision.excluded.some(
        (entry) => entry.providerId === providerIdOf(unavailable) && entry.reasonType === 'ProviderUnavailable',
      ),
    );
  } finally {
    dispatcher.close();
  }
});

test('CostCeiling excludes an unknown cost instead of assuming it is cheap', () => {
  const cheap = makeProvider('cheap');
  const pricey = makeProvider('pricey');
  const unmeasured = makeProvider('unmeasured');
  const candidates = [pricey, cheap, unmeasured];
  const policy = { policyType: 'CostCeiling', maxBudgetUnits: 5 };
  const metadata = {
    [providerIdOf(cheap)]: { budgetUnits: 3 },
    [providerIdOf(pricey)]: { budgetUnits: 9 },
    [providerIdOf(unmeasured)]: {},
  };

  const selected = selectProvider({ resolution: choiceResolution(candidates), policy, metadata });
  assert.equal(selected.statusType, 'Ok');
  assert.equal(selected.value.selectionStatusType, 'Selected');
  assert.equal(selected.value.selectedProviderId, providerIdOf(cheap));
  assert.deepEqual(
    selected.value.ranking.map((entry) => entry.providerId),
    [providerIdOf(cheap)],
  );
  const reasons = new Map(selected.value.excluded.map((entry) => [entry.providerId, entry.reasonType]));
  assert.equal(reasons.get(providerIdOf(pricey)), 'CostAboveCeiling');
  assert.equal(reasons.get(providerIdOf(unmeasured)), 'CostUnknown');
  assert.ok(selected.value.ruleNames.includes('LowerDeclaredCost'));
  assert.ok(selected.value.ruleNames.includes('ExcludeCostUnknown'));

  const allTooExpensive = selectProvider({
    resolution: choiceResolution([pricey, unmeasured]),
    policy,
    metadata,
  });
  assert.equal(allTooExpensive.value.selectionStatusType, 'Pending');
  assert.equal(allTooExpensive.value.pendingReasonType, 'CostCeilingExceeded');
  assert.equal(allTooExpensive.value.selectedProvider, null);
});

test('VerificationRate uses the recorded pass rate and refuses to treat an unverified provider as good', () => {
  const proven = makeProvider('proven');
  const weak = makeProvider('weak');
  const unverified = makeProvider('unverified');
  const policy = { policyType: 'VerificationRate', minVerificationPassRate: 0.8 };
  const metadata = {
    [providerIdOf(proven)]: { verificationPassRate: 0.94 },
    [providerIdOf(weak)]: { verificationPassRate: 0.41 },
    [providerIdOf(unverified)]: { verificationPassRate: null },
  };
  const selected = selectProvider({
    resolution: choiceResolution([unverified, weak, proven]),
    policy,
    metadata,
  });
  assert.equal(selected.value.selectedProviderId, providerIdOf(proven));
  const reasons = new Map(selected.value.excluded.map((entry) => [entry.providerId, entry.reasonType]));
  assert.equal(reasons.get(providerIdOf(weak)), 'VerificationBelowThreshold');
  assert.equal(reasons.get(providerIdOf(unverified)), 'VerificationUnavailable');

  const noneVerified = selectProvider({
    resolution: choiceResolution([weak, unverified]),
    policy,
    metadata,
  });
  assert.equal(noneVerified.value.selectionStatusType, 'Pending');
  assert.equal(noneVerified.value.pendingReasonType, 'VerificationUnavailable');
});

test('DeterministicFirst prefers a deterministic provider and ranks missing metadata last', () => {
  const deterministic = makeProvider('deterministic');
  const variable = makeProvider('variable');
  const unknown = makeProvider('unknown');
  const metadata = {
    [providerIdOf(deterministic)]: { deterministic: true, budgetUnits: 99 },
    [providerIdOf(variable)]: { deterministic: false, budgetUnits: 1 },
  };
  const selected = selectProvider({
    resolution: choiceResolution([unknown, variable, deterministic]),
    policy: { policyType: 'DeterministicFirst' },
    metadata,
  });
  assert.equal(selected.value.selectedProviderId, providerIdOf(deterministic));
  assert.deepEqual(
    selected.value.ranking.map((entry) => entry.providerId),
    [providerIdOf(deterministic), providerIdOf(variable), providerIdOf(unknown)],
  );
  assert.equal(selected.value.ranking[0].deterministic, true);
  assert.equal(selected.value.ranking[2].deterministic, false);
});

test('PriorityWeight is driven by host-supplied weights, and a missing criterion excludes the candidate', () => {
  const deterministic = makeProvider('deterministic');
  const cheap = makeProvider('cheap');
  const metadata = {
    [providerIdOf(deterministic)]: { deterministic: true, budgetUnits: 9, verificationPassRate: 0.5, priorityWeight: 1 },
    [providerIdOf(cheap)]: { deterministic: false, budgetUnits: 1, verificationPassRate: 0.5, priorityWeight: 1 },
  };
  const qualityFirst = selectProvider({
    resolution: choiceResolution([cheap, deterministic]),
    policy: { policyType: 'PriorityWeight', weights: { deterministic: 1, cost: 1 } },
    metadata,
  });
  assert.equal(qualityFirst.value.selectedProviderId, providerIdOf(deterministic));
  assert.ok(qualityFirst.value.ranking[0].score > qualityFirst.value.ranking[1].score);

  const priceFirst = selectProvider({
    resolution: choiceResolution([cheap, deterministic]),
    policy: { policyType: 'PriorityWeight', weights: { cost: 1 } },
    metadata,
  });
  assert.equal(priceFirst.value.selectedProviderId, providerIdOf(cheap));

  const missing = selectProvider({
    resolution: choiceResolution([makeProvider('blank-a'), makeProvider('blank-b')]),
    policy: { policyType: 'PriorityWeight', weights: { cost: 1 } },
    metadata: {},
  });
  assert.equal(missing.value.selectionStatusType, 'Pending');
  assert.equal(missing.value.pendingReasonType, 'MetadataMissing');
});

test('the selection is independent of candidate order and metadata key order', () => {
  const first = makeProvider('first');
  const second = makeProvider('second');
  const third = makeProvider('third');
  const metadataEntries = [
    [providerIdOf(first), { deterministic: true, budgetUnits: 4 }],
    [providerIdOf(second), { deterministic: true, budgetUnits: 2 }],
    [providerIdOf(third), { deterministic: true, budgetUnits: 6 }],
  ];
  const orderings = [
    [[first, second, third], metadataEntries],
    [[third, first, second], [...metadataEntries].reverse()],
    [[second, third, first], [metadataEntries[1], metadataEntries[2], metadataEntries[0]]],
  ];
  const policy = { policyType: 'DeterministicFirst' };
  const decisions = orderings.map(([candidates, entries]) =>
    selectProvider({
      resolution: choiceResolution(candidates),
      policy,
      metadata: Object.fromEntries(entries),
    }),
  );
  for (const decision of decisions) {
    assert.equal(decision.value.selectionStatusType, 'Selected');
    assert.equal(decision.value.selectedProviderId, providerIdOf(second));
    assert.deepEqual(
      decision.value.ranking.map((entry) => entry.providerId),
      [providerIdOf(second), providerIdOf(first), providerIdOf(third)],
    );
  }
  const alias = selectProvider({
    resolution: choiceResolution([first, second, third]),
    selectionPolicy: policy,
    metadata: Object.fromEntries(metadataEntries),
  });
  assert.equal(alias.value.selectedProviderId, providerIdOf(second));
  assert.equal(alias.value.policyType, 'DeterministicFirst');
});

test('a runtime that reports a closed run blocks the dispatch before any work, and an unreachable runtime is refused', async () => {
  const runView = (statusType) => ({ statusType: 'Ok', value: { runId: 'run.c10', statusType, revision: 1, seq: 0, tasks: {}, remaining: {} } });
  const closed = makeHarness({ dispatcherOptions: { runtime: { inspect: async () => runView('Closed') } } });
  try {
    const refused = await closed.dispatcher.submit(baseDispatchRequest());
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'dispatch.runtime-not-open');
    assert.equal(closed.executor.state.calls.length, 0);
    assert.equal(closed.pool.summary().leaseCount, 0);
  } finally {
    closed.dispatcher.close();
  }

  const unreachable = makeHarness({
    dispatcherOptions: {
      runtime: {
        inspect: async () => {
          throw new Error('the run journal is offline');
        },
      },
    },
  });
  try {
    const refused = await unreachable.dispatcher.submit(baseDispatchRequest());
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'dispatch.runtime-unavailable');
  } finally {
    unreachable.dispatcher.close();
  }

  const open = makeHarness({ dispatcherOptions: { runtime: { inspect: async () => runView('Open') } } });
  try {
    const submitted = await open.dispatcher.submit(baseDispatchRequest());
    assert.equal(submitted.statusType, 'Ok', JSON.stringify(submitted.diagnostics ?? submitted));
    const record = await open.dispatcher.settle(submitted.value.dispatchId);
    assert.equal(record.stateType, 'Succeeded');
  } finally {
    open.dispatcher.close();
  }
});

test('the dispatcher consumes a real C04 registry resolution and runs the provider it selected', async () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const need = makeNeed(composeOperator);
  const resolved = resolveWithExplanations(catalog, need, [providerA, providerB]);
  assert.equal(resolved.resolution.statusType, 'Choice');
  assert.equal(resolved.resolution.candidates.length, 2);

  const gate = createPolicyGate({
    allowedProviders: [providerA, providerB],
    toolBindings: [{ toolId: 'blender', statusType: 'Verified' }],
    providerPermissions: {
      'offer.compose-a': ['ExecuteTool', 'ReadInput'],
      'offer.compose-b': ['ExecuteTool', 'ReadInput'],
    },
    allowedWritePaths: ['staging'],
  });
  const harness = makeHarness({
    gate,
    devices: [{ deviceId: 'cpu', capacity: { workerSlots: 2 } }],
  });
  const { dispatcher } = harness;
  const sceneArtifact = {
    type: computeRef(sceneType),
    storageType: 'Artifact',
    artifact: { content: sha256Utf8('c10:scene:c04'), bytes: 10, dependencies: [] },
  };
  const plan = {
    contracts: baseContracts(),
    plan: {
      budget: { budgetUnits: 10 },
      tasks: [
        {
          taskId: 'task.c04',
          need,
          inputs: { source: { sourceType: 'Value', value: sceneArtifact } },
          after: [],
          reads: [],
          requires: [],
          maxAttempts: 1,
          timeoutMs: 60000,
        },
      ],
    },
  };

  try {
    const submitted = await dispatcher.submit({
      ...baseDispatchRequest({
        plan,
        resource: { deviceId: 'cpu', reserved: { workerSlots: 1 }, priority: 1 },
        requiredTools: ['blender'],
        permissions: ['ExecuteTool', 'ReadInput'],
        requestedWritePaths: ['staging/c04.txt'],
      }),
      selection: {
        search: { catalog, need, allowed: [providerA, providerB] },
        selectionPolicy: { policyType: 'DeterministicFirst' },
        metadata: {
          [providerIdOf(providerA)]: { deterministic: false },
          [providerIdOf(providerB)]: { deterministic: true },
        },
      },
    });
    assert.equal(submitted.statusType, 'Ok', JSON.stringify(submitted.diagnostics ?? submitted));
    assert.equal(submitted.value.provider.offerId, 'offer.compose-b');
    const record = await dispatcher.settle(submitted.value.dispatchId);
    assert.equal(record.stateType, 'Succeeded');
    assert.equal(record.selectionDecision.selectedProviderId, providerIdOf(providerB));
    assert.equal(record.selectionDecision.ranking[0].providerId, providerIdOf(providerB));
    assert.equal(record.selectionDecision.registryDiagnostics.length, 0);
  } finally {
    dispatcher.close();
  }
});
