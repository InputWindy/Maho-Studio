// The eleven task states and the transitions RUN_SEMANTICS.md section 2 allows.
//
// The table is data, not code: the scheduler asks `canTransition` before it
// emits any state change, so an illegal move is caught here instead of being
// written to the journal and repaired later. Terminal states have no outgoing
// edge at all: further work must add a node and reference the old evidence.

import { TASK_STATES } from '../core/constants.mjs';

export { TASK_STATES };

export const TERMINAL_TASK_STATES = Object.freeze([
  'Succeeded',
  'Failed',
  'Blocked',
  'Cancelled',
  'Superseded',
]);

// Active means "holds or may hold a work process": these states block a close
// and forbid hot replacement of a provider snapshot.
export const ACTIVE_TASK_STATES = Object.freeze(['Running', 'Stopping', 'Reconciling']);

export const RUN_STATUS_TYPES = Object.freeze(['Open', 'Stopping', 'Closed']);

// Stop reasons are recorded before the attempt is asked to stop, so the final
// task state follows the durable reason rather than the arrival order of the
// plugin's answer.
export const STOP_REASON_TYPES = Object.freeze([
  'HostCancel',
  'HostSuspend',
  'AuthorizationRevoked',
  'Timeout',
  'RunCancel',
]);

const TRANSITIONS = Object.freeze({
  Pending: Object.freeze(['Ready', 'Suspended', 'Blocked', 'Cancelled', 'Superseded']),
  Ready: Object.freeze(['Running', 'Suspended', 'Cancelled', 'Superseded']),
  Running: Object.freeze(['Succeeded', 'Failed', 'Suspended', 'Stopping', 'Reconciling']),
  Stopping: Object.freeze(['Cancelled', 'Suspended', 'Failed', 'Reconciling']),
  Suspended: Object.freeze(['Pending', 'Cancelled', 'Superseded']),
  Reconciling: Object.freeze(['Succeeded', 'Failed', 'Cancelled', 'Suspended']),
  Succeeded: Object.freeze([]),
  Failed: Object.freeze([]),
  Blocked: Object.freeze([]),
  Cancelled: Object.freeze([]),
  Superseded: Object.freeze([]),
});

export function isKnownState(state) {
  return typeof state === 'string' && TASK_STATES.includes(state);
}

export function isTerminal(state) {
  return TERMINAL_TASK_STATES.includes(state);
}

export function isActive(state) {
  return ACTIVE_TASK_STATES.includes(state);
}

export function nextStatesOf(state) {
  return TRANSITIONS[state] ?? Object.freeze([]);
}

export function canTransition(from, to) {
  if (!isKnownState(from) || !isKnownState(to)) return false;
  return nextStatesOf(from).includes(to);
}

// A run is closed either explicitly or after a whole-run cancellation has
// converged; nothing else may move it.
export function canTransitionRun(from, to) {
  if (!RUN_STATUS_TYPES.includes(from) || !RUN_STATUS_TYPES.includes(to)) return false;
  if (from === to) return false;
  if (from === 'Open') return to === 'Stopping' || to === 'Closed';
  if (from === 'Stopping') return to === 'Closed';
  return false;
}
