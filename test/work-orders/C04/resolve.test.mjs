import assert from 'node:assert/strict';
import test from 'node:test';
import { computeRef } from '../../../src/core/validators.mjs';
import { resolve, resolveWithExplanations } from '../../../src/registry/index.mjs';
import { CODES } from '../../../src/registry/codes.mjs';
import {
  baseCatalog,
  baseContracts,
  clone,
  composeClaims,
  composeDeclaration,
  composeOperator,
  composeProfile,
  convertOperator,
  makeDeclaration,
  makeManifest,
  makeNeed,
  makeOffer,
  makeOperator,
  makeProbe,
  makeProvider,
  makeSemantics,
  orderings,
  permuteCatalog,
  publishOperator,
  publishTask,
  rescaleOperator,
} from './fixtures.mjs';

const codesOf = (result) => (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);

function singleProviderContext() {
  const manifest = makeManifest('plugin.alpha', [
    makeOffer('offer.compose-a', composeOperator, ['feature.alpha']),
  ]);
  const provider = makeProvider(manifest, 'offer.compose-a');
  return {
    catalog: { contracts: baseContracts(), manifests: [manifest], providers: [provider] },
    manifest,
    provider,
  };
}

function resolveWith(overrides = {}, options = {}) {
  const context = singleProviderContext();
  const semantics = makeSemantics({
    declarations: [composeDeclaration(context.provider)],
    ...(overrides.semantics ?? {}),
  });
  const result = resolveWithExplanations(
    overrides.catalog ?? context.catalog,
    overrides.need ?? makeNeed(composeOperator),
    overrides.allowed ?? [context.provider],
    { semantics, ...options },
  );
  return { ...context, ...result };
}

test('two implementations of one contract produce a stable Choice', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const need = makeNeed(composeOperator);
  const baseline = resolve(catalog, need, [providerA, providerB]);
  assert.equal(baseline.statusType, 'Choice');
  assert.equal(baseline.candidates.length, 2);

  const manifestOrders = orderings(catalog.manifests);
  const providerOrders = orderings(catalog.providers);
  const allowOrders = orderings([providerA, providerB]);
  for (let index = 0; index < 4; index += 1) {
    const permuted = permuteCatalog(catalog, index);
    const resolution = resolve(
      permuted,
      need,
      allowOrders[index % allowOrders.length],
    );
    assert.deepEqual(resolution, baseline);
    assert.deepEqual(
      resolution.candidates.map((provider) => provider.offerId),
      baseline.candidates.map((provider) => provider.offerId),
    );
  }
  assert.ok(manifestOrders.length >= 2 && providerOrders.length >= 2);

  // The canonical order is the order of the provider identity, never the order
  // in which the arrays happened to be traversed.
  const sorted = [...baseline.candidates].sort((left, right) =>
    `${left.offerId}|${left.manifest}` < `${right.offerId}|${right.manifest}` ? -1 : 1,
  );
  assert.deepEqual(baseline.candidates, sorted);
});

test('resolve matches the three-argument host interface exactly', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const need = makeNeed(composeOperator);
  const direct = resolve(catalog, need, [providerA, providerB]);
  const explained = resolveWithExplanations(catalog, need, [providerA, providerB]);
  assert.deepEqual(direct, explained.resolution);
  assert.equal(explained.evaluated.considered, 2);
  assert.equal(explained.evaluated.ready, 2);
  assert.equal(explained.evaluated.exclusionCount, 0);
});

test('a pin binds the exact provider and never falls back to another candidate', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const pinned = resolve(catalog, makeNeed(composeOperator, [], { pin: providerB }), [providerA, providerB]);
  assert.equal(pinned.statusType, 'Bound');
  assert.deepEqual(pinned.provider, providerB);

  // Replacing the package under the same offer and environment is a new
  // binding; a pin still resolves to the exact binding it names.
  const replaced = { ...clone(providerB), packageDigest: 'sha256:' + '9'.repeat(64) };
  const replacedCatalog = clone(catalog);
  replacedCatalog.providers[1].packageDigest = replaced.packageDigest;
  const rebound = resolve(
    replacedCatalog,
    makeNeed(composeOperator, [], { pin: replaced }),
    [providerA, replaced],
  );
  assert.equal(rebound.statusType, 'Bound');
  assert.equal(rebound.provider.packageDigest, replaced.packageDigest);

  // Withdrawing the pinned binding is a gap, not a reason to pick another one.
  const withdrawn = resolve(
    { ...catalog, providers: [providerA] },
    makeNeed(composeOperator, [], { pin: providerB }),
    [providerA],
  );
  assert.equal(withdrawn.statusType, 'Missing');
  assert.deepEqual(codesOf(withdrawn), [CODES.pinUnavailable]);

  // A pin cannot bypass authorisation.
  const unauthorized = resolve(
    catalog,
    makeNeed(composeOperator, [], { pin: providerB }),
    [providerA],
  );
  assert.equal(unauthorized.statusType, 'Missing');
  assert.deepEqual(codesOf(unauthorized), [CODES.notAuthorized]);

  // The pinned binding may be excluded by an earlier stage; a pin does not
  // rescue it and does not substitute a different candidate.
  const probed = resolve(
    catalog,
    makeNeed(composeOperator, [], { pin: providerB }),
    [providerA, providerB],
    { probes: [makeProbe(providerB, 'Unavailable')] },
  );
  assert.equal(probed.statusType, 'Missing');
  assert.deepEqual(codesOf(probed), [CODES.environmentUnavailable]);
});

test('operator identity mismatches are refused instead of substituted', () => {
  const { catalog, providerA } = baseCatalog();
  const missing = resolve(
    catalog,
    makeNeed(makeOperator('fixture.unregistered', 'Compute', {}, {})),
    [providerA],
  );
  assert.equal(missing.statusType, 'Missing');
  assert.deepEqual(codesOf(missing), [CODES.operatorUnknown]);

  const futureVersion = makeOperator('fixture.compose', 'Compute', { source: {} }, {}, {
    version: '2.0.0',
  });
  const versionMismatch = resolve(catalog, makeNeed(futureVersion), [providerA]);
  assert.equal(versionMismatch.statusType, 'Missing');
  assert.deepEqual(codesOf(versionMismatch), [CODES.operatorVersion]);

  const staleDigest = makeNeed(composeOperator);
  staleDigest.operator.digest = 'sha256:' + '3'.repeat(64);
  const digestMismatch = resolve(catalog, staleDigest, [providerA]);
  assert.equal(digestMismatch.statusType, 'Missing');
  assert.deepEqual(codesOf(digestMismatch), [CODES.operatorDigest]);
});

test('features are a hard qualification gate', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const result = resolve(catalog, makeNeed(composeOperator, ['feature.alpha']), [providerA, providerB]);
  assert.equal(result.statusType, 'Bound');
  assert.equal(result.provider.offerId, 'offer.compose-a');

  const unsatisfied = resolve(
    catalog,
    makeNeed(composeOperator, ['feature.alpha', 'feature.delta']),
    [providerA, providerB],
  );
  assert.equal(unsatisfied.statusType, 'Missing');
  assert.deepEqual(codesOf(unsatisfied), [CODES.featureUnsatisfied, CODES.featureUnsatisfied]);
});

test('unknown and unavailable probes never yield a candidate', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const need = makeNeed(composeOperator);

  const unknown = resolve(catalog, need, [providerA, providerB], {
    probes: [makeProbe(providerA, 'Unknown'), makeProbe(providerB, 'Unknown')],
  });
  assert.equal(unknown.statusType, 'Missing');
  assert.deepEqual(codesOf(unknown), [CODES.environmentUnknown, CODES.environmentUnknown]);

  const unavailable = resolve(catalog, need, [providerA, providerB], {
    probes: [makeProbe(providerA, 'Unavailable'), makeProbe(providerB, 'Unavailable')],
  });
  assert.equal(unavailable.statusType, 'Missing');
  assert.deepEqual(codesOf(unavailable), [
    CODES.environmentUnavailable,
    CODES.environmentUnavailable,
  ]);

  const readyAndUnknown = resolve(catalog, need, [providerA, providerB], {
    probes: [makeProbe(providerA, 'Ready'), makeProbe(providerB, 'Unknown')],
  });
  assert.equal(readyAndUnknown.statusType, 'Bound');
  assert.equal(readyAndUnknown.provider.offerId, 'offer.compose-a');

  const conflicting = resolve(catalog, need, [providerA, providerB], {
    probes: [
      makeProbe(providerA, 'Ready'),
      makeProbe(providerA, 'Unavailable'),
      makeProbe(providerB, 'Unknown'),
    ],
  });
  assert.equal(conflicting.statusType, 'Missing');
  assert.deepEqual(codesOf(conflicting), [CODES.environmentConflict, CODES.environmentUnknown]);

  // The host may keep its own verification without a probe; the authorised
  // allow-list is already the set of verified ready candidates.
  const withoutProbes = resolve(catalog, need, [providerA]);
  assert.equal(withoutProbes.statusType, 'Bound');
});

test('authorisation is a whitelist, not a preference', () => {
  const { catalog, providerA } = baseCatalog();
  const result = resolve(catalog, makeNeed(composeOperator), []);
  assert.equal(result.statusType, 'Missing');
  assert.deepEqual(codesOf(result), [CODES.notAuthorized, CODES.notAuthorized]);

  const single = resolve(catalog, makeNeed(composeOperator), [providerA]);
  assert.equal(single.statusType, 'Bound');
  assert.equal(single.provider.offerId, 'offer.compose-a');

  // An authorised provider that the catalog never registered is a gap, never a
  // candidate: the allow-list cannot invent a binding.
  const unregistered = { ...clone(providerA), manifest: 'sha256:' + '4'.repeat(64) };
  const unknownManifest = resolve(catalog, makeNeed(composeOperator), [unregistered]);
  assert.equal(unknownManifest.statusType, 'Missing');
  assert.deepEqual(codesOf(unknownManifest), [
    CODES.manifestUnknown,
    CODES.notAuthorized,
    CODES.notAuthorized,
  ]);
});

test('a catalog that does not assemble yields a gap, not a candidate', () => {
  const { catalog, providerA } = baseCatalog();
  const conflicting = clone(catalog);
  const changed = clone(conflicting.manifests[0]);
  changed.offers[0].features = ['feature.other'];
  conflicting.manifests.push(changed);
  const result = resolve(conflicting, makeNeed(composeOperator), [providerA]);
  assert.equal(result.statusType, 'Missing');
  assert.deepEqual(codesOf(result), [CODES.manifestConflict]);

  const noProviders = resolve({ ...catalog, providers: [] }, makeNeed(composeOperator), []);
  assert.equal(noProviders.statusType, 'Missing');
  assert.deepEqual(codesOf(noProviders), [CODES.noProviders]);
});

test('authorised semantic metadata accepts a compatible binding and stays order independent', () => {
  const { catalog, providerA, providerB } = baseCatalog();
  const need = makeNeed(composeOperator);
  const declarations = [composeDeclaration(providerA), composeDeclaration(providerB)];
  const baseline = resolveWithExplanations(catalog, need, [providerA, providerB], {
    semantics: makeSemantics({ declarations }),
  });
  assert.equal(baseline.resolution.statusType, 'Choice');
  assert.deepEqual(baseline.exclusions, []);
  assert.deepEqual(baseline.gates, []);

  for (const ordering of orderings(declarations)) {
    const shuffled = resolveWithExplanations(catalog, need, [providerB, providerA], {
      semantics: makeSemantics({ declarations: ordering }),
    });
    assert.deepEqual(shuffled.resolution, baseline.resolution);
  }
});

test('a provider without an authorised declaration is a Missing blocker', () => {
  const { resolution, exclusions } = resolveWith({ semantics: { declarations: [] } });
  assert.equal(resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(resolution), [CODES.declarationMissing]);
  assert.equal(exclusions[0].verdictType, 'Missing');
  assert.equal(exclusions[0].stageType, 'Compatibility');

  const oneOfTwo = baseCatalog();
  const partial = resolveWithExplanations(
    oneOfTwo.catalog,
    makeNeed(composeOperator),
    [oneOfTwo.providerA, oneOfTwo.providerB],
    { semantics: makeSemantics({ declarations: [composeDeclaration(oneOfTwo.providerA)] }) },
  );
  assert.equal(partial.resolution.statusType, 'Bound');
  assert.equal(partial.resolution.provider.offerId, 'offer.compose-a');
  assert.deepEqual(partial.exclusions.map((entry) => entry.code), [CODES.declarationMissing]);
});

test('a stale or incomplete semantic profile is an Unknown blocker', () => {
  const staleProfile = composeProfile();
  staleProfile.operators['fixture.compose@1.0.0'].semantics = 'sha256:' + '4'.repeat(64);
  const stale = resolveWith({ semantics: { profile: staleProfile } });
  assert.equal(stale.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(stale.resolution), [CODES.profileStale]);
  assert.equal(stale.gates[0].verdictType, 'Unknown');

  const incompleteProfile = composeProfile();
  delete incompleteProfile.operators['fixture.compose@1.0.0'];
  const incomplete = resolveWith({ semantics: { profile: incompleteProfile } });
  assert.equal(incomplete.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(incomplete.resolution), [CODES.profileIncomplete]);

  const wrongPortType = composeProfile();
  wrongPortType.operators['fixture.compose@1.0.0'].ports.source.type.version = '2.0.0';
  const portMismatch = resolveWith({ semantics: { profile: wrongPortType } });
  assert.equal(portMismatch.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(portMismatch.resolution), [CODES.portMismatch]);
  assert.equal(portMismatch.gates[0].verdictType, 'Unknown');
});

test('a unit mismatch without a registered conversion is NotApplicable', () => {
  const { resolution, exclusions, gates } = resolveWith({
    semantics: {
      profile: composeProfile(),
      task: {
        maxEffectType: 'Compute',
        inputs: {
          source: {
            unit: 'centimeter',
            conventions: { handedness: 'right', upAxis: 'Y' },
            modalities: ['image'],
          },
        },
      },
    },
  });
  assert.equal(resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(resolution), [CODES.inputUnit]);
  assert.equal(gates[0].verdictType, 'NotApplicable');
  assert.match(gates[0].message, /no registered conversion/);
  assert.deepEqual(exclusions, []);
});

test('an explicit conversion is used only when its operator is registered', () => {
  const manifest = makeManifest('plugin.rescale', [
    makeOffer('offer.rescale', rescaleOperator, []),
  ]);
  const provider = makeProvider(manifest, 'offer.rescale');
  const catalog = { contracts: baseContracts(), manifests: [manifest], providers: [provider] };
  const declaration = makeDeclaration(provider, rescaleOperator, {
    ports: { source: { unit: 'meter' }, candidate: { unit: 'meter' } },
  });
  const semantics = makeSemantics({
    task: { maxEffectType: 'Compute', inputs: { source: { unit: 'centimeter' } } },
    declarations: [declaration],
  });

  const converted = resolveWithExplanations(catalog, makeNeed(rescaleOperator), [provider], {
    semantics,
  });
  assert.equal(converted.resolution.statusType, 'Bound');
  const conversionGate = converted.gates.find((gate) => gate.code === CODES.conversionRequired);
  assert.equal(conversionGate.verdictType, 'Satisfied');
  assert.deepEqual(converted.conversions, [
    { conversionId: 'conversion.centimeter-meter', operator: computeRef(convertOperator) },
  ]);

  // With the conversion operator removed from the contract set, the same input
  // is not convertible and the resolution refuses to pretend otherwise.
  const withoutConversionOperator = clone(catalog);
  withoutConversionOperator.contracts.operators = withoutConversionOperator.contracts.operators.filter(
    (operator) => operator.id !== 'fixture.convert-units',
  );
  const refused = resolveWithExplanations(
    withoutConversionOperator,
    makeNeed(rescaleOperator),
    [provider],
    { semantics },
  );
  assert.equal(refused.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(refused.resolution), [CODES.inputUnit]);
  assert.deepEqual(refused.conversions, []);
});

test('provider-declared units, conventions and modalities are checked precisely', () => {
  const centimeterClaims = composeClaims();
  centimeterClaims.source.unit = 'centimeter';
  const unitMismatch = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: centimeterClaims })] },
  });
  assert.equal(unitMismatch.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(unitMismatch.resolution), [CODES.unitMismatch]);
  assert.equal(unitMismatch.exclusions[0].verdictType, 'NotApplicable');
  assert.equal(unitMismatch.exclusions[0].port, 'source');

  const missingUnit = composeClaims();
  delete missingUnit.source.unit;
  const unitUndeclared = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: missingUnit })] },
  });
  assert.equal(unitUndeclared.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(unitUndeclared.resolution), [CODES.unitUndeclared]);
  assert.equal(unitUndeclared.exclusions[0].verdictType, 'Missing');

  const noHandedness = composeClaims();
  delete noHandedness.source.conventions.handedness;
  const conventionMissing = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: noHandedness })] },
  });
  assert.equal(conventionMissing.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(conventionMissing.resolution), [CODES.conventionUndeclared]);
  assert.equal(conventionMissing.exclusions[0].requirementId, 'handedness');
  assert.equal(conventionMissing.exclusions[0].verdictType, 'Missing');

  const wrongUpAxis = composeClaims();
  wrongUpAxis.source.conventions.upAxis = 'Z';
  const conventionMismatch = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: wrongUpAxis })] },
  });
  assert.equal(conventionMismatch.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(conventionMismatch.resolution), [CODES.conventionMismatch]);
  assert.equal(conventionMismatch.exclusions[0].verdictType, 'NotApplicable');

  const noModality = composeClaims();
  delete noModality.source.modalities;
  const modalityMissing = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: noModality })] },
  });
  assert.equal(modalityMissing.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(modalityMissing.resolution), [CODES.modalityUndeclared]);
  assert.equal(modalityMissing.exclusions[0].verdictType, 'Missing');

  const depthOnly = composeClaims();
  depthOnly.source.modalities = ['depth-map'];
  const modalityMismatch = resolveWith({
    semantics: { declarations: [composeDeclaration(singleProviderContext().provider, { ports: depthOnly })] },
  });
  assert.equal(modalityMismatch.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(modalityMismatch.resolution), [CODES.modalityMismatch]);
  assert.equal(modalityMismatch.exclusions[0].verdictType, 'NotApplicable');
});

test('a declaration authored against another definition is an Unknown blocker', () => {
  const context = singleProviderContext();
  const stale = composeDeclaration(context.provider, {
    contract: computeRef(publishOperator),
  });
  const result = resolveWith({
    catalog: context.catalog,
    semantics: { declarations: [stale] },
  });
  assert.equal(result.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(result.resolution), [CODES.declarationStale]);
  assert.equal(result.exclusions[0].verdictType, 'Unknown');
});

test('the authorised side-effect ceiling is enforced before matching', () => {
  const manifest = makeManifest('plugin.publisher', [
    makeOffer('offer.publish', publishOperator, []),
  ]);
  const provider = makeProvider(manifest, 'offer.publish');
  const catalog = { contracts: baseContracts(), manifests: [manifest], providers: [provider] };
  const declaration = makeDeclaration(provider, publishOperator, {
    ports: { candidate: { unit: 'meter', conventions: { handedness: 'right', upAxis: 'Y' } } },
  });

  const allowed = resolveWithExplanations(
    catalog,
    makeNeed(publishOperator),
    [provider],
    {
      semantics: makeSemantics({
        task: { ...publishTask(), maxEffectType: 'Publish' },
        declarations: [declaration],
      }),
    },
  );
  assert.equal(allowed.resolution.statusType, 'Bound');

  const exceeded = resolveWithExplanations(
    catalog,
    makeNeed(publishOperator),
    [provider],
    {
      semantics: makeSemantics({
        task: { ...publishTask(), maxEffectType: 'Compute' },
        declarations: [declaration],
      }),
    },
  );
  assert.equal(exceeded.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(exceeded.resolution), [CODES.effectExceeded]);
  assert.equal(exceeded.gates[0].verdictType, 'NotApplicable');

  const policy = resolve(catalog, makeNeed(publishOperator), [provider], {
    policy: { allowedEffectTypes: ['Compute'] },
  });
  assert.equal(policy.statusType, 'Missing');
  assert.deepEqual(codesOf(policy), [CODES.effectNotAllowed]);

  const computeAllowsPublish = resolve(catalog, makeNeed(publishOperator), [provider], {
    policy: { allowedEffectTypes: ['Compute', 'Observe', 'Publish'] },
  });
  assert.equal(computeAllowsPublish.statusType, 'Bound');
});

test('tool versions, parameters and preconditions are bounded by declaration', () => {
  const context = singleProviderContext();
  const task = {
    ...composeTaskForTools(),
  };
  const declared = composeDeclaration(context.provider, {
    assumptions: ['scene.staged'],
    tools: { 'tool.raster': { version: '1.2.0', digest: 'sha256:' + '7'.repeat(64) } },
    parameters: { 'parameter.budget': 50 },
  });

  const good = resolveWith({
    catalog: context.catalog,
    semantics: { task, declarations: [declared] },
  });
  assert.equal(good.resolution.statusType, 'Bound');

  const noAssumption = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [composeDeclaration(context.provider, { ...declared, assumptions: [] })],
    },
  });
  assert.deepEqual(codesOf(noAssumption.resolution), [CODES.assumptionUndeclared]);
  assert.equal(noAssumption.exclusions[0].verdictType, 'Missing');

  const unknownTool = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [composeDeclaration(context.provider, { ...declared, tools: {} })],
    },
  });
  assert.deepEqual(codesOf(unknownTool.resolution), [CODES.toolUndeclared]);

  const wrongToolVersion = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [
        composeDeclaration(context.provider, {
          ...declared,
          tools: { 'tool.raster': { version: '1.3.0', digest: 'sha256:' + '7'.repeat(64) } },
        }),
      ],
    },
  });
  assert.deepEqual(codesOf(wrongToolVersion.resolution), [CODES.toolVersion]);
  assert.equal(wrongToolVersion.exclusions[0].verdictType, 'NotApplicable');

  const wrongToolDigest = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [
        composeDeclaration(context.provider, {
          ...declared,
          tools: { 'tool.raster': { version: '1.2.0', digest: 'sha256:' + '8'.repeat(64) } },
        }),
      ],
    },
  });
  assert.deepEqual(codesOf(wrongToolDigest.resolution), [CODES.toolDigest]);

  const missingParameter = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [composeDeclaration(context.provider, { ...declared, parameters: {} })],
    },
  });
  assert.deepEqual(codesOf(missingParameter.resolution), [CODES.parameterUndeclared]);
  assert.equal(missingParameter.exclusions[0].verdictType, 'Missing');

  const beyondBound = resolveWith({
    catalog: context.catalog,
    semantics: {
      task,
      declarations: [composeDeclaration(context.provider, { ...declared, parameters: { 'parameter.budget': 500 } })],
    },
  });
  assert.deepEqual(codesOf(beyondBound.resolution), [CODES.parameterBound]);
  assert.equal(beyondBound.exclusions[0].verdictType, 'NotApplicable');
});

function composeTaskForTools() {
  return {
    maxEffectType: 'Compute',
    inputs: {
      source: {
        unit: 'meter',
        conventions: { handedness: 'right', upAxis: 'Y' },
        modalities: ['image'],
      },
    },
    assumptions: ['scene.staged'],
    tools: { 'tool.raster': { version: '1.2.0', digest: 'sha256:' + '7'.repeat(64) } },
    parameters: { 'parameter.budget': { boundType: 'Maximum', value: 100 } },
  };
}

test('every exclusion carries one of the three verdicts and a locatable stage', () => {
  const context = singleProviderContext();
  const claims = composeClaims();
  claims.source.unit = 'centimeter';
  delete claims.candidate;
  const result = resolveWith({
    catalog: context.catalog,
    semantics: { declarations: [composeDeclaration(context.provider, { ports: claims })] },
  });
  assert.equal(result.resolution.statusType, 'Missing');
  assert.ok(result.exclusions.length >= 2);
  const verdicts = new Set(['NotApplicable', 'Missing', 'Unknown']);
  for (const exclusion of result.exclusions) {
    assert.ok(verdicts.has(exclusion.verdictType));
    assert.ok(exclusion.stageType.length > 0);
    assert.equal(exclusion.diagnostic.code, exclusion.code);
    assert.equal(exclusion.providerKey, exclusion.provider.offerId + '|' + exclusion.provider.manifest + '|' + exclusion.provider.environment + '|' + exclusion.provider.packageDigest);
  }
  assert.deepEqual(
    [...new Set(result.exclusions.map((entry) => entry.code))].sort(),
    [CODES.portUndeclared, CODES.unitMismatch].sort(),
  );
});

test('identical outward port shapes never imply semantic compatibility', () => {
  const types = baseContracts().types;
  const scene = types.find((definition) => definition.id === 'fixture.scene');
  const candidate = types.find((definition) => definition.id === 'fixture.candidate');
  assert.equal(scene.storageType, 'Artifact');
  assert.equal(candidate.storageType, 'Artifact');

  // Both ports are Artifacts, so a shape comparison would call them equal. The
  // unit assertion still runs and still refuses the binding.
  const claims = composeClaims();
  claims.candidate.unit = 'centimeter';
  const result = resolveWith({
    semantics: {
      declarations: [composeDeclaration(singleProviderContext().provider, { ports: claims })],
    },
  });
  assert.equal(result.resolution.statusType, 'Missing');
  assert.deepEqual(codesOf(result.resolution), [CODES.unitMismatch]);
  assert.equal(result.exclusions[0].port, 'candidate');
  assert.match(result.exclusions[0].message, /centimeter/);
  assert.match(result.exclusions[0].message, /meter/);
});

test('invalid host options are configuration errors, not silent gaps', () => {
  const { catalog, providerA } = baseCatalog();
  const isOptionsError = (error) => error.code === CODES.options;
  assert.throws(
    () => resolve(catalog, makeNeed(composeOperator), [providerA], { retries: 3 }),
    isOptionsError,
  );
  assert.throws(
    () =>
      resolve(catalog, makeNeed(composeOperator), [providerA], {
        policy: { allowedEffectTypes: ['Paint'] },
      }),
    isOptionsError,
  );

  // A malformed probe record is recorded as a warning and ignored; it must not
  // become a silent "ready" claim.
  const explained = resolveWithExplanations(
    catalog,
    makeNeed(composeOperator),
    [providerA],
    { probes: [{ offerId: 'offer.compose-a', availabilityType: 'Eventually' }] },
  );
  assert.equal(explained.resolution.statusType, 'Bound');
  assert.ok(
    explained.gates.some(
      (gate) => gate.code === CODES.probeInvalid && gate.severityType === 'Warning',
    ),
  );
});

test('two declarations for one binding are rejected as ambiguous', () => {
  const context = singleProviderContext();
  const semantics = makeSemantics({
    declarations: [composeDeclaration(context.provider), composeDeclaration(context.provider)],
  });
  assert.throws(
    () =>
      resolveWithExplanations(context.catalog, makeNeed(composeOperator), [context.provider], {
        semantics,
      }),
    (error) => error.code === CODES.declarationDuplicate,
  );
});

test('a dynamically registered operator resolves without new matching code', () => {
  const operator = makeOperator('fixture.annotate', 'Compute', {}, {});
  const manifest = makeManifest('plugin.gamma', [makeOffer('offer.annotate', operator, [])]);
  const provider = makeProvider(manifest, 'offer.annotate');
  const contracts = baseContracts();
  contracts.operators = [...contracts.operators, operator];
  const catalog = { contracts, manifests: [manifest], providers: [provider] };
  const result = resolve(catalog, makeNeed(operator), [provider]);
  assert.equal(result.statusType, 'Bound');
  assert.deepEqual(result.provider, provider);
});
