/**
 * Op.1 - pgp.stage1.blockout_synthesize
 *
 * Turns a BlockoutGuideline into a BlockoutScene: organic, non-rigid biome
 * partitions with arbitrary sub-zone fanout (2, 3, 5, ... - never a hard-coded
 * quad tree), explicit neighbour topology, blend-buffer widths and the soft
 * `rough3cFlowIntent` that governs movement at whitebox stage.
 *
 * The whitebox stage deliberately does NOT lock 3C numbers: it only records
 * rough traversal intent and biome tone. Precise 3C is calibrated by Op.3A
 * after the sculpted geometry scene is frozen.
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
  BLOCKOUT_GUIDELINE_SCHEMA,
  PGP_SCHEMA_VERSION,
  SCENE_HIERARCHY_IR_SCHEMA,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.stage1Blockout;

const WORLD_REGION_ID = 'world_root';

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Stage',
  skillId: 'pgp-stage1-blockout',
  inputSchemaType: BLOCKOUT_GUIDELINE_SCHEMA,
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
    'Synthesise a whitebox BlockoutScene: non-rigid biome partitions, neighbour topology, blend buffers and soft 3C traversal intent without locking 3C numbers.',
  stageOrdinal: 1,
  expectedInputStageType: null,
  expectedOutputStageType: 'BlockoutScene',
});

function emptyRegionFacts() {
  return {
    geometryEntities: [],
    materialDeclarations: [],
    compiledLookDevRefs: [],
    seamFusions: [],
    topDownStatusType: 'Pending',
    bottomUpFusionStatusType: 'Pending',
  };
}

function roundPoint(point) {
  return [roundMetric(point[0], 2), roundMetric(point[1], 2)];
}

function sectorOffset(centerXZ, radiusMeters, angleDegrees, distanceFactor) {
  const radians = (angleDegrees * Math.PI) / 180;
  return roundPoint([
    centerXZ[0] + Math.cos(radians) * radiusMeters * distanceFactor,
    centerXZ[1] + Math.sin(radians) * radiusMeters * distanceFactor,
  ]);
}

function symmetrizeBiomeNeighbours(biomePlans) {
  const known = new Set(biomePlans.map((plan) => plan.regionId));
  const neighbours = new Map(biomePlans.map((plan) => [plan.regionId, new Set(plan.neighborRegionIds ?? [])]));
  for (const [regionId, entries] of neighbours) {
    for (const neighbourId of entries) {
      if (!known.has(neighbourId)) {
        throw new PgpError(`biome "${regionId}" declares unknown neighbour "${neighbourId}"`, {
          code: 'UNKNOWN_NEIGHBOUR',
          details: { regionId, neighbourId },
        });
      }
      neighbours.get(neighbourId).add(regionId);
    }
  }
  return new Map(
    [...neighbours.entries()].map(([regionId, entries]) => [regionId, uniqueSorted([...entries])]),
  );
}

function buildWorldRegion(guideline, biomeRegionIds, biomePlans) {
  const [width, height, depth] = guideline.worldBoundsMeters;
  const radius = roundMetric(Math.max(width, depth) / 2, 2);
  const blendBuffer = roundMetric(Math.min(Math.max(Math.min(width, depth) * 0.02, 8), 120), 2);
  const entryDirections = uniqueSorted(biomePlans.flatMap((plan) => plan.rough3cFlowIntent.entryDirections));
  const exitDirections = uniqueSorted(biomePlans.flatMap((plan) => plan.rough3cFlowIntent.exitDirections));
  const landmarks = uniqueSorted(
    biomePlans.flatMap((plan) => plan.rough3cFlowIntent.landmarkVisibilityTargets),
  );
  const sunAzimuth = roundMetric(hashUnitInterval(guideline.guidelineId, 'blockout-sun-azimuth') * 360, 1);
  const sunElevation = roundMetric(22 + hashUnitInterval(guideline.guidelineId, 'blockout-sun-elevation') * 40, 1);

  return {
    regionId: WORLD_REGION_ID,
    parentRegionId: null,
    depth: 0,
    regionRoleType: 'World',
    biomeType: null,
    regionName: 'World Root',
    spatialFootprint: {
      shapeType: 'Circle2D',
      centerXZ: [0, 0],
      radiusMeters: radius,
      polygonXZ: null,
      boxHalfExtentsXZ: null,
      blendBufferMeters: blendBuffer,
    },
    neighborRegionIds: [],
    childRegionIds: [...biomeRegionIds].sort(),
    ...emptyRegionFacts(),
    rough3cFlowIntent: {
      entryDirections: entryDirections.length > 0 ? entryDirections : ['South'],
      exitDirections: exitDirections.length > 0 ? exitDirections : ['North'],
      traversalIntentType: 'LinearTraverse',
      landmarkVisibilityTargets: landmarks,
    },
    environmentPayload: {
      worldBoundsMeters: [width, height, depth],
      climateProfileType: `${guideline.styleType}Climate`,
      sunDraft: {
        azimuthDegrees: sunAzimuth,
        elevationDegrees: sunElevation,
        intensityLux: roundMetric(9000 + sunElevation * 350, 0),
      },
      skyDraft: {
        skyModelType: guideline.styleType === 'Realistic' ? 'PhysicalSky' : 'StylizedGradient',
      },
      blockoutMassing: biomePlans
        .map((plan) => ({
          massingId: `${plan.regionId}_massing`,
          regionId: plan.regionId,
          centerXZ: roundPoint(plan.centerXZ),
          sizeXZ: [
            roundMetric(plan.radiusMeters * 1.3, 1),
            roundMetric(plan.radiusMeters * 1.3, 1),
          ],
          heightMeters: roundMetric(10 + hashUnitInterval(plan.regionId, 'massing') * 36, 1),
        }))
        .sort((left, right) => (left.massingId < right.massingId ? -1 : 1)),
    },
  };
}

function buildBiomeRegion(plan, biomeNeighbours) {
  const phase = hashUnitInterval(plan.regionId, 'biome-phase') * 360;
  const subZoneIds = [];
  for (let index = 0; index < plan.subZoneCount; index += 1) {
    subZoneIds.push(`${plan.regionId}_sub${index + 1}`);
  }
  return {
    regionId: plan.regionId,
    parentRegionId: WORLD_REGION_ID,
    depth: 1,
    regionRoleType: 'Biome',
    biomeType: plan.biomeType,
    regionName: plan.regionName,
    spatialFootprint: {
      shapeType: 'Circle2D',
      centerXZ: roundPoint(plan.centerXZ),
      radiusMeters: plan.radiusMeters,
      polygonXZ: null,
      boxHalfExtentsXZ: null,
      blendBufferMeters: plan.blendBufferMeters,
    },
    neighborRegionIds: biomeNeighbours.get(plan.regionId) ?? [],
    childRegionIds: [...subZoneIds].sort(),
    ...emptyRegionFacts(),
    rough3cFlowIntent: {
      entryDirections: [...plan.rough3cFlowIntent.entryDirections],
      exitDirections: [...plan.rough3cFlowIntent.exitDirections],
      traversalIntentType: plan.rough3cFlowIntent.traversalIntentType,
      landmarkVisibilityTargets: [...plan.rough3cFlowIntent.landmarkVisibilityTargets],
    },
    environmentPayload: {
      biomeToneType: `${plan.biomeType}Tone`,
      paletteHintIds: [`palette_${plan.biomeType.toLowerCase()}_primary`],
      phaseDegrees: roundMetric(phase, 1),
      subZoneCount: plan.subZoneCount,
      terrainDraft: {
        reliefMeters: roundMetric(plan.radiusMeters * (0.05 + hashUnitInterval(plan.regionId, 'relief') * 0.12), 2),
        ridgeDensity: roundMetric(0.25 + hashUnitInterval(plan.regionId, 'ridge') * 0.5, 3),
      },
      blockoutLandmarks: [
        {
          landmarkId: `${plan.regionId}_landmark`,
          centerXZ: roundPoint(
            sectorOffset(plan.centerXZ, plan.radiusMeters, phase, 0.25),
          ),
          heightMeters: roundMetric(8 + hashUnitInterval(plan.regionId, 'landmark') * 26, 1),
        },
      ],
    },
  };
}

function buildSubZoneRegions(plan) {
  const phase = hashUnitInterval(plan.regionId, 'biome-phase') * 360;
  const count = plan.subZoneCount;
  const angleStep = 360 / count;
  const regions = [];
  for (let index = 0; index < count; index += 1) {
    const regionId = `${plan.regionId}_sub${index + 1}`;
    const center = sectorOffset(plan.centerXZ, plan.radiusMeters, phase + angleStep * index, 0.45);
    const neighbours = [];
    if (count > 1) {
      const previous = `${plan.regionId}_sub${((index - 1 + count) % count) + 1}`;
      const next = `${plan.regionId}_sub${((index + 1) % count) + 1}`;
      neighbours.push(previous, next);
    }
    regions.push({
      regionId,
      parentRegionId: plan.regionId,
      depth: 2,
      regionRoleType: 'SubZone',
      biomeType: plan.biomeType,
      regionName: `${plan.regionName} Sub-zone ${index + 1}`,
      spatialFootprint: {
        shapeType: 'Circle2D',
        centerXZ: center,
        radiusMeters: roundMetric(
          plan.radiusMeters * (count <= 2 ? 0.5 : 0.42),
          2,
        ),
        polygonXZ: null,
        boxHalfExtentsXZ: null,
        blendBufferMeters: roundMetric(Math.max(plan.blendBufferMeters * 0.6, 2), 2),
      },
      neighborRegionIds: uniqueSorted(neighbours),
      childRegionIds: [],
      ...emptyRegionFacts(),
      rough3cFlowIntent: {
        entryDirections: [...plan.rough3cFlowIntent.entryDirections],
        exitDirections: [...plan.rough3cFlowIntent.exitDirections],
        traversalIntentType: plan.rough3cFlowIntent.traversalIntentType,
        landmarkVisibilityTargets: [...plan.rough3cFlowIntent.landmarkVisibilityTargets],
      },
      environmentPayload: {
        biomeToneType: `${plan.biomeType}Tone`,
        reliefMeters: roundMetric(4 + hashUnitInterval(regionId, 'relief') * 18, 2),
        ridgeDensity: roundMetric(0.2 + hashUnitInterval(regionId, 'ridge') * 0.6, 3),
        vegetationDensity: roundMetric(hashUnitInterval(regionId, 'vegetation') * 0.9, 3),
        microAreaBudget: 2 + Math.floor(hashUnitInterval(regionId, 'micro-budget') * 4),
      },
    });
  }
  return regions;
}

export async function executor({ inputIR }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== BLOCKOUT_GUIDELINE_SCHEMA) {
    throw new PgpError(`Op.1 requires a ${BLOCKOUT_GUIDELINE_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  const guideline = inputIR;
  const biomePlans = [...guideline.biomePlans].sort((left, right) =>
    left.regionId < right.regionId ? -1 : 1,
  );
  const biomeNeighbours = symmetrizeBiomeNeighbours(biomePlans);
  const biomeRegionIds = biomePlans.map((plan) => plan.regionId);

  const regions = [buildWorldRegion(guideline, biomeRegionIds, biomePlans)];
  for (const plan of biomePlans) {
    const biomeRegion = buildBiomeRegion(plan, biomeNeighbours);
    if (guideline.maxDepth < 2) {
      biomeRegion.childRegionIds = [];
    }
    regions.push(biomeRegion);
    if (guideline.maxDepth >= 2) {
      regions.push(...buildSubZoneRegions(plan));
    }
  }

  const scene = {
    schemaType: SCENE_HIERARCHY_IR_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    sceneId: `scene_${guideline.guidelineId}`,
    stageType: 'BlockoutScene',
    styleType: guideline.styleType,
    rootRegionId: WORLD_REGION_ID,
    regions: regions.sort((left, right) => left.depth - right.depth || (left.regionId < right.regionId ? -1 : 1)),
    contentHash: null,
    compileSummary: null,
  };
  scene.contentHash = contentHash(scene);

  const blendBuffers = scene.regions.map((region) => region.spatialFootprint.blendBufferMeters);
  const biomeNeighbourPairs = [];
  for (const plan of biomePlans) {
    for (const neighbourId of biomeNeighbours.get(plan.regionId) ?? []) {
      if (plan.regionId < neighbourId) {
        biomeNeighbourPairs.push(`${plan.regionId}|${neighbourId}`);
      }
    }
  }

  return {
    outputIR: scene,
    diagnostics: {
      guidelineId: guideline.guidelineId,
      regionCount: scene.regions.length,
      biomeCount: biomePlans.length,
      subZoneCount: scene.regions.filter((region) => region.regionRoleType === 'SubZone').length,
      biomeNeighbourPairCount: biomeNeighbourPairs.length,
      minBlendBufferMeters: roundMetric(Math.min(...blendBuffers), 2),
      maxBlendBufferMeters: roundMetric(Math.max(...blendBuffers), 2),
      locked3cSpec: false,
    },
    metrics: {
      regionCount: scene.regions.length,
      biomeCount: biomePlans.length,
      maxDepth: Math.max(...scene.regions.map((region) => region.depth)),
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic whitebox synth reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}

export const WORLD_ROOT_REGION_ID = WORLD_REGION_ID;