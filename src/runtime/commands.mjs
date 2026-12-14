// Host control commands.
//
// Every command follows the same order, fixed by RUN_SEMANTICS.md section 1:
// authenticate the caller (the host passes its authenticated principal once),
// deduplicate by commandId and request digest, compare expectedSeq, validate
// against the current graph revision and state, build effects, persist, apply.
//
// The handlers never mutate state themselves: they produce effects, the context
// projects them for the returned RunView and folds them in after the journal
// accepted the event.

import { canonicalDigest } from '../core/canonical.mjs';
import { checkGraph, isValidId } from '../core/validators.mjs';
import { TERMINAL_INTENT_STATES } from '../coordination/ports.mjs';
import { isExpired } from '../coordination/support.mjs';
import { CODES } from './codes.mjs';
import { fail, ok, rejectionOf } from './errors.mjs';
import { checkCommand, checkDecision, checkGrant, checkProposal } from './guards.mjs';
import { checkReviewGraph, dependencyIds, inputsDigestOf } from './graph.mjs';
import { compareCheckpoint, describeCheckpoint } from './checkpoint.mjs';
import { attemptCost, requiredPermission } from './policy.mjs';
import {
  budgetReport,
  costFor,
  currentDecisionOf,
  decisionIdsFor,
  environmentOf,
  gateReport,
  gatesOf,
  grantFor,
  grantSubjectOf,
  inputsFor,
  nowOf,
  operatorOf,
  permissionFor,
  resolutionFor,
  reviewFor,
  reviewSubjectOf,
} from './query.mjs';
import { canTransition, isTerminal } from './states.mjs';
import { checkpointDiscardEffect, suspensionEffect, transitionEffect } from './effects.mjs';
import { remainingOf, viewOf, createRunState } from './state.mjs';

export function createCommands(ctx) {
  const deps = ctx.deps;

  async function handle(work) {
    return ctx.enqueue(async () => {
      try {
        return ok(await work());
      } catch (error) {
        return rejectionOf(error);
      }
    });
  }

  // ---- shared admission ----------------------------------------------------

  async function begin(commandValue, method, params) {
    const cmd = checkCommand(commandValue);
    const requestDigest = canonicalDigest({ method, params });
    const state = await ctx.ensureRun(cmd.runId);
    if (state.policy !== deps.policy.digest) {
      fail(CODES.policyUnknown, `the run ${cmd.runId} was opened under policy ${state.policy}, not ${deps.policy.digest}`);
    }
    const handled = state.commands.get(cmd.commandId);
    if (handled !== undefined) {
      if (handled.method !== method || handled.requestDigest !== requestDigest) {
        fail(
          CODES.commandConflict,
          `the command ${cmd.commandId} was already processed as ${handled.method} with a different request digest`,
        );
      }
      return { replay: true, state, cmd, requestDigest, result: handled.result };
    }
    if (state.statusType === 'Closed') {
      fail(CODES.closed, `the run ${cmd.runId} is closed and accepts no further command`);
    }
    if (cmd.expectedSeq !== state.seq) {
      fail(
        CODES.seqConflict,
        `the command ${cmd.commandId} expected seq ${cmd.expectedSeq}, but the run ${cmd.runId} is at seq ${state.seq}`,
      );
    }
    return { replay: false, state, cmd, requestDigest };
  }

  function requireNode(state, taskId) {
    const node = state.tasks.get(taskId);
    if (node === undefined) fail(CODES.taskNotFound, `task ${taskId} is not part of run ${state.runId}`, { taskId });
    return node;
  }

  // Every content a node's attempts already produced, read from the receipts the
  // journal holds. Rework must be able to point at one of them.
  function producedContentsOf(state, node) {
    const contents = new Set();
    const collect = (output) => {
      for (const value of Object.values(output ?? {})) {
        if (value !== null && typeof value === 'object' && value.storageType === 'Artifact') {
          contents.add(value.artifact.content);
        }
      }
    };
    for (const record of node.attempts) {
      const receipt = state.receipts.get(record.attempt.attemptId);
      if (receipt === undefined) continue;
      for (const outcome of [receipt.result, receipt.reconciliation]) {
        if (outcome === undefined || outcome === null) continue;
        for (const artifact of outcome.artifacts ?? []) contents.add(artifact.content);
        collect(outcome.outputs);
        if (outcome.output !== undefined) collect(outcome.output.outputs);
      }
      for (const reconciliation of state.reconciliations.get(record.attempt.attemptId) ?? []) {
        if (reconciliation.reconciliation !== undefined && reconciliation.reconciliation.output !== undefined) {
          collect(reconciliation.reconciliation.output.outputs);
        }
      }
    }
    return contents;
  }

  function discardCheckpointEffect(node, diagnostics) {
    return checkpointDiscardEffect(node, diagnostics);
  }

  // ---- open ----------------------------------------------------------------

  async function doOpen(commandId, planValue, policyValue) {
    if (!isValidId(commandId)) fail(CODES.id, 'open needs a commandId, which is an ASCII identifier');
    const requestDigest = canonicalDigest({ method: 'open', params: { plan: planValue, policy: policyValue } });
    const known = ctx.openIndex.get(commandId);
    if (known !== undefined) {
      if (known.requestDigest !== requestDigest) {
        fail(CODES.commandConflict, `the command ${commandId} already opened a run with a different plan or policy`);
      }
      const existing = await ctx.ensureRun(known.runId);
      return viewOf(existing);
    }
    if (policyValue !== deps.policy.digest) {
      fail(
        CODES.policyUnknown,
        `open pinned policy ${JSON.stringify(policyValue)}, but this host declares ${deps.policy.digest}`,
      );
    }
    const checked = checkGraph(deps.contracts, planValue);
    if (checked.statusType === 'Rejected') {
      fail(CODES.planInvalid, checked.diagnostics[0].message, { diagnostics: checked.diagnostics });
    }
    const reviewGraph = checkReviewGraph(planValue, deps.operators, deps.policy);
    if (reviewGraph.statusType === 'Rejected') fail(reviewGraph.code, reviewGraph.message);

    const runId = `run.${commandId}`;
    const existingRuns = await ctx.journal.runIds();
    if (ctx.runs.has(runId) || existingRuns.includes(runId)) {
      // The run already exists. If this exact open command created it, the
      // answer is the original view - even on a host that did not replay first.
      const existing = ctx.recover === null ? ctx.runs.get(runId) ?? null : await ctx.recover(runId);
      if (existing !== null) {
        const handled = existing.commands.get(commandId);
        if (handled !== undefined && handled.requestDigest === requestDigest) {
          ctx.openIndex.set(commandId, { runId, requestDigest });
          return viewOf(existing);
        }
        fail(CODES.commandConflict, `the run ${runId} already exists and was opened with a different plan or policy`);
      }
      fail(CODES.runExists, `the run ${runId} already exists in this journal`);
    }
    const state = createRunState(runId);
    const result = await ctx.commitOpened(state, {
      commandId,
      requestDigest,
      plan: structuredClone(planValue),
      policy: policyValue,
    });
    ctx.runs.set(runId, state);
    ctx.openIndex.set(commandId, { runId, requestDigest });
    return result;
  }

  // ---- append --------------------------------------------------------------

  async function doAppend(commandValue, proposalValue) {
    const proposal = checkProposal(proposalValue);
    const begun = await begin(commandValue, 'append', { proposal });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    if (state.statusType !== 'Open') {
      fail(CODES.closed, `the run ${state.runId} is ${state.statusType}; a graph revision cannot be appended`);
    }
    if (proposal.runId !== cmd.runId) {
      fail(CODES.commandInvalid, `the proposal belongs to ${proposal.runId}, not ${cmd.runId}`);
    }
    if (proposal.baseRevision !== state.revision) {
      fail(
        CODES.revisionConflict,
        `the proposal was prepared against graph revision ${proposal.baseRevision}, but the run is at ${state.revision}`,
      );
    }

    const superseded = new Set(proposal.supersede);
    for (const taskId of proposal.supersede) {
      const node = requireNode(state, taskId);
      if (node.state === 'Running' || node.state === 'Stopping' || node.state === 'Reconciling') {
        fail(
          CODES.supersedeRunning,
          `task ${taskId} is ${node.state}; a started node is never rewritten in place, only stopped first`,
          { taskId },
        );
      }
      if (isTerminal(node.state)) {
        fail(
          CODES.supersedeTerminal,
          `task ${taskId} is already ${node.state}; completed work keeps its history and rework adds a successor node`,
          { taskId },
        );
      }
      if (!canTransition(node.state, 'Superseded')) {
        fail(CODES.invalidTransition, `task ${taskId} cannot move from ${node.state} to Superseded`, { taskId });
      }
    }

    const knownIds = new Set(state.order);
    for (const task of proposal.add) {
      if (knownIds.has(task.taskId)) {
        fail(CODES.taskExists, `the proposal adds task ${task.taskId}, which already exists in this run`, {
          taskId: task.taskId,
        });
      }
      knownIds.add(task.taskId);
    }

    // Every unfinished consumer of a superseded node must be superseded in the
    // same proposal; a silent half-graph would leave a node waiting forever.
    for (const taskId of state.order) {
      if (superseded.has(taskId)) continue;
      const node = state.tasks.get(taskId);
      if (isTerminal(node.state)) continue;
      for (const dependency of dependencyIds(node.task)) {
        if (superseded.has(dependency)) {
          fail(
            CODES.supersedeConsumer,
            `task ${taskId} is not finished and still consumes the superseded ${dependency}; it must be superseded in the same proposal`,
            { taskId },
          );
        }
      }
    }

    // Rework has to carry the old evidence forward. When the superseded node
    // already produced artifacts, the successor must either consume one of its
    // outputs or the proposal must attach a reference to what was produced; a
    // silent drop would make the rework unattributable.
    const consumedFromSuperseded = new Set();
    for (const task of proposal.add) {
      for (const binding of Object.values(task.inputs)) {
        if (binding.sourceType === 'Output' && superseded.has(binding.taskId)) {
          consumedFromSuperseded.add(binding.taskId);
        }
      }
    }
    for (const taskId of proposal.supersede) {
      if (consumedFromSuperseded.has(taskId)) continue;
      const produced = producedContentsOf(state, state.tasks.get(taskId));
      if (produced.size === 0) continue;
      const linked = proposal.evidence.some(
        (artifact) => produced.has(artifact.content) || artifact.dependencies.some((dependency) => produced.has(dependency)),
      );
      if (!linked) {
        fail(
          CODES.supersedeEvidence,
          `task ${taskId} already produced ${produced.size} artifact(s); the successor must reference one of them in proposal.evidence or consume one of its outputs`,
          { taskId },
        );
      }
    }

    const tasks = [...state.order.map((taskId) => state.tasks.get(taskId).task), ...proposal.add];
    const nextPlan = { tasks, budget: { ...state.budgetTotal } };
    const checked = checkGraph(deps.contracts, nextPlan);
    if (checked.statusType === 'Rejected') {
      fail(CODES.planInvalid, checked.diagnostics[0].message, { diagnostics: checked.diagnostics });
    }
    const reviewGraph = checkReviewGraph(nextPlan, deps.operators, deps.policy);
    if (reviewGraph.statusType === 'Rejected') fail(reviewGraph.code, reviewGraph.message);

    // Budget legality: the worst case an added node can consume has to fit the
    // remaining allowance, so an append cannot promise work it can never run.
    const cost = attemptCost(deps.policy, Object.keys(state.budgetTotal));
    const remaining = remainingOf(state);
    for (const task of proposal.add) {
      for (const [dimension, amount] of Object.entries(cost)) {
        const required = amount * task.maxAttempts;
        if ((remaining[dimension] ?? 0) < required) {
          fail(
            CODES.budgetInvalid,
            `task ${task.taskId} could consume ${required} ${dimension} units but only ${remaining[dimension] ?? 0} remain`,
            { taskId: task.taskId },
          );
        }
      }
    }

    const effects = [];
    for (const taskId of proposal.supersede) {
      const node = state.tasks.get(taskId);
      if (node.checkpoint !== null) effects.push(discardCheckpointEffect(node, []));
      effects.push(transitionEffect(node, 'Superseded', { reasonType: 'GraphSuperseded' }));
    }
    const result = await ctx.commitAppended(state, {
      commandId: cmd.commandId,
      requestDigest,
      proposal,
      revision: state.revision + 1,
      effects,
    });
    return result;
  }

  // ---- bind ----------------------------------------------------------------

  async function doBind(commandValue, grantValue) {
    const grant = checkGrant(grantValue);
    const begun = await begin(commandValue, 'bind', { grant });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    if (state.statusType !== 'Open') fail(CODES.runNotOpen, `the run ${state.runId} is ${state.statusType} and accepts no new grant`);
    if (grant.runId !== cmd.runId) fail(CODES.grantScope, `the grant was issued for run ${grant.runId}, not ${cmd.runId}`);
    const node = requireNode(state, grant.taskId);
    if (isTerminal(node.state)) {
      fail(CODES.taskTerminal, `task ${node.taskId} is already ${node.state}; a terminal node accepts no authorization`, {
        taskId: node.taskId,
      });
    }
    if (node.state === 'Running' || node.state === 'Stopping' || node.state === 'Reconciling') {
      fail(CODES.invalidTransition, `task ${node.taskId} is ${node.state}; its authorization was consumed when it started`, {
        taskId: node.taskId,
      });
    }
    const resolved = inputsFor(ctx, state, node);
    if (resolved.statusType !== 'Ok') {
      fail(
        CODES.inputUnavailable,
        `task ${node.taskId} cannot resolve its inputs: ${resolved.reasonType}${resolved.taskId === undefined ? '' : ` (${resolved.taskId}.${resolved.port})`}`,
        { taskId: node.taskId },
      );
    }
    const gate = gateReport(ctx, state, node);
    if (!gate.satisfied) {
      fail(CODES.gateUnsatisfied, `task ${node.taskId} still needs ${gate.reasons.map((reason) => reason.gateId).join(', ')}`, {
        taskId: node.taskId,
        diagnostics: gate.reasons.map((reason) => ({ code: reason.code, severityType: 'Error', message: reason.message })),
      });
    }
    const resolution = resolutionFor(ctx, node.task.need);
    if (resolution.statusType === 'Choice') {
      fail(CODES.providerChoice, `task ${node.taskId} has ${resolution.candidates.length} ready providers; the host must pin one`, {
        taskId: node.taskId,
      });
    }
    if (resolution.statusType !== 'Bound') {
      fail(CODES.providerUnavailable, `task ${node.taskId} has no ready provider`, {
        taskId: node.taskId,
        diagnostics: resolution.diagnostics,
      });
    }
    const provider = resolution.provider;
    if (canonicalDigest(provider) !== canonicalDigest(grant.provider)) {
      fail(
        CODES.providerMismatch,
        `the grant names offer ${grant.provider.offerId} in environment ${grant.provider.environment}, which is not the provider this task resolves to`,
        { taskId: node.taskId },
      );
    }
    const previous = state.grants.get(grant.grantId);
    if (previous !== undefined && previous.consumedBy !== null) {
      fail(
        CODES.grantConsumed,
        `the grant ${grant.grantId} was already consumed by attempt ${previous.consumedBy}; one authorization covers one attempt`,
        { taskId: node.taskId },
      );
    }
    if (previous?.revoked) {
      fail(CODES.grantRevoked, `the grant ${grant.grantId} has been revoked`, { taskId: node.taskId });
    }
    if (previous !== undefined && canonicalDigest(previous.grant) !== canonicalDigest(grant)) {
      fail(CODES.grantScope, `grant ${grant.grantId} already identifies a different authorization`, { taskId: node.taskId });
    }
    const subject = grantSubjectOf(ctx, state, node, provider, resolved.inputs);
    if (subject !== grant.subject) {
      fail(
        CODES.grantSubject,
        `the grant subject ${grant.subject} does not describe the resolved inputs, provider, policy and decisions of task ${node.taskId}`,
        { taskId: node.taskId },
      );
    }
    if (isExpired(grant.expiresAt, nowOf(ctx))) {
      fail(CODES.grantExpired, `the grant ${grant.grantId} expired at ${grant.expiresAt}`, { taskId: node.taskId });
    }
    const permission = permissionFor(ctx, node.task);
    if (!grant.permissions.includes(permission)) {
      fail(CODES.grantPermission, `the grant ${grant.grantId} does not carry ${permission}`, { taskId: node.taskId });
    }
    return ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'bind',
      taskId: node.taskId,
      effects: [{ effectType: 'GrantBound', taskId: node.taskId, grant }],
      extra: { grantId: grant.grantId },
    });
  }

  // ---- revoke --------------------------------------------------------------

  async function doRevoke(commandValue, grantId) {
    if (!isValidId(grantId)) fail(CODES.id, 'revoke needs a grantId');
    const begun = await begin(commandValue, 'revoke', { grantId });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    const tracked = state.grants.get(grantId);
    if (tracked === undefined) fail(CODES.grantUnknown, `the grant ${grantId} is not bound in run ${state.runId}`);
    if (tracked.revoked) {
      // The idempotent repeat is still filed, so a later command that reuses
      // this commandId with different parameters is refused instead of applied.
      await ctx.commitCommand(state, {
        commandId: cmd.commandId,
        requestDigest,
        method: 'revoke',
        taskId: tracked.taskId,
        effects: [],
        extra: { grantId, alreadyRevoked: true },
      });
      return viewOf(state);
    }
    if (state.statusType === 'Closed') fail(CODES.closed, `the run ${state.runId} is closed`);

    const effects = [{ effectType: 'GrantRevoked', grantId, taskId: tracked.taskId, reasonType: 'HostRevoked' }];
    const signals = [];
    for (const node of state.tasks.values()) {
      if (node.grantId !== grantId && !hasAttemptUnderGrant(node, grantId)) continue;
      if (node.state === 'Pending' || node.state === 'Ready') {
        effects.push(
          suspensionEffect(ctx, state, node, {
            gapType: 'AuthorizationRevoked',
            reasonType: 'AuthorizationRevoked',
            diagnostics: [
              { code: CODES.grantRevoked, severityType: 'Error', message: `the grant ${grantId} was revoked before the task started` },
            ],
            resumeCondition: { conditionType: 'AuthorizationBound', taskId: node.taskId },
          }),
        );
        continue;
      }
      if (node.state === 'Running' || node.state === 'Stopping') {
        // A node that is already stopping only records the new reason; no second
        // transition is invented for the same state.
        if (node.state === 'Running') {
          effects.push(transitionEffect(node, 'Stopping', { reasonType: 'AuthorizationRevoked' }));
        }
        effects.push({ effectType: 'StopRequested', taskId: node.taskId, reasonType: 'AuthorizationRevoked' });
        if (node.currentAttemptId !== null) {
          signals.push({ taskId: node.taskId, attemptId: node.currentAttemptId, reasonType: 'AuthorizationRevoked' });
        }
        continue;
      }
      if (node.state === 'Reconciling') {
        effects.push({ effectType: 'StopRequested', taskId: node.taskId, reasonType: 'AuthorizationRevoked' });
        effects.push({ effectType: 'CancelRequested', taskId: node.taskId });
      }
    }
    await ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'revoke',
      taskId: tracked.taskId,
      effects,
      extra: { grantId },
    });
    for (const signal of signals) ctx.signalStop?.({ runId: state.runId, ...signal, signalType: 'Cancel' });
    await ctx.converge?.();
    return viewOf(state);
  }

  function hasAttemptUnderGrant(node, grantId) {
    if (node.currentAttemptId === null) return false;
    const record = node.attempts.find((entry) => entry.attempt.attemptId === node.currentAttemptId);
    return record !== undefined && record.grantId === grantId;
  }

  // ---- review and decide ---------------------------------------------------

  async function doReview(runId, taskId, gateId) {
    if (!isValidId(runId)) fail(CODES.id, 'review needs a runId');
    if (!isValidId(taskId)) fail(CODES.id, 'review needs a taskId');
    if (!isValidId(gateId)) fail(CODES.id, 'review needs a gateId');
    const state = await ctx.ensureRun(runId);
    if (state.policy !== deps.policy.digest) {
      fail(CODES.policyUnknown, `the run ${runId} was opened under policy ${state.policy}, not ${deps.policy.digest}`);
    }
    const node = requireNode(state, taskId);
    if (isTerminal(node.state)) fail(CODES.taskTerminal, `task ${taskId} is already ${node.state}`);
    if (!gatesOf(ctx, node.task).includes(gateId)) {
      fail(CODES.gateUnknown, `gate ${gateId} is not an effective gate of task ${taskId}`);
    }
    const source = deps.policy.gateSources[gateId];
    if (source !== undefined) {
      const sourceNode = state.tasks.get(source);
      if (sourceNode === undefined || sourceNode.state !== 'Succeeded') {
        fail(
          CODES.reviewSourcePending,
          `gate ${gateId} is reviewed by ${source}, which is ${sourceNode === undefined ? 'not in this graph revision' : sourceNode.state}; a review cannot precede its evidence`,
          { taskId },
        );
      }
    }
    const live = reviewSubjectOf(ctx, state, node, gateId);
    if (live.statusType !== 'Ok') {
      fail(CODES.inputUnavailable, `task ${taskId} cannot resolve the subjects gate ${gateId} is about (${live.reasonType})`);
    }
    const review = {
      runId,
      taskId,
      gateId,
      policy: state.policy,
      subjects: live.subjects,
      subject: live.subject,
      evidence: live.evidence,
    };
    const existing = reviewFor(state, taskId, gateId);
    if (existing !== null && existing.subject === live.subject) return existing;
    await ctx.commitReview(state, review);
    return review;
  }

  async function doDecide(commandValue, decisionValue) {
    const decision = checkDecision(decisionValue);
    const begun = await begin(commandValue, 'decide', { decision });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    if (decision.runId !== cmd.runId) {
      fail(CODES.commandInvalid, `the decision belongs to ${decision.runId}, not ${cmd.runId}`);
    }
    const node = requireNode(state, decision.taskId);
    if (isTerminal(node.state)) {
      fail(CODES.taskTerminal, `task ${node.taskId} is already ${node.state}; a terminal node accepts no new decision`, {
        taskId: node.taskId,
      });
    }
    if (!gatesOf(ctx, node.task).includes(decision.gateId)) {
      fail(CODES.gateUnknown, `gate ${decision.gateId} is not an effective gate of task ${node.taskId}`);
    }
    if (decision.policy !== state.policy) {
      fail(CODES.decisionPolicy, `the decision was made under policy ${decision.policy}, not ${state.policy}`);
    }
    const review = reviewFor(state, node.taskId, decision.gateId);
    if (review === null) {
      fail(CODES.reviewMissing, `gate ${decision.gateId} of task ${node.taskId} has no review request to answer`);
    }
    const live = reviewSubjectOf(ctx, state, node, decision.gateId);
    if (live.statusType !== 'Ok') {
      fail(CODES.inputUnavailable, `task ${node.taskId} cannot recompute the decision subject (${live.reasonType})`);
    }
    if (decision.subject !== review.subject || review.subject !== live.subject) {
      fail(
        CODES.decisionSubject,
        `the decision subject ${decision.subject} does not describe the current subjects of ${node.taskId}/${decision.gateId} (${live.subject})`,
        { taskId: node.taskId },
      );
    }
    const current = currentDecisionOf(state, node.taskId, decision.gateId);
    if (current.ambiguous) {
      fail(CODES.decisionReplacement, `gate ${decision.gateId} of task ${node.taskId} already has more than one current decision`);
    }
    if (current.decision === null) {
      if (decision.replaces !== undefined) {
        fail(CODES.decisionReplacement, 'the first decision of a gate must not carry replaces');
      }
    } else if (decision.replaces !== current.decision.decisionId) {
      fail(
        CODES.decisionReplacement,
        `the decision must replace the current decision ${current.decision.decisionId}, not ${decision.replaces ?? 'nothing'}`,
      );
    }
    if (deps.policy.independentReview && decision.reviewerId === deps.actorId) {
      fail(CODES.decisionSelfReview, `the reviewer ${decision.reviewerId} is the directing principal and cannot approve its own work`);
    }
    if (node.addedBy === decision.reviewerId) {
      fail(CODES.decisionSelfReview, `the reviewer ${decision.reviewerId} added task ${node.taskId} and cannot approve it`);
    }

    const identical = current.decision !== null && canonicalDigest(current.decision) === canonicalDigest(decision);
    if (!identical) await ctx.commitDecision(state, decision);
    return ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'decide',
      taskId: node.taskId,
      effects: [],
      extra: { decisionId: decision.decisionId },
    });
  }

  // ---- suspend and resume --------------------------------------------------

  async function doSuspend(commandValue, taskId) {
    if (!isValidId(taskId)) fail(CODES.id, 'suspend needs a taskId');
    const begun = await begin(commandValue, 'suspend', { taskId });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    const node = requireNode(state, taskId);
    if (isTerminal(node.state)) {
      fail(CODES.taskTerminal, `task ${taskId} is already ${node.state}`, { taskId });
    }
    if (node.state === 'Suspended' || node.state === 'Stopping') {
      await ctx.commitCommand(state, {
        commandId: cmd.commandId,
        requestDigest,
        method: 'suspend',
        taskId,
        effects: [],
        extra: { accepted: false, reasonType: 'AlreadyStopping' },
      });
      return viewOf(state);
    }
    if (node.state === 'Reconciling') {
      await ctx.commitCommand(state, {
        commandId: cmd.commandId,
        requestDigest,
        method: 'suspend',
        taskId,
        effects: [{
          effectType: 'Diagnostic',
          taskId,
          diagnostic: {
            code: CODES.publishUncertain,
            severityType: 'Warning',
            message: 'the task stays Reconciling; a suspend request cannot skip verifying the external write',
          },
        }],
        extra: { accepted: false },
      });
      return viewOf(state);
    }
    const effects = [];
    const wasRunning = node.state === 'Running';
    const attemptId = node.currentAttemptId;
    if (wasRunning) {
      effects.push(transitionEffect(node, 'Stopping', { reasonType: 'HostSuspend' }));
      effects.push({ effectType: 'StopRequested', taskId, reasonType: 'HostSuspend' });
    } else {
      effects.push(transitionEffect(node, 'Suspended', { reasonType: 'HostSuspended' }));
    }
    const result = await ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'suspend',
      taskId,
      effects,
    });
    if (wasRunning && attemptId !== null) {
      ctx.signalStop?.({ runId: state.runId, taskId, attemptId, reasonType: 'HostSuspend', signalType: 'Suspend' });
    }
    return result;
  }

  // obstacleReport re-tests the recorded gap against the present world. A resume
  // that cannot clear its obstacle is refused instead of waking a node that
  // would immediately stop again.
  function obstacleReport(state, node) {
    const gap = node.gap;
    if (gap === null) return { cleared: true };
    switch (gap.gapType) {
      case 'CapabilityMissing':
      case 'ProviderChoice': {
        // A gap declared by a plugin names the capability that is actually
        // missing, which may differ from the task's own need; the resume test
        // must look at the declared requirement, not only at the task's.
        const declared = gap.resumeCondition === undefined ? undefined : gap.resumeCondition.need;
        const need = declared === undefined ? node.task.need : declared;
        const resolution = resolutionFor(ctx, need);
        if (resolution.statusType === 'Bound') return { cleared: true };
        return {
          cleared: false,
          diagnostics: resolution.diagnostics ?? [
            { code: CODES.providerUnavailable, severityType: 'Error', message: `task ${node.taskId} still has no ready provider` },
          ],
        };
      }
      case 'VerificationRequired':
      case 'VerificationRejected': {
        const gate = gateReport(ctx, state, node);
        if (gate.satisfied) return { cleared: true };
        return {
          cleared: false,
          diagnostics: gate.reasons.map((reason) => ({ code: reason.code, severityType: 'Error', message: reason.message })),
        };
      }
      case 'BudgetExhausted': {
        const budget = budgetReport(ctx, state);
        if (budget.affordable) return { cleared: true };
        return {
          cleared: false,
          diagnostics: [
            { code: CODES.budgetExhausted, severityType: 'Error', message: `the run has only ${JSON.stringify(budget.remaining)} budget units left` },
          ],
        };
      }
      case 'AuthorizationMissing':
      case 'AuthorizationRevoked': {
        if (grantFor(ctx, state, node) !== null) return { cleared: true };
        return {
          cleared: false,
          diagnostics: [
            { code: CODES.grantUnknown, severityType: 'Error', message: `task ${node.taskId} has no live grant to resume under` },
          ],
        };
      }
      case 'RetryableFailure': {
        const entry = grantFor(ctx, state, node);
        if (node.attempts.length >= node.task.maxAttempts) {
          return {
            cleared: false,
            diagnostics: [
              { code: CODES.retriesExhausted, severityType: 'Error', message: `task ${node.taskId} used ${node.attempts.length} of ${node.task.maxAttempts} attempts` },
            ],
          };
        }
        if (entry === null) {
          return {
            cleared: false,
            diagnostics: [
              { code: CODES.grantUnknown, severityType: 'Error', message: `task ${node.taskId} needs a fresh grant before another attempt` },
            ],
          };
        }
        return { cleared: true };
      }
      case 'PublisherUnavailable': {
        if (deps.publisher !== null && deps.publisher !== undefined) return { cleared: true };
        return {
          cleared: false,
          diagnostics: [
            { code: CODES.publisherMissing, severityType: 'Error', message: 'this host has no publish coordination port' },
          ],
        };
      }
      case 'AttemptInterrupted': {
        // The old work process may still exist. It is never re-dispatched on the
        // strength of a bare resume: the host has to authorize afresh.
        if (grantFor(ctx, state, node) !== null) return { cleared: true };
        return {
          cleared: false,
          diagnostics: [
            {
              code: CODES.attemptInterrupted,
              severityType: 'Error',
              message: `the interrupted attempt of ${node.taskId} must be isolated and re-authorized with a fresh grant before anything is dispatched`,
            },
          ],
        };
      }
      default:
        return { cleared: true };
    }
  }

  async function doResume(commandValue, taskId) {
    if (!isValidId(taskId)) fail(CODES.id, 'resume needs a taskId');
    const begun = await begin(commandValue, 'resume', { taskId });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    const node = requireNode(state, taskId);
    if (node.state !== 'Suspended') {
      fail(CODES.invalidTransition, `resume only wakes a Suspended task; ${taskId} is ${node.state}`, { taskId });
    }
    if (state.statusType !== 'Open') fail(CODES.runNotOpen, `the run ${state.runId} is ${state.statusType}`);
    const obstacle = obstacleReport(state, node);
    if (!obstacle.cleared) {
      fail(CODES.gapNotCleared, `task ${taskId} cannot resume: its gap is not cleared`, {
        taskId,
        diagnostics: obstacle.diagnostics,
      });
    }

    const effects = [];
    let checkpointDecision = 'None';
    if (node.checkpoint !== null) {
      const resolved = inputsFor(ctx, state, node);
      const resolution = resolutionFor(ctx, node.task.need);
      if (resolved.statusType === 'Ok' && resolution.statusType === 'Bound') {
        const components = describeCheckpoint({
          operator: node.task.need.operator,
          provider: resolution.provider,
          inputsDigest: inputsDigestOf(resolved.inputs),
          environment: environmentOf(ctx),
          checkpoint: node.checkpoint.value,
        });
        const comparison = compareCheckpoint(node.checkpoint.components, components.components);
        const typeAllowed = deps.policy.checkpointTypes.length === 0
          || deps.policy.checkpointTypes.includes(node.checkpoint.value.type.id);
        if (comparison.compatible && typeAllowed) {
          checkpointDecision = 'Continued';
        } else {
          checkpointDecision = 'Discarded';
          const diagnostics = [];
          if (!comparison.compatible) {
            diagnostics.push({
              code: CODES.checkpointIncompatible,
              severityType: 'Error',
              message: `the checkpoint of ${node.checkpoint.attemptId} does not match the present ${comparison.mismatchTypes.join(', ')}`,
            });
          }
          if (!typeAllowed) {
            diagnostics.push({
              code: CODES.checkpointType,
              severityType: 'Error',
              message: `the checkpoint type ${node.checkpoint.value.type.id} is not resumable under this policy`,
            });
          }
          effects.push(discardCheckpointEffect(node, diagnostics));
        }
      } else {
        checkpointDecision = 'Discarded';
        effects.push(
          discardCheckpointEffect(node, [
            {
              code: CODES.checkpointIncompatible,
              severityType: 'Error',
              message: 'the checkpoint cannot be compared because the inputs or the provider are unavailable',
            },
          ]),
        );
      }
    }
    effects.push(transitionEffect(node, 'Pending', { reasonType: 'HostResume' }));
    return ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'resume',
      taskId,
      effects,
      extra: { checkpointDecision },
    });
  }

  // ---- cancel --------------------------------------------------------------

  function cancelEffects(state, scope) {
    const effects = [];
    const signals = [];
    const targets = scope === null ? [...state.tasks.values()] : [requireNode(state, scope)];
    for (const node of targets) {
      if (isTerminal(node.state)) {
        if (scope !== null) fail(CODES.taskTerminal, `task ${node.taskId} is already ${node.state}`, { taskId: node.taskId });
        continue;
      }
      if (node.checkpoint !== null) effects.push(discardCheckpointEffect(node, []));
      if (node.state === 'Reconciling') {
        effects.push({ effectType: 'StopRequested', taskId: node.taskId, reasonType: scope === null ? 'RunCancel' : 'HostCancel' });
        effects.push({ effectType: 'CancelRequested', taskId: node.taskId });
        continue;
      }
      if (node.state === 'Running' || node.state === 'Stopping') {
        if (node.state === 'Running') {
          effects.push(transitionEffect(node, 'Stopping', { reasonType: scope === null ? 'RunCancel' : 'HostCancel' }));
        }
        effects.push({ effectType: 'StopRequested', taskId: node.taskId, reasonType: scope === null ? 'RunCancel' : 'HostCancel' });
        if (node.currentAttemptId !== null) {
          signals.push({
            taskId: node.taskId,
            attemptId: node.currentAttemptId,
            reasonType: scope === null ? 'RunCancel' : 'HostCancel',
          });
        }
        continue;
      }
      effects.push(transitionEffect(node, 'Cancelled', { reasonType: scope === null ? 'RunCancel' : 'HostCancel' }));
    }
    return { effects, signals };
  }

  async function doCancel(commandValue, taskId) {
    if (taskId !== undefined && !isValidId(taskId)) fail(CODES.id, 'cancel expects a taskId when one is given');
    const begun = await begin(commandValue, 'cancel', { taskId: taskId ?? null });
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    const scope = taskId ?? null;
    const alreadyCancelled = scope !== null && requireNode(state, scope).state === 'Cancelled';
    const alreadyStopping = scope === null && state.statusType === 'Stopping';
    if (alreadyCancelled || alreadyStopping) {
      await ctx.commitCommand(state, {
        commandId: cmd.commandId,
        requestDigest,
        method: 'cancel',
        ...(scope === null ? {} : { taskId: scope }),
        effects: [],
        extra: { scope, accepted: false, reasonType: alreadyCancelled ? 'AlreadyCancelled' : 'AlreadyStopping' },
      });
      return viewOf(state);
    }
    if (state.statusType !== 'Open') {
      fail(CODES.runNotOpen, `the run ${state.runId} is ${state.statusType}`);
    }
    const { effects, signals } = cancelEffects(state, scope);
    if (scope === null) effects.push({ effectType: 'Status', from: state.statusType, to: 'Stopping', reasonType: 'RunCancel' });
    await ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'cancel',
      ...(scope === null ? {} : { taskId: scope }),
      effects,
      extra: { scope },
    });
    for (const signal of signals) ctx.signalStop?.({ runId: state.runId, ...signal, signalType: 'Cancel' });
    await ctx.converge?.();
    return viewOf(state);
  }

  // ---- close ---------------------------------------------------------------

  async function doClose(commandValue) {
    const begun = await begin(commandValue, 'close', {});
    if (begun.replay) return begun.result;
    const { state, cmd, requestDigest } = begun;
    if (state.statusType === 'Closed') return viewOf(state);
    const unfinished = [...state.tasks.values()].filter((node) => !isTerminal(node.state));
    if (unfinished.length > 0) {
      fail(
        CODES.closeBlocked,
        `the run still has ${unfinished.length} non-terminal task(s): ${unfinished.map((node) => `${node.taskId}=${node.state}`).join(', ')}`,
      );
    }
    const openIntents = [...state.intents.values()].filter((tracked) => !TERMINAL_INTENT_STATES.includes(tracked.stateType));
    if (openIntents.length > 0) {
      fail(
        CODES.closeBlocked,
        `the run still has ${openIntents.length} unconfirmed intent(s) under verification`,
      );
    }
    return ctx.commitCommand(state, {
      commandId: cmd.commandId,
      requestDigest,
      method: 'close',
      effects: [{ effectType: 'Status', from: state.statusType, to: 'Closed', reasonType: 'HostClose' }],
    });
  }

  // ---- inspect -------------------------------------------------------------

  async function doInspect(runId) {
    if (!isValidId(runId)) fail(CODES.id, 'inspect needs a runId');
    const state = await ctx.ensureRun(runId);
    if (state.policy !== deps.policy.digest) {
      fail(CODES.policyUnknown, `the run ${runId} was opened under policy ${state.policy}, not ${deps.policy.digest}`);
    }
    return viewOf(state);
  }

  return {
    open: (commandId, planValue, policyValue) => handle(() => doOpen(commandId, planValue, policyValue)),
    append: (commandValue, proposalValue) => handle(() => doAppend(commandValue, proposalValue)),
    bind: (commandValue, grantValue) => handle(() => doBind(commandValue, grantValue)),
    revoke: (commandValue, grantId) => handle(() => doRevoke(commandValue, grantId)),
    review: (runId, taskId, gateId) => handle(() => doReview(runId, taskId, gateId)),
    decide: (commandValue, decisionValue) => handle(() => doDecide(commandValue, decisionValue)),
    suspend: (commandValue, taskId) => handle(() => doSuspend(commandValue, taskId)),
    resume: (commandValue, taskId) => handle(() => doResume(commandValue, taskId)),
    cancel: (commandValue, taskId) => handle(() => doCancel(commandValue, taskId)),
    close: (commandValue) => handle(() => doClose(commandValue)),
    inspect: (runId) => handle(() => doInspect(runId)),
    // Host-only helpers, outside the frozen Runtime interface: minting a grant
    // needs the subject the host is about to authorise, and a gap has to be
    // readable without turning it into a task state.
    grantRequest: (runId, taskId) => handle(() => doGrantRequest(runId, taskId)),
    inspectGap: (runId, taskId) => handle(() => doInspectGap(runId, taskId)),
    pendingProposals: (runId) => handle(() => doPendingProposals(runId)),
  };

  async function doGrantRequest(runId, taskId) {
    if (!isValidId(runId)) fail(CODES.id, 'grantRequest needs a runId');
    if (!isValidId(taskId)) fail(CODES.id, 'grantRequest needs a taskId');
    const state = await ctx.ensureRun(runId);
    const node = requireNode(state, taskId);
    if (isTerminal(node.state)) fail(CODES.taskTerminal, `task ${taskId} is already ${node.state}`);
    const resolved = inputsFor(ctx, state, node);
    if (resolved.statusType !== 'Ok') {
      fail(CODES.inputUnavailable, `task ${taskId} cannot resolve its inputs: ${resolved.reasonType}`);
    }
    const resolution = resolutionFor(ctx, node.task.need);
    if (resolution.statusType === 'Choice') {
      fail(CODES.providerChoice, `task ${taskId} has ${resolution.candidates.length} ready providers; the host must pin one`);
    }
    if (resolution.statusType !== 'Bound') {
      fail(CODES.providerUnavailable, `task ${taskId} has no ready provider`, { diagnostics: resolution.diagnostics });
    }
    const decisions = decisionIdsFor(ctx, state, node);
    const subject = grantSubjectOf(ctx, state, node, resolution.provider, resolved.inputs, decisions);
    return {
      runId,
      taskId,
      provider: resolution.provider,
      inputs: resolved.inputs,
      decisions,
      policy: state.policy,
      subject,
      permission: requiredPermission(node.task, operatorOf(ctx, node.task)?.effectType ?? 'Compute'),
      cost: costFor(ctx, state),
      gate: gatesOf(ctx, node.task),
    };
  }

  async function doInspectGap(runId, taskId) {
    if (!isValidId(runId)) fail(CODES.id, 'inspectGap needs a runId');
    if (!isValidId(taskId)) fail(CODES.id, 'inspectGap needs a taskId');
    const state = await ctx.ensureRun(runId);
    const node = requireNode(state, taskId);
    return {
      runId,
      taskId,
      state: node.state,
      gap: node.gap,
      checkpoint: node.checkpoint === null ? null : {
        attemptId: node.checkpoint.attemptId,
        fingerprint: node.checkpoint.fingerprint,
        components: node.checkpoint.components,
        value: node.checkpoint.value,
      },
      attempts: node.attempts.map((entry) => ({
        attemptId: entry.attempt.attemptId,
        planRevision: entry.attempt.planRevision,
        provider: entry.provider,
        inputsDigest: entry.inputsDigest,
        startedAt: entry.startedAt,
        checkpoint: entry.checkpoint !== null && entry.checkpoint !== undefined,
        settled: entry.settled,
      })),
      diagnostics: node.diagnostics,
    };
  }

  async function doPendingProposals(runId) {
    if (!isValidId(runId)) fail(CODES.id, 'pendingProposals needs a runId');
    const state = await ctx.ensureRun(runId);
    const collected = [];
    for (const node of state.tasks.values()) {
      for (const proposal of node.proposals) {
        collected.push({ taskId: node.taskId, proposal });
      }
    }
    return collected;
  }
}
