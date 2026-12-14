// Host inference surface.
//
// Three pieces, one direction of control:
//
//   localTransport     sends one host-owned payload to one verified loopback
//                      endpoint and returns the raw candidate with its usage and
//                      version receipt; remote endpoints never get a socket;
//   contextAssembler   turns a C04 capability snapshot into the exact context a
//                      model may see, or refuses with ContextBudgetExceeded;
//   planValidator      checks the candidate against that sent context (stage
//                      one) and against the live authority afterwards (stage
//                      two), then queues it for host review - never executes.
//
// Nothing in this layer writes files, starts a process, runs a tool or talks to
// a remote host. A candidate that passes both stages waits in
// `PendingReviewQueue` with `statusType: "PendingHostReview"` and
// `toolExecutionCount: 0`; dispatch and the authority check that goes with it
// remain with the host.

export {
  LOCAL_TRANSPORT_CODES,
  LOOPBACK_HOSTS,
  RESPONSE_RECEIPT_SCHEMA,
  SERVICE_BINDING_SCHEMA,
  SERVICE_BINDING_TYPES,
  USAGE_TYPES,
  createLocalTransport,
  createServiceBinding,
} from './local_transport.mjs';

export {
  CONTEXT_ASSEMBLY_CODES,
  CONTEXT_SCHEMA,
  REFERENCE_AUTHORITY_TYPES,
  assembleContext,
  inspectCapabilitySnapshot,
  sentContextDigestOf,
} from './context_assembler.mjs';

export {
  PENDING_REVIEW_SCHEMA,
  PENDING_REVIEW_STATUS_TYPES,
  PLAN_VALIDATION_CODES,
  TOOL_EXECUTION_COUNT,
  VALIDATION_STAGE_TYPES,
  checkSentContext,
  createPendingReviewQueue,
  createPlanValidator,
  normalizeAuthorization,
  recheckLiveAuthority,
  unknownUsageRecord,
} from './plan_validator.mjs';

export { InferenceError } from './support.mjs';
