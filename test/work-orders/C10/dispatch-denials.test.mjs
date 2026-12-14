// C10 - negative cases: unknown tools, unauthorised egress, write-set escalation
// and a malformed plan.
//
// Every refusal is checked twice: the code the host reports, and the fact that
// nothing downstream ran - no lease was taken, no executor was called and no
// dispatch record was created. A refusal that still leaked work would be worse
// than no refusal at all.

import assert from 'node:assert/strict';
import test from 'node:test';

import { baseDispatchRequest, makeHarness, makeProvider } from './fixtures.mjs';
import { makeBrokenPlan, makeGate, makePlan, missingResolution } from './fixtures.mjs';

function assertNothingRan(harness, dispatcher) {
  assert.equal(harness.executor.state.calls.length, 0, 'the executor ran despite the refusal');
  assert.equal(harness.pool.summary().leaseCount, 0, 'a lease was taken despite the refusal');
  assert.equal(dispatcher.summary().dispatchCount, 0, 'a dispatch record was created despite the refusal');
}

test('a tool the host never bound is refused with UnknownToolBinding', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(baseDispatchRequest({ requiredTools: ['unbound-plugin'] }));
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'UnknownToolBinding');
    assert.match(refused.diagnostics[0].message, /unbound-plugin/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a bound but unverified tool is refused with UnverifiedToolBinding', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(baseDispatchRequest({ requiredTools: ['stale-probe'] }));
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'UnverifiedToolBinding');
    assert.match(refused.diagnostics[0].message, /Unverified/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a LocalOnly task is never dispatched to a provider that requires external egress', async () => {
  const provider = makeProvider('alpha');
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dataEgressType: 'LocalOnly',
        providerEgressType: 'External',
        assets: [
          { assetId: 'asset.mountain', dataEgressType: 'LocalOnly' },
          { assetId: 'asset.style', dataEgressType: 'AuthorizedExternal' },
        ],
      }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'UnauthorizedDataEgress');
    assert.match(refused.diagnostics[0].message, /nothing is uploaded/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('an explicitly authorised external dispatch is allowed, so the refusal is about the classification', async () => {
  const provider = makeProvider('alpha');
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const allowed = await dispatcher.submit(
      baseDispatchRequest({
        provider,
        dataEgressType: 'AuthorizedExternal',
        providerEgressType: 'External',
        assets: [{ assetId: 'asset.style', dataEgressType: 'AuthorizedExternal' }],
      }),
    );
    assert.equal(allowed.statusType, 'Ok', JSON.stringify(allowed.diagnostics ?? allowed));
    const record = await dispatcher.settle(allowed.value.dispatchId);
    assert.equal(record.stateType, 'Succeeded');
    assert.equal(record.policyDecision.dataEgressType, 'AuthorizedExternal');
    assert.equal(record.policyDecision.providerEgressType, 'External');
  } finally {
    dispatcher.close();
  }
});

test('a write outside the granted set is refused with WriteSetEscalation and the granted set is reported', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({ requestedWritePaths: ['staging/inside.txt', 'engine/build.tmp'] }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'WriteSetEscalation');
    assert.match(refused.diagnostics[0].message, /engine\/build\.tmp/);
    assert.match(refused.diagnostics[0].message, /never widened/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a path that tries to climb out of the write set is a malformed request, not a path inside it', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(baseDispatchRequest({ requestedWritePaths: ['staging/../../escape.txt'] }));
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'policy.request-invalid');
    assert.match(refused.diagnostics[0].message, /"\.\." segment/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a malformed candidate graph is refused before provider selection', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({ plan: makeBrokenPlan(), resolution: missingResolution() }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'InvalidTaskGraph');
    assert.match(refused.diagnostics[0].message, /c10\.missing/);
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a contract set the core cannot even index is reported as an invalid graph, not as a crash', async () => {
  const harness = makeHarness();
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(
      baseDispatchRequest({ plan: { contracts: {}, plan: makePlan().plan } }),
    );
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'InvalidTaskGraph');
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});

test('a provider outside the host allow-list is refused with ProviderNotAuthorized', async () => {
  const outsider = makeProvider('outsider');
  const allowed = makeProvider('alpha');
  const harness = makeHarness({
    gate: makeGate({ providers: [allowed], permissions: { 'offer.alpha': ['ExecuteTool', 'ReadInput'] } }),
  });
  const { dispatcher } = harness;
  try {
    const refused = await dispatcher.submit(baseDispatchRequest({ provider: outsider }));
    assert.equal(refused.statusType, 'Rejected');
    assert.equal(refused.diagnostics[0].code, 'ProviderNotAuthorized');
    assertNothingRan(harness, dispatcher);
  } finally {
    dispatcher.close();
  }
});
