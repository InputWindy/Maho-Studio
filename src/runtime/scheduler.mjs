// The scheduler: admission, dispatch, settling and recovery of attempts.
//
// Four things are kept strictly apart, because conflating them is what makes a
// run either lose work or repeat it:
//
//   retry      a new attemptId for the same node, only while attempts remain and
//              a fresh grant exists;
//   resume     waking a Suspended node, only after its recorded obstacle cleared
//              and only with a checkpoint whose five conditions still match;
//   reconcile  any uncertain Publish answer, which enters Reconciling and asks
//              the coordination port about the original operation identity - a
//              second write is never attempted;
//   rework     a successor node added by `append`, never an in-place edit.
//
// A branch that cannot proceed is suspended with its own structured gap and the
// scheduling round continues with every independent branch; one missing
// capability never stalls the rest of the graph.

import { computeComputeKey } from '../core/validators.mjs';
import { checkIntent } from '../coordination/guards.mjs';
import { TERMINAL_INTENT_STATES } from '../coordination/ports.mjs';
import { earlierTime } from '../coordination/support.mjs';
import { CODES } from './codes.mjs';
import { diagnosticFrom, fail, ok, rejectionOf, RuntimeError, unwrap } from './errors.mjs';
import { checkOutcome, checkReconciliation } from './guards.mjs';
import { describeCheckpoint } from './checkpoint.mjs';
import { dependencyIds, inputsDigestOf } from './graph.mjs';
import { suspensionEffect, transitionEffect } from './effects.mjs';
import {
  budgetReport,
  environmentOf,
  gateReport,
  grantFor,
  inputsFor,
  operatorOf,
  permissionFor,
  resolutionFor,
} from './query.mjs';
import { canTransition, isTerminal } from './states.mjs';
import { viewOf } from './state.mjs';

export function createScheduler(ctx) {
  const deps = ctx.deps;

  function operatorOfNode(node) {
    return operatorOf(ctx, node.task);
  }

  function nextAttemptId(node) {
    return `attempt.${node.taskId}.${node.attempts.length + 1}`;
  }

  function providerOfRecord(state, record) {
    return record.provider;
  }

  function grantById(state, grantId) {
    const tracked = state.grants.get(grantId);
    return tracked === undefined ? null : tracked.grant;
  }

  function locateAttempt(state, attemptId) {
    for (const node of state.tasks.values()) {
      const record = node.attempts.find((entry) => entry.attempt.attemptId === attemptId);
      if (record !== undefined) return { node, record };
    }
    return null;
  }

  function deadlineFor(node, grant) {
    const nowMs = Date.parse(ctx.nowIso());
    const byTimeout = new Date(nowMs + node.task.timeoutMs).toISOString();
    return earlierTime(grant.expiresAt, byTimeout);
  }

  // ---- readiness -----------------------------------------------------------

  function suspendSpec(gapType, reasonType, diagnostics, resumeCondition) {
    return { gapType, reasonType, diagnostics, resumeCondition };
  }

  function readinessOf(state, node) {
    for (const dependency of dependencyIds(node.task)) {
      const dep = state.tasks.get(dependency);
      if (dep === undefined) return { actionType: 'Wait', dependency };
      if (dep.state === 'Succeeded') continue;
      if (isTerminal(dep.state)) return { actionType: 'Block', dependency };
      return { actionType: 'Wait', dependency };
    }

    const resolved = inputsFor(ctx, state, node);
    if (resolved.statusType !== 'Ok') {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('InputUnavailable', 'InputUnavailable', [{
          code: CODES.inputUnavailable,
          severityType: 'Error',
          message: `task ${node.taskId} cannot resolve input ${resolved.port} from ${resolved.taskId} (${resolved.reasonType})`,
        }], { conditionType: 'InterruptionReviewed', taskId: node.taskId }),
      };
    }

    const gate = gateReport(ctx, state, node);
    if (!gate.satisfied) {
      const rejected = gate.reasons.some((reason) => reason.reasonType === 'Rejected' || reason.reasonType === 'MoreEvidence');
      return {
        actionType: 'Suspend',
        spec: suspendSpec(
          rejected ? 'VerificationRejected' : 'VerificationRequired',
          rejected ? 'VerificationRejected' : 'VerificationRequired',
          gate.reasons.map((reason) => ({ code: reason.code, severityType: 'Error', message: reason.message })),
          { conditionType: 'GateApproved', gateIds: [...new Set(gate.reasons.map((reason) => reason.gateId))].sort() },
        ),
      };
    }

    const resolution = resolutionFor(ctx, node.task.need);
    if (resolution.statusType === 'Missing') {
      const availability = {
        code: CODES.providerUnavailable,
        severityType: 'Error',
        message: `no ready provider implements ${node.task.need.operator.id}@${node.task.need.operator.version} with features ${JSON.stringify(node.task.need.features)}`,
      };
      return {
        actionType: 'Suspend',
        spec: suspendSpec('CapabilityMissing', 'CapabilityMissing', [availability, ...resolution.diagnostics], {
          conditionType: 'CapabilityAvailable',
          need: node.task.need,
        }),
      };
    }
    if (resolution.statusType === 'Choice') {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('ProviderChoice', 'ProviderChoice', [{
          code: CODES.providerChoice,
          severityType: 'Warning',
          message: `task ${node.taskId} matches ${resolution.candidates.length} ready providers; the host must pin one`,
        }], {
          conditionType: 'ProviderSelected',
          need: node.task.need,
          candidateOfferIds: resolution.candidates.map((provider) => provider.offerId).sort(),
        }),
      };
    }

    const operator = operatorOfNode(node);
    if (operator !== null && operator.effectType === 'Publish' && (deps.publisher === null || deps.publisher === undefined)) {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', [{
          code: CODES.publisherMissing,
          severityType: 'Error',
          message: 'this host has no publish coordination port, so a Publish node cannot acquire a lease or prepare an intent',
        }], { conditionType: 'PublisherAvailable' }),
      };
    }

    const budget = budgetReport(ctx, state);
    if (!budget.affordable) {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('BudgetExhausted', 'BudgetExhausted', [{
          code: CODES.budgetExhausted,
          severityType: 'Error',
          message: `the run has ${JSON.stringify(budget.remaining)} budget units left and one attempt costs ${JSON.stringify(budget.cost)}`,
        }], { conditionType: 'BudgetAvailable', cost: budget.cost }),
      };
    }

    const grantEntry = grantFor(ctx, state, node, resolution, resolved);
    if (grantEntry === null) {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('AuthorizationMissing', 'AuthorizationMissing', [{
          code: CODES.grantUnknown,
          severityType: 'Error',
          message: `task ${node.taskId} has no live grant; bind one after the inputs, gates and provider are settled`,
        }], { conditionType: 'AuthorizationBound', taskId: node.taskId }),
      };
    }
    const permission = permissionFor(ctx, node.task);
    if (!grantEntry.grant.permissions.includes(permission)) {
      return {
        actionType: 'Suspend',
        spec: suspendSpec('AuthorizationMissing', 'AuthorizationMissing', [{
          code: CODES.grantPermission,
          severityType: 'Error',
          message: `the grant ${grantEntry.grant.grantId} does not carry ${permission}`,
        }], { conditionType: 'AuthorizationBound', taskId: node.taskId, permission }),
      };
    }

    return {
      actionType: 'Dispatch',
      inputs: resolved.inputs,
      provider: resolution.provider,
      grantEntry,
      cost: budget.cost,
      operator,
    };
  }

  function dispatchEffects(node, invocation, decision, inputsDigest) {
    const effects = [];
    let current = node.state;
    if (current === 'Pending') {
      if (!canTransition('Pending', 'Ready')) {
        fail(CODES.invalidTransition, `task ${node.taskId} cannot be promoted from Pending`, { taskId: node.taskId });
      }
      effects.push({
        effectType: 'TaskState',
        taskId: node.taskId,
        from: 'Pending',
        to: 'Ready',
        reasonType: 'DependenciesSatisfied',
      });
      current = 'Ready';
    }
    if (!canTransition(current, 'Running')) {
      fail(CODES.invalidTransition, `task ${node.taskId} cannot start from ${current}`, { taskId: node.taskId });
    }
    effects.push({
      effectType: 'TaskState',
      taskId: node.taskId,
      from: current,
      to: 'Running',
      attemptId: invocation.attempt.attemptId,
      reasonType: 'Dispatched',
    });
    effects.push({
      effectType: 'AttemptDispatched',
      taskId: node.taskId,
      attemptId: invocation.attempt.attemptId,
      invocation,
      inputsDigest,
      ...(node.checkpoint === null ? {} : { checkpoint: node.checkpoint }),
    });
    effects.push({ effectType: 'BudgetSpent', cost: decision.cost });
    effects.push({
      effectType: 'GrantConsumed',
      grantId: decision.grantEntry.grant.grantId,
      taskId: node.taskId,
      attemptId: invocation.attempt.attemptId,
    });
    return effects;
  }

  // ---- dispatch ------------------------------------------------------------

  async function prepareStart(state, node, decision) {
    const operator = decision.operator;
    const effectType = operator === null ? 'Compute' : operator.effectType;
    const attempt = {
      runId: state.runId,
      taskId: node.taskId,
      attemptId: nextAttemptId(node),
      planRevision: state.revision,
    };
    const invocation = {
      attempt,
      provider: decision.provider,
      operator: node.task.need.operator,
      inputs: decision.inputs,
      grantId: decision.grantEntry.grant.grantId,
      deadline: deadlineFor(node, decision.grantEntry.grant),
      limits: { remainingAttempts: Math.max(0, node.task.maxAttempts - node.attempts.length) },
      effectType,
    };
    if (node.checkpoint !== null) invocation.checkpoint = node.checkpoint.value;
    if (effectType === 'Observe' || effectType === 'Publish') invocation.reads = [...node.task.reads];
    if (effectType === 'Publish') {
      const prepared = await preparePublish(state, node, invocation, decision);
      if (prepared.statusType === 'Rejected') return { actionType: 'Suspend', spec: prepared.spec };
      invocation.intent = prepared.intent;
      invocation.lease = prepared.lease;
    }
    return { actionType: 'Ready', invocation };
  }

  async function preparePublish(state, node, invocation, decision) {
    const publisher = deps.publisher;
    if (publisher === null || publisher === undefined || typeof publisher.prepare !== 'function') {
      return {
        statusType: 'Rejected',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', [{
          code: CODES.publisherMissing,
          severityType: 'Error',
          message: 'the publish coordination port cannot prepare a lease and an intent',
        }], { conditionType: 'PublisherAvailable' }),
      };
    }
    let prepared;
    try {
      prepared = unwrap(
        await publisher.prepare({
          attempt: invocation.attempt,
          task: node.task,
          provider: decision.provider,
          inputs: decision.inputs,
          grant: decision.grantEntry.grant,
        }),
        CODES.publishUncertain,
        'the publish coordination port refused to prepare the write',
      );
    } catch (error) {
      return {
        statusType: 'Rejected',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', [diagnosticFrom(error)], {
          conditionType: 'PublisherAvailable',
        }),
      };
    }
    if (prepared === null || typeof prepared !== 'object' || prepared.intent === undefined || prepared.lease === undefined) {
      return {
        statusType: 'Rejected',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', [{
          code: CODES.publishUncertain,
          severityType: 'Error',
          message: 'the publish coordination port returned no lease and intent',
        }], { conditionType: 'PublisherAvailable' }),
      };
    }
    const intentCheck = checkIntent(prepared.intent);
    if (intentCheck.statusType === 'Rejected') {
      return {
        statusType: 'Rejected',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', intentCheck.diagnostics, {
          conditionType: 'PublisherAvailable',
        }),
      };
    }
    try {
      await ctx.commitIntent(state, prepared.intent);
    } catch (error) {
      return {
        statusType: 'Rejected',
        spec: suspendSpec('PublisherUnavailable', 'PublisherUnavailable', [diagnosticFrom(error)], {
          conditionType: 'PublisherAvailable',
        }),
      };
    }
    return { statusType: 'Ok', intent: prepared.intent, lease: prepared.lease };
  }

  function launch(state, node, prepared, decision) {
    const invocation = prepared.invocation;
    const attempt = invocation.attempt;
    const promise = (async () => {
      let outcome = null;
      let error = null;
      try {
        const executor = deps.resolveExecutor(invocation.provider);
        if (executor === null || executor === undefined || typeof executor.execute !== 'function') {
          throw new RuntimeError(
            CODES.executorMissing,
            `no executor is registered for offer ${invocation.provider.offerId}`,
          );
        }
        // Building the workspace can fail too; it must fail the attempt instead
        // of leaving a Running node with no work process behind it.
        const request = { invocation, workspace: deps.workspaceFor(attempt, invocation) };
        const call = Promise.resolve(executor.execute(request));
        // A rejected call after a timeout must not surface as an unhandled
        // rejection: the attempt is already being settled by the timer.
        call.catch(() => {});
        outcome = deps.respectTimeouts && node.task.timeoutMs > 0
          ? await withTimeout(call, node.task.timeoutMs)
          : await call;
      } catch (failure) {
        error = failure;
      }
      try {
        await settleAttempt(state.runId, attempt.attemptId, {
          outcome,
          error,
          timedOut: error !== null && error instanceof RuntimeError && error.code === CODES.attemptTimeout,
        });
      } catch {
        // The settle path records its own diagnostics; a broken settle must not
        // take down the process that is driving the run.
      }
    })();
    ctx.inFlight.set(attempt.attemptId, { runId: state.runId, promise });
    promise.then(
      () => ctx.inFlight.delete(attempt.attemptId),
      () => ctx.inFlight.delete(attempt.attemptId),
    );
    return { taskId: node.taskId, attemptId: attempt.attemptId, provider: invocation.provider };
  }

  function withTimeout(promise, milliseconds) {
    let timer = null;
    const timeout = new Promise((resolveTimeout, rejectTimeout) => {
      timer = setTimeout(() => {
        rejectTimeout(new RuntimeError(CODES.attemptTimeout, `the attempt exceeded ${milliseconds} ms`));
      }, milliseconds);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  async function dispatchReady(runId) {
    return ctx.enqueue(async () => {
      try {
        const state = await ctx.ensureRun(runId);
        if (state.policy !== deps.policy.digest) {
          fail(CODES.policyUnknown, `the run ${runId} was opened under policy ${state.policy}, not ${deps.policy.digest}`);
        }
        if (state.repaired) {
          const effects = state.pendingRepairEffects.slice();
          state.repaired = false;
          state.pendingRepairEffects = [];
          if (effects.length > 0) await ctx.commitEffect(state, { effects, sourceType: 'Recovery' });
        }
        const report = {
          runId,
          statusType: state.statusType,
          dispatched: [],
          suspended: [],
          blocked: [],
          waiting: [],
          seq: state.seq,
        };
        if (state.statusType !== 'Open') return ok(report);

        const effects = [];
        const starts = [];
        for (const taskId of [...state.order]) {
          const node = state.tasks.get(taskId);
          if (node.state !== 'Pending' && node.state !== 'Ready') continue;
          const decision = readinessOf(state, node);
          switch (decision.actionType) {
            case 'Wait':
              report.waiting.push({ taskId, dependency: decision.dependency ?? null });
              break;
            case 'Block':
              effects.push(transitionEffect(node, 'Blocked', {
                reasonType: 'DependencyFailed',
                diagnostics: [{
                  code: CODES.dependencyFailed,
                  severityType: 'Error',
                  message: `the required predecessor ${decision.dependency} ended in ${state.tasks.get(decision.dependency).state}`,
                }],
              }));
              report.blocked.push({ taskId, dependency: decision.dependency });
              break;
            case 'Suspend':
              effects.push(suspensionEffect(ctx, state, node, decision.spec));
              report.suspended.push({ taskId, gapType: decision.spec.gapType });
              break;
            case 'Dispatch': {
              const prepared = await prepareStart(state, node, decision);
              if (prepared.actionType === 'Suspend') {
                effects.push(suspensionEffect(ctx, state, node, prepared.spec));
                report.suspended.push({ taskId, gapType: prepared.spec.gapType });
                break;
              }
              effects.push(...dispatchEffects(node, prepared.invocation, decision, inputsDigestOf(decision.inputs)));
              starts.push({ node, prepared, decision });
              break;
            }
            default:
              break;
          }
        }

        if (effects.length > 0) await ctx.commitEffect(state, { effects, sourceType: 'Dispatch' });
        for (const start of starts) {
          report.dispatched.push(launch(state, start.node, start.prepared, start.decision));
        }
        report.seq = state.seq;
        return ok(report);
      } catch (error) {
        return rejectionOf(error);
      }
    });
  }

  // ---- settling ------------------------------------------------------------

  function receiptFor(node, record, parts) {
    const receipt = {
      attempt: record.attempt,
      operator: record.operator ?? node.task.need.operator,
      provider: record.provider,
      actorId: deps.actorId,
      inputs: record.inputs,
      grantId: record.grantId,
      digest: computeComputeKey({
        operator: record.operator ?? node.task.need.operator,
        provider: record.provider,
        inputs: record.inputs,
      }),
      resolutionType: parts.resolutionType ?? 'Executed',
      dispositionType: parts.dispositionType,
      diagnostics: parts.diagnostics ?? [],
    };
    if (parts.result !== undefined) receipt.result = parts.result;
    if (parts.reconciliation !== undefined) receipt.reconciliation = parts.reconciliation;
    if (record.intent !== null && record.intent !== undefined) receipt.operationId = record.intent.operationId;
    return receipt;
  }

  async function settleAttempt(runId, attemptId, settlement) {
    return ctx.enqueue(async () => {
      const state = ctx.runs.get(runId);
      if (state === undefined) return;
      const located = locateAttempt(state, attemptId);
      if (located === null) return;
      const { node, record } = located;
      const isCurrent = node.currentAttemptId === attemptId;
      const stopping = node.state === 'Stopping';
      if (!isCurrent && !stopping) {
        await ctx.commitEffect(state, {
          taskId: node.taskId,
          attemptId,
          sourceType: 'LateAnswer',
          effects: [{
            effectType: 'Diagnostic',
            taskId: node.taskId,
            diagnostic: {
              code: CODES.lateResult,
              severityType: 'Warning',
              message: `the answer for ${attemptId} arrived after the node moved to ${node.state}; it was discarded`,
            },
          }],
        });
        return;
      }
      if (stopping) return settleStopped(state, node, record, settlement);
      if (node.state !== 'Running') {
        await ctx.commitEffect(state, {
          taskId: node.taskId,
          attemptId,
          sourceType: 'LateAnswer',
          effects: [{
            effectType: 'Diagnostic',
            taskId: node.taskId,
            diagnostic: {
              code: CODES.lateResult,
              severityType: 'Warning',
              message: `the answer for ${attemptId} arrived while the node was ${node.state}; it was discarded`,
            },
          }],
        });
        return;
      }
      return settleRunning(state, node, record, settlement);
    });
  }

  async function settleRunning(state, node, record, settlement) {
    const operator = operatorOfNode(node);
    const isPublish = record.effectType === 'Publish';
    if (settlement.error !== null && settlement.error !== undefined) {
      const diagnostic = diagnosticFrom(settlement.error);
      if (isPublish) {
        return markReconciling(state, node, record, {
          stopReasonType: settlement.timedOut === true ? 'Timeout' : 'Unknown',
          diagnostics: [diagnostic],
        });
      }
      return finishFailure(state, node, record, [diagnostic], {
        reasonType: settlement.timedOut === true ? 'AttemptTimeout' : 'AttemptFailed',
      });
    }

    const checked = checkOutcome(operator, deps.contracts, settlement.outcome);
    if (checked.statusType === 'Rejected') {
      if (isPublish) {
        return markReconciling(state, node, record, { stopReasonType: 'Unknown', diagnostics: checked.diagnostics });
      }
      return finishFailure(state, node, record, checked.diagnostics, { reasonType: 'InvalidOutcome' });
    }
    const outcome = settlement.outcome;
    switch (outcome.statusType) {
      case 'Produced':
        return finishProduced(state, node, record, outcome);
      case 'Applied':
        return finishApplied(state, node, record, outcome);
      case 'Suspended':
        return finishSuspended(state, node, record, outcome);
      case 'Failed':
        return finishFailure(state, node, record, outcome.diagnostics, {
          result: outcome,
          reasonType: 'AttemptFailed',
        });
      default:
        // A plugin that answers Cancelled without a host stop request interrupted
        // itself; RUN_SEMANTICS treats that as an unexpected failure, not a cancel.
        return finishFailure(state, node, record, [
          ...(outcome.diagnostics ?? []),
          {
            code: CODES.attemptCancelled,
            severityType: 'Error',
            message: 'the executor reported Cancelled without a host stop request; it is treated as an unexpected interruption',
          },
        ], { result: outcome, reasonType: 'UnexpectedCancellation' });
    }
  }

  async function finishProduced(state, node, record, outcome) {
    const receipt = receiptFor(node, record, {
      resolutionType: 'Executed',
      dispositionType: 'Accepted',
      diagnostics: outcome.diagnostics ?? [],
      result: outcome,
    });
    await ctx.commitReceipt(state, record.attempt, receipt);
    const effects = [transitionEffect(node, 'Succeeded', {
      attemptId: record.attempt.attemptId,
      outputs: outcome.outputs,
      reasonType: 'Completed',
    })];
    if (outcome.proposal !== undefined) {
      effects.push({
        effectType: 'ProposalReceived',
        taskId: node.taskId,
        proposal: outcome.proposal,
      });
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  async function finishApplied(state, node, record, outcome) {
    const publisher = deps.publisher;
    if (publisher === null || publisher === undefined || typeof publisher.commit !== 'function') {
      return markReconciling(state, node, record, {
        stopReasonType: 'Unknown',
        diagnostics: [{
          code: CODES.publisherMissing,
          severityType: 'Error',
          message: 'the executor claims Applied but this host has no commit point to confirm it',
        }],
      });
    }
    let proof;
    try {
      proof = unwrap(
        await publisher.commit({
          attempt: record.attempt,
          task: node.task,
          provider: record.provider,
          inputs: record.inputs,
          grant: grantById(state, record.grantId),
          lease: record.lease,
          intent: record.intent,
          outcome,
        }),
        CODES.publishUncertain,
        'the commit point refused the write',
      );
    } catch (error) {
      return markReconciling(state, node, record, { stopReasonType: 'Unknown', diagnostics: [diagnosticFrom(error)] });
    }
    if (proof !== undefined && proof !== null) {
      try {
        await ctx.commitProof(state, proof);
      } catch {
        // The proof may already be filed by the host port; a duplicate is not a
        // reason to discard a confirmed write.
      }
    }
    const output = outcome.output;
    const receipt = receiptFor(node, record, {
      resolutionType: 'Executed',
      dispositionType: 'Accepted',
      diagnostics: output === undefined ? (outcome.diagnostics ?? []) : output.diagnostics,
      result: outcome,
    });
    await ctx.commitReceipt(state, record.attempt, receipt);
    const effects = [transitionEffect(node, 'Succeeded', {
      attemptId: record.attempt.attemptId,
      outputs: output === undefined ? {} : output.outputs,
      reasonType: 'Published',
    })];
    if (output !== undefined && output.proposal !== undefined) {
      effects.push({ effectType: 'ProposalReceived', taskId: node.taskId, proposal: output.proposal });
    }
    if (record.intent !== null && record.intent !== undefined) {
      effects.push({ effectType: 'IntentState', operationId: record.intent.operationId, stateType: 'Applied' });
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  async function finishSuspended(state, node, record, outcome) {
    const diagnostics = outcome.diagnostics ?? [];
    let checkpoint;
    if (outcome.checkpoint !== undefined) {
      checkpoint = describeCheckpoint({
        operator: node.task.need.operator,
        provider: providerOfRecord(state, record),
        inputsDigest: record.inputsDigest,
        environment: environmentOf(ctx),
        checkpoint: outcome.checkpoint,
        attemptId: record.attempt.attemptId,
      });
    }
    const receipt = receiptFor(node, record, {
      resolutionType: 'Executed',
      dispositionType: 'Interrupted',
      diagnostics,
      result: outcome,
    });
    await ctx.commitReceipt(state, record.attempt, receipt);

    const effects = [];
    if (outcome.gap !== undefined) {
      effects.push(suspensionEffect(ctx, state, node, {
        gapType: 'CapabilityMissing',
        reasonType: 'CapabilityGap',
        diagnostics: diagnostics.length > 0 ? diagnostics : [{
          code: CODES.providerUnavailable,
          severityType: 'Error',
          message: `the executor reported a gap for ${outcome.gap.need.operator.id}@${outcome.gap.need.operator.version}`,
        }],
        resumeCondition: {
          conditionType: 'CapabilityAvailable',
          need: outcome.gap.need,
          acceptance: outcome.gap.acceptance,
        },
      }));
    } else {
      effects.push(transitionEffect(node, 'Suspended', {
        attemptId: record.attempt.attemptId,
        reasonType: 'PluginSuspended',
        diagnostics,
        ...(checkpoint === undefined ? {} : { checkpoint }),
      }));
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  async function finishFailure(state, node, record, diagnostics, options = {}) {
    const receipt = receiptFor(node, record, {
      resolutionType: options.resolutionType ?? 'Executed',
      dispositionType: options.dispositionType ?? 'Rejected',
      diagnostics,
      ...(options.result === undefined ? {} : { result: options.result }),
    });
    await ctx.commitReceipt(state, record.attempt, receipt);
    const attempts = node.attempts.length;
    const budget = budgetReport(ctx, state);
    const retryable = deps.policy.retryableFailures && attempts < node.task.maxAttempts && budget.affordable;
    const effects = [];
    if (retryable) {
      effects.push(suspensionEffect(ctx, state, node, {
        gapType: 'RetryableFailure',
        reasonType: 'RetryableFailure',
        diagnostics,
        resumeCondition: {
          conditionType: 'AttemptsRemaining',
          attempts,
          maxAttempts: node.task.maxAttempts,
          reasonType: options.reasonType ?? 'AttemptFailed',
        },
      }));
    } else {
      effects.push(transitionEffect(node, 'Failed', {
        attemptId: record.attempt.attemptId,
        reasonType: attempts >= node.task.maxAttempts ? 'RetriesExhausted' : (options.reasonType ?? 'AttemptFailed'),
        diagnostics,
      }));
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  async function settleStopped(state, node, record, settlement) {
    const stopReason = node.stopReasonType ?? 'HostCancel';
    const isPublish = record.effectType === 'Publish';
    const diagnostics = [];
    if (settlement.error !== null && settlement.error !== undefined) diagnostics.push(diagnosticFrom(settlement.error));
    if (isPublish) {
      return markReconciling(state, node, record, { stopReasonType: stopReason, diagnostics });
    }

    const discarded = {
      code: CODES.lateResult,
      severityType: 'Warning',
      message: `the ${stopReason} stop request reached ${record.attempt.attemptId}; its answer was discarded and cannot change the terminal state`,
    };
    let checkpoint;
    if (
      stopReason === 'HostSuspend'
      && settlement.outcome !== null
      && settlement.outcome !== undefined
      && settlement.outcome.statusType === 'Suspended'
      && settlement.outcome.checkpoint !== undefined
    ) {
      checkpoint = describeCheckpoint({
        operator: node.task.need.operator,
        provider: providerOfRecord(state, record),
        inputsDigest: record.inputsDigest,
        environment: environmentOf(ctx),
        checkpoint: settlement.outcome.checkpoint,
        attemptId: record.attempt.attemptId,
      });
    }
    const receipt = receiptFor(node, record, {
      resolutionType: 'Executed',
      dispositionType: 'Interrupted',
      diagnostics: [...diagnostics, discarded],
    });
    await ctx.commitReceipt(state, record.attempt, receipt);

    const effects = [];
    switch (stopReason) {
      case 'HostSuspend':
        effects.push(transitionEffect(node, 'Suspended', {
          attemptId: record.attempt.attemptId,
          reasonType: 'HostSuspended',
          diagnostics: [discarded],
          ...(checkpoint === undefined ? {} : { checkpoint }),
        }));
        break;
      case 'AuthorizationRevoked':
        effects.push(suspensionEffect(ctx, state, node, {
          gapType: 'AuthorizationRevoked',
          reasonType: 'AuthorizationRevoked',
          diagnostics: [
            discarded,
            { code: CODES.grantRevoked, severityType: 'Error', message: 'the authorization was revoked while the attempt was in flight' },
          ],
          resumeCondition: { conditionType: 'AuthorizationBound', taskId: node.taskId },
        }));
        break;
      case 'Timeout': {
        const budget = budgetReport(ctx, state);
        const retryable = deps.policy.retryableFailures && node.attempts.length < node.task.maxAttempts && budget.affordable;
        if (retryable) {
          effects.push(suspensionEffect(ctx, state, node, {
            gapType: 'RetryableFailure',
            reasonType: 'AttemptTimeout',
            diagnostics: [discarded],
            resumeCondition: { conditionType: 'AttemptsRemaining', attempts: node.attempts.length, maxAttempts: node.task.maxAttempts },
          }));
        } else {
          effects.push(transitionEffect(node, 'Failed', { attemptId: record.attempt.attemptId, reasonType: 'AttemptTimeout', diagnostics: [discarded] }));
        }
        break;
      }
      default:
        effects.push(transitionEffect(node, 'Cancelled', {
          attemptId: record.attempt.attemptId,
          reasonType: stopReason,
          diagnostics: [discarded],
        }));
        break;
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  // ---- reconciling ---------------------------------------------------------

  async function markReconciling(state, node, record, context) {
    const diagnostics = context.diagnostics ?? [];
    const receipt = receiptFor(node, record, {
      resolutionType: 'Executed',
      dispositionType: 'Unconfirmed',
      diagnostics,
    });
    await ctx.commitReceipt(state, record.attempt, receipt);
    const effects = [transitionEffect(node, 'Reconciling', {
      attemptId: record.attempt.attemptId,
      reasonType: context.stopReasonType ?? 'Unknown',
      diagnostics,
    })];
    if (record.intent !== null && record.intent !== undefined) {
      effects.push({ effectType: 'IntentState', operationId: record.intent.operationId, stateType: 'DispatchedUnknown' });
    }
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'Reconciling' });
    await reconcilePublish(state, node, record, context);
  }

  function diagnosticEffect(node, code, message, severityType = 'Warning') {
    return {
      effectType: 'Diagnostic',
      taskId: node.taskId,
      diagnostic: { code, severityType, message },
    };
  }

  async function reconcilePublish(state, node, record, context) {
    const publisher = deps.publisher;
    if (publisher === null || publisher === undefined || typeof publisher.reconcile !== 'function') {
      await ctx.commitEffect(state, {
        taskId: node.taskId,
        attemptId: record.attempt.attemptId,
        sourceType: 'Reconciling',
        effects: [diagnosticEffect(node, CODES.publisherMissing, 'the resource stays isolated because no reconcile channel exists', 'Error')],
      });
      return;
    }
    if (record.intent === null || record.intent === undefined) {
      await ctx.commitEffect(state, {
        taskId: node.taskId,
        attemptId: record.attempt.attemptId,
        sourceType: 'Reconciling',
        effects: [diagnosticEffect(node, CODES.publishUncertain, 'the attempt has no persisted intent to reconcile', 'Error')],
      });
      return;
    }

    let reconciliation;
    try {
      reconciliation = unwrap(
        await publisher.reconcile({ attempt: record.attempt, task: node.task, intent: record.intent }),
        CODES.publishUncertain,
        'the reconcile query failed',
      );
    } catch (error) {
      await ctx.commitEffect(state, {
        taskId: node.taskId,
        attemptId: record.attempt.attemptId,
        sourceType: 'Reconciling',
        effects: [diagnosticEffect(node, CODES.reconciliationUnknown, diagnosticFrom(error).message, 'Error')],
      });
      return;
    }
    const checked = checkReconciliation(deps.contracts, reconciliation);
    if (checked.statusType === 'Rejected') {
      await ctx.commitEffect(state, {
        taskId: node.taskId,
        attemptId: record.attempt.attemptId,
        sourceType: 'Reconciling',
        effects: [diagnosticEffect(node, CODES.publishUncertain, checked.diagnostics[0].message, 'Error')],
      });
      return;
    }
    if (reconciliation.statusType === 'NotApplied' && reconciliation.operationId !== record.intent.operationId) {
      await ctx.commitEffect(state, {
        taskId: node.taskId,
        attemptId: record.attempt.attemptId,
        sourceType: 'Reconciling',
        effects: [diagnosticEffect(node, CODES.publishUncertain, 'the negative proof names another operationId', 'Error')],
      });
      return;
    }
    let resolved = reconciliation;
    if (typeof publisher.resolve === 'function') {
      try {
        resolved = unwrap(
          await publisher.resolve({ intent: record.intent, reconciliation }),
          CODES.publishUncertain,
          'the reconcile result could not be resolved',
        );
      } catch (error) {
        await ctx.commitEffect(state, {
          taskId: node.taskId,
          attemptId: record.attempt.attemptId,
          sourceType: 'Reconciling',
          effects: [diagnosticEffect(node, CODES.reconciliationUnknown, diagnosticFrom(error).message, 'Error')],
        });
        return;
      }
    }

    switch (resolved.statusType) {
      case 'Applied':
        return finishReconciledApplied(state, node, record, resolved);
      case 'NotApplied':
        return finishReconciledNotApplied(state, node, record, resolved, context);
      default: {
        await ctx.commitEffect(state, {
          taskId: node.taskId,
          attemptId: record.attempt.attemptId,
          sourceType: 'Reconciling',
          effects: [diagnosticEffect(
            node,
            CODES.reconciliationUnknown,
            'the external write is still unknown; the resource stays isolated and a second write is forbidden',
          )],
        });
        return;
      }
    }
  }

  async function finishReconciledApplied(state, node, record, resolved) {
    try {
      if (resolved.proof !== undefined) await ctx.commitProof(state, resolved.proof);
    } catch {
      // The host port may already have filed the same proof.
    }
    const output = resolved.output;
    const receipt = receiptFor(node, record, {
      resolutionType: 'Reconciled',
      dispositionType: 'Accepted',
      diagnostics: output === undefined ? [] : output.diagnostics,
      reconciliation: resolved,
    });
    await ctx.commitReconciliation(state, record.attempt, receipt);
    const effects = [];
    if (record.intent !== null && record.intent !== undefined) {
      effects.push({ effectType: 'IntentState', operationId: record.intent.operationId, stateType: 'Applied' });
    }
    effects.push(transitionEffect(node, 'Succeeded', {
      attemptId: record.attempt.attemptId,
      outputs: output === undefined ? {} : output.outputs,
      reasonType: 'ReconciledApplied',
    }));
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  async function finishReconciledNotApplied(state, node, record, resolved, context) {
    const stopReason = context.stopReasonType ?? 'Unknown';
    const effects = [];
    if (record.intent !== null && record.intent !== undefined) {
      effects.push({ effectType: 'IntentState', operationId: record.intent.operationId, stateType: 'NotApplied' });
    }
    const diagnostics = [{
      code: CODES.reconciliationNotApplied,
      severityType: 'Warning',
      message: `operation ${resolved.operationId} is proven not applied; the old identity is closed permanently`,
    }];
    let finalState;
    if (stopReason === 'HostCancel' || stopReason === 'RunCancel') {
      finalState = 'Cancelled';
    } else if (stopReason === 'HostSuspend') {
      finalState = 'Suspended';
    } else if (stopReason === 'AuthorizationRevoked') {
      finalState = 'Suspended';
    } else {
      const budget = budgetReport(ctx, state);
      finalState = deps.policy.retryableFailures && node.attempts.length < node.task.maxAttempts && budget.affordable
        ? 'Suspended'
        : 'Failed';
    }
    if (finalState === 'Suspended') {
      if (stopReason === 'AuthorizationRevoked') {
        effects.push(suspensionEffect(ctx, state, node, {
          gapType: 'AuthorizationRevoked',
          reasonType: 'AuthorizationRevoked',
          diagnostics,
          resumeCondition: { conditionType: 'AuthorizationBound', taskId: node.taskId },
        }));
      } else if (stopReason === 'HostSuspend') {
        effects.push(transitionEffect(node, 'Suspended', {
          attemptId: record.attempt.attemptId,
          reasonType: 'HostSuspended',
          diagnostics,
        }));
      } else {
        effects.push(suspensionEffect(ctx, state, node, {
          gapType: 'RetryableFailure',
          reasonType: 'RetryableFailure',
          diagnostics,
          resumeCondition: { conditionType: 'AttemptsRemaining', attempts: node.attempts.length, maxAttempts: node.task.maxAttempts },
        }));
      }
    } else {
      effects.push(transitionEffect(node, finalState, {
        attemptId: record.attempt.attemptId,
        reasonType: finalState === 'Cancelled' ? stopReason : 'ReconciledNotApplied',
        diagnostics,
      }));
    }
    const receipt = receiptFor(node, record, {
      resolutionType: 'Reconciled',
      dispositionType: finalState === 'Cancelled' ? 'Interrupted' : 'Rejected',
      diagnostics,
      reconciliation: resolved,
    });
    await ctx.commitReconciliation(state, record.attempt, receipt);
    await ctx.commitEffect(state, { taskId: node.taskId, attemptId: record.attempt.attemptId, effects, sourceType: 'AttemptSettled' });
    await maybeConverge(state);
  }

  // ---- run convergence -----------------------------------------------------

  async function maybeConverge(state) {
    if (state.statusType !== 'Stopping') return;
    for (const node of state.tasks.values()) {
      if (!isTerminal(node.state)) return;
    }
    for (const tracked of state.intents.values()) {
      if (!TERMINAL_INTENT_STATES.includes(tracked.stateType)) return;
    }
    await ctx.commitEffect(state, {
      sourceType: 'Convergence',
      effects: [{ effectType: 'Status', from: state.statusType, to: 'Closed', reasonType: 'CancellationConverged' }],
    });
  }

  async function converge() {
    for (const state of ctx.runs.values()) await maybeConverge(state);
  }

  function signalStop(signal) {
    const state = ctx.runs.get(signal.runId);
    if (state === undefined) return;
    const located = locateAttempt(state, signal.attemptId);
    if (located === null) return;
    const executor = deps.resolveExecutor(located.record.provider);
    if (executor === null || executor === undefined) return;
    const method = signal.signalType === 'Suspend' ? 'suspend' : 'cancel';
    if (typeof executor[method] !== 'function') return;
    Promise.resolve()
      .then(() => executor[method]({ attemptId: signal.attemptId }))
      .catch(() => {});
  }

  // ---- driver --------------------------------------------------------------

  // reconcilePending re-opens the question for every node that is still
  // Reconciling. It is the only way to make progress on an Unknown external
  // write: it asks the original provider again, never sends a second write.
  async function reconcilePending(runId, taskId) {
    return ctx.enqueue(async () => {
      try {
        const state = await ctx.ensureRun(runId);
        const reconciled = [];
        const nodes = taskId === undefined
          ? [...state.tasks.values()]
          : [state.tasks.get(taskId)];
        for (const node of nodes) {
          if (node === undefined || node.state !== 'Reconciling') continue;
          const attemptId = node.lastAttemptId;
          const record = attemptId === null
            ? null
            : node.attempts.find((entry) => entry.attempt.attemptId === attemptId) ?? null;
          if (record === null) continue;
          await reconcilePublish(state, node, record, {
            stopReasonType: node.stopReasonType ?? 'Unknown',
            diagnostics: [],
          });
          reconciled.push(node.taskId);
        }
        return ok({ runId, reconciled, seq: state.seq, view: viewOf(state) });
      } catch (error) {
        return rejectionOf(error);
      }
    });
  }

  function inFlightFor(runId) {
    return [...ctx.inFlight.values()].filter((entry) => entry.runId === runId).map((entry) => entry.promise);
  }

  async function step(runId) {
    const dispatched = await dispatchReady(runId);
    if (dispatched.statusType === 'Rejected') return dispatched;
    const pending = inFlightFor(runId);
    if (pending.length > 0) await Promise.allSettled(pending);
    await converge();
    const state = await ctx.ensureRun(runId);
    return ok({ ...dispatched.value, seq: state.seq, view: viewOf(state) });
  }

  async function runUntilQuiescent(runId, options = {}) {
    const maxRounds = Number.isSafeInteger(options.maxRounds) && options.maxRounds > 0
      ? options.maxRounds
      : deps.maxRounds;
    const totals = { rounds: 0, dispatched: 0, suspended: 0, blocked: 0 };
    for (let round = 1; round <= maxRounds; round += 1) {
      const before = await ctx.ensureRun(runId);
      const dispatched = await dispatchReady(runId);
      if (dispatched.statusType === 'Rejected') return dispatched;
      totals.rounds = round;
      totals.dispatched += dispatched.value.dispatched.length;
      totals.suspended += dispatched.value.suspended.length;
      totals.blocked += dispatched.value.blocked.length;
      const pending = inFlightFor(runId);
      if (pending.length > 0) await Promise.allSettled(pending);
      await converge();
      const after = ctx.runs.get(runId) ?? before;
      const dispatchedNow = dispatched.value.dispatched.length;
      if (dispatchedNow === 0 && pending.length === 0) {
        return ok({ ...totals, seq: after.seq, view: viewOf(after) });
      }
      if (dispatchedNow === 0 && pending.length > 0) {
        // A settle round did not finish an attempt; loop once more to observe it.
        continue;
      }
    }
    const state = await ctx.ensureRun(runId);
    return ok({ ...totals, seq: state.seq, view: viewOf(state), exhausted: true });
  }

  return {
    dispatchReady,
    step,
    runUntilQuiescent,
    reconcilePending,
    converge,
    signalStop,
    settleAttempt,
    inFlightFor,
  };
}
