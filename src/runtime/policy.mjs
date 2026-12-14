// Host policy declaration for one run.
//
// `open(commandId, plan, policy)` receives only the policy digest, so the host
// must register the declaration itself. The declaration is what makes the
// mandatory gates, their independent producing tasks, the per-attempt cost and
// the resumable checkpoint types explicit instead of guessed:
//
//   digest            the digest the run pins; open rejects any other value
//   mandatoryGates    gates every Publish task must pass, even if its own
//                     `requires` was edited in a later graph revision
//   gateSources       gate -> the task that must have Succeeded before the gate
//                     can be decided; these edges join cycle detection
//   cost              budget units one attempt consumes per dimension
//   checkpointTypes   checkpoint type ids the host allows resuming from
//   independentReview a decision by the run's directing principal is refused
//   retryableFailures an attempt that failed before maxAttempts leaves the task
//                     Suspended instead of Failed

import { canonicalDigest } from '../core/canonical.mjs';
import { CODES } from './codes.mjs';
import { fail } from './errors.mjs';
import { assertDigest, assertExact, assertId, assertIdSet, assertObject, assertUInt } from './fields.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export function normalizePolicy(policy) {
  // The digest alone is accepted: a host that declares no gate needs no record.
  if (typeof policy === 'string') {
    assertDigest(policy, '$policy');
    return Object.freeze({
      digest: policy,
      declared: false,
      mandatoryGates: Object.freeze([]),
      gateSources: Object.freeze({}),
      cost: Object.freeze({}),
      checkpointTypes: Object.freeze([]),
      independentReview: true,
      retryableFailures: true,
    });
  }
  assertObject(policy, '$policy');
  assertExact(
    policy,
    ['digest'],
    ['mandatoryGates', 'gateSources', 'cost', 'checkpointTypes', 'independentReview', 'retryableFailures'],
    '$policy',
  );
  assertDigest(policy.digest, '$policy.digest');
  const mandatoryGates = hasOwn.call(policy, 'mandatoryGates') ? [...assertIdSet(policy.mandatoryGates, '$policy.mandatoryGates')] : [];
  const checkpointTypes = hasOwn.call(policy, 'checkpointTypes')
    ? [...assertIdSet(policy.checkpointTypes, '$policy.checkpointTypes')]
    : [];

  const gateSources = {};
  if (hasOwn.call(policy, 'gateSources')) {
    assertObject(policy.gateSources, '$policy.gateSources');
    for (const [key, value] of Object.entries(policy.gateSources)) {
      assertId(key, '$policy.gateSources key');
      assertId(value, `$policy.gateSources.${key}`);
      gateSources[key] = value;
    }
  }
  for (const gate of mandatoryGates) {
    if (hasOwn.call(gateSources, gate)) {
      assertId(gateSources[gate], `$policy.gateSources.${gate}`);
    }
  }

  const cost = {};
  if (hasOwn.call(policy, 'cost')) {
    assertObject(policy.cost, '$policy.cost');
    for (const [key, value] of Object.entries(policy.cost)) {
      assertId(key, '$policy.cost key');
      assertUInt(value, `$policy.cost.${key}`);
      cost[key] = value;
    }
  }

  if (hasOwn.call(policy, 'independentReview')) {
    if (typeof policy.independentReview !== 'boolean') {
      fail(CODES.policyInvalid, '$policy.independentReview must be a boolean');
    }
  }
  if (hasOwn.call(policy, 'retryableFailures')) {
    if (typeof policy.retryableFailures !== 'boolean') {
      fail(CODES.policyInvalid, '$policy.retryableFailures must be a boolean');
    }
  }

  return Object.freeze({
    digest: policy.digest,
    declared: true,
    mandatoryGates: Object.freeze(mandatoryGates),
    gateSources: Object.freeze(gateSources),
    cost: Object.freeze(cost),
    checkpointTypes: Object.freeze(checkpointTypes),
    independentReview: policy.independentReview !== false,
    retryableFailures: policy.retryableFailures !== false,
  });
}

export function policyDigestOf(policy) {
  return normalizePolicy(policy).digest;
}

// The cost an attempt consumes per budget dimension. A dimension the host did
// not price costs one unit, so a plan budget of N admits N attempts by default.
export function attemptCost(policy, dimensions) {
  const cost = {};
  for (const dimension of dimensions) {
    const declared = policy.cost[dimension];
    cost[dimension] = typeof declared === 'number' ? declared : 1;
  }
  return cost;
}

// A dimension-less budget never runs out, so a host that declares no budget is
// not forced to invent one.
export function costIsAffordable(remaining, cost) {
  for (const [dimension, amount] of Object.entries(cost)) {
    const available = remaining[dimension] ?? 0;
    if (available < amount) return false;
  }
  return true;
}

// The permission token one grant must carry to run one task. Publish work needs
// the resource write permission from the coordination layer; every other effect
// needs the task's own execution permission.
export function requiredPermission(task, effectType) {
  if (effectType === 'Publish') return `publish.${task.target.resourceId}`;
  return `execute.${task.taskId}`;
}

export function grantsPermission(grant, permission) {
  return Array.isArray(grant.permissions) && grant.permissions.includes(permission);
}

// A policy record is part of the delivery, not of the wire format, so its
// identity is its digest over the declaration body.
export function declarePolicy(body) {
  assertObject(body, '$policy');
  return { ...body, digest: canonicalDigest(body) };
}
