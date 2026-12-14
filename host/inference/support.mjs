// Shared primitives for the C22 inference layer.
//
// Every helper here is pure: no clock, no filesystem, no environment and no
// network. A refusal is a typed error (`InferenceError.code`) rather than a
// generic failure, because the caller has to distinguish "this endpoint is
// remote" from "this response is empty" without parsing a message.

import { isSafeUInt } from '../../src/core/validators.mjs';

export class InferenceError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'InferenceError';
    this.code = code;
    this.detail = detail;
  }
}

export function fail(code, message, detail = null) {
  throw new InferenceError(code, message, detail);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Freeze a value in place. Idempotent: an already frozen object is not walked
// again, which is what lets a frozen plan be shared by a receipt and a queue
// entry without copying it.
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

// Copy a candidate out of the caller's reach while proving it is JSON. The
// model answered JSON, so a value that is not JSON is a malformed answer, not a
// programming error.
export function cloneJson(value, path = '$value') {
  if (value === null) return null;
  if (Array.isArray(value)) {
    const copy = [];
    for (let index = 0; index < value.length; index += 1) {
      copy.push(cloneJson(value[index], `${path}[${index}]`));
    }
    return copy;
  }
  if (isPlainObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) copy[key] = cloneJson(value[key], `${path}.${key}`);
    return copy;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return fail('inference.not-json', `${path} is a non-finite number, which JSON cannot represent`, {
        reasonType: 'NotJson',
      });
    }
    return value;
  }
  return fail('inference.not-json', `${path} is not a JSON value`, { reasonType: 'NotJson' });
}

export function assertPlainObject(value, path) {
  if (!isPlainObject(value)) fail('inference.argument', `${path} must be a plain object`);
  return value;
}

// A host-facing option bag is closed too: a misspelled option would otherwise
// silently fall back to a default.
export function assertKnownFields(object, allowed, path) {
  assertPlainObject(object, path);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail('inference.argument', `${path} has unknown field "${key}"`, { field: key });
    }
  }
  return object;
}

// Closed-object rule, identical to the one the frozen core applies: unknown
// fields, accessor properties, symbol keys and an explicit null for an optional
// field are all refusals.
export function assertExactFields(object, required, optional, path) {
  assertPlainObject(object, path);
  const allowed = new Set([...required, ...optional]);
  if (Object.getOwnPropertySymbols(object).length > 0) {
    fail('inference.symbol-field', `${path} has symbol-keyed properties`);
  }
  for (const key of Object.getOwnPropertyNames(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) {
      fail('inference.accessor', `${path}.${key} uses an accessor property`);
    }
    if (!allowed.has(key)) fail('inference.unknown-field', `${path} has unknown field "${key}"`, { field: key });
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      fail('inference.missing-field', `${path} is missing required field "${key}"`, { field: key });
    }
  }
  for (const key of optional) {
    if (Object.prototype.hasOwnProperty.call(object, key) && object[key] === null) {
      fail('inference.null-field', `${path}.${key} must be omitted instead of null`, { field: key });
    }
  }
  return object;
}

export function assertString(value, path, { nonEmpty = false } = {}) {
  if (typeof value !== 'string') fail('inference.string', `${path} must be a string`);
  if (nonEmpty && value.length === 0) fail('inference.string', `${path} must not be empty`);
  return value;
}

export function assertPositiveUInt(value, path) {
  if (!isSafeUInt(value) || value === 0) fail('inference.uint', `${path} must be a positive safe integer`);
  return value;
}

export function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function isoOf(clock) {
  const value = clock();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) fail('inference.clock', 'the injected clock returned an invalid time');
  return date.toISOString();
}

// Sorted, de-duplicated copy of a string array. Sorting is ASCII ascending,
// which is the order every set-like field in this protocol uses.
export function sortedUnique(values) {
  return [...new Set(values)].sort(compareText);
}
