// Message level validation for studio.operator/1.0 over the standard streams.
//
// Two different severities are used on purpose:
//
//   * a request whose params do not match the frozen declaration is answered with
//     -32602 and the connection stays usable, because the caller can correct it;
//   * a result or notification that does not match the declaration means the peer
//     is not speaking the protocol at all, so it is classified as ProtocolCorrupted
//     and the connection is isolated.
//
// Validation stops at the structural boundary. Value semantics need the assembled
// ContractSet and belong to the host's Core.validate step; this module only proves
// that every object has the declared members, that identifiers, digests, times and
// unsigned counts have the frozen shape, and that a workspace path is legal.

import {
  isSafeUInt,
  isValidDigest,
  isValidId,
  isValidUtcTime,
  isValidSet,
} from '../../src/core/validators.mjs';
import { JSONRPC_ERRORS, TransportError } from './errors.mjs';
import { isPlainObject } from './framing.mjs';
import { assertRelativePath, stagingDirectoryOf } from './paths.mjs';

export const RPC_METHODS = Object.freeze({
  hello: 'hello',
  probe: 'probe',
  execute: 'execute',
  suspend: 'suspend',
  cancel: 'cancel',
  reconcile: 'reconcile',
  progress: 'progress',
});

export const HOST_REQUEST_METHODS = Object.freeze(['hello', 'probe', 'execute', 'suspend', 'cancel', 'reconcile']);
export const PLUGIN_NOTIFICATION_METHODS = Object.freeze(['progress']);
export const EFFECT_TYPES = Object.freeze(['Compute', 'Observe', 'Publish']);
export const AVAILABILITY_TYPES = Object.freeze(['Ready', 'Unavailable', 'Unknown']);
export const OUTCOME_STATUS_TYPES = Object.freeze(['Produced', 'Applied', 'Suspended', 'Failed', 'Cancelled']);
export const RECONCILIATION_STATUS_TYPES = Object.freeze(['Applied', 'NotApplied', 'Unknown']);
export const SEVERITY_TYPES = Object.freeze(['Info', 'Warning', 'Error']);
export const STORAGE_TYPES = Object.freeze(['Inline', 'Artifact']);

const hasOwn = Object.prototype.hasOwnProperty;

function invalidParams(message) {
  return new TransportError(JSONRPC_ERRORS.INVALID_PARAMS, 'InvalidParams', message, { fatal: false });
}

function corrupted(message) {
  return new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'ProtocolCorrupted', message);
}

function assert(condition, message, factory = invalidParams) {
  if (!condition) throw factory(message);
}

export function exactFields(value, allowed, required, label, factory = invalidParams) {
  assert(isPlainObject(value), `${label} must be an object`, factory);
  for (const key of Object.keys(value)) {
    assert(allowed.includes(key), `${label} carries the unknown member "${key}"`, factory);
  }
  for (const key of required) {
    assert(hasOwn.call(value, key), `${label} is missing "${key}"`, factory);
  }
  return value;
}

function assertId(value, label, factory) {
  assert(isValidId(value), `${label} must be an ASCII identifier`, factory);
}

function assertDigest(value, label, factory) {
  assert(isValidDigest(value), `${label} must be "sha256:" followed by 64 lowercase hex digits`, factory);
}

function assertUInt(value, label, factory) {
  assert(isSafeUInt(value), `${label} must be a non-negative safe integer`, factory);
}

function assertTime(value, label, factory) {
  assert(isValidUtcTime(value), `${label} must be a UTC millisecond timestamp`, factory);
}

function assertArray(value, label, factory) {
  assert(Array.isArray(value), `${label} must be an array`, factory);
}

function assertString(value, label, factory, { allowEmpty = false } = {}) {
  assert(typeof value === 'string', `${label} must be a string`, factory);
  if (!allowEmpty) assert(value.length > 0, `${label} must not be empty`, factory);
}

function assertSetOfIds(value, label, factory) {
  assertArray(value, label, factory);
  assert(isValidSet(value), `${label} must be an ASCII ascending set without duplicates`, factory);
}

export function assertRef(value, label, factory = invalidParams) {
  exactFields(value, ['id', 'version', 'digest'], ['id', 'version', 'digest'], label, factory);
  assertId(value.id, `${label}.id`, factory);
  assertString(value.version, `${label}.version`, factory);
  assertDigest(value.digest, `${label}.digest`, factory);
  return value;
}

export function assertArtifactRef(value, label, factory = invalidParams) {
  exactFields(value, ['content', 'bytes', 'dependencies'], ['content', 'bytes', 'dependencies'], label, factory);
  assertDigest(value.content, `${label}.content`, factory);
  assertUInt(value.bytes, `${label}.bytes`, factory);
  assertSetOfIds(value.dependencies, `${label}.dependencies`, factory);
  return value;
}

export function assertDiagnostic(value, label, factory = invalidParams) {
  exactFields(
    value,
    ['code', 'severityType', 'message', 'port', 'resourceId', 'evidence'],
    ['code', 'severityType', 'message'],
    label,
    factory,
  );
  assertId(value.code, `${label}.code`, factory);
  assert(SEVERITY_TYPES.includes(value.severityType), `${label}.severityType is not a frozen severity`, factory);
  assertString(value.message, `${label}.message`, factory);
  if (hasOwn.call(value, 'port')) assertId(value.port, `${label}.port`, factory);
  if (hasOwn.call(value, 'resourceId')) assertId(value.resourceId, `${label}.resourceId`, factory);
  if (hasOwn.call(value, 'evidence')) {
    assertArray(value.evidence, `${label}.evidence`, factory);
    value.evidence.forEach((entry, index) => assertArtifactRef(entry, `${label}.evidence[${index}]`, factory));
  }
  return value;
}

export function assertDiagnostics(value, label, factory = invalidParams) {
  assertArray(value, label, factory);
  value.forEach((entry, index) => assertDiagnostic(entry, `${label}[${index}]`, factory));
  return value;
}

// A Value is validated structurally: the type reference, the storage selector and
// the matching payload. Domain semantics need the ContractSet.
function assertValueShape(value, label, factory) {
  assert(isPlainObject(value), `${label} must be a Value object`, factory);
  assert(hasOwn.call(value, 'type'), `${label} is missing "type"`, factory);
  assertRef(value.type, `${label}.type`, factory);
  assert(STORAGE_TYPES.includes(value.storageType), `${label}.storageType is not a frozen storage type`, factory);
  if (value.storageType === 'Artifact') {
    assert(hasOwn.call(value, 'artifact'), `${label} is missing "artifact"`, factory);
    assertArtifactRef(value.artifact, `${label}.artifact`, factory);
    assert(!hasOwn.call(value, 'value'), `${label} may not carry "value" when the storage type is Artifact`, factory);
    return;
  }
  assert(hasOwn.call(value, 'value'), `${label} is missing "value"`, factory);
  assert(!hasOwn.call(value, 'artifact'), `${label} may not carry "artifact" when the storage type is Inline`, factory);
}

function assertValueDictionary(value, label, factory) {
  assert(isPlainObject(value), `${label} must be an object`, factory);
  for (const key of Object.keys(value)) {
    assertId(key, `${label} key "${key}"`, factory);
    assertValueShape(value[key], `${label}.${key}`, factory);
  }
  return value;
}

function assertProvider(value, label, factory = invalidParams) {
  exactFields(value, ['manifest', 'packageDigest', 'offerId', 'environment'], ['manifest', 'packageDigest', 'offerId', 'environment'], label, factory);
  assertDigest(value.manifest, `${label}.manifest`, factory);
  assertDigest(value.packageDigest, `${label}.packageDigest`, factory);
  assertId(value.offerId, `${label}.offerId`, factory);
  assertDigest(value.environment, `${label}.environment`, factory);
  return value;
}

function assertAttemptRef(value, label, factory) {
  exactFields(value, ['runId', 'taskId', 'attemptId', 'planRevision'], ['runId', 'taskId', 'attemptId', 'planRevision'], label, factory);
  assertId(value.runId, `${label}.runId`, factory);
  assertId(value.taskId, `${label}.taskId`, factory);
  assertId(value.attemptId, `${label}.attemptId`, factory);
  assertUInt(value.planRevision, `${label}.planRevision`, factory);
}

function assertTarget(value, label, factory) {
  exactFields(value, ['resourceId', 'expectedRevision'], ['resourceId', 'expectedRevision'], label, factory);
  assertId(value.resourceId, `${label}.resourceId`, factory);
  if (value.expectedRevision !== null) assertId(value.expectedRevision, `${label}.expectedRevision`, factory);
}

function assertIntent(value, label, factory) {
  exactFields(value, ['operationId', 'attemptId', 'target', 'request', 'provider'], ['operationId', 'attemptId', 'target', 'request', 'provider'], label, factory);
  assertId(value.operationId, `${label}.operationId`, factory);
  assertId(value.attemptId, `${label}.attemptId`, factory);
  assertTarget(value.target, `${label}.target`, factory);
  assertDigest(value.request, `${label}.request`, factory);
  assertProvider(value.provider, `${label}.provider`, factory);
}

function assertLease(value, label, factory) {
  exactFields(value, ['resourceId', 'attemptId', 'fence', 'expiresAt'], ['resourceId', 'attemptId', 'fence', 'expiresAt'], label, factory);
  assertId(value.resourceId, `${label}.resourceId`, factory);
  assertId(value.attemptId, `${label}.attemptId`, factory);
  assertUInt(value.fence, `${label}.fence`, factory);
  assertTime(value.expiresAt, `${label}.expiresAt`, factory);
}

function assertContext(value, label, factory, extra = []) {
  exactFields(
    value,
    ['attempt', 'provider', 'operator', 'inputs', 'grantId', 'deadline', 'checkpoint', 'limits', ...extra],
    ['attempt', 'provider', 'operator', 'inputs', 'grantId', 'deadline', 'limits', ...extra],
    label,
    factory,
  );
  assertAttemptRef(value.attempt, `${label}.attempt`, factory);
  assertProvider(value.provider, `${label}.provider`, factory);
  assertRef(value.operator, `${label}.operator`, factory);
  assertValueDictionary(value.inputs, `${label}.inputs`, factory);
  assertId(value.grantId, `${label}.grantId`, factory);
  assertTime(value.deadline, `${label}.deadline`, factory);
  if (hasOwn.call(value, 'checkpoint')) assertValueShape(value.checkpoint, `${label}.checkpoint`, factory);
  assert(isPlainObject(value.limits), `${label}.limits must be an object`, factory);
  for (const key of Object.keys(value.limits)) {
    assertId(key, `${label}.limits key "${key}"`, factory);
    assertUInt(value.limits[key], `${label}.limits.${key}`, factory);
  }
}

function assertInvocation(value, label, factory) {
  assert(isPlainObject(value), `${label} must be an object`, factory);
  assert(EFFECT_TYPES.includes(value.effectType), `${label}.effectType is not a frozen effect`, factory);
  const extra = value.effectType === 'Compute' ? [] : value.effectType === 'Observe' ? ['reads'] : ['reads', 'intent', 'lease'];
  assertContext(value, label, factory, ['effectType', ...extra]);
  if (value.effectType !== 'Compute') assertSetOfIds(value.reads, `${label}.reads`, factory);
  if (value.effectType === 'Publish') {
    assertIntent(value.intent, `${label}.intent`, factory);
    assertLease(value.lease, `${label}.lease`, factory);
    assert(value.intent.attemptId === value.attempt.attemptId, `${label}.intent does not belong to this attempt`, factory);
    assert(value.lease.attemptId === value.attempt.attemptId, `${label}.lease does not belong to this attempt`, factory);
  }
}

export function assertWorkspace(value, label, factory = invalidParams) {
  exactFields(value, ['attemptId', 'inputs', 'staging'], ['attemptId', 'inputs', 'staging'], label, factory);
  assertId(value.attemptId, `${label}.attemptId`, factory);
  assertArray(value.inputs, `${label}.inputs`, factory);
  const seenPaths = new Set();
  const seenContent = new Set();
  value.inputs.forEach((mount, index) => {
    exactFields(mount, ['content', 'relativePath'], ['content', 'relativePath'], `${label}.inputs[${index}]`, factory);
    assertDigest(mount.content, `${label}.inputs[${index}].content`, factory);
    assertString(mount.relativePath, `${label}.inputs[${index}].relativePath`, factory);
    try {
      assertRelativePath(mount.relativePath, `${label}.inputs[${index}].relativePath`);
    } catch (error) {
      throw factory(error.message);
    }
    assert(!seenPaths.has(mount.relativePath), `${label}.inputs repeats the mount path "${mount.relativePath}"`, factory);
    seenPaths.add(mount.relativePath);
    // Two mount paths may carry the same content, but the pairs must stay distinct.
    assert(
      !seenContent.has(`${mount.content}|${mount.relativePath}`),
      `${label}.inputs repeats the mount "${mount.relativePath}"`,
      factory,
    );
    seenContent.add(`${mount.content}|${mount.relativePath}`);
  });
  assertString(value.staging, `${label}.staging`, factory);
  try {
    stagingDirectoryOf(value);
  } catch (error) {
    throw factory(error.message);
  }
  return value;
}

export function assertExecuteRequest(value, label = 'executeRequest', factory = invalidParams) {
  exactFields(value, ['invocation', 'workspace'], ['invocation', 'workspace'], label, factory);
  assertInvocation(value.invocation, `${label}.invocation`, factory);
  assertWorkspace(value.workspace, `${label}.workspace`, factory);
  assert(
    value.workspace.attemptId === value.invocation.attempt.attemptId,
    `${label}.workspace.attemptId must equal invocation.attempt.attemptId`,
    factory,
  );
  return value;
}

export function assertReconcileRequest(value, label = 'reconcileRequest', factory = invalidParams) {
  exactFields(value, ['intent', 'workspace'], ['intent', 'workspace'], label, factory);
  assertIntent(value.intent, `${label}.intent`, factory);
  assertWorkspace(value.workspace, `${label}.workspace`, factory);
  assert(
    value.workspace.attemptId === value.intent.attemptId,
    `${label}.workspace.attemptId must equal intent.attemptId when reconciling`,
    factory,
  );
  return value;
}

// An Output is either the whole body of a Produced outcome (which also carries
// statusType and possibly artifacts) or a separate `output` member of an Applied
// outcome. extraAllowed lets the caller state which outer members are already
// accounted for.
function assertOutput(value, label, factory, extraAllowed = []) {
  exactFields(value, ['outputs', 'diagnostics', 'proposal', ...extraAllowed], ['outputs', 'diagnostics'], label, factory);
  assertValueDictionary(value.outputs, `${label}.outputs`, factory);
  assertDiagnostics(value.diagnostics, `${label}.diagnostics`, factory);
  if (hasOwn.call(value, 'proposal')) {
    const proposal = value.proposal;
    exactFields(
      proposal,
      ['runId', 'baseRevision', 'add', 'supersede', 'rationale', 'evidence'],
      ['runId', 'baseRevision', 'add', 'supersede', 'rationale', 'evidence'],
      `${label}.proposal`,
      factory,
    );
    assertId(proposal.runId, `${label}.proposal.runId`, factory);
    assertUInt(proposal.baseRevision, `${label}.proposal.baseRevision`, factory);
    assertString(proposal.rationale, `${label}.proposal.rationale`, factory);
    assertArray(proposal.add, `${label}.proposal.add`, factory);
    assertSetOfIds(proposal.supersede, `${label}.proposal.supersede`, factory);
    assertArray(proposal.evidence, `${label}.proposal.evidence`, factory);
    proposal.evidence.forEach((entry, index) => assertArtifactRef(entry, `${label}.proposal.evidence[${index}]`, factory));
  }
  return value;
}

function assertCommitProof(value, label, factory) {
  exactFields(value, ['operationId', 'request', 'revision', 'evidence'], ['operationId', 'request', 'revision', 'evidence'], label, factory);
  assertId(value.operationId, `${label}.operationId`, factory);
  assertDigest(value.request, `${label}.request`, factory);
  assertId(value.revision, `${label}.revision`, factory);
  assertArtifactRef(value.evidence, `${label}.evidence`, factory);
}

export function assertOutcome(value, label = 'outcome', factory = corrupted) {
  assert(isPlainObject(value), `${label} must be an outcome object`, factory);
  assert(OUTCOME_STATUS_TYPES.includes(value.statusType), `${label}.statusType is not a frozen outcome status`, factory);
  const allowed = ['statusType', 'artifacts'];
  const required = ['statusType'];
  if (value.statusType === 'Produced') {
    allowed.push('outputs', 'diagnostics', 'proposal');
    required.push('outputs', 'diagnostics');
  }
  if (value.statusType === 'Applied') {
    allowed.push('proof', 'output');
    required.push('proof');
  }
  if (value.statusType === 'Suspended') {
    allowed.push('checkpoint', 'diagnostics', 'gap');
    required.push('diagnostics');
  }
  if (value.statusType === 'Failed' || value.statusType === 'Cancelled') {
    allowed.push('diagnostics');
    required.push('diagnostics');
  }
  exactFields(value, allowed, required, label, factory);

  if (hasOwn.call(value, 'artifacts')) {
    assertArray(value.artifacts, `${label}.artifacts`, factory);
    value.artifacts.forEach((entry, index) => assertArtifactRef(entry, `${label}.artifacts[${index}]`, factory));
  }
  if (value.statusType === 'Produced') {
    assertOutput(value, label, factory, ['statusType', 'artifacts']);
    return value;
  }
  if (value.statusType === 'Applied') {
    assertCommitProof(value.proof, `${label}.proof`, factory);
    if (hasOwn.call(value, 'output')) assertOutput(value.output, `${label}.output`, factory);
    return value;
  }
  if (value.statusType === 'Suspended') {
    assertDiagnostics(value.diagnostics, `${label}.diagnostics`, factory);
    if (hasOwn.call(value, 'checkpoint')) assertValueShape(value.checkpoint, `${label}.checkpoint`, factory);
    if (hasOwn.call(value, 'gap')) {
      exactFields(value.gap, ['need', 'acceptance'], ['need', 'acceptance'], `${label}.gap`, factory);
      assert(isPlainObject(value.gap.need), `${label}.gap.need must be an object`, factory);
      assertArtifactRef(value.gap.acceptance, `${label}.gap.acceptance`, factory);
    }
    return value;
  }
  assertDiagnostics(value.diagnostics, `${label}.diagnostics`, factory);
  return value;
}

export function assertReconciliation(value, label = 'reconciliation', factory = corrupted) {
  assert(isPlainObject(value), `${label} must be a reconciliation object`, factory);
  assert(RECONCILIATION_STATUS_TYPES.includes(value.statusType), `${label}.statusType is not a frozen reconciliation status`, factory);
  const allowed = ['statusType', 'artifacts'];
  const required = ['statusType'];
  if (value.statusType === 'Applied') {
    allowed.push('proof', 'output');
    required.push('proof');
  }
  if (value.statusType === 'NotApplied') {
    allowed.push('operationId', 'request', 'evidence');
    required.push('operationId', 'request', 'evidence');
  }
  if (value.statusType === 'Unknown') {
    allowed.push('diagnostics');
    required.push('diagnostics');
  }
  exactFields(value, allowed, required, label, factory);
  if (hasOwn.call(value, 'artifacts')) {
    assertArray(value.artifacts, `${label}.artifacts`, factory);
    value.artifacts.forEach((entry, index) => assertArtifactRef(entry, `${label}.artifacts[${index}]`, factory));
  }
  if (value.statusType === 'Applied') {
    assertCommitProof(value.proof, `${label}.proof`, factory);
    if (hasOwn.call(value, 'output')) assertOutput(value.output, `${label}.output`, factory);
    return value;
  }
  if (value.statusType === 'NotApplied') {
    assertId(value.operationId, `${label}.operationId`, factory);
    assertDigest(value.request, `${label}.request`, factory);
    assertArtifactRef(value.evidence, `${label}.evidence`, factory);
    return value;
  }
  assertDiagnostics(value.diagnostics, `${label}.diagnostics`, factory);
  return value;
}

export function assertProbe(value, label = 'probe', factory = corrupted) {
  exactFields(value, ['offerId', 'availabilityType', 'environment', 'diagnostics'], ['offerId', 'availabilityType', 'environment', 'diagnostics'], label, factory);
  assertId(value.offerId, `${label}.offerId`, factory);
  assert(AVAILABILITY_TYPES.includes(value.availabilityType), `${label}.availabilityType is not a frozen availability`, factory);
  assertDigest(value.environment, `${label}.environment`, factory);
  assertDiagnostics(value.diagnostics, `${label}.diagnostics`, factory);
  return value;
}

export function assertControlAck(value, label = 'controlAck', factory = corrupted) {
  exactFields(value, ['received'], ['received'], label, factory);
  assert(typeof value.received === 'boolean', `${label}.received must be a boolean`, factory);
  return value;
}

export function assertSession(value, label = 'session', factory = corrupted) {
  exactFields(value, ['protocol', 'features', 'maxFrameBytes', 'manifest'], ['protocol', 'features', 'maxFrameBytes', 'manifest'], label, factory);
  assert(value.protocol === 'studio.operator/1.0', `${label}.protocol must be "studio.operator/1.0"`, factory);
  assertSetOfIds(value.features, `${label}.features`, factory);
  assert(Number.isSafeInteger(value.maxFrameBytes) && value.maxFrameBytes > 0, `${label}.maxFrameBytes must be a positive integer`, factory);
  assertDigest(value.manifest, `${label}.manifest`, factory);
  return value;
}

export function assertProgress(value, label = 'progress') {
  exactFields(value, ['attemptId', 'completed', 'total', 'message'], ['attemptId', 'completed'], label);
  assertId(value.attemptId, `${label}.attemptId`, invalidParams);
  assertUInt(value.completed, `${label}.completed`, invalidParams);
  if (hasOwn.call(value, 'total')) assertUInt(value.total, `${label}.total`, invalidParams);
  if (hasOwn.call(value, 'message')) assertString(value.message, `${label}.message`, invalidParams, { allowEmpty: true });
  return value;
}

export function assertControlRequest(value, label = 'controlRequest') {
  exactFields(value, ['attemptId'], ['attemptId'], label);
  assertId(value.attemptId, `${label}.attemptId`, invalidParams);
  return value;
}

/** Validate `params` for one host request method. Throws -32602 on a mismatch. */
export function assertRequestParams(method, params) {
  switch (method) {
    case RPC_METHODS.hello: {
      exactFields(params, ['protocols', 'features', 'maxFrameBytes'], ['protocols', 'features', 'maxFrameBytes'], 'hello');
      assertArray(params.protocols, 'hello.protocols');
      assert(
        params.protocols.length > 0 && params.protocols.every((entry) => typeof entry === 'string' && entry.length > 0),
        'hello.protocols must be a non-empty array of protocol names',
      );
      assertSetOfIds(params.features, 'hello.features');
      assert(
        Number.isSafeInteger(params.maxFrameBytes) && params.maxFrameBytes > 0,
        'hello.maxFrameBytes must be a positive integer',
      );
      return params;
    }
    case RPC_METHODS.probe: {
      exactFields(params, ['offerId'], ['offerId'], 'probe');
      assertId(params.offerId, 'probe.offerId', invalidParams);
      return params;
    }
    case RPC_METHODS.execute:
      return assertExecuteRequest(params, 'execute');
    case RPC_METHODS.suspend:
    case RPC_METHODS.cancel:
      return assertControlRequest(params, method);
    case RPC_METHODS.reconcile:
      return assertReconcileRequest(params, 'reconcile');
    default:
      throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', `Unknown method "${method}"`, { fatal: false });
  }
}

export { isPlainObject };
