// C21 — the capability gate that stands in front of a delivery audit.
//
// The cheapest way to make a delivery look successful is to drop the part the
// target cannot do. A volume becomes an additive sprite, a masked leaf becomes an
// opaque card, a subsurface skin becomes a flat colour — and every downstream
// comparison then agrees, because every downstream stage compares the asset to the
// asset. This gate refuses that trade before any comparison happens.
//
// The rule is narrow on purpose: compare the presentation semantics the *source*
// declares as required against the capabilities the *target* declares, and if one
// required effect is missing, suspend. Not warn. Not degrade. Suspend, with a
// structured gap that names the effect, the target, the missing capability and the
// recovery rule.
//
// An approximation the target offers does not unblock the gate: an approximation of
// a required effect is a decision for the person who required it, so the gate
// records the offer and still refuses to proceed on its own.

export const CAPABILITY_STATUS_TYPES = Object.freeze(['Satisfied', 'SuspendedMissingTargetCapability']);

export const GAP_GUIDANCE_TYPES = Object.freeze([
  'ProvideTargetCapability',
  'ProvideAnotherTarget',
  'RequiresHumanDecisionOnApproximation',
]);

export class CapabilityGateError extends TypeError {
  constructor(codeType, message) {
    super(message);
    this.name = 'CapabilityGateError';
    this.codeType = codeType;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireName(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CapabilityGateError('CapabilityName', `${label} must be a non-empty effect name`);
  }
  return value;
}

/**
 * Read the required effects into one canonical list.
 *
 * A caller may pass bare names, or entries carrying `required` and `declaredBy` so
 * the resulting gap can say who asked for the effect. Duplicates collapse; order is
 * preserved so a report reads like the declaration did.
 */
export function normalizeRequiredEffects(requiredEffects) {
  if (requiredEffects === undefined || requiredEffects === null) return [];
  if (!Array.isArray(requiredEffects)) {
    throw new CapabilityGateError('RequiredEffectsShape', 'requiredEffects must be an array');
  }
  const entries = [];
  const seen = new Set();
  for (const [index, entry] of requiredEffects.entries()) {
    let effectType;
    let required = true;
    let declaredBy = null;
    if (typeof entry === 'string') {
      effectType = requireName(entry, `requiredEffects[${index}]`);
    } else if (isPlainObject(entry)) {
      effectType = requireName(entry.effectType, `requiredEffects[${index}].effectType`);
      required = entry.required === undefined ? true : entry.required === true;
      declaredBy = typeof entry.declaredBy === 'string' ? entry.declaredBy : null;
    } else {
      throw new CapabilityGateError('RequiredEffectShape', `requiredEffects[${index}] must be a name or an object`);
    }
    if (seen.has(effectType)) continue;
    seen.add(effectType);
    entries.push({ effectType, required, declaredBy });
  }
  return entries;
}

/** Read the target capability declaration into one canonical shape. */
export function normalizeTargetCapabilities(targetCapabilities) {
  if (!isPlainObject(targetCapabilities)) {
    throw new CapabilityGateError('TargetCapabilitiesShape', 'targetCapabilities must be an object');
  }
  const supported = targetCapabilities.supportedEffectTypes ?? targetCapabilities.supportedEffects ?? [];
  if (!Array.isArray(supported)) {
    throw new CapabilityGateError('TargetCapabilitiesEffects', 'targetCapabilities.supportedEffectTypes must be an array');
  }
  const supportedEffectTypes = [];
  for (const [index, entry] of supported.entries()) {
    const effectType = requireName(entry, `targetCapabilities.supportedEffectTypes[${index}]`);
    if (!supportedEffectTypes.includes(effectType)) supportedEffectTypes.push(effectType);
  }
  const approximations = [];
  const declared = targetCapabilities.approximatedEffectTypes ?? null;
  if (declared !== null) {
    if (!isPlainObject(declared)) {
      throw new CapabilityGateError(
        'TargetCapabilitiesApproximations',
        'targetCapabilities.approximatedEffectTypes must be an object keyed by effect name',
      );
    }
    for (const [effectType, approximationType] of Object.entries(declared)) {
      approximations.push({
        effectType: requireName(effectType, 'targetCapabilities.approximatedEffectTypes key'),
        approximationType: requireName(approximationType, 'targetCapabilities.approximatedEffectTypes value'),
      });
    }
  }
  return {
    capabilityVersion: Number.isSafeInteger(targetCapabilities.capabilityVersion)
      ? targetCapabilities.capabilityVersion
      : null,
    targetName: typeof targetCapabilities.targetName === 'string' ? targetCapabilities.targetName : null,
    targetId: typeof targetCapabilities.targetId === 'string' ? targetCapabilities.targetId : null,
    supportedEffectTypes,
    approximations,
    declarationSourceType: typeof targetCapabilities.declarationSourceType === 'string'
      ? targetCapabilities.declarationSourceType
      : 'Declared',
  };
}

/**
 * Compare the required semantics against the target's declared capabilities.
 *
 * Returns `Satisfied` when every required effect is supported, and
 * `SuspendedMissingTargetCapability` when at least one is not. `substitutionAppliedType`
 * is always `None`: the gate has no branch that would silently replace an effect,
 * and a caller cannot ask it for one.
 */
export function checkTargetCapabilities(options = {}) {
  if (!isPlainObject(options)) {
    throw new CapabilityGateError('Options', 'checkTargetCapabilities expects an options object');
  }
  const requiredEntries = normalizeRequiredEffects(options.requiredEffects);
  const target = normalizeTargetCapabilities(options.targetCapabilities);
  const requiredEffectTypes = requiredEntries.filter((entry) => entry.required).map((entry) => entry.effectType);
  const optionalEffectTypes = requiredEntries.filter((entry) => !entry.required).map((entry) => entry.effectType);
  const supportedSet = new Set(target.supportedEffectTypes);
  const missingEffectTypes = requiredEffectTypes.filter((effectType) => !supportedSet.has(effectType));
  const missingOptionalEffectTypes = optionalEffectTypes.filter((effectType) => !supportedSet.has(effectType));
  const approximationByEffect = new Map(target.approximations.map((entry) => [entry.effectType, entry.approximationType]));
  const availableApproximations = missingEffectTypes
    .filter((effectType) => approximationByEffect.has(effectType))
    .map((effectType) => ({ effectType, approximationType: approximationByEffect.get(effectType) }));

  const base = {
    requiredEffectTypes,
    optionalEffectTypes,
    supportedEffectTypes: target.supportedEffectTypes,
    missingEffectTypes,
    missingOptionalEffectTypes,
    availableApproximations,
    targetName: target.targetName,
    targetId: target.targetId,
    declarationSourceType: target.declarationSourceType,
    substitutionAppliedType: 'None',
    diagnostics: [],
  };

  if (missingEffectTypes.length === 0) {
    return {
      ...base,
      statusType: 'Satisfied',
      capabilityGap: null,
    };
  }

  const guidanceType = availableApproximations.length > 0
    ? 'RequiresHumanDecisionOnApproximation'
    : target.targetId === null && target.targetName === null
      ? 'ProvideAnotherTarget'
      : 'ProvideTargetCapability';
  return {
    ...base,
    statusType: 'SuspendedMissingTargetCapability',
    capabilityGap: {
      statusType: 'CapabilityGap',
      gapVersion: 1,
      missingEffectTypes,
      missingOptionalEffectTypes,
      requiredEffectTypes,
      supportedEffectTypes: target.supportedEffectTypes,
      targetName: target.targetName,
      targetId: target.targetId,
      availableApproximations,
      approximationAcceptedType: 'NotAccepted',
      guidanceType,
      substitutionAppliedType: 'None',
      recoveryRuleType: 'ProvideCapabilityThenRematchUnchangedInputs',
      message:
        `the target declares no capability for ${missingEffectTypes.join(', ')}; the delivery is suspended instead of ` +
        'being replaced by an approximate surface',
      prohibitedSubstitutionTypes: [
        'OpaqueGeometrySubstitution',
        'ApproximateMaterialSubstitution',
        'EffectOmission',
      ],
    },
  };
}
