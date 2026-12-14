// Run context: dependency normalisation, the single mutation lock and the
// transaction boundary between the journal and the in-memory state.
//
// Every public request enters through `enqueue`, so two commands can never
// interleave. Inside one critical section the handler validates against the
// current state, builds the effects it wants, projects them to obtain the exact
// RunView the caller will receive, persists one event and only then applies the
// effects. A storage failure therefore leaves the state exactly as it was and
// the caller receives a Rejected Result instead of a half-applied command.

import { canonicalDigest } from '../core/canonical.mjs';
import { isValidId } from '../core/validators.mjs';
import { assemble, createRegistry } from '../registry/index.mjs';
import { nowIso } from '../coordination/support.mjs';
import { CODES } from './codes.mjs';
import { RuntimeError, fail } from './errors.mjs';
import { indexOperators } from './graph.mjs';
import { normalizePolicy } from './policy.mjs';
import { applyEvent, applyEffects, createNode, createRunState, viewOf } from './state.mjs';

const LOCAL_ENVIRONMENT = canonicalDigest({ environmentType: 'LocalHost', version: '1.0.0' });

function requireFunction(value, name) {
  if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
  return value;
}

function normalizeExecutorLookup(options) {
  if (typeof options.resolveExecutor === 'function') {
    return (provider) => options.resolveExecutor(provider) ?? null;
  }
  const table = new Map();
  const entries = options.executors ?? [];
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (entry !== null && typeof entry === 'object' && typeof entry.offerId === 'string' && entry.executor) {
        table.set(entry.offerId, entry.executor);
      }
    }
  } else if (entries !== null && typeof entries === 'object') {
    for (const [offerId, executor] of Object.entries(entries)) table.set(offerId, executor);
  }
  return (provider) => table.get(provider.offerId) ?? null;
}

export function createContext(options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createRuntime needs an options object');
  }
  if (!isValidId(options.actorId)) {
    throw new TypeError('createRuntime needs an actorId, which is the authenticated directing principal');
  }
  const evidence = options.evidence;
  if (evidence === null || typeof evidence !== 'object') {
    throw new TypeError('createRuntime needs the host evidence service (it carries the journal)');
  }
  if (options.catalog === null || typeof options.catalog !== 'object') {
    throw new TypeError('createRuntime needs a catalog snapshot: { contracts, manifests, providers }');
  }
  const assembled = assemble(options.catalog);
  if (assembled.statusType === 'Rejected') {
    const diagnostic = assembled.diagnostics[0];
    throw new TypeError(`the catalog cannot be assembled: ${diagnostic.code}: ${diagnostic.message}`);
  }
  const policy = normalizePolicy(options.policy);
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const environmentOption = options.environment;
  const environment = typeof environmentOption === 'function'
    ? () => environmentOption()
    : () => (typeof environmentOption === 'string' ? environmentOption : LOCAL_ENVIRONMENT);

  const deps = {
    evidence,
    catalog: assembled.value,
    catalogDigest: canonicalDigest(assembled.value),
    contracts: assembled.value.contracts,
    operators: indexOperators(assembled.value.contracts),
    allowedProviders: options.allowedProviders ?? assembled.value.providers,
    probes: options.probes ?? [],
    policy,
    registry: createRegistry(),
    resolveExecutor: normalizeExecutorLookup(options),
    publisher: options.publisher ?? null,
    actorId: options.actorId,
    clock,
    environment,
    workspaceFor: typeof options.workspaceFor === 'function'
      ? options.workspaceFor
      : (attempt) => ({ attemptId: attempt.attemptId, inputs: [], staging: `staging-${attempt.attemptId}` }),
    maxRounds: Number.isSafeInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : 64,
    respectTimeouts: options.respectTimeouts !== false,
  };

  const journal = options.journal;
  if (journal === null || journal === undefined) {
    throw new TypeError('createRuntime needs the journal port built from the evidence service');
  }

  const ctx = {
    deps,
    journal,
    runs: new Map(),
    openIndex: new Map(),
    inFlight: new Map(),
    recover: null,
    queue: Promise.resolve(),
    setRecover(fn) {
      ctx.recover = requireFunction(fn, 'recover');
    },
    enqueue(work) {
      const run = ctx.queue.then(() => work());
      ctx.queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    nowIso() {
      return nowIso(deps.clock());
    },
    async ensureRun(runId) {
      if (ctx.runs.has(runId)) return ctx.runs.get(runId);
      if (ctx.recover !== null) {
        const recovered = await ctx.recover(runId);
        if (recovered !== null) return recovered;
      }
      fail(CODES.runNotFound, `the run ${runId} is not present in the journal`, { runId });
    },
    hasActiveAttempt(runId) {
      for (const entry of ctx.inFlight.values()) {
        if (entry.runId === runId) return true;
      }
      return false;
    },
    anyActiveTask() {
      for (const state of ctx.runs.values()) {
        for (const node of state.tasks.values()) {
          if (node.state === 'Running' || node.state === 'Stopping' || node.state === 'Reconciling') return true;
        }
      }
      return false;
    },
  };

  // ---- transaction helpers -------------------------------------------------

  async function commitCommand(state, options) {
    const at = ctx.nowIso();
    const projected = structuredClone(state);
    projected.seq = state.seq + 1;
    applyEffects(projected, options.effects ?? [], { seq: projected.seq, at });
    if (options.mutateProjected !== undefined) options.mutateProjected(projected);
    const result = viewOf(projected);
    const payload = {
      method: options.method,
      requestDigest: options.requestDigest,
      result,
      effects: options.effects ?? [],
      ...(options.extra ?? {}),
    };
    const event = await journal.append({
      runId: state.runId,
      eventType: 'run.command',
      actorId: deps.actorId,
      at,
      commandId: options.commandId,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      ...(options.attemptId !== undefined ? { attemptId: options.attemptId } : {}),
      payload,
    });
    applyEvent(state, event, payload);
    return result;
  }

  async function commitEffect(state, options) {
    const at = ctx.nowIso();
    const payload = { sourceType: options.sourceType ?? 'Scheduler', effects: options.effects ?? [] };
    const event = await journal.append({
      runId: state.runId,
      eventType: 'run.effect',
      actorId: deps.actorId,
      at,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      ...(options.attemptId !== undefined ? { attemptId: options.attemptId } : {}),
      payload,
    });
    applyEvent(state, event, payload);
    return event;
  }

  async function commitOpened(state, options) {
    const at = ctx.nowIso();
    const projected = createRunState(state.runId);
    projected.seq = 1;
    const payload = {
      method: 'open',
      requestDigest: options.requestDigest,
      plan: options.plan,
      policy: options.policy,
      revision: 1,
      budgetTotal: { ...options.plan.budget },
      result: null,
      effects: [],
    };
    applyEvent(projected, { seq: 1, eventType: 'run.opened', actorId: deps.actorId, commandId: options.commandId, at }, payload);
    const result = viewOf(projected);
    payload.result = result;
    await journal.openRun(state.runId);
    const event = await journal.append({
      runId: state.runId,
      eventType: 'run.opened',
      actorId: deps.actorId,
      at,
      commandId: options.commandId,
      payload,
    });
    applyEvent(state, event, payload);
    return result;
  }

  async function commitAppended(state, options) {
    const at = ctx.nowIso();
    const projected = structuredClone(state);
    projected.seq = state.seq + 1;
    applyEffects(projected, options.effects ?? [], { seq: projected.seq, at });
    const payload = {
      method: 'append',
      requestDigest: options.requestDigest,
      proposal: options.proposal,
      revision: options.revision,
      effects: options.effects ?? [],
      result: null,
    };
    // The projection must see the added tasks before the view is taken.
    for (const task of options.proposal.add) {
      if (!projected.tasks.has(task.taskId)) {
        projected.tasks.set(task.taskId, createNode(task, deps.actorId, options.revision));
        projected.order.push(task.taskId);
      }
    }
    projected.revision = options.revision;
    const result = viewOf(projected);
    payload.result = result;
    const event = await journal.append({
      runId: state.runId,
      eventType: 'run.appended',
      actorId: deps.actorId,
      at,
      commandId: options.commandId,
      payload,
    });
    applyEvent(state, event, payload);
    return result;
  }

  async function commitReceipt(state, attempt, receipt) {
    const at = ctx.nowIso();
    const event = await journal.recordReceipt(attempt, receipt, { actorId: deps.actorId, at });
    applyEvent(state, event, receipt);
    return event;
  }

  async function commitReconciliation(state, attempt, receipt) {
    const at = ctx.nowIso();
    const event = await journal.recordReconciliation(attempt, receipt, { actorId: deps.actorId, at });
    applyEvent(state, event, receipt);
    return event;
  }

  async function commitReview(state, review) {
    const at = ctx.nowIso();
    const event = await journal.recordReview(review, { actorId: deps.actorId, at });
    applyEvent(state, event, review);
    return event;
  }

  async function commitDecision(state, decision) {
    const at = ctx.nowIso();
    const event = await journal.recordDecision(decision, { actorId: deps.actorId, at });
    applyEvent(state, event, decision);
    return event;
  }

  async function commitIntent(state, intent) {
    const at = ctx.nowIso();
    const event = await journal.recordIntent(intent, { runId: state.runId, actorId: deps.actorId, at });
    applyEvent(state, event, intent);
    return event;
  }

  async function commitProof(state, proof) {
    const at = ctx.nowIso();
    const event = await journal.recordCommitProof(proof, { runId: state.runId, actorId: deps.actorId, at });
    applyEvent(state, event, proof);
    return event;
  }

  ctx.commitCommand = commitCommand;
  ctx.commitEffect = commitEffect;
  ctx.commitOpened = commitOpened;
  ctx.commitAppended = commitAppended;
  ctx.commitReceipt = commitReceipt;
  ctx.commitReconciliation = commitReconciliation;
  ctx.commitReview = commitReview;
  ctx.commitDecision = commitDecision;
  ctx.commitIntent = commitIntent;
  ctx.commitProof = commitProof;

  ctx.setCatalog = (snapshot) => {
    if (ctx.anyActiveTask()) {
      fail(CODES.catalogBusy, 'a provider snapshot cannot be replaced while a task is running, stopping or reconciling');
    }
    if (snapshot === null || typeof snapshot !== 'object' || snapshot.catalog === null || typeof snapshot.catalog !== 'object') {
      fail(CODES.optionsInvalid, 'setCatalog expects { catalog }');
    }
    const next = assemble(snapshot.catalog);
    if (next.statusType === 'Rejected') {
      throw new RuntimeError(next.diagnostics[0].code, `the new catalog cannot be assembled: ${next.diagnostics[0].message}`, {
        diagnostics: next.diagnostics,
      });
    }
    deps.catalog = next.value;
    deps.catalogDigest = canonicalDigest(next.value);
    deps.contracts = next.value.contracts;
    deps.operators = indexOperators(next.value.contracts);
    deps.allowedProviders = snapshot.allowedProviders ?? next.value.providers;
    if (snapshot.probes !== undefined) deps.probes = snapshot.probes;
    return { catalogDigest: deps.catalogDigest, providers: deps.allowedProviders.length };
  };
  ctx.describe = () => ({
    actorId: deps.actorId,
    policy: deps.policy.digest,
    catalog: deps.catalogDigest,
    providers: deps.allowedProviders.length,
    runs: [...ctx.runs.keys()].sort(),
  });

  return ctx;
}
