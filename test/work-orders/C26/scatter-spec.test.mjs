// Work order C26 — the specification contract.
//
// These cases pin down what a scatter specification may say, what it may never
// say, and that the document it normalizes to is canonical: reordering an array
// changes no digest, so a later diff cannot mistake a rewrite for a real change.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCATTER_SPEC_VERSION,
  SCATTER_ATTRIBUTE_IDS,
  SCATTER_ATTRIBUTE_LIST,
  RANDOM_ALGO_VERSION,
  ScatterValidationError,
  scatterSpecDigestOf,
  validateSceneEnvironment,
  validateScatterSpec,
} from '../../../plugins/blender/scatter/index.mjs';
import { assertStableId } from '../../../sdk/random/index.mjs';
import {
  approvedAssets,
  baselineSpec,
  baselineSurfaces,
  catalogEntries,
  environmentOf,
  modifiedSpec,
  unusableAssets,
  missingAssets,
} from './fixtures.mjs';

function rejectsWith(run, code) {
  let caught = null;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught !== null, `expected the call to throw ${code}`);
  assert.ok(caught instanceof ScatterValidationError, `expected a ScatterValidationError, got ${String(caught)}`);
  assert.equal(caught.code, code, caught.message);
  return caught;
}

test('a valid specification normalizes into one canonical, frozen document', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const scene = validateSceneEnvironment(environmentOf(baselineSurfaces()));
  const spec = validateScatterSpec(baselineSpec(assets), { environment: scene });

  assert.equal(spec.specVersion, SCATTER_SPEC_VERSION);
  assert.equal(spec.algoVersion, RANDOM_ALGO_VERSION);
  assert.equal(spec.algoVersion, 'studio.random.hkdf-sha256-counter/1.0');
  assert.deepEqual([...spec.regionIds], ['island-plain', 'platform-terrace']);
  assert.deepEqual([...spec.assetIds], [...spec.assetIds].sort());
  for (const region of spec.regions) {
    assert.deepEqual([...region.targetSurfaces], [...region.targetSurfaces].sort());
    assert.equal(region.candidateCount, region.candidateRule.cellCount[0] * region.candidateRule.cellCount[1]);
  }
  assert.ok(Object.isFrozen(spec));
  assert.ok(Object.isFrozen(spec.regions));
  assert.ok(Object.isFrozen(spec.approvedAssets));

  // Desktop prototypes derive their own height from their parameters.
  const plant = spec.approvedAssets.find((asset) => asset.assetId === assets.plant.assetId);
  const prop = spec.approvedAssets.find((asset) => asset.assetId === assets.prop.assetId);
  assert.equal(plant.prototypeHeight, 1.4);
  assert.equal(prop.prototypeHeight, 0.8);
  assert.equal(plant.geometry.geometryType, 'Prototype');
  assert.equal(prop.geometry.prototypeType, 'Cube');
});

test('the specification digest is independent of the order arrays were written in', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const scene = validateSceneEnvironment(environmentOf(baselineSurfaces()));

  const first = modifiedSpec(assets);
  const second = modifiedSpec(assets);
  second.approvedAssets = [...second.approvedAssets].reverse();
  second.regions = [...second.regions].reverse();
  second.regions[1].exclusionVolumes = [...second.regions[1].exclusionVolumes].reverse();

  const firstDigest = scatterSpecDigestOf(validateScatterSpec(first, { environment: scene }));
  const secondDigest = scatterSpecDigestOf(validateScatterSpec(second, { environment: scene }));
  assert.equal(secondDigest, firstDigest);

  // A real change still moves the digest.
  const changed = modifiedSpec(assets);
  changed.regions[1].minSpacing += 0.25;
  assert.notEqual(scatterSpecDigestOf(validateScatterSpec(changed, { environment: scene })), firstDigest);
});

test('a different random algorithm version is refused', async (t) => {
  const entries = await catalogEntries(t);
  const spec = baselineSpec(approvedAssets(entries));
  spec.algoVersion = 'studio.random.hkdf-sha256-counter/2.0';
  rejectsWith(() => validateScatterSpec(spec), 'scatter.algo-version');
});

test('an unknown field is refused instead of being absorbed', async (t) => {
  const entries = await catalogEntries(t);
  const spec = baselineSpec(approvedAssets(entries));
  spec.regions[0].biomePreset = 'temperate';
  rejectsWith(() => validateScatterSpec(spec), 'scatter.unknown-field');
});

test('an unavailable asset is refused and no other model is substituted', async (t) => {
  const entries = await catalogEntries(t);
  const assets = unusableAssets(entries);
  const error = rejectsWith(() => validateScatterSpec(baselineSpec(assets)), 'UnapprovedOrMissingAsset');
  assert.equal(error.details.reasonType, 'AssetNotReady');
  assert.match(error.message, /no other model is substituted/);
});

test('an asset reference without its content digest is refused', async (t) => {
  const entries = await catalogEntries(t);
  const assets = missingAssets(entries);
  const error = rejectsWith(() => validateScatterSpec(baselineSpec(assets)), 'UnapprovedOrMissingAsset');
  assert.equal(error.details.reasonType, 'ContentDigestMissing');
});

test('an asset without a declared licence is refused', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  assets.plant = { ...assets.plant, licenseStatusType: 'Unknown' };
  const error = rejectsWith(() => validateScatterSpec(baselineSpec(assets)), 'UnapprovedOrMissingAsset');
  assert.equal(error.details.reasonType, 'LicenseNotDeclared');
});

test('a region may not weight an asset that was never approved', async (t) => {
  const entries = await catalogEntries(t);
  const assets = approvedAssets(entries);
  const spec = baselineSpec(assets);
  spec.regions[0].attributeRanges.assetWeights.push({
    assetId: `asset:sha256:${'a'.repeat(64)}`,
    weight: 1,
  });
  const error = rejectsWith(() => validateScatterSpec(spec), 'UnapprovedOrMissingAsset');
  assert.equal(error.details.reasonType, 'AssetNotApproved');
});

test('a target surface the environment does not provide is refused', async (t) => {
  const entries = await catalogEntries(t);
  const spec = baselineSpec(approvedAssets(entries));
  spec.regions[0].targetSurfaces = ['absent-slab'];
  const scene = validateSceneEnvironment(environmentOf(baselineSurfaces()));
  rejectsWith(() => validateScatterSpec(spec, { environment: scene }), 'TargetSurfaceMissing');
});

test('the scene environment refuses a face index outside its vertex array', () => {
  const surfaces = baselineSurfaces();
  surfaces.platform.faces[3] = [0, 1, 2, 999];
  rejectsWith(() => validateSceneEnvironment(environmentOf(surfaces)), 'scatter.mesh-shape');
});

test('every attribute id is a distinct stable C19 identifier', () => {
  const ids = Object.values(SCATTER_ATTRIBUTE_IDS);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...SCATTER_ATTRIBUTE_LIST].sort(), [...ids].sort());
  for (const attributeId of ids) {
    assert.equal(assertStableId(attributeId, 'attributeId'), attributeId);
  }
  assert.ok(ids.includes('scatter.pos.u'));
  assert.ok(ids.includes('scatter.asset'));
});
