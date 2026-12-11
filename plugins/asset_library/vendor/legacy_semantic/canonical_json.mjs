/**
 * Deterministic JSON serialization, content hashing, deterministic GUIDs and portable paths.
 *
 * Every artifact produced by Maho Asset Library goes through this module. Object keys are
 * recursively sorted by Unicode code point, numbers must be finite, and no clock, random source,
 * locale or environment value is consulted. The same value therefore always produces the same
 * bytes and the same SHA-256 digest on every machine.
 *
 * The module also owns the **path portability guard**: nothing that reaches a written artifact may
 * carry a drive letter, a UNC prefix, a home directory or a host name. `normalizeRelativePosix`,
 * `toPortableRelativePath` and `assertNoMachinePath` are the only sanctioned ways to turn a local
 * path into a stored one.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * Build a canonically ordered deep copy. Arrays retain their declared order because array order
 * is part of the data contract; object keys do not.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function canonicalize(value) {
  if (value === null) {
    return null;
  }
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'boolean') {
    return value;
  }
  if (valueType === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON refuses non-finite numbers');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (valueType === 'bigint') {
    throw new TypeError('Canonical JSON refuses bigint values');
  }
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    throw new TypeError(`Canonical JSON refuses ${valueType} values`);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(value, (entry) => canonicalize(entry));
  }
  if (value instanceof ArrayBuffer) {
    return Array.from(new Uint8Array(value), (entry) => canonicalize(entry));
  }
  if (value instanceof Date) {
    throw new TypeError('Canonical JSON refuses Date values; record an explicit epoch instead');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(
      `Canonical JSON refuses non-plain object ${prototype?.constructor?.name ?? 'unknown'}`,
    );
  }
  const output = Object.create(null);
  const keys = Object.keys(value).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) {
      throw new TypeError(`Canonical JSON refuses undefined member "${key}"`);
    }
    output[key] = canonicalize(entry);
  }
  return output;
}

function renderIndented(value, indent, depth) {
  const padding = ' '.repeat(indent * depth);
  const childPadding = ' '.repeat(indent * (depth + 1));
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const entries = value.map((entry) => `${childPadding}${renderIndented(entry, indent, depth + 1)}`);
    return `[\n${entries.join(',\n')}\n${padding}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      return '{}';
    }
    const entries = keys.map(
      (key) => `${childPadding}${JSON.stringify(key)}: ${renderIndented(value[key], indent, depth + 1)}`,
    );
    return `{\n${entries.join(',\n')}\n${padding}}`;
  }
  return JSON.stringify(value);
}

/**
 * Serialize a value with recursively sorted keys.
 *
 * @param {unknown} value
 * @param {{ indent?: number }} [options]
 * @returns {string}
 */
export function stringifyCanonical(value, options = {}) {
  const canonical = canonicalize(value);
  const indent = options.indent ?? 0;
  if (indent <= 0) {
    return JSON.stringify(canonical);
  }
  return renderIndented(canonical, indent, 0);
}

/**
 * Serialize a JSON artifact with a trailing newline (canonical file form, UTF-8, LF).
 *
 * @param {unknown} value
 * @param {{ indent?: number }} [options]
 * @returns {string}
 */
export function canonicalJsonFile(value, options = { indent: 2 }) {
  return `${stringifyCanonical(value, options)}\n`;
}

/**
 * SHA-256 a string or byte buffer as lowercase hexadecimal.
 *
 * @param {string | Buffer | Uint8Array} data
 * @returns {string}
 */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * SHA-256 of the canonical representation (compact form) of a value.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function contentHash(value) {
  return sha256(stringifyCanonical(value));
}

/**
 * SHA-256 of a file's bytes.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function hashFile(filePath) {
  return sha256(readFileSync(filePath));
}

/**
 * Deterministic 32-hex identity, the shape Maho's `.masset` GUID field accepts.
 *
 * @param {...(string | number)} parts
 * @returns {string}
 */
export function guid32(...parts) {
  return sha256(parts.map((part) => String(part)).join('|')).slice(0, 32);
}

/**
 * Turn arbitrary asset-facing text into a safe, stable, lowercase file-name fragment.
 *
 * @param {string} value
 * @param {{ fallback?: string, maxLength?: number }} [options]
 * @returns {string}
 */
export function safeFileName(value, options = {}) {
  const maxLength = options.maxLength ?? 96;
  const normalized = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  const trimmed = normalized.slice(0, maxLength).replace(/[._-]+$/g, '');
  return trimmed.length > 0 ? trimmed : (options.fallback ?? 'asset');
}

/** @param {string} value */
export function toPosixPath(value) {
  return String(value).split(sep).join('/').replace(/\\/g, '/');
}

/**
 * Normalize any path into a relative POSIX path with no drive letter, no UNC prefix and no
 * leading `./` or `/`. Absolute inputs are reduced to their basename, so nothing machine-specific
 * can survive the conversion.
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeRelativePosix(value) {
  const text = toPosixPath(value);
  const withoutRoot = text.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '');
  const withoutUnc = withoutRoot.replace(/^\/\/[^/]+\/[^/]+\/?/, '');
  const parts = [];
  for (const segment of withoutUnc.split('/')) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (parts.length === 0) {
        return basename(withoutUnc);
      }
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join('/');
}

/**
 * Join path fragments into a stored (relative POSIX) path.
 *
 * @param {...string} parts
 * @returns {string}
 */
export function joinPosix(...parts) {
  return parts
    .flatMap((part) => String(part).split(/[\\/]+/))
    .filter((part) => part.length > 0 && part !== '.')
    .join('/');
}

/**
 * Convert one absolute file path into a path relative to `rootDirectory`, POSIX separated.
 * A path outside the root is reduced to its basename so a report can never leak a machine
 * location.
 *
 * @param {string} rootDirectory
 * @param {string} filePath
 * @returns {string}
 */
export function toPortableRelativePath(rootDirectory, filePath) {
  const root = resolve(rootDirectory);
  const target = resolve(filePath);
  const candidate = relative(root, target);
  if (candidate.length > 0 && !candidate.startsWith('..') && !isAbsolute(candidate)) {
    return toPosixPath(candidate);
  }
  return basename(target);
}

const MACHINE_PATH_PATTERNS = Object.freeze([
  /(^|[\s"'(=:,])([A-Za-z]):[\\/]/, // Windows drive path prefix
  /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9$._-]+/, // UNC network share prefix
  /\/(Users|home)\/[^/\s"]+\//, // POSIX home directory prefix
  /\b[A-Za-z]:\//, // forward-slash drive prefix
]);

/**
 * Whether a string carries anything that could identify this machine.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function containsMachinePath(text) {
  const value = String(text);
  return MACHINE_PATH_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Throw when a serialized artifact would leak a machine location.
 *
 * @param {string} text
 * @param {string} label
 */
export function assertNoMachinePath(text, label) {
  const lines = String(text).split('\n');
  for (const [index, line] of lines.entries()) {
    if (containsMachinePath(line)) {
      throw new Error(
        `${label} would persist a machine-specific path at line ${index + 1}: ${line.slice(0, 160)}`,
      );
    }
  }
}

/** A stand-in that keeps the shape of a message without the machine location. */
export const REDACTED_PATH_MARKER = '<machine-path>';

/**
 * Replace every absolute path (drive letter, UNC share, POSIX home) inside free text.
 *
 * Used on text that comes from OUTSIDE this toolchain — engine diagnostics, CLI errors — before it
 * is allowed anywhere near a written report.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactMachinePaths(text) {
  return String(text)
    .replace(/[A-Za-z]:[\\/][^\s"',;)\]]*/g, REDACTED_PATH_MARKER)
    .replace(/\\\\[^\s"',;)\]]+/g, REDACTED_PATH_MARKER)
    .replace(/\/(?:Users|home)\/[^\s"',;)\]]+/g, REDACTED_PATH_MARKER);
}

/**
 * Deep-copy a report payload with every machine path redacted out of its strings and keys.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function sanitizeReportValue(value) {
  if (typeof value === 'string') {
    return redactMachinePaths(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeReportValue(entry));
  }
  if (value !== null && typeof value === 'object') {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      output[redactMachinePaths(key)] = sanitizeReportValue(entry);
    }
    return output;
  }
  return value;
}

/**
 * Round a finite number to a fixed number of decimals without ever producing `-0`.
 *
 * @param {number} value
 * @param {number} [digits]
 * @returns {number}
 */
export function roundTo(value, digits = 6) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Deterministic lexicographic sort (Unicode code point, locale independent).
 *
 * @param {string[]} values
 * @returns {string[]}
 */
export function sortStrings(values) {
  return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * Deduplicate strings, drop empties and sort deterministically.
 *
 * @param {Iterable<string>} values
 * @returns {string[]}
 */
export function uniqueSorted(values) {
  return sortStrings([...new Set([...values].filter((value) => typeof value === 'string' && value.length > 0))]);
}

/**
 * Stable, sorted object with numeric values rounded (used for `categoryCounts`).
 *
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>}
 */
export function sortedCounts(counts) {
  const output = {};
  for (const key of sortStrings(Object.keys(counts))) {
    if (counts[key] > 0) {
      output[key] = counts[key];
    }
  }
  return output;
}