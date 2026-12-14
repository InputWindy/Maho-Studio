// The state-change vocabulary.
//
// A command or a scheduling round only ever describes what it wants to happen;
// these builders turn an intention into the closed effect records the context
// persists and the reducer folds in. `transitionEffect` is the only place that
// consults the transition table, so an illegal edge cannot be written even if a
// future handler forgets to check.

import { canonicalDigest } from '../core/canonical.mjs';
import { CODES } from './codes.mjs';
import { fail } from './errors.mjs';
import { buildGap } from './gaps.mjs';
import { environmentOf, inputsDigestOfState, operatorOf } from './query.mjs';
import { canTransition } from './states.mjs';

export function transitionEffect(node, to, extra = {}) {
  if (!canTransition(node.state, to)) {
    fail(CODES.invalidTransition, `task ${node.taskId} cannot move from ${node.state} to ${to}`, {
      taskId: node.taskId,
    });
  }
  return { effectType: 'TaskState', taskId: node.taskId, from: node.state, to, ...extra };
}

// The structured gap a node carries while it waits, plus the suspension that
// records it. The acceptance artifact addresses the canonical material of the
// gap, so the host can hand the same bytes to a planning plugin later.
export function suspensionEffect(ctx, state, node, spec) {
  const resolvedDigest = inputsDigestOfState(ctx, node, state);
  const operator = operatorOf(ctx, node.task);
  const diagnostics = spec.diagnostics ?? [];
  const gap = buildGap({
    gapType: spec.gapType,
    runId: state.runId,
    taskId: node.taskId,
    need: node.task.need,
    inputs: resolvedDigest ?? canonicalDigest({}),
    diagnostics,
    reproduction: {
      planRevision: state.revision,
      taskId: node.taskId,
      task: node.task,
      resolvedInputsDigest: resolvedDigest,
      attemptCount: node.attempts.length,
      environment: environmentOf(ctx),
      resumeCommands: spec.resumeCommands ?? ['review', 'decide', 'bind', 'resume', 'runUntilQuiescent'],
    },
    expectedSemantics: {
      operator: node.task.need.operator,
      features: node.task.need.features,
      effectType: operator === null ? null : operator.effectType,
    },
    resumeCondition: spec.resumeCondition ?? { conditionType: 'InterruptionReviewed', taskId: node.taskId },
  });
  return transitionEffect(node, 'Suspended', {
    reasonType: spec.reasonType ?? spec.gapType,
    gap,
    diagnostics,
  });
}

export function checkpointDiscardEffect(node, diagnostics) {
  const effect = {
    effectType: 'CheckpointDiscarded',
    taskId: node.taskId,
    diagnostics: diagnostics ?? [],
  };
  if (node.checkpoint !== null) {
    effect.attemptId = node.checkpoint.attemptId;
    effect.fingerprint = node.checkpoint.fingerprint;
  }
  return effect;
}
