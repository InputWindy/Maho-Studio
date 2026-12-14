import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { createCapabilitySnapshot, resolve } from '../../../src/registry/index.mjs';
import {
  assertOk, assertRejected, commandOf, decisionFor, drive, grantFor, makeManifest,
  makeOperator, makeProvider, makeType, openFixture, outputBinding, planOf, port,
  taskOf, valueBinding,
} from '../../work-orders/C07/fixtures.mjs';

const text = makeType('library.text', { shapeType: 'Text' });
const extract = makeOperator('library.accession', 'Compute', { source: port(text) }, { result: port(text) });
const format = makeOperator('library.index', 'Compute', { source: port(text) }, { result: port(text) });
const contracts = { types: [text], operators: [extract, format] };
const inline = (value) => ({ type: computeRef(text), storageType: 'Inline', value });
const source = 'donation 2025, accession ML-0174, shelf 81';
const input = valueBinding(inline(source));
const task = taskOf({ taskId: 'extract', operator: extract, inputs: { source: input } });
const plan = planOf([task]);
const produced = (value) => ({ statusType: 'Produced', outputs: { result: inline(value) }, diagnostics: [] });

function implementation(offerId, operator, version, repeatabilityType = 'Deterministic') {
  const manifest = {
    ...makeManifest('library.' + offerId, [{
      offerId, operator: computeRef(operator), features: [], repeatabilityType, commitType: 'None',
    }]),
    version,
  };
  const provider = makeProvider(manifest, offerId, { packageSalt: version });
  return { manifest, provider };
}

const model = implementation('predict', extract, '1.0.0', 'Variable');
const parser = implementation('parse', extract, '1.0.0');
const upgraded = implementation('parse', extract, '2.0.0');
const indexer = implementation('index', format, '1.0.0');

function catalog(...entries) {
  return {
    contracts,
    manifests: entries.map((item) => item.manifest),
    providers: entries.map((item) => item.provider),
  };
}

async function setup(t, ...entries) {
  const host = await openFixture(t, { catalog: catalog(...entries), label: 'library' });
  t.after(() => host.evidence.close());
  host.executors.setBehaviour('parse', ({ invocation }) => {
    const match = /\b[A-Z]{2}-[0-9]{4}\b/.exec(invocation.inputs.source.value);
    return produced(match?.[0] ?? '');
  });
  host.executors.setBehaviour('index', ({ invocation }) => produced('index/' + invocation.inputs.source.value));
  return host;
}

async function command(runtime, runId, id) {
  return commandOf(runId, id, assertOk(await runtime.inspect(runId)).seq);
}

async function authorize(runtime, runId, grantId) {
  const grant = grantFor(assertOk(await runtime.grantRequest(runId, task.taskId)), { grantId });
  assertOk(await runtime.bind(await command(runtime, runId, 'bind.' + grantId), grant));
  return grant;
}

test('A03 A04 A05 | replace an injected model with a parser under the same accession contract', async (t) => {
  const { runtime, policy, executors, evidence } = await setup(t, model, parser);
  const both = catalog(model, parser);
  assert.equal(resolve(both, task.need, both.providers).statusType, 'Choice');
  // A model interface fixture with a recorded response, no inference service.
  const predict = t.mock.fn(async () => 'ML-0174');
  executors.setBehaviour('predict', async ({ invocation }) => produced(await predict(invocation.inputs.source.value)));
  const initial = canonicalDigest(plan);
  const receipts = [];
  for (const { provider } of [model, parser]) {
    runtime.setCatalog({ catalog: both, allowedProviders: [provider] });
    const { runId } = assertOk(await runtime.open('open.' + provider.offerId, plan, policy.digest));
    const view = await drive(runtime, runId);
    assert.equal(view.tasks.extract, 'Succeeded');
    const { invocation } = executors.lastRequest(provider.offerId);
    const receipt = assertOk(await evidence.receipt(invocation.attempt));
    assert.deepEqual(receipt.provider, provider);
    assert.deepEqual(receipt.inputs.source, input.value);
    assert.deepEqual(receipt.result.outputs.result, inline('ML-0174'));
    receipts.push(receipt);
  }
  assert.equal(canonicalDigest(plan), initial);
  assert.deepEqual(receipts[0].operator, receipts[1].operator);
  assert.notEqual(receipts[0].digest, receipts[1].digest);
  assert.equal(predict.mock.callCount(), 1);
  assert.deepEqual(predict.mock.calls[0].arguments, [source]);
});

test('A06 | retiring one binding blocks only its consumers and resume does not replay independent work', async (t) => {
  const { runtime, executors, policy } = await setup(t, parser, indexer);
  const full = catalog(parser, indexer);
  const partial = { ...full, providers: [indexer.provider] };
  const downstream = taskOf({
    taskId: 'consumer', operator: format, inputs: { source: outputBinding('extract', 'result') },
  });
  const independent = taskOf({ taskId: 'other', operator: format, inputs: { source: input } });
  const { runId } = assertOk(await runtime.open('open.graph', planOf([task, downstream, independent]), policy.digest));
  runtime.setCatalog({ catalog: partial, allowedProviders: full.providers });
  const view = await drive(runtime, runId);
  assert.deepEqual(view.tasks, { extract: 'Suspended', consumer: 'Pending', other: 'Succeeded' });
  const blocked = assertOk(await runtime.inspectGap(runId, 'extract'));
  assert.equal(blocked.gap.gapType, 'CapabilityMissing');
  assert.deepEqual(blocked.gap.need, task.need);
  assert.deepEqual(blocked.attempts, []);
  assert.equal(executors.count('parse'), 0);
  assertRejected(await runtime.resume(await command(runtime, runId, 'early'), 'extract'), 'runtime.gap-not-cleared');

  runtime.setCatalog({ catalog: full });
  await authorize(runtime, runId, 'restored');
  assertOk(await runtime.resume(await command(runtime, runId, 'resume'), 'extract'));
  const done = await drive(runtime, runId, { commandPrefix: 'after' });
  assert.deepEqual(done.tasks, { extract: 'Succeeded', consumer: 'Succeeded', other: 'Succeeded' });
  assert.equal(executors.count('parse'), 1);
  assert.deepEqual(executors.requests('index').map(({ invocation }) => invocation.inputs.source.value), [source, 'ML-0174']);
});

test('A06 | a stale allow-list and an exact pin cannot republish a withdrawn binding', () => {
  const empty = { ...catalog(parser), providers: [] };
  const allowed = [parser.provider];
  assert.equal(resolve(empty, task.need, allowed).statusType, 'Missing');
  assert.equal(resolve(empty, { ...task.need, pin: parser.provider }, allowed).statusType, 'Missing');
  const snapshot = createCapabilitySnapshot(empty, { allowed });
  assert.deepEqual(snapshot, createCapabilitySnapshot(empty, { allowed: [] }));
  const host = createCapabilitySnapshot(empty, { allowed, viewType: 'Host' });
  assert.equal(host.scope.excluded, 1);
  assert.equal(host.exclusions.length, 1);
});

test('A07 | upgrade, downgrade and uninstall preserve receipts and event chains after restart', async (t) => {
  const host = await setup(t, parser);
  const { runtime, policy, executors, evidence } = host;
  const history = [];
  for (const version of [parser, upgraded, parser]) {
    runtime.setCatalog({ catalog: catalog(version) });
    const { runId } = assertOk(await runtime.open('open.version.' + history.length, plan, policy.digest));
    assert.equal((await drive(runtime, runId)).tasks.extract, 'Succeeded');
    const { attempt } = executors.lastRequest('parse').invocation;
    const receipt = assertOk(await evidence.receipt(attempt));
    assert.deepEqual(receipt.provider, version.provider);
    history.push({ runId, receipt, events: assertOk(await evidence.eventChain(runId)) });
  }
  assert.notEqual(history[0].receipt.digest, history[1].receipt.digest);
  assert.equal(history[0].receipt.digest, history[2].receipt.digest);
  await evidence.close();
  const reopened = await host.assemble({ catalog: catalog() });
  t.after(() => reopened.evidence.close());
  const recovered = await reopened.runtime.recoverFromStore();
  assert.deepEqual(recovered.sort(), history.map(({ runId }) => runId).sort());
  for (const { runId, receipt, events } of history) {
    assert.deepEqual(assertOk(await reopened.evidence.receipt(receipt.attempt)), receipt);
    assert.deepEqual(assertOk(await reopened.evidence.eventChain(runId)), events);
    assert.equal(assertOk(await reopened.runtime.inspect(runId)).tasks.extract, 'Succeeded');
  }
  assert.equal(executors.count('parse'), 3);
});

test('A09 | changing the provider after bind needs a new grant before dispatch', async (t) => {
  const { runtime, policy, executors } = await setup(t, model);
  const { runId } = assertOk(await runtime.open('open.change', plan, policy.digest));
  const old = await authorize(runtime, runId, 'model');
  runtime.setCatalog({ catalog: catalog(parser) });
  const parked = assertOk(await runtime.runUntilQuiescent(runId)).view;
  assert.equal(executors.count('parse'), 0);
  assert.equal(executors.count('predict'), 0);
  assert.equal(parked.remaining.attempts, plan.budget.attempts);
  assert.equal(assertOk(await runtime.inspectGap(runId, 'extract')).gap.gapType, 'AuthorizationMissing');
  assertRejected(await runtime.resume(await command(runtime, runId, 'stale'), 'extract'), 'runtime.gap-not-cleared');
  const next = await authorize(runtime, runId, 'parser');
  assert.notEqual(next.subject, old.subject);
  assertOk(await runtime.resume(await command(runtime, runId, 'resume'), 'extract'));
  assert.equal(assertOk(await runtime.runUntilQuiescent(runId)).view.tasks.extract, 'Succeeded');
  assert.equal(executors.lastRequest('parse').invocation.grantId, next.grantId);
});

test('A09 | grant identity and revocation survive restart, even before the first attempt', async (t) => {
  const host = await setup(t, parser);
  const { runtime, policy, executors } = host;
  const { runId } = assertOk(await runtime.open('open.revoke', plan, policy.digest));
  const grant = await authorize(runtime, runId, 'initial');
  const changed = { ...grant, issuerId: 'another.issuer' };
  assertRejected(await runtime.bind(await command(runtime, runId, 'replace'), changed), 'runtime.grant-scope');
  assertOk(await runtime.revoke(await command(runtime, runId, 'revoke'), grant.grantId));
  await host.evidence.close();
  const next = await host.assemble();
  t.after(() => next.evidence.close());
  assertRejected(await next.runtime.bind(await command(next.runtime, runId, 'again'), grant), 'runtime.grant-revoked');
  assertRejected(await next.runtime.resume(await command(next.runtime, runId, 'resume'), 'extract'), 'runtime.gap-not-cleared');
  assert.equal(executors.count('parse'), 0);
});

test('A09 | independent approval does not grant execution and a replacement approval invalidates the old grant', async (t) => {
  const { runtime, policy, executors } = await setup(t, parser);
  const gated = planOf([{ ...task, requires: ['approval'] }]);
  const { runId } = assertOk(await runtime.open('open.gate', gated, policy.digest));
  const review = assertOk(await runtime.review(runId, task.taskId, 'approval'));
  const self = decisionFor(review, { reviewerId: 'host.c07' });
  assertRejected(await runtime.decide(await command(runtime, runId, 'self'), self), 'runtime.decision-self-review');
  const first = decisionFor(review, { decisionId: 'first' });
  assertOk(await runtime.decide(await command(runtime, runId, 'approve'), first));
  const request = assertOk(await runtime.grantRequest(runId, task.taskId));
  const wrong = grantFor(request, { permissions: ['publish'] });
  assertRejected(await runtime.bind(await command(runtime, runId, 'wrong'), wrong), 'runtime.grant-permission');
  await authorize(runtime, runId, 'original');
  const second = decisionFor(review, { decisionId: 'second', replaces: first.decisionId });
  assertOk(await runtime.decide(await command(runtime, runId, 'reapprove'), second));
  const parked = assertOk(await runtime.runUntilQuiescent(runId)).view;
  assert.equal(parked.tasks.extract, 'Suspended');
  assert.equal(executors.count('parse'), 0);
  assert.equal(assertOk(await runtime.inspectGap(runId, 'extract')).gap.gapType, 'AuthorizationMissing');
});
