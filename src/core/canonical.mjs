/**
 * Maho Studio - canonical JSON, deterministic hashing and path-safety primitives.
 *
 * This module is the foundation of every other module in the repository:
 * it owns the five PGP error classes, the Canonical JSON encoder (Unicode
 * code-point key ordering, finite numbers only, no cycles), SHA-256 hashing,
 * deterministic content hashing, host-path guards and small metric helpers.
 *
 * The error classes live here (and are re-exported by `operator_kernel.mjs`)
 * so that `ir_schemas.mjs` can throw `PgpSchemaError` without importing the
 * operator kernel, which would create an import cycle.
 *
 * All values handled here are pure JSON values: no Date, no Map, no class
 * instances, no functions, no `undefined`, no NaN/Infinity. This makes every
 * hash reproducible byte-for-byte across platforms and Node.js versions.
 */

import { createHash } from 'node:crypto';
import { hostname, userInfo } from 'node:os';

/* ------------------------------------------------------------------------- */
/* Error taxonomy (re-exported by src/core/operator_kernel.mjs)               */
/* ------------------------------------------------------------------------- */

export class PgpError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = options.name ?? 'PgpError';
    this.code = options.code ?? 'PGP_ERROR';
    this.details = options.details ?? null;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export class PgpSchemaError extends PgpError {
  constructor(message, options = {}) {
    super(message, { name: 'PgpSchemaError', code: 'PGP_SCHEMA_ERROR', ...options });
  }
}

export class PgpInvariantError extends PgpError {
  constructor(message, options = {}) {
    super(message, { name: 'PgpInvariantError', code: 'PGP_INVARIANT_ERROR', ...options });
  }
}

export class PgpExecutorError extends PgpError {
  constructor(message, options = {}) {
    super(message, { name: 'PgpExecutorError', code: 'PGP_EXECUTOR_ERROR', ...options });
  }
}

export class PgpBackendError extends PgpError {
  constructor(message, options = {}) {
    super(message, { name: 'PgpBackendError', code: 'PGP_BACKEND_ERROR', ...options });
  }
}

/* ------------------------------------------------------------------------- */
/* JSON value helpers                                                         */
/* ------------------------------------------------------------------------- */

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function assertFiniteNumber(value, label = 'value') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PgpSchemaError(`${label} must be a finite number`, {
      code: 'NON_FINITE_NUMBER',
      details: { label },
    });
  }
  return value;
}

/**
 * Compare two strings by Unicode code point (not UTF-16 code unit).
 * Deterministic across platforms, including astral-plane characters.
 */
export function compareText(left, right) {
  const a = String(left);
  const b = String(right);
  const iteratorA = a[Symbol.iterator]();
  const iteratorB = b[Symbol.iterator]();
  for (;;) {
    const stepA = iteratorA.next();
    const stepB = iteratorB.next();
    if (stepA.done && stepB.done) {
      return 0;
    }
    if (stepA.done) {
      return -1;
    }
    if (stepB.done) {
      return 1;
    }
    const pointA = stepA.value.codePointAt(0);
    const pointB = stepB.value.codePointAt(0);
    if (pointA !== pointB) {
      return pointA < pointB ? -1 : 1;
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Canonical JSON                                                             */
/* ------------------------------------------------------------------------- */

const FORBIDDEN_VALUE_TYPES = new Set(['undefined', 'function', 'symbol', 'bigint']);

function writeCanonicalValue(value, segments, path, ancestors) {
  if (value === null) {
    segments.push('null');
    return;
  }
  const valueTypeOf = typeof value;
  if (FORBIDDEN_VALUE_TYPES.has(valueTypeOf)) {
    throw new PgpSchemaError(`canonical JSON cannot encode ${valueTypeOf} at ${path}`, {
      code: 'UNSERIALIZABLE_VALUE',
      details: { path, valueTypeOf },
    });
  }
  if (valueTypeOf === 'string') {
    segments.push(JSON.stringify(value));
    return;
  }
  if (valueTypeOf === 'number') {
    if (!Number.isFinite(value)) {
      throw new PgpSchemaError(`canonical JSON cannot encode non-finite number at ${path}`, {
        code: 'NON_FINITE_NUMBER',
        details: { path },
      });
    }
    // JSON.stringify gives the shortest round-trip form and normalises -0 to "0".
    segments.push(JSON.stringify(value));
    return;
  }
  if (valueTypeOf === 'boolean') {
    segments.push(value ? 'true' : 'false');
    return;
  }
  if (!isPlainObject(value) && !Array.isArray(value)) {
    throw new PgpSchemaError(`canonical JSON cannot encode a non-plain object at ${path}`, {
      code: 'UNSERIALIZABLE_VALUE',
      details: { path, constructorName: value?.constructor?.name ?? 'unknown' },
    });
  }
  if (ancestors.has(value)) {
    throw new PgpSchemaError('canonical JSON cannot encode cyclic references', {
      code: 'CYCLIC_VALUE',
      details: { path },
    });
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    segments.push('[');
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) {
        segments.push(',');
      }
      writeCanonicalValue(value[index], segments, `${path}[${index}]`, ancestors);
    }
    segments.push(']');
    ancestors.delete(value);
    return;
  }
  const keys = Object.keys(value).sort(compareText);
  segments.push('{');
  let first = true;
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) {
      throw new PgpSchemaError(`canonical JSON cannot encode undefined at ${path}.${key}`, {
        code: 'UNSERIALIZABLE_VALUE',
        details: { path: `${path}.${key}` },
      });
    }
    if (!first) {
      segments.push(',');
    }
    first = false;
    segments.push(JSON.stringify(key), ':');
    writeCanonicalValue(entry, segments, `${path}.${key}`, ancestors);
  }
  segments.push('}');
  ancestors.delete(value);
}

/**
 * Serialise a JSON value into Canonical JSON: object keys sorted by Unicode
 * code point, no insignificant whitespace, finite numbers only.
 */
export function canonicalStringify(value) {
  const segments = [];
  writeCanonicalValue(value, segments, '$', new Set());
  return segments.join('');
}

/**
 * Canonical JSON payload of a file: one trailing LF, so the on-disk form stays
 * byte-identical between runs and platforms.
 */
export function canonicalJsonFile(value) {
  return `${canonicalStringify(value)}\n`;
}

/* ------------------------------------------------------------------------- */
/* Hashing                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * SHA-256 hex digest of a string (UTF-8), a byte buffer, or any canonical JSON
 * value.
 */
export function sha256Hex(input) {
  let buffer;
  if (typeof input === 'string') {
    buffer = Buffer.from(input, 'utf8');
  } else if (Buffer.isBuffer(input)) {
    buffer = input;
  } else if (input instanceof Uint8Array) {
    buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    buffer = Buffer.from(input);
  } else {
    buffer = Buffer.from(canonicalStringify(input), 'utf8');
  }
  return createHash('sha256').update(buffer).digest('hex');
}

function omitKeysDeep(value, omitKeys, ancestors) {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new PgpSchemaError('content hash cannot normalise cyclic arrays', {
        code: 'CYCLIC_VALUE',
      });
    }
    ancestors.add(value);
    const mapped = value.map((entry) => omitKeysDeep(entry, omitKeys, ancestors));
    ancestors.delete(value);
    return mapped;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new PgpSchemaError('content hash cannot normalise cyclic objects', {
        code: 'CYCLIC_VALUE',
      });
    }
    ancestors.add(value);
    const normalised = {};
    for (const key of Object.keys(value)) {
      if (omitKeys.has(key)) {
        continue;
      }
      normalised[key] = omitKeysDeep(value[key], omitKeys, ancestors);
    }
    ancestors.delete(value);
    return normalised;
  }
  return value;
}

/**
 * Deterministic SHA-256 content hash of a JSON value, ignoring the listed key
 * names at every nesting depth (by default only `contentHash`).
 *
 * Because schemas are canonical, `contentHash(scene)` changes only when the
 * meaningful payload changes - never because of key insertion order or because
 * a previously attached hash field was updated.
 */
export function contentHash(value, omitKeys = ['contentHash']) {
  const keys = Array.isArray(omitKeys) ? omitKeys : [omitKeys];
  const normalised = omitKeysDeep(value, new Set(keys), new Set());
  return sha256Hex(canonicalStringify(normalised));
}

/**
 * Map a seed string and salt into the half-open interval [0, 1) using SHA-256.
 * Used by deterministic reference executors instead of Math.random so every
 * generated world reproduces byte-for-byte.
 */
export function hashUnitInterval(seedText, salt = '') {
  const digest = sha256Hex(`${String(seedText)}::${salt}`);
  return Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
}

/* ------------------------------------------------------------------------- */
/* Host path guards (zero machine absolute paths inside the repository)       */
/* ------------------------------------------------------------------------- */

const STATIC_MACHINE_PATH_PATTERNS = Object.freeze([
  { patternType: 'WindowsDriveAbsolute', expression: /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/ },
  { patternType: 'UncPath', expression: /\\\\[A-Za-z0-9._$-]+[\\/]/ },
  { patternType: 'PosixUserHome', expression: /(?:^|[\\/])(?:Users|home|root)[\\/]/ },
  { patternType: 'WindowsAppData', expression: /\bAppData\b/i },
  { patternType: 'WindowsProgramFiles', expression: /\bProgram Files\b/i },
]);

let cachedIdentityTokens = null;

function identityPathTokens() {
  if (cachedIdentityTokens) {
    return cachedIdentityTokens;
  }
  const tokens = new Set();
  try {
    const username = userInfo().username;
    if (typeof username === 'string' && username.length >= 4) {
      tokens.add(username);
    }
  } catch {
    // userInfo can throw on exotic hosts; the static patterns still apply.
  }
  try {
    const host = hostname();
    if (typeof host === 'string' && host.length >= 4) {
      tokens.add(host);
    }
  } catch {
    // hostname is best-effort.
  }
  cachedIdentityTokens = [...tokens];
  return cachedIdentityTokens;
}

/**
 * Detect machine-specific absolute paths (drive letters, UNC shares, user home
 * directories, AppData/Program Files, and - at runtime only - the current
 * username/hostname used as a path segment).
 */
export function containsMachinePath(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  for (const { expression } of STATIC_MACHINE_PATH_PATTERNS) {
    if (expression.test(text)) {
      return true;
    }
  }
  const lowered = text.toLowerCase();
  for (const token of identityPathTokens()) {
    const loweredToken = token.toLowerCase();
    // Only flag the identity as a path segment so that ordinary prose that
    // happens to contain the hostname is never rejected.
    if (
      lowered.includes(`/${loweredToken}/`) ||
      lowered.includes(`\\${loweredToken}\\`) ||
      lowered.endsWith(`/${loweredToken}`) ||
      lowered.endsWith(`\\${loweredToken}`)
    ) {
      return true;
    }
  }
  return false;
}

function findMachinePath(value, label, path, ancestors) {
  if (typeof value === 'string') {
    return containsMachinePath(value) ? { path, label, content: value } : null;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (ancestors.has(value)) {
    return null;
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findMachinePath(value[index], label, `${path}[${index}]`, ancestors);
      if (found) {
        ancestors.delete(value);
        return found;
      }
    }
    ancestors.delete(value);
    return null;
  }
  if (!isPlainObject(value)) {
    ancestors.delete(value);
    return null;
  }
  for (const key of Object.keys(value)) {
    if (containsMachinePath(key)) {
      ancestors.delete(value);
      return { path, label, content: key, keyName: true };
    }
    const found = findMachinePath(value[key], label, `${path}.${key}`, ancestors);
    if (found) {
      ancestors.delete(value);
      return found;
    }
  }
  ancestors.delete(value);
  return null;
}

/**
 * Throw `PgpError` (code `MACHINE_PATH_DETECTED`) if any string - value or key,
 * at any depth - looks like a local machine path.
 */
export function assertNoMachinePath(value, label = 'value') {
  const finding = findMachinePath(value, label, '$', new Set());
  if (!finding) {
    return value;
  }
  throw new PgpError(`machine-specific path detected in ${label} at ${finding.path}`, {
    code: 'MACHINE_PATH_DETECTED',
    details: finding,
  });
}

/**
 * Normalise a repository-relative POSIX path and reject absolute paths, drive
 * letters, UNC roots and parent-directory escapes.
 */
export function toSafeRelativePosixPath(pathText) {
  if (typeof pathText !== 'string' || pathText.trim().length === 0) {
    throw new PgpError('path must be a non-empty string', {
      code: 'INVALID_RELATIVE_PATH',
      details: { pathText },
    });
  }
  const normalised = pathText.replace(/\\/g, '/').replace(/\/{2,}/g, '/').trim();
  let candidate = normalised;
  while (candidate.startsWith('./')) {
    candidate = candidate.slice(2);
  }
  if (containsMachinePath(normalised)) {
    throw new PgpError('path must not contain a machine-specific absolute path', {
      code: 'MACHINE_PATH_DETECTED',
      details: { pathText },
    });
  }
  if (candidate.startsWith('/')) {
    throw new PgpError('path must be relative to the repository root', {
      code: 'INVALID_RELATIVE_PATH',
      details: { pathText },
    });
  }
  if (/^[A-Za-z]:/.test(candidate)) {
    throw new PgpError('path must not carry a drive letter', {
      code: 'INVALID_RELATIVE_PATH',
      details: { pathText },
    });
  }
  const segments = candidate.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new PgpError('path must contain at least one segment', {
      code: 'INVALID_RELATIVE_PATH',
      details: { pathText },
    });
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new PgpError('path must not contain "." or ".." segments', {
        code: 'INVALID_RELATIVE_PATH',
        details: { pathText, segment },
      });
    }
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) {
      throw new PgpError('path contains characters that are unsafe on Windows', {
        code: 'INVALID_RELATIVE_PATH',
        details: { pathText, segment },
      });
    }
    if (segment.endsWith(' ') || segment.endsWith('.')) {
      throw new PgpError('path segment must not end with a space or dot', {
        code: 'INVALID_RELATIVE_PATH',
        details: { pathText, segment },
      });
    }
  }
  return segments.join('/');
}

/* ------------------------------------------------------------------------- */
/* Metric helpers                                                             */
/* ------------------------------------------------------------------------- */

/** Round a finite metric to `decimals` places without introducing -0. */
export function roundMetric(num, decimals = 4) {
  assertFiniteNumber(num, 'roundMetric input');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new PgpError('roundMetric decimals must be an integer in [0, 12]', {
      code: 'INVALID_DECIMALS',
      details: { decimals },
    });
  }
  const factor = 10 ** decimals;
  const rounded = Math.round(num * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Deduplicate and sort deterministically: numeric ascending for all-number
 * inputs, Unicode code-point order otherwise.
 */
export function uniqueSorted(items) {
  if (!Array.isArray(items)) {
    throw new PgpError('uniqueSorted expects an array', { code: 'INVALID_ARGUMENT' });
  }
  const unique = [...new Set(items)];
  const allNumbers = unique.every((entry) => typeof entry === 'number');
  unique.sort((left, right) => {
    if (allNumbers) {
      return left - right;
    }
    return compareText(left, right);
  });
  return unique;
}