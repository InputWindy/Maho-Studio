// Stable diagnostic codes for the run scheduler.
//
// Every value is a protocol Id: hosts, the evidence trail and the work-order
// suites match these codes literally, so renaming one is a contract change. The
// prefix keeps them disjoint from the registry (resolution.*) and evidence
// (evidence.*) vocabularies that the same run also produces.

function runtimeCode(reason) {
  return `runtime.${reason}`;
}

export const CODES = Object.freeze({
  // Closed-object and field primitives shared by every control-plane value.
  object: runtimeCode('object'),
  unknownField: runtimeCode('unknown-field'),
  missingField: runtimeCode('missing-field'),
  nullField: runtimeCode('null-field'),
  accessor: runtimeCode('accessor'),
  symbolField: runtimeCode('symbol-field'),
  array: runtimeCode('array'),
  string: runtimeCode('string'),
  id: runtimeCode('id'),
  digest: runtimeCode('digest'),
  uint: runtimeCode('uint'),
  set: runtimeCode('set'),
  time: runtimeCode('time'),
  boolean: runtimeCode('boolean'),

  // Run identity, commands and persistence.
  runNotFound: runtimeCode('run-not-found'),
  runExists: runtimeCode('run-exists'),
  closed: runtimeCode('closed'),
  commandConflict: runtimeCode('command-conflict'),
  seqConflict: runtimeCode('seq-conflict'),
  revisionConflict: runtimeCode('revision-conflict'),
  policyUnknown: runtimeCode('policy-unknown'),
  policyInvalid: runtimeCode('policy-invalid'),
  optionsInvalid: runtimeCode('options-invalid'),
  persistence: runtimeCode('persistence'),
  internal: runtimeCode('internal'),
  commandInvalid: runtimeCode('command-invalid'),

  // Planning and graph revisions.
  planInvalid: runtimeCode('plan-invalid'),
  graphCycle: runtimeCode('graph-cycle'),
  gateCycle: runtimeCode('gate-cycle'),
  gateUnknown: runtimeCode('gate-unknown'),
  gateSourceUnknown: runtimeCode('gate-source-unknown'),
  taskNotFound: runtimeCode('task-not-found'),
  taskExists: runtimeCode('task-exists'),
  budgetInvalid: runtimeCode('budget-invalid'),
  budgetExhausted: runtimeCode('budget-exhausted'),

  // Append and rework.
  supersedeUnknown: runtimeCode('supersede-unknown'),
  supersedeRunning: runtimeCode('supersede-running'),
  supersedeTerminal: runtimeCode('supersede-terminal'),
  supersedeConsumer: runtimeCode('supersede-consumer'),
  supersedeEvidence: runtimeCode('supersede-evidence'),

  // Task and run state.
  invalidTransition: runtimeCode('invalid-transition'),
  taskTerminal: runtimeCode('task-terminal'),
  runNotOpen: runtimeCode('run-not-open'),
  closeBlocked: runtimeCode('close-blocked'),
  dependencyFailed: runtimeCode('dependency-failed'),
  inputUnavailable: runtimeCode('input-unavailable'),
  inputRevisionStale: runtimeCode('input-revision-stale'),

  // Authorization.
  grantUnknown: runtimeCode('grant-unknown'),
  grantSubject: runtimeCode('grant-subject'),
  grantScope: runtimeCode('grant-scope'),
  grantExpired: runtimeCode('grant-expired'),
  grantRevoked: runtimeCode('grant-revoked'),
  grantConsumed: runtimeCode('grant-consumed'),
  grantPermission: runtimeCode('grant-permission'),
  providerUnavailable: runtimeCode('provider-unavailable'),
  providerChoice: runtimeCode('provider-choice'),
  providerMismatch: runtimeCode('provider-mismatch'),
  gateUnsatisfied: runtimeCode('gate-unsatisfied'),
  reviewMissing: runtimeCode('review-missing'),
  reviewSourcePending: runtimeCode('review-source-pending'),
  decisionSubject: runtimeCode('decision-subject'),
  decisionPolicy: runtimeCode('decision-policy'),
  decisionReplacement: runtimeCode('decision-replacement'),
  decisionSelfReview: runtimeCode('decision-self-review'),

  // Resume, checkpoints and gaps.
  checkpointMissing: runtimeCode('checkpoint-missing'),
  checkpointIncompatible: runtimeCode('checkpoint-incompatible'),
  checkpointType: runtimeCode('checkpoint-type'),
  environmentDrift: runtimeCode('environment-drift'),
  gapNotCleared: runtimeCode('gap-not-cleared'),

  // Execution.
  executorMissing: runtimeCode('executor-missing'),
  outcomeInvalid: runtimeCode('outcome-invalid'),
  outputInvalid: runtimeCode('output-invalid'),
  publisherMissing: runtimeCode('publisher-unavailable'),
  publishUncertain: runtimeCode('publish-uncertain'),
  reconciliationUnknown: runtimeCode('reconciliation-unknown'),
  reconciliationApplied: runtimeCode('reconciliation-applied'),
  reconciliationNotApplied: runtimeCode('reconciliation-not-applied'),
  lateResult: runtimeCode('late-result'),
  attemptInterrupted: runtimeCode('attempt-interrupted'),
  attemptTimeout: runtimeCode('attempt-timeout'),
  attemptFailed: runtimeCode('attempt-failed'),
  attemptCancelled: runtimeCode('attempt-cancelled'),
  retriesExhausted: runtimeCode('retries-exhausted'),
  catalogBusy: runtimeCode('catalog-busy'),
  proposalPending: runtimeCode('proposal-pending'),
});

// Why a node stopped without an attempt result. Every value is persisted on the
// node, so a restarted host can tell a missing capability from a missing
// decision, an exhausted budget or an interrupted attempt.
export const GAP_TYPE_TYPES = Object.freeze([
  'CapabilityMissing',
  'ProviderChoice',
  'VerificationRequired',
  'VerificationRejected',
  'BudgetExhausted',
  'AuthorizationMissing',
  'AuthorizationRevoked',
  'RetryableFailure',
  'CheckpointIncompatible',
  'PublisherUnavailable',
  'AttemptInterrupted',
  'InputUnavailable',
]);

// The machine-checkable condition `resume` re-tests before it wakes a node.
export const RESUME_CONDITION_TYPES = Object.freeze([
  'CapabilityAvailable',
  'ProviderSelected',
  'GateApproved',
  'BudgetAvailable',
  'AuthorizationBound',
  'AttemptsRemaining',
  'FreshAttempt',
  'PublisherAvailable',
  'InterruptionReviewed',
]);
