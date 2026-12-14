import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import {
  assembleContext,
  checkSentContext,
  createLocalTransport,
  createPlanValidator,
  createPendingReviewQueue,
} from '../../../host/inference/index.mjs';
import {
  baseAuthorization,
  basePlan,
  createWorld,
  digestOf,
  fixedClock,
  injectInspect,
  makeBinding,
  operatorRef,
  snapshotOf,
  startInferenceServer,
} from './fixtures.mjs';

const BUDGET = Object.freeze({ maxBytes: 400000 });

function scopeOf(snapshot) {
  return snapshot.contracts.map((contract) => ({ id: contract.operator.id, version: contract.operator.version }));
}

function assembleFor(snapshot) {
  return assembleContext(snapshot, { taskScope: scopeOf(snapshot), contextBudget: BUDGET });
}

test('a dynamically injected operator appears in the sent set and changes the digest', () => {
  const world = createWorld();
  const before = snapshotOf(world).snapshot;
  const beforeContext = assembleFor(before);

  injectInspect(world);
  const after = snapshotOf(world).snapshot;
  const afterContext = assembleFor(after);

  assert.notEqual(before.snapshotDigest, after.snapshotDigest);
  assert.equal(before.contracts.some((contract) => contract.operator.id === 'c22.inspect'), false);
  assert.equal(after.contracts.some((contract) => contract.operator.id === 'c22.inspect'), true);
  assert.equal(afterContext.sentContracts.some((entry) => entry.operator.id === 'c22.inspect'), true);
  assert.notEqual(beforeContext.sentContextDigest, afterContext.sentContextDigest);
  assert.equal(afterContext.sentContextDigest, canonicalDigest(afterContext.sentContext));

  const inspect = afterContext.sentContracts.find((entry) => entry.operator.id === 'c22.inspect');
  assert.equal(inspect.effectType, 'Observe');
  assert.equal(inspect.inputs.source.unit, 'meter');
  assert.equal(inspect.bindings[0].pluginId, 'plugin.beta');
});

test('two different providers can be connected through a compatible port', () => {
  const world = createWorld();
  injectInspect(world);
  const { snapshot } = snapshotOf(world);
  const context = assembleFor(snapshot);
  const plan = basePlan(world);
  plan.tasks[1] = {
    taskId: 'b-inspect',
    need: { operator: operatorRef(world, 'c22.inspect'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-compose', port: 'candidate' } },
    after: ['a-compose'],
    reads: ['resource.draft'],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
  const receipt = checkSentContext({
    rawCandidate: plan,
    context,
    authorization: baseAuthorization(),
    registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
  });
  assert.equal(receipt.validationStatusType, 'Approved', JSON.stringify(receipt.diagnostics));
  const pluginOf = (operatorId) =>
    context.sentContracts.find((entry) => entry.operator.id === operatorId).bindings[0].pluginId;
  assert.equal(pluginOf('c22.compose'), 'plugin.alpha');
  assert.equal(pluginOf('c22.inspect'), 'plugin.beta');
  assert.equal(receipt.toolExecutionCount, 0);
});

test('an incompatible cross-provider edge is refused, and an authorised conversion makes it legal', () => {
  const world = createWorld();
  const { snapshot } = snapshotOf(world);
  const context = assembleFor(snapshot);
  const registered = snapshot.contracts.map((contract) => ({ ...contract.operator }));

  const direct = basePlan(world);
  direct.tasks[1] = {
    taskId: 'b-finish',
    need: { operator: operatorRef(world, 'c22.finish'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-compose', port: 'candidate' } },
    after: ['a-compose'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
  const refused = checkSentContext({
    rawCandidate: direct,
    context,
    authorization: baseAuthorization(),
    registeredOperators: registered,
  });
  const diagnostic = refused.diagnostics.find((entry) => entry.code === 'IncompatiblePortWithoutConversion');
  assert.ok(diagnostic, JSON.stringify(refused.diagnostics));
  const pluginOf = (operatorId) =>
    context.sentContracts.find((entry) => entry.operator.id === operatorId).bindings[0].pluginId;
  assert.equal(pluginOf('c22.compose'), 'plugin.alpha');
  assert.equal(pluginOf('c22.finish'), 'plugin.beta');

  const bridged = basePlan(world);
  bridged.tasks.splice(1, 0, {
    taskId: 'a-convert',
    need: { operator: operatorRef(world, 'c22.convert-m-to-cm'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-compose', port: 'candidate' } },
    after: ['a-compose'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  });
  bridged.tasks[2] = {
    taskId: 'b-finish',
    need: { operator: operatorRef(world, 'c22.finish'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-convert', port: 'candidate' } },
    after: ['a-convert'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
  const approved = checkSentContext({
    rawCandidate: bridged,
    context,
    authorization: baseAuthorization(),
    registeredOperators: registered,
  });
  assert.equal(approved.validationStatusType, 'Approved', JSON.stringify(approved.diagnostics));
});

test('a whole loopback inference round ends in PendingHostReview with zero tool executions', async () => {
  const world = createWorld();
  const plan = basePlan(world);
  const server = await startInferenceServer(({ sendJson }) => {
    sendJson({
      serviceVersion: '1.2.0',
      modelVersion: 'model.local.1',
      modelDigest: digestOf('model.local.1'),
      candidate: plan,
      usage: { promptTokens: 128, completionTokens: 64, durationMs: 11 },
    });
  });

  try {
    const { snapshot } = snapshotOf(world);
    const context = assembleFor(snapshot);
    const binding = makeBinding(server.port);
    const transport = createLocalTransport({
      endpoint: `http://127.0.0.1:${server.port}/infer`,
      allowedPorts: [server.port],
      serviceBinding: binding,
      clock: fixedClock(),
    });

    const answer = await transport.request(context.sentContext, { timeoutMs: 2000 });
    assert.equal(answer.responseStatusType, 'Ok');
    assert.deepEqual(answer.rawCandidate, plan);
    assert.equal(answer.toolExecutionCount, 0);

    const queue = createPendingReviewQueue({ clock: fixedClock() });
    const validator = createPlanValidator({ queue, clock: fixedClock() });
    const receipt = validator.validate({
      rawCandidate: answer.rawCandidate,
      context,
      authorization: baseAuthorization(),
      registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
      sentSnapshot: snapshot,
      liveSnapshot: snapshot,
      usage: answer.usage,
      versionReceipt: answer.versionReceipt,
    });

    assert.equal(receipt.validationStatusType, 'Approved', JSON.stringify(receipt.diagnostics));
    assert.equal(receipt.toolExecutionCount, 0);
    assert.equal(receipt.stages.length, 2);
    assert.deepEqual(
      receipt.stages.map((stage) => stage.stageType),
      ['SentContextCheck', 'LiveAuthorityRecheck'],
    );
    assert.equal(queue.size(), 1);

    const entry = receipt.pendingReview;
    assert.equal(entry.statusType, 'PendingHostReview');
    assert.equal(entry.reviewId, 'pending-review-1');
    assert.equal(entry.queuedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(entry.executionStatusType, 'NotExecuted');
    assert.equal(entry.toolExecutionCount, 0);
    assert.equal(entry.snapshotDigest, snapshot.snapshotDigest);
    assert.equal(entry.sentSnapshotDigest, snapshot.snapshotDigest);
    assert.equal(entry.sentContextDigest, context.sentContextDigest);
    assert.deepEqual(entry.usage, answer.usage);
    assert.deepEqual(entry.versionReceipt, answer.versionReceipt);
    assert.deepEqual(entry.validationStages, ['SentContextCheck', 'LiveAuthorityRecheck']);
    assert.deepEqual(entry.grantedWriteRoots, ['staging']);
    assert.deepEqual(entry.plan, plan);
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(entry.plan), true);

    // The queue only ever holds a candidate; there is no execution surface to
    // reach from it.
    assert.deepEqual(queue.list().map((record) => record.reviewId), ['pending-review-1']);
    assert.equal(queue.describe().toolExecutionCount, 0);
    assert.equal(Object.isFrozen(queue.list()), true);
    assert.equal(queue.get('pending-review-1'), entry);
    assert.equal(queue.get('pending-review-2'), null);
    for (const forbidden of ['execute', 'run', 'dispatch']) {
      assert.equal(typeof validator[forbidden], 'undefined', forbidden);
    }
    const description = validator.describe();
    assert.equal(description.toolExecutionCount, 0);
    assert.equal(description.validatorType, 'TwoStagePlanValidator');
  } finally {
    await server.close();
  }
});
