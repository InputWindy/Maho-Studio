/**
 * Op.2 - pgp.stage2.sculpt_geometry_vcycle
 *
 * Geometry-only sculpting driven by the generic V-Cycle orchestrator:
 *
 *   Top-Down  L0 world environment (sun / sky / climate)
 *             L1 biome landscape
 *             L2 terrain, water, vegetation
 *             L3 micro-area prop placement from pure-geometry AssetIR
 *
 *   Bottom-Up L3->L2 -> L2->L1 -> L1->L0 geometry seam fusion
 *
 * Region growth is organic and non-rigid: every leaf may split into an arbitrary
 * number of children chosen deterministically from the requested fanout range,
 * so a three-biome world can legitimately produce 2 / 4 / 5 sub-zones. Nothing
 * here assumes four children.
 *
 * Everything produced here is frozen geometry: `geometryOnly` entities with no
 * baked material or texture, ready to be declared by Stage 3B and compiled by
 * Stage 4 while gameplay calibration (Stage 3A) runs in parallel.
 */

import {
  PgpError,
  contentHash,
  hashUnitInterval,
  isPlainObject,
  roundMetric,
  uniqueSorted,
} from '../core/canonical.mjs';
import {
  BIOME_TYPES,
  PGP_SCHEMA_VERSION,
  SCENE_HIERARCHY_IR_SCHEMA,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';
import { footprintBoundingRadius, runVCycleHierarchy } from '../core/vcycle_runner.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.stage2Sculpt;

const DEFAULT_CONCURRENCY_LIMIT = 4;
const DEFAULT_FANOUT_RANGE = Object.freeze([2, 5]);

const CATEGORY_TYPES_BY_BIOME = Object.freeze({
  Mountain: ['Architecture', 'Props', 'Foliage'],
  Lake: ['Props', 'Foliage'],
  Forest: ['Foliage', 'Props', 'Architecture'],
  Desert: ['Props', 'Architecture'],
  Ruin: ['Architecture', 'Props', 'Decals'],
  Industrial: ['Architecture', 'Props', 'Lighting'],
  Coastal: ['Foliage', 'Props'],
  Custom: ['Props', 'Architecture'],
});

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Stage',
  skillId: 'pgp-stage2-sculpt-geometry',
  inputSchemaType: SCENE_HIERARCHY_IR_SCHEMA,
  outputSchemaType: SCENE_HIERARCHY_IR_SCHEMA,
  executorModeType: 'DeterministicCode',
  childOperatorIds: [],
  invariantGateIds: [
    'gate.output.canonical-json',
    'gate.output.no-machine-path',
    'gate.output.engine-agnostic',
    'gate.output.content-hash-integrity',
    'gate.scene.stage-transition',
    'gate.lineage.hashes',
  ],
  description:
    'Sculpt a geometry-only world through a non-rigid V-Cycle: top-down biome/terrain/micro-area elaboration plus bottom-up geometry seam fusion.',
  stageOrdinal: 2,
  expectedInputStageType: 'BlockoutScene',
  expectedOutputStageType: 'SculptedGeometryScene',
});

function assertAssetLibrary(assets) {
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new PgpError('Op.2 requires a non-empty AssetIR library in context.assets', {
      code: 'ASSET_LIBRARY_REQUIRED',
    });
  }
  const byId = new Map();
  for (const asset of assets) {
    if (!isPlainObject(asset) || typeof asset.assetId !== 'string') {
      throw new PgpError('every AssetIR in context.assets must carry an assetId', {
        code: 'INVALID_ASSET_LIBRARY',
      });
    }
    byId.set(asset.assetId, asset);
  }
  return byId;
}

function buildWorldEnvironment(region, styleType) {
  const elevationDegrees = roundMetric(18 + hashUnitInterval(region.regionId, 'sun-elevation') * 44, 2);
  const azimuthDegrees = roundMetric(hashUnitInterval(region.regionId, 'sun-azimuth') * 360, 2);
  const intensityLux = roundMetric(16000 + elevationDegrees * 420, 0);
  const warm = hashUnitInterval(region.regionId, 'sun-warmth');
  const skyModelType = styleType === 'Realistic' ? 'PhysicalSky' : 'StylizedGradient';
  return {
    sun: {
      azimuthDegrees,
      elevationDegrees,
      intensityLux,
      colorTint: [
        roundMetric(1 + warm * 0.15, 4),
        roundMetric(0.94 + warm * 0.06, 4),
        roundMetric(0.86 + (1 - warm) * 0.08, 4),
      ],
      discAngularDiameterDegrees: 0.53,
    },
    sky: {
      skyModelType,
      turbidity: roundMetric(1.6 + hashUnitInterval(region.regionId, 'turbidity') * 4.4, 3),
      horizonTint: [0.72, 0.78, 0.86],
      zenithTint: [0.18, 0.34, 0.66],
      groundTint: [0.24, 0.22, 0.19],
    },
    climate: {
      weatherType: hashUnitInterval(region.regionId, 'weather') > 0.72 ? 'Overcast' : 'Clear',
      windSpeedMetersPerSecond: roundMetric(0.5 + hashUnitInterval(region.regionId, 'wind') * 6.5, 2),
      fogDensity: roundMetric(0.0005 + hashUnitInterval(region.regionId, 'fog') * 0.004, 5),
    },
  };
}

function terrainMacroFor(region) {
  const seed = region.regionId;
  return {
    baseElevationMeters: roundMetric(hashUnitInterval(seed, 'base-elevation') * 46, 2),
    ridgeAmplitudeMeters: roundMetric(3 + hashUnitInterval(seed, 'ridge-amplitude') * 22, 2),
    erosionFactor: roundMetric(0.2 + hashUnitInterval(seed, 'erosion') * 0.6, 3),
    slopeBiasDegrees: roundMetric(4 + hashUnitInterval(seed, 'slope-bias') * 22, 2),
    waterTableDepthMeters: roundMetric(0.5 + hashUnitInterval(seed, 'water-table') * 6, 2),
  };
}

function waterFor(region) {
  const isWaterBiome = region.biomeType === 'Lake' || region.biomeType === 'Coastal';
  return {
    hasWater: isWaterBiome || hashUnitInterval(region.regionId, 'water') > 0.82,
    waterLevelMeters: roundMetric(hashUnitInterval(region.regionId, 'water-level') * 3.5, 2),
    flowSpeedMetersPerSecond: roundMetric(hashUnitInterval(region.regionId, 'flow') * 1.4, 3),
  };
}

function vegetationFor(region) {
  const forestBias = region.biomeType === 'Forest' ? 0.55 : region.biomeType === 'Mountain' ? 0.3 : 0.16;
  return {
    canopyDensity: roundMetric(forestBias + hashUnitInterval(region.regionId, 'canopy') * 0.4, 3),
    understoryDensity: roundMetric(forestBias * 0.8 + hashUnitInterval(region.regionId, 'understory') * 0.3, 3),
  };
}

function selectAssetsForRegion(region, assets) {
  const allowedCategories = CATEGORY_TYPES_BY_BIOME[region.biomeType] ?? ['Props', 'Architecture'];
  const matching = assets.filter((asset) => allowedCategories.includes(asset.categoryType));
  return matching.length > 0 ? matching : assets;
}

function placeGeometryEntities(region, assets) {
  const candidates = selectAssetsForRegion(region, assets);
  if (candidates.length === 0) {
    return [];
  }
  const [centerX, centerZ] = region.spatialFootprint.centerXZ;
  const radius = Math.max(footprintBoundingRadius(region.spatialFootprint), 1);
  const budgetDraw = hashUnitInterval(region.regionId, 'entity-budget');
  const count = 1 + Math.floor(budgetDraw * 3);
  const rotationSeed = Math.floor(hashUnitInterval(region.regionId, 'entity-rotation') * 360);
  const entities = [];
  for (let index = 0; index < count; index += 1) {
    const asset = candidates[(rotationSeed + index) % candidates.length];
    const offsetX = (hashUnitInterval(region.regionId, `entity-x-${index}`) - 0.5) * radius * 1.4;
    const offsetZ = (hashUnitInterval(region.regionId, `entity-z-${index}`) - 0.5) * radius * 1.4;
    entities.push({
      entityId: `${region.regionId}_geo${index + 1}`,
      assetId: asset.assetId,
      regionId: region.regionId,
      transform: {
        translateMeters: [roundMetric(centerX + offsetX, 2), 0, roundMetric(centerZ + offsetZ, 2)],
        rotateDegrees: [0, roundMetric(hashUnitInterval(region.regionId, `entity-yaw-${index}`) * 360, 2), 0],
        scaleMeters: [1, 1, 1],
      },
      geometryOnly: true,
      declaredMaterialArchetypeId: null,
      vertexStreamPlan: {
        presentStreamTypes: [...asset.vertexStreams.presentStreamTypes],
        requiredStreamTypes: [...asset.vertexStreams.requiredStreamTypes],
      },
      textureInputTypes: [],
    });
  }
  return entities.sort((left, right) => (left.entityId < right.entityId ? -1 : 1));
}

function buildExpandedChildren({ parent, depth, maxDepth, assets, styleType, fanoutRange }) {
  if (depth >= maxDepth) {
    return [];
  }
  const [minFanout, maxFanout] = fanoutRange;
  const span = Math.max(maxFanout - minFanout + 1, 1);
  const fanout = minFanout + Math.floor(hashUnitInterval(parent.regionId, `fanout-${depth + 1}`) * span);
  const parentRadius = Math.max(footprintBoundingRadius(parent.spatialFootprint), 1);
  const childDepth = depth + 1;
  const roleTypeByDepth = { 1: 'Biome', 2: 'SubZone', 3: 'MicroArea' };
  const roleType = roleTypeByDepth[childDepth] ?? 'MicroArea';
  const idMarker = roleType === 'MicroArea' ? 'micro' : 'sub';
  const phase = hashUnitInterval(parent.regionId, 'child-phase') * 360;
  const angleStep = 360 / fanout;
  const children = [];
  for (let index = 0; index < fanout; index += 1) {
    const angle = phase + angleStep * index;
    const radians = (angle * Math.PI) / 180;
    const centerXZ = [
      roundMetric(parent.spatialFootprint.centerXZ[0] + Math.cos(radians) * parentRadius * 0.45, 2),
      roundMetric(parent.spatialFootprint.centerXZ[1] + Math.sin(radians) * parentRadius * 0.45, 2),
    ];
    const regionId = `${parent.regionId}_${idMarker}${String(index + 1).padStart(2, '0')}`;
    const neighbours = [];
    if (fanout > 1) {
      neighbours.push(
        `${parent.regionId}_${idMarker}${String(((index - 1 + fanout) % fanout) + 1).padStart(2, '0')}`,
        `${parent.regionId}_${idMarker}${String(((index + 1) % fanout) + 1).padStart(2, '0')}`,
      );
    }
    const biomeType =
      parent.biomeType ??
      BIOME_TYPES[Math.floor(hashUnitInterval(regionId, 'biome-type') * BIOME_TYPES.length)];
    children.push({
      regionId,
      regionRoleType: roleType,
      biomeType,
      regionName: `${parent.regionName} ${roleType} ${index + 1}`,
      spatialFootprint: {
        shapeType: 'Circle2D',
        centerXZ,
        radiusMeters: roundMetric(parentRadius * 0.42, 2),
        polygonXZ: null,
        boxHalfExtentsXZ: null,
        blendBufferMeters: roundMetric(
          Math.max(parent.spatialFootprint.blendBufferMeters * 0.5, 1.5),
          2,
        ),
      },
      neighborRegionIds: uniqueSorted(neighbours),
      topDownStatusType: 'Pending',
      bottomUpFusionStatusType: 'Pending',
      rough3cFlowIntent: parent.rough3cFlowIntent
        ? {
            entryDirections: [...parent.rough3cFlowIntent.entryDirections],
            exitDirections: [...parent.rough3cFlowIntent.exitDirections],
            traversalIntentType: parent.rough3cFlowIntent.traversalIntentType,
            landmarkVisibilityTargets: [...parent.rough3cFlowIntent.landmarkVisibilityTargets],
          }
        : null,
      environmentPayload: {
        biomeToneType: `${biomeType}Tone`,
        terrainMacro: terrainMacroFor({ regionId, biomeType }),
        water: waterFor({ regionId, biomeType }),
        vegetation: vegetationFor({ regionId, biomeType }),
        styleProfileType: styleType,
        microAreaBudget: 1 + Math.floor(hashUnitInterval(regionId, 'micro-budget') * 3),
        assetSelectionSeed: Math.floor(hashUnitInterval(regionId, 'asset-seed') * 1024),
      },
      geometryEntities: [],
      materialDeclarations: [],
      compiledLookDevRefs: [],
      seamFusions: [],
    });
  }
  return children;
}

export function buildSculptTopDownHandler({ assets, styleType, effectiveMaxDepth }) {
  const sortedAssets = [...assets].sort((left, right) => (left.assetId < right.assetId ? -1 : 1));
  return async ({ region, depth, sceneIR }) => {
    const payload = isPlainObject(region.environmentPayload) ? region.environmentPayload : {};
    const patch = {};

    if (depth === 0) {
      patch.environmentPayload = { ...payload, ...buildWorldEnvironment(region, styleType) };
    } else {
      const terrainMacro = terrainMacroFor(region);
      const nextPayload = {
        ...payload,
        terrainMacro,
        water: waterFor(region),
        vegetation: vegetationFor(region),
        styleProfileType: styleType,
      };
      if (depth === 1) {
        nextPayload.biomeToneType = payload.biomeToneType ?? `${region.biomeType ?? 'Custom'}Tone`;
      }
      patch.environmentPayload = nextPayload;
    }

    if (depth === effectiveMaxDepth && region.regionId !== sceneIR.rootRegionId) {
      const entities = placeGeometryEntities(region, sortedAssets);
      patch.geometryEntities = entities;
      patch.environmentPayload = {
        ...patch.environmentPayload,
        placedEntityCount: entities.length,
      };
    }
    return { regionPatch: patch };
  };
}

/**
 * Geometry seam fusion: only the shared blend band is written, and the band can
 * never be wider than the thinner of the two region buffers.
 */
export function geometrySeamFusion({ leftRegion, rightRegion, blendBufferMeters }) {
  const leftElevation = leftRegion.environmentPayload?.terrainMacro?.baseElevationMeters ?? 0;
  const rightElevation = rightRegion.environmentPayload?.terrainMacro?.baseElevationMeters ?? 0;
  const seed = `${leftRegion.regionId}|${rightRegion.regionId}`;
  const blendWidthMeters = roundMetric(blendBufferMeters * (0.45 + hashUnitInterval(seed, 'blend-width') * 0.4), 3);
  return {
    blendWidthMeters,
    boundarySampleCount: Math.max(8, Math.round(blendWidthMeters * 6)),
    writtenRegionIds: [leftRegion.regionId, rightRegion.regionId],
    sharedArchetypeIds: [],
    metrics: {
      heightBlendOffsetMeters: roundMetric((rightElevation - leftElevation) * 0.5, 3),
      slopeBlendDegrees: roundMetric(hashUnitInterval(seed, 'slope-blend') * 12, 3),
      erosionBlendFactor: roundMetric(0.3 + hashUnitInterval(seed, 'erosion-blend') * 0.6, 4),
      vegetationBlendFactor: roundMetric(0.4 + hashUnitInterval(seed, 'vegetation-blend') * 0.5, 4),
      waterLevelBlendMeters: roundMetric(hashUnitInterval(seed, 'water-blend') * 1.5, 3),
    },
  };
}

export async function executor({ inputIR, params, context }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== SCENE_HIERARCHY_IR_SCHEMA) {
    throw new PgpError(`Op.2 requires a ${SCENE_HIERARCHY_IR_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  if (inputIR.stageType !== 'BlockoutScene') {
    throw new PgpError(`Op.2 requires a BlockoutScene, received "${inputIR.stageType}"`, {
      code: 'INVALID_INPUT_STAGE',
      details: { stageType: inputIR.stageType },
    });
  }
  const assets = context.assets;
  assertAssetLibrary(assets);

  const requestedMaxDepth = params.maxDepth ?? 3;
  if (!Number.isInteger(requestedMaxDepth) || requestedMaxDepth < 1 || requestedMaxDepth > 3) {
    throw new PgpError('Op.2 maxDepth must be an integer in [1, 3]', {
      code: 'INVALID_MAX_DEPTH',
      details: { maxDepth: requestedMaxDepth },
    });
  }
  const concurrencyLimit = params.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT;
  const fanoutRange = Array.isArray(params.microAreaFanoutRange)
    ? params.microAreaFanoutRange
    : DEFAULT_FANOUT_RANGE;
  if (
    !Array.isArray(fanoutRange) ||
    fanoutRange.length !== 2 ||
    !Number.isInteger(fanoutRange[0]) ||
    !Number.isInteger(fanoutRange[1]) ||
    fanoutRange[0] < 1 ||
    fanoutRange[1] < fanoutRange[0] ||
    fanoutRange[1] > 8
  ) {
    throw new PgpError('microAreaFanoutRange must be [min, max] integers with 1 <= min <= max <= 8', {
      code: 'INVALID_FANOUT_RANGE',
      details: { fanoutRange },
    });
  }

  const styleType = inputIR.styleType;
  const topDownHandler = buildSculptTopDownHandler({
    assets,
    styleType,
    effectiveMaxDepth: requestedMaxDepth,
  });

  const vcycle = await runVCycleHierarchy({
    sceneIR: inputIR,
    maxDepth: requestedMaxDepth,
    concurrencyLimit,
    seamDomainType: 'GeometrySeam',
    topDownHandler,
    bottomUpFusionHandler: geometrySeamFusion,
    regionExpander: ({ region, depth }) => {
      // Only leaves grow; full-fanout sub-trees keep their authored topology.
      if (region.childRegionIds.length > 0) {
        return [];
      }
      return buildExpandedChildren({
        parent: region,
        depth,
        maxDepth: requestedMaxDepth,
        assets,
        styleType,
        fanoutRange,
      });
    },
  });

  const scene = vcycle.sceneIR;
  scene.stageType = 'SculptedGeometryScene';
  scene.styleType = styleType;
  scene.compileSummary = null;
  delete scene.grounded3CSpec;
  scene.contentHash = contentHash(scene);

  const entityCount = scene.regions.reduce((sum, region) => sum + region.geometryEntities.length, 0);
  const usedAssetIds = uniqueSorted(
    scene.regions.flatMap((region) => region.geometryEntities.map((entity) => entity.assetId)),
  );
  const depthHistogram = {};
  for (const region of scene.regions) {
    depthHistogram[region.depth] = (depthHistogram[region.depth] ?? 0) + 1;
  }

  return {
    outputIR: scene,
    diagnostics: {
      sourceSceneId: inputIR.sceneId,
      regionCount: scene.regions.length,
      depthHistogram: Object.fromEntries(
        Object.keys(depthHistogram)
          .map((key) => Number(key))
          .sort((left, right) => left - right)
          .map((depth) => [String(depth), depthHistogram[depth]]),
      ),
      geometryEntityCount: entityCount,
      usedAssetIds,
      seamFusionCount: vcycle.stats.seamFusionCount,
      seamPairCount: vcycle.stats.seamPairCount,
      expandedRegionCount: vcycle.stats.expandedRegionCount,
      prunedRegionCount: vcycle.stats.prunedRegionCount,
      topDownPassCount: vcycle.topDownPasses.length,
      bottomUpPassCount: vcycle.bottomUpPasses.length,
      concurrencyLimit: vcycle.stats.concurrencyLimit,
      maxDepthReached: vcycle.stats.maxDepthReached,
      environmentLocked: true,
    },
    metrics: {
      regionCount: scene.regions.length,
      geometryEntityCount: entityCount,
      seamFusionCount: vcycle.stats.seamFusionCount,
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic V-Cycle geometry sculpt reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}