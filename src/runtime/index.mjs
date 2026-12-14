// Host runtime: the scheduler and its control surface.
//
// `createRuntime(options)` returns the frozen Runtime interface from
// src/runtime/host-v1.d.ts (open, append, bind, revoke, review, decide, suspend,
// resume, cancel, close, inspect) plus the driver the host uses to make progress
// (dispatchReady, step, runUntilQuiescent) and the recovery entry points
// (recoverRun, recoverFromStore).
//
// The host owns everything the runtime must not invent: the catalog snapshot,
// the authorization allow-list, the policy declaration, the clock, the executor
// lookup, the workspace layout and the publish coordination port. The runtime
// owns the run state machine and the journal transactions that change it.

import { createCommands } from './commands.mjs';
import { createContext } from './context.mjs';
import { createJournalPort } from './journal.mjs';
import { createRecovery } from './recovery.mjs';
import { createScheduler } from './scheduler.mjs';

export function createRuntime(options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createRuntime needs an options object');
  }
  const journal = options.journal ?? createJournalPort(options.evidence);
  const ctx = createContext({ ...options, journal });
  const commands = createCommands(ctx);
  const scheduler = createScheduler(ctx);
  const recovery = createRecovery(ctx);

  ctx.setRecover(recovery.recoverRun);
  ctx.signalStop = scheduler.signalStop;
  ctx.converge = scheduler.converge;

  // A run that was opened by another process is replayed on first use, so a
  // restarted host can inspect and resume it without a special call.
  return Object.freeze({
    // ---- Runtime interface (host-v1) ----
    open: commands.open,
    append: commands.append,
    bind: commands.bind,
    revoke: commands.revoke,
    review: commands.review,
    decide: commands.decide,
    suspend: commands.suspend,
    resume: commands.resume,
    cancel: commands.cancel,
    close: commands.close,
    inspect: commands.inspect,

    // ---- driver ----
    dispatchReady: scheduler.dispatchReady,
    step: scheduler.step,
    runUntilQuiescent: scheduler.runUntilQuiescent,
    reconcilePending: scheduler.reconcilePending,
    recoverRun: recovery.recoverRun,
    recoverFromStore: recovery.recoverFromStore,

    // ---- host-only views ----
    setCatalog: ctx.setCatalog,
    grantRequest: commands.grantRequest,
    inspectGap: commands.inspectGap,
    pendingProposals: commands.pendingProposals,
    describe: ctx.describe,

    // ---- assembly escape hatch ----
    context: ctx,
  });
}

export { createJournalPort } from './journal.mjs';
export { RuntimeError } from './errors.mjs';
export { CODES, GAP_TYPE_TYPES, RESUME_CONDITION_TYPES } from './codes.mjs';
export {
  ACTIVE_TASK_STATES,
  RUN_STATUS_TYPES,
  STOP_REASON_TYPES,
  TASK_STATES,
  TERMINAL_TASK_STATES,
  canTransition,
  canTransitionRun,
  isActive,
  isTerminal,
} from './states.mjs';
export { CHECKPOINT_MISMATCH_TYPES, compareCheckpoint, describeCheckpoint } from './checkpoint.mjs';
export { buildGap, gapMaterial } from './gaps.mjs';
export { normalizePolicy, declarePolicy } from './policy.mjs';
