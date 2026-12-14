// Registry-local validation, canonical ordering and immutability helpers.
//
// Contract definitions are validated by src/core. The host control-plane types
// PluginManifest, Offer and Provider have no exported core validator, so their
// closed-object rules are stated once here and reused by assembly, resolution
// and the capability snapshot.

import { assertWellFormedString } from '../core/canonical.mjs';
import {
  isValidDigest,
  isValidId,
  isValidSet,
  isValidVersion,
} from '../core/validators.mjs';
import { PROTOCOL_V1, AVAILABILITY_TYPES } from '../core/constants.mjs';
import { CODES } from './codes.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

// Evaluation stages. The first four precede candidate matching; the remainder
// follow the frozen order contract -> features -> environment -> authorization
// -> pin, with compatibility between contract identity and features.
export const STAGE_TYPES = Object.freeze([
  'Assembly',
  'Catalog',
  'Need',
  'Contract',
  'Compatibility',
  'Features',
  'Environment',
  'Authorization',
  'Pin',
  'Semantics',
]);

export class RegistryError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
    this.severityType = options.severityType ?? 'Error';
    if (options.port !== undefined) this.port = options.port;
    if (options.requirementId !== undefined) this.requirementId = options.requirementId;
    if (options.verdictType !== undefined) this.verdictType = options.verdictType;
  }
}

export function fail(code, message, options) {
  throw new RegistryError(code, message, options);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Dictionaries keyed by protocol names are built with a null prototype. The
// current Id grammar already forbids "__proto__" (an Id starts with a letter or
// digit), so this is defence in depth: a widened grammar or a future key type
// can never reach an inherited setter, and canonical JSON accepts the object.
export function dictionary() {
  return Object.create(null);
}

export function assertObject(value, path) {
  if (!isPlainObject(value)) fail(CODES.object, `${path} must be a plain object`);
  return value;
}

export function assertClosedObject(object, required, optional, path) {
  assertObject(object, path);
  const allowed = new Set([...required, ...optional]);
  if (Object.getOwnPropertySymbols(object).length > 0) {
    fail(CODES.symbolField, `${path} has symbol-keyed properties`);
  }
  for (const key of Object.getOwnPropertyNames(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) {
      fail(CODES.accessor, `${path}.${key} uses an accessor property`);
    }
    if (!allowed.has(key)) fail(CODES.unknownField, `${path} has unknown field "${key}"`);
  }
  for (const key of required) {
    if (!hasOwn.call(object, key)) {
      fail(CODES.missingField, `${path} is missing required field "${key}"`);
    }
  }
  for (const key of optional) {
    if (hasOwn.call(object, key) && object[key] === null) {
      fail(CODES.nullField, `${path}.${key} must be omitted instead of null`);
    }
  }
  return object;
}

export function assertArray(value, path) {
  if (!Array.isArray(value)) fail(CODES.array, `${path} must be an array`);
  return value;
}

export function assertString(value, path, options = {}) {
  if (typeof value !== 'string') fail(CODES.string, `${path} must be a string`);
  try {
    assertWellFormedString(value, path);
  } catch (error) {
    fail(CODES.string, error.message);
  }
  if (options.nonEmpty && value.length === 0) fail(CODES.string, `${path} must not be empty`);
  return value;
}

export function assertIdValue(value, path) {
  if (!isValidId(value)) {
    fail(CODES.id, `${path} must be an ASCII identifier (letters, digits, dot, underscore, hyphen)`);
  }
  return value;
}

export function assertVersionValue(value, path) {
  if (!isValidVersion(value)) fail(CODES.version, `${path} must be a version without leading zeros`);
  return value;
}

export function assertDigestValue(value, path) {
  if (!isValidDigest(value)) {
    fail(CODES.digest, `${path} must be "sha256:" followed by 64 lowercase hex digits`);
  }
  return value;
}

// Collection fields in the frozen protocol are ordered sets. The registry only
// rejects; it never silently reorders a protocol array before digesting it.
export function assertIdSet(value, path, code = CODES.set) {
  if (!Array.isArray(value)) fail(code, `${path} must be an array`);
  if (!isValidSet(value)) fail(code, `${path} must be ASCII ascending, without duplicates`);
  for (const [index, item] of value.entries()) assertIdValue(item, `${path}[${index}]`);
  return value;
}

// Registry-local metadata has no wire form, so its set fields are normalised
// instead of rejected. Sorting uses UTF-16 code units, exactly like JCS.
export function normalizeStringSet(value, path, code = CODES.set) {
  if (!Array.isArray(value)) fail(code, `${path} must be an array`);
  const seen = new Set();
  for (const [index, item] of value.entries()) {
    assertString(item, `${path}[${index}]`, { nonEmpty: true });
    if (!/^[\x21-\x7e]+$/.test(item)) {
      fail(code, `${path}[${index}] must be printable ASCII without spaces`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
  }
  return [...seen].sort();
}

export function assertRef(value, path) {
  assertClosedObject(value, ['id', 'version', 'digest'], [], path);
  assertIdValue(value.id, `${path}.id`);
  assertVersionValue(value.version, `${path}.version`);
  assertDigestValue(value.digest, `${path}.digest`);
  return value;
}

export function assertProvider(value, path) {
  assertClosedObject(value, ['manifest', 'packageDigest', 'offerId', 'environment'], [], path);
  assertDigestValue(value.manifest, `${path}.manifest`);
  assertDigestValue(value.packageDigest, `${path}.packageDigest`);
  assertIdValue(value.offerId, `${path}.offerId`);
  assertDigestValue(value.environment, `${path}.environment`);
  return value;
}

export function assertProtocols(value, path) {
  assertArray(value, path);
  const seen = new Set();
  for (const [index, protocol] of value.entries()) {
    assertString(protocol, `${path}[${index}]`, { nonEmpty: true });
    if (!/^[\x21-\x7e]+$/.test(protocol)) {
      fail(CODES.protocolUnsupported, `${path}[${index}] must be printable ASCII without spaces`);
    }
    if (seen.has(protocol)) fail(CODES.protocolUnsupported, `${path} repeats "${protocol}"`);
    seen.add(protocol);
  }
  if (!seen.has(PROTOCOL_V1)) {
    fail(CODES.protocolUnsupported, `${path} must list ${PROTOCOL_V1}`);
  }
  return value;
}

export function definitionKey(definition) {
  return `${definition.id}@${definition.version}`;
}

export function manifestKey(manifest) {
  return `${manifest.pluginId}@${manifest.version}`;
}

export function operatorKey(reference) {
  return `${reference.id}@${reference.version}`;
}

export function refsEqual(left, right) {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

// A binding identity is what a host means by "the same registration": one offer
// of one manifest staged in one environment. The package digest is part of the
// full key but not of the identity, so a rebuilt package under an unchanged
// environment is an ambiguity, not two legitimate providers.
export function providerIdentity(provider) {
  return `${provider.offerId}|${provider.manifest}|${provider.environment}`;
}

export function providerKey(provider) {
  return `${providerIdentity(provider)}|${provider.packageDigest}`;
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function compareProviders(left, right) {
  return (
    compareText(left.offerId, right.offerId) ||
    compareText(left.manifest, right.manifest) ||
    compareText(left.environment, right.environment) ||
    compareText(left.packageDigest, right.packageDigest)
  );
}

export function sortProviders(providers) {
  return [...providers].sort(compareProviders);
}

export function compareDefinitions(left, right) {
  return compareText(left.id, right.id) || compareText(left.version, right.version);
}

export function cloneData(value) {
  return structuredClone(value);
}

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

export function diagnosticOf(error) {
  if (!(error instanceof RegistryError)) throw error;
  const diagnostic = {
    code: error.code,
    severityType: error.severityType,
    message: error.message,
  };
  if (error.port !== undefined) diagnostic.port = error.port;
  return diagnostic;
}

export function gateOf(error, stageType, verdictType) {
  if (!(error instanceof RegistryError)) throw error;
  const gate = {
    stageType,
    code: error.code,
    verdictType: error.verdictType ?? verdictType,
    severityType: error.severityType,
    message: error.message,
  };
  if (error.port !== undefined) gate.port = error.port;
  if (error.requirementId !== undefined) gate.requirementId = error.requirementId;
  return gate;
}

export function exclusionOf(error, provider, stageType) {
  if (!(error instanceof RegistryError)) throw error;
  const exclusion = {
    provider,
    providerKey: providerKey(provider),
    stageType,
    verdictType: error.verdictType ?? 'Unknown',
    code: error.code,
    message: error.message,
    diagnostic: diagnosticOf(error),
  };
  if (error.port !== undefined) exclusion.port = error.port;
  if (error.requirementId !== undefined) exclusion.requirementId = error.requirementId;
  return exclusion;
}

export function compareExclusions(left, right) {
  const leftStage = STAGE_TYPES.indexOf(left.stageType);
  const rightStage = STAGE_TYPES.indexOf(right.stageType);
  if (leftStage !== rightStage) return leftStage - rightStage;
  return (
    compareText(left.providerKey ?? '', right.providerKey ?? '') ||
    compareText(left.code, right.code) ||
    compareText(left.message, right.message)
  );
}

// Probe results are host observations, not registrations. They are normalised
// into one index keyed by offer and environment; two observations that
// disagree are recorded as a genuine ambiguity, never silently reduced to one.
export function normalizeProbes(probes, path = '$options.probes') {
  const byKey = new Map();
  const invalid = [];
  if (!Array.isArray(probes)) {
    invalid.push(new RegistryError(CODES.probeInvalid, `${path} must be an array`));
    return { byKey, invalid };
  }
  for (const [position, probe] of probes.entries()) {
    const probePath = `${path}[${position}]`;
    try {
      assertClosedObject(
        probe,
        ['offerId', 'availabilityType', 'environment', 'diagnostics'],
        [],
        probePath,
      );
      assertIdValue(probe.offerId, `${probePath}.offerId`);
      assertDigestValue(probe.environment, `${probePath}.environment`);
      if (!AVAILABILITY_TYPES.includes(probe.availabilityType)) {
        fail(
          CODES.probeInvalid,
          `${probePath}.availabilityType must be one of ${AVAILABILITY_TYPES.join(', ')}`,
        );
      }
      if (!Array.isArray(probe.diagnostics)) {
        fail(CODES.probeInvalid, `${probePath}.diagnostics must be an array`);
      }
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      invalid.push(error);
      continue;
    }
    const key = `${probe.offerId}|${probe.environment}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        availabilityType: probe.availabilityType,
        diagnostics: probe.diagnostics,
      });
      continue;
    }
    if (existing.availabilityType !== probe.availabilityType) {
      byKey.set(key, { availabilityType: 'Conflicted', diagnostics: existing.diagnostics });
    }
  }
  return { byKey, invalid };
}
