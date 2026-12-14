// Deterministic provider selection for host dispatch.
//
// The registry (C04) answers *which providers are eligible*. This module answers
// *which one to run first* under an explicit, named policy, and it answers with an
// explanation a human can audit:
//
//   * every candidate that was considered,
//   * the sort key it received and the rule that produced it,
//   * every candidate that was excluded, with the reason,
//   * the rules that ran, in order.
//
// Nothing here is a hidden default. A policy that needs a measured quantity -
// a declared cost, a historical verification rate - excludes the candidate that
// has no such measurement instead of assuming a favourable value. There is no
// model name, no vendor, no price and no fallback: an unavailable provider yields
// an explicit pending reason, never a silent substitution.

import { isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';
import { compareProviders, deepFreeze, providerKey } from '../../src/registry/index.mjs';

export const SELECTION_POLICY_TYPES = Object.freeze([
  'DeterministicFirst',
  'CostCeiling',
  'VerificationRate',
  'PriorityWeight',
]);

export const SELECTION_PENDING_REASON_TYPES = Object.freeze([
  'ProviderUnavailable',
  'NoEligibleCandidate',
  'CostCeilingExceeded',
  'VerificationUnavailable',
  'MetadataMissing',
]);

export const SELECTION_CODES = Object.freeze({
  inputInvalid: 'selection.input-invalid',
  policyInvalid: 'selection.policy-invalid',
  metadataInvalid: 'selection.metadata-invalid',
  resolutionInvalid: 'selection.resolution-invalid',
});

const RULE_NAMES = Object.freeze({
  excludeUnavailable: 'ExcludeProviderUnavailable',
  excludeCostUnknown: 'ExcludeCostUnknown',
  excludeCostAboveCeiling: 'ExcludeCostAboveCeiling',
  excludeVerificationUnknown: 'ExcludeVerificationUnknown',
  excludeVerificationBelow: 'ExcludeVerificationBelow',
  excludeMetadataMissing: 'ExcludeMetadataMissing',
  preferDeterministic: 'PreferDeterministic',
  lowerCost: 'LowerDeclaredCost',
  higherVerification: 'HigherVerificationRate',
  higherPriorityWeight: 'HigherPriorityWeight',
  weightedScore: 'WeightedCriterionScore',
  canonicalTieBreak: 'CanonicalProviderKeyTieBreak',
  missingRanksLast: 'MissingMetadataRanksLast',
  registryExclusions: 'CarryRegistryExclusions',
});

function normalizePolicy(policy) {
  if (!isPlainObject(policy)) return { error: '$policy must be a plain object' };
  const allowed = new Set(['policyType', 'maxBudgetUnits', 'minVerificationPassRate', 'weights']);
  for (const key of Object.getOwnPropertyNames(policy)) {
    if (!allowed.has(key)) return { error: `$policy has unknown field "${key}"` };
  }
  if (!SELECTION_POLICY_TYPES.includes(policy.policyType)) {
    return { error: `$policy.policyType must be one of ${SELECTION_POLICY_TYPES.join(', ')}` };
  }
  const normalized = { policyType: policy.policyType };
  if (policy.policyType === 'CostCeiling') {
    if (!Number.isSafeInteger(policy.maxBudgetUnits) || policy.maxBudgetUnits < 0) {
      return { error: '$policy.maxBudgetUnits must be a non-negative safe integer for CostCeiling' };
    }
    normalized.maxBudgetUnits = policy.maxBudgetUnits;
  }
  if (policy.policyType === 'VerificationRate') {
    const rate = policy.minVerificationPassRate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
      return { error: '$policy.minVerificationPassRate must be a number in [0, 1] for VerificationRate' };
    }
    normalized.minVerificationPassRate = rate;
  }
  if (policy.policyType === 'PriorityWeight') {
    if (!isPlainObject(policy.weights)) return { error: '$policy.weights is required for PriorityWeight' };
    const known = new Set(['deterministic', 'cost', 'verification', 'priority']);
    const weights = {};
    for (const [criterion, weight] of Object.entries(policy.weights)) {
      if (!known.has(criterion)) return { error: `$policy.weights.${criterion} is not a known criterion` };
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
        return { error: `$policy.weights.${criterion} must be a non-negative finite number` };
      }
      weights[criterion] = weight;
    }
    if (Object.keys(weights).length === 0) return { error: '$policy.weights must weight at least one criterion' };
    normalized.weights = weights;
  }
  return { policy: normalized };
}

function normalizeMetadata(metadata) {
  if (metadata === undefined) return { metadata: new Map() };
  if (!isPlainObject(metadata)) return { error: '$metadata must be a plain object keyed by provider identity' };
  const table = new Map();
  for (const [identity, value] of Object.entries(metadata)) {
    if (!isPlainObject(value)) return { error: `$metadata.${identity} must be a plain object` };
    const allowed = new Set([
      'deterministic',
      'budgetUnits',
      'verificationPassRate',
      'priorityWeight',
      'unavailable',
      'unavailableReasonType',
    ]);
    for (const key of Object.getOwnPropertyNames(value)) {
      if (!allowed.has(key)) return { error: `$metadata.${identity} has unknown field "${key}"` };
    }
    const entry = {};
    if (value.deterministic !== undefined) {
      if (typeof value.deterministic !== 'boolean') return { error: `$metadata.${identity}.deterministic must be a boolean` };
      entry.deterministic = value.deterministic;
    }
    if (value.budgetUnits !== undefined) {
      if (!Number.isSafeInteger(value.budgetUnits) || value.budgetUnits < 0) {
        return { error: `$metadata.${identity}.budgetUnits must be a non-negative safe integer` };
      }
      entry.budgetUnits = value.budgetUnits;
    }
    if (value.verificationPassRate !== undefined) {
      const rate = value.verificationPassRate;
      if (rate !== null && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1)) {
        return { error: `$metadata.${identity}.verificationPassRate must be a number in [0, 1] or null` };
      }
      entry.verificationPassRate = rate;
    }
    if (value.priorityWeight !== undefined) {
      if (typeof value.priorityWeight !== 'number' || !Number.isFinite(value.priorityWeight)) {
        return { error: `$metadata.${identity}.priorityWeight must be a finite number` };
      }
      entry.priorityWeight = value.priorityWeight;
    }
    if (value.unavailable !== undefined) {
      if (typeof value.unavailable !== 'boolean') return { error: `$metadata.${identity}.unavailable must be a boolean` };
      entry.unavailable = value.unavailable;
    }
    if (value.unavailableReasonType !== undefined) {
      if (typeof value.unavailableReasonType !== 'string' || value.unavailableReasonType.length === 0) {
        return { error: `$metadata.${identity}.unavailableReasonType must be a non-empty string` };
      }
      entry.unavailableReasonType = value.unavailableReasonType;
    }
    table.set(identity, entry);
  }
  return { metadata: table };
}

function lookupMetadata(table, provider) {
  return table.get(providerKey(provider)) ?? table.get(provider.offerId) ?? {};
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// A missing number never sorts first: `null` is ordered after every real value.
function compareMissingLast(left, right, direction) {
  const leftMissing = left === null || left === undefined;
  const rightMissing = right === null || right === undefined;
  if (leftMissing && rightMissing) return 0;
  if (leftMissing) return 1;
  if (rightMissing) return -1;
  if (left === right) return 0;
  return direction === 'desc' ? (right - left) : (left - right);
}

function criteriaFor(policy, entry) {
  return {
    deterministic: entry.deterministic === true,
    budgetUnits: entry.budgetUnits ?? null,
    verificationPassRate: entry.verificationPassRate ?? null,
    priorityWeight: entry.priorityWeight ?? null,
  };
}

function weightedScore(policy, criteria) {
  // Normalisation that never invents a value: cost is compared against the
  // policy ceiling when there is one, otherwise every candidate is scored on the
  // same 0..1 scale from the largest declared cost in this resolution.
  let score = 0;
  if (policy.weights.deterministic !== undefined) score += policy.weights.deterministic * (criteria.deterministic ? 1 : 0);
  if (policy.weights.cost !== undefined) score += policy.weights.cost * (1 - criteria.costNormalized);
  if (policy.weights.verification !== undefined) score += policy.weights.verification * criteria.verificationPassRate;
  if (policy.weights.priority !== undefined) score += policy.weights.priority * criteria.priorityNormalized;
  return Number(score.toFixed(6));
}

function normalizeScoreInputs(policy, candidates) {
  const costs = candidates.map((entry) => entry.criteria.budgetUnits).filter((value) => typeof value === 'number');
  const priorities = candidates.map((entry) => entry.criteria.priorityWeight).filter((value) => typeof value === 'number');
  const maxCost = costs.length === 0 ? 0 : Math.max(...costs);
  const minPriority = priorities.length === 0 ? 0 : Math.min(...priorities);
  const maxPriority = priorities.length === 0 ? 0 : Math.max(...priorities);
  for (const entry of candidates) {
    const cost = entry.criteria.budgetUnits;
    entry.criteria.costNormalized =
      policy.maxBudgetUnits !== undefined
        ? Math.min(1, cost / Math.max(1, policy.maxBudgetUnits))
        : maxCost === 0
          ? 0
          : cost / maxCost;
    const priority = entry.criteria.priorityWeight;
    entry.criteria.priorityNormalized =
      maxPriority === minPriority ? 1 : (priority - minPriority) / (maxPriority - minPriority);
  }
}

function decisionOf(input) {
  return deepFreeze(input);
}

export function selectProvider(input) {
  if (!isPlainObject(input)) {
    return rejected(SELECTION_CODES.inputInvalid, 'selectProvider expects an object with resolution, policy and metadata');
  }
  const resolution = input.resolution;
  if (!isPlainObject(resolution) || !['Bound', 'Choice', 'Missing'].includes(resolution.statusType)) {
    return rejected(
      SELECTION_CODES.resolutionInvalid,
      '$resolution must be a registry Resolution with statusType Bound, Choice or Missing',
    );
  }
  const policyInput = input.policy ?? input.selectionPolicy;
  if (input.policy !== undefined && input.selectionPolicy !== undefined) {
    return rejected(SELECTION_CODES.inputInvalid, 'supply either $policy or $selectionPolicy, not both');
  }
  const policyResult = normalizePolicy(policyInput);
  if (policyResult.error !== undefined) return rejected(SELECTION_CODES.policyInvalid, policyResult.error);
  const policy = policyResult.policy;
  const metadataResult = normalizeMetadata(input.metadata);
  if (metadataResult.error !== undefined) return rejected(SELECTION_CODES.metadataInvalid, metadataResult.error);
  const metadata = metadataResult.metadata;

  const registryExcluded = Array.isArray(resolution.exclusions) ? resolution.exclusions : [];
  const rules = [...new Set([RULE_NAMES.registryExclusions])];

  if (resolution.statusType === 'Missing') {
    const diagnostics = Array.isArray(resolution.diagnostics) ? resolution.diagnostics : [];
    return ok(
      decisionOf({
        selectionStatusType: 'Pending',
        policyType: policy.policyType,
        pendingReasonType: 'ProviderUnavailable',
        pendingReason: 'the registry returned no eligible provider for this need',
        selectedProvider: null,
        selectedProviderId: null,
        ranking: [],
        excluded: registryExcluded.map((entry) => ({
          providerId: entry.provider === undefined ? null : providerKey(entry.provider),
          reasonType: entry.code ?? 'RegistryExclusion',
          detail: entry.message ?? null,
        })),
        ruleNames: rules,
        registryDiagnostics: diagnostics.map((entry) => ({ ...entry })),
        evaluatedCount: 0,
      }),
    );
  }

  const candidates = resolution.statusType === 'Bound' ? [resolution.provider] : resolution.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return ok(
      decisionOf({
        selectionStatusType: 'Pending',
        policyType: policy.policyType,
        pendingReasonType: 'ProviderUnavailable',
        pendingReason: 'the resolution carried no candidate',
        selectedProvider: null,
        selectedProviderId: null,
        ranking: [],
        excluded: [],
        ruleNames: rules,
        registryDiagnostics: [],
        evaluatedCount: 0,
      }),
    );
  }

  const considered = [];
  const excluded = registryExcluded.map((entry) => ({
    providerId: entry.provider === undefined ? null : providerKey(entry.provider),
    reasonType: entry.code ?? 'RegistryExclusion',
    detail: entry.message ?? null,
  }));

  for (const provider of [...candidates].sort(compareProviders)) {
    const entry = lookupMetadata(metadata, provider);
    const criteria = criteriaFor(policy, entry);
    const identity = providerKey(provider);

    if (entry.unavailable === true) {
      rules.push(RULE_NAMES.excludeUnavailable);
      excluded.push({
        providerId: identity,
        reasonType: 'ProviderUnavailable',
        detail: entry.unavailableReasonType ?? 'the host marked this provider unavailable',
      });
      continue;
    }
    if (policy.policyType === 'CostCeiling') {
      if (criteria.budgetUnits === null) {
        rules.push(RULE_NAMES.excludeCostUnknown);
        excluded.push({ providerId: identity, reasonType: 'CostUnknown', detail: 'no declared cost, so a ceiling cannot be verified' });
        continue;
      }
      if (criteria.budgetUnits > policy.maxBudgetUnits) {
        rules.push(RULE_NAMES.excludeCostAboveCeiling);
        excluded.push({
          providerId: identity,
          reasonType: 'CostAboveCeiling',
          detail: `declared ${criteria.budgetUnits} exceeds the ceiling ${policy.maxBudgetUnits}`,
        });
        continue;
      }
    }
    if (policy.policyType === 'VerificationRate') {
      if (criteria.verificationPassRate === null) {
        rules.push(RULE_NAMES.excludeVerificationUnknown);
        excluded.push({ providerId: identity, reasonType: 'VerificationUnavailable', detail: 'no independent verification history' });
        continue;
      }
      if (criteria.verificationPassRate < policy.minVerificationPassRate) {
        rules.push(RULE_NAMES.excludeVerificationBelow);
        excluded.push({
          providerId: identity,
          reasonType: 'VerificationBelowThreshold',
          detail: `verified pass rate ${criteria.verificationPassRate} is below ${policy.minVerificationPassRate}`,
        });
        continue;
      }
    }
    if (policy.policyType === 'PriorityWeight') {
      const needed = [];
      if (policy.weights.deterministic !== undefined && entry.deterministic === undefined) needed.push('deterministic');
      if (policy.weights.cost !== undefined && criteria.budgetUnits === null) needed.push('budgetUnits');
      if (policy.weights.verification !== undefined && criteria.verificationPassRate === null) needed.push('verificationPassRate');
      if (policy.weights.priority !== undefined && criteria.priorityWeight === null) needed.push('priorityWeight');
      if (needed.length > 0) {
        rules.push(RULE_NAMES.excludeMetadataMissing);
        excluded.push({ providerId: identity, reasonType: 'MetadataMissing', detail: `missing ${needed.join(', ')}` });
        continue;
      }
    }
    considered.push({ provider, providerId: identity, criteria, score: null });
  }

  if (considered.length === 0) {
    const pendingReasonType = pendingReasonFor(excluded);
    return ok(
      decisionOf({
        selectionStatusType: 'Pending',
        policyType: policy.policyType,
        pendingReasonType,
        pendingReason: `every eligible provider was excluded: ${excluded
          .map((entry) => `${entry.providerId ?? 'unknown'}=${entry.reasonType}`)
          .join(', ')}`,
        selectedProvider: null,
        selectedProviderId: null,
        ranking: [],
        excluded,
        ruleNames: [...new Set(rules)],
        registryDiagnostics: [],
        evaluatedCount: candidates.length,
      }),
    );
  }

  // Policy-dependent ordering, then a canonical tie-break so the same inputs
  // always produce the same winner.
  if (policy.policyType === 'PriorityWeight') {
    normalizeScoreInputs(policy, considered);
    for (const entry of considered) entry.score = weightedScore(policy, entry.criteria);
    considered.sort(
      (left, right) => right.score - left.score || compareProviders(left.provider, right.provider),
    );
  } else {
    considered.sort(comparatorFor(policy));
  }
  for (const [index, entry] of considered.entries()) entry.rank = index + 1;

  const winner = considered[0];
  return ok(
    decisionOf({
      selectionStatusType: 'Selected',
      policyType: policy.policyType,
      pendingReasonType: null,
      pendingReason: null,
      selectedProvider: { ...winner.provider },
      selectedProviderId: winner.providerId,
      ranking: considered.map((entry) => ({
        rank: entry.rank,
        providerId: entry.providerId,
        offerId: entry.provider.offerId,
        deterministic: entry.criteria.deterministic,
        budgetUnits: entry.criteria.budgetUnits,
        verificationPassRate: entry.criteria.verificationPassRate,
        priorityWeight: entry.criteria.priorityWeight,
        score: entry.score,
      })),
      excluded,
      ruleNames: ruleOrderFor(policy, rules),
      registryDiagnostics: [],
      evaluatedCount: candidates.length,
    }),
  );
}

function comparatorFor(policy) {
  const tie = (left, right) => compareProviders(left.provider, right.provider);
  if (policy.policyType === 'DeterministicFirst') {
    return (left, right) =>
      Number(right.criteria.deterministic) - Number(left.criteria.deterministic) ||
      compareMissingLast(left.criteria.priorityWeight, right.criteria.priorityWeight, 'desc') ||
      compareMissingLast(left.criteria.verificationPassRate, right.criteria.verificationPassRate, 'desc') ||
      compareMissingLast(left.criteria.budgetUnits, right.criteria.budgetUnits, 'asc') ||
      tie(left, right);
  }
  if (policy.policyType === 'CostCeiling') {
    return (left, right) =>
      compareMissingLast(left.criteria.budgetUnits, right.criteria.budgetUnits, 'asc') ||
      Number(right.criteria.deterministic) - Number(left.criteria.deterministic) ||
      tie(left, right);
  }
  if (policy.policyType === 'VerificationRate') {
    return (left, right) =>
      compareMissingLast(left.criteria.verificationPassRate, right.criteria.verificationPassRate, 'desc') ||
      compareMissingLast(left.criteria.budgetUnits, right.criteria.budgetUnits, 'asc') ||
      tie(left, right);
  }
  return tie;
}

function ruleOrderFor(policy, collected) {
  const base = [...new Set(collected)];
  const ordered = [];
  const push = (name) => {
    if (!ordered.includes(name)) ordered.push(name);
  };
  if (base.includes(RULE_NAMES.excludeUnavailable)) push(RULE_NAMES.excludeUnavailable);
  push(RULE_NAMES.registryExclusions);
  if (policy.policyType === 'DeterministicFirst') {
    push(RULE_NAMES.preferDeterministic);
    push(RULE_NAMES.higherPriorityWeight);
    push(RULE_NAMES.higherVerification);
    push(RULE_NAMES.lowerCost);
  }
  if (policy.policyType === 'CostCeiling') {
    push(RULE_NAMES.excludeCostUnknown);
    push(RULE_NAMES.excludeCostAboveCeiling);
    push(RULE_NAMES.lowerCost);
  }
  if (policy.policyType === 'VerificationRate') {
    push(RULE_NAMES.excludeVerificationUnknown);
    push(RULE_NAMES.excludeVerificationBelow);
    push(RULE_NAMES.higherVerification);
  }
  if (policy.policyType === 'PriorityWeight') {
    push(RULE_NAMES.excludeMetadataMissing);
    push(RULE_NAMES.weightedScore);
  }
  push(RULE_NAMES.missingRanksLast);
  push(RULE_NAMES.canonicalTieBreak);
  for (const name of base) push(name);
  return ordered;
}

function pendingReasonFor(excluded) {
  if (excluded.length === 0) return 'NoEligibleCandidate';
  const reasons = new Set(excluded.map((entry) => entry.reasonType));
  if (reasons.has('ProviderUnavailable')) return 'ProviderUnavailable';
  const costReasons = ['CostAboveCeiling', 'CostUnknown'];
  if ([...reasons].every((reasonType) => costReasons.includes(reasonType))) return 'CostCeilingExceeded';
  const verificationReasons = ['VerificationBelowThreshold', 'VerificationUnavailable'];
  if ([...reasons].every((reasonType) => verificationReasons.includes(reasonType))) return 'VerificationUnavailable';
  if (reasons.has('MetadataMissing')) return 'MetadataMissing';
  return 'NoEligibleCandidate';
}

export function createSelector() {
  return Object.freeze({ select: selectProvider });
}
