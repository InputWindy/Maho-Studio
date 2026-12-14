// Synthetic fixtures for the C04 registry suites.
//
// Nothing here names a model, a vendor, a price or a real tool: the fixtures
// exercise contract identity, authorisation, environment and semantics only.
// Every fixture is rebuilt per call so a test can mutate its own copy without
// affecting another case.

import { canonicalDigest, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';

export const clone = (value) => structuredClone(value);
export const hex = (letter) => `sha256:${letter.repeat(64)}`;
export const digestOf = (text) => sha256Utf8(text);

export function makeType(id, shape, storageType = 'Inline') {
  const definition = {
    id,
    version: '1.0.0',
    semantics: sha256Utf8(`type-semantics:${id}`),
    storageType,
  };
  if (storageType === 'Inline') definition.shape = shape;
  return definition;
}

export function makeOperator(id, effectType, inputs, outputs, options = {}) {
  const version = options.version ?? '1.0.0';
  return {
    id,
    version,
    semantics: sha256Utf8(options.semanticsText ?? `operator-semantics:${id}@${version}`),
    inputs,
    outputs,
    effectType,
  };
}

export const port = (definition, optional = false) => ({ type: computeRef(definition), optional });

export const sceneType = makeType('fixture.scene', null, 'Artifact');
export const candidateType = makeType('fixture.candidate', null, 'Artifact');
export const reportType = makeType('fixture.report', {
  shapeType: 'Record',
  fields: { note: { shapeType: 'Text' }, count: { shapeType: 'Integer' } },
  optional: ['count'],
});
export const noteType = makeType('fixture.note', { shapeType: 'Text' });

export const composeOperator = makeOperator(
  'fixture.compose',
  'Compute',
  { source: port(sceneType) },
  { candidate: port(candidateType) },
);
export const publishOperator = makeOperator(
  'fixture.publish',
  'Publish',
  { candidate: port(candidateType) },
  { receipt: port(reportType) },
);
export const observeOperator = makeOperator(
  'fixture.observe',
  'Observe',
  { source: port(sceneType) },
  { observation: port(reportType) },
);
export const convertOperator = makeOperator(
  'fixture.convert-units',
  'Compute',
  { source: port(sceneType) },
  { candidate: port(candidateType) },
  { semanticsText: 'operator-semantics:fixture.convert-units' },
);
export const rescaleOperator = makeOperator(
  'fixture.rescale',
  'Compute',
  { source: port(sceneType) },
  { candidate: port(candidateType) },
  { semanticsText: 'operator-semantics:fixture.rescale' },
);
export const annotateOperator = makeOperator(
  'fixture.annotate',
  'Compute',
  { note: port(noteType) },
  { note: port(noteType) },
  { semanticsText: 'operator-semantics:fixture.annotate' },
);

export function baseContracts() {
  return {
    types: [sceneType, candidateType, reportType, noteType],
    operators: [composeOperator, publishOperator, observeOperator, convertOperator, rescaleOperator],
  };
}

const rightHanded = () => ({ handedness: 'right', upAxis: 'Y' });

// The authorised semantic profile. It is data, not code: the registry never
// learns that "meter", "right" or "image" mean anything.
export function composeProfile() {
  return {
    profileId: 'profile.registry',
    version: '1.0.0',
    operators: {
      'fixture.compose@1.0.0': {
        semantics: composeOperator.semantics,
        ports: {
          source: {
            type: computeRef(sceneType),
            unit: 'meter',
            conventions: rightHanded(),
            modalities: ['depth-map', 'image'],
          },
          candidate: {
            type: computeRef(candidateType),
            unit: 'meter',
            conventions: rightHanded(),
          },
        },
      },
      'fixture.publish@1.0.0': {
        semantics: publishOperator.semantics,
        ports: {
          candidate: {
            type: computeRef(candidateType),
            unit: 'meter',
            conventions: rightHanded(),
          },
        },
      },
      'fixture.observe@1.0.0': {
        semantics: observeOperator.semantics,
        ports: {
          source: {
            type: computeRef(sceneType),
            unit: 'meter',
            conventions: rightHanded(),
            modalities: ['depth-map', 'image'],
          },
        },
      },
      'fixture.rescale@1.0.0': {
        semantics: rescaleOperator.semantics,
        ports: {
          source: { type: computeRef(sceneType), unit: 'meter' },
          candidate: { type: computeRef(candidateType), unit: 'meter' },
        },
      },
    },
    conversions: [
      {
        conversionId: 'conversion.centimeter-meter',
        from: { unit: 'centimeter' },
        to: { unit: 'meter' },
        operator: computeRef(convertOperator),
      },
    ],
  };
}

export const composeTask = () => ({
  maxEffectType: 'Compute',
  inputs: {
    source: {
      unit: 'meter',
      conventions: rightHanded(),
      modalities: ['image'],
    },
  },
});

export const publishTask = () => ({
  maxEffectType: 'Publish',
  inputs: {
    candidate: { unit: 'meter', conventions: rightHanded() },
  },
});

export function composeClaims() {
  return {
    source: {
      unit: 'meter',
      conventions: rightHanded(),
      modalities: ['depth-map', 'image'],
    },
    candidate: { unit: 'meter', conventions: rightHanded() },
  };
}

export function makeManifest(pluginId, offers, version = '1.0.0') {
  return { pluginId, version, protocols: ['studio.operator/1.0'], offers };
}

export function featureSet(features) {
  return [...new Set(features)].sort();
}

export function makeOffer(offerId, operatorDefinition, features = [], overrides = {}) {
  return {
    offerId,
    operator: computeRef(operatorDefinition),
    features: featureSet(features),
    repeatabilityType: 'Deterministic',
    commitType: operatorDefinition.effectType === 'Publish' ? 'Conditional' : 'None',
    ...overrides,
  };
}

export function makeProvider(manifest, offerId, options = {}) {
  return {
    manifest: canonicalDigest(manifest),
    packageDigest: options.packageDigest ?? sha256Utf8(`package:${manifest.pluginId}:${offerId}`),
    offerId,
    environment: options.environment ?? sha256Utf8(`environment:${manifest.pluginId}`),
  };
}

export function makeProbe(provider, availabilityType = 'Ready') {
  return {
    offerId: provider.offerId,
    availabilityType,
    environment: provider.environment,
    diagnostics: [],
  };
}

export function makeNeed(operatorDefinition, features = [], options = {}) {
  const need = { operator: computeRef(operatorDefinition), features: featureSet(features) };
  if (options.pin) need.pin = clone(options.pin);
  return need;
}

export function makeDeclaration(provider, operatorDefinition, overrides = {}) {
  return {
    provider: clone(provider),
    contract: computeRef(operatorDefinition),
    ports: {},
    assumptions: [],
    tools: {},
    parameters: {},
    ...overrides,
  };
}

export function composeDeclaration(provider, overrides = {}) {
  return makeDeclaration(provider, composeOperator, { ports: composeClaims(), ...overrides });
}

// Two authorised providers of the same contract, in two plugins.
export function baseCatalog() {
  const manifestA = makeManifest('plugin.alpha', [
    makeOffer('offer.compose-a', composeOperator, ['feature.alpha']),
  ]);
  const manifestB = makeManifest('plugin.beta', [
    makeOffer('offer.compose-b', composeOperator, ['feature.beta']),
  ]);
  const providerA = makeProvider(manifestA, 'offer.compose-a');
  const providerB = makeProvider(manifestB, 'offer.compose-b');
  return {
    catalog: {
      contracts: baseContracts(),
      manifests: [manifestA, manifestB],
      providers: [providerA, providerB],
    },
    manifestA,
    manifestB,
    providerA,
    providerB,
  };
}

export function makeSemantics(overrides = {}) {
  return {
    profile: composeProfile(),
    task: composeTask(),
    declarations: [],
    ...overrides,
  };
}

// Deterministic reorderings: rotations plus the reversal. No randomness, so a
// failure is reproducible.
export function orderings(items) {
  const result = [];
  for (let offset = 0; offset < items.length; offset += 1) {
    result.push([...items.slice(offset), ...items.slice(0, offset)]);
  }
  result.push([...items].reverse());
  const unique = new Map();
  for (const ordering of result) {
    const key = ordering
      .map((item) => JSON.stringify(item))
      .join('|');
    if (!unique.has(key)) unique.set(key, ordering);
  }
  return [...unique.values()];
}

// Rewrite a catalog into one permutation of its manifest and provider arrays.
export function permuteCatalog(catalog, position) {
  const manifests = orderings(catalog.manifests)[position % orderings(catalog.manifests).length];
  const providers = orderings(catalog.providers)[position % orderings(catalog.providers).length];
  return { contracts: catalog.contracts, manifests, providers };
}
