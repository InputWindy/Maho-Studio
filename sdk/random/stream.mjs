// Counter-based random derivation for programmable game pipelines (C19).
//
// The construction is a keyed, stateless function:
//
//   identityBytes = len32P(utf8(algoVersion)) || len32P(utf8(projectSeed))
//                 || len32P(utf8(regionId)) || len32P(utf8(instanceId))
//                 || len32P(utf8(attributeId))
//   prk           = HMAC-SHA256(key = utf8(algoVersion + "/salt"), data = identityBytes)
//   block(i)      = HMAC-SHA256(key = prk, data = utf8(algoVersion + "/info") || uint64be(i))
//
// `prk` is the RFC 5869 HKDF-Extract step; block expansion is the RFC 2104
// HMAC-SHA256 pseudorandom function in counter mode with an explicit 64-bit
// big-endian block index. No state is shared between regions, instances or
// attributes: the value at draw i depends only on the identity and i. This is
// the Counter-Based RNG idea of Salmon et al. (SC'11, Random123) with an
// HKDF-Extract key schedule, chosen so a Python or C++ tool can reproduce every
// bit with the standard library alone.
//
// Uniform mapping follows the IEEE 754 53-bit rule
//   Number(uint64 >> 11n) / 9007199254740992
// which is exact in both JavaScript and Python because the numerator and the
// denominator are exactly representable doubles.

import { createHmac } from 'node:crypto';
import { canonicalDigest } from '../../src/core/canonical.mjs';
import {
  RANDOM_ALGO_VERSION,
  RandomError,
  assertStableId,
  normalizeIdentity,
} from './identity.mjs';

const textEncoder = new TextEncoder();
const SALT_BYTES = textEncoder.encode(`${RANDOM_ALGO_VERSION}/salt`);
const INFO_BYTES = textEncoder.encode(`${RANDOM_ALGO_VERSION}/info`);

const TWO_POW_64 = 1n << 64n;
const TWO_POW_53 = 9007199254740992;
const MIN_NORMAL_UNIFORM = 2 ** -53;
const MAX_ATTEMPTS = 16;
const MAX_NORMAL_DRAW_INDEX = Number.MAX_SAFE_INTEGER / 2 - 1;

export const RANDOM_SEED_BYTES = 32;
export const RANDOM_UNIFORM_SCALE = TWO_POW_53;

function fail(code, message) {
  throw new RandomError(code, message);
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function u32be(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function u64be(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
  return bytes;
}

function concatBytes(chunks) {
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeIdentity(identity) {
  const fields = [
    identity.algoVersion,
    identity.projectSeed,
    identity.regionId,
    identity.instanceId,
    identity.attributeId,
  ];
  const chunks = [];
  for (const field of fields) {
    const bytes = textEncoder.encode(field);
    chunks.push(u32be(bytes.length), bytes);
  }
  return concatBytes(chunks);
}

// Public, byte-exact encoding of the identity inputs. Exposed so a Python or
// C++ implementation can be compared at the byte level before any HMAC runs.
export function encodeIdentityBytes(spec) {
  return encodeIdentity(normalizeIdentity(spec));
}

export function assertDrawIndex(drawIndex) {
  if (typeof drawIndex !== 'number' || !Number.isSafeInteger(drawIndex) || drawIndex < 0) {
    fail(
      'random.draw-index',
      'drawIndex must be a non-negative safe integer; a floating, negative or BigInt index has no stable block',
    );
  }
  return drawIndex;
}

function contextOf(spec) {
  const identity = normalizeIdentity(spec);
  return {
    identity,
    prk: new Uint8Array(hmacSha256(SALT_BYTES, encodeIdentity(identity))),
  };
}

function blockOf(context, drawIndex, suffix = null) {
  assertDrawIndex(drawIndex);
  const message = suffix === null
    ? concatBytes([INFO_BYTES, u64be(drawIndex)])
    : concatBytes([INFO_BYTES, u64be(drawIndex), suffix]);
  return new Uint8Array(hmacSha256(context.prk, message));
}

function readUint64(block) {
  return new DataView(block.buffer, block.byteOffset, block.byteLength).getBigUint64(0, false);
}

function readUint32(block, offset) {
  return new DataView(block.buffer, block.byteOffset, block.byteLength).getUint32(offset, false);
}

function unitFloatOf(block) {
  return Number(readUint64(block) >> 11n) / TWO_POW_53;
}

// HKDF-Extract output for the identity: the 32-byte seed every draw expands
// from. Python counterpart: hmac.new(salt, identity_bytes, hashlib.sha256).
export function deriveSeedBytes(spec) {
  return contextOf(spec).prk;
}

export function deriveUint64(spec, drawIndex = 0) {
  return readUint64(blockOf(contextOf(spec), drawIndex));
}

export function deriveUint32(spec, drawIndex = 0) {
  return readUint32(blockOf(contextOf(spec), drawIndex), 8);
}

export function deriveUnitFloat(spec, drawIndex = 0) {
  return unitFloatOf(blockOf(contextOf(spec), drawIndex));
}

function assertFiniteRange(min, max, label) {
  if (typeof min !== 'number' || !Number.isFinite(min)) {
    fail('random.range', `${label} minimum must be a finite number`);
  }
  if (typeof max !== 'number' || !Number.isFinite(max)) {
    fail('random.range', `${label} maximum must be a finite number`);
  }
  if (!(max > min)) {
    fail('random.range', `${label} maximum must be greater than the minimum`);
  }
}

function assertIntegerRange(min, max) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
    fail('random.int-range', 'deriveIntRange bounds must be safe integers');
  }
  if (max < min) fail('random.int-range', 'deriveIntRange maximum must not be below the minimum');
}

// Half-open real interval [min, max) in exact arithmetic. IEEE 754 rounding of
// min + (max - min) * u can round onto max for extreme magnitudes; callers that
// need a hard endpoint should use deriveIntRange.
export function deriveRange(spec, min, max, drawIndex = 0) {
  assertFiniteRange(min, max, 'deriveRange');
  return min + (max - min) * deriveUnitFloat(spec, drawIndex);
}

// Unbiased inclusive integer in [min, max] by 64-bit rejection sampling. Retries
// use a purpose-separated HMAC suffix, so they never consume another attribute's
// block and the result stays a pure function of (identity, drawIndex).
function intRangeOf(context, min, max, drawIndex) {
  assertIntegerRange(min, max);
  const spanNumber = max - min + 1;
  if (!Number.isSafeInteger(spanNumber)) {
    fail('random.int-range', 'deriveIntRange span must be a safe integer count');
  }
  const span = BigInt(spanNumber);
  if (span === 1n) {
    assertDrawIndex(drawIndex);
    return min;
  }
  const limit = TWO_POW_64 - (TWO_POW_64 % span);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const block = blockOf(context, drawIndex, u32be(attempt));
    const value = readUint64(block);
    if (value < limit) {
      return min + Number(value % span);
    }
  }
  fail(
    'random.int-range-exhausted',
    `deriveIntRange exhausted ${MAX_ATTEMPTS} rejection attempts for span ${span.toString()}`,
  );
}

export function deriveIntRange(spec, min, max, drawIndex = 0) {
  return intRangeOf(contextOf(spec), min, max, drawIndex);
}

// Box-Muller with two fixed uniforms per normal draw: u1 at block 2i, u2 at
// block 2i + 1. A zero u1 is replaced by 2^-53 so the consumption contract never
// changes. Transcendentals are libm last-ulp sensitive, so normals are
// reproducible within a documented tolerance rather than bit-exact across
// languages; the integer and unit-float vectors remain bit-exact.
function normalOf(context, drawIndex) {
  assertDrawIndex(drawIndex);
  if (drawIndex > MAX_NORMAL_DRAW_INDEX) {
    fail('random.draw-index', `deriveNormal drawIndex must be at most ${MAX_NORMAL_DRAW_INDEX}`);
  }
  const u1 = unitFloatOf(blockOf(context, drawIndex * 2));
  const u2 = unitFloatOf(blockOf(context, drawIndex * 2 + 1));
  const uniform = u1 === 0 ? MIN_NORMAL_UNIFORM : u1;
  return Math.sqrt(-2 * Math.log(uniform)) * Math.cos(2 * Math.PI * u2);
}

export function deriveNormal(spec, drawIndex = 0) {
  return normalOf(contextOf(spec), drawIndex);
}

export function createAttributeStream(spec) {
  const context = contextOf(spec);
  let cursor = 0;
  const stream = {
    identity: context.identity,
    get drawIndex() {
      return cursor;
    },
    nextUint32() {
      const value = readUint32(blockOf(context, cursor), 8);
      cursor += 1;
      return value;
    },
    nextUint64() {
      const value = readUint64(blockOf(context, cursor));
      cursor += 1;
      return value;
    },
    nextUnitFloat() {
      const value = unitFloatOf(blockOf(context, cursor));
      cursor += 1;
      return value;
    },
    nextRange(min, max) {
      assertFiniteRange(min, max, 'nextRange');
      const value = min + (max - min) * unitFloatOf(blockOf(context, cursor));
      cursor += 1;
      return value;
    },
    nextIntRange(min, max) {
      const value = intRangeOf(context, min, max, cursor);
      cursor += 1;
      return value;
    },
    nextNormal() {
      const value = normalOf(context, cursor);
      cursor += 1;
      return value;
    },
    skip(count = 1) {
      if (!Number.isSafeInteger(count) || count < 0) {
        fail('random.draw-index', 'skip count must be a non-negative safe integer');
      }
      cursor += count;
      return cursor;
    },
    reset() {
      cursor = 0;
      return cursor;
    },
    peek(drawIndex, drawType = 'unitFloat') {
      const index = assertDrawIndex(drawIndex);
      if (drawType === 'unitFloat') return unitFloatOf(blockOf(context, index));
      if (drawType === 'uint64') return readUint64(blockOf(context, index));
      if (drawType === 'uint32') return readUint32(blockOf(context, index), 8);
      return fail('random.draw-type', `unknown drawType ${JSON.stringify(drawType)}`);
    },
  };
  return Object.freeze(stream);
}

function compareAscii(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function assertPlainObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('random.summary', `${path} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail('random.summary', `${path} must be a plain object`);
  }
}

function normalizeTransformValue(value, path, depth = 0) {
  if (depth > 16) fail('random.summary-transform', `${path} is nested too deeply`);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      fail('random.summary-transform', `${path} must be a finite number`);
    }
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) {
        fail('random.summary-transform', `${path}[${index}] is a hole; transforms must be dense`);
      }
      out.push(normalizeTransformValue(value[index], `${path}[${index}]`, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      fail('random.summary-transform', `${path} must be a plain object`);
    }
    const out = {};
    for (const key of Object.keys(value).sort(compareAscii)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        fail('random.summary-transform', `${path}.${key} must be a data property`);
      }
      out[key] = normalizeTransformValue(value[key], `${path}.${key}`, depth + 1);
    }
    return out;
  }
  fail('random.summary-transform', `${path} must be a number, a dense array or a plain object`);
}

const SUMMARY_INSTANCE_KEYS = Object.freeze([
  'regionId',
  'instanceId',
  'transform',
  'displayName',
  'traversalIndex',
]);

function normalizeSummaryInstance(instance, index) {
  const path = `instances[${index}]`;
  assertPlainObject(instance, path);
  for (const key of Object.keys(instance)) {
    if (!SUMMARY_INSTANCE_KEYS.includes(key)) {
      fail('random.summary-field', `${path}.${key} is not part of a stable region summary`);
    }
  }
  for (const key of ['regionId', 'instanceId', 'transform']) {
    if (!Object.prototype.hasOwnProperty.call(instance, key)) {
      fail('random.summary-field', `${path}.${key} is required`);
    }
  }
  const regionId = assertStableId(instance.regionId, `${path}.regionId`);
  const instanceId = assertStableId(instance.instanceId, `${path}.instanceId`);
  const transform = normalizeTransformValue(instance.transform, `${path}.transform`);
  return { regionId, instanceId, transform };
}

export function summarizeRegionTransforms(instances) {
  if (!Array.isArray(instances)) {
    fail('random.summary', 'summarizeRegionTransforms expects an array of instances');
  }
  const byRegion = new Map();
  const seen = new Set();
  for (let index = 0; index < instances.length; index += 1) {
    const entry = normalizeSummaryInstance(instances[index], index);
    const key = `${entry.regionId}\u0000${entry.instanceId}`;
    if (seen.has(key)) {
      fail(
        'random.summary-duplicate-instance',
        `region ${entry.regionId} contains instance ${entry.instanceId} more than once`,
      );
    }
    seen.add(key);
    if (!byRegion.has(entry.regionId)) byRegion.set(entry.regionId, []);
    byRegion.get(entry.regionId).push({
      instanceId: entry.instanceId,
      transformDigest: canonicalDigest({ instanceId: entry.instanceId, transform: entry.transform }),
    });
  }

  const regionIds = [...byRegion.keys()].sort(compareAscii);
  const regions = [];
  let instanceCount = 0;
  for (const regionId of regionIds) {
    const entries = byRegion.get(regionId);
    entries.sort((left, right) => compareAscii(left.instanceId, right.instanceId));
    const frozenEntries = Object.freeze(
      entries.map((entry) => Object.freeze({
        instanceId: entry.instanceId,
        transformDigest: entry.transformDigest,
      })),
    );
    const regionDigest = canonicalDigest({
      regionId,
      instances: frozenEntries.map((entry) => ({
        instanceId: entry.instanceId,
        transformDigest: entry.transformDigest,
      })),
    });
    instanceCount += frozenEntries.length;
    regions.push(Object.freeze({
      regionId,
      instanceCount: frozenEntries.length,
      instances: frozenEntries,
      regionDigest,
    }));
  }
  const summaryDigest = canonicalDigest({
    regions: regions.map((region) => ({ regionId: region.regionId, regionDigest: region.regionDigest })),
  });
  return Object.freeze({
    regionIds: Object.freeze(regionIds),
    regions: Object.freeze(regions),
    instanceCount,
    summaryDigest,
  });
}

function assertRegionSummary(region, path) {
  assertPlainObject(region, path);
  if (typeof region.regionId !== 'string') fail('random.summary', `${path}.regionId must be a string`);
  if (!Array.isArray(region.instances)) fail('random.summary', `${path}.instances must be an array`);
  for (let index = 0; index < region.instances.length; index += 1) {
    const entry = region.instances[index];
    assertPlainObject(entry, `${path}.instances[${index}]`);
    if (typeof entry.instanceId !== 'string') {
      fail('random.summary', `${path}.instances[${index}].instanceId must be a string`);
    }
    if (typeof entry.transformDigest !== 'string') {
      fail('random.summary', `${path}.instances[${index}].transformDigest must be a string`);
    }
  }
  if (typeof region.regionDigest !== 'string') fail('random.summary', `${path}.regionDigest must be a string`);
}

function indexRegions(summary, label) {
  assertPlainObject(summary, label);
  if (!Array.isArray(summary.regions)) fail('random.summary', `${label}.regions must be an array`);
  const map = new Map();
  for (let index = 0; index < summary.regions.length; index += 1) {
    const region = summary.regions[index];
    assertRegionSummary(region, `${label}.regions[${index}]`);
    if (map.has(region.regionId)) {
      fail('random.summary', `${label} lists region ${region.regionId} more than once`);
    }
    map.set(region.regionId, region);
  }
  return map;
}

function digestMap(region) {
  const map = new Map();
  for (const entry of region.instances) map.set(entry.instanceId, entry.transformDigest);
  return map;
}

export function diffRegionSummaries(before, after) {
  const beforeMap = indexRegions(before, 'before');
  const afterMap = indexRegions(after, 'after');
  const regionIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort(compareAscii);

  const unchangedRegionIds = [];
  const changedRegionIds = [];
  const regions = [];
  let unchangedInstanceCount = 0;
  let changedInstanceCount = 0;

  for (const regionId of regionIds) {
    const beforeRegion = beforeMap.get(regionId) ?? null;
    const afterRegion = afterMap.get(regionId) ?? null;
    const stable = beforeRegion !== null && afterRegion !== null
      && beforeRegion.regionDigest === afterRegion.regionDigest;

    if (stable) {
      unchangedRegionIds.push(regionId);
      unchangedInstanceCount += beforeRegion.instances.length;
      regions.push(Object.freeze({
        regionId,
        statusType: 'Unchanged',
        beforeDigest: beforeRegion.regionDigest,
        afterDigest: afterRegion.regionDigest,
        addedInstanceIds: Object.freeze([]),
        removedInstanceIds: Object.freeze([]),
        changedInstanceIds: Object.freeze([]),
        instanceDiffs: Object.freeze([]),
      }));
      continue;
    }

    changedRegionIds.push(regionId);
    const beforeInstances = beforeRegion === null ? new Map() : digestMap(beforeRegion);
    const afterInstances = afterRegion === null ? new Map() : digestMap(afterRegion);
    const addedInstanceIds = [];
    const removedInstanceIds = [];
    const changedInstanceIds = [];
    const instanceDiffs = [];

    for (const instanceId of [...afterInstances.keys()].sort(compareAscii)) {
      const beforeDigest = beforeInstances.has(instanceId) ? beforeInstances.get(instanceId) : null;
      const afterDigest = afterInstances.get(instanceId);
      if (beforeDigest === null) {
        addedInstanceIds.push(instanceId);
        instanceDiffs.push(Object.freeze({
          instanceId,
          changeType: 'Added',
          beforeDigest: null,
          afterDigest,
        }));
      } else if (beforeDigest !== afterDigest) {
        changedInstanceIds.push(instanceId);
        instanceDiffs.push(Object.freeze({
          instanceId,
          changeType: 'TransformChanged',
          beforeDigest,
          afterDigest,
        }));
      } else {
        unchangedInstanceCount += 1;
      }
    }
    for (const instanceId of [...beforeInstances.keys()].sort(compareAscii)) {
      if (afterInstances.has(instanceId)) continue;
      removedInstanceIds.push(instanceId);
      instanceDiffs.push(Object.freeze({
        instanceId,
        changeType: 'Removed',
        beforeDigest: beforeInstances.get(instanceId),
        afterDigest: null,
      }));
    }

    changedInstanceCount += instanceDiffs.length;
    const statusType = beforeRegion === null ? 'Added' : afterRegion === null ? 'Removed' : 'Changed';
    regions.push(Object.freeze({
      regionId,
      statusType,
      beforeDigest: beforeRegion === null ? null : beforeRegion.regionDigest,
      afterDigest: afterRegion === null ? null : afterRegion.regionDigest,
      addedInstanceIds: Object.freeze(addedInstanceIds),
      removedInstanceIds: Object.freeze(removedInstanceIds),
      changedInstanceIds: Object.freeze(changedInstanceIds),
      instanceDiffs: Object.freeze(instanceDiffs),
    }));
  }

  return Object.freeze({
    statusType: changedRegionIds.length === 0 ? 'Unchanged' : 'Changed',
    regionIds: Object.freeze(regionIds),
    unchangedRegionIds: Object.freeze(unchangedRegionIds),
    changedRegionIds: Object.freeze(changedRegionIds),
    regions: Object.freeze(regions),
    unchangedRegions: unchangedRegionIds.length,
    changedRegions: changedRegionIds.length,
    unchangedInstanceCount,
    changedInstanceCount,
  });
}
