// Read-only capability snapshot shared by the host and C22.
//
// A snapshot answers one question: which capabilities may this session's
// authorisation actually rely on, and what exactly is bound behind each of
// them. It is derived only from the authorised declarations, so a public view
// can never reveal that an unauthorised or out-of-catalog capability exists.
//
// The snapshot digest is computed over the authorised content alone: canonical
// ordering makes it invariant under any reordering of the input arrays, while
// replacing a binding, changing the authorisation scope, changing the
// compatibility conditions or changing a binding version always changes it.

import { canonicalDigest } from '../core/canonical.mjs';
import { assemble, indexCatalog } from './assemble.mjs';
import { CODES } from './codes.mjs';
import {
  RegistryError,
  assertClosedObject,
  assertDigestValue,
  assertProvider,
  cloneData,
  compareExclusions,
  deepFreeze,
  dictionary,
  exclusionOf,
  fail,
  normalizeProbes,
  operatorKey,
  providerKey,
  sortProviders,
} from './model.mjs';
import {
  checkProviderSemantics,
  declarationDigestOf,
  evaluateContractSemantics,
  normalizeSemantics,
  profileDigestOf,
  taskDigestOf,
} from './semantics.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export const SNAPSHOT_SCHEMA_VERSION = '1.0.0';
export const SNAPSHOT_VIEW_TYPES = Object.freeze(['Public', 'Host']);

// createCapabilitySnapshot(catalog, options) -> CapabilitySnapshot
//
// options:
//   viewType        "Public" (default) | "Host"
//   allowed         Provider[]  the authorisation scope; nothing outside it is
//                                ever represented
//   probes          Probe[]     host observations used for readiness
//   semantics       authorised semantic metadata, identical in shape to the
//                   context accepted by resolveWithExplanations
//   includeExclusions  boolean, Host view only (default true)
export function createCapabilitySnapshot(catalog, options = {}) {
  const settings = normalizeSnapshotOptions(options);
  const assembled = assemble(catalog);
  if (assembled.statusType === 'Rejected') {
    const detail = assembled.diagnostics.map((item) => item.code).join(', ');
    throw new RegistryError(
      CODES.snapshotCatalog,
      `a capability snapshot requires an assembled catalog; assembly rejected it with ${detail}`,
    );
  }
  const catalogIndex = indexCatalog(assembled.value);
  const semantics = settings.semantics;

  const semanticCache = new Map();
  const evaluateOperator = (operatorDef) => {
    const key = operatorKey(operatorDef);
    if (!semanticCache.has(key)) {
      semanticCache.set(
        key,
        evaluateContractSemantics(operatorDef, semantics, catalogIndex.operators),
      );
    }
    return semanticCache.get(key);
  };

  const ready = [];
  const exclusions = [];
  for (const provider of settings.allowedProviders) {
    const failures = evaluateBinding(provider);
    if (failures.length > 0) {
      exclusions.push(...failures);
      continue;
    }
    ready.push(provider);
  }

  const bindings = ready
    .map((provider) => buildBinding(provider))
    .filter(Boolean)
    .sort((left, right) => (bindingSortKey(left) < bindingSortKey(right) ? -1 : 1));

  const operatorKeys = new Set(bindings.map((binding) => operatorKey(binding.operator)));
  const operatorDefs = [...operatorKeys]
    .sort()
    .map((key) => catalogIndex.operators.get(key).definition);

  const contracts = operatorDefs.map((operatorDef) => buildContract(operatorDef)).sort(compareOperators);
  const types = collectTypes(operatorDefs, catalogIndex).sort(compareTypes);

  const conversions = [];
  for (const operatorDef of operatorDefs) {
    const evaluation = evaluateOperator(operatorDef);
    for (const conversion of evaluation.conversions) {
      if (conversions.some((entry) => entry.conversionId === conversion.conversionId)) continue;
      conversions.push({
        conversionId: conversion.conversionId,
        operator: {
          id: conversion.operator.id,
          version: conversion.operator.version,
          digest: conversion.operator.digest,
        },
      });
    }
  }
  conversions.sort((left, right) => (left.conversionId < right.conversionId ? -1 : 1));

  const compatibility = {
    profileId: semantics ? semantics.payload.profile.profileId : null,
    profileVersion: semantics ? semantics.payload.profile.version : null,
    profileDigest: profileDigestOf(semantics),
    requirementsDigest: taskDigestOf(semantics),
    conversions,
  };

  const digestInput = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    compatibility,
    types,
    contracts,
    bindings,
  };
  const snapshotDigest = canonicalDigest(digestInput);

  const snapshot = {
    snapshotType: 'CapabilitySnapshot',
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    viewType: settings.viewType,
    compatibility,
    types,
    contracts,
    bindings,
    snapshotDigest,
  };
  if (settings.viewType === 'Host') {
    snapshot.scope = {
      allowed: settings.allowedProviders.length,
      ready: bindings.length,
      excluded: settings.allowedProviders.length - bindings.length,
    };
    if (settings.includeExclusions) {
      snapshot.exclusions = [...exclusions].sort(compareExclusions);
    }
  }
  return deepFreeze(snapshot);

  // -------------------------------------------------------------------------

  function evaluateBinding(provider) {
    const manifestEntry = catalogIndex.manifestsByDigest.get(provider.manifest);
    if (!manifestEntry) {
      return [
        refusal(
          CODES.manifestUnknown,
          'Unknown',
          `provider "${provider.offerId}" names a manifest that is not registered in the catalog`,
          provider,
          'Contract',
        ),
      ];
    }
    const offerEntry = manifestEntry.offers.get(provider.offerId);
    if (!offerEntry) {
      return [
        refusal(
          CODES.offerUnknown,
          'NotApplicable',
          `manifest ${manifestEntry.manifest.pluginId}@${manifestEntry.manifest.version} declares no offer "${provider.offerId}"`,
          provider,
          'Contract',
        ),
      ];
    }

    if (!catalogIndex.providerKeys.has(providerKey(provider))) {
      return [refusal(CODES.noProviders, 'Missing',
        `the exact binding for "${provider.offerId}" is absent from the current catalog`,
        provider, 'Contract')];
    }

    const probe = settings.probes.get(`${provider.offerId}|${provider.environment}`);
    if (probe) {
      if (probe.availabilityType === 'Unavailable') {
        return [
          refusal(
            CODES.environmentUnavailable,
            'NotApplicable',
            `the host probe reports offer "${provider.offerId}" as Unavailable in environment ${provider.environment}`,
            provider,
            'Environment',
          ),
        ];
      }
      if (probe.availabilityType === 'Unknown') {
        return [
          refusal(
            CODES.environmentUnknown,
            'Unknown',
            `the host probe reports offer "${provider.offerId}" as Unknown in environment ${provider.environment}`,
            provider,
            'Environment',
          ),
        ];
      }
      if (probe.availabilityType === 'Conflicted') {
        return [
          refusal(
            CODES.environmentConflict,
            'Unknown',
            `the host recorded conflicting probe results for offer "${provider.offerId}" in environment ${provider.environment}`,
            provider,
            'Environment',
          ),
        ];
      }
    }

    const evaluation = evaluateOperator(offerEntry.operator);
    const blockingGates = evaluation.gates.filter(
      (item) => item.severityType === 'Error' && item.verdictType !== 'Satisfied',
    );
    if (blockingGates.length > 0) {
      return blockingGates.map((item) =>
        refusal(item.code, item.verdictType, item.message, provider, 'Semantics', item.port),
      );
    }

    return checkProviderSemantics({
      operatorDef: offerEntry.operator,
      entry: evaluation.entry,
      semantics,
      provider,
      offer: offerEntry.offer,
    });
  }

  function buildBinding(provider) {
    const manifestEntry = catalogIndex.manifestsByDigest.get(provider.manifest);
    const offerEntry = manifestEntry.offers.get(provider.offerId);
    const declaration = semantics
      ? semantics.byProviderKey.get(providerKey(provider)) ?? null
      : null;
    const tools = [];
    if (declaration) {
      for (const toolId of Object.keys(declaration.tools).sort()) {
        tools.push({ toolId, ...declaration.tools[toolId] });
      }
    }
    return {
      operator: {
        id: offerEntry.offer.operator.id,
        version: offerEntry.offer.operator.version,
        digest: offerEntry.offer.operator.digest,
      },
      operatorSemantics: offerEntry.operator.semantics,
      effectType: offerEntry.operator.effectType,
      pluginId: manifestEntry.manifest.pluginId,
      pluginVersion: manifestEntry.manifest.version,
      offerId: provider.offerId,
      manifest: provider.manifest,
      packageDigest: provider.packageDigest,
      environment: provider.environment,
      features: [...offerEntry.offer.features],
      repeatabilityType: offerEntry.offer.repeatabilityType,
      commitType: offerEntry.offer.commitType,
      semanticsDigest: declarationDigestOf(declaration),
      tools,
    };
  }

  function buildContract(operatorDef) {
    const evaluation = semanticCache.get(operatorKey(operatorDef)) ?? null;
    const entry = evaluation ? evaluation.entry : null;
    const ports = (side) => {
      const result = dictionary();
      for (const name of Object.keys(operatorDef[side]).sort()) {
        const port = operatorDef[side][name];
        const portSemantics = entry && entry.ports[name] ? entry.ports[name] : null;
        const record = {
          type: {
            id: port.type.id,
            version: port.type.version,
            digest: port.type.digest,
          },
          optional: port.optional,
        };
        if (portSemantics) {
          if (portSemantics.unit !== undefined) record.unit = portSemantics.unit;
          if (portSemantics.conventions !== undefined) record.conventions = portSemantics.conventions;
          if (portSemantics.modalities !== undefined) record.modalities = portSemantics.modalities;
        }
        result[name] = record;
      }
      return result;
    };
    return {
      operator: {
        id: operatorDef.id,
        version: operatorDef.version,
        digest: canonicalDigest(operatorDef),
      },
      semantics: operatorDef.semantics,
      effectType: operatorDef.effectType,
      inputs: ports('inputs'),
      outputs: ports('outputs'),
    };
  }
}

function refusal(code, verdictType, message, provider, stageType, port) {
  return exclusionOf(
    new RegistryError(code, message, { verdictType, port }),
    provider,
    stageType,
  );
}

function bindingSortKey(binding) {
  return [
    operatorKey(binding.operator),
    binding.offerId,
    binding.manifest,
    binding.environment,
    binding.packageDigest,
  ].join('|');
}

export function bindingKeyOf(binding) {
  return [
    operatorKey(binding.operator),
    binding.operator.digest,
    binding.offerId,
    binding.manifest,
    binding.environment,
  ].join('|');
}

function compareOperators(left, right) {
  const leftKey = operatorKey(left.operator);
  const rightKey = operatorKey(right.operator);
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  return left.operator.digest < right.operator.digest ? -1 : 1;
}

function compareTypes(left, right) {
  const leftKey = `${left.ref.id}@${left.ref.version}`;
  const rightKey = `${right.ref.id}@${right.ref.version}`;
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  return left.ref.digest < right.ref.digest ? -1 : 1;
}

// Only types reached from an operator that has at least one authorised ready
// binding are listed; the public view never enumerates the whole contract set.
function collectTypes(operatorDefs, catalogIndex) {
  const seen = new Map();
  for (const operatorDef of operatorDefs) {
    for (const side of ['inputs', 'outputs']) {
      for (const port of Object.values(operatorDef[side])) {
        const key = `${port.type.id}@${port.type.version}`;
        if (seen.has(key)) continue;
        const known = catalogIndex.types.get(key);
        if (!known) continue;
        const record = {
          ref: {
            id: port.type.id,
            version: port.type.version,
            digest: port.type.digest,
          },
          storageType: known.definition.storageType,
        };
        if (known.definition.storageType === 'Inline') {
          record.shapeType = known.definition.shape.shapeType;
        }
        seen.set(key, record);
      }
    }
  }
  return [...seen.values()];
}

function normalizeSnapshotOptions(options) {
  if (options === undefined) options = {};
  try {
    assertClosedObject(
      options,
      [],
      ['allowed', 'probes', 'semantics', 'viewType', 'includeExclusions'],
      '$options',
    );
    const rawAllowed = hasOwn.call(options, 'allowed') ? options.allowed : [];
    if (!Array.isArray(rawAllowed)) {
      fail(CODES.snapshotArgument, '$options.allowed must be an array of Provider objects');
    }
    const allowedProviders = [];
    for (const [position, provider] of rawAllowed.entries()) {
      assertProvider(provider, `$options.allowed[${position}]`);
      allowedProviders.push(cloneData(provider));
    }
    const viewType = hasOwn.call(options, 'viewType') ? options.viewType : 'Public';
    if (!SNAPSHOT_VIEW_TYPES.includes(viewType)) {
      fail(CODES.snapshotView, `$options.viewType must be one of ${SNAPSHOT_VIEW_TYPES.join(', ')}`);
    }
    const includeExclusions = hasOwn.call(options, 'includeExclusions')
      ? options.includeExclusions
      : true;
    if (typeof includeExclusions !== 'boolean') {
      fail(CODES.snapshotArgument, '$options.includeExclusions must be a boolean');
    }
    const probes = normalizeProbes(hasOwn.call(options, 'probes') ? options.probes : []);
    const semantics = hasOwn.call(options, 'semantics')
      ? normalizeSemantics(options.semantics)
      : null;
    return {
      allowedProviders: sortProviders(allowedProviders),
      probes: probes.byKey,
      semantics,
      viewType,
      includeExclusions,
    };
  } catch (error) {
    if (
      error instanceof RegistryError &&
      (error.code.startsWith('snapshot.') || error.code.startsWith('semantics.'))
    ) {
      throw error;
    }
    if (error instanceof RegistryError) {
      throw new RegistryError(CODES.snapshotArgument, error.message);
    }
    throw error;
  }
}

// compareSnapshots(previous, next) -> CapabilitySnapshotDiff
//
// Compares only the authorised content. Exclusions are deliberately outside the
// comparison: they are a host-only diagnostic view whose presence must never
// change whether two capability sets are the same.
export function compareSnapshots(previous, next) {
  assertSnapshot(previous, '$previous');
  assertSnapshot(next, '$next');

  const previousBindings = new Map(
    previous.bindings.map((binding) => [bindingKeyOf(binding), binding]),
  );
  const nextBindings = new Map(next.bindings.map((binding) => [bindingKeyOf(binding), binding]));

  const removedBindings = [];
  const addedBindings = [];
  const modifiedBindings = [];
  for (const [key, binding] of previousBindings) {
    if (!nextBindings.has(key)) removedBindings.push(summarizeBinding(key, binding));
    else {
      const changedFields = changedBindingFields(binding, nextBindings.get(key));
      if (changedFields.length > 0) modifiedBindings.push({ bindingKey: key, changedFields });
    }
  }
  for (const [key, binding] of nextBindings) {
    if (!previousBindings.has(key)) addedBindings.push(summarizeBinding(key, binding));
  }

  const replacedBindings = [];
  const removedGroups = groupBy(removedBindings, (binding) => `${operatorKey(binding.operator)}|${binding.offerId}`);
  const addedGroups = groupBy(addedBindings, (binding) => `${operatorKey(binding.operator)}|${binding.offerId}`);
  for (const [key, removed] of removedGroups) {
    const added = addedGroups.get(key);
    if (!added || added.length !== 1 || removed.length !== 1) continue;
    replacedBindings.push({ removed: removed[0], added: added[0] });
  }

  const changedSections = [];
  for (const section of ['compatibility', 'types', 'contracts', 'bindings']) {
    if (canonicalDigest(previous[section]) !== canonicalDigest(next[section])) {
      changedSections.push(section);
    }
  }

  return deepFreeze({
    equal: previous.snapshotDigest === next.snapshotDigest && changedSections.length === 0,
    previousDigest: previous.snapshotDigest,
    nextDigest: next.snapshotDigest,
    snapshotDigestChanged: previous.snapshotDigest !== next.snapshotDigest,
    changedSections,
    addedBindings: addedBindings.sort(compareSummary),
    removedBindings: removedBindings.sort(compareSummary),
    modifiedBindings: modifiedBindings.sort((left, right) =>
      left.bindingKey < right.bindingKey ? -1 : 1,
    ),
    replacedBindings,
  });
}

function assertSnapshot(snapshot, path) {
  try {
    assertClosedObject(
      snapshot,
      ['snapshotType', 'schemaVersion', 'viewType', 'compatibility', 'types', 'contracts', 'bindings', 'snapshotDigest'],
      ['scope', 'exclusions'],
      path,
    );
    if (snapshot.snapshotType !== 'CapabilitySnapshot') {
      fail(CODES.snapshotComparison, `${path}.snapshotType must be CapabilitySnapshot`);
    }
    assertDigestValue(snapshot.snapshotDigest, `${path}.snapshotDigest`);
    for (const section of ['types', 'contracts', 'bindings']) {
      if (!Array.isArray(snapshot[section])) {
        fail(CODES.snapshotComparison, `${path}.${section} must be an array`);
      }
    }
  } catch (error) {
    if (error instanceof RegistryError && error.code === CODES.snapshotComparison) throw error;
    if (error instanceof RegistryError) {
      throw new RegistryError(CODES.snapshotComparison, `${path} is not a capability snapshot: ${error.message}`);
    }
    throw error;
  }
}

function summarizeBinding(bindingKey, binding) {
  return {
    bindingKey,
    operator: binding.operator,
    pluginId: binding.pluginId,
    pluginVersion: binding.pluginVersion,
    offerId: binding.offerId,
    manifest: binding.manifest,
    environment: binding.environment,
    packageDigest: binding.packageDigest,
  };
}

function changedBindingFields(previous, next) {
  const fields = [];
  for (const field of [
    'operatorSemantics',
    'effectType',
    'pluginId',
    'pluginVersion',
    'packageDigest',
    'features',
    'repeatabilityType',
    'commitType',
    'semanticsDigest',
    'tools',
  ]) {
    if (canonicalDigest(previous[field]) !== canonicalDigest(next[field])) fields.push(field);
  }
  return fields;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return groups;
}

function compareSummary(left, right) {
  return left.bindingKey < right.bindingKey ? -1 : left.bindingKey > right.bindingKey ? 1 : 0;
}
