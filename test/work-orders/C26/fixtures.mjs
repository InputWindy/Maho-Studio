// Shared fixtures for the C26 scatter suite. Not a test file: the runner only
// discovers *.test.mjs.
//
// Two responsibilities live here, both of them test-only:
//
//   1. Produce *real* C16 catalog entries (the asset library built over a
//      temporary directory) and map them into C26 approved-asset references. The
//      plugin under test never imports the asset library; the test may, because
//      `test/` is outside the plugin layer boundary.
//   2. Produce the parsed scene environment and the scatter specification of the
//      two-region scenario, including the modified variant that raises one
//      surface, punches a hole in it and adds an exclusion volume.
//
// Everything is plain data: no scene name, no count, no coordinate of a
// production project is baked into the plugin.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { buildAssetCatalog, createLocalFileRepository } from '../../../plugins/asset-library/catalog/index.mjs';
import { RANDOM_ALGO_VERSION } from '../../../sdk/random/index.mjs';
import { SCATTER_SPEC_VERSION } from '../../../plugins/blender/scatter/index.mjs';

export const PROJECT_SEED = 'c26-scatter-proof/2026-12-14';
export const PLATFORM_REGION_ID = 'platform-terrace';
export const ISLAND_REGION_ID = 'island-plain';
export const PLATFORM_SURFACE = 'platform-slab';
export const ISLAND_SURFACE = 'island-plain-slab';
export const PLATFORM_HEIGHT = 1.6;
export const ISLAND_HEIGHT = 0.9;
export const PLATFORM_AREA = Object.freeze({ origin: Object.freeze([0, 0]), size: Object.freeze([18, 12]) });
export const ISLAND_AREA = Object.freeze({ origin: Object.freeze([-26, 4]), size: Object.freeze([14, 10]) });
export const PLATFORM_CELLS = Object.freeze([6, 4]);
export const ISLAND_CELLS = Object.freeze([4, 3]);

// ---------------------------------------------------------------------------------------------
// C16 catalog
// ---------------------------------------------------------------------------------------------

function descriptor(name, primaryRelativePath, dependencyRelativePath, bounds) {
  return {
    descriptorVersion: 1,
    assetName: name,
    primaryPath: primaryRelativePath,
    formatType: 'glb',
    tags: ['scatter-fixture'],
    bounds,
    triangleCount: 640,
    dependencies: [{ relativePath: dependencyRelativePath, roleType: 'Albedo' }],
    license: { recordPath: 'license.json' },
  };
}

const ASSET_TREES = Object.freeze([
  {
    key: 'plant',
    directory: 'props/plant',
    primary: 'plant.glb',
    dependency: 'textures/plant_albedo.png',
    bounds: { min: [-0.4, -0.4, 0], max: [0.4, 0.4, 1.4] },
  },
  {
    key: 'prop',
    directory: 'props/prop',
    primary: 'prop.glb',
    dependency: 'textures/prop_albedo.png',
    bounds: { min: [-0.4, -0.4, 0], max: [0.4, 0.4, 0.8] },
  },
]);

export function writeAssetTree(root) {
  const license = { licenseId: 'studio-scatter-fixture', grantedUses: ['InternalReview'] };
  for (const asset of ASSET_TREES) {
    const directory = join(root, ...asset.directory.split('/'));
    mkdirSync(join(directory, 'textures'), { recursive: true });
    writeFileSync(join(directory, asset.primary), `${asset.key} primary bytes`);
    writeFileSync(join(directory, 'textures', asset.dependency.split('/').pop()), `${asset.key} albedo bytes`);
    writeFileSync(join(directory, 'license.json'), `${JSON.stringify(license, null, 2)}\n`);
    writeFileSync(
      join(directory, `${asset.key}.asset.json`),
      `${JSON.stringify(descriptor(asset.key, asset.primary, asset.dependency, asset.bounds), null, 2)}\n`,
    );
  }
  return root;
}

export function temporaryDirectory(t, label) {
  const root = mkdtempSync(join(tmpdir(), `c26 ${label} `));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export async function catalogEntries(t) {
  const root = writeAssetTree(temporaryDirectory(t, 'assets'));
  const created = createLocalFileRepository({ endpointId: 'fixture-library', rootDir: root });
  assert.equal(created.statusType, 'Ok', JSON.stringify(created.diagnostics ?? []));
  const built = await buildAssetCatalog([created.value]);
  assert.equal(built.statusType, 'Ok', JSON.stringify(built.diagnostics ?? []));
  const catalog = built.value;
  const entries = new Map();
  for (const entry of catalog.assets) {
    if (entry.displayName === 'plant') entries.set('plant', entry);
    if (entry.displayName === 'prop') entries.set('prop', entry);
  }
  assert.ok(entries.has('plant'), 'the fixture catalog has no plant entry');
  assert.ok(entries.has('prop'), 'the fixture catalog has no prop entry');
  return entries;
}

// The prototype geometry is a plain description, so a CPU run needs no asset
// bytes. The asset *identity* still comes from the real catalog entry.
const PROTOTYPES = Object.freeze({
  plant: Object.freeze({
    geometryType: 'Prototype',
    prototypeType: 'Cone',
    prototypeParameters: Object.freeze({ radius: 0.35, depth: 1.4, vertices: 12 }),
    footprintRadius: 0.45,
  }),
  prop: Object.freeze({
    geometryType: 'Prototype',
    prototypeType: 'Cube',
    prototypeParameters: Object.freeze({ size: 0.8 }),
    footprintRadius: 0.55,
  }),
});

function approvedReference(entry, prototype) {
  return {
    assetId: entry.assetId,
    contentDigest: entry.contentDigest,
    usabilityType: entry.usabilityType,
    licenseStatusType: entry.licenseStatusType,
    footprintRadius: prototype.footprintRadius,
    geometry: prototype.geometryType === 'Prototype'
      ? {
        geometryType: 'Prototype',
        prototypeType: prototype.prototypeType,
        prototypeParameters: { ...prototype.prototypeParameters },
      }
      : { ...prototype.geometry },
  };
}

export function approvedAssets(entries) {
  return {
    plant: approvedReference(entries.get('plant'), PROTOTYPES.plant),
    prop: approvedReference(entries.get('prop'), PROTOTYPES.prop),
  };
}

/** A reference pair that keeps the catalog identity but is no longer usable. */
export function unusableAssets(entries) {
  const plant = approvedReference(entries.get('plant'), PROTOTYPES.plant);
  const prop = approvedReference(entries.get('prop'), PROTOTYPES.prop);
  return {
    plant: { ...plant, usabilityType: 'Unavailable' },
    prop,
  };
}

/** A reference that cannot prove its bytes: the content digest is not recorded. */
export function missingAssets(entries) {
  const plant = approvedReference(entries.get('plant'), PROTOTYPES.plant);
  const prop = approvedReference(entries.get('prop'), PROTOTYPES.prop);
  return {
    plant: { ...plant, contentDigest: null },
    prop,
  };
}

// ---------------------------------------------------------------------------------------------
// Environment geometry
// ---------------------------------------------------------------------------------------------

function round6(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

export function gridSurface(options) {
  const { objectName, origin, size, segments, heightAt } = options;
  const [segmentX, segmentY] = segments;
  const vertices = [];
  for (let row = 0; row <= segmentY; row += 1) {
    for (let column = 0; column <= segmentX; column += 1) {
      const x = origin[0] + (size[0] * column) / segmentX;
      const y = origin[1] + (size[1] * row) / segmentY;
      vertices.push([round6(x), round6(y), round6(heightAt(x, y))]);
    }
  }
  const faces = [];
  for (let row = 0; row < segmentY; row += 1) {
    for (let column = 0; column < segmentX; column += 1) {
      const corner = row * (segmentX + 1) + column;
      faces.push([corner, corner + 1, corner + segmentX + 2, corner + segmentX + 1]);
    }
  }
  return { objectName, vertices, faces };
}

export function flatSurface(objectName, origin, size, height, segments) {
  return gridSurface({ objectName, origin, size, segments, heightAt: () => height });
}

export function tiltedSurface(objectName, origin, size, slopeDegrees, baseHeight, segments) {
  const gradient = Math.tan((slopeDegrees * Math.PI) / 180);
  return gridSurface({
    objectName,
    origin,
    size,
    segments,
    heightAt: (x) => baseHeight + gradient * (x - origin[0]),
  });
}

export function raiseSurface(surface, deltaZ) {
  return {
    objectName: surface.objectName,
    vertices: surface.vertices.map(([x, y, z]) => [x, y, round6(z + deltaZ)]),
    faces: surface.faces.map((face) => [...face]),
  };
}

export function holeSurface(surface, center, size) {
  const kept = surface.faces.filter((face) => {
    let sumX = 0;
    let sumY = 0;
    for (const index of face) {
      sumX += surface.vertices[index][0];
      sumY += surface.vertices[index][1];
    }
    const centreX = sumX / face.length;
    const centreY = sumY / face.length;
    const insideX = Math.abs(centreX - center[0]) <= size[0] / 2;
    const insideY = Math.abs(centreY - center[1]) <= size[1] / 2;
    return !(insideX && insideY);
  });
  return {
    objectName: surface.objectName,
    vertices: surface.vertices.map((vertex) => [...vertex]),
    faces: kept,
  };
}

export const SURFACE_EDITS = Object.freeze([
  Object.freeze({ editType: 'Raise', objectName: PLATFORM_SURFACE, deltaZ: 0.6 }),
  Object.freeze({ editType: 'Hole', objectName: PLATFORM_SURFACE, center: Object.freeze([12, 8]), size: Object.freeze([5.5, 4]) }),
]);

export function baselineSurfaces() {
  return {
    platform: flatSurface(PLATFORM_SURFACE, [-2, -2], [22, 16], PLATFORM_HEIGHT, [22, 16]),
    island: flatSurface(ISLAND_SURFACE, [-28, 2], [18, 14], ISLAND_HEIGHT, [18, 14]),
  };
}

export function modifiedSurfaces() {
  const baseline = baselineSurfaces();
  let platform = raiseSurface(baseline.platform, 0.6);
  platform = holeSurface(platform, [12, 8], [5.5, 4]);
  return { platform, island: baseline.island };
}

export function environmentOf(surfaces, extra = {}) {
  return {
    surfaces: [surfaces.platform, surfaces.island],
    exclusionMeshes: extra.exclusionMeshes ?? [],
  };
}

export const PLATFORM_EXCLUSION = Object.freeze({
  exclusionType: 'AxisAlignedBox',
  min: Object.freeze([0, 0, 1.4]),
  max: Object.freeze([6, 4.5, 6]),
});

// ---------------------------------------------------------------------------------------------
// Specification
// ---------------------------------------------------------------------------------------------

function platformRegion(extraExclusions = []) {
  return {
    regionId: PLATFORM_REGION_ID,
    targetSurfaces: [PLATFORM_SURFACE],
    exclusionVolumes: [...extraExclusions],
    candidateRule: { ruleType: 'PoissonDisk', cellCount: [...PLATFORM_CELLS], jitterFraction: 0.45 },
    density: { minimumCount: 8, targetCount: 10 },
    maxSlopeDeg: 30,
    minSpacing: 1.6,
    supportTolerance: 0.08,
    supportProbe: { startZ: 6, maxDistance: 12 },
    footprintSampleCount: 8,
    area: { origin: [...PLATFORM_AREA.origin], size: [...PLATFORM_AREA.size] },
    attributeRanges: {
      yawDeg: { min: 0, max: 360 },
      pitchDeg: { min: -4, max: 4 },
      rollDeg: { min: -4, max: 4 },
      scale: { min: 0.8, max: 1.25 },
      assetWeights: [
        { assetId: null, weight: 3 },
        { assetId: null, weight: 1 },
      ],
    },
  };
}

function islandRegion() {
  return {
    regionId: ISLAND_REGION_ID,
    targetSurfaces: [ISLAND_SURFACE],
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [...ISLAND_CELLS], jitterFraction: 0.25 },
    density: { minimumCount: 5, targetCount: 6 },
    maxSlopeDeg: 35,
    minSpacing: 1.8,
    supportTolerance: 0.08,
    supportProbe: { startZ: 5, maxDistance: 10 },
    footprintSampleCount: 8,
    area: { origin: [...ISLAND_AREA.origin], size: [...ISLAND_AREA.size] },
    attributeRanges: {
      yawDeg: { min: 0, max: 90 },
      pitchDeg: { min: 0, max: 0 },
      rollDeg: { min: 0, max: 0 },
      scale: { min: 0.9, max: 1.1 },
      assetWeights: [{ assetId: null, weight: 1 }],
    },
  };
}

function specOf(assets, options = {}) {
  const platform = platformRegion(options.platformExclusions ?? []);
  platform.attributeRanges.assetWeights = [
    { assetId: assets.plant.assetId, weight: 3 },
    { assetId: assets.prop.assetId, weight: 1 },
  ];
  const island = islandRegion();
  island.attributeRanges.assetWeights = [{ assetId: assets.prop.assetId, weight: 1 }];
  for (const region of [platform, island]) {
    if (options.minSpacing !== undefined) region.minSpacing = options.minSpacing;
    if (options.maxSlopeDeg !== undefined) region.maxSlopeDeg = options.maxSlopeDeg;
  }
  return {
    specVersion: SCATTER_SPEC_VERSION,
    projectSeed: PROJECT_SEED,
    algoVersion: RANDOM_ALGO_VERSION,
    approvedAssets: [assets.plant, assets.prop],
    regions: [platform, island],
  };
}

export function baselineSpec(assets) {
  return specOf(assets);
}

export function modifiedSpec(assets) {
  return specOf(assets, { platformExclusions: [PLATFORM_EXCLUSION] });
}

// ---------------------------------------------------------------------------------------------
// Candidate-rule and density variants
// ---------------------------------------------------------------------------------------------

function singleRegionSpec(assets, region, options = {}) {
  const spec = baselineSpec(assets);
  spec.regions = [region];
  if (options.minimumCount !== undefined) region.density = { minimumCount: options.minimumCount, targetCount: options.targetCount ?? options.minimumCount };
  return spec;
}

/** A lattice whose cells sit closer than the declared clearance. */
export function spacingScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'lattice-region',
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [5, 4], jitterFraction: 0 },
    minSpacing: 3.5,
    density: { minimumCount: 1, targetCount: 2 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: environmentOf(baselineSurfaces()),
  };
}

/** A Poisson-disk candidate field thin enough that dart throwing must reject some. */
export function poissonScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'poisson-region',
    exclusionVolumes: [],
    candidateRule: { ruleType: 'PoissonDisk', cellCount: [4, 4], jitterFraction: 0 },
    minSpacing: 5,
    density: { minimumCount: 1, targetCount: 2 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: environmentOf(baselineSurfaces()),
  };
}

/** A reachable density target that the honest candidate count cannot satisfy. */
export function unreachableDensityScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'dense-region',
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [3, 2], jitterFraction: 0 },
    density: { minimumCount: 40, targetCount: 60 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: environmentOf(baselineSurfaces()),
  };
}

/** An exclusion declared as a scene mesh: a wall panel the footprint must not meet. */
export function meshExclusionScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'wall-region',
    exclusionVolumes: [{ exclusionType: 'SceneMesh', objectName: 'wall-panel' }],
    candidateRule: { ruleType: 'Grid', cellCount: [6, 4], jitterFraction: 0 },
    density: { minimumCount: 5, targetCount: 6 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  const surfaces = baselineSurfaces();
  const wall = {
    objectName: 'wall-panel',
    vertices: [[6.0, -1, 1.0], [6.0, 13, 1.0], [6.0, 13, 4.0], [6.0, -1, 4.0]],
    faces: [[0, 1, 2, 3]],
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: { surfaces: [surfaces.platform], exclusionMeshes: [wall] },
  };
}

/** A cylinder and a sphere exclusion, each covering exactly one lattice candidate. */
export function analyticExclusionScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'vault-region',
    exclusionVolumes: [
      { exclusionType: 'Cylinder', base: [6, 3, 1.6], radius: 1.2, height: 1.5 },
      { exclusionType: 'Sphere', center: [12, 6, 2.0], radius: 0.9 },
    ],
    candidateRule: { ruleType: 'Grid', cellCount: [6, 4], jitterFraction: 0 },
    density: { minimumCount: 8, targetCount: 10 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: environmentOf(baselineSurfaces()),
  };
}

/** A recordable density target that the honest candidate count exceeds. */
export function overDenseScenario(assets) {
  const spec = baselineSpec(assets);
  const region = {
    ...spec.regions[0],
    regionId: 'crowded-region',
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [3, 2], jitterFraction: 0 },
    density: { maximumCount: 3 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  };
  return {
    spec: singleRegionSpec(assets, region),
    scene: environmentOf(baselineSurfaces()),
  };
}

/** The approved reference pair with the plant prototype taken from a real project. */
export function blendFileAssets(assets, sourceBlendPath, objectName, prototypeHeight) {
  return {
    plant: {
      ...assets.plant,
      geometry: { geometryType: 'BlendFile', sourceBlendPath, objectName, prototypeHeight },
    },
    prop: assets.prop,
  };
}

/** The approved reference pair whose plant prototype project does not exist. */
export function missingPrototypeAssets(assets, directory) {
  return blendFileAssets(assets, join(directory, 'absent', 'prototype.blend'), 'ScatterPrototypeSource', 1.4);
}

export const PROTOTYPE_RECIPE = Object.freeze({
  recipeVersion: '1.0.0',
  sceneName: 'scatter prototype library',
  unit: Object.freeze({ unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' }),
  baseline: Object.freeze({ baselineType: 'Empty' }),
  render: Object.freeze({ engineType: 'CYCLES', deviceType: 'CPU', samples: 8 }),
  collections: Object.freeze([Object.freeze({ name: 'Prototype', children: Object.freeze([]) })]),
  primitives: Object.freeze([
    Object.freeze({
      name: 'ScatterPrototypeSource',
      primitiveType: 'cylinder',
      collection: 'Prototype',
      parameters: Object.freeze({ radius: 0.3, depth: 1.4, vertices: 10 }),
    }),
  ]),
  collectionInstances: Object.freeze([]),
  cameras: Object.freeze([]),
  materials: Object.freeze([]),
});

// ---------------------------------------------------------------------------------------------
// Negative fixtures
// ---------------------------------------------------------------------------------------------

/** A region whose support surface does not exist under it at all. */
export function noSupportScenario(assets) {
  const spec = baselineSpec(assets);
  spec.regions = [{
    ...spec.regions[0],
    regionId: 'void-region',
    targetSurfaces: [ISLAND_SURFACE],
    area: { origin: [400, 400], size: [10, 8] },
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [...PLATFORM_CELLS], jitterFraction: 0 },
    density: { minimumCount: 1, targetCount: 2 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  }];
  return {
    spec,
    scene: environmentOf(baselineSurfaces()),
  };
}

/** A region whose whole area is inside one exclusion volume. */
export function fullyExcludedScenario(assets) {
  const spec = baselineSpec(assets);
  spec.regions = [{
    ...spec.regions[0],
    regionId: 'sealed-region',
    area: { origin: [0, 0], size: [18, 12] },
    exclusionVolumes: [{
      exclusionType: 'AxisAlignedBox',
      min: [-4, -4, 0],
      max: [24, 20, 8],
    }],
    density: { minimumCount: 6, targetCount: 8 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  }];
  return {
    spec,
    scene: environmentOf(baselineSurfaces()),
  };
}

/** A region on a ramp steep enough that the slope gate must fire. */
export function steepScenario(assets) {
  const spec = baselineSpec(assets);
  spec.regions = [{
    ...spec.regions[0],
    regionId: 'steep-region',
    targetSurfaces: ['steep-slab'],
    area: { origin: [0, 0], size: [12, 8] },
    exclusionVolumes: [],
    candidateRule: { ruleType: 'Grid', cellCount: [...PLATFORM_CELLS], jitterFraction: 0 },
    maxSlopeDeg: 10,
    supportProbe: { startZ: 30, maxDistance: 40 },
    density: { minimumCount: 1, targetCount: 2 },
    attributeRanges: {
      ...spec.regions[0].attributeRanges,
      assetWeights: [{ assetId: assets.plant.assetId, weight: 1 }],
    },
  }];
  const steep = tiltedSurface('steep-slab', [-4, -4], [22, 18], 45, 2, [22, 18]);
  return {
    spec,
    scene: { surfaces: [steep], exclusionMeshes: [] },
  };
}
