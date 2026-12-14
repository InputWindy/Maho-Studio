// Stable identity for programmable random streams (work order C19).
//
// Every random value is a pure function of
//   (algoVersion, projectSeed, regionId, instanceId, attributeId, drawIndex).
// A display name, a world position, a traversal order or the number of local
// candidates on this run are not identity. This module rejects those inputs
// before they can reach a derivation, so isolation is a property of the key
// space rather than a promise about call order.

import {
  assertWellFormedString,
  canonicalDigest,
  CanonicalizationError,
} from '../../src/core/canonical.mjs';

export const RANDOM_ALGO_VERSION = 'studio.random.hkdf-sha256-counter/1.0';
export const SUPPORTED_RANDOM_ALGO_VERSIONS = Object.freeze([RANDOM_ALGO_VERSION]);

export class RandomError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'RandomError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class DuplicateIdentityKey extends RandomError {
  constructor(message, details = undefined) {
    super('random.duplicate-identity-key', message, details);
    this.name = 'DuplicateIdentityKey';
  }
}

function fail(code, message) {
  throw new RandomError(code, message);
}

const hasOwn = Object.prototype.hasOwnProperty;

const IDENTITY_FIELDS = Object.freeze([
  'algoVersion',
  'projectSeed',
  'regionId',
  'instanceId',
  'attributeId',
]);

// An instance is one stable object in a region; its attribute streams are
// separate views of the same instance, so the instance key excludes attributeId.
const INSTANCE_FIELDS = Object.freeze([
  'algoVersion',
  'projectSeed',
  'regionId',
  'instanceId',
]);

// Stable ASCII identifier: starts with a letter, then letters, digits and the
// three separators. A leading digit is rejected because "0", "3" or "12" are
// indistinguishable from traversal indices and coordinate components.
const STABLE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const DECIMAL_EMBEDDED_PATTERN = /(?:^|[-_.])\d+\.\d+/;

// Names that describe presentation, placement or this run's visit order. None
// of them may appear as an identity key.
const UNSTABLE_IDENTITY_KEYS = Object.freeze([
  'displayName',
  'display_name',
  'name',
  'position',
  'coord',
  'coords',
  'coordinates',
  'translation',
  'rotation',
  'scale',
  'transform',
  'traversalIndex',
  'traversalOrder',
  'iterationIndex',
  'loopIndex',
  'index',
  'order',
]);

// Markers inside an identifier value that betray a presentation or traversal
// identity even when the caller used a plausible key name.
const UNSTABLE_ID_MARKERS = Object.freeze([
  'displayname',
  'display-name',
  'traversal',
  'coordinate',
  'coords',
  'unnamed',
  'temporary',
  'placeholder',
  'tmp-',
  'default',
]);

const MAX_PROJECT_SEED_LENGTH = 512;
const MAX_STABLE_ID_LENGTH = 128;

function assertPlainObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('random.identity-spec', `${path} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail('random.identity-spec', `${path} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail('random.identity-spec', `${path} must not use symbol keys`);
  }
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !hasOwn.call(descriptor, 'value')) {
      fail('random.identity-spec', `${path}.${key} must be a data property`);
    }
  }
}

function assertProjectSeed(value) {
  if (typeof value !== 'string') {
    fail('random.project-seed', 'projectSeed must be a string (a stable project identifier or a digest)');
  }
  if (value.length === 0) fail('random.project-seed-empty', 'projectSeed must not be empty');
  if (value.length > MAX_PROJECT_SEED_LENGTH) {
    fail('random.project-seed', `projectSeed must be at most ${MAX_PROJECT_SEED_LENGTH} characters`);
  }
  try {
    assertWellFormedString(value, 'projectSeed');
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      fail('random.project-seed', `projectSeed must be well-formed UTF-16: ${error.message}`);
    }
    throw error;
  }
  if (value.trim() !== value) {
    fail('random.project-seed', 'projectSeed must not start or end with whitespace');
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      fail('random.project-seed', 'projectSeed must not contain control characters');
    }
  }
}

export function assertStableId(value, path = 'id') {
  if (typeof value !== 'string') {
    fail('random.identity-type', `${path} must be a string`);
  }
  if (value.length === 0) {
    fail('random.identity-empty', `${path} must not be empty`);
  }
  if (value.length > MAX_STABLE_ID_LENGTH) {
    fail('random.identity-format', `${path} must be at most ${MAX_STABLE_ID_LENGTH} characters`);
  }
  if (value !== value.trim() || /\s/.test(value)) {
    fail('random.identity-whitespace', `${path} must not contain whitespace`);
  }
  const lowered = value.toLowerCase();
  for (const marker of UNSTABLE_ID_MARKERS) {
    if (lowered.includes(marker)) {
      fail(
        'random.identity-unstable-marker',
        `${path} contains the presentation or traversal marker "${marker}"; stable identity must not be derived from how an object is shown or visited`,
      );
    }
  }
  if (!STABLE_ID_PATTERN.test(value)) {
    fail(
      'random.identity-format',
      `${path} must match /^[A-Za-z][A-Za-z0-9._-]{0,127}$/ beginning with an ASCII letter; numeric-only or punctuated values are indistinguishable from traversal indices and coordinate components`,
    );
  }
  if (DECIMAL_EMBEDDED_PATTERN.test(value)) {
    fail(
      'random.identity-coordinate',
      `${path} looks like a coordinate component; world position must never become a stable identity`,
    );
  }
  return value;
}

// Guard against passing presentation, placement or traversal data where a
// stable identity is expected. It is deliberately structural: it inspects the
// key names and the shape of the values, not a caller's intent.
export function assertNoUnstableIdentityKeys(spec) {
  assertPlainObject(spec, 'spec');
  for (const key of Object.keys(spec)) {
    if (UNSTABLE_IDENTITY_KEYS.includes(key)) {
      fail(
        'random.unstable-identity-key',
        `spec.${key} is a display, placement or traversal field; it must never take part in a stable identity key`,
      );
    }
    const value = spec[key];
    if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
      fail(
        'random.unstable-identity-value',
        `spec.${key} must be a string; arrays and objects are positional data, not stable identity`,
      );
    }
  }
  return spec;
}

export function normalizeIdentity(spec) {
  assertPlainObject(spec, 'spec');
  assertNoUnstableIdentityKeys(spec);
  for (const key of Object.keys(spec)) {
    if (!IDENTITY_FIELDS.includes(key)) {
      fail('random.unknown-identity-key', `spec.${key} is not part of a stable identity key`);
    }
  }
  for (const field of IDENTITY_FIELDS) {
    if (!hasOwn.call(spec, field)) {
      fail('random.identity-missing', `spec.${field} is required`);
    }
  }
  if (spec.algoVersion !== RANDOM_ALGO_VERSION) {
    fail(
      'random.algo-version',
      `algoVersion ${JSON.stringify(spec.algoVersion)} is not supported; expected ${RANDOM_ALGO_VERSION}`,
    );
  }
  assertProjectSeed(spec.projectSeed);
  assertStableId(spec.regionId, 'spec.regionId');
  assertStableId(spec.instanceId, 'spec.instanceId');
  assertStableId(spec.attributeId, 'spec.attributeId');

  return Object.freeze({
    algoVersion: RANDOM_ALGO_VERSION,
    projectSeed: spec.projectSeed,
    regionId: spec.regionId,
    instanceId: spec.instanceId,
    attributeId: spec.attributeId,
  });
}

function normalizeInstanceIdentity(spec) {
  const identity = normalizeIdentity(spec);
  const instance = {};
  for (const field of INSTANCE_FIELDS) instance[field] = identity[field];
  return Object.freeze(instance);
}

export function identityKey(spec) {
  return canonicalDigest(normalizeIdentity(spec));
}

export function instanceIdentityKey(spec) {
  return canonicalDigest(normalizeInstanceIdentity(spec));
}

// A registry catches two objects claiming the same stable instance key. The key
// excludes attributeId on purpose: one instance legitimately owns many
// independent attribute streams, and a repeated instance is a real duplicate.
export function createInstanceRegistry() {
  const entries = new Map();
  const registry = {
    register(spec) {
      const instance = normalizeInstanceIdentity(spec);
      const key = canonicalDigest(instance);
      if (entries.has(key)) {
        throw new DuplicateIdentityKey(
          `Duplicate stable instance key ${key} for region ${instance.regionId} instance ${instance.instanceId}`,
          { key, instance, existing: entries.get(key) },
        );
      }
      entries.set(key, instance);
      return key;
    },
    has(spec) {
      return entries.has(canonicalDigest(normalizeInstanceIdentity(spec)));
    },
    keys() {
      return Object.freeze([...entries.keys()].sort());
    },
    get size() {
      return entries.size;
    },
  };
  return Object.freeze(registry);
}

export { IDENTITY_FIELDS, INSTANCE_FIELDS, STABLE_ID_PATTERN, UNSTABLE_IDENTITY_KEYS };
