// Coordination core surface.
//
// This is the host-internal layer described in CORE_PROTOCOL.md section 2. It is
// deliberately absent from package.json exports and from the plugin SDK: an
// executor never receives the means to mint a lease, a fence or a revision.

export { createCoordination } from './coordination.mjs';
export { planSegmentedPublish } from './segmented_publish.mjs';
export * from './support.mjs';
export * from './guards.mjs';
export {
  AUTHORITY_SCHEMA,
  COMPENSATION_TYPES,
  INTEGRITY_TYPES,
  INTENT_STATE_TYPES,
  ISOLATION_SCHEMA,
  LOSS_REASON_TYPES,
  SEAL_SCHEMA,
  SEGMENT_PROOF_TYPES,
  SEGMENT_ROLLBACK_TYPES,
  TERMINAL_INTENT_STATES,
  WORKSPACE_LAYOUT,
} from './ports.mjs';
