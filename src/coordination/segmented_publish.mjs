// Multi-step publish planning.
//
// D4 in CORE_PROTOCOL.md is blunt: one visible write may only span one resource
// whose result can be confirmed on its own, and no protocol level rollback
// exists across tools. When a task wants to write several targets through
// several tools, the honest answer is not a bigger transaction. It is an
// explicit sequence of single-target segments, each with its own conditional
// commit point, its own proof and its own compensation boundary.
//
// `planSegmentedPublish` does exactly that and refuses the inputs it cannot
// order or verify: an empty list, a duplicate step, a dependency on an unknown
// step, a cycle, a step whose verification does not read its own target, and
// two unordered steps that write the same resource.

import { canonicalDigest } from '../core/canonical.mjs';
import { isValidId, isValidSet } from '../core/validators.mjs';
import { COMPENSATION_TYPES, SEGMENT_PROOF_TYPES, SEGMENT_ROLLBACK_TYPES } from './ports.mjs';
import { compareText, isPlainObject, ok, rejected } from './support.mjs';

const STEP_FIELDS = ['stepId', 'target', 'compensable'];
const STEP_OPTIONAL_FIELDS = ['after', 'reads', 'toolId'];

function fail(code, message) {
  return rejected(code, message);
}

function readTarget(value, path) {
  if (!isPlainObject(value)) return { error: fail('segments.target', `${path} must be an object`) };
  const keys = Object.getOwnPropertyNames(value);
  if (keys.some((key) => key !== 'resourceId' && key !== 'expectedRevision')) {
    return { error: fail('segments.unknown-field', `${path} has an unknown field`) };
  }
  if (!isValidId(value.resourceId)) {
    return { error: fail('segments.target', `${path}.resourceId must be an ASCII identifier`) };
  }
  if (value.expectedRevision !== null && !isValidId(value.expectedRevision)) {
    return { error: fail('segments.target', `${path}.expectedRevision must be an identifier or null`) };
  }
  return { target: { resourceId: value.resourceId, expectedRevision: value.expectedRevision } };
}

function readIdSet(value, path) {
  if (!Array.isArray(value) || !isValidSet(value)) {
    return { error: fail('segments.order-set', `${path} must be ASCII ascending, without duplicates`) };
  }
  for (const [index, entry] of value.entries()) {
    if (!isValidId(entry)) return { error: fail('segments.order-set', `${path}[${index}] must be an ASCII identifier`) };
  }
  return { value };
}

function readStep(step, index) {
  const path = `steps[${index}]`;
  if (!isPlainObject(step)) return { error: fail('segments.step', `${path} must be an object`) };
  for (const key of Object.getOwnPropertyNames(step)) {
    if (!STEP_FIELDS.includes(key) && !STEP_OPTIONAL_FIELDS.includes(key)) {
      return { error: fail('segments.unknown-field', `${path} has an unknown field "${key}"`) };
    }
    const descriptor = Object.getOwnPropertyDescriptor(step, key);
    if (!descriptor || !('value' in descriptor)) {
      return { error: fail('segments.accessor', `${path}.${key} uses an accessor property`) };
    }
  }
  for (const key of STEP_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(step, key)) {
      return { error: fail('segments.missing-field', `${path} is missing required field "${key}"`) };
    }
  }
  if (!isValidId(step.stepId)) return { error: fail('segments.step', `${path}.stepId must be an ASCII identifier`) };
  if (typeof step.compensable !== 'boolean') {
    return { error: fail('segments.compensable', `${path}.compensable must be a boolean`) };
  }
  const targetResult = readTarget(step.target, `${path}.target`);
  if (targetResult.error) return targetResult;
  let after = [];
  if (step.after !== undefined) {
    const afterResult = readIdSet(step.after, `${path}.after`);
    if (afterResult.error) return afterResult;
    after = afterResult.value;
  }
  let reads = [targetResult.target.resourceId];
  if (step.reads !== undefined) {
    const readsResult = readIdSet(step.reads, `${path}.reads`);
    if (readsResult.error) return readsResult;
    reads = readsResult.value;
  }
  if (!reads.includes(targetResult.target.resourceId)) {
    return {
      error: fail(
        'segments.unverifiable',
        `${path}.reads must include its own target ${targetResult.target.resourceId}; a segment that does not re-read its target has no independent proof`,
      ),
    };
  }
  let toolId = null;
  if (step.toolId !== undefined) {
    if (!isValidId(step.toolId)) return { error: fail('segments.step', `${path}.toolId must be an ASCII identifier`) };
    toolId = step.toolId;
  }
  return {
    step: {
      stepId: step.stepId,
      target: targetResult.target,
      compensable: step.compensable,
      after,
      reads,
      toolId,
      declaredIndex: index,
    },
  };
}

function transitiveClosure(stepIds, dependencies) {
  const closure = new Map();
  for (const stepId of stepIds) closure.set(stepId, new Set());
  for (const stepId of stepIds) {
    const stack = [...(dependencies.get(stepId) ?? [])];
    const seen = new Set();
    while (stack.length > 0) {
      const dependency = stack.pop();
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      stack.push(...(dependencies.get(dependency) ?? []));
    }
    closure.set(stepId, seen);
  }
  return closure;
}

export function planSegmentedPublish(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return fail('segments.empty', 'a segmented publish needs at least one single-target step');
  }
  const parsed = [];
  for (const [index, step] of steps.entries()) {
    const result = readStep(step, index);
    if (result.error) return result.error;
    parsed.push(result.step);
  }

  const byStepId = new Map();
  for (const step of parsed) {
    if (byStepId.has(step.stepId)) {
      return fail('segments.duplicate-step', `steps repeat stepId ${step.stepId}`);
    }
    byStepId.set(step.stepId, step);
  }

  const dependencies = new Map();
  for (const step of parsed) {
    for (const dependency of step.after) {
      if (dependency === step.stepId) {
        return fail('segments.self-edge', `step ${step.stepId} lists itself in after`);
      }
      if (!byStepId.has(dependency)) {
        return fail('segments.unknown-after', `step ${step.stepId} depends on unknown step ${dependency}`);
      }
    }
    dependencies.set(step.stepId, [...step.after]);
  }

  const closure = transitiveClosure(parsed.map((step) => step.stepId), dependencies);
  for (const [stepId, reached] of closure) {
    if (reached.has(stepId)) {
      return fail('segments.cycle', `the segmented publish contains a cycle through ${stepId}`);
    }
  }

  const byResource = new Map();
  for (const step of parsed) {
    const list = byResource.get(step.target.resourceId) ?? [];
    list.push(step);
    byResource.set(step.target.resourceId, list);
  }
  for (const [resourceId, group] of byResource) {
    for (let left = 0; left < group.length; left += 1) {
      for (let right = left + 1; right < group.length; right += 1) {
        const a = group[left].stepId;
        const b = group[right].stepId;
        if (!closure.get(a).has(b) && !closure.get(b).has(a)) {
          return fail(
            'segments.ambiguous-order',
            `steps ${a} and ${b} both write ${resourceId} without an explicit order; a single-target segment has to state which one comes first`,
          );
        }
      }
    }
  }

  // Stable topological order: always emit the ready step that was declared
  // first, so the plan is deterministic for the same input.
  const remaining = new Map(parsed.map((step) => [step.stepId, new Set(step.after)]));
  const order = [];
  while (order.length < parsed.length) {
    const ready = parsed
      .filter((step) => remaining.has(step.stepId) && remaining.get(step.stepId).size === 0)
      .sort((left, right) => left.declaredIndex - right.declaredIndex);
    if (ready.length === 0) {
      return fail('segments.cycle', 'the segmented publish cannot be ordered');
    }
    const next = ready[0];
    order.push(next);
    remaining.delete(next.stepId);
    for (const pending of remaining.values()) pending.delete(next.stepId);
  }

  const positioned = order.map((step, position) => ({ step, position }));
  const planSteps = positioned.map(({ step, position }) => {
    const compensationType = step.compensable ? 'ConditionalRevert' : 'ManualTakeover';
    if (!COMPENSATION_TYPES.includes(compensationType)) {
      throw new TypeError(`unknown compensation type ${compensationType}`);
    }
    return {
      stepId: step.stepId,
      order: position,
      toolId: step.toolId,
      target: step.target,
      isolationType: 'AttemptWide',
      blockedUntilStepIds: [...step.after].sort(compareText),
      proofRequired: SEGMENT_PROOF_TYPES[0],
      verification: {
        reads: [...step.reads],
        requireRevisionAdvance: true,
        requireIndependentProof: true,
      },
      compensation: {
        compensationType,
        boundaryStepId: step.stepId,
        grantRequired: true,
        attemptRequired: true,
        operationIdRequired: true,
        evidenceRequired: true,
      },
    };
  });

  const barriers = [];
  for (const { step } of positioned) {
    for (const dependency of [...step.after].sort(compareText)) {
      barriers.push({ fromStepId: dependency, toStepId: step.stepId });
    }
  }
  barriers.sort((left, right) => compareText(left.toStepId, right.toStepId) || compareText(left.fromStepId, right.fromStepId));

  const plan = {
    planType: 'SegmentedPublish',
    atomicAcrossTools: false,
    rollbackType: SEGMENT_ROLLBACK_TYPES[0],
    steps: planSteps,
    barriers,
  };
  return ok({ ...plan, digest: canonicalDigest(plan) });
}
