// Structural validation for the records the evidence journal persists.
//
// The frozen protocol declarations are the authority. These checks reject a
// record whose shape, field set, identifier form, digest form or set order does
// not match the declaration, so a corrupted or hand-edited file cannot silently
// become evidence. Domain meaning (which revision a decision reviewed, whether a
// publish claim is backed by an intent) belongs to the evidence ledger.

import {
  OUTCOME_STATUS_TYPES,
  RECEIPT_DISPOSITION_TYPES,
  RECEIPT_RESOLUTION_TYPES,
  RECONCILIATION_STATUS_TYPES,
  SEVERITY_TYPES,
  STORAGE_TYPES,
  VERDICT_TYPES,
} from '../core/constants.mjs';
import { isSafeUInt, isValidDigest, isValidId, isValidUtcTime } from '../core/validators.mjs';
import { storeFailure } from './errors.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

function invalid(path, message) {
  return storeFailure('InvalidRecord', 'journal.record-invalid', `${path} ${message}`);
}

function assertPlain(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(path, 'must be a plain object');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw invalid(path, 'must be a plain object');
}

function assertExact(value, required, optional, path) {
  assertPlain(value, path);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${path}.${key}`, 'is not a declared field');
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) throw invalid(path, `is missing the required field "${key}"`);
  }
  for (const key of optional) {
    if (hasOwn.call(value, key) && value[key] === null) throw invalid(`${path}.${key}`, 'must be omitted instead of null');
  }
}

function assertIdField(value, path) {
  if (!isValidId(value)) throw invalid(path, 'must be an ASCII identifier');
}

function assertDigestField(value, path) {
  if (!isValidDigest(value)) throw invalid(path, 'must be "sha256:" followed by 64 lowercase hex digits');
}

function assertTimeField(value, path) {
  if (!isValidUtcTime(value)) throw invalid(path, 'must be a UTC millisecond timestamp string');
}

function assertUIntField(value, path) {
  if (!isSafeUInt(value)) throw invalid(path, 'must be a non-negative safe integer');
}

function assertStringField(value, path) {
  if (typeof value !== 'string') throw invalid(path, 'must be a string');
}

function assertEnum(value, allowed, path) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalid(path, `must be one of ${allowed.join(', ')}`);
  }
}

function assertArrayField(value, path) {
  if (!Array.isArray(value)) throw invalid(path, 'must be an array');
}

function assertSet(value, path, checkItem) {
  assertArrayField(value, path);
  let previous = null;
  const seen = new Set();
  for (const [index, item] of value.entries()) {
    checkItem(item, `${path}[${index}]`);
    if (typeof item !== 'string') throw invalid(`${path}[${index}]`, 'must be a string');
    if (seen.has(item)) throw invalid(`${path}[${index}]`, 'repeats an earlier entry');
    if (previous !== null && !(previous < item)) throw invalid(path, 'must be ASCII ascending without duplicates');
    seen.add(item);
    previous = item;
  }
}

export function validateRef(value, path) {
  assertExact(value, ['id', 'version', 'digest'], [], path);
  assertIdField(value.id, `${path}.id`);
  assertStringField(value.version, `${path}.version`);
  assertDigestField(value.digest, `${path}.digest`);
}

export function validateProvider(value, path) {
  assertExact(value, ['manifest', 'packageDigest', 'offerId', 'environment'], [], path);
  assertDigestField(value.manifest, `${path}.manifest`);
  assertDigestField(value.packageDigest, `${path}.packageDigest`);
  assertIdField(value.offerId, `${path}.offerId`);
  assertDigestField(value.environment, `${path}.environment`);
}

export function validateArtifactRef(value, path) {
  assertExact(value, ['content', 'bytes', 'dependencies'], [], path);
  assertDigestField(value.content, `${path}.content`);
  assertUIntField(value.bytes, `${path}.bytes`);
  assertSet(value.dependencies, `${path}.dependencies`, (item, itemPath) => assertDigestField(item, itemPath));
}

function validateArtifactList(value, path) {
  assertArrayField(value, path);
  for (const [index, artifact] of value.entries()) {
    validateArtifactRef(artifact, `${path}[${index}]`);
  }
  assertSet(value.map((artifact) => artifact.content), path, (item, itemPath) => assertDigestField(item, itemPath));
}

export function validateValue(value, path) {
  assertPlain(value, path);
  assertExact(value, ['type', 'storageType'], ['value', 'artifact'], path);
  validateRef(value.type, `${path}.type`);
  assertEnum(value.storageType, STORAGE_TYPES, `${path}.storageType`);
  if (value.storageType === 'Inline') {
    if (!hasOwn.call(value, 'value')) throw invalid(path, 'is missing "value" for an Inline value');
    if (hasOwn.call(value, 'artifact')) throw invalid(path, 'must not carry "artifact" for an Inline value');
  } else {
    if (!hasOwn.call(value, 'artifact')) throw invalid(path, 'is missing "artifact" for an Artifact value');
    if (hasOwn.call(value, 'value')) throw invalid(path, 'must not carry "value" for an Artifact value');
    validateArtifactRef(value.artifact, `${path}.artifact`);
  }
}

function validateInputs(value, path) {
  assertPlain(value, path);
  for (const [name, input] of Object.entries(value)) {
    assertIdField(name, `${path} key`);
    validateValue(input, `${path}.${name}`);
  }
}

export function validateAttempt(value, path) {
  assertExact(value, ['runId', 'taskId', 'attemptId', 'planRevision'], [], path);
  assertIdField(value.runId, `${path}.runId`);
  assertIdField(value.taskId, `${path}.taskId`);
  assertIdField(value.attemptId, `${path}.attemptId`);
  assertUIntField(value.planRevision, `${path}.planRevision`);
}

export function validateDiagnostic(value, path) {
  assertExact(value, ['code', 'severityType', 'message'], ['port', 'resourceId', 'evidence'], path);
  assertIdField(value.code, `${path}.code`);
  assertEnum(value.severityType, SEVERITY_TYPES, `${path}.severityType`);
  assertStringField(value.message, `${path}.message`);
  if (hasOwn.call(value, 'port')) assertIdField(value.port, `${path}.port`);
  if (hasOwn.call(value, 'resourceId')) assertIdField(value.resourceId, `${path}.resourceId`);
  if (hasOwn.call(value, 'evidence')) validateArtifactList(value.evidence, `${path}.evidence`);
}

function validateDiagnostics(value, path) {
  assertArrayField(value, path);
  for (const [index, diagnostic] of value.entries()) {
    validateDiagnostic(diagnostic, `${path}[${index}]`);
  }
}

export function validateCommitProof(value, path) {
  assertExact(value, ['operationId', 'request', 'revision', 'evidence'], [], path);
  assertIdField(value.operationId, `${path}.operationId`);
  assertDigestField(value.request, `${path}.request`);
  assertIdField(value.revision, `${path}.revision`);
  validateArtifactRef(value.evidence, `${path}.evidence`);
}

export function validateTarget(value, path) {
  assertExact(value, ['resourceId', 'expectedRevision'], [], path);
  assertIdField(value.resourceId, `${path}.resourceId`);
  if (value.expectedRevision !== null) assertIdField(value.expectedRevision, `${path}.expectedRevision`);
}

export function validateIntent(value, path) {
  assertExact(value, ['operationId', 'attemptId', 'target', 'request', 'provider'], [], path);
  assertIdField(value.operationId, `${path}.operationId`);
  assertIdField(value.attemptId, `${path}.attemptId`);
  validateTarget(value.target, `${path}.target`);
  assertDigestField(value.request, `${path}.request`);
  validateProvider(value.provider, `${path}.provider`);
}

function validateProposal(value, path) {
  assertExact(value, ['runId', 'baseRevision', 'add', 'supersede', 'rationale', 'evidence'], [], path);
  assertIdField(value.runId, `${path}.runId`);
  assertUIntField(value.baseRevision, `${path}.baseRevision`);
  assertArrayField(value.add, `${path}.add`);
  assertSet(value.supersede, `${path}.supersede`, (item, itemPath) => assertIdField(item, itemPath));
  assertStringField(value.rationale, `${path}.rationale`);
  validateArtifactList(value.evidence, `${path}.evidence`);
}

function validateOutputPayload(value, path, required, optional) {
  assertExact(value, required, optional, path);
  assertPlain(value.outputs, `${path}.outputs`);
  for (const [name, output] of Object.entries(value.outputs)) {
    assertIdField(name, `${path}.outputs key`);
    validateValue(output, `${path}.outputs.${name}`);
  }
  validateDiagnostics(value.diagnostics, `${path}.diagnostics`);
  if (hasOwn.call(value, 'proposal')) validateProposal(value.proposal, `${path}.proposal`);
}

function validateGap(value, path) {
  assertExact(value, ['need', 'acceptance'], [], path);
  assertPlain(value.need, `${path}.need`);
  assertExact(value.need, ['operator', 'features'], ['pin'], `${path}.need`);
  validateRef(value.need.operator, `${path}.need.operator`);
  assertSet(value.need.features, `${path}.need.features`, (item, itemPath) => assertIdField(item, itemPath));
  validateArtifactRef(value.acceptance, `${path}.acceptance`);
}

export function validateOutcome(value, path) {
  assertPlain(value, path);
  assertEnum(value.statusType, OUTCOME_STATUS_TYPES, `${path}.statusType`);
  const optionalArtifacts = ['artifacts'];
  switch (value.statusType) {
    case 'Produced':
      validateOutputPayload(value, path, ['statusType', 'outputs', 'diagnostics'], [...optionalArtifacts, 'proposal']);
      break;
    case 'Applied':
      assertExact(value, ['statusType', 'proof'], [...optionalArtifacts, 'output'], path);
      validateCommitProof(value.proof, `${path}.proof`);
      if (hasOwn.call(value, 'output')) {
        validateOutputPayload(value.output, `${path}.output`, ['outputs', 'diagnostics'], ['proposal']);
      }
      break;
    case 'Suspended':
      assertExact(value, ['statusType', 'diagnostics'], [...optionalArtifacts, 'checkpoint', 'gap'], path);
      validateDiagnostics(value.diagnostics, `${path}.diagnostics`);
      if (hasOwn.call(value, 'checkpoint')) validateValue(value.checkpoint, `${path}.checkpoint`);
      if (hasOwn.call(value, 'gap')) validateGap(value.gap, `${path}.gap`);
      break;
    default:
      assertExact(value, ['statusType', 'diagnostics'], optionalArtifacts, path);
      validateDiagnostics(value.diagnostics, `${path}.diagnostics`);
      break;
  }
  if (hasOwn.call(value, 'artifacts')) validateArtifactList(value.artifacts, `${path}.artifacts`);
}

export function validateReconciliation(value, path) {
  assertPlain(value, path);
  assertEnum(value.statusType, RECONCILIATION_STATUS_TYPES, `${path}.statusType`);
  switch (value.statusType) {
    case 'Applied':
      assertExact(value, ['statusType', 'proof'], ['artifacts', 'output'], path);
      validateCommitProof(value.proof, `${path}.proof`);
      if (hasOwn.call(value, 'output')) {
        validateOutputPayload(value.output, `${path}.output`, ['outputs', 'diagnostics'], ['proposal']);
      }
      break;
    case 'NotApplied':
      assertExact(value, ['statusType', 'operationId', 'request', 'evidence'], ['artifacts'], path);
      assertIdField(value.operationId, `${path}.operationId`);
      assertDigestField(value.request, `${path}.request`);
      validateArtifactRef(value.evidence, `${path}.evidence`);
      break;
    default:
      assertExact(value, ['statusType', 'diagnostics'], ['artifacts'], path);
      validateDiagnostics(value.diagnostics, `${path}.diagnostics`);
      break;
  }
  if (hasOwn.call(value, 'artifacts')) validateArtifactList(value.artifacts, `${path}.artifacts`);
}

export function validateReceipt(value, path) {
  assertExact(
    value,
    ['attempt', 'operator', 'provider', 'actorId', 'inputs', 'grantId', 'digest', 'resolutionType', 'dispositionType', 'diagnostics'],
    ['result', 'reconciliation', 'operationId', 'reusedFrom'],
    path,
  );
  validateAttempt(value.attempt, `${path}.attempt`);
  validateRef(value.operator, `${path}.operator`);
  validateProvider(value.provider, `${path}.provider`);
  assertIdField(value.actorId, `${path}.actorId`);
  validateInputs(value.inputs, `${path}.inputs`);
  assertIdField(value.grantId, `${path}.grantId`);
  assertDigestField(value.digest, `${path}.digest`);
  assertEnum(value.resolutionType, RECEIPT_RESOLUTION_TYPES, `${path}.resolutionType`);
  assertEnum(value.dispositionType, RECEIPT_DISPOSITION_TYPES, `${path}.dispositionType`);
  validateDiagnostics(value.diagnostics, `${path}.diagnostics`);
  if (hasOwn.call(value, 'result')) validateOutcome(value.result, `${path}.result`);
  if (hasOwn.call(value, 'reconciliation')) validateReconciliation(value.reconciliation, `${path}.reconciliation`);
  if (hasOwn.call(value, 'operationId')) assertIdField(value.operationId, `${path}.operationId`);
  if (hasOwn.call(value, 'reusedFrom')) validateAttempt(value.reusedFrom, `${path}.reusedFrom`);
}

export function validateDecision(value, path) {
  assertExact(
    value,
    ['runId', 'taskId', 'decisionId', 'gateId', 'subject', 'policy', 'verdictType', 'reviewerId', 'evidence'],
    ['replaces'],
    path,
  );
  assertIdField(value.runId, `${path}.runId`);
  assertIdField(value.taskId, `${path}.taskId`);
  assertIdField(value.decisionId, `${path}.decisionId`);
  assertIdField(value.gateId, `${path}.gateId`);
  assertDigestField(value.subject, `${path}.subject`);
  assertDigestField(value.policy, `${path}.policy`);
  assertEnum(value.verdictType, VERDICT_TYPES, `${path}.verdictType`);
  assertIdField(value.reviewerId, `${path}.reviewerId`);
  validateArtifactList(value.evidence, `${path}.evidence`);
  if (hasOwn.call(value, 'replaces')) assertIdField(value.replaces, `${path}.replaces`);
}

export function validateReview(value, path) {
  assertExact(value, ['runId', 'taskId', 'gateId', 'policy', 'subjects', 'subject', 'evidence'], [], path);
  assertIdField(value.runId, `${path}.runId`);
  assertIdField(value.taskId, `${path}.taskId`);
  assertIdField(value.gateId, `${path}.gateId`);
  assertDigestField(value.policy, `${path}.policy`);
  assertArrayField(value.subjects, `${path}.subjects`);
  for (const [index, subject] of value.subjects.entries()) {
    validateValue(subject, `${path}.subjects[${index}]`);
  }
  assertDigestField(value.subject, `${path}.subject`);
  validateArtifactList(value.evidence, `${path}.evidence`);
}

export function validateEventRecord(value, path, options = {}) {
  assertExact(
    value,
    ['runId', 'seq', 'eventId', 'eventType', 'at', 'actorId', 'payload'],
    ['taskId', 'attemptId', 'commandId', 'previous'],
    path,
  );
  assertIdField(value.runId, `${path}.runId`);
  assertUIntField(value.seq, `${path}.seq`);
  assertIdField(value.eventId, `${path}.eventId`);
  assertIdField(value.eventType, `${path}.eventType`);
  assertTimeField(value.at, `${path}.at`);
  assertIdField(value.actorId, `${path}.actorId`);
  assertDigestField(value.payload, `${path}.payload`);
  if (hasOwn.call(value, 'taskId')) assertIdField(value.taskId, `${path}.taskId`);
  if (hasOwn.call(value, 'attemptId')) assertIdField(value.attemptId, `${path}.attemptId`);
  if (hasOwn.call(value, 'commandId')) assertIdField(value.commandId, `${path}.commandId`);
  if (hasOwn.call(value, 'previous')) assertDigestField(value.previous, `${path}.previous`);
  if (options.runId !== undefined && value.runId !== options.runId) {
    throw invalid(`${path}.runId`, `must be ${options.runId}`);
  }
  if (value.seq < 1) throw invalid(`${path}.seq`, 'must start at 1');
}
