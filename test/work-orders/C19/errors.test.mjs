// Negative case 2: every unsupported identity, duplicate key, unstable field and
// invalid numeric argument must be rejected with a precise structured error.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DuplicateIdentityKey,
  RANDOM_ALGO_VERSION,
  RANDOM_STANDARD_VECTORS,
  RandomError,
  assertNoUnstableIdentityKeys,
  createAttributeStream,
  createInstanceRegistry,
  deriveIntRange,
  deriveRange,
  deriveSeedBytes,
  deriveUint64,
  diffRegionSummaries,
  identityKey,
  instanceIdentityKey,
  normalizeIdentity,
  summarizeRegionTransforms,
} from '../../../sdk/random/index.mjs';

const BASE = Object.freeze({
  algoVersion: RANDOM_ALGO_VERSION,
  projectSeed: 'cloud-bridge-world-tree/c1-c2',
  regionId: 'far-island',
  instanceId: 'island-plant-0001',
  attributeId: 'scatter.yaw',
});

function specWith(overrides) {
  return { ...BASE, ...overrides };
}

function expectCode(action, code) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof RandomError, `expected RandomError, received ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('negative: a missing identity field is rejected and names the field', () => {
  for (const field of ['algoVersion', 'projectSeed', 'regionId', 'instanceId', 'attributeId']) {
    const spec = { ...BASE };
    delete spec[field];
    expectCode(() => normalizeIdentity(spec), 'random.identity-missing');
  }
});

test('negative: empty, whitespace, numeric-only and coordinate-like identifiers are rejected', () => {
  expectCode(() => normalizeIdentity(specWith({ regionId: '' })), 'random.identity-empty');
  expectCode(() => normalizeIdentity(specWith({ instanceId: '   ' })), 'random.identity-whitespace');
  expectCode(() => normalizeIdentity(specWith({ regionId: ' far-island' })), 'random.identity-whitespace');
  expectCode(() => normalizeIdentity(specWith({ instanceId: '0001' })), 'random.identity-format');
  expectCode(() => normalizeIdentity(specWith({ regionId: 'a'.repeat(129) })), 'random.identity-format');
  expectCode(() => normalizeIdentity(specWith({ instanceId: 'island-plant-1.5' })), 'random.identity-coordinate');
  expectCode(() => normalizeIdentity(specWith({ regionId: 'displayname-region' })), 'random.identity-unstable-marker');
  expectCode(() => normalizeIdentity(specWith({ attributeId: 'traversal-index' })), 'random.identity-unstable-marker');
  expectCode(() => normalizeIdentity(specWith({ regionId: 42 })), 'random.identity-type');
});

test('negative: an incompatible algorithm version is rejected, never silently mapped', () => {
  expectCode(
    () => normalizeIdentity(specWith({ algoVersion: 'studio.random.hkdf-sha256-counter/2.0' })),
    'random.algo-version',
  );
  expectCode(() => normalizeIdentity(specWith({ algoVersion: 'hmac-sha1-counter/1.0' })), 'random.algo-version');
  expectCode(() => normalizeIdentity(specWith({ algoVersion: undefined })), 'random.algo-version');
});

test('negative: an empty, padded or malformed project seed is rejected', () => {
  expectCode(() => normalizeIdentity(specWith({ projectSeed: '' })), 'random.project-seed-empty');
  expectCode(() => normalizeIdentity(specWith({ projectSeed: '  padded seed  ' })), 'random.project-seed');
  expectCode(() => normalizeIdentity(specWith({ projectSeed: 20261213 })), 'random.project-seed');
  expectCode(() => normalizeIdentity(specWith({ projectSeed: 'a\u0000b' })), 'random.project-seed');
  expectCode(() => normalizeIdentity(specWith({ projectSeed: '\ud800' })), 'random.project-seed');
  expectCode(() => normalizeIdentity(specWith({ projectSeed: 's'.repeat(513) })), 'random.project-seed');
});

test('negative: display, placement and traversal fields can never become identity keys', () => {
  for (const key of ['displayName', 'position', 'coord', 'traversalIndex', 'transform']) {
    expectCode(() => normalizeIdentity(specWith({ [key]: 'unstable' })), 'random.unstable-identity-key');
    expectCode(() => assertNoUnstableIdentityKeys({ ...BASE, [key]: 'unstable' }), 'random.unstable-identity-key');
  }
  expectCode(
    () => assertNoUnstableIdentityKeys({ ...BASE, regionId: [1.5, 2.0, 3.0] }),
    'random.unstable-identity-value',
  );
  expectCode(
    () => assertNoUnstableIdentityKeys({ ...BASE, position: { x: 1, y: 2, z: 3 } }),
    'random.unstable-identity-key',
  );
  // The guard returns the spec unchanged when it is clean.
  const clean = { ...BASE };
  assert.equal(assertNoUnstableIdentityKeys(clean), clean);
});

test('negative: unknown identity keys are rejected instead of entering the key material', () => {
  expectCode(() => normalizeIdentity(specWith({ regionName: 'far-island' })), 'random.unknown-identity-key');
  expectCode(() => normalizeIdentity(specWith({ seed: 'extra' })), 'random.unknown-identity-key');
});

test('negative: the instance registry reports a duplicate instance key immediately', () => {
  const registry = createInstanceRegistry();
  const key = registry.register(BASE);
  assert.equal(registry.size, 1);
  assert.equal(registry.has(BASE), true);

  assert.throws(() => registry.register(BASE), (error) => {
    assert.ok(error instanceof DuplicateIdentityKey);
    assert.ok(error instanceof RandomError);
    assert.equal(error.code, 'random.duplicate-identity-key');
    assert.equal(error.name, 'DuplicateIdentityKey');
    return true;
  });

  // A second attribute stream of the same instance is still the same instance.
  assert.throws(
    () => registry.register(specWith({ attributeId: 'scatter.scale' })),
    DuplicateIdentityKey,
  );

  // The same instance id in another region is a different instance.
  const otherRegion = specWith({ regionId: 'bridge-deck' });
  registry.register(otherRegion);
  assert.equal(registry.size, 2);
  assert.deepEqual([...registry.keys()], [key, instanceIdentityKey(otherRegion)].sort());
});

test('negative: a floating, negative or unbounded draw index is rejected', () => {
  for (const drawIndex of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0n, '0', Number.MAX_SAFE_INTEGER + 1]) {
    expectCode(() => deriveUint64(BASE, drawIndex), 'random.draw-index');
  }
});

test('negative: invalid real and integer ranges are rejected', () => {
  expectCode(() => deriveRange(BASE, 5, 5), 'random.range');
  expectCode(() => deriveRange(BASE, 10, 5), 'random.range');
  expectCode(() => deriveRange(BASE, Number.NaN, 5), 'random.range');
  expectCode(() => deriveRange(BASE, 0, Number.POSITIVE_INFINITY), 'random.range');
  expectCode(() => deriveIntRange(BASE, 0.5, 10), 'random.int-range');
  expectCode(() => deriveIntRange(BASE, 10, 5), 'random.int-range');
  expectCode(() => deriveIntRange(BASE, 0, Number.MAX_SAFE_INTEGER), 'random.int-range');
  const stream = createAttributeStream(BASE);
  expectCode(() => stream.nextIntRange(1, 0), 'random.int-range');
  expectCode(() => stream.peek(0, 'not-a-draw-type'), 'random.draw-type');
});

test('negative: a malformed region summary is rejected before it can be diffed', () => {
  expectCode(() => summarizeRegionTransforms(null), 'random.summary');
  expectCode(() => summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001' }]), 'random.summary-field');
  expectCode(
    () => summarizeRegionTransforms([{
      regionId: 'far-island',
      instanceId: 'island-plant-0001',
      transform: {},
      position: [0, 0, 0],
    }]),
    'random.summary-field',
  );
  expectCode(
    () => summarizeRegionTransforms([
      { regionId: 'far-island', instanceId: 'island-plant-0001', transform: {} },
      { regionId: 'far-island', instanceId: 'island-plant-0001', transform: {} },
    ]),
    'random.summary-duplicate-instance',
  );
  expectCode(
    () => summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001', transform: { x: Number.NaN } }]),
    'random.summary-transform',
  );
  expectCode(
    () => summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001', transform: 'moved' }]),
    'random.summary-transform',
  );
  expectCode(
    () => summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001', transform: { at: new Date(0) } }]),
    'random.summary-transform',
  );
  expectCode(() => diffRegionSummaries({}, { regions: [] }), 'random.summary');
  expectCode(
    () => diffRegionSummaries({ regions: [{ regionId: 'far-island' }] }, { regions: [] }),
    'random.summary',
  );
});

test('positive: stable keys separate instance identity from attribute identity, and vectors stay frozen', () => {
  assert.equal(identityKey(BASE), identityKey(specWith({})));
  assert.notEqual(identityKey(BASE), identityKey(specWith({ attributeId: 'scatter.scale' })));
  assert.equal(instanceIdentityKey(BASE), instanceIdentityKey(specWith({ attributeId: 'scatter.scale' })));
  assert.notEqual(instanceIdentityKey(BASE), instanceIdentityKey(specWith({ regionId: 'bridge-deck' })));
  assert.equal(normalizeIdentity(BASE).algoVersion, RANDOM_ALGO_VERSION);
  assert.equal(deriveSeedBytes(BASE).length, 32);
  assert.ok(Object.isFrozen(RANDOM_STANDARD_VECTORS));
  assert.ok(Object.isFrozen(RANDOM_STANDARD_VECTORS[0].identity));
  assert.ok(Object.isFrozen(RANDOM_STANDARD_VECTORS[0].expected));

  const unchanged = diffRegionSummaries(
    summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001', transform: { x: 1 } }]),
    summarizeRegionTransforms([{ regionId: 'far-island', instanceId: 'island-plant-0001', transform: { x: 1 } }]),
  );
  assert.equal(unchanged.statusType, 'Unchanged');
  assert.deepEqual([...unchanged.changedRegionIds], []);
  assert.deepEqual([...unchanged.unchangedRegionIds], ['far-island']);
});
