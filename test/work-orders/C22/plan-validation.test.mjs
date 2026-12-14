import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkSentContext,
  createPlanValidator,
} from '../../../host/inference/index.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import {
  baseAuthorization,
  basePlan,
  createWorld,
  digestOf,
  operatorRef,
  snapshotOf,
} from './fixtures.mjs';
import { assembleContext } from '../../../host/inference/index.mjs';

const BUDGET = Object.freeze({ maxBytes: 200000 });

function setup(world = createWorld()) {
  const { snapshot } = snapshotOf(world);
  const scope = snapshot.contracts.map((contract) => ({
    id: contract.operator.id,
    version: contract.operator.version,
  }));
  const context = assembleContext(snapshot, { taskScope: scope, contextBudget: BUDGET });
  const registeredOperators = snapshot.contracts.map((contract) => ({ ...contract.operator }));
  return { world, snapshot, context, registeredOperators };
}

function check(world, plan, options = {}) {
  const { snapshot, context, registeredOperators } = setup(world);
  return checkSentContext({
    rawCandidate: plan,
    context: options.context ?? context,
    authorization: options.authorization ?? baseAuthorization(),
    registeredOperators: options.registeredOperators ?? registeredOperators,
  });
}

function codesOf(receipt) {
  return receipt.diagnostics.map((diagnostic) => diagnostic.code);
}

function find(receipt, code) {
  const found = receipt.diagnostics.find((diagnostic) => diagnostic.code === code);
  assert.ok(found, `expected ${code}, got ${codesOf(receipt).join(', ')}`);
  return found;
}

function finishTask(world) {
  return {
    taskId: 'b-finish',
    need: { operator: operatorRef(world, 'c22.finish'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-compose', port: 'candidate' } },
    after: ['a-compose'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
}

function planWithFinish(world) {
  const plan = basePlan(world);
  plan.tasks[1] = finishTask(world);
  return plan;
}

function planBridgedThrough(world, operatorId) {
  const plan = planWithFinish(world);
  plan.tasks.splice(1, 0, {
    taskId: 'a-convert',
    need: { operator: operatorRef(world, operatorId), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-compose', port: 'candidate' } },
    after: ['a-compose'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  });
  plan.tasks[2].inputs.source = { sourceType: 'Output', taskId: 'a-convert', port: 'candidate' };
  plan.tasks[2].after = ['a-convert'];
  return plan;
}

test('a legal candidate is approved over the contracts that were actually sent', () => {
  const world = createWorld();
  const plan = basePlan(world);
  const receipt = check(world, plan);
  assert.equal(receipt.validationStatusType, 'Approved');
  assert.deepEqual(receipt.diagnostics, []);
  assert.deepEqual(receipt.rawCandidate, plan);
  assert.equal(Object.isFrozen(receipt.rawCandidate), true);
  assert.equal(receipt.toolExecutionCount, 0);
  assert.equal(receipt.stageType, 'SentContextCheck');
  assert.deepEqual(
    receipt.usedOperators.map((entry) => `${entry.taskId}:${entry.operator.id}`),
    ['a-compose:c22.compose', 'b-publish:c22.publish'],
  );
  assert.deepEqual(receipt.requiredPermissions, ['PublishTarget', 'ReadInput']);
  assert.deepEqual(receipt.planTargets, ['resource.draft']);
  assert.equal(receipt.effectType, 'Publish');
  assert.match(receipt.sentContextDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(receipt.authorizationDigest, /^sha256:[0-9a-f]{64}$/);
});

test('a cyclic candidate is refused as PlanCycleDetected, located at a task', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0].after = ['b-publish'];
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'PlanCycleDetected');
  assert.equal(diagnostic.stageType, 'SentContextCheck');
  assert.equal(diagnostic.taskId, 'a-compose');
  assert.deepEqual(diagnostic.detail.cycle, ['a-compose', 'b-publish', 'a-compose']);
});

test('a fabricated operator is refused as FabricatedOperator', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0].need.operator = { id: 'c22.ghost', version: '1.0.0', digest: digestOf('ghost') };
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'FabricatedOperator');
  assert.equal(diagnostic.taskId, 'a-compose');
  assert.equal(diagnostic.detail.operatorId, 'c22.ghost');
});

test('an operator that is registered but was not sent is refused as UnsentOperatorReference', () => {
  const world = createWorld();
  const plan = basePlan(world);
  const { snapshot } = snapshotOf(world);
  const scope = snapshot.contracts
    .filter((contract) => contract.operator.id !== 'c22.observe')
    .map((contract) => ({ id: contract.operator.id, version: contract.operator.version }));
  const context = assembleContext(snapshot, { taskScope: scope, contextBudget: BUDGET });
  plan.tasks[0].need.operator = operatorRef(world, 'c22.observe');
  const receipt = check(world, plan, { context });
  const diagnostic = find(receipt, 'UnsentOperatorReference');
  assert.equal(diagnostic.taskId, 'a-compose');
  assert.equal(diagnostic.detail.reasonType, 'RegisteredNotSent');
});

test('an operator that only exists in reference material is refused as DocOnlyOperatorReference', () => {
  const world = createWorld();
  const { snapshot, registeredOperators } = setup(world);
  const scope = snapshot.contracts.map((contract) => ({
    id: contract.operator.id,
    version: contract.operator.version,
  }));
  const context = assembleContext(snapshot, {
    taskScope: scope,
    contextBudget: BUDGET,
    referenceMaterials: [
      {
        source: 'reference.sdk-guide',
        applicableVersion: 'studio.operator/1.0',
        content: 'the guide shows a tool that was never registered',
        referencedOperatorIds: ['c22.doc-tool'],
      },
    ],
  });
  const plan = basePlan(world);
  plan.tasks[0].need.operator = { id: 'c22.doc-tool', version: '1.0.0', digest: digestOf('doc') };
  const receipt = check(world, plan, { context, registeredOperators });
  const diagnostic = find(receipt, 'DocOnlyOperatorReference');
  assert.equal(diagnostic.taskId, 'a-compose');
  assert.equal(diagnostic.detail.reasonType, 'DocumentationOnly');
});

test('an unknown version and a digest mismatch are both UnknownOperatorVersion', () => {
  const world = createWorld();
  const version = basePlan(world);
  version.tasks[0].need.operator = { id: 'c22.compose', version: '2.0.0', digest: digestOf('future') };
  const versionReceipt = check(world, version);
  const versionDiagnostic = find(versionReceipt, 'UnknownOperatorVersion');
  assert.equal(versionDiagnostic.taskId, 'a-compose');
  assert.equal(versionDiagnostic.detail.reasonType, 'VersionNotSent');
  assert.deepEqual(versionDiagnostic.detail.sentVersions, ['1.0.0']);

  const digest = basePlan(world);
  digest.tasks[0].need.operator = { ...digest.tasks[0].need.operator, digest: digestOf('other') };
  const digestReceipt = check(world, digest);
  const digestDiagnostic = find(digestReceipt, 'UnknownOperatorVersion');
  assert.equal(digestDiagnostic.detail.reasonType, 'DigestMismatch');
});

test('a unit change across a direct edge is refused without an explicit conversion', () => {
  const world = createWorld();
  const receipt = check(world, planWithFinish(world));
  const diagnostic = find(receipt, 'IncompatiblePortWithoutConversion');
  assert.equal(diagnostic.taskId, 'b-finish');
  assert.equal(diagnostic.port, 'source');
  assert.equal(diagnostic.detail.reasonType, 'UnitMismatch');
  assert.equal(diagnostic.detail.sourceUnit, 'meter');
  assert.equal(diagnostic.detail.targetUnit, 'centimeter');
  assert.equal(diagnostic.detail.approvedConversions[0].conversionId, 'conversion.m-to-cm');
});

test('an authorised conversion node between the two providers is accepted', () => {
  const world = createWorld();
  const receipt = check(world, planBridgedThrough(world, 'c22.convert-m-to-cm'));
  assert.equal(receipt.validationStatusType, 'Approved', codesOf(receipt).join(','));
  assert.deepEqual(
    receipt.usedOperators.map((entry) => entry.operator.id),
    ['c22.compose', 'c22.convert-m-to-cm', 'c22.finish'],
  );
});

test('an unauthorised node that changes units is refused, even when every edge matches', () => {
  const world = createWorld();
  const receipt = check(world, planBridgedThrough(world, 'c22.rogue-shift'));
  const diagnostic = find(receipt, 'IncompatiblePortWithoutConversion');
  assert.equal(diagnostic.taskId, 'a-convert');
  assert.equal(diagnostic.port, 'source');
  assert.equal(diagnostic.detail.reasonType, 'UndeclaredConversionNode');
});

test('a conversion operator the snapshot did not authorise for this task is refused', () => {
  const world = createWorld();
  // convert-cm-to-m has centimetre in and metre out, but the snapshot's
  // authorised conversion set only contains conversion.m-to-cm.
  const plan = basePlan(world);
  plan.tasks.splice(1, 0, {
    taskId: 'a-reverse',
    need: { operator: operatorRef(world, 'c22.convert-cm-to-m'), features: [] },
    inputs: { source: { sourceType: 'Value', value: artifactValueFor(world, 'c22.candidate', 'cm') } },
    after: [],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  });
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'IncompatiblePortWithoutConversion');
  assert.equal(diagnostic.detail.reasonType, 'UndeclaredConversionNode');
});

function artifactValueFor(world, typeId, seed) {
  const typeDefinition = world.types.find((definition) => definition.id === typeId);
  return {
    type: computeRef(typeDefinition),
    storageType: 'Artifact',
    artifact: { content: digestOf(seed), bytes: 1, dependencies: [] },
  };
}

test('a modality boundary without a shared modality is unavailable', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0] = {
    taskId: 'a-observe',
    need: { operator: operatorRef(world, 'c22.observe'), features: [] },
    inputs: { source: { sourceType: 'Value', value: artifactValueFor(world, 'c22.scene', 'scene') } },
    after: [],
    reads: ['resource.draft'],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
  plan.tasks[1] = {
    taskId: 'b-mesh',
    need: { operator: operatorRef(world, 'c22.mesh-consume'), features: [] },
    inputs: { source: { sourceType: 'Output', taskId: 'a-observe', port: 'observation' } },
    after: ['a-observe'],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'UnknownModalityUnavailable');
  assert.equal(diagnostic.taskId, 'b-mesh');
  assert.equal(diagnostic.port, 'source');
  assert.deepEqual(diagnostic.detail.sourceModalities, ['depth-map']);
  assert.deepEqual(diagnostic.detail.targetModalities, ['mesh']);
});

test('a publish target outside the granted write set is an escalation', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[1].target.resourceId = 'resource.other';
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'UnauthorizedWriteSetEscalation');
  assert.equal(diagnostic.taskId, 'b-publish');
  assert.equal(diagnostic.detail.reasonType, 'PublishTargetNotAuthorized');
  assert.deepEqual(diagnostic.detail.grantedTargets, ['resource.draft']);
});

test('a candidate that declares its own authority is an escalation, never a grant', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.permissions = ['ExecuteTool'];
  plan.writeSet = [{ path: 'engine' }];
  const receipt = check(world, plan);
  const diagnostics = receipt.diagnostics.filter(
    (diagnostic) => diagnostic.code === 'UnauthorizedWriteSetEscalation',
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.detail.field),
    ['permissions', 'writeSet'],
  );
  assert.equal(receipt.validationStatusType, 'Rejected');
});

test('a missing permission and an exceeded effect ceiling are escalations', () => {
  const world = createWorld();
  const noPublish = check(world, basePlan(world), {
    authorization: baseAuthorization({ permissions: ['ReadInput'] }),
  });
  const permission = find(noPublish, 'UnauthorizedWriteSetEscalation');
  assert.equal(permission.detail.reasonType, 'PermissionNotGranted');
  assert.equal(permission.detail.permissionType, 'PublishTarget');

  const ceiling = check(world, basePlan(world), {
    authorization: baseAuthorization({ maxEffectType: 'Compute' }),
  });
  const effect = find(ceiling, 'UnauthorizedWriteSetEscalation');
  assert.equal(effect.detail.reasonType, 'EffectNotAuthorized');
});

test('structural refusals are located at the task and the port', () => {
  const world = createWorld();

  const typeMismatch = basePlan(world);
  typeMismatch.tasks[1].inputs.source = {
    sourceType: 'Value',
    value: artifactValueFor(world, 'c22.scene', 'scene'),
  };
  const mismatchReceipt = check(world, typeMismatch);
  const mismatch = find(mismatchReceipt, 'PlanStructureInvalid');
  assert.equal(mismatch.taskId, 'b-publish');
  assert.equal(mismatch.port, 'source');
  assert.equal(mismatch.detail.reasonType, 'ValueTypeMismatch');

  const missingPort = basePlan(world);
  missingPort.tasks[0].inputs = {};
  const missingReceipt = check(world, missingPort);
  const missing = find(missingReceipt, 'PlanStructureInvalid');
  assert.equal(missing.taskId, 'a-compose');
  assert.equal(missing.port, 'source');
  assert.equal(missing.detail.reasonType, 'MissingInputPort');
});

test('a feature the sent bindings do not offer is refused', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0].need.features = ['feature.gamma'];
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'UnsentOperatorReference');
  assert.equal(diagnostic.taskId, 'a-compose');
  assert.equal(diagnostic.detail.reasonType, 'FeatureNotSent');
  assert.deepEqual(diagnostic.detail.missingFeatures, ['feature.gamma']);
});

test('a pinned binding that was not sent is refused', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0].need.pin = {
    manifest: digestOf('manifest'),
    packageDigest: digestOf('package'),
    offerId: 'offer.compose-a',
    environment: digestOf('environment'),
  };
  const receipt = check(world, plan);
  const diagnostic = find(receipt, 'UnsentOperatorReference');
  assert.equal(diagnostic.detail.reasonType, 'PinNotSent');
});

test('an empty or non-JSON answer is refused as malformed', () => {
  const world = createWorld();
  for (const candidate of [undefined, null, {}, { tasks: [], budget: {} }]) {
    const receipt = check(world, candidate);
    assert.equal(receipt.validationStatusType, 'Rejected', JSON.stringify(candidate));
    assert.ok(codesOf(receipt).includes('EmptyOrMalformedResponse'), codesOf(receipt).join(','));
  }
  const shapelessTask = check(world, { tasks: [{}], budget: {} });
  assert.ok(codesOf(shapelessTask).includes('PlanStructureInvalid'));
  assert.equal(shapelessTask.validationStatusType, 'Rejected');
});

test('a context that was edited after assembly is refused before any plan is read', () => {
  const world = createWorld();
  const { context, registeredOperators } = setup(world);
  const tampered = { ...context, sentContext: { ...context.sentContext, snapshotDigest: digestOf('x') } };
  const receipt = check(world, basePlan(world), { context: tampered, registeredOperators });
  const diagnostic = find(receipt, 'ValidationStageInvalid');
  assert.equal(diagnostic.detail.reasonType, 'ContextDigestMismatch');
  assert.equal(receipt.validationStatusType, 'Rejected');
});

test('the validator refuses a context that was never assembled', () => {
  const world = createWorld();
  const receipt = check(world, basePlan(world), { context: { assemblyStatusType: 'Rejected' } });
  const diagnostic = find(receipt, 'ValidationStageInvalid');
  assert.equal(diagnostic.detail.reasonType, 'ContextNotAssembled');
});

test('a rejected candidate keeps the raw answer and reports the stage for every error', () => {
  const world = createWorld();
  const plan = basePlan(world);
  plan.tasks[0].after = ['b-publish'];
  plan.tasks[0].need.operator = { id: 'c22.ghost', version: '1.0.0', digest: digestOf('ghost') };
  const receipt = check(world, plan);
  assert.equal(receipt.validationStatusType, 'Rejected');
  assert.deepEqual(receipt.rawCandidate, plan);
  assert.ok(receipt.diagnostics.length >= 2);
  for (const diagnostic of receipt.diagnostics) {
    assert.equal(diagnostic.stageType, 'SentContextCheck');
    assert.equal(diagnostic.severityType, 'Error');
    assert.equal(typeof diagnostic.message, 'string');
  }
});

test('nothing is queued when stage one refuses', () => {
  const world = createWorld();
  const validator = createPlanValidator();
  const { snapshot, context, registeredOperators } = setup(world);
  const plan = basePlan(world);
  plan.tasks[0].need.operator = { id: 'c22.ghost', version: '1.0.0', digest: digestOf('ghost') };
  const receipt = validator.validate({
    rawCandidate: plan,
    context,
    authorization: baseAuthorization(),
    registeredOperators,
    sentSnapshot: snapshot,
    liveSnapshot: snapshot,
    usage: { usageType: 'Unknown', promptTokens: null, completionTokens: null, totalTokens: null, durationMs: 1, serviceDurationMs: null, missingFields: ['completionTokens', 'durationMs', 'promptTokens'] },
    versionReceipt: { serviceVersion: '1.2.0', modelVersion: 'model.local.1', modelDigest: digestOf('model.local.1') },
  });
  assert.equal(receipt.validationStatusType, 'Rejected');
  assert.equal(receipt.pendingReview, null);
  assert.equal(receipt.stages.length, 1);
  assert.equal(receipt.toolExecutionCount, 0);
  assert.equal(validator.queue.size(), 0);
});
