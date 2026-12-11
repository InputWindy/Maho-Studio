/**
 * Op.3A - pgp.gameplay.calibrate_3c
 *
 * Calibrates the *hard* 3C truth AFTER the sculpted geometry scene has been
 * frozen. This is the architectural inversion of the traditional pipeline: the
 * whitebox stage only carried soft traversal intent, and the precise numbers are
 * derived from the real sculpted slopes, cover heights and sightlines.
 *
 * Hard contract: the produced Grounded3CSpec is permanently anchored to the
 * frozen `SculptedGeometryScene` content hash. The operator refuses to run on any
 * scene whose stored hash does not match a freshly recomputed canonical hash.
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
  GAMEPLAY_CALIBRATION_SCHEMA,
  GROUNDED_3C_SPEC_SCHEMA,
  PGP_SCHEMA_VERSION,
  SCENE_HIERARCHY_IR_SCHEMA,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.stage3aCalibrate3c;

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Gameplay',
  skillId: 'pgp-stage3a-calibrate-3c',
  inputSchemaType: SCENE_HIERARCHY_IR_SCHEMA,
  outputSchemaType: GAMEPLAY_CALIBRATION_SCHEMA,
  executorModeType: 'DeterministicCode',
  childOperatorIds: [],
  invariantGateIds: [
    'gate.output.canonical-json',
    'gate.output.no-machine-path',
    'gate.output.engine-agnostic',
    'gate.scene.stage-transition',
    'gate.lineage.hashes',
  ],
  description:
    'Recalibrate and freeze the Grounded3CSpec against the frozen sculpted geometry scene, and emit the gameplay logic plan derived from measured terrain and cover.',
  stageOrdinal: 3,
  expectedInputStageType: 'SculptedGeometryScene',
  expectedOutputStageType: null,
});

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function assetHeightMap(assets) {
  const heights = new Map();
  if (!Array.isArray(assets)) {
    return heights;
  }
  for (const asset of assets) {
    if (!isPlainObject(asset) || typeof asset.assetId !== 'string') {
      continue;
    }
    const boundsMin = asset.geometry?.boundsMin;
    const boundsMax = asset.geometry?.boundsMax;
    if (Array.isArray(boundsMin) && Array.isArray(boundsMax)) {
      heights.set(asset.assetId, Math.max(boundsMax[1] - boundsMin[1], 0));
    }
  }
  return heights;
}

function collectCalibrationEvidence(scene, assets) {
  const nonRootRegions = scene.regions.filter((region) => region.regionId !== scene.rootRegionId);
  const terrainSlopes = nonRootRegions
    .map((region) => region.environmentPayload?.terrainMacro?.slopeBiasDegrees)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const ridgeHeights = nonRootRegions
    .map((region) => region.environmentPayload?.terrainMacro?.ridgeAmplitudeMeters)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const radii = nonRootRegions
    .map((region) => region.spatialFootprint.radiusMeters)
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value > 0);

  const meanSlope =
    terrainSlopes.length > 0
      ? terrainSlopes.reduce((sum, value) => sum + value, 0) / terrainSlopes.length
      : 12;
  const meanRidge =
    ridgeHeights.length > 0 ? ridgeHeights.reduce((sum, value) => sum + value, 0) / ridgeHeights.length : 6;
  const minRadius = radii.length > 0 ? Math.min(...radii) : 24;

  const heights = assetHeightMap(assets);
  const entityHeights = scene.regions
    .flatMap((region) => region.geometryEntities)
    .map((entity) => heights.get(entity.assetId))
    .filter((value) => typeof value === 'number' && Number.isFinite(value));

  const landmarkIds = uniqueSorted(
    scene.regions.flatMap((region) => region.rough3cFlowIntent?.landmarkVisibilityTargets ?? []),
  );

  const coverHeight =
    entityHeights.length > 0
      ? Math.max(...entityHeights)
      : 0.85 + hashUnitInterval(scene.sceneId, 'fallback-cover') * 1.35;

  return {
    terrainSampleCount: Math.max(64, nonRootRegions.length * 24),
    sampledSlopeDegrees: roundMetric(clamp(meanSlope * 0.75 + Math.min(meanRidge, 20) * 0.35, 2, 42), 2),
    maxCoverHeightMeters: roundMetric(clamp(coverHeight, 0, 5), 2),
    traversableWidthMeters: roundMetric(clamp(minRadius * 2 * 0.45, 1.6, 240), 2),
    landmarkSightlineCount: landmarkIds.length,
  };
}

function buildGrounded3CSpec(scene, evidence) {
  const slopeLimitDegrees = roundMetric(clamp(evidence.sampledSlopeDegrees + 14, 30, 60), 2);
  const stepHeightMeters = roundMetric(clamp(evidence.maxCoverHeightMeters * 0.18, 0.22, 0.55), 2);
  const jumpApexHeightMeters = roundMetric(
    clamp(evidence.maxCoverHeightMeters + 0.7, stepHeightMeters + 0.35, 3.4),
    2,
  );
  const runSpeedMetersPerSecond = roundMetric(
    clamp(4.2 + evidence.traversableWidthMeters * 0.02, 4.5, 8.5),
    2,
  );
  const walkSpeedMetersPerSecond = roundMetric(clamp(runSpeedMetersPerSecond * 0.45, 0.6, 3.9), 2);
  const sprintSpeedMetersPerSecond = roundMetric(runSpeedMetersPerSecond * 1.55, 2);
  const jumpForwardDistanceMeters = roundMetric(clamp(runSpeedMetersPerSecond * 0.9, 1.2, 13), 2);
  const capsuleRadiusMeters = 0.34;
  const capsuleHalfHeightMeters = 0.9;

  return {
    schemaType: GROUNDED_3C_SPEC_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    specId: `spec_${scene.sceneId}`,
    sceneId: scene.sceneId,
    sourceStageType: 'SculptedGeometryScene',
    sculptedSceneContentHash: scene.contentHash,
    locomotion: {
      walkSpeedMetersPerSecond,
      runSpeedMetersPerSecond,
      sprintSpeedMetersPerSecond,
      jumpApexHeightMeters,
      jumpForwardDistanceMeters,
      coyoteTimeSeconds: 0.12,
      airControlFactor: 0.38,
      stepHeightMeters,
      slopeLimitDegrees,
      groundSnapDistanceMeters: 0.35,
    },
    camera: {
      followDistanceMeters: roundMetric(clamp(evidence.traversableWidthMeters * 0.18, 3.2, 12), 2),
      followHeightMeters: roundMetric(clamp(capsuleHalfHeightMeters * 0.85 + 0.5, 0.8, 6), 2),
      pitchMinDegrees: -60,
      pitchMaxDegrees: 50,
      fieldOfViewDegrees: 76,
      collisionProbeRadiusMeters: 0.36,
      shoulderOffsetMeters: 0.42,
      smoothingHalfLifeSeconds: 0.12,
    },
    collision: {
      capsuleRadiusMeters,
      capsuleHalfHeightMeters,
      maxClimbAngleDegrees: roundMetric(clamp(slopeLimitDegrees - 6, 8, 55), 2),
      slideFrictionFactor: 0.4,
      groundFrictionFactor: 1.15,
      massKilograms: 84,
    },
    evidence: {
      ...evidence,
      calibratedFromHash: scene.contentHash,
    },
  };
}

function buildGameplayLogicPlan(scene, evidence, assets) {
  const biomes = scene.regions
    .filter((region) => region.regionRoleType === 'Biome')
    .sort((left, right) => (left.regionId < right.regionId ? -1 : 1));

  const checkpoints = biomes.map((region, index) => {
    const elevation = region.environmentPayload?.terrainMacro?.baseElevationMeters ?? 0;
    const purposeType = index === 0 ? 'Entry' : index === biomes.length - 1 ? 'Exit' : 'Landmark';
    return {
      checkpointId: `cp_${region.regionId}`,
      regionId: region.regionId,
      purposeType,
      positionMeters: [
        roundMetric(region.spatialFootprint.centerXZ[0], 2),
        roundMetric(elevation, 2),
        roundMetric(region.spatialFootprint.centerXZ[1], 2),
      ],
    };
  });

  const byId = new Map(biomes.map((region) => [region.regionId, region]));
  const routeKeys = new Set();
  const traversalRoutes = [];
  for (const region of biomes) {
    for (const neighbourId of region.neighborRegionIds) {
      if (!byId.has(neighbourId)) {
        continue;
      }
      const [fromRegionId, toRegionId] = region.regionId < neighbourId ? [region.regionId, neighbourId] : [neighbourId, region.regionId];
      const key = `${fromRegionId}|${toRegionId}`;
      if (routeKeys.has(key)) {
        continue;
      }
      routeKeys.add(key);
      const fromRegion = byId.get(fromRegionId);
      const toRegion = byId.get(toRegionId);
      const elevationDelta =
        (toRegion.environmentPayload?.terrainMacro?.baseElevationMeters ?? 0) -
        (fromRegion.environmentPayload?.terrainMacro?.baseElevationMeters ?? 0);
      traversalRoutes.push({
        routeId: `route_${fromRegionId}__${toRegionId}`,
        fromRegionId,
        toRegionId,
        traversalIntentType: fromRegion.rough3cFlowIntent?.traversalIntentType ?? 'LinearTraverse',
        requiredMoveModeType: Math.abs(elevationDelta) > 1.2 ? 'Jump' : 'Run',
      });
    }
  }
  traversalRoutes.sort((left, right) => (left.routeId < right.routeId ? -1 : 1));

  const heights = assetHeightMap(assets);
  const coverAnchors = [];
  const candidates = scene.regions
    .flatMap((region) => region.geometryEntities.map((entity) => ({ region, entity })))
    .sort((left, right) => (left.entity.entityId < right.entity.entityId ? -1 : 1));
  for (const { entity } of candidates) {
    if (coverAnchors.length >= 32) {
      break;
    }
    const height = heights.get(entity.assetId);
    if (typeof height !== 'number' || height < 0.6) {
      continue;
    }
    coverAnchors.push({
      anchorId: `cover_${entity.entityId}`,
      entityId: entity.entityId,
      coverHeightMeters: roundMetric(clamp(height, 0, 5), 2),
      usableForType: height >= 1.8 ? 'HighCover' : 'LowCover',
    });
  }

  const hazards = scene.regions
    .filter((region) => region.environmentPayload?.water?.hasWater === true)
    .sort((left, right) => (left.regionId < right.regionId ? -1 : 1))
    .slice(0, 16)
    .map((region) => ({
      hazardId: `hazard_${region.regionId}`,
      regionId: region.regionId,
      hazardType: 'DeepWater',
      severity: roundMetric(0.45 + hashUnitInterval(region.regionId, 'water-hazard') * 0.4, 2),
    }));

  return {
    checkpoints,
    traversalRoutes,
    coverAnchors,
    hazards,
    landmarkCount: evidence.landmarkSightlineCount,
  };
}

export async function executor({ inputIR, context }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== SCENE_HIERARCHY_IR_SCHEMA) {
    throw new PgpError(`Op.3A requires a ${SCENE_HIERARCHY_IR_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  if (inputIR.stageType !== 'SculptedGeometryScene') {
    throw new PgpError(
      `Op.3A refuses to calibrate before the sculpted geometry scene is frozen (received "${inputIR.stageType}")`,
      { code: 'PREMATURE_3C_CALIBRATION', details: { stageType: inputIR.stageType } },
    );
  }
  if (typeof inputIR.contentHash !== 'string') {
    throw new PgpError('Op.3A requires the frozen SculptedGeometryScene content hash to anchor the 3C spec', {
      code: 'SCULPTED_HASH_REQUIRED',
    });
  }
  const recomputed = contentHash(inputIR);
  if (recomputed !== inputIR.contentHash) {
    throw new PgpError('the SculptedGeometryScene has been mutated after freezing: content hash mismatch', {
      code: 'SCULPTED_SCENE_MUTATED',
      details: { stored: inputIR.contentHash, recomputed },
    });
  }

  const assets = Array.isArray(context.assets) ? context.assets : [];
  const evidence = collectCalibrationEvidence(inputIR, assets);
  const grounded3CSpec = buildGrounded3CSpec(inputIR, evidence);

  const planScene = inputIR;
  const gameplayLogicPlanWithCount = buildGameplayLogicPlan(planScene, evidence, assets);
  const gameplayLogicPlan = {
    checkpoints: gameplayLogicPlanWithCount.checkpoints,
    traversalRoutes: gameplayLogicPlanWithCount.traversalRoutes,
    coverAnchors: gameplayLogicPlanWithCount.coverAnchors,
    hazards: gameplayLogicPlanWithCount.hazards,
  };

  const calibration = {
    schemaType: GAMEPLAY_CALIBRATION_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    calibrationId: `calib_${inputIR.sceneId}`,
    sceneId: inputIR.sceneId,
    grounded3CSpec,
    gameplayLogicPlan,
    calibrationMetrics: {
      terrainSampleCount: evidence.terrainSampleCount,
      sampledSlopeDegrees: evidence.sampledSlopeDegrees,
      maxCoverHeightMeters: evidence.maxCoverHeightMeters,
      traversableWidthMeters: evidence.traversableWidthMeters,
      landmarkSightlineCount: evidence.landmarkSightlineCount,
    },
  };

  return {
    outputIR: calibration,
    diagnostics: {
      sceneId: inputIR.sceneId,
      sculptedSceneContentHash: inputIR.contentHash,
      checkpointCount: gameplayLogicPlan.checkpoints.length,
      traversalRouteCount: gameplayLogicPlan.traversalRoutes.length,
      coverAnchorCount: gameplayLogicPlan.coverAnchors.length,
      hazardCount: gameplayLogicPlan.hazards.length,
      specId: grounded3CSpec.specId,
      parallelBranch: 'stage3a',
    },
    metrics: {
      checkpointCount: gameplayLogicPlan.checkpoints.length,
      traversalRouteCount: gameplayLogicPlan.traversalRoutes.length,
      coverAnchorCount: gameplayLogicPlan.coverAnchors.length,
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic 3C calibration reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}