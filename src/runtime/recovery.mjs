// Replay and restart recovery.
//
// Replay folds the C05 journal back into a RunView without calling a plugin: it
// reads the event chain, fetches each payload and runs the same reducer the live
// path used. Two extra rules belong to recovery alone:
//
//   * an attempt that was Running when the host disappeared has an unknown fate.
//     It is never re-dispatched: an ordinary attempt is isolated as Suspended (a
//     Publish attempt becomes Reconciling) until the host reviews it, because
//     RUN_SEMANTICS forbids dispatching twice against a possibly live work
//     process;
//   * a receipt that survived a torn transaction (the answer is filed but the
//     state change is missing) is folded into the node's state instead of being
//     lost. A checkpoint is never reconstructed from a torn record: it would be
//     a resume claim the host cannot verify.

import { canonicalDigest } from '../core/canonical.mjs';
import { CODES } from './codes.mjs';
import { diagnosticFrom } from './errors.mjs';
import { buildGap } from './gaps.mjs';
import { applyEffects, applyEvent, createRunState } from './state.mjs';

const RUN_NOT_FOUND = 'journal.run-not-found';

function interruptionGap(state, node, attemptRecord) {
  return buildGap({
    gapType: 'AttemptInterrupted',
    runId: state.runId,
    taskId: node.taskId,
    need: node.task.need,
    inputs: attemptRecord === null ? canonicalDigest({}) : attemptRecord.inputsDigest,
    diagnostics: [{
      code: CODES.attemptInterrupted,
      severityType: 'Error',
      message: `the attempt ${attemptRecord === null ? 'identity' : attemptRecord.attempt.attemptId} was in flight when the host stopped; its work process must be isolated before anything is re-dispatched`,
    }],
    reproduction: {
      planRevision: state.revision,
      taskId: node.taskId,
      task: node.task,
      resolvedInputsDigest: attemptRecord === null ? null : attemptRecord.inputsDigest,
      attemptCount: node.attempts.length,
      resumeCommands: ['inspect', 'cancel', 'resume', 'runUntilQuiescent'],
    },
    expectedSemantics: {
      operator: node.task.need.operator,
      features: node.task.need.features,
      effectType: attemptRecord === null ? null : attemptRecord.effectType,
    },
    resumeCondition: { conditionType: 'InterruptionReviewed', taskId: node.taskId },
  });
}

function repairState(state) {
  const effects = [];
  for (const node of state.tasks.values()) {
    if (node.state !== 'Running' && node.state !== 'Stopping') continue;
    const attemptId = node.currentAttemptId ?? node.lastAttemptId;
    const attemptRecord = attemptId === null
      ? null
      : node.attempts.find((entry) => entry.attempt.attemptId === attemptId) ?? null;
    const receipt = attemptId === null ? undefined : state.receipts.get(attemptId);
    if (receipt !== undefined) {
      const derived = deriveFromReceipt(state, node, receipt);
      if (derived !== null) effects.push(derived);
      continue;
    }
    if (attemptRecord !== null && attemptRecord.effectType === 'Publish') {
      effects.push({
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Reconciling',
        reasonType: 'InterruptedAttempt',
        diagnostics: [{
          code: CODES.publishUncertain,
          severityType: 'Error',
          message: 'a Publish attempt was in flight when the host stopped; the write has to be reconciled against its original operationId',
        }],
      });
      continue;
    }
    effects.push({
      effectType: 'TaskState',
      taskId: node.taskId,
      from: node.state,
      to: 'Suspended',
      reasonType: 'InterruptedAttempt',
      gap: interruptionGap(state, node, attemptRecord),
      diagnostics: [{
        code: CODES.attemptInterrupted,
        severityType: 'Error',
        message: 'the attempt was isolated after restart; it is never re-dispatched without host review',
      }],
    });
  }
  if (effects.length === 0) return false;
  applyEffects(state, effects, { seq: state.seq, at: new Date(0).toISOString() });
  state.repaired = true;
  state.pendingRepairEffects = effects;
  return true;
}

function deriveFromReceipt(state, node, receipt) {
  const result = receipt.result;
  if (result === undefined) {
    return {
      effectType: 'TaskState',
      taskId: node.taskId,
      from: node.state,
      to: 'Suspended',
      reasonType: 'RecoveredSuspended',
      diagnostics: [{
        code: CODES.attemptInterrupted,
        severityType: 'Warning',
        message: 'the attempt answer survived but its state change did not; the node is suspended without a checkpoint',
      }],
    };
  }
  switch (result.statusType) {
    case 'Produced':
      return {
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Succeeded',
        attemptId: receipt.attempt.attemptId,
        outputs: result.outputs,
        reasonType: 'Recovered',
      };
    case 'Applied':
      return {
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Succeeded',
        attemptId: receipt.attempt.attemptId,
        outputs: result.output === undefined ? {} : result.output.outputs,
        reasonType: 'Recovered',
      };
    case 'Failed':
      return {
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Failed',
        attemptId: receipt.attempt.attemptId,
        reasonType: 'Recovered',
      };
    case 'Cancelled':
      return {
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Cancelled',
        attemptId: receipt.attempt.attemptId,
        reasonType: 'Recovered',
      };
    default:
      return {
        effectType: 'TaskState',
        taskId: node.taskId,
        from: node.state,
        to: 'Suspended',
        reasonType: 'RecoveredSuspended',
        diagnostics: [{
          code: CODES.attemptInterrupted,
          severityType: 'Warning',
          message: 'the checkpoint of a superseded attempt is not reconstructed from a torn transaction',
        }],
      };
  }
}

export function createRecovery(ctx) {
  async function recoverRun(runId) {
    if (ctx.runs.has(runId)) return ctx.runs.get(runId);
    let events;
    try {
      events = await ctx.journal.read(runId);
    } catch (error) {
      if (error.code === RUN_NOT_FOUND) return null;
      throw error;
    }
    if (!Array.isArray(events) || events.length === 0) return null;
    const state = createRunState(runId);
    for (const event of events) {
      let payload;
      try {
        payload = await ctx.journal.fetch(event.payload);
      } catch (error) {
        throw new Error(`the payload of event ${event.seq} of ${runId} cannot be replayed: ${diagnosticFrom(error).message}`);
      }
      applyEvent(state, event, payload);
    }
    if (state.policy === null) return null;
    repairState(state);
    ctx.runs.set(runId, state);
    if (state.openCommandId !== null) {
      const handled = state.commands.get(state.openCommandId);
      if (handled !== undefined) {
        ctx.openIndex.set(state.openCommandId, { runId, requestDigest: handled.requestDigest });
      }
    }
    return state;
  }

  async function recoverFromStore() {
    const runIds = await ctx.journal.runIds();
    const recovered = [];
    for (const runId of runIds) {
      const state = await recoverRun(runId);
      if (state !== null) recovered.push(runId);
    }
    return recovered;
  }

  return { recoverRun, recoverFromStore, repairState };
}
