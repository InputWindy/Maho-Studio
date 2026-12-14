import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest, canonicalize, sha256Utf8 } from '../../../src/core/canonical.mjs';
import {
  InferenceError,
  assembleContext,
  inspectCapabilitySnapshot,
  sentContextDigestOf,
} from '../../../host/inference/index.mjs';
import { createWorld, snapshotOf } from './fixtures.mjs';

const BUDGET = Object.freeze({ maxBytes: 200000 });

function scopeOf(snapshot, options = {}) {
  return snapshot.contracts
    .filter((contract) => !(options.exclude ?? []).includes(contract.operator.id))
    .map((contract) => ({ id: contract.operator.id, version: contract.operator.version }));
}

function assemble(snapshot, options = {}) {
  return assembleContext(snapshot, {
    taskScope: options.taskScope ?? scopeOf(snapshot, options),
    contextBudget: options.contextBudget ?? BUDGET,
    referenceMaterials: options.referenceMaterials,
    protocolVersion: options.protocolVersion,
  });
}

function firstDiagnostic(receipt) {
  assert.equal(receipt.assemblyStatusType, 'Rejected');
  assert.ok(receipt.diagnostics.length > 0);
  return receipt.diagnostics[0];
}

test('the assembled context carries every authorised contract and port declaration in scope', () => {
  const { snapshot } = snapshotOf(createWorld());
  const context = assemble(snapshot);
  assert.equal(context.assemblyStatusType, 'Assembled');
  assert.deepEqual(context.diagnostics, []);
  assert.equal(context.sentContracts.length, snapshot.contracts.length);
  assert.equal(context.sentContext.operators.length, snapshot.contracts.length);
  assert.equal(context.protocolVersion, 'studio.operator/1.0');
  assert.equal(context.snapshotDigest, snapshot.snapshotDigest);
  assert.equal(context.sentContext.snapshotDigest, snapshot.snapshotDigest);

  const compose = context.sentContracts.find((entry) => entry.operator.id === 'c22.compose');
  assert.equal(compose.effectType, 'Compute');
  assert.equal(compose.inputs.source.unit, 'meter');
  assert.deepEqual(compose.inputs.source.conventions, { handedness: 'right', upAxis: 'Y' });
  assert.equal(compose.outputs.candidate.unit, 'meter');
  assert.equal(compose.bindings.length, 1);
  assert.equal(compose.bindings[0].pluginId, 'plugin.alpha');

  const observe = context.sentContracts.find((entry) => entry.operator.id === 'c22.observe');
  assert.deepEqual(observe.outputs.observation.modalities, ['depth-map']);

  const typeIds = context.sentContext.types.map((type) => type.ref.id);
  assert.deepEqual(typeIds, ['c22.candidate', 'c22.report', 'c22.scene']);
  assert.equal(context.sentContext.types.find((type) => type.ref.id === 'c22.report').shapeType, 'Record');

  // No host-only section may travel with the context.
  assert.equal(Object.prototype.hasOwnProperty.call(context.sentContext, 'exclusions'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(context.sentContext, 'scope'), false);
  assert.equal(JSON.stringify(context.sentContext).includes('exclusions'), false);
});

test('the sent-context digest is deterministic and recomputes from the payload alone', () => {
  const world = createWorld();
  const { snapshot } = snapshotOf(world);
  const first = assemble(snapshot);
  const second = assemble(snapshot);
  assert.equal(first.sentContextDigest, second.sentContextDigest);
  assert.equal(first.contextBytes, second.contextBytes);
  assert.equal(first.sentContextDigest, canonicalDigest(first.sentContext));
  assert.equal(first.sentContextDigest, sentContextDigestOf(first.sentContext));
  assert.equal(
    new TextEncoder().encode(canonicalize(first.sentContext)).length,
    first.contextBytes,
  );
});

test('manifest and provider ordering never changes the sent-context digest', () => {
  const world = createWorld();
  const plain = snapshotOf(world).snapshot;
  const permuted = snapshotOf(world, { permute: true }).snapshot;
  assert.equal(plain.snapshotDigest, permuted.snapshotDigest);
  const left = assemble(plain);
  const right = assemble(permuted, { taskScope: [...scopeOf(permuted)].reverse() });
  assert.equal(left.sentContextDigest, right.sentContextDigest);
  assert.equal(left.contextBytes, right.contextBytes);
});

test('a context that does not fit the budget is refused, never trimmed', () => {
  const { snapshot } = snapshotOf(createWorld());
  const receipt = assemble(snapshot, { contextBudget: { maxBytes: 64 } });
  const diagnostic = firstDiagnostic(receipt);
  assert.equal(diagnostic.code, 'ContextBudgetExceeded');
  assert.equal(diagnostic.detail.reasonType, 'ByteBudget');
  assert.ok(diagnostic.detail.requiredBytes > 64);
  assert.equal(diagnostic.detail.maxBytes, 64);
  assert.ok(Array.isArray(diagnostic.detail.operatorBytes));
  assert.equal(diagnostic.detail.operatorBytes.length, snapshot.contracts.length);
  // Nothing is sent at all: there is no shortened payload to mistake for one.
  assert.deepEqual(receipt.sentContracts, []);
  assert.equal(receipt.sentContext, null);
  assert.equal(receipt.sentContextDigest, null);
});

test('a token budget without an explicit ratio is refused instead of guessed', () => {
  const { snapshot } = snapshotOf(createWorld());
  assert.throws(
    () => assemble(snapshot, { contextBudget: { maxBytes: 200000, maxTokens: 1000 } }),
    (error) => {
      assert.equal(error instanceof InferenceError, true);
      assert.equal(error.code, 'ContextBudgetInvalid');
      return true;
    },
  );
});

test('a token budget is enforced when the host also supplies the ratio', () => {
  const { snapshot } = snapshotOf(createWorld());
  const assembled = assemble(snapshot, { contextBudget: { maxBytes: 200000, bytesPerToken: 8 } });
  assert.equal(assembled.assemblyStatusType, 'Assembled');
  assert.equal(assembled.contextTokens, Math.ceil(assembled.contextBytes / 8));
  const refused = assemble(snapshot, {
    contextBudget: { maxBytes: 200000, maxTokens: 10, bytesPerToken: 8 },
  });
  const diagnostic = firstDiagnostic(refused);
  assert.equal(diagnostic.code, 'ContextBudgetExceeded');
  assert.equal(diagnostic.detail.reasonType, 'TokenBudget');
  assert.equal(refused.sentContext, null);
});

test('a task scope that names an unauthorised operator or version is refused', () => {
  const { snapshot } = snapshotOf(createWorld());
  const unknown = assemble(snapshot, { taskScope: [{ id: 'c22.ghost', version: '1.0.0' }] });
  assert.equal(firstDiagnostic(unknown).code, 'ContextScopeUnsatisfied');
  assert.equal(firstDiagnostic(unknown).detail.reasonType, 'OperatorNotAuthorized');

  const version = assemble(snapshot, { taskScope: [{ id: 'c22.compose', version: '9.9.9' }] });
  assert.equal(firstDiagnostic(version).code, 'ContextScopeUnsatisfied');
  assert.equal(firstDiagnostic(version).detail.reasonType, 'VersionNotAuthorized');
  assert.deepEqual(firstDiagnostic(version).detail.authorizedVersions, ['1.0.0']);

  const wrongDigest = assemble(snapshot, {
    taskScope: [{ id: 'c22.compose', version: '1.0.0', digest: sha256Utf8('other') }],
  });
  assert.equal(firstDiagnostic(wrongDigest).code, 'ContextScopeUnsatisfied');
  assert.equal(firstDiagnostic(wrongDigest).detail.reasonType, 'DigestMismatch');
});

test('an empty or duplicated task scope is refused', () => {
  const { snapshot } = snapshotOf(createWorld());
  const empty = assemble(snapshot, { taskScope: [] });
  assert.equal(firstDiagnostic(empty).code, 'ContextScopeInvalid');
  assert.equal(firstDiagnostic(empty).detail.reasonType, 'EmptyScope');

  const duplicated = assemble(snapshot, {
    taskScope: [
      { id: 'c22.compose', version: '1.0.0' },
      { id: 'c22.compose', version: '1.0.0' },
    ],
  });
  assert.equal(firstDiagnostic(duplicated).code, 'ContextScopeInvalid');
  assert.equal(firstDiagnostic(duplicated).detail.reasonType, 'DuplicateOperator');
});

test('a snapshot with the host-only exclusion view is refused', () => {
  const { snapshot } = snapshotOf(createWorld(), { viewType: 'Host' });
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'exclusions'), true);
  const receipt = assemble(snapshot);
  assert.equal(firstDiagnostic(receipt).code, 'SnapshotHostViewForbidden');
});

test('an edited snapshot, an unknown schema and a foreign snapshot type are refused', () => {
  const { snapshot } = snapshotOf(createWorld());

  const edited = structuredClone(snapshot);
  edited.bindings[0].packageDigest = sha256Utf8('tampered');
  assert.equal(firstDiagnostic(assemble(edited)).code, 'SnapshotDigestMismatch');

  const future = structuredClone(snapshot);
  future.schemaVersion = '2.0.0';
  assert.equal(firstDiagnostic(assemble(future)).code, 'SnapshotSchemaUnsupported');

  const foreign = structuredClone(snapshot);
  foreign.snapshotType = 'SomethingElse';
  assert.equal(firstDiagnostic(assemble(foreign)).code, 'SnapshotRecordInvalid');
});

test('the snapshot guard reports instead of throwing', () => {
  const { snapshot } = snapshotOf(createWorld());
  assert.equal(inspectCapabilitySnapshot(snapshot).statusType, 'Ok');
  const missing = inspectCapabilitySnapshot(null);
  assert.equal(missing.statusType, 'Rejected');
  assert.equal(missing.diagnostics.length, 1);
  assert.equal(missing.diagnostics[0].code, 'SnapshotRecordInvalid');
  const future = inspectCapabilitySnapshot({ snapshotType: 'CapabilitySnapshot', schemaVersion: '2.0.0' });
  assert.equal(future.diagnostics[0].code, 'SnapshotSchemaUnsupported');
});

test('reference material is carried as a read-only citation with a sealed digest', () => {
  const { snapshot } = snapshotOf(createWorld());
  const content = 'The SDK guide explains how a compute operator declares its ports.';
  const context = assemble(snapshot, {
    referenceMaterials: [
      {
        source: 'reference.sdk-guide',
        applicableVersion: 'studio.operator/1.0',
        content,
        referencedOperatorIds: ['c22.doc-tool'],
      },
      {
        source: 'reference.operator-notes',
        applicableVersion: 'c22.compose@1.0.0',
        content: 'Compose consumes a scene in metres.',
      },
    ],
  });
  assert.equal(context.assemblyStatusType, 'Assembled');
  assert.equal(context.sentContext.referenceMaterials.length, 2);
  const guide = context.sentContext.referenceMaterials.find((entry) => entry.source === 'reference.sdk-guide');
  assert.equal(guide.authorityType, 'ReadOnlyReference');
  assert.equal(guide.contentDigest, sha256Utf8(content));
  assert.equal(guide.content, content);
  // The host-side index keeps what the model must not be told: reference
  // material can never enumerate a tool.
  assert.deepEqual(
    context.referenceMaterials.find((entry) => entry.source === 'reference.sdk-guide').referencedOperatorIds,
    ['c22.doc-tool'],
  );
  assert.equal(Object.prototype.hasOwnProperty.call(guide, 'referencedOperatorIds'), false);
});

test('reference material without a source is refused', () => {
  const { snapshot } = snapshotOf(createWorld());
  const receipt = assemble(snapshot, {
    referenceMaterials: [{ applicableVersion: 'studio.operator/1.0', content: 'no source' }],
  });
  const diagnostic = firstDiagnostic(receipt);
  assert.equal(diagnostic.code, 'ReferenceMaterialMissingSource');
});

test('reference material with a version that matches nothing in the context is refused', () => {
  const { snapshot } = snapshotOf(createWorld());
  const receipt = assemble(snapshot, {
    referenceMaterials: [
      { source: 'reference.guide', applicableVersion: 'studio.operator/2.0', content: 'future protocol' },
    ],
  });
  const diagnostic = firstDiagnostic(receipt);
  assert.equal(diagnostic.code, 'ReferenceMaterialVersionConflict');
  assert.equal(diagnostic.detail.reasonType, 'VersionNotSent');
  assert.ok(diagnostic.detail.applicableVersions.includes('studio.operator/1.0'));

  const missing = assemble(snapshot, {
    referenceMaterials: [{ source: 'reference.guide', content: 'no version' }],
  });
  assert.equal(firstDiagnostic(missing).code, 'ReferenceMaterialVersionConflict');
});

test('two contents for one source are a conflict, not a preference', () => {
  const { snapshot } = snapshotOf(createWorld());
  const receipt = assemble(snapshot, {
    referenceMaterials: [
      { source: 'reference.guide', applicableVersion: 'studio.operator/1.0', content: 'first text' },
      { source: 'reference.guide', applicableVersion: 'studio.operator/1.0', content: 'second text' },
    ],
  });
  const diagnostic = firstDiagnostic(receipt);
  assert.equal(diagnostic.code, 'ReferenceMaterialVersionConflict');
  assert.equal(diagnostic.detail.reasonType, 'SourceConflict');
});

test('reference material cannot claim authority or a false digest', () => {
  const { snapshot } = snapshotOf(createWorld());
  const authoritative = assemble(snapshot, {
    referenceMaterials: [
      {
        source: 'reference.guide',
        applicableVersion: 'studio.operator/1.0',
        content: 'register a tool',
        authorityType: 'Executable',
      },
    ],
  });
  assert.equal(firstDiagnostic(authoritative).code, 'ReferenceMaterialAuthorityForbidden');

  const falseDigest = assemble(snapshot, {
    referenceMaterials: [
      {
        source: 'reference.guide',
        applicableVersion: 'studio.operator/1.0',
        content: 'content',
        contentDigest: sha256Utf8('different content'),
      },
    ],
  });
  assert.equal(firstDiagnostic(falseDigest).code, 'ReferenceMaterialDigestMismatch');
});

test('a reference source may not be a location on this machine', () => {
  const { snapshot } = snapshotOf(createWorld());
  // Assembled at run time so the delivered test file names no machine path.
  const machinePath = ['C', ':', '/', 'private', '/', 'guide.md'].join('');
  const receipt = assemble(snapshot, {
    referenceMaterials: [
      { source: machinePath, applicableVersion: 'studio.operator/1.0', content: 'text' },
    ],
  });
  assert.equal(firstDiagnostic(receipt).code, 'ReferenceMaterialSourceNotPortable');
});
