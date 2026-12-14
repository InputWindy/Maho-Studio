import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { assemble, createRegistry } from '../../../src/registry/index.mjs';
import { CODES } from '../../../src/registry/codes.mjs';
import {
  annotateOperator,
  baseCatalog,
  baseContracts,
  clone,
  composeOperator,
  composeProfile,
  featureSet,
  makeManifest,
  makeOffer,
  makeProvider,
  publishOperator,
  reportType,
} from './fixtures.mjs';

const failureCodes = (catalog) => {
  const result = assemble(catalog);
  assert.equal(result.statusType, 'Rejected');
  return result.diagnostics.map((diagnostic) => diagnostic.code);
};

const oneProviderCatalog = () => {
  const manifest = makeManifest('plugin.alpha', [
    makeOffer('offer.compose', composeOperator, ['feature.alpha']),
  ]);
  const provider = makeProvider(manifest, 'offer.compose');
  return {
    catalog: {
      contracts: baseContracts(),
      manifests: [manifest],
      providers: [provider],
    },
    manifest,
    provider,
  };
};

test('assemble accepts a valid catalog and returns a frozen normalised copy', () => {
  const { catalog } = baseCatalog();
  const snapshot = clone(catalog);
  const result = assemble(catalog);
  assert.equal(result.statusType, 'Ok');
  const value = result.value;

  assert.equal(Object.isFrozen(value), true);
  assert.equal(Object.isFrozen(value.contracts.types), true);
  assert.equal(Object.isFrozen(value.manifests), true);
  assert.equal(Object.isFrozen(value.providers[0]), true);

  const pluginIds = value.manifests.map((manifest) => manifest.pluginId);
  assert.deepEqual(pluginIds, [...pluginIds].sort());
  const operatorIds = value.contracts.operators.map((operator) => operator.id);
  assert.deepEqual(operatorIds, [...operatorIds].sort());

  // The caller keeps its own mutable copy: assembly never aliases its input.
  assert.equal(Object.isFrozen(catalog.manifests[0]), false);
  assert.notEqual(value.manifests[0], catalog.manifests[0]);
  assert.deepEqual(catalog, snapshot);
});

test('assemble delegates contract-set validation to src/core', () => {
  const { catalog } = baseCatalog();
  const conflicting = clone(catalog);
  conflicting.contracts.types.push({
    ...clone(conflicting.contracts.types[0]),
    semantics: 'sha256:' + 'a'.repeat(64),
  });
  assert.deepEqual(failureCodes(conflicting), ['contracts.conflicting-definition']);

  const unknownType = clone(catalog);
  unknownType.contracts.operators[0].inputs.source.type.version = '9.0.0';
  assert.deepEqual(failureCodes(unknownType), ['contracts.unknown-type']);
});

test('assemble rejects closed-object violations on the catalog and its manifests', () => {
  const { catalog } = baseCatalog();
  const extraCatalogField = clone(catalog);
  extraCatalogField.revision = 1;
  assert.deepEqual(failureCodes(extraCatalogField), [CODES.unknownField]);

  const missingContracts = clone(catalog);
  delete missingContracts.contracts;
  assert.deepEqual(failureCodes(missingContracts), [CODES.missingField]);

  const unknownManifestField = clone(catalog);
  unknownManifestField.manifests[0].channel = 'stable';
  assert.deepEqual(failureCodes(unknownManifestField), [CODES.unknownField]);

  const missingManifestField = clone(catalog);
  delete missingManifestField.manifests[0].protocols;
  assert.deepEqual(failureCodes(missingManifestField), [CODES.missingField]);

  const nullCheckpoint = clone(catalog);
  nullCheckpoint.manifests[0].offers[0].checkpoint = null;
  assert.deepEqual(failureCodes(nullCheckpoint), [CODES.nullField]);

  const accessorManifest = clone(catalog);
  Object.defineProperty(accessorManifest.manifests[0], 'offers', {
    enumerable: true,
    configurable: true,
    get: () => catalog.manifests[0].offers,
  });
  assert.deepEqual(failureCodes(accessorManifest), [CODES.accessor]);
});

test('assemble requires the frozen protocol and at least one offer', () => {
  const { catalog } = baseCatalog();
  const wrongProtocol = clone(catalog);
  wrongProtocol.manifests[0].protocols = ['studio.operator/2.0'];
  assert.deepEqual(failureCodes(wrongProtocol), [CODES.protocolUnsupported]);

  const repeatedProtocol = clone(catalog);
  repeatedProtocol.manifests[0].protocols.push('studio.operator/1.0');
  assert.deepEqual(failureCodes(repeatedProtocol), [CODES.protocolUnsupported]);

  const noOffers = clone(catalog);
  noOffers.manifests[0].offers = [];
  assert.deepEqual(failureCodes(noOffers), [CODES.offersEmpty]);
});

test('assemble enforces offer identity, operator identity and commit semantics', () => {
  const { catalog } = baseCatalog();
  const duplicateOffer = clone(catalog);
  duplicateOffer.manifests[0].offers.push(clone(duplicateOffer.manifests[0].offers[0]));
  assert.ok(failureCodes(duplicateOffer).includes(CODES.offerDuplicate));

  const unknownOperator = clone(catalog);
  unknownOperator.manifests[0].offers[0].operator.id = 'fixture.unregistered';
  assert.deepEqual(failureCodes(unknownOperator), [CODES.offerOperatorUnknown]);

  const staleOperatorDigest = clone(catalog);
  staleOperatorDigest.manifests[0].offers[0].operator.digest = 'sha256:' + 'b'.repeat(64);
  assert.deepEqual(failureCodes(staleOperatorDigest), [CODES.offerOperatorDigest]);

  const computeWithConditional = clone(catalog);
  computeWithConditional.manifests[0].offers[0].commitType = 'Conditional';
  assert.deepEqual(failureCodes(computeWithConditional), [CODES.offerCommitType]);

  const publishWithoutCondition = clone(catalog);
  const publishManifest = makeManifest('plugin.publisher', [
    makeOffer('offer.publish', publishOperator, [], { commitType: 'None' }),
  ]);
  publishWithoutCondition.manifests = [publishManifest];
  publishWithoutCondition.providers = [makeProvider(publishManifest, 'offer.publish')];
  assert.deepEqual(failureCodes(publishWithoutCondition), [CODES.offerCommitType]);
});

test('assemble rejects unordered feature sets and unknown repeatability', () => {
  const { catalog } = baseCatalog();
  const ordered = clone(catalog);
  ordered.manifests[0].offers[0].features = featureSet(['feature.alpha']);
  assert.equal(assemble(ordered).statusType, 'Ok');

  const unordered = clone(catalog);
  unordered.manifests[0].offers[0].features = ['feature.beta', 'feature.alpha'];
  assert.deepEqual(failureCodes(unordered), [CODES.featureSet]);

  const duplicate = clone(catalog);
  duplicate.manifests[0].offers[0].features = ['feature.alpha', 'feature.alpha'];
  assert.deepEqual(failureCodes(duplicate), [CODES.featureSet]);

  const badRepeatability = clone(catalog);
  badRepeatability.manifests[0].offers[0].repeatabilityType = 'Usually';
  assert.deepEqual(failureCodes(badRepeatability), [CODES.repeatabilityType]);
});

test('assemble validates checkpoints against the contract set', () => {
  const { catalog } = baseCatalog();
  const valid = clone(catalog);
  valid.manifests[0].offers[0].checkpoint = computeRef(reportType);
  // Changing the manifest changes its digest, so the provider must be re-bound.
  valid.providers[0].manifest = canonicalDigest(valid.manifests[0]);
  assert.equal(assemble(valid).statusType, 'Ok');

  const unknown = clone(catalog);
  unknown.manifests[0].offers[0].checkpoint = {
    id: 'fixture.missing',
    version: '1.0.0',
    digest: 'sha256:' + 'c'.repeat(64),
  };
  assert.deepEqual(failureCodes(unknown), [CODES.checkpointType]);

  const staleDigest = clone(catalog);
  staleDigest.manifests[0].offers[0].checkpoint = {
    id: 'fixture.report',
    version: '1.0.0',
    digest: 'sha256:' + 'd'.repeat(64),
  };
  assert.deepEqual(failureCodes(staleDigest), [CODES.checkpointType]);
});

test('assemble collapses identical manifests and rejects conflicting ones', () => {
  const { catalog } = baseCatalog();
  const duplicated = clone(catalog);
  duplicated.manifests.push(clone(duplicated.manifests[0]));
  const result = assemble(duplicated);
  assert.equal(result.statusType, 'Ok');
  assert.equal(result.value.manifests.length, catalog.manifests.length);

  const conflicting = clone(catalog);
  const changed = clone(conflicting.manifests[0]);
  changed.offers[0].features = featureSet(['feature.gamma']);
  conflicting.manifests.push(changed);
  assert.deepEqual(failureCodes(conflicting), [CODES.manifestConflict]);
});

test('assemble validates providers against registered manifests and offers', () => {
  const { catalog } = oneProviderCatalog();
  const unknownManifest = clone(catalog);
  unknownManifest.providers[0].manifest = 'sha256:' + 'e'.repeat(64);
  assert.deepEqual(failureCodes(unknownManifest), [CODES.providerManifest]);

  const malformedDigest = clone(catalog);
  malformedDigest.providers[0].environment = 'sha256:xyz';
  assert.deepEqual(failureCodes(malformedDigest), [CODES.digest]);

  const unknownOffer = clone(catalog);
  unknownOffer.providers[0].offerId = 'offer.unregistered';
  assert.deepEqual(failureCodes(unknownOffer), [CODES.providerOffer]);

  const extraField = clone(catalog);
  extraField.providers[0].label = 'primary';
  assert.deepEqual(failureCodes(extraField), [CODES.unknownField]);

  assert.equal(assemble({ ...catalog, providers: [] }).statusType, 'Ok');
});

test('assemble deduplicates identical providers and rejects ambiguous ones', () => {
  const { catalog } = oneProviderCatalog();
  const duplicated = clone(catalog);
  duplicated.providers.push(clone(duplicated.providers[0]));
  const result = assemble(duplicated);
  assert.equal(result.statusType, 'Ok');
  assert.equal(result.value.providers.length, 1);

  const ambiguous = clone(catalog);
  const rebuilt = clone(ambiguous.providers[0]);
  rebuilt.packageDigest = 'sha256:' + 'f'.repeat(64);
  ambiguous.providers.push(rebuilt);
  assert.deepEqual(failureCodes(ambiguous), [CODES.providerConflict]);

  const otherEnvironment = clone(catalog);
  const moved = clone(otherEnvironment.providers[0]);
  moved.environment = 'sha256:' + '1'.repeat(64);
  otherEnvironment.providers.push(moved);
  const movedResult = assemble(otherEnvironment);
  assert.equal(movedResult.statusType, 'Ok');
  assert.equal(movedResult.value.providers.length, 2);
});

test('assemble accepts a dynamically registered contract without new matching code', () => {
  const manifest = makeManifest('plugin.gamma', [
    makeOffer('offer.annotate', annotateOperator, ['feature.note']),
  ]);
  const provider = makeProvider(manifest, 'offer.annotate');
  const contracts = baseContracts();
  contracts.operators = [...contracts.operators, annotateOperator];
  const catalog = { contracts, manifests: [manifest], providers: [provider] };

  const result = assemble(catalog);
  assert.equal(result.statusType, 'Ok');
  assert.equal(result.value.manifests.length, 1);
  assert.equal(result.value.providers.length, 1);
  assert.ok(
    result.value.contracts.operators.some((operator) => operator.id === 'fixture.annotate'),
  );

  // The semantic profile is data as well; the registry never learns these names.
  const profile = composeProfile();
  profile.operators['fixture.annotate@1.0.0'] = {
    semantics: annotateOperator.semantics,
    ports: {},
  };
  assert.equal(profile.operators['fixture.annotate@1.0.0'].semantics, annotateOperator.semantics);
});

test('createRegistry exposes the host Registry interface and stays stateless', () => {
  const registry = createRegistry();
  assert.equal(Object.isFrozen(registry), true);
  assert.deepEqual(Object.keys(registry).sort(), ['assemble', 'resolve']);
  const { catalog } = baseCatalog();
  assert.equal(registry.assemble(catalog).statusType, 'Ok');
  assert.equal(registry.assemble(null).statusType, 'Rejected');
});
