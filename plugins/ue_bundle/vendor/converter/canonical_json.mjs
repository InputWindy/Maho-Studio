/**
 * Deterministic JSON serialization, content hashing and deterministic GUID generation.
 *
 * Every artifact emitted by the UE -> Maho bridge goes through this module: object keys are
 * recursively sorted (with `$type` / `$version` pinned to positions 1 and 2, as the Maho archive
 * codec requires), numbers are formatted by the frozen rule from the world-partition
 * specification, `-0` is normalized to `0`, and no clock / random source / locale / environment
 * value is ever consulted. The same value therefore always yields the same bytes and the same
 * SHA-256 digest on every machine and every run.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Meta keys that must lead a serialized object, in this order. */
export const LEADING_KEYS = Object.freeze(['$type', '$version']);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Format one finite number by the frozen decimal rule:
 *   - `-0` becomes `0`;
 *   - an exactly integral value renders without a fractional part (`1` not `1.0`);
 *   - otherwise the shortest round-tripping decimal form is used, and scientific notation is
 *     expanded whenever its exponent sits inside `[-4, 17)`.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatCanonicalNumber(value) {
  if (!Number.isFinite(value)) {
    throw new TypeError('Canonical JSON refuses non-finite numbers');
  }
  if (Object.is(value, -0)) {
    return '0';
  }
  if (Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) {
      return expandExponential(String(value));
    }
    return String(value);
  }
  const text = String(value);
  if (text.includes('e') || text.includes('E')) {
    return expandExponential(text);
  }
  return text;
}

/**
 * Expand `1e-7` / `1.5e+21` style literals unless the exponent is outside the allowed window.
 *
 * @param {string} text
 * @returns {string}
 */
function expandExponential(text) {
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i.exec(text);
  if (match === null) {
    return text;
  }
  const sign = match[1];
  const integerPart = match[2];
  const fractionPart = match[3] ?? '';
  const exponent = Number.parseInt(match[4], 10);
  // The specification allows scientific notation only below -4 or at/above 17.
  if (exponent < -4 || exponent >= 17) {
    return text;
  }
  const digits = `${integerPart}${fractionPart}`;
  const pointPosition = integerPart.length + exponent;
  if (pointPosition <= 0) {
    return `${sign}0.${'0'.repeat(-pointPosition)}${digits}`;
  }
  if (pointPosition >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPosition - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`;
}

/**
 * Build a canonically ordered deep copy. Arrays retain their declared order (array order is part
 * of the data contract); object keys do not.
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
    throw new TypeError('Canonical JSON refuses Date values; use an explicit epoch number');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`Canonical JSON refuses non-plain object ${prototype?.constructor?.name ?? 'unknown'}`);
  }
  const output = Object.create(null);
  for (const key of sortedKeys(Object.keys(value))) {
    const entry = value[key];
    if (entry === undefined) {
      throw new TypeError(`Canonical JSON refuses undefined member "${key}"`);
    }
    output[key] = canonicalize(entry);
  }
  return output;
}

/**
 * Sort object keys with the fixed leading meta keys first.
 *
 * @param {string[]} keys
 * @returns {string[]}
 */
export function sortedKeys(keys) {
  const leading = LEADING_KEYS.filter((key) => keys.includes(key));
  const rest = keys
    .filter((key) => !LEADING_KEYS.includes(key))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return [...leading, ...rest];
}

function renderValue(value, indent, depth) {
  const padding = ' '.repeat(indent * depth);
  const childPadding = ' '.repeat(indent * (depth + 1));
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const entries = value.map((entry) => `${childPadding}${renderValue(entry, indent, depth + 1)}`);
    return `[\n${entries.join(',\n')}\n${padding}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      return '{}';
    }
    const entries = keys.map(
      (key) => `${childPadding}${JSON.stringify(key)}: ${renderValue(value[key], indent, depth + 1)}`,
    );
    return `{\n${entries.join(',\n')}\n${padding}}`;
  }
  if (typeof value === 'number') {
    return formatCanonicalNumber(value);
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
    return renderCompact(canonical);
  }
  return renderValue(canonical, indent, 0);
}

function renderCompact(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => renderCompact(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value).map((key) => `${JSON.stringify(key)}:${renderCompact(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  if (typeof value === 'number') {
    return formatCanonicalNumber(value);
  }
  return JSON.stringify(value);
}

/**
 * Serialize a JSON artifact with a trailing newline and no BOM / CR (the canonical file form).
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
 * SHA-256 of the canonical compact representation of a value.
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
 * Deterministic 32-character lowercase-hex identity, the shape `FAssetGuid` and every Maho
 * `.mworld` guid field uses. It is a pure SHA-256 truncation of the namespace + name pair, so the
 * same logical asset always resolves to the same guid across machines and runs.
 *
 * @param {string} namespace
 * @param {string} name
 * @returns {string}
 */
export function deterministicGuid32(namespace, name) {
  if (typeof namespace !== 'string' || typeof name !== 'string') {
    throw new TypeError('deterministicGuid32 requires string namespace and name');
  }
  return sha256(`maho-ue-bridge|guid-v1|${namespace}|${name}`).slice(0, 32);
}

/**
 * RFC 4122 version-5 UUID (SHA-1 based) from a stable namespace label and a stable name. Kept for
 * consumers that require the dashed external shape; internal Maho files use `deterministicGuid32`.
 *
 * @param {string} namespace
 * @param {string} name
 * @returns {string}
 */
export function deterministicGuidV5(namespace, name) {
  const namespaceBytes = UUID_PATTERN.test(namespace)
    ? Buffer.from(namespace.replaceAll('-', ''), 'hex')
    : createHash('sha256').update(`maho-ue-bridge:${namespace}`).digest().subarray(0, 16);
  const hash = createHash('sha1').update(namespaceBytes).update(Buffer.from(name, 'utf8')).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Deterministic 32-bit FNV-1a hash (seeds, procedural scatter, audit tokens).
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
 * Deterministic 64-bit FNV-1a hash rendered as 16 lowercase hex characters (the "fnv1a64-pair"
 * digest family used by `.mcluster` determinism blocks).
 *
 * @param {string} value
 * @returns {string}
 */
export function fnv1a64Hex(value) {
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  const bytes = Buffer.from(String(value), 'utf8');
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Convert arbitrary asset-facing text into a stable lowercase ASCII identifier.
 *
 * @param {string} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function slugify(value, fallback = 'asset') {
  const normalized = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return normalized.length > 0 ? normalized : fallback;
}

/**
 * Convert a name into a filesystem-safe PascalCase token (`SM_Brick_Wall` -> `SM_Brick_Wall`).
 *
 * @param {string} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function safeFileStem(value, fallback = 'Asset') {
  const stem = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/\.+$/, '');
  return stem.length > 0 ? stem : fallback;
}

/**
 * Deterministic PRNG (SplitMix32) for offline procedural fixtures. Never used for identities.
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
 * Round a float to a fixed number of decimals without producing `-0`.
 *
 * @param {number} value
 * @param {number} [decimals]
 * @returns {number}
 */
export function roundDecimal(value, decimals = 6) {
  if (!Number.isFinite(value)) {
    throw new TypeError('roundDecimal requires a finite number');
  }
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}
