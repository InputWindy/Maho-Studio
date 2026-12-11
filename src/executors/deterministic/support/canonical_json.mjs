/**
 * Deterministic JSON serialization, content hashing and deterministic GUID generation.
 *
 * Every artifact produced by Maho Asset Foundry goes through this module. Object keys are
 * recursively sorted by Unicode code point, numbers must be finite, and no clock, random
 * source, locale or environment value is consulted. The same value therefore always yields
 * the same bytes and the same SHA-256 digest on every machine.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Build a canonically ordered deep copy. Arrays retain their declared order because array
 * order is part of the data contract; object keys do not.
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
    // Normalize negative zero so `-0` and `0` cannot produce different artifacts.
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
    throw new TypeError(`Canonical JSON refuses non-plain object ${prototype?.constructor?.name ?? 'unknown'}`);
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
 * Serialize a JSON artifact with a trailing newline (canonical file form).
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

function namespaceBytes(namespace) {
  if (typeof namespace === 'string' && UUID_PATTERN.test(namespace)) {
    return Buffer.from(namespace.replaceAll('-', ''), 'hex');
  }
  const label = typeof namespace === 'string' ? namespace : String(namespace);
  return createHash('sha256').update(`maho-asset-foundry:${label}`).digest().subarray(0, 16);
}

/**
 * RFC 4122 version-5 UUID (SHA-1 based) from a stable namespace label and a stable name.
 * The result matches the `xxxxxxxx-xxxx-5xxx-yxxx-xxxxxxxxxxxx` shape required by Maho.
 *
 * @param {string} namespace
 * @param {string} name
 * @returns {string}
 */
export function deterministicGuidV5(namespace, name) {
  if (typeof namespace !== 'string' || typeof name !== 'string') {
    throw new TypeError('deterministicGuidV5 requires string namespace and name');
  }
  const ns = namespaceBytes(namespace);
  const hash = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const createDeterministicGuid = deterministicGuidV5;

/**
 * Convert arbitrary asset-facing text into a stable lowercase identifier.
 *
 * @param {string} value
 * @returns {string}
 */
export function slugify(value) {
  const normalized = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return normalized.length > 0 ? normalized : 'asset';
}

/**
 * Deterministic 32-bit FNV-1a hash used by procedural texture / geometry seeds.
 *
 * @param {string} value
 * @returns {number}
 */
export function fnv1a32(value) {
  let hash = 0x811c9dc5;
  const bytes = Buffer.from(String(value), 'utf8');
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Small deterministic PRNG for offline procedural content. This is not used for GUIDs,
 * timestamps or any externally visible identity.
 *
 * @param {number | string} seed
 * @returns {() => number} uniform values in [0, 1)
 */
export function deterministicRandom(seed) {
  let state = (typeof seed === 'number' ? seed >>> 0 : fnv1a32(seed)) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stable numeric token for textual mesh formats (six decimals, no trailing zeros).
 *
 * @param {number} value
 * @returns {string}
 */
export function formatDecimal(value) {
  if (!Number.isFinite(value)) {
    throw new TypeError('formatDecimal requires a finite number');
  }
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return String(normalized);
}
