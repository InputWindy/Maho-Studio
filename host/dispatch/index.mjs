// Host dispatch surface.
//
// Three pieces, one direction of control:
//
//   selector     chooses a provider among the registry's eligible candidates
//                under an explicit policy, and explains the choice;
//   policyGate   decides whether that provider may touch this task's assets,
//                write set, tools and permissions at all;
//   dispatcher   admits the attempt against the device quota, runs it through the
//                injected executor, and closes the lease and the cost record.
//
// The C07 Runtime is the caller above this layer (it schedules the graph); the
// C09 WorkerHost is the executor below it. Both connections are adapters here,
// never copies of their logic.

export {
  DISPATCH_CODES,
  DISPATCH_STATE_TYPES,
  PARKED_DISPATCH_STATE_TYPES,
  TERMINAL_DISPATCH_STATE_TYPES,
  createDispatcher,
  createRuntimeDispatchExecutor,
  createWorkerHostExecutor,
} from './dispatcher.mjs';

export {
  CODE_REVIEW_APPROVAL_SCHEMA,
  CODE_REVIEW_STATE_TYPES,
  DATA_EGRESS_TYPES,
  PERMISSION_TYPES,
  POLICY_CODES,
  POLICY_DENIAL_TYPES,
  PROVIDER_EGRESS_TYPES,
  TOOL_BINDING_STATUS_TYPES,
  createPolicyGate,
} from './policy_gate.mjs';

export {
  SELECTION_CODES,
  SELECTION_PENDING_REASON_TYPES,
  SELECTION_POLICY_TYPES,
  createSelector,
  selectProvider,
} from './selector.mjs';
