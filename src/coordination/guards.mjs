// Closed-object guards for every host control-plane value the coordination
// layer accepts. They mirror src/core/protocol-v1.d.ts and refuse unknown
// fields, accessor properties, null in place of an omitted field, malformed
// identifiers, digests and timestamps, and non-canonical set order.
//
// A guard never rewrites its input: it either returns the identical value or a
// diagnostic. Callers therefore cannot claim a normalized value that the
// digest was not computed over.

import {
  isValidDigest,
  isValidId,
  isValidSet,
  isValidUtcTime,
  isSafeUInt,
} from '../core/validators.mjs';
import { isPlainObject, ok, rejected } from './support.mjs';
import { SEAL_SCHEMA } from './ports.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export class GuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new GuardError(code, message);
}

function guard(run) {
  try {
    return ok(run());
  } catch (error) {
    if (error instanceof GuardError) return rejected(error.code, error.message);
    throw error;
  }
}

function assertObject(value, path) {
  if (!isPlainObject(value)) fail('coordination.object', `${path} must be a plain object`);
  return value;
}

function assertExact(value, required, optional, path) {
  assertObject(value, path);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail('coordination.symbol-field', `${path} has symbol-keyed properties`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      fail('coordination.accessor', `${path}.${key} uses an accessor property`);
    }
    if (!allowed.has(key)) fail('coordination.unknown-field', `${path} has unknown field "${key}"`);
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail('coordination.missing-field', `${path} is missing required field "${key}"`);
  }
  for (const key of optional) {
    if (hasOwn.call(value, key) && value[key] === null) {
      fail('coordination.null-field', `${path}.${key} must be omitted instead of null`);
    }
  }
  return value;
}

function assertText(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    fail('coordination.text', `${path} must be a non-empty string`);
  }
  return value;
}

function assertId(value, path) {
  if (!isValidId(value)) {
    fail('coordination.id', `${path} must be an ASCII identifier (letters, digits, dot, underscore, hyphen)`);
  }
  return value;
}

function assertDigest(value, path) {
  if (!isValidDigest(value)) {
    fail('coordination.digest', `${path} must be "sha256:" followed by 64 lowercase hex digits`);
  }
  return value;
}

function assertTime(value, path) {
  if (!isValidUtcTime(value)) {
    fail('coordination.time', `${path} must be a UTC millisecond timestamp such as 2026-01-01T00:00:00.000Z`);
  }
  return value;
}

function assertUInt(value, path) {
  if (!isSafeUInt(value)) fail('coordination.uint', `${path} must be a non-negative safe integer`);
  return value;
}

function assertBoolean(value, path) {
  if (typeof value !== 'boolean') fail('coordination.boolean', `${path} must be a boolean`);
  return value;
}

function assertArray(value, path) {
  if (!Array.isArray(value)) fail('coordination.array', `${path} must be an array`);
  return value;
}

function assertAsciiSet(value, path) {
  if (!Array.isArray(value)) fail('coordination.set', `${path} must be an array`);
  if (!isValidSet(value)) {
    fail('coordination.set-order', `${path} must be ASCII ascending, without duplicates`);
  }
  return value;
}

function assertIdSet(value, path) {
  assertAsciiSet(value, path);
  for (const [index, item] of value.entries()) assertId(item, `${path}[${index}]`);
  return value;
}

export function checkProvider(value, path = '$provider') {
  return guard(() => {
    assertExact(value, ['manifest', 'packageDigest', 'offerId', 'environment'], [], path);
    assertDigest(value.manifest, `${path}.manifest`);
    assertDigest(value.packageDigest, `${path}.packageDigest`);
    assertId(value.offerId, `${path}.offerId`);
    assertDigest(value.environment, `${path}.environment`);
    return value;
  });
}

export function checkTarget(value, path = '$target') {
  return guard(() => {
    assertExact(value, ['resourceId', 'expectedRevision'], [], path);
    assertId(value.resourceId, `${path}.resourceId`);
    if (value.expectedRevision !== null) assertId(value.expectedRevision, `${path}.expectedRevision`);
    return value;
  });
}

export function checkAttempt(value, path = '$attempt') {
  return guard(() => {
    assertExact(value, ['runId', 'taskId', 'attemptId', 'planRevision'], [], path);
    assertId(value.runId, `${path}.runId`);
    assertId(value.taskId, `${path}.taskId`);
    assertId(value.attemptId, `${path}.attemptId`);
    assertUInt(value.planRevision, `${path}.planRevision`);
    return value;
  });
}

export function checkGrant(value, path = '$grant') {
  return guard(() => {
    assertExact(
      value,
      ['grantId', 'runId', 'taskId', 'provider', 'subject', 'permissions', 'expiresAt', 'issuerId'],
      [],
      path,
    );
    assertId(value.grantId, `${path}.grantId`);
    assertId(value.runId, `${path}.runId`);
    assertId(value.taskId, `${path}.taskId`);
    checkProvider(value.provider, `${path}.provider`);
    assertDigest(value.subject, `${path}.subject`);
    assertIdSet(value.permissions, `${path}.permissions`);
    assertTime(value.expiresAt, `${path}.expiresAt`);
    assertId(value.issuerId, `${path}.issuerId`);
    return value;
  });
}

export function checkLease(value, path = '$lease') {
  return guard(() => {
    assertExact(value, ['resourceId', 'attemptId', 'fence', 'expiresAt'], [], path);
    assertId(value.resourceId, `${path}.resourceId`);
    assertId(value.attemptId, `${path}.attemptId`);
    assertUInt(value.fence, `${path}.fence`);
    assertTime(value.expiresAt, `${path}.expiresAt`);
    return value;
  });
}

export function checkIntent(value, path = '$intent') {
  return guard(() => {
    assertExact(value, ['operationId', 'attemptId', 'target', 'request', 'provider'], [], path);
    assertId(value.operationId, `${path}.operationId`);
    assertId(value.attemptId, `${path}.attemptId`);
    checkTarget(value.target, `${path}.target`);
    assertDigest(value.request, `${path}.request`);
    checkProvider(value.provider, `${path}.provider`);
    return value;
  });
}

function assertArtifactRef(value, path) {
  assertExact(value, ['content', 'bytes', 'dependencies'], [], path);
  assertDigest(value.content, `${path}.content`);
  assertUInt(value.bytes, `${path}.bytes`);
  assertAsciiSet(value.dependencies, `${path}.dependencies`);
  for (const [index, digest] of value.dependencies.entries()) {
    assertDigest(digest, `${path}.dependencies[${index}]`);
  }
  return value;
}

export function checkArtifactRef(value, path = '$artifact') {
  return guard(() => assertArtifactRef(value, path));
}

function assertArtifactList(value, path) {
  assertArray(value, path);
  for (const [index, artifact] of value.entries()) {
    assertArtifactRef(artifact, `${path}[${index}]`);
  }
  return value;
}

function assertCommitProof(value, path) {
  assertExact(value, ['operationId', 'request', 'revision', 'evidence'], [], path);
  assertId(value.operationId, `${path}.operationId`);
  assertDigest(value.request, `${path}.request`);
  assertId(value.revision, `${path}.revision`);
  assertArtifactRef(value.evidence, `${path}.evidence`);
  return value;
}

function assertDiagnosticList(value, path) {
  assertArray(value, path);
  for (const [index, entry] of value.entries()) {
    assertExact(entry, ['code', 'severityType', 'message'], ['port', 'resourceId', 'evidence'], `${path}[${index}]`);
    assertId(entry.code, `${path}[${index}].code`);
    if (!['Info', 'Warning', 'Error'].includes(entry.severityType)) {
      fail('coordination.severity', `${path}[${index}].severityType must be Info, Warning or Error`);
    }
    assertText(entry.message, `${path}[${index}].message`);
  }
  return value;
}

function assertOutput(value, path) {
  assertExact(value, ['outputs', 'diagnostics'], ['proposal'], path);
  assertObject(value.outputs, `${path}.outputs`);
  assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
  if (hasOwn.call(value, 'proposal')) assertObject(value.proposal, `${path}.proposal`);
  return value;
}

export function checkReconciliation(value, path = '$reconciliation') {
  return guard(() => {
    assertObject(value, path);
    if (hasOwn.call(value, 'artifacts')) assertArtifactList(value.artifacts, `${path}.artifacts`);
    switch (value.statusType) {
      case 'Applied': {
        assertExact(value, ['statusType', 'proof'], ['artifacts', 'output'], path);
        assertCommitProof(value.proof, `${path}.proof`);
        if (hasOwn.call(value, 'output')) assertOutput(value.output, `${path}.output`);
        return value;
      }
      case 'NotApplied': {
        assertExact(value, ['statusType', 'operationId', 'request', 'evidence'], ['artifacts'], path);
        assertId(value.operationId, `${path}.operationId`);
        assertDigest(value.request, `${path}.request`);
        assertArtifactRef(value.evidence, `${path}.evidence`);
        return value;
      }
      case 'Unknown': {
        assertExact(value, ['statusType', 'diagnostics'], ['artifacts'], path);
        assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
        return value;
      }
      default:
        fail('coordination.reconciliation-status', `${path}.statusType must be Applied, NotApplied or Unknown`);
    }
    return value;
  });
}

function assertSealedFile(value, path) {
  assertExact(value, ['path', 'digest', 'bytes'], [], path);
  assertText(value.path, `${path}.path`);
  assertDigest(value.digest, `${path}.digest`);
  assertUInt(value.bytes, `${path}.bytes`);
  return value;
}

function assertChangeEntry(value, path) {
  assertExact(value, ['path', 'changeType', 'before', 'after'], [], path);
  assertText(value.path, `${path}.path`);
  if (!['Added', 'Modified', 'Removed'].includes(value.changeType)) {
    fail('coordination.change-type', `${path}.changeType must be Added, Modified or Removed`);
  }
  if (value.before !== null) assertDigest(value.before, `${path}.before`);
  if (value.after !== null) assertDigest(value.after, `${path}.after`);
  return value;
}

// A candidate seal is a plain record so that a restarted host can re-verify it
// from durable state. The guard only checks shape: whether the bytes still
// match is the isolation port's decision.
export function checkSeal(value, path = '$seal') {
  return guard(() => {
    assertExact(
      value,
      [
        'schema', 'attemptId', 'sealed', 'sealedAt', 'allowedWritePaths',
        'baseline', 'files', 'changeSet', 'changedPaths', 'changeSetDigest', 'manifestDigest',
      ],
      [],
      path,
    );
    if (value.schema !== SEAL_SCHEMA) fail('coordination.seal-schema', `${path}.schema must be ${SEAL_SCHEMA}`);
    assertId(value.attemptId, `${path}.attemptId`);
    if (value.sealed !== true) fail('candidate.unsealed', `${path} is not sealed`);
    assertTime(value.sealedAt, `${path}.sealedAt`);
    assertArray(value.allowedWritePaths, `${path}.allowedWritePaths`);
    for (const [index, entry] of value.allowedWritePaths.entries()) {
      assertText(entry, `${path}.allowedWritePaths[${index}]`);
    }
    assertArray(value.baseline, `${path}.baseline`);
    for (const [index, entry] of value.baseline.entries()) assertSealedFile(entry, `${path}.baseline[${index}]`);
    assertArray(value.files, `${path}.files`);
    for (const [index, entry] of value.files.entries()) assertSealedFile(entry, `${path}.files[${index}]`);
    assertArray(value.changeSet, `${path}.changeSet`);
    for (const [index, entry] of value.changeSet.entries()) assertChangeEntry(entry, `${path}.changeSet[${index}]`);
    assertAsciiSet(value.changedPaths, `${path}.changedPaths`);
    assertDigest(value.changeSetDigest, `${path}.changeSetDigest`);
    assertDigest(value.manifestDigest, `${path}.manifestDigest`);
    return value;
  });
}
