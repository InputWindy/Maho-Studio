// Read-only questions the command handlers and the scheduler both ask.
//
// Nothing here mutates state. Each answer is computed from the current graph
// revision, the current provider snapshot and the current journal-derived state,
// which is what makes a decision reflected immediately in the next admission
// test and a provider snapshot replacement visible to a resumed node.

import { computeDecisionSubject, computeGrantSubject } from '../core/validators.mjs';
import { isExpired, nowIso } from '../coordination/support.mjs';
import { artifactRefsOf, effectiveGates, inputsDigestOf, operatorKeyOf, resolveInputs, subjectValuesOf } from './graph.mjs';
import { attemptCost, costIsAffordable, requiredPermission } from './policy.mjs';
import { remainingOf } from './state.mjs';

export function operatorOf(ctx, task) {
  return ctx.deps.operators.get(operatorKeyOf(task.need.operator)) ?? null;
}

export function gatesOf(ctx, task) {
  return effectiveGates(task, operatorOf(ctx, task), ctx.deps.policy);
}

export function resolutionFor(ctx, need) {
  return ctx.deps.registry.resolve(ctx.deps.catalog, need, ctx.deps.allowedProviders, {
    probes: ctx.deps.probes,
  });
}

export function inputsFor(ctx, state, node) {
  return resolveInputs(node.task, (taskId) => state.tasks.get(taskId), operatorOf(ctx, node.task));
}

// The current decision of one gate: the decision no other decision replaces.
// Two unreplaced decisions are an ambiguity, never a silent pick.
export function currentDecisionOf(state, taskId, gateId) {
  const scoped = [];
  const replaced = new Set();
  for (const decision of state.decisions.values()) {
    if (decision.taskId !== taskId || decision.gateId !== gateId) continue;
    scoped.push(decision);
    if (decision.replaces !== undefined) replaced.add(decision.replaces);
  }
  const current = scoped.filter((decision) => !replaced.has(decision.decisionId));
  if (current.length === 0) return { decision: null, ambiguous: false };
  if (current.length > 1) return { decision: null, ambiguous: true };
  return { decision: current[0], ambiguous: false };
}

export function decisionIdsFor(ctx, state, node) {
  const ids = [];
  for (const gateId of gatesOf(ctx, node.task)) {
    const { decision } = currentDecisionOf(state, node.taskId, gateId);
    if (decision !== null) ids.push(decision.decisionId);
  }
  return ids.sort();
}

// The subject a reviewer is asked to judge, recomputed from the values the node
// would consume right now. A decision made against an older input revision will
// not match this digest, which is how a copied or stale approval is refused.
export function reviewSubjectOf(ctx, state, node, gateId) {
  const resolved = inputsFor(ctx, state, node);
  if (resolved.statusType !== 'Ok') {
    return { statusType: 'Unavailable', reasonType: resolved.reasonType, taskId: resolved.taskId, port: resolved.port };
  }
  const subjects = subjectValuesOf(resolved.inputs);
  const evidence = artifactRefsOf(resolved.inputs);
  const subject = computeDecisionSubject({
    runId: state.runId,
    taskId: node.taskId,
    gateId,
    policy: state.policy,
    subjects,
    evidence,
  });
  return { statusType: 'Ok', inputs: resolved.inputs, subjects, evidence, subject };
}

export function reviewFor(state, taskId, gateId) {
  return state.reviews.get(`${taskId}/${gateId}`) ?? null;
}

// gateReport -> { satisfied, reasons: [{ gateId, reasonType, code, message }] }
//
// Every reason carries a machine-readable reasonType so a caller never has to
// interpret prose to tell a missing decision from a stale one.
export function gateReport(ctx, state, node) {
  const reasons = [];
  for (const gateId of gatesOf(ctx, node.task)) {
    // A gate whose evidence has to come from an independent task cannot be
    // satisfied before that task finished: a decision taken earlier would judge
    // evidence that does not exist yet.
    const source = ctx.deps.policy.gateSources[gateId];
    if (source !== undefined) {
      const sourceNode = state.tasks.get(source);
      if (sourceNode === undefined || sourceNode.state !== 'Succeeded') {
        reasons.push({
          gateId,
          reasonType: 'SourcePending',
          code: 'runtime.gate-unsatisfied',
          message: `gate ${gateId} is reviewed by ${source}, which is ${sourceNode === undefined ? 'not in this graph' : sourceNode.state}`,
        });
        continue;
      }
    }
    const review = reviewFor(state, node.taskId, gateId);
    if (review === null) {
      reasons.push({ gateId, reasonType: 'MissingReview', code: 'runtime.review-missing', message: `gate ${gateId} has no review request` });
      continue;
    }
    const live = reviewSubjectOf(ctx, state, node, gateId);
    if (live.statusType !== 'Ok') {
      reasons.push({
        gateId,
        reasonType: 'Unavailable',
        code: 'runtime.gate-unsatisfied',
        message: `gate ${gateId} cannot be judged because the inputs are unavailable (${live.reasonType})`,
      });
      continue;
    }
    if (review.subject !== live.subject) {
      reasons.push({
        gateId,
        reasonType: 'StaleReview',
        code: 'runtime.decision-subject',
        message: `gate ${gateId} was reviewed against ${review.subject}, but the task's inputs now hash to ${live.subject}`,
      });
      continue;
    }
    const { decision, ambiguous } = currentDecisionOf(state, node.taskId, gateId);
    if (ambiguous) {
      reasons.push({ gateId, reasonType: 'Ambiguous', code: 'runtime.decision-replacement', message: `gate ${gateId} has more than one current decision` });
      continue;
    }
    if (decision === null) {
      reasons.push({ gateId, reasonType: 'MissingDecision', code: 'runtime.decision-subject', message: `gate ${gateId} has no current decision` });
      continue;
    }
    if (decision.subject !== live.subject) {
      reasons.push({
        gateId,
        reasonType: 'StaleDecision',
        code: 'runtime.decision-subject',
        message: `the decision ${decision.decisionId} answers ${decision.subject}, not the current subject ${live.subject}`,
      });
      continue;
    }
    if (decision.verdictType === 'Reject') {
      reasons.push({ gateId, reasonType: 'Rejected', code: 'runtime.gate-unsatisfied', message: `gate ${gateId} was rejected by ${decision.reviewerId}` });
      continue;
    }
    if (decision.verdictType === 'MoreEvidence') {
      reasons.push({ gateId, reasonType: 'MoreEvidence', code: 'runtime.gate-unsatisfied', message: `gate ${gateId} requires more evidence` });
    }
  }
  return { satisfied: reasons.length === 0, reasons };
}

export function nowOf(ctx) {
  return nowIso(ctx.deps.clock());
}

export function grantSubjectOf(ctx, state, node, provider, inputs, decisions = decisionIdsFor(ctx, state, node)) {
  return computeGrantSubject({
    runId: state.runId, task: node.taskId, provider, inputs, policy: state.policy, decisions,
  });
}

// Only the current binding can authorize a start. Recompute its subject on
// resume as well as dispatch, using the same resolution as the invocation.
export function grantFor(ctx, state, node, resolution = resolutionFor(ctx, node.task.need), resolved = inputsFor(ctx, state, node)) {
  const current = grantUsable(ctx, state, node, node.grantId);
  if (!current.usable || resolution.statusType !== 'Bound' || resolved.statusType !== 'Ok') return null;
  const subject = grantSubjectOf(ctx, state, node, resolution.provider, resolved.inputs);
  return current.entry.grant.subject === subject ? current.entry : null;
}

export function grantUsable(ctx, state, node, grantId) {
  const entry = state.grants.get(grantId);
  if (entry === undefined) return { usable: false, reasonType: 'Unknown' };
  if (entry.taskId !== node.taskId) return { usable: false, reasonType: 'Scope' };
  if (entry.revoked) return { usable: false, reasonType: 'Revoked' };
  if (entry.consumedBy !== null) return { usable: false, reasonType: 'Consumed' };
  if (isExpired(entry.grant.expiresAt, nowOf(ctx))) return { usable: false, reasonType: 'Expired' };
  return { usable: true, entry };
}

export function costFor(ctx, state) {
  return attemptCost(ctx.deps.policy, Object.keys(state.budgetTotal));
}

export function budgetReport(ctx, state) {
  const cost = costFor(ctx, state);
  const remaining = remainingOf(state);
  return { cost, remaining, affordable: costIsAffordable(remaining, cost) };
}

export function permissionFor(ctx, task) {
  return requiredPermission(task, operatorOf(ctx, task)?.effectType ?? 'Compute');
}

export function environmentOf(ctx) {
  return ctx.deps.environment();
}

export function inputsDigestOfState(ctx, node, state) {
  const resolved = inputsFor(ctx, state, node);
  if (resolved.statusType !== 'Ok') return null;
  return inputsDigestOf(resolved.inputs);
}

export function providerSnapshotOf(ctx) {
  return {
    catalogDigest: ctx.deps.catalogDigest,
    providers: ctx.deps.allowedProviders.length,
  };
}
