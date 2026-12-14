// RFC 8785 JSON Canonicalization Scheme (JCS) for studio.operator/1.0.
// Pure functions: no file I/O, no environment access.

import { createHash } from 'node:crypto';

const hasOwn = Object.prototype.hasOwnProperty;

export class CanonicalizationError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'CanonicalizationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new CanonicalizationError(code, message);
}

export function assertWellFormedString(text, path = '$') {
  if (typeof text !== 'string') fail('canonical.type', `${path} must be a string`);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail('canonical.surrogate', `${path} contains a lone high surrogate at index ${index}`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail('canonical.surrogate', `${path} contains a lone low surrogate at index ${index}`);
    }
  }
  return text;
}

function assertDataProperty(object, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !hasOwn.call(descriptor, 'value')) {
    fail('canonical.accessor', `${path} uses an accessor property, which is not canonical JSON`);
  }
}

function numberToCanonical(value) {
  if (!Number.isFinite(value)) {
    fail('canonical.number', 'Non-finite numbers are not canonical JSON');
  }
  if (value === 0) return '0';
  return String(value);
}

function canonicalizeInto(value, path, stack) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return numberToCanonical(value);
    case 'string':
      return JSON.stringify(assertWellFormedString(value, path));
    case 'undefined':
      fail('canonical.undefined', `${path} is undefined, which is not canonical JSON`);
      break;
    case 'bigint':
      fail('canonical.bigint', `${path} is a BigInt, which is not canonical JSON`);
      break;
    case 'function':
      fail('canonical.function', `${path} is a function, which is not canonical JSON`);
      break;
    case 'symbol':
      fail('canonical.symbol', `${path} is a Symbol, which is not canonical JSON`);
      break;
    case 'object':
      break;
    default:
      fail('canonical.type', `${path} has an unsupported type`);
  }

  if (stack.has(value)) {
    fail('canonical.cycle', `${path} contains a cyclic reference`);
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let index = 0; index < value.length; index += 1) {
        parts.push(canonicalizeInto(value[index], `${path}[${index}]`, stack));
      }
      return `[${parts.join(',')}]`;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      fail('canonical.object', `${path} is not a plain object`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      fail('canonical.symbol-key', `${path} has symbol-keyed properties`);
    }

    const keys = Object.keys(value);
    for (const key of keys) {
      assertWellFormedString(key, `${path} key`);
      assertDataProperty(value, key, `${path}.${key}`);
    }
    // RFC 8785 sorts property names by their UTF-16 code units.
    keys.sort();
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalizeInto(value[key], `${path}.${key}`, stack)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

export function canonicalize(value) {
  return canonicalizeInto(value, '$', new Set());
}

export function sha256Bytes(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    else fail('digest.bytes', 'sha256Bytes expects a Uint8Array or an ArrayBuffer');
  }
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function sha256Utf8(text) {
  assertWellFormedString(text, '$');
  return sha256Bytes(new TextEncoder().encode(text));
}

export function canonicalDigest(value) {
  return sha256Utf8(canonicalize(value));
}
