import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleContext,
  checkSentContext,
  createPendingReviewQueue,
  createPlanValidator,
  recheckLiveAuthority,
} from '../../../host/inference/index.mjs';
import {
  baseAuthorization,
  basePlan,
  createWorld,
  digestOf,
  fixedClock,
  injectInspect,
  injectSecondProvider,
  rewriteOperator,
  snapshotOf,
} from './fixtures.mjs';

const BUDGET = Object.freeze({ maxBytes: 400000 });
const USAGE = Object.freeze({
  usageType: 'Measured',
  promptTokens: 11,
  completionTokens: 22,
  totalTokens: 33,
  durationMs: 3,
  serviceDurationMs: 2,
  missingFields: [],
});
const VERSION_RECEIPT = Object.freeze({
  bindingId: 'service.local.inference',
  bindingDigest: digestOf('binding'),
  serviceVersion: '1.2.0',
  modelVersion: 'model.local.1',
  modelDigest: digestOf('model.local.1'),
});

function stageOneFor(world) {
  const { snapshot } = snapshotOf(world);
  const context = assembleContext(snapshot, {
    taskScope: snapshot.contracts.map((contract) => ({
      id: contract.operator.id,
      version: contract.operator.version,
    })),
    contextBudget: BUDGET,
  });
  const stageOne = checkSentContext({
    rawCandidate: basePlan(world),
    context,
    authorization: baseAuthorization(),
    registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
  });
  assert.equal(stageOne.validationStatusType, 'Approved', JSON.stringify(stageOne.diagnostics));
  return { snapshot, context, stageOne };
}

function recheck(world, options = {}) {
  const prepared = options.prepared ?? stageOneFor(world);
  const stageTwo = recheckLiveAuthority({
    stageOne: prepared.stageOne,
    sentSnapshot: options.sentSnapshot ?? prepared.snapshot,
    liveSnapshot: options.liveSnapshot ?? prepared.snapshot,
    sentAuthorization: options.sentAuthorization ?? baseAuthorization(),
    liveAuthorization: options.liveAuthorization ?? baseAuthorization(),
  });
  return { ...prepared, stageTwo };
}

test('an unchanged snapshot and an unchanged authorisation pass stage two', () => {
  const world = createWorld();
  const { stageTwo, snapshot } = recheck(world);
  assert.equal(stageTwo.validationStatusType, 'Approved', JSON.stringify(stageTwo.diagnostics));
  assert.deepEqual(stageTwo.diagnostics, []);
  assert.equal(stageTwo.stageType, 'LiveAuthorityRecheck');
  assert.equal(stageTwo.snapshotDigest, snapshot.snapshotDigest);
  assert.equal(stageTwo.toolExecutionCount, 0);
  assert.deepEqual(stageTwo.changedSections, []);
});

test('a capability revoked during the inference call is reported as AuthorizationRevokedDuringInference', () => {
  const world = createWorld();
  const live = snapshotOf(world, {
    allowed: ['offer.publish-a', 'offer.observe-a', 'offer.finish-b', 'offer.mesh-b', 'offer.convert-m-cm', 'offer.convert-cm-m', 'offer.rogue-shift'],
  }).snapshot;
  const { stageTwo } = recheck(world, { liveSnapshot: live });
  assert.equal(stageTwo.validationStatusType, 'Rejected');
  const diagnostic = stageTwo.diagnostics.find((entry) => entry.code === 'AuthorizationRevokedDuringInference');
  assert.ok(diagnostic, JSON.stringify(stageTwo.diagnostics));
  assert.equal(diagnostic.stageType, 'LiveAuthorityRecheck');
  assert.equal(diagnostic.detail.reasonType, 'OperatorRevoked');
  assert.equal(diagnostic.taskId, 'a-compose');
});

test('a replaced binding is reported as BindingUpgradedDuringInference, never silently rebound', () => {
  const world = createWorld();
  const prepared = stageOneFor(world);
  world.packageSalt = 'two';
  const live = snapshotOf(world).snapshot;
  const { stageTwo } = recheck(world, { prepared, liveSnapshot: live });
  assert.equal(stageTwo.validationStatusType, 'Rejected');
  const diagnostic = stageTwo.diagnostics.find((entry) => entry.code === 'BindingUpgradedDuringInference');
  assert.ok(diagnostic, JSON.stringify(stageTwo.diagnostics));
  assert.equal(diagnostic.detail.reasonType, 'BindingReplaced');
  assert.equal(diagnostic.taskId, 'a-compose');
});

test('a contract that changed under the same key is BindingUpgradedDuringInference', () => {
  const world = createWorld();
  const prepared = stageOneFor(world);
  rewriteOperator(world, 'c22.compose', 'operator-semantics:c22.compose:rewritten');
  const live = snapshotOf(world).snapshot;
  const { stageTwo } = recheck(world, { prepared, liveSnapshot: live });
  const diagnostic = stageTwo.diagnostics.find(
    (entry) => entry.code === 'BindingUpgradedDuringInference' && entry.detail.reasonType === 'ContractChanged',
  );
  assert.ok(diagnostic, JSON.stringify(stageTwo.diagnostics));
});

test('a binding set that grew during the inference call invalidates the context', () => {
  const world = createWorld();
  const prepared = stageOneFor(world);
  injectSecondProvider(world, 'c22.compose', 'plugin.gamma', 'offer.compose-c');
  const live = snapshotOf(world).snapshot;
  const { stageTwo } = recheck(world, { prepared, liveSnapshot: live });
  const diagnostic = stageTwo.diagnostics.find(
    (entry) => entry.code === 'BindingUpgradedDuringInference' && entry.detail.reasonType === 'BindingSetExpanded',
  );
  assert.ok(diagnostic, JSON.stringify(stageTwo.diagnostics));
});

test('a permission, a publish target, a write root or an effect ceiling withdrawn during the call is a revocation', () => {
  const world = createWorld();
  const permission = recheck(world, { liveAuthorization: baseAuthorization({ permissions: ['ReadInput'] }) });
  assert.equal(
    permission.stageTwo.diagnostics.find((entry) => entry.detail.reasonType === 'PermissionRevoked').code,
    'AuthorizationRevokedDuringInference',
  );

  const target = recheck(world, { liveAuthorization: baseAuthorization({ publishTargets: [] }) });
  assert.equal(
    target.stageTwo.diagnostics.find((entry) => entry.detail.reasonType === 'PublishTargetRevoked').code,
    'AuthorizationRevokedDuringInference',
  );

  const root = recheck(world, { liveAuthorization: baseAuthorization({ writeSetRoots: [] }) });
  assert.equal(
    root.stageTwo.diagnostics.find((entry) => entry.detail.reasonType === 'WriteSetRevoked').code,
    'AuthorizationRevokedDuringInference',
  );

  const ceiling = recheck(world, { liveAuthorization: baseAuthorization({ maxEffectType: 'Compute' }) });
  assert.equal(
    ceiling.stageTwo.diagnostics.find((entry) => entry.detail.reasonType === 'EffectCeilingLowered').code,
    'AuthorizationRevokedDuringInference',
  );
});

test('stage two refuses to run on a candidate that failed stage one', () => {
  const world = createWorld();
  const { snapshot, context } = stageOneFor(world);
  const plan = basePlan(world);
  plan.tasks[0].need.operator = { id: 'c22.ghost', version: '1.0.0', digest: digestOf('ghost') };
  const rejected = checkSentContext({
    rawCandidate: plan,
    context,
    authorization: baseAuthorization(),
    registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
  });
  const stageTwo = recheckLiveAuthority({
    stageOne: rejected,
    sentSnapshot: snapshot,
    liveSnapshot: snapshot,
    sentAuthorization: baseAuthorization(),
    liveAuthorization: baseAuthorization(),
  });
  assert.equal(stageTwo.validationStatusType, 'Rejected');
  const diagnostic = stageTwo.diagnostics.find((entry) => entry.code === 'ValidationStageInvalid');
  assert.equal(diagnostic.detail.reasonType, 'StageOneNotApproved');
});

test('stage two refuses a snapshot that is not the one stage one validated against', () => {
  const world = createWorld();
  const prepared = stageOneFor(world);
  injectInspect(world);
  const other = snapshotOf(world).snapshot;
  const { stageTwo } = recheck(world, { prepared, sentSnapshot: other, liveSnapshot: other });
  const diagnostic = stageTwo.diagnostics.find((entry) => entry.code === 'ValidationStageInvalid');
  assert.ok(diagnostic, JSON.stringify(stageTwo.diagnostics));
  assert.equal(diagnostic.detail.reasonType, 'SentSnapshotMismatch');
});

test('stage two refuses a live snapshot that cannot be trusted', () => {
  const world = createWorld();
  const { snapshot } = stageOneFor(world);
  const broken = structuredClone(snapshot);
  broken.bindings[0].packageDigest = digestOf('tampered');
  const { stageTwo } = recheck(world, { sentSnapshot: snapshot, liveSnapshot: broken });
  const diagnostic = stageTwo.diagnostics.find((entry) => entry.code === 'ValidationStageInvalid');
  assert.equal(diagnostic.detail.reasonType, 'LiveSnapshotInvalid');
});

test('a live revocation after the answer never reaches the queue', () => {
  const world = createWorld();
  const { snapshot, context } = stageOneFor(world);
  const queue = createPendingReviewQueue({ clock: fixedClock() });
  const validator = createPlanValidator({ queue, clock: fixedClock() });
  const live = snapshotOf(world, { allowed: ['offer.publish-a'] }).snapshot;
  const receipt = validator.validate({
    rawCandidate: basePlan(world),
    context,
    authorization: baseAuthorization(),
    registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
    sentSnapshot: snapshot,
    liveSnapshot: live,
    usage: USAGE,
    versionReceipt: VERSION_RECEIPT,
  });
  assert.equal(receipt.validationStatusType, 'Rejected');
  assert.equal(receipt.pendingReview, null);
  assert.equal(receipt.stages.length, 2);
  assert.equal(receipt.stages[1].stageType, 'LiveAuthorityRecheck');
  assert.equal(receipt.toolExecutionCount, 0);
  assert.equal(queue.size(), 0);
});

test('a passing candidate without a usage record or a version receipt is not queued', () => {
  const world = createWorld();
  const { snapshot, context } = stageOneFor(world);
  const validator = createPlanValidator({ queue: createPendingReviewQueue({ clock: fixedClock() }), clock: fixedClock() });
  for (const missing of ['usage', 'versionReceipt']) {
    const input = {
      rawCandidate: basePlan(world),
      context,
      authorization: baseAuthorization(),
      registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
      sentSnapshot: snapshot,
      liveSnapshot: snapshot,
      usage: USAGE,
      versionReceipt: VERSION_RECEIPT,
    };
    delete input[missing];
    const receipt = validator.validate(input);
    assert.equal(receipt.validationStatusType, 'Rejected', missing);
    assert.equal(receipt.pendingReview, null);
    const diagnostic = receipt.diagnostics.find((entry) => entry.code === 'ValidationStageInvalid');
    assert.equal(diagnostic.detail.reasonType, 'ReceiptMissing');
  }
  assert.equal(validator.queue.size(), 0);
});

test('the queue is append-only and the validator exposes no execution surface', () => {
  const world = createWorld();
  const { snapshot, context } = stageOneFor(world);
  const queue = createPendingReviewQueue({ clock: fixedClock() });
  const validator = createPlanValidator({ queue, clock: fixedClock() });
  const base = {
    context,
    authorization: baseAuthorization(),
    registeredOperators: snapshot.contracts.map((contract) => ({ ...contract.operator })),
    sentSnapshot: snapshot,
    liveSnapshot: snapshot,
    usage: USAGE,
    versionReceipt: VERSION_RECEIPT,
  };
  const first = validator.validate({ ...base, rawCandidate: basePlan(world) });
  const second = validator.validate({ ...base, rawCandidate: basePlan(world) });
  assert.equal(first.validationStatusType, 'Approved');
  assert.equal(second.validationStatusType, 'Approved');
  assert.deepEqual(
    queue.list().map((entry) => entry.reviewId),
    ['pending-review-1', 'pending-review-2'],
  );
  for (const entry of queue.list()) {
    assert.equal(entry.statusType, 'PendingHostReview');
    assert.equal(entry.toolExecutionCount, 0);
    assert.equal(Object.isFrozen(entry), true);
    assert.throws(() => {
      entry.statusType = 'Dispatched';
    }, TypeError);
  }
  assert.equal(typeof validator.execute, 'undefined');
  assert.equal(typeof validator.dispatch, 'undefined');
  assert.equal(validator.describe().toolExecutionCount, 0);
});
