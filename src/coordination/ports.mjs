// Port contracts shared by the coordination core and the host authority
// implementation.
//
// The coordination core is pure policy: it never touches a filesystem and never
// reads a clock of its own. The host supplies two ports:
//
//   authority  A persistent resource authority owning the authoritative
//              revision, the strictly increasing fence, the exclusive lease and
//              every intent record for one resourceId. See
//              host/authority/resource_authority.mjs.
//
//   isolation  An isolated per-attempt write set that can seal a candidate and
//              re-verify a stored seal against the bytes currently on disk. See
//              host/authority/workspace_isolation.mjs.
//
// Both ports exchange Result values in the studio.operator/1.0 shape. Every
// seal reachable from the authority is a plain record, never a live handle, so
// a restarted host can re-verify it from durable state alone.

// Layout and record schemas. These identifiers are data, not wire fields.
export const ISOLATION_SCHEMA = 'maho.isolation/1';
export const SEAL_SCHEMA = 'maho.candidate-seal/1';
export const AUTHORITY_SCHEMA = 'maho.authority/1';

// Logical directory names inside one attempt workspace.
export const WORKSPACE_LAYOUT = Object.freeze({
  work: 'work',
  baseline: 'baseline',
  meta: 'meta',
});

// Intent lifecycle. Prepared -> DispatchedUnknown -> Applied | NotApplied.
// NotApplied is also reachable from Prepared only when the host can prove the
// request was never handed to a sender.
export const INTENT_STATE_TYPES = Object.freeze([
  'Prepared',
  'DispatchedUnknown',
  'Applied',
  'NotApplied',
]);
export const TERMINAL_INTENT_STATES = Object.freeze(['Applied', 'NotApplied']);

// Why a dispatched write lost its answer. The task moves to Reconciling; the
// resource stays isolated and no second request may be sent.
export const LOSS_REASON_TYPES = Object.freeze([
  'ConnectionLost',
  'ProcessCrash',
  'ResponseTimeout',
  'Unknown',
]);

// Applied carries two distinct outcomes: the commit happened and the output is
// intact, or the commit happened and the output cannot be rebuilt.
export const INTEGRITY_TYPES = Object.freeze(['Complete', 'OutputDamaged']);

// A segmented publish never claims cross-tool atomicity. Each step either has a
// conditional revert boundary of its own or needs a human takeover.
export const COMPENSATION_TYPES = Object.freeze(['ConditionalRevert', 'ManualTakeover']);
export const SEGMENT_PROOF_TYPES = Object.freeze(['CommitProof']);
export const SEGMENT_ROLLBACK_TYPES = Object.freeze(['PerStepOnly']);
