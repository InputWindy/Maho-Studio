// Closed-object field checks shared by every runtime guard.
//
// The frozen declarations are the authority: a control value is accepted only if
// it carries exactly the declared fields, no accessor properties, no null in
// place of an omitted field, and only identifiers, digests, timestamps and
// canonical sets in the declared positions. A guard never rewrites its input, so
// a host cannot claim a normalised value that a digest was not computed over.

import { assertWellFormedString } from '../core/canonical.mjs';
import { isSafeUInt, isValidDigest, isValidId, isValidSet, isValidUtcTime } from '../core/validators.mjs';
import { CODES } from './codes.mjs';
import { fail } from './errors.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function assertObject(value, path) {
  if (!isPlainObject(value)) fail(CODES.object, `${path} must be a plain object`);
  return value;
}

export function assertExact(value, required, optional, path) {
  assertObject(value, path);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail(CODES.symbolField, `${path} has symbol-keyed properties`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      fail(CODES.accessor, `${path}.${key} uses an accessor property`);
    }
    if (!allowed.has(key)) fail(CODES.unknownField, `${path} has unknown field "${key}"`);
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail(CODES.missingField, `${path} is missing required field "${key}"`);
  }
  for (const key of optional) {
    if (hasOwn.call(value, key) && value[key] === null) {
      fail(CODES.nullField, `${path}.${key} must be omitted instead of null`);
    }
  }
  return value;
}

export function assertText(value, path, options = {}) {
  if (typeof value !== 'string') fail(CODES.string, `${path} must be a string`);
  assertWellFormedString(value, path);
  if (options.nonEmpty === true && value.length === 0) fail(CODES.string, `${path} must not be empty`);
  return value;
}

export function assertId(value, path) {
  if (!isValidId(value)) {
    fail(CODES.id, `${path} must be an ASCII identifier (letters, digits, dot, underscore, hyphen)`);
  }
  return value;
}

export function assertDigest(value, path) {
  if (!isValidDigest(value)) {
    fail(CODES.digest, `${path} must be "sha256:" followed by 64 lowercase hex digits`);
  }
  return value;
}

export function assertUInt(value, path) {
  if (!isSafeUInt(value)) fail(CODES.uint, `${path} must be a non-negative safe integer`);
  return value;
}

export function assertPositiveUInt(value, path) {
  if (!isSafeUInt(value) || value === 0) fail(CODES.uint, `${path} must be a positive safe integer`);
  return value;
}

export function assertTime(value, path) {
  if (!isValidUtcTime(value)) {
    fail(CODES.time, `${path} must be a UTC millisecond timestamp such as 2026-01-01T00:00:00.000Z`);
  }
  return value;
}

export function assertBoolean(value, path) {
  if (typeof value !== 'boolean') fail(CODES.boolean, `${path} must be a boolean`);
  return value;
}

export function assertArray(value, path) {
  if (!Array.isArray(value)) fail(CODES.array, `${path} must be an array`);
  return value;
}

export function assertOneOf(value, allowed, path) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(CODES.string, `${path} must be one of ${allowed.join(', ')}`);
  }
  return value;
}

function assertCanonicalStringSet(value, path, code) {
  assertArray(value, path);
  if (!isValidSet(value)) fail(code, `${path} must be ASCII ascending, without duplicates`);
  return value;
}

export function assertIdSet(value, path, code = CODES.set) {
  assertCanonicalStringSet(value, path, code);
  for (const [index, item] of value.entries()) assertId(item, `${path}[${index}]`);
  return value;
}

export function assertDigestSet(value, path, code = CODES.set) {
  assertCanonicalStringSet(value, path, code);
  for (const [index, item] of value.entries()) assertDigest(item, `${path}[${index}]`);
  return value;
}

export function assertArtifactRef(value, path) {
  assertExact(value, ['content', 'bytes', 'dependencies'], [], path);
  assertDigest(value.content, `${path}.content`);
  assertUInt(value.bytes, `${path}.bytes`);
  assertDigestSet(value.dependencies, `${path}.dependencies`);
  return value;
}

export function assertArtifactList(value, path) {
  assertArray(value, path);
  for (const [index, artifact] of value.entries()) {
    assertArtifactRef(artifact, `${path}[${index}]`);
  }
  for (let index = 1; index < value.length; index += 1) {
    if (!(value[index - 1].content < value[index].content)) {
      fail(CODES.set, `${path} must be ASCII ascending by content, without duplicates`);
    }
  }
  return value;
}

export function assertRef(value, path) {
  assertExact(value, ['id', 'version', 'digest'], [], path);
  assertId(value.id, `${path}.id`);
  assertText(value.version, `${path}.version`, { nonEmpty: true });
  assertDigest(value.digest, `${path}.digest`);
  return value;
}

export function assertProvider(value, path) {
  assertExact(value, ['manifest', 'packageDigest', 'offerId', 'environment'], [], path);
  assertDigest(value.manifest, `${path}.manifest`);
  assertDigest(value.packageDigest, `${path}.packageDigest`);
  assertId(value.offerId, `${path}.offerId`);
  assertDigest(value.environment, `${path}.environment`);
  return value;
}

export function assertDiagnostic(value, path) {
  assertExact(value, ['code', 'severityType', 'message'], ['port', 'resourceId', 'evidence'], path);
  assertId(value.code, `${path}.code`);
  assertOneOf(value.severityType, ['Info', 'Warning', 'Error'], `${path}.severityType`);
  assertText(value.message, `${path}.message`);
  if (hasOwn.call(value, 'port')) assertId(value.port, `${path}.port`);
  if (hasOwn.call(value, 'resourceId')) assertId(value.resourceId, `${path}.resourceId`);
  if (hasOwn.call(value, 'evidence')) assertArtifactList(value.evidence, `${path}.evidence`);
  return value;
}

export function assertDiagnosticList(value, path) {
  assertArray(value, path);
  for (const [index, entry] of value.entries()) assertDiagnostic(entry, `${path}[${index}]`);
  return value;
}
