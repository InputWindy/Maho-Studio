import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import {
  RegistryError,
  compareSnapshots,
  createCapabilitySnapshot,
} from '../../../src/registry/index.mjs';
import { CODES } from '../../../src/registry/codes.mjs';
import {
  baseCatalog,
  clone,
  composeClaims,
  composeDeclaration,
  composeOperator,
  composeProfile,
  composeTask,
  makeManifest,
  makeOffer,
  makeProvider,
  makeProbe,
  makeSemantics,
  orderings,
  permuteCatalog,
  publishOperator,
} from './fixtures.mjs';

function snapshotOf(catalog, options) {
  return createCapabilitySnapshot(catalog, options);
}

const declarationsFor = (providers, overrides = {}) =>
  providers.map((provider) => composeDeclaration(provider, overrides));

test('the public view carries no exclusion structure at all', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const semantics = makeSemantics({ declarations: declarationsFor([providerA, providerB]) });
  const snapshot = snapshotOf(catalog, { allowed: [providerA, providerB], semantics });

  assert.equal(snapshot.snapshotType, 'CapabilitySnapshot');
  assert.equal(snapshot.viewType, 'Public');
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'exclusions'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'scope'), false);
  assert.equal(snapshot.bindings.length, 2);
  assert.equal(snapshot.contracts.length, 1);
  assert.equal(snapshot.contracts[0].operator.id, 'fixture.compose');
  assert.equal(snapshot.contracts[0].operator.version, '1.0.0');
  assert.equal(snapshot.contracts[0].effectType, 'Compute');
  assert.equal(snapshot.types.length, 2);
  for (const binding of snapshot.bindings) {
    assert.match(binding.manifest, /^sha256:[0-9a-f]{64}$/);
    assert.match(binding.packageDigest, /^sha256:[0-9a-f]{64}$/);
    assert.match(binding.environment, /^sha256:[0-9a-f]{64}$/);
    assert.match(binding.semanticsDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(binding.effectType, 'Compute');
    assert.equal(binding.commitType, 'None');
    assert.equal(binding.pluginId.startsWith('plugin.'), true);
  }
});

test('the digest is reproducible from the published structure', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const semantics = makeSemantics({ declarations: declarationsFor([providerA, providerB]) });
  const snapshot = snapshotOf(catalog, { allowed: [providerA, providerB], semantics });

  // C22 can verify the digest without the catalog: only the published fields
  // and the RFC 8785 canonical form are needed.
  const recomputed = canonicalDigest({
    schemaVersion: snapshot.schemaVersion,
    compatibility: snapshot.compatibility,
    types: snapshot.types,
    contracts: snapshot.contracts,
    bindings: snapshot.bindings,
  });
  assert.equal(recomputed, snapshot.snapshotDigest);

  const bindingKeys = snapshot.bindings.map(
    (binding) => `${binding.operator.id}@${binding.operator.version}|${binding.offerId}`,
  );
  assert.deepEqual(bindingKeys, [...bindingKeys].sort());
  const typeKeys = snapshot.types.map((type) => `${type.ref.id}@${type.ref.version}`);
  assert.deepEqual(typeKeys, [...typeKeys].sort());
});

test('a public view never reveals an unauthorised capability', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const snapshot = snapshotOf(catalog, { allowed: [providerA] });
  const serialized = JSON.stringify(snapshot);
  assert.equal(snapshot.bindings.length, 1);
  assert.equal(snapshot.bindings[0].offerId, 'offer.compose-a');
  assert.equal(serialized.includes('offer.compose-b'), false);
  assert.equal(serialized.includes(providerB.manifest), false);
  assert.equal(serialized.includes('plugin.beta'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'exclusions'), false);

  // A public view must not enumerate contracts that no authorised binding reaches.
  const withPublish = clone(catalog);
  const publishManifest = makeManifest('plugin.publisher', [
    makeOffer('offer.publish', publishOperator, []),
  ]);
  withPublish.manifests.push(publishManifest);
  withPublish.providers.push(makeProvider(publishManifest, 'offer.publish'));
  const restricted = snapshotOf(withPublish, { allowed: [providerA] });
  assert.deepEqual(
    restricted.contracts.map((contract) => contract.operator.id),
    ['fixture.compose'],
  );
  assert.equal(JSON.stringify(restricted).includes('fixture.publish'), false);
});

test('the host view returns a separate read-only exclusion structure', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const bothDeclared = makeSemantics({
    declarations: declarationsFor([providerA, providerB]),
  });
  const probed = snapshotOf(catalog, {
    allowed: [providerA, providerB],
    semantics: bothDeclared,
    probes: [makeProbe(providerB, 'Unknown')],
    viewType: 'Host',
  });
  assert.equal(probed.viewType, 'Host');
  assert.deepEqual(probed.scope, { allowed: 2, ready: 1, excluded: 1 });
  assert.equal(probed.exclusions.length, 1);
  assert.equal(probed.exclusions[0].code, CODES.environmentUnknown);
  assert.equal(probed.exclusions[0].verdictType, 'Unknown');
  assert.equal(probed.exclusions[0].diagnostic.code, CODES.environmentUnknown);

  const undeclared = snapshotOf(catalog, {
    allowed: [providerA, providerB],
    semantics: makeSemantics({ declarations: declarationsFor([providerA]) }),
    viewType: 'Host',
  });
  assert.deepEqual(undeclared.scope, { allowed: 2, ready: 1, excluded: 1 });
  assert.equal(undeclared.exclusions[0].code, CODES.declarationMissing);
  assert.equal(undeclared.exclusions[0].verdictType, 'Missing');
  for (const exclusion of undeclared.exclusions) {
    assert.ok(['NotApplicable', 'Missing', 'Unknown'].includes(exclusion.verdictType));
  }

  const withoutExclusions = snapshotOf(catalog, {
    allowed: [providerA, providerB],
    semantics: makeSemantics({ declarations: declarationsFor([providerA]) }),
    viewType: 'Host',
    includeExclusions: false,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutExclusions, 'exclusions'), false);
  assert.equal(withoutExclusions.snapshotDigest, undeclared.snapshotDigest);
});

test('the snapshot is deeply frozen and rejects mutation', () => {
  const { catalog, providerA } = baseCatalog();
  const snapshot = snapshotOf(catalog, { allowed: [providerA], viewType: 'Host' });
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.bindings), true);
  assert.equal(Object.isFrozen(snapshot.bindings[0]), true);
  assert.equal(Object.isFrozen(snapshot.contracts[0].inputs.source), true);
  assert.equal(Object.isFrozen(snapshot.compatibility), true);
  assert.throws(() => {
    snapshot.bindings.push({});
  }, TypeError);
  assert.throws(() => {
    snapshot.contracts[0].operator.version = '9.9.9';
  }, TypeError);
});

test('the snapshot digest is invariant under every input ordering', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const declarations = declarationsFor([providerA, providerB]);
  const semantics = makeSemantics({ declarations });
  const probes = [makeProbe(providerA, 'Ready'), makeProbe(providerB, 'Ready')];
  const baseline = snapshotOf(catalog, {
    allowed: [providerA, providerB],
    semantics,
    probes,
    viewType: 'Host',
  });

  const manifestOrders = orderings(catalog.manifests);
  const providerOrders = orderings(catalog.providers);
  const allowOrders = orderings([providerA, providerB]);
  const probeOrders = orderings(probes);
  const declarationOrders = orderings(declarations);
  for (let index = 0; index < 4; index += 1) {
    const snapshot = snapshotOf(permuteCatalog(catalog, index), {
      allowed: allowOrders[index % allowOrders.length],
      probes: probeOrders[index % probeOrders.length],
      semantics: makeSemantics({
        declarations: declarationOrders[index % declarationOrders.length],
      }),
      viewType: 'Host',
    });
    assert.equal(snapshot.snapshotDigest, baseline.snapshotDigest);
    assert.deepEqual(snapshot, baseline);
  }
  assert.ok(manifestOrders.length >= 2 && providerOrders.length >= 2);
});

test('replacing an equivalent provider binding always changes the digest', () => {
  const { catalog, providerA } = baseCatalog();
  const before = snapshotOf(catalog, { allowed: [providerA] });

  const rebuilt = { ...clone(providerA), packageDigest: 'sha256:' + '2'.repeat(64) };
  const rebuiltCatalog = clone(catalog);
  rebuiltCatalog.providers = [rebuilt];
  const after = snapshotOf(rebuiltCatalog, { allowed: [rebuilt] });

  assert.notEqual(after.snapshotDigest, before.snapshotDigest);
  assert.equal(after.bindings.length, 1);
  assert.equal(after.bindings[0].operator.id, before.bindings[0].operator.id);

  const diff = compareSnapshots(before, after);
  assert.equal(diff.equal, false);
  assert.equal(diff.snapshotDigestChanged, true);
  assert.ok(diff.changedSections.includes('bindings'));
  assert.equal(diff.modifiedBindings.length, 1);
  assert.deepEqual(diff.modifiedBindings[0].changedFields, ['packageDigest']);
  assert.equal(diff.addedBindings.length, 0);
  assert.equal(diff.removedBindings.length, 0);
});

test('replacing a provider with another plugin binding identifies the old one', () => {
  const { catalog, providerA } = baseCatalog();
  const before = snapshotOf(catalog, { allowed: [providerA] });

  const replacementManifest = makeManifest('plugin.replacement', [
    makeOffer('offer.compose-a', composeOperator, ['feature.replacement']),
  ]);
  const replacement = makeProvider(replacementManifest, 'offer.compose-a');
  const replacedCatalog = clone(catalog);
  replacedCatalog.manifests = [replacementManifest];
  replacedCatalog.providers = [replacement];
  const after = snapshotOf(replacedCatalog, { allowed: [replacement] });

  const diff = compareSnapshots(before, after);
  assert.equal(diff.equal, false);
  assert.equal(diff.removedBindings.length, 1);
  assert.equal(diff.addedBindings.length, 1);
  assert.equal(diff.removedBindings[0].manifest, providerA.manifest);
  assert.equal(diff.addedBindings[0].manifest, replacement.manifest);
  assert.equal(diff.replacedBindings.length, 1);
  assert.equal(diff.replacedBindings[0].removed.offerId, 'offer.compose-a');
  assert.equal(diff.replacedBindings[0].added.manifest, replacement.manifest);
});

test('an equivalent replacement keeps compatibility and updates the binding', () => {
  const { catalog, providerA } = baseCatalog();
  const before = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({ declarations: [composeDeclaration(providerA)] }),
  });

  const replacement = { ...clone(providerA), packageDigest: 'sha256:' + '3'.repeat(64) };
  const replacementCatalog = clone(catalog);
  replacementCatalog.providers = [replacement];
  const after = snapshotOf(replacementCatalog, {
    allowed: [replacement],
    semantics: makeSemantics({ declarations: [composeDeclaration(replacement)] }),
  });

  // The implementation was replaced, not re-specified: the authorised profile
  // and task requirements are unchanged and the candidate is still compatible.
  assert.equal(before.bindings.length, 1);
  assert.equal(after.bindings.length, 1);
  assert.deepEqual(after.compatibility, before.compatibility);
  assert.notEqual(after.bindings[0].packageDigest, before.bindings[0].packageDigest);
  assert.notEqual(after.bindings[0].semanticsDigest, before.bindings[0].semanticsDigest);
  assert.notEqual(after.snapshotDigest, before.snapshotDigest);

  const diff = compareSnapshots(before, after);
  assert.equal(diff.modifiedBindings.length, 1);
  assert.deepEqual(diff.modifiedBindings[0].changedFields, ['packageDigest', 'semanticsDigest']);
  assert.deepEqual(diff.changedSections, ['bindings']);
});

test('changing the authorisation scope changes the digest', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const one = snapshotOf(catalog, { allowed: [providerA] });
  const two = snapshotOf(catalog, { allowed: [providerA, providerB] });
  assert.notEqual(one.snapshotDigest, two.snapshotDigest);
  assert.equal(one.bindings.length, 1);
  assert.equal(two.bindings.length, 2);

  const diff = compareSnapshots(one, two);
  assert.equal(diff.equal, false);
  assert.equal(diff.addedBindings.length, 1);
  assert.equal(diff.removedBindings.length, 0);
  assert.equal(diff.addedBindings[0].offerId, 'offer.compose-b');
});

test('changing compatibility conditions changes the digest', () => {
  const { catalog, providerA } = baseCatalog();
  const declaration = composeDeclaration(providerA);
  const baseline = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({ declarations: [declaration] }),
  });

  const renamedProfile = composeProfile();
  renamedProfile.version = '1.0.1';
  const profileChanged = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({ profile: renamedProfile, declarations: [declaration] }),
  });
  assert.notEqual(profileChanged.snapshotDigest, baseline.snapshotDigest);
  assert.equal(profileChanged.bindings.length, 1);
  assert.equal(profileChanged.compatibility.profileVersion, '1.0.1');

  const stricterTask = composeTask();
  stricterTask.parameters = { 'parameter.budget': { boundType: 'Maximum', value: 100 } };
  const requirementsChanged = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({
      task: stricterTask,
      declarations: [composeDeclaration(providerA, { parameters: { 'parameter.budget': 50 } })],
    }),
  });
  assert.notEqual(requirementsChanged.snapshotDigest, baseline.snapshotDigest);
  assert.equal(requirementsChanged.bindings.length, 1);

  const declarationChanged = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({
      declarations: [composeDeclaration(providerA, { parameters: { 'parameter.budget': 50 } })],
    }),
  });
  assert.notEqual(
    declarationChanged.bindings[0].semanticsDigest,
    baseline.bindings[0].semanticsDigest,
  );
  assert.notEqual(declarationChanged.snapshotDigest, baseline.snapshotDigest);
});

test('probe state changes readiness and the digest without leaking in public', () => {
  const { catalog, providerA } = baseCatalog();
  const ready = snapshotOf(catalog, { allowed: [providerA] });
  const unknown = snapshotOf(catalog, {
    allowed: [providerA],
    probes: [makeProbe(providerA, 'Unknown')],
    viewType: 'Host',
  });
  assert.equal(unknown.bindings.length, 0);
  assert.equal(unknown.exclusions.length, 1);
  assert.equal(unknown.exclusions[0].code, CODES.environmentUnknown);
  assert.notEqual(unknown.snapshotDigest, ready.snapshotDigest);

  const publicUnknown = snapshotOf(catalog, {
    allowed: [providerA],
    probes: [makeProbe(providerA, 'Unknown')],
  });
  assert.equal(publicUnknown.bindings.length, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(publicUnknown, 'exclusions'), false);
});

test('host and public views of the same authorised content share one digest', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const semantics = makeSemantics({ declarations: declarationsFor([providerA, providerB]) });
  const host = snapshotOf(catalog, {
    allowed: [providerA, providerB],
    semantics,
    viewType: 'Host',
  });
  const publicView = snapshotOf(catalog, { allowed: [providerA, providerB], semantics });
  assert.equal(host.snapshotDigest, publicView.snapshotDigest);
  assert.deepEqual(host.bindings, publicView.bindings);
  assert.deepEqual(compareSnapshots(host, publicView), {
    equal: true,
    previousDigest: host.snapshotDigest,
    nextDigest: publicView.snapshotDigest,
    snapshotDigestChanged: false,
    changedSections: [],
    addedBindings: [],
    removedBindings: [],
    modifiedBindings: [],
    replacedBindings: [],
  });
});

test('a snapshot requires an assembled catalog and a known view', () => {
  const { catalog, providerA } = baseCatalog();
  const broken = clone(catalog);
  broken.providers[0].manifest = 'sha256:' + '5'.repeat(64);
  assert.throws(
    () => snapshotOf(broken, { allowed: [providerA] }),
    (error) => error instanceof RegistryError && error.code === CODES.snapshotCatalog,
  );
  assert.throws(
    () => snapshotOf(catalog, { allowed: [providerA], viewType: 'Model' }),
    (error) => error instanceof RegistryError && error.code === CODES.snapshotView,
  );
  assert.throws(
    () => snapshotOf(catalog, { allowed: 'every-provider' }),
    (error) => error instanceof RegistryError && error.code === CODES.snapshotArgument,
  );
  assert.throws(
    () => compareSnapshots({}, snapshotOf(catalog, { allowed: [providerA] })),
    (error) => error instanceof RegistryError && error.code === CODES.snapshotComparison,
  );
});

test('the snapshot separates contract identity from the concrete binding', () => {
  const { catalog, providerA } = baseCatalog();
  const declaration = composeDeclaration(providerA, {
    tools: { 'tool.raster': { version: '1.2.0', digest: 'sha256:' + '6'.repeat(64) } },
  });
  const task = composeTask();
  task.tools = { 'tool.raster': { version: '1.2.0' } };
  const snapshot = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({ task, declarations: [declaration] }),
  });

  const contract = snapshot.contracts[0];
  assert.equal(contract.operator.id, composeOperator.id);
  assert.equal(contract.operator.version, composeOperator.version);
  assert.match(contract.operator.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(contract.semantics, composeOperator.semantics);
  assert.equal(contract.inputs.source.unit, 'meter');
  assert.deepEqual(contract.inputs.source.conventions, { handedness: 'right', upAxis: 'Y' });
  assert.deepEqual(contract.inputs.source.modalities, ['depth-map', 'image']);

  const binding = snapshot.bindings[0];
  assert.equal(binding.operator.digest, contract.operator.digest);
  assert.equal(binding.pluginId, 'plugin.alpha');
  assert.equal(binding.pluginVersion, '1.0.0');
  assert.deepEqual(binding.tools, [
    { toolId: 'tool.raster', version: '1.2.0', digest: 'sha256:' + '6'.repeat(64) },
  ]);
  assert.equal(binding.environment, providerA.environment);
  assert.equal(binding.packageDigest, providerA.packageDigest);
});

test('a semantic conflict removes the binding from the public view', () => {
  const { catalog, providerA } = baseCatalog();
  const claims = composeClaims();
  claims.source.unit = 'centimeter';
  const snapshot = snapshotOf(catalog, {
    allowed: [providerA],
    semantics: makeSemantics({
      declarations: [composeDeclaration(providerA, { ports: claims })],
    }),
    viewType: 'Host',
  });
  assert.equal(snapshot.bindings.length, 0);
  assert.equal(snapshot.contracts.length, 0);
  assert.equal(snapshot.types.length, 0);
  assert.equal(snapshot.exclusions.length, 1);
  assert.equal(snapshot.exclusions[0].code, CODES.unitMismatch);
  assert.equal(snapshot.exclusions[0].verdictType, 'NotApplicable');
});
