// In-memory run state and its single reducer.
//
// There is exactly one way state changes: an event is persisted, then
// `applyEvent` folds its payload into the state. Live commands and replay call
// the same reducer, so a restarted host rebuilds the same run view from the C05
// journal without ever invoking a plugin. A mutation is therefore never a
// special case that replay could miss.

import { indexPlan } from './graph.mjs';

export function createNode(task, addedBy, revision) {
  return {
    taskId: task.taskId,
    task,
    addedBy,
    state: 'Pending',
    revisionAdded: revision,
    attempts: [],
    currentAttemptId: null,
    lastAttemptId: null,
    outputs: null,
    grantId: null,
    gap: null,
    checkpoint: null,
    diagnostics: [],
    proposals: [],
    reasonType: null,
    suspendReasonType: null,
    stopReasonType: null,
    cancelRequested: false,
    stateSeq: 0,
  };
}

export function createRunState(runId) {
  return {
    runId,
    policy: null,
    revision: 0,
    seq: 0,
    statusType: 'Open',
    order: [],
    tasks: new Map(),
    budgetTotal: {},
    spent: {},
    grants: new Map(),
    commands: new Map(),
    reviews: new Map(),
    decisions: new Map(),
    intents: new Map(),
    proofs: new Map(),
    receipts: new Map(),
    reconciliations: new Map(),
    openedBy: null,
    openCommandId: null,
    repaired: false,
    pendingRepairEffects: [],
  };
}

export function remainingOf(state) {
  const remaining = {};
  for (const dimension of Object.keys(state.budgetTotal).sort()) {
    const total = state.budgetTotal[dimension];
    const spent = state.spent[dimension] ?? 0;
    remaining[dimension] = spent >= total ? 0 : total - spent;
  }
  return remaining;
}

export function viewOf(state) {
  const tasks = {};
  for (const taskId of state.order) tasks[taskId] = state.tasks.get(taskId).state;
  return {
    runId: state.runId,
    revision: state.revision,
    seq: state.seq,
    statusType: state.statusType,
    tasks,
    remaining: remainingOf(state),
  };
}

export function pushDiagnostics(node, diagnostics) {
  for (const diagnostic of diagnostics) {
    node.diagnostics.push({
      code: diagnostic.code,
      severityType: diagnostic.severityType ?? 'Error',
      message: diagnostic.message,
    });
    if (node.diagnostics.length > 32) node.diagnostics.shift();
  }
}

export function applyEvent(state, event, payload) {
  state.seq = event.seq;
  switch (event.eventType) {
    case 'run.opened':
      applyOpened(state, event, payload);
      return;
    case 'run.appended':
      applyAppended(state, event, payload);
      return;
    case 'run.command':
    case 'run.effect':
      applyEffects(state, payload.effects ?? [], event);
      if (event.eventType === 'run.command' && typeof event.commandId === 'string') {
        state.commands.set(event.commandId, {
          method: payload.method,
          requestDigest: payload.requestDigest,
          seq: event.seq,
          result: payload.result,
        });
      }
      return;
    case 'receipt':
      if (payload !== null && typeof payload === 'object' && payload.attempt !== undefined) {
        state.receipts.set(payload.attempt.attemptId, payload);
      }
      return;
    case 'reconciliation':
      if (payload !== null && typeof payload === 'object' && payload.attempt !== undefined) {
        const attemptId = payload.attempt.attemptId;
        const history = state.reconciliations.get(attemptId) ?? [];
        history.push(payload);
        state.reconciliations.set(attemptId, history);
      }
      return;
    case 'review':
      if (payload !== null && typeof payload === 'object' && typeof payload.taskId === 'string') {
        state.reviews.set(`${payload.taskId}/${payload.gateId}`, payload);
      }
      return;
    case 'decision':
      if (payload !== null && typeof payload === 'object' && typeof payload.decisionId === 'string') {
        state.decisions.set(payload.decisionId, payload);
      }
      return;
    case 'intent':
      if (payload !== null && typeof payload === 'object' && typeof payload.operationId === 'string') {
        state.intents.set(payload.operationId, { intent: payload, stateType: 'Prepared' });
      }
      return;
    case 'commit-proof':
      if (payload !== null && typeof payload === 'object' && typeof payload.operationId === 'string') {
        state.proofs.set(payload.operationId, payload);
        const tracked = state.intents.get(payload.operationId);
        if (tracked !== undefined) tracked.stateType = 'Applied';
      }
      return;
    default:
      // A record type this runtime does not know is ignored rather than
      // misread; the journal keeps it for a later reader.
      return;
  }
}

function applyOpened(state, event, payload) {
  state.policy = payload.policy;
  state.revision = payload.revision;
  state.statusType = 'Open';
  const index = indexPlan(payload.plan);
  state.order = index.order;
  state.tasks = new Map();
  for (const taskId of index.order) {
    state.tasks.set(taskId, createNode(index.tasks.get(taskId), event.actorId, payload.revision));
  }
  state.budgetTotal = { ...payload.plan.budget };
  state.spent = {};
  for (const dimension of Object.keys(state.budgetTotal)) state.spent[dimension] = 0;
  state.openedBy = event.actorId;
  state.openCommandId = event.commandId ?? null;
  state.grants = new Map();
  state.reviews = new Map();
  state.decisions = new Map();
  state.intents = new Map();
  state.proofs = new Map();
  state.receipts = new Map();
  state.reconciliations = new Map();
  if (typeof event.commandId === 'string') {
    state.commands.set(event.commandId, {
      method: 'open',
      requestDigest: payload.requestDigest,
      seq: event.seq,
      result: payload.result,
    });
  }
}

function applyAppended(state, event, payload) {
  applyEffects(state, payload.effects ?? [], event);
  for (const task of payload.proposal.add) {
    state.tasks.set(task.taskId, createNode(task, event.actorId, payload.revision));
    state.order.push(task.taskId);
  }
  state.revision = payload.revision;
  if (typeof event.commandId === 'string') {
    state.commands.set(event.commandId, {
      method: 'append',
      requestDigest: payload.requestDigest,
      seq: event.seq,
      result: payload.result,
    });
  }
}

export function applyEffects(state, effects, event) {
  for (const effect of effects) {
    switch (effect.effectType) {
      case 'TaskState': {
        const node = state.tasks.get(effect.taskId);
        if (node === undefined) break;
        node.state = effect.to;
        node.stateSeq = event.seq;
        if (effect.reasonType !== undefined) node.reasonType = effect.reasonType;
        if (effect.attemptId !== undefined) {
          node.lastAttemptId = effect.attemptId;
          node.currentAttemptId = effect.to === 'Running' ? effect.attemptId : null;
        } else if (effect.to !== 'Running' && effect.to !== 'Stopping') {
          // A stop request keeps owning the in-flight attempt until its answer
          // settles. Every other transition without an attempt identity releases
          // the pointer, so no stale attempt is signalled or settled twice.
          node.currentAttemptId = null;
        }
        if (effect.to === 'Suspended') {
          node.gap = effect.gap ?? null;
          node.suspendReasonType = effect.reasonType ?? 'HostSuspended';
        } else {
          node.gap = null;
          node.suspendReasonType = null;
        }
        if (effect.gap !== undefined && effect.to !== 'Suspended') node.gap = effect.gap;
        if (effect.checkpoint !== undefined) node.checkpoint = effect.checkpoint;
        if (effect.outputs !== undefined) node.outputs = effect.outputs;
        if (effect.diagnostics !== undefined) pushDiagnostics(node, effect.diagnostics);
        break;
      }
      case 'AttemptDispatched': {
        const invocation = effect.invocation;
        const node = state.tasks.get(invocation.attempt.taskId);
        if (node === undefined) break;
        const record = {
          attempt: invocation.attempt,
          provider: invocation.provider,
          operator: invocation.operator,
          effectType: invocation.effectType,
          grantId: invocation.grantId,
          deadline: invocation.deadline,
          inputs: invocation.inputs,
          inputsDigest: effect.inputsDigest,
          checkpoint: effect.checkpoint ?? null,
          intent: invocation.intent ?? null,
          lease: invocation.lease ?? null,
          startedAt: event.at,
          stopReasonType: null,
          settled: false,
        };
        const existing = node.attempts.findIndex((entry) => entry.attempt.attemptId === record.attempt.attemptId);
        if (existing >= 0) node.attempts[existing] = record;
        else node.attempts.push(record);
        node.lastAttemptId = record.attempt.attemptId;
        node.currentAttemptId = record.attempt.attemptId;
        node.checkpoint = null;
        break;
      }
      case 'BudgetSpent': {
        for (const [dimension, amount] of Object.entries(effect.cost ?? {})) {
          state.spent[dimension] = (state.spent[dimension] ?? 0) + amount;
        }
        break;
      }
      case 'GrantBound': {
        const node = state.tasks.get(effect.taskId);
        state.grants.set(effect.grant.grantId, {
          grant: effect.grant,
          taskId: effect.taskId,
          boundAt: event.at,
          revoked: false,
          revokedReasonType: null,
          consumedBy: null,
        });
        if (node !== undefined) node.grantId = effect.grant.grantId;
        break;
      }
      case 'GrantConsumed': {
        const tracked = state.grants.get(effect.grantId);
        const node = state.tasks.get(effect.taskId);
        if (tracked !== undefined) tracked.consumedBy = effect.attemptId;
        if (node !== undefined && node.grantId === effect.grantId) node.grantId = null;
        break;
      }
      case 'GrantRevoked': {
        const tracked = state.grants.get(effect.grantId);
        if (tracked !== undefined) {
          tracked.revoked = true;
          tracked.revokedReasonType = effect.reasonType ?? 'HostRevoked';
        }
        for (const node of state.tasks.values()) {
          if (node.grantId === effect.grantId) node.grantId = null;
        }
        break;
      }
      case 'Status': {
        state.statusType = effect.to;
        break;
      }
      case 'CheckpointDiscarded': {
        const node = state.tasks.get(effect.taskId);
        if (node !== undefined) {
          node.checkpoint = null;
          if (effect.diagnostics !== undefined) pushDiagnostics(node, effect.diagnostics);
        }
        break;
      }
      case 'ProposalReceived': {
        const node = state.tasks.get(effect.taskId);
        if (node !== undefined) node.proposals.push(effect.proposal);
        break;
      }
      case 'Diagnostic': {
        const node = state.tasks.get(effect.taskId);
        if (node !== undefined) pushDiagnostics(node, [effect.diagnostic]);
        break;
      }
      case 'IntentState': {
        const tracked = state.intents.get(effect.operationId);
        if (tracked !== undefined) tracked.stateType = effect.stateType;
        break;
      }
      case 'StopRequested': {
        const node = state.tasks.get(effect.taskId);
        if (node !== undefined) node.stopReasonType = effect.reasonType;
        break;
      }
      case 'CancelRequested': {
        const node = state.tasks.get(effect.taskId);
        if (node !== undefined) node.cancelRequested = true;
        break;
      }
      default:
        break;
    }
  }
}
