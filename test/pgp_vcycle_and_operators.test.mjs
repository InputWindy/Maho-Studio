/**
 * PGP V-Cycle + operator tests.
 *
 * Covers: arbitrary organic fanout (2/4/5, never a hard-coded quad tree),
 * controlled Top-Down concurrency with deterministic merge order, Bottom-Up
 * adjacency de-duplication and seam-band write confinement, region expansion,
 * and every core operator (constraint derivation, whitebox partitions,
 * geometry-only sculpting, 3C anchoring, material declaration budget and DCC
 * compilation cache de-duplication).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PgpError,
  canonicalStringify,
  contentHash,
  hashUnitInterval,
  roundMetric,
} from '../src/core/canonical.mjs';
import {
  SCENE_HIERARCHY_IR_SCHEMA,
  validateGrounded3CSpec,
  validateSceneHierarchyIR,
} from '../src/core/ir_schemas.mjs';
import { runVCycleHierarchy } from '../src/core/vcycle_runner.mjs';
import {
  createSampleAssetSourcePackage,
  createSampleBlockoutGuideline,
  createStudioRuntime,
} from '../src/operators/index.mjs';
import { decomposeAssetEntry, deriveConstraintStrengthType } from '../src/operators/op_asset_decompose.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------------- */
/* Synthetic non-rigid hierarchy (independent from the operators)             */
/* ------------------------------------------------------------------------- */

function footprintCircle(centerXZ, radiusMeters, blendBufferMeters) {
  return {
    shapeType: 'Circle2D',
    centerXZ,
    radiusMeters,
    polygonXZ: null,
    boxHalfExtentsXZ: null,
    blendBufferMeters,
  };
}

function makeRegion({ regionId, parentRegionId, depth, regionRoleType, biomeType, centerXZ, radius, blend, neighbors, childRegionIds }) {
  return {
    regionId,
    parentRegionId,
    depth,
    regionRoleType,
    biomeType,
    regionName: regionId,
    spatialFootprint: footprintCircle(centerXZ, radius, blend),
    neighborRegionIds: [...neighbors].sort(),
    childRegionIds: [...childRegionIds].sort(),
    topDownStatusType: 'Pending',
    bottomUpFusionStatusType: 'Pending',
    rough3cFlowIntent: {
      entryDirections: ['South'],
      exitDirections: ['North'],
      traversalIntentType: 'LinearTraverse',
      landmarkVisibilityTargets: [],
    },
    environmentPayload: {},
    geometryEntities: [],
    materialDeclarations: [],
    compiledLookDevRefs: [],
    seamFusions: [],
  };
}

function buildSyntheticScene({ withSubZones = true } = {}) {
  const fanouts = [
    { id: 'biome_alpha', center: [-300, 0], fanout: 2 },
    { id: 'biome_beta', center: [0, -300], fanout: 4 },
    { id: 'biome_gamma', center: [300, 0], fanout: 5 },
  ];
  const regions = [];
  const biomeIds = fanouts.map((entry) => entry.id);
  regions.push(
    makeRegion({
      regionId: 'world_root',
      parentRegionId: null,
      depth: 0,
      regionRoleType: 'World',
      biomeType: null,
      centerXZ: [0, 0],
      radius: 600,
      blend: 20,
      neighbors: [],
      childRegionIds: biomeIds,
    }),
  );

  for (const { id, center, fanout } of fanouts) {
    const childIds = withSubZones
      ? Array.from({ length: fanout }, (unused, index) => `${id}_sub${index + 1}`)
      : [];
    const otherBiomes = biomeIds.filter((entry) => entry !== id);
    regions.push(
      makeRegion({
        regionId: id,
        parentRegionId: 'world_root',
        depth: 1,
        regionRoleType: 'Biome',
        biomeType: id === 'biome_alpha' ? 'Forest' : id === 'biome_beta' ? 'Mountain' : 'Lake',
        centerXZ: center,
        radius: 200,
        blend: 24,
        neighbors: otherBiomes,
        childRegionIds: childIds,
      }),
    );
    if (!withSubZones) {
      continue;
    }
    const radius = 200;
    for (let index = 0; index < fanout; index += 1) {
      const angle = (360 / fanout) * index;
      const radians = (angle * Math.PI) / 180;
      const previous = `${id}_sub${((index - 1 + fanout) % fanout) + 1}`;
      const next = `${id}_sub${((index + 1) % fanout) + 1}`;
      regions.push(
        makeRegion({
          regionId: `${id}_sub${index + 1}`,
          parentRegionId: id,
          depth: 2,
          regionRoleType: 'SubZone',
          biomeType: id === 'biome_alpha' ? 'Forest' : id === 'biome_beta' ? 'Mountain' : 'Lake',
          centerXZ: [
            roundMetric(center[0] + Math.cos(radians) * radius * 0.45, 2),
            roundMetric(center[1] + Math.sin(radians) * radius * 0.45, 2),
          ],
          radius: roundMetric(radius * 0.42, 2),
          blend: 12,
          neighbors: fanout > 1 ? [previous, next] : [],
          childRegionIds: [],
        }),
      );
    }
  }

  return {
    schemaType: SCENE_HIERARCHY_IR_SCHEMA,
    schemaVersion: 1,
    sceneId: 'scene_synthetic_vcycle',
    stageType: 'BlockoutScene',
    styleType: 'Stylized',
    rootRegionId: 'world_root',
    regions,
    contentHash: null,
    compileSummary: null,
  };
}

function makeTopDownHandler({ delayMs = 0, onInvoke = null } = {}) {
  return async ({ region, depth }) => {
    if (onInvoke) {
      onInvoke(region, depth);
    }
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return {
      regionPatch: {
        environmentPayload: {
          ...region.environmentPayload,
          visitedDepth: depth,
          deterministicTag: roundMetric(hashUnitInterval(region.regionId, 'tag'), 6),
        },
      },
    };
  };
}

function makeFusionHandler(overrides = {}) {
  return async ({ leftRegion, rightRegion, blendBufferMeters }) => ({
    blendWidthMeters: roundMetric(blendBufferMeters * 0.5, 3),
    boundarySampleCount: 8,
    writtenRegionIds: [leftRegion.regionId, rightRegion.regionId],
    sharedArchetypeIds: [],
    metrics: { overlapMeters: roundMetric(blendBufferMeters * 0.1, 3) },
    ...overrides,
  });
}

/* ------------------------------------------------------------------------- */
/* V-Cycle scheduling                                                         */
/* ------------------------------------------------------------------------- */

test('V-Cycle honours arbitrary organic fanout (2/4/5) and processes every layer', async () => {
  const scene = buildSyntheticScene();
  const result = await runVCycleHierarchy({
    sceneIR: scene,
    maxDepth: 2,
    concurrencyLimit: 3,
    topDownHandler: makeTopDownHandler(),
    bottomUpFusionHandler: makeFusionHandler(),
  });

  assert.equal(result.stats.regionCount, 15);
  assert.deepEqual(result.topDownPasses.map((pass) => pass.depth), [0, 1, 2]);
  assert.deepEqual(result.topDownPasses.map((pass) => pass.regionIds.length), [1, 3, 11]);
  assert.deepEqual(result.bottomUpPasses.map((pass) => pass.depth), [2, 1]);
  assert.equal(result.stats.maxDepthReached, 2);

  const subZoneCounts = ['biome_alpha', 'biome_beta', 'biome_gamma'].map(
    (biomeId) => scene.regions.filter((region) => region.parentRegionId === biomeId).length,
  );
  assert.deepEqual(subZoneCounts, [2, 4, 5]);

  // Every layer is visited and every region is marked complete.
  for (const region of result.sceneIR.regions) {
    assert.equal(region.topDownStatusType, 'Completed');
    assert.equal(region.bottomUpFusionStatusType, 'Completed');
    assert.equal(region.environmentPayload.visitedDepth, region.depth);
  }
});

test('Top-Down concurrency is bounded and the merged result is deterministic', async () => {
  const scene = buildSyntheticScene();
  let active = 0;
  let maxActive = 0;
  const instrumented = async (context) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      return await makeTopDownHandler({ delayMs: 3 })(context);
    } finally {
      active -= 1;
    }
  };

  const first = await runVCycleHierarchy({
    sceneIR: scene,
    maxDepth: 2,
    concurrencyLimit: 3,
    topDownHandler: instrumented,
    bottomUpFusionHandler: makeFusionHandler(),
  });
  assert.ok(maxActive <= 3, `concurrency exceeded the limit: ${maxActive}`);
  assert.ok(maxActive >= 2, `regions did not run concurrently: ${maxActive}`);

  const second = await runVCycleHierarchy({
    sceneIR: scene,
    maxDepth: 2,
    concurrencyLimit: 3,
    topDownHandler: makeTopDownHandler(),
    bottomUpFusionHandler: makeFusionHandler(),
  });
  assert.equal(canonicalStringify(first.sceneIR), canonicalStringify(second.sceneIR));
  assert.equal(first.stats.topDownInvocations, second.stats.topDownInvocations);
  assert.deepEqual(
    first.topDownPasses.map((pass) => pass.regionIds),
    second.topDownPasses.map((pass) => pass.regionIds),
  );
});

test('Bottom-Up derives each unordered adjacency pair exactly once', async () => {
  const scene = buildSyntheticScene({ withSubZones: false });
  // Three fully overlapping world regions with all-to-all declared neighbours:
  // both the declared links and the spatial probe find all three pairs, so the
  // runner must de-duplicate them into exactly three unordered pairs.
  const regions = [
    makeRegion({
      regionId: 'world_root',
      parentRegionId: null,
      depth: 0,
      regionRoleType: 'World',
      biomeType: null,
      centerXZ: [0, 0],
      radius: 600,
      blend: 30,
      neighbors: [],
      childRegionIds: ['zone_a', 'zone_b', 'zone_c'],
    }),
    makeRegion({
      regionId: 'zone_a',
      parentRegionId: 'world_root',
      depth: 1,
      regionRoleType: 'Biome',
      biomeType: 'Forest',
      centerXZ: [-40, 0],
      radius: 200,
      blend: 30,
      neighbors: ['zone_b', 'zone_c'],
      childRegionIds: [],
    }),
    makeRegion({
      regionId: 'zone_b',
      parentRegionId: 'world_root',
      depth: 1,
      regionRoleType: 'Biome',
      biomeType: 'Mountain',
      centerXZ: [40, 0],
      radius: 200,
      blend: 30,
      neighbors: ['zone_a', 'zone_c'],
      childRegionIds: [],
    }),
    makeRegion({
      regionId: 'zone_c',
      parentRegionId: 'world_root',
      depth: 1,
      regionRoleType: 'Biome',
      biomeType: 'Lake',
      centerXZ: [0, 60],
      radius: 200,
      blend: 30,
      neighbors: ['zone_a', 'zone_b'],
      childRegionIds: [],
    }),
  ];
  const result = await runVCycleHierarchy({
    sceneIR: { ...scene, regions },
    maxDepth: 1,
    concurrencyLimit: 4,
    topDownHandler: makeTopDownHandler(),
    bottomUpFusionHandler: makeFusionHandler(),
  });

  const pairKeys = result.bottomUpPasses[0].seamPairKeys;
  assert.deepEqual(pairKeys, ['zone_a|zone_b', 'zone_a|zone_c', 'zone_b|zone_c']);
  assert.equal(new Set(pairKeys).size, pairKeys.length);
  assert.equal(result.bottomUpPasses[0].seamIds.length, 3);
  // Spatial probe and declared links must both be recorded on the same pair.
  const pair = result.bottomUpPasses[0];
  assert.equal(pair.seamPairKeys.length, pair.seamIds.length);
  const fusion = result.seamFusions[0];
  assert.equal(fusion.seamDomainType, 'GeometrySeam');
  assert.equal(fusion.blendWidthMeters <= fusion.blendBufferMeters, true);
  assert.deepEqual(fusion.regionIds, [...fusion.regionIds].sort());
});

test('Bottom-Up refuses to write outside the shared blend band', async () => {
  const scene = buildSyntheticScene({ withSubZones: false });
  const baseOptions = {
    sceneIR: scene,
    maxDepth: 1,
    concurrencyLimit: 2,
    topDownHandler: makeTopDownHandler(),
  };

  await assert.rejects(
    () =>
      runVCycleHierarchy({
        ...baseOptions,
        bottomUpFusionHandler: async ({ blendBufferMeters, leftRegion, rightRegion }) => ({
          blendWidthMeters: blendBufferMeters + 5,
          writtenRegionIds: [leftRegion.regionId, rightRegion.regionId],
        }),
      }),
    (error) => error.code === 'SEAM_WRITE_OUT_OF_SCOPE',
  );

  await assert.rejects(
    () =>
      runVCycleHierarchy({
        ...baseOptions,
        bottomUpFusionHandler: async ({ leftRegion, rightRegion }) => ({
          blendWidthMeters: 4,
          writtenRegionIds: [leftRegion.regionId, rightRegion.regionId, 'world_root'],
        }),
      }),
    (error) => error.code === 'SEAM_WRITE_OUT_OF_SCOPE',
  );

  await assert.rejects(
    () =>
      runVCycleHierarchy({
        ...baseOptions,
        bottomUpFusionHandler: async ({ leftRegion, rightRegion }) => ({
          blendWidthMeters: 4,
          writtenRegionIds: [leftRegion.regionId, rightRegion.regionId],
          metrics: { bad: Number.NaN },
        }),
      }),
    (error) => error.code === 'INVALID_FUSION_OUTCOME',
  );
});

test('the region expander grows leaves with arbitrary fanout up to maxDepth', async () => {
  const scene = buildSyntheticScene({ withSubZones: false });
  const fanoutByBiome = { biome_alpha: 2, biome_beta: 3, biome_gamma: 5 };
  const expanded = await runVCycleHierarchy({
    sceneIR: scene,
    maxDepth: 3,
    concurrencyLimit: 4,
    topDownHandler: makeTopDownHandler(),
    bottomUpFusionHandler: makeFusionHandler(),
    regionExpander: ({ region, depth }) => {
      if (depth >= 3) {
        return [];
      }
      const fanout = depth === 1 ? fanoutByBiome[region.regionId] ?? 2 : 2;
      const radius = 200;
      const children = [];
      for (let index = 0; index < fanout; index += 1) {
        const angle = (360 / fanout) * index;
        const radians = (angle * Math.PI) / 180;
        children.push({
          regionId: `${region.regionId}_m${index + 1}`,
          regionRoleType: depth + 1 === 3 ? 'MicroArea' : 'SubZone',
          biomeType: region.biomeType ?? 'Custom',
          regionName: `${region.regionName} child ${index + 1}`,
          spatialFootprint: footprintCircle(
            [
              roundMetric(region.spatialFootprint.centerXZ[0] + Math.cos(radians) * radius * 0.45, 2),
              roundMetric(region.spatialFootprint.centerXZ[1] + Math.sin(radians) * radius * 0.45, 2),
            ],
            roundMetric(radius * 0.42, 2),
            10,
          ),
          neighborRegionIds: fanout > 1 ? [`${region.regionId}_m${((index + 1) % fanout) + 1}`] : [],
          topDownStatusType: 'Pending',
          bottomUpFusionStatusType: 'Pending',
          rough3cFlowIntent: region.rough3cFlowIntent,
          environmentPayload: {},
        });
      }
      return children;
    },
  });

  // 3 biomes grow into 2+3+5 = 10 sub-zones, then each sub-zone into 2 micro areas.
  assert.equal(expanded.stats.expandedRegionCount, 10 + 20);
  assert.equal(expanded.stats.regionCount, 1 + 3 + 10 + 20);
  assert.equal(expanded.stats.maxDepthReached, 3);
  assert.deepEqual(expanded.topDownPasses.map((pass) => pass.depth), [0, 1, 2, 3]);
  const depth2Counts = ['biome_alpha', 'biome_beta', 'biome_gamma'].map(
    (biomeId) => expanded.sceneIR.regions.filter((region) => region.parentRegionId === biomeId).length,
  );
  assert.deepEqual(depth2Counts, [2, 3, 5]);
  for (const region of expanded.sceneIR.regions) {
    for (const neighbourId of region.neighborRegionIds) {
      const neighbour = expanded.sceneIR.regions.find((entry) => entry.regionId === neighbourId);
      assert.ok(neighbour, `neighbour ${neighbourId} must exist`);
      assert.equal(
        neighbour.neighborRegionIds.includes(region.regionId),
        true,
        'expanded neighbour links must be symmetric',
      );
    }
  }
});

test('V-Cycle rejects an invalid scene, depth and concurrency limit', async () => {
  const scene = buildSyntheticScene();
  await assert.rejects(
    () =>
      runVCycleHierarchy({
        sceneIR: { regions: [] },
        maxDepth: 2,
        topDownHandler: makeTopDownHandler(),
        bottomUpFusionHandler: makeFusionHandler(),
      }),
    (error) => error.code === 'INVALID_SCENE_INPUT',
  );
  await assert.rejects(
    () =>
      runVCycleHierarchy({
        sceneIR: scene,
        maxDepth: 99,
        topDownHandler: makeTopDownHandler(),
        bottomUpFusionHandler: makeFusionHandler(),
      }),
    (error) => error.code === 'INVALID_MAX_DEPTH',
  );
  await assert.rejects(
    () =>
      runVCycleHierarchy({
        sceneIR: scene,
        maxDepth: 1,
        concurrencyLimit: 0,
        topDownHandler: makeTopDownHandler(),
        bottomUpFusionHandler: makeFusionHandler(),
      }),
    (error) => error.code === 'INVALID_CONCURRENCY_LIMIT',
  );
});

/* ------------------------------------------------------------------------- */
/* Op.0 constraint derivation                                                 */
/* ------------------------------------------------------------------------- */

function buildSlotInput(overrides = {}) {
  return {
    slotIndex: 0,
    slotName: 'ProbeSlot',
    semanticSurfaceType: 'PaintedMetal',
    uvLayoutType: 'UniqueBaked',
    textures: {
      albedo: 'assets/shared/textures/probe_albedo.png',
      normal: 'assets/shared/textures/probe_normal.png',
      orm: 'assets/shared/textures/probe_orm.png',
    },
    ...overrides,
  };
}

function buildEntry(overrides = {}) {
  return {
    assetId: 'probe_asset',
    assetName: 'ProbeAsset',
    categoryType: 'Props',
    meshPath: 'assets/props/probe_asset/mesh.glb',
    boundsMin: [-0.5, 0, -0.5],
    boundsMax: [0.5, 1, 0.5],
    triangleCount: 100,
    lodPaths: [],
    frontAxisType: 'NegZ',
    pivotType: 'BottomCenter',
    presentStreamTypes: ['Position', 'Normal', 'Tangent', 'TexCoord0'],
    materialSlotInputs: [buildSlotInput()],
    initialScalars: { roughnessFactor: 0.5 },
    initialVectors: { baseColorTint: [1, 1, 1, 1] },
    constraintStrengthOverrideType: null,
    ...overrides,
  };
}

test('Op.0 derives constraint strength from UV layout, textures and overrides', () => {
  const mapping = [
    ['UniqueBaked', 'LockDetail'],
    ['TrimSheet', 'LockDetail'],
    ['Tileable', 'GuideStructure'],
    ['Triplanar', 'GuideStructure'],
  ];
  for (const [uvLayoutType, expected] of mapping) {
    const entry = buildEntry({ materialSlotInputs: [buildSlotInput({ uvLayoutType })] });
    assert.equal(deriveConstraintStrengthType(entry.materialSlotInputs[0]), expected, uvLayoutType);
    const asset = decomposeAssetEntry(entry);
    assert.equal(asset.initialBindings.constraintStrengthType, expected);
    assert.equal(asset.materialSlots[0].constraintStrengthType, expected);
  }

  const untextured = buildEntry({ materialSlotInputs: [buildSlotInput({ textures: {} })] });
  assert.equal(deriveConstraintStrengthType(untextured.materialSlotInputs[0]), 'IgnoreReference');
  assert.equal(decomposeAssetEntry(untextured).initialBindings.constraintStrengthType, 'IgnoreReference');

  const overridden = buildEntry({ constraintStrengthOverrideType: 'GuideStructure' });
  assert.equal(decomposeAssetEntry(overridden).initialBindings.constraintStrengthType, 'GuideStructure');

  const foliage = buildEntry({
    categoryType: 'Foliage',
    materialSlotInputs: [buildSlotInput({ semanticSurfaceType: 'Foliage', uvLayoutType: 'Tileable', textures: {} })],
  });
  const foliageAsset = decomposeAssetEntry(foliage);
  assert.equal(foliageAsset.vertexStreams.requiredStreamTypes.includes('SmoothOutlineNormal'), true);
  assert.equal(foliageAsset.vertexStreams.requiredStreamTypes.includes('Color0SemanticMasks'), true);
});

/* ------------------------------------------------------------------------- */
/* Operator chain helpers                                                     */
/* ------------------------------------------------------------------------- */

async function runThroughSculpt(studio, { maxDepth = 3 } = {}) {
  const library = await studio.kernel.invoke(
    'pgp.ingest.decompose_asset',
    createSampleAssetSourcePackage(),
    { params: {} },
  );
  const blockout = await studio.kernel.invoke(
    'pgp.stage1.blockout_synthesize',
    createSampleBlockoutGuideline(),
    { params: {} },
  );
  const sculpted = await studio.kernel.invoke('pgp.stage2.sculpt_geometry_vcycle', blockout.outputIR, {
    params: { maxDepth, microAreaFanoutRange: [2, 5] },
    context: { assets: library.outputIR.assets },
  });
  return { library: library.outputIR, blockout: blockout.outputIR, sculpted: sculpted.outputIR };
}

async function runThroughDeclared(studio, options = {}) {
  const { library, blockout, sculpted } = await runThroughSculpt(studio, options);
  const declared = await studio.kernel.invoke(
    'pgp.stage3.declare_material_vcycle',
    sculpted,
    { params: {}, context: { assets: library.assets } },
  );
  return { library, blockout, sculpted, declared: declared.outputIR };
}

/* ------------------------------------------------------------------------- */
/* Op.1                                                                       */
/* ------------------------------------------------------------------------- */

test('Op.1 produces non-rigid biome partitions with 2/4/5 sub-zones and no 3C lock-in', async () => {
  const studio = createStudioRuntime();
  const blockout = (await studio.kernel.invoke(
    'pgp.stage1.blockout_synthesize',
    createSampleBlockoutGuideline(),
    { params: {} },
  )).outputIR;

  const subZoneCounts = ['biome_forest_west', 'biome_lake_east', 'biome_mountain_north'].map(
    (biomeId) => blockout.regions.filter((region) => region.parentRegionId === biomeId).length,
  );
  assert.deepEqual(subZoneCounts, [4, 2, 5]);
  assert.equal(Object.prototype.hasOwnProperty.call(blockout, 'grounded3CSpec'), false);
  assert.equal(validateSceneHierarchyIR(blockout).ok, true);
  for (const region of blockout.regions) {
    assert.notEqual(region.rough3cFlowIntent, null);
    assert.equal(region.geometryEntities.length, 0);
    for (const neighbourId of region.neighborRegionIds) {
      const neighbour = blockout.regions.find((entry) => entry.regionId === neighbourId);
      assert.equal(neighbour.neighborRegionIds.includes(region.regionId), true);
    }
  }
  assert.equal(blockout.contentHash, contentHash(blockout));
});

/* ------------------------------------------------------------------------- */
/* Op.2                                                                       */
/* ------------------------------------------------------------------------- */

test('Op.2 sculpts a geometry-only scene with L0 sun/sky and geometry seam fusion', async () => {
  const studio = createStudioRuntime();
  const { sculpted } = await runThroughSculpt(studio);

  assert.equal(sculpted.stageType, 'SculptedGeometryScene');
  assert.equal(validateSceneHierarchyIR(sculpted).ok, true, JSON.stringify(validateSceneHierarchyIR(sculpted).errors));
  assert.equal(sculpted.contentHash, contentHash(sculpted));

  const root = sculpted.regions.find((region) => region.regionId === sculpted.rootRegionId);
  assert.equal(typeof root.environmentPayload.sun.azimuthDegrees, 'number');
  assert.equal(typeof root.environmentPayload.sky.skyModelType, 'string');

  const entities = sculpted.regions.flatMap((region) => region.geometryEntities);
  assert.ok(entities.length > 0);
  for (const entity of entities) {
    assert.equal(entity.geometryOnly, true);
    assert.equal(entity.declaredMaterialArchetypeId, null);
    assert.deepEqual(entity.textureInputTypes, []);
  }

  const seams = sculpted.regions.flatMap((region) => region.seamFusions);
  assert.ok(seams.length > 0);
  for (const seam of seams) {
    assert.equal(seam.seamDomainType, 'GeometrySeam');
    assert.equal(seam.blendWidthMeters <= seam.blendBufferMeters, true);
  }
  const deepest = Math.max(...sculpted.regions.map((region) => region.depth));
  assert.equal(deepest, 3);
  const deepestEntities = sculpted.regions.filter((region) => region.depth === deepest).flatMap((region) => region.geometryEntities);
  assert.equal(deepestEntities.length, entities.length);
});

test('Op.2 respects maxDepth 1 and 2 without assuming a fixed tree', async () => {
  const studio = createStudioRuntime();
  const shallow = await runThroughSculpt(studio, { maxDepth: 1 });
  assert.equal(Math.max(...shallow.sculpted.regions.map((region) => region.depth)), 1);
  assert.ok(shallow.sculpted.regions.flatMap((region) => region.geometryEntities).length > 0);

  const medium = await runThroughSculpt(studio, { maxDepth: 2 });
  assert.equal(Math.max(...medium.sculpted.regions.map((region) => region.depth)), 2);
  const mediumEntities = medium.sculpted.regions.flatMap((region) => region.geometryEntities);
  assert.ok(mediumEntities.length > 0);
  assert.equal(
    medium.sculpted.regions.filter((region) => region.depth === 2).flatMap((region) => region.geometryEntities).length,
    mediumEntities.length,
  );
});

/* ------------------------------------------------------------------------- */
/* Op.3A / Op.3B                                                              */
/* ------------------------------------------------------------------------- */

test('Op.3A anchors the Grounded3CSpec to the sculpted scene hash and mirrors evidence', async () => {
  const studio = createStudioRuntime();
  const { library, sculpted } = await runThroughSculpt(studio);
  const calibration = await studio.kernel.invoke('pgp.gameplay.calibrate_3c', sculpted, {
    params: {},
    context: { assets: library.assets },
  });
  const spec = calibration.outputIR.grounded3CSpec;
  assert.equal(validateGrounded3CSpec(spec).ok, true, JSON.stringify(validateGrounded3CSpec(spec).errors));
  assert.equal(spec.sculptedSceneContentHash, sculpted.contentHash);
  assert.equal(spec.evidence.calibratedFromHash, sculpted.contentHash);
  assert.deepEqual(calibration.outputIR.calibrationMetrics, {
    terrainSampleCount: spec.evidence.terrainSampleCount,
    sampledSlopeDegrees: spec.evidence.sampledSlopeDegrees,
    maxCoverHeightMeters: spec.evidence.maxCoverHeightMeters,
    traversableWidthMeters: spec.evidence.traversableWidthMeters,
    landmarkSightlineCount: spec.evidence.landmarkSightlineCount,
  });
  assert.ok(calibration.outputIR.gameplayLogicPlan.checkpoints.length >= 3);
  assert.ok(calibration.outputIR.gameplayLogicPlan.traversalRoutes.length >= 1);
  assert.ok(calibration.outputIR.gameplayLogicPlan.coverAnchors.length >= 1);
});

test('Op.3A refuses a tampered sculpted scene', async () => {
  const studio = createStudioRuntime();
  const { sculpted } = await runThroughSculpt(studio);
  const tampered = structuredClone(sculpted);
  tampered.regions[0].environmentPayload.climate.windSpeedMetersPerSecond = 99;
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.gameplay.calibrate_3c', tampered, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error.code === 'SCULPTED_SCENE_MUTATED',
  );
});

test('Op.3B declares every slot, fuses material seams and converges the archetype budget', async () => {
  const studio = createStudioRuntime();
  const { sculpted, declared } = await runThroughDeclared(studio);

  assert.equal(declared.stageType, 'DeclaredMaterialScene');
  assert.equal(validateSceneHierarchyIR(declared).ok, true, JSON.stringify(validateSceneHierarchyIR(declared).errors));
  assert.equal(declared.contentHash, contentHash(declared));

  const entities = declared.regions.flatMap((region) => region.geometryEntities);
  const declarations = declared.regions.flatMap((region) => region.materialDeclarations);
  assert.equal(declarations.length, entities.length);
  for (const entity of entities) {
    assert.notEqual(entity.declaredMaterialArchetypeId, null);
    const entityDeclarations = declarations.filter((entry) => entry.entityId === entity.entityId);
    assert.equal(entityDeclarations.length >= 1, true);
    assert.equal(
      entityDeclarations.some((entry) => entry.materialArchetypeId === entity.declaredMaterialArchetypeId),
      true,
    );
  }
  const archetypes = new Set(declarations.map((entry) => entry.materialArchetypeId));
  assert.ok(archetypes.size <= 16, `archetype budget exceeded: ${archetypes.size}`);

  const materialSeams = declared.regions
    .flatMap((region) => region.seamFusions)
    .filter((fusion) => fusion.seamDomainType === 'MaterialSeam');
  assert.ok(materialSeams.length > 0);
  for (const seam of materialSeams) {
    assert.equal(seam.blendWidthMeters <= seam.blendBufferMeters, true);
  }
  // Geometry seams from Stage 2 must survive the material declaration pass.
  assert.equal(
    declared.regions.flatMap((region) => region.seamFusions).some((fusion) => fusion.seamDomainType === 'GeometrySeam'),
    true,
  );
});

/* ------------------------------------------------------------------------- */
/* Op.4                                                                       */
/* ------------------------------------------------------------------------- */

test('Op.4 derives vertex stream gaps, constraint-driven texture plans and cache statistics', async () => {
  const studio = createStudioRuntime();
  const { library, declared } = await runThroughDeclared(studio);
  const compiled = (await studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', declared, {
    params: {},
    context: { assets: library.assets },
  })).outputIR;

  assert.equal(compiled.stageType, 'CompiledLookDevScene');
  assert.equal(validateSceneHierarchyIR(compiled).ok, true, JSON.stringify(validateSceneHierarchyIR(compiled).errors));
  assert.equal(compiled.contentHash, contentHash(compiled));

  const refs = compiled.regions.flatMap((region) => region.compiledLookDevRefs);
  const declarations = compiled.regions.flatMap((region) => region.materialDeclarations);
  assert.equal(refs.length, declarations.length);

  const summary = compiled.compileSummary;
  assert.equal(summary.totalCompilationRequests, declarations.length);
  assert.equal(summary.compileCacheHits + summary.uniqueCompilationCount, summary.totalCompilationRequests);
  assert.ok(summary.compileCacheHits > 0, 'repeated materials must hit the compile cache');
  assert.ok(summary.uniqueCompilationCount < summary.totalCompilationRequests);
  assert.ok(summary.vertexStreamCompletionCount > 0, 'declared streams not present in the source must be completed');
  assert.ok(summary.compiledTextureCount > 0);

  const dccOperatorIds = new Set(
    refs.flatMap((ref) => ref.vertexStreamCompletionPlan.completionSteps.map((step) => step.dccOperatorId)),
  );
  assert.equal(dccOperatorIds.has('dcc.geom.recompute_tangents'), true);
  assert.equal(dccOperatorIds.has('dcc.bake.semantic_mask_ao_curvature'), true);
  assert.equal(dccOperatorIds.has('dcc.geom.smooth_outline_normals'), true);

  const constraintTypes = new Set(declarations.map((declaration) => declaration.constraintStrengthType));
  assert.deepEqual([...constraintTypes].sort(), ['GuideStructure', 'IgnoreReference', 'LockDetail']);
  for (const ref of refs) {
    // Only the entries stamped `File` produce a cached texture; an input consumed inside the bake
    // names no path at all, so the old "plan length equals cached path count" invariant is wrong.
    const fileEntries = ref.textureCompilationPlan.filter((entry) => entry.artifactOutputType === 'File');
    assert.equal(fileEntries.length, ref.compiledTexturePaths.length);
    for (const entry of ref.textureCompilationPlan) {
      if (entry.artifactOutputType === 'InsideBake') {
        assert.equal(entry.outputPath, null, 'a channel consumed inside the bake must not name a file');
      } else {
        assert.equal(typeof entry.outputPath, 'string');
        assert.equal(ref.compiledTexturePaths.includes(entry.outputPath), true);
      }
    }
    for (const entry of ref.textureCompilationPlan) {
      assert.equal(entry.constraintStrengthType, ref.constraintStrengthType);
      if (ref.constraintStrengthType === 'IgnoreReference') {
        assert.equal(entry.sourceRef, null);
        assert.equal(entry.sourceUsageType, 'Ignored');
      } else if (ref.constraintStrengthType === 'GuideStructure') {
        assert.equal(entry.sourceUsageType, 'StructureOnly');
      } else {
        assert.equal(entry.sourceUsageType, 'FullTransfer');
      }
    }
    const planPaths = ref.textureCompilationPlan
      .filter((entry) => entry.artifactOutputType === 'File')
      .map((entry) => entry.outputPath)
      .sort();
    assert.deepEqual([...ref.compiledTexturePaths].sort(), planPaths);
  }
});

test('Op.4 compilation is deterministic and re-running yields identical cache accounting', async () => {
  const studio = createStudioRuntime();
  const { library, declared } = await runThroughDeclared(studio);
  const first = (await studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', declared, {
    params: {},
    context: { assets: library.assets },
  })).outputIR;
  const second = (await studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', declared, {
    params: {},
    context: { assets: library.assets },
  })).outputIR;
  assert.equal(canonicalStringify(first), canonicalStringify(second));
  assert.deepEqual(first.compileSummary, second.compileSummary);
  assert.equal(first.contentHash, second.contentHash);
});

test('Op.4 refuses unknown assets and an unanchored declared scene', async () => {
  const studio = createStudioRuntime();
  const { declared } = await runThroughDeclared(studio);
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', declared, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error.code === 'ASSET_LIBRARY_REQUIRED',
  );

  const tampered = structuredClone(declared);
  const regionWithDeclarations = tampered.regions.find((region) => region.materialDeclarations.length > 0);
  assert.ok(regionWithDeclarations, 'the declared scene must contain at least one declaration');
  // A schema-valid mutation: the payload changes while the stored content hash
  // does not, so only the operator's integrity check can catch it.
  regionWithDeclarations.materialDeclarations[0].materialParameters.scalars.roughnessFactor = 0.11;
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', tampered, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error.code === 'DECLARED_SCENE_MUTATED',
  );

  const structurallyBroken = structuredClone(declared);
  const brokenRegion = structurallyBroken.regions.find((region) => region.materialDeclarations.length > 0);
  brokenRegion.materialDeclarations[0].materialArchetypeId = 'mmat_other_surface';
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.stage4.compile_dcc_lookdev', structurallyBroken, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error.code === 'PGP_SCHEMA_VALIDATION_FAILED',
  );
});

test('operator implementations reject inputs from the wrong stage', async () => {
  const studio = createStudioRuntime();
  const { sculpted } = await runThroughSculpt(studio);
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.stage2.sculpt_geometry_vcycle', sculpted, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error instanceof PgpError,
  );
  await assert.rejects(
    () =>
      studio.kernel.invoke('pgp.stage3.declare_material_vcycle', sculpted, {
        params: {},
        context: { assets: [] },
      }),
    (error) => error.code === 'ASSET_LIBRARY_REQUIRED',
  );
  assert.ok(REPO_ROOT.length > 0);
});