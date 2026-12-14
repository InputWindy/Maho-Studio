// Frozen identifiers and closed enum sets for studio.operator/1.0.
// This module is pure data: no I/O, no environment access.

export const PROTOCOL_V1 = 'studio.operator/1.0';
export const JSONRPC_VERSION = '2.0';

export const SHAPE_TYPES = Object.freeze([
  'Text', 'Boolean', 'Integer', 'Number', 'Enum', 'List', 'Record',
]);
export const STORAGE_TYPES = Object.freeze(['Inline', 'Artifact']);
export const EFFECT_TYPES = Object.freeze(['Compute', 'Observe', 'Publish']);
export const COMMIT_TYPES = Object.freeze(['None', 'Conditional']);
export const REPEATABILITY_TYPES = Object.freeze(['Deterministic', 'Variable']);
export const SEVERITY_TYPES = Object.freeze(['Info', 'Warning', 'Error']);
export const AVAILABILITY_TYPES = Object.freeze(['Ready', 'Unavailable', 'Unknown']);
export const RESOLUTION_STATUS_TYPES = Object.freeze(['Bound', 'Choice', 'Missing']);
export const SOURCE_TYPES = Object.freeze(['Value', 'Output']);
export const VERDICT_TYPES = Object.freeze(['Approve', 'Reject', 'MoreEvidence']);
export const OUTCOME_STATUS_TYPES = Object.freeze([
  'Produced', 'Applied', 'Suspended', 'Failed', 'Cancelled',
]);
export const RECONCILIATION_STATUS_TYPES = Object.freeze([
  'Applied', 'NotApplied', 'Unknown',
]);
export const TASK_STATES = Object.freeze([
  'Pending', 'Ready', 'Running', 'Stopping', 'Suspended', 'Reconciling',
  'Succeeded', 'Failed', 'Blocked', 'Cancelled', 'Superseded',
]);
export const RUN_STATUS_TYPES = Object.freeze(['Open', 'Stopping', 'Closed']);
export const RESULT_STATUS_TYPES = Object.freeze(['Ok', 'Rejected']);
export const RECEIPT_RESOLUTION_TYPES = Object.freeze(['Executed', 'Reused', 'Reconciled']);
export const RECEIPT_DISPOSITION_TYPES = Object.freeze([
  'Accepted', 'Rejected', 'Interrupted', 'Unconfirmed',
]);

export const JSONRPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  INCOMPATIBLE_PROTOCOL: -32001,
});

// Repository-relative lock paths, in protocol-lock order.
export const PROTOCOL_LOCK_PATH = 'sdk/protocol-lock.json';
export const PROTOCOL_LOCK_PATHS = Object.freeze([
  'docs/CORE_PROTOCOL.md',
  'docs/RUN_SEMANTICS.md',
  'sdk/PROTOCOL.md',
  'sdk/v1.d.ts',
  'src/core/protocol-v1.d.ts',
  'src/runtime/host-v1.d.ts',
]);

export const ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SEMVER_REGEX = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const DIGEST_REGEX = /^sha256:[0-9a-f]{64}$/;
export const UTC_MS_TIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const MAX_UINT = Number.MAX_SAFE_INTEGER;
