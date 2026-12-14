// Capability resolution for studio.operator/1.0.
//
// Matching order is the frozen order from sdk/PROTOCOL.md section 2:
//   contract -> features -> environment availability -> authorization -> pin
// with the deep semantic compatibility check placed between contract identity
// and features, because semantic disagreement is a disagreement about the
// contract itself.
//
// Two invariants drive the implementation:
//   1. The result never depends on the traversal order of manifests, providers
//      or the authorised allow-list. Candidates are deduplicated and sorted by
//      their canonical key, so shuffling the inputs yields an identical result.
//   2. A candidate is returned only after every stage passed. There is no
//      fallback to a same-named operator, no substitution of a nearby binding,
//      and no implicit conversion.

import { EFFECT_TYPES } from '../core/constants.mjs';
import { assemble, indexCatalog } from './assemble.mjs';
import { BLOCKING_VERDICT_TYPES, CODES } from './codes.mjs';
import {
  RegistryError,
  assertClosedObject,
  assertIdSet,
  assertProvider,
  assertRef,
  cloneData,
  compareExclusions,
  deepFreeze,
  exclusionOf,
  gateOf,
  manifestKey,
  normalizeProbes,
  operatorKey,
  providerKey,
  refsEqual,
  sortProviders,
} from './model.mjs';
import {
  checkProviderSemantics,
  evaluateContractSemantics,
  normalizeSemantics,
} from './semantics.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export function resolve(catalog, need, allowed, options) {
  return resolveWithExplanations(catalog, need, allowed, options).resolution;
}

// resolveWithExplanations(catalog, need, allowed, options) returns the frozen
// Resolution plus the host-only explanation view: every gate that ran and every
// candidate that was excluded, with a precise stage, code and verdict.
export function resolveWithExplanations(catalog, need, allowed, options = {}) {
  const settings = normalizeOptions(options);
  const gates = [];
  const exclusions = [];
  const conversions = [];
  const ready = [];
  const evaluated = {
    operatorKey: null,
    effectType: null,
    considered: 0,
    ready: 0,
    exclusionCount: 0,
  };

  // A malformed need is echoed back so the host can see what it sent. The echo
  // is a copy: resolving never freezes or mutates caller-owned objects.
  let echoNeed = null;
  let normalizedNeed;
  try {
    normalizedNeed = validateNeed(need);
    echoNeed = normalizedNeed;
  } catch (error) {
    gates.push(gateOf(error, 'Need', 'Unknown'));
    try {
      echoNeed = structuredClone(need);
    } catch {
      throw error;
    }
    return conclude();
  }
  evaluated.operatorKey = operatorKey(normalizedNeed.operator);

  const assembled = assemble(catalog);
  if (assembled.statusType === 'Rejected') {
    for (const diagnostic of assembled.diagnostics) {
      gates.push({
        stageType: 'Catalog',
        code: diagnostic.code,
        verdictType: 'Unknown',
        severityType: 'Error',
        message: diagnostic.message,
      });
    }
    return conclude();
  }
  const catalogIndex = indexCatalog(assembled.value);

  const withId = [...catalogIndex.operators.values()].filter(
    (entry) => entry.definition.id === normalizedNeed.operator.id,
  );
  const known = catalogIndex.operators.get(operatorKey(normalizedNeed.operator));
  if (withId.length === 0) {
    gates.push(
      gate(CODES.operatorUnknown, 'Missing', `no operator ${normalizedNeed.operator.id} is registered`),
    );
    return conclude();
  }
  if (!known) {
    gates.push(
      gate(
        CODES.operatorVersion,
        'Missing',
        `operator ${normalizedNeed.operator.id} is registered at ${withId.map((entry) => entry.definition.version).join(', ')} but not at ${normalizedNeed.operator.version}`,
      ),
    );
    return conclude();
  }
  if (known.digest !== normalizedNeed.operator.digest) {
    gates.push(
      gate(
        CODES.operatorDigest,
        'NotApplicable',
        `operator ${operatorKey(normalizedNeed.operator)} is registered with a different definition; a same-named contract is never substituted`,
      ),
    );
    return conclude();
  }

  const operatorDef = known.definition;
  evaluated.effectType = operatorDef.effectType;

  if (
    settings.policy.allowedEffectTypes !== null &&
    !settings.policy.allowedEffectTypes.includes(operatorDef.effectType)
  ) {
    gates.push(
      gate(
        CODES.effectNotAllowed,
        'NotApplicable',
        `the host policy does not allow effect ${operatorDef.effectType}`,
      ),
    );
  }

  const semantic = evaluateContractSemantics(operatorDef, settings.semantics, catalogIndex.operators);
  gates.push(...semantic.gates);
  conversions.push(...semantic.conversions);

  for (const invalidProbe of settings.invalidProbes) {
    gates.push({
      stageType: 'Environment',
      code: CODES.probeInvalid,
      verdictType: 'Unknown',
      severityType: 'Warning',
      message: invalidProbe.message,
    });
  }

  if (gates.some(isBlocking)) return conclude();

  if (!Array.isArray(allowed)) {
    gates.push(gate(CODES.allowedInvalid, 'Unknown', '$allowed must be an array of Provider objects'));
    return conclude();
  }
  const allowedProviders = [];
  for (const [position, entry] of allowed.entries()) {
    try {
      assertProvider(entry, `$allowed[${position}]`);
      allowedProviders.push(cloneData(entry));
    } catch (error) {
      gates.push({
        stageType: 'Authorization',
        code: CODES.allowedInvalid,
        verdictType: 'Unknown',
        severityType: 'Warning',
        message: `$allowed[${position}] was ignored: ${error.message}`,
      });
    }
  }
  const allowedKeys = new Set(allowedProviders.map((provider) => providerKey(provider)));

  const universe = new Map();
  for (const provider of assembled.value.providers) universe.set(providerKey(provider), provider);
  for (const provider of allowedProviders) {
    if (!universe.has(providerKey(provider))) universe.set(providerKey(provider), provider);
  }
  const ordered = sortProviders([...universe.values()]);

  // A pin is an exact binding, never a preference. When the pinned binding is
  // absent it is a gap; otherwise it is the only candidate examined, so a pin
  // can neither be widened to another candidate nor bypassed by one.
  let considered = ordered;
  if (normalizedNeed.pin) {
    const pinKey = providerKey(normalizedNeed.pin);
    if (!universe.has(pinKey)) {
      gates.push(
        gate(
          CODES.pinUnavailable,
          'Missing',
          `the pinned provider for offer "${normalizedNeed.pin.offerId}" is not registered in the catalog and is not authorised`,
        ),
      );
      return conclude();
    }
    considered = ordered.filter((provider) => providerKey(provider) === pinKey);
  }
  evaluated.considered = considered.length;

  for (const provider of considered) {
    const failures = evaluateCandidate(provider);
    if (failures.length > 0) {
      exclusions.push(...failures);
      continue;
    }
    ready.push(provider);
  }
  return conclude();

  // -------------------------------------------------------------------------

  function evaluateCandidate(provider) {
    const key = providerKey(provider);
    const manifestEntry = catalogIndex.manifestsByDigest.get(provider.manifest);
    if (!manifestEntry) {
      return [
        refuse(
          CODES.manifestUnknown,
          'Unknown',
          `provider "${provider.offerId}" names a manifest that is not registered in the catalog`,
          provider,
          { stageType: 'Contract' },
        ),
      ];
    }
    const offerEntry = manifestEntry.offers.get(provider.offerId);
    if (!offerEntry) {
      return [
        refuse(
          CODES.offerUnknown,
          'NotApplicable',
          `manifest ${manifestKey(manifestEntry.manifest)} declares no offer "${provider.offerId}"`,
          provider,
          { stageType: 'Contract' },
        ),
      ];
    }
    // Assembly already rejects conflicting registrations. A stale allow-list
    // entry can explain a gap but can neither qualify nor shadow a replacement.
    if (!catalogIndex.providerKeys.has(key)) {
      return [refuse(CODES.noProviders, 'Missing',
        `the exact binding for "${provider.offerId}" is absent from the current catalog`,
        provider, { stageType: 'Contract' })];
    }
    if (!refsEqual(offerEntry.offer.operator, normalizedNeed.operator)) {
      return [
        refuse(
          CODES.operatorMismatch,
          'NotApplicable',
          `offer "${provider.offerId}" implements ${operatorKey(offerEntry.offer.operator)}, not ${operatorKey(normalizedNeed.operator)}`,
          provider,
          { stageType: 'Contract' },
        ),
      ];
    }

    const semanticFailures = checkProviderSemantics({
      operatorDef,
      entry: semantic.entry,
      semantics: settings.semantics,
      provider,
      offer: offerEntry.offer,
    });
    if (semanticFailures.length > 0) return semanticFailures;

    const missingFeatures = normalizedNeed.features.filter(
      (feature) => !offerEntry.offer.features.includes(feature),
    );
    if (missingFeatures.length > 0) {
      return [
        refuse(
          CODES.featureUnsatisfied,
          'NotApplicable',
          `offer "${provider.offerId}" does not declare feature ${missingFeatures.map((item) => `"${item}"`).join(', ')}`,
          provider,
          { stageType: 'Features' },
        ),
      ];
    }

    const probe = settings.probes.get(`${provider.offerId}|${provider.environment}`);
    if (probe) {
      if (probe.availabilityType === 'Unavailable') {
        return [
          refuse(
            CODES.environmentUnavailable,
            'NotApplicable',
            `the host probe reports offer "${provider.offerId}" as Unavailable in environment ${provider.environment}`,
            provider,
            { stageType: 'Environment' },
          ),
        ];
      }
      if (probe.availabilityType === 'Unknown') {
        return [
          refuse(
            CODES.environmentUnknown,
            'Unknown',
            `the host probe reports offer "${provider.offerId}" as Unknown in environment ${provider.environment}`,
            provider,
            { stageType: 'Environment' },
          ),
        ];
      }
      if (probe.availabilityType === 'Conflicted') {
        return [
          refuse(
            CODES.environmentConflict,
            'Unknown',
            `the host recorded conflicting probe results for offer "${provider.offerId}" in environment ${provider.environment}`,
            provider,
            { stageType: 'Environment' },
          ),
        ];
      }
    }

    if (!allowedKeys.has(key)) {
      return [
        refuse(
          CODES.notAuthorized,
          'NotApplicable',
          `provider "${provider.offerId}" is outside the authorised allow-list`,
          provider,
          { stageType: 'Authorization' },
        ),
      ];
    }
    return [];
  }

  function conclude() {
    let resolution;
    if (ready.length === 0) {
      const diagnostics = missingDiagnostics(gates, exclusions);
      resolution = { statusType: 'Missing', need: normalizedNeed ?? echoNeed, diagnostics };
    } else if (ready.length === 1) {
      resolution = { statusType: 'Bound', provider: ready[0] };
    } else {
      resolution = { statusType: 'Choice', candidates: ready };
    }
    evaluated.ready = ready.length;
    evaluated.exclusionCount = exclusions.length;
    return deepFreeze({
      resolution,
      exclusions: [...exclusions].sort(compareExclusions),
      gates,
      conversions,
      evaluated,
    });
  }
}

function gate(code, verdictType, message, options = {}) {
  const record = {
    stageType: options.stageType ?? 'Contract',
    code,
    verdictType,
    severityType: options.severityType ?? 'Error',
    message,
  };
  if (options.port !== undefined) record.port = options.port;
  return record;
}

function refuse(code, verdictType, message, provider, options = {}) {
  return exclusionOf(
    new RegistryError(code, message, { verdictType, port: options.port }),
    provider,
    options.stageType,
  );
}

function isBlocking(gateRecord) {
  return (
    gateRecord.severityType === 'Error' &&
    BLOCKING_VERDICT_TYPES.includes(gateRecord.verdictType)
  );
}

function missingDiagnostics(gates, exclusions) {
  const diagnostics = [];
  for (const gateRecord of gates) {
    if (gateRecord.severityType !== 'Error') continue;
    const diagnostic = {
      code: gateRecord.code,
      severityType: 'Error',
      message: gateRecord.message,
    };
    if (gateRecord.port !== undefined) diagnostic.port = gateRecord.port;
    diagnostics.push(diagnostic);
  }
  for (const exclusion of [...exclusions].sort(compareExclusions)) {
    diagnostics.push({
      code: exclusion.code,
      severityType: 'Error',
      message: exclusion.message,
      ...(exclusion.port !== undefined ? { port: exclusion.port } : {}),
    });
  }
  if (diagnostics.length === 0) {
    diagnostics.push({
      code: CODES.noProviders,
      severityType: 'Error',
      message: 'no provider is registered for this operator',
    });
  }
  return diagnostics;
}

function validateNeed(need) {
  try {
    assertClosedObject(need, ['operator', 'features'], ['pin'], '$need');
    assertRef(need.operator, '$need.operator');
    assertIdSet(need.features, '$need.features');
    if (hasOwn.call(need, 'pin')) assertProvider(need.pin, '$need.pin');
    return cloneData(need);
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    throw new RegistryError(CODES.need, `need is invalid: ${error.message}`);
  }
}

function normalizeOptions(options) {
  if (options === undefined) options = {};
  try {
    assertClosedObject(options, [], ['probes', 'policy', 'semantics'], '$options');
    const probes = normalizeProbes(hasOwn.call(options, 'probes') ? options.probes : []);
    const policy = normalizePolicy(hasOwn.call(options, 'policy') ? options.policy : {});
    const semantics = hasOwn.call(options, 'semantics')
      ? normalizeSemantics(options.semantics)
      : null;
    return { probes: probes.byKey, invalidProbes: probes.invalid, policy, semantics };
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    if (error.code.startsWith('semantics.')) throw error;
    throw new RegistryError(CODES.options, `options are invalid: ${error.message}`);
  }
}

function normalizePolicy(policy) {
  assertClosedObject(policy, [], ['allowedEffectTypes'], '$options.policy');
  let allowedEffectTypes = null;
  if (hasOwn.call(policy, 'allowedEffectTypes')) {
    const raw = policy.allowedEffectTypes;
    if (!Array.isArray(raw)) {
      throw new RegistryError(CODES.options, '$options.policy.allowedEffectTypes must be an array');
    }
    const seen = new Set();
    for (const [position, effectType] of raw.entries()) {
      if (!EFFECT_TYPES.includes(effectType)) {
        throw new RegistryError(
          CODES.options,
          `$options.policy.allowedEffectTypes[${position}] must be one of ${EFFECT_TYPES.join(', ')}`,
        );
      }
      seen.add(effectType);
    }
    allowedEffectTypes = [...seen].sort();
  }
  return { allowedEffectTypes };
}
