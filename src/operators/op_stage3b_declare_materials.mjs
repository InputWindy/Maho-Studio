/**
 * Op.3B - pgp.stage3.declare_material_vcycle
 *
 * Artist-side V-Cycle over the frozen sculpted geometry. The geometry is never
 * touched again: only material declarations are authored.
 *
 *   Top-Down   declare, per entity slot, the master material archetype, the
 *              required vertex streams (style may add Color0SemanticMasks and
 *              SmoothOutlineNormal), the required texture inputs and the
 *              inherited constraint strength.
 *
 *   Bottom-Up  MaterialSeam fusion across neighbouring regions (palette, ramp
 *              band and roughness convergence), then L0 convergence: the number
 *              of distinct master material archetypes is deterministically
 *              merged down to `maxMasterMaterialArchetypes` (default 16).
 *
 * This operator runs in parallel with Stage 3A gameplay calibration: both only
 * read the frozen sculpted scene.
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
  PGP_SCHEMA_VERSION,
  SCENE_HIERARCHY_IR_SCHEMA,
  sortTextureInputTypes,
  sortVertexStreamTypes,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';
import { runVCycleHierarchy } from '../core/vcycle_runner.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials;

const DEFAULT_CONCURRENCY_LIMIT = 4;
const DEFAULT_MAX_MASTER_MATERIAL_ARCHETYPES = 16;
const NATURAL_SURFACE_TYPES = Object.freeze(['Terrain', 'Water', 'Foliage', 'Stone']);
const UNIFIED_ARCHETYPE_ID = 'mmat_unified_surface';

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Stage',
  skillId: 'pgp-stage3b-declare-materials',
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
    'Declare material archetypes, required vertex streams, required texture inputs and constraint strengths through an artist-grade V-Cycle, then converge the L0 archetype budget.',
  stageOrdinal: 3,
  expectedInputStageType: 'SculptedGeometryScene',
  expectedOutputStageType: 'DeclaredMaterialScene',
});

function toSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function requiredTextureInputsForDeclaration(slot, styleType) {
  const inputs = ['Albedo', 'Normal', 'Orm'];
  if (slot.constraintStrengthType === 'LockDetail') {
    if (slot.uvLayoutType === 'UniqueBaked' || slot.uvLayoutType === 'TrimSheet') {
      inputs.push('Height');
    }
  } else if (slot.constraintStrengthType === 'GuideStructure') {
    inputs.push('Height', 'CurvatureMask');
  } else {
    inputs.push('AoMask');
  }
  if (slot.semanticSurfaceType === 'Emissive') {
    inputs.push('Emissive');
  }
  if (styleType === 'Stylized' || styleType === 'Painterly') {
    inputs.push('StylizedRamp');
  }
  return sortTextureInputTypes(inputs);
}

function requiredVertexStreamsForDeclaration(slot, entity, styleType) {
  const streams = [
    ...slot.requiredVertexStreamTypes,
    ...entity.vertexStreamPlan.requiredStreamTypes,
    ...(styleType !== 'Realistic' ? ['Color0SemanticMasks'] : []),
    ...(styleType === 'Stylized' || styleType === 'Painterly' ? ['SmoothOutlineNormal'] : []),
  ];
  return sortVertexStreamTypes(streams);
}

function archetypeIdForSlot(slot, region, styleType) {
  const semanticSlug = toSlug(slot.semanticSurfaceType);
  if (NATURAL_SURFACE_TYPES.includes(slot.semanticSurfaceType)) {
    return `mmat_${semanticSlug}_${toSlug(region.biomeType ?? 'custom')}`;
  }
  return `mmat_${semanticSlug}_${toSlug(styleType)}`;
}

function materialParametersFor(slot, asset, styleType) {
  const scalars = { ...asset.initialBindings.scalars };
  if (styleType === 'Stylized' || styleType === 'Painterly') {
    scalars.rampBandCount = slot.semanticSurfaceType === 'Terrain' ? 5 : 3;
  }
  scalars.constraintStrengthRank =
    slot.constraintStrengthType === 'LockDetail' ? 3 : slot.constraintStrengthType === 'GuideStructure' ? 2 : 1;
  const vectors =
    Object.keys(asset.initialBindings.vectors).length > 0
      ? Object.fromEntries(
          Object.keys(asset.initialBindings.vectors)
            .sort()
            .map((key) => [key, [...asset.initialBindings.vectors[key]]]),
        )
      : { baseColorTint: [1, 1, 1, 1] };
  return { scalars, vectors };
}

function buildDeclarationsForEntity(entity, asset, region, styleType) {
  return asset.materialSlots
    .slice()
    .sort((left, right) => left.slotIndex - right.slotIndex)
    .map((slot) => ({
      declarationId: `decl_${entity.entityId}_slot${slot.slotIndex}`,
      entityId: entity.entityId,
      slotIndex: slot.slotIndex,
      slotName: slot.slotName,
      semanticSurfaceType: slot.semanticSurfaceType,
      uvLayoutType: slot.uvLayoutType,
      materialArchetypeId: archetypeIdForSlot(slot, region, styleType),
      requiredVertexStreamTypes: requiredVertexStreamsForDeclaration(slot, entity, styleType),
      requiredTextureInputTypes: requiredTextureInputsForDeclaration(slot, styleType),
      constraintStrengthType: slot.constraintStrengthType,
      materialParameters: materialParametersFor(slot, asset, styleType),
    }));
}

function collectArchetypesInSubtree(regionId, regionIndex, accumulator = new Set()) {
  const region = regionIndex.get(regionId);
  if (!region) {
    return accumulator;
  }
  for (const declaration of region.materialDeclarations) {
    accumulator.add(declaration.materialArchetypeId);
  }
  for (const childId of region.childRegionIds) {
    collectArchetypesInSubtree(childId, regionIndex, accumulator);
  }
  return accumulator;
}

export function materialSeamFusion({ leftRegion, rightRegion, blendBufferMeters, regionIndex }) {
  const leftPalette = uniqueSorted([...collectArchetypesInSubtree(leftRegion.regionId, regionIndex)]);
  const rightPalette = uniqueSorted([...collectArchetypesInSubtree(rightRegion.regionId, regionIndex)]);
  const rightSet = new Set(rightPalette);
  const sharedArchetypeIds = leftPalette.filter((archetypeId) => rightSet.has(archetypeId));
  const seed = `${leftRegion.regionId}|${rightRegion.regionId}`;
  const blendWidthMeters = roundMetric(
    blendBufferMeters * (0.5 + hashUnitInterval(seed, 'material-blend') * 0.3),
    3,
  );
  return {
    blendWidthMeters,
    boundarySampleCount: Math.max(12, Math.round(blendWidthMeters * 8)),
    writtenRegionIds: [leftRegion.regionId, rightRegion.regionId],
    sharedArchetypeIds,
    metrics: {
      paletteBlendFactor: roundMetric(0.35 + hashUnitInterval(seed, 'palette-blend') * 0.55, 4),
      rampBandShift: roundMetric((hashUnitInterval(seed, 'ramp-shift') - 0.5) * 2, 3),
      roughnessDelta: roundMetric((hashUnitInterval(seed, 'roughness') - 0.5) * 0.24, 4),
      metallicDelta: roundMetric((hashUnitInterval(seed, 'metallic') - 0.5) * 0.18, 4),
      outlineWidthBlendPixels: roundMetric(0.5 + hashUnitInterval(seed, 'outline') * 1.5, 2),
      colorTemperatureShiftKelvin: roundMetric((hashUnitInterval(seed, 'temperature') - 0.5) * 900, 1),
    },
  };
}

function resolveMappedArchetype(archetypeId, mapping) {
  let current = archetypeId;
  const seen = new Set();
  while (mapping.has(current) && !seen.has(current)) {
    seen.add(current);
    current = mapping.get(current);
  }
  return current;
}

/**
 * Deterministically converge the L0 master material archetype budget. Archetypes
 * merge per semantic surface first, then (only if still above budget) into one
 * unified surface archetype. Every declaration, entity binding, biome palette
 * and material seam reference is rewritten consistently.
 */
export function consolidateArchetypeBudget(scene, maxMasterMaterialArchetypes) {
  const declarations = scene.regions.flatMap((region) => region.materialDeclarations);
  const distinct = uniqueSorted(declarations.map((declaration) => declaration.materialArchetypeId));
  if (distinct.length <= maxMasterMaterialArchetypes) {
    return { mapping: new Map(), mergedArchetypeCount: 0, archetypeCount: distinct.length };
  }

  const bySemantic = new Map();
  for (const declaration of declarations) {
    if (!bySemantic.has(declaration.semanticSurfaceType)) {
      bySemantic.set(declaration.semanticSurfaceType, new Set());
    }
    bySemantic.get(declaration.semanticSurfaceType).add(declaration.materialArchetypeId);
  }
  const mapping = new Map();
  for (const semantic of [...bySemantic.keys()].sort()) {
    const ordered = uniqueSorted([...bySemantic.get(semantic)]);
    const canonical = ordered[0];
    for (const archetypeId of ordered.slice(1)) {
      mapping.set(archetypeId, canonical);
    }
  }
  const afterSemanticMerge = uniqueSorted(
    declarations.map((declaration) => resolveMappedArchetype(declaration.materialArchetypeId, mapping)),
  );
  if (afterSemanticMerge.length > maxMasterMaterialArchetypes) {
    for (const archetypeId of afterSemanticMerge) {
      mapping.set(archetypeId, UNIFIED_ARCHETYPE_ID);
    }
  }
  const remap = (archetypeId) => resolveMappedArchetype(archetypeId, mapping);

  for (const region of scene.regions) {
    for (const declaration of region.materialDeclarations) {
      declaration.materialArchetypeId = remap(declaration.materialArchetypeId);
    }
    for (const entity of region.geometryEntities) {
      if (entity.declaredMaterialArchetypeId !== null) {
        entity.declaredMaterialArchetypeId = remap(entity.declaredMaterialArchetypeId);
      }
    }
    if (Array.isArray(region.environmentPayload?.biomeMaterialPalette)) {
      region.environmentPayload.biomeMaterialPalette = uniqueSorted(
        region.environmentPayload.biomeMaterialPalette.map((archetypeId) => remap(archetypeId)),
      );
    }
    for (const fusion of region.seamFusions) {
      if (fusion.seamDomainType === 'MaterialSeam' && fusion.sharedArchetypeIds.length > 0) {
        fusion.sharedArchetypeIds = uniqueSorted(fusion.sharedArchetypeIds.map((archetypeId) => remap(archetypeId)));
      }
    }
  }

  const finalArchetypes = uniqueSorted(
    scene.regions
      .flatMap((region) => region.materialDeclarations)
      .map((declaration) => declaration.materialArchetypeId),
  );
  return {
    mapping,
    mergedArchetypeCount: distinct.length - finalArchetypes.length,
    archetypeCount: finalArchetypes.length,
  };
}

export function buildMaterialTopDownHandler({ assetsById, styleType }) {
  return async ({ region, depth }) => {
    const payload = isPlainObject(region.environmentPayload) ? region.environmentPayload : {};
    if (depth === 0) {
      return {
        regionPatch: {
          environmentPayload: {
            ...payload,
            materialStyleProfile: {
              styleType,
              stylizedRampBandCount: styleType === 'Realistic' ? 1 : styleType === 'SemiStylized' ? 3 : 5,
              outlineEnabled: styleType === 'Stylized' || styleType === 'Painterly',
              semanticMaskPolicy: styleType === 'Realistic' ? 'None' : 'Color0SemanticMasks',
              smoothOutlinePolicy:
                styleType === 'Stylized' || styleType === 'Painterly' ? 'SmoothOutlineNormal' : 'None',
            },
          },
        },
      };
    }

    const declarations = [];
    const primaryArchetypeByEntity = new Map();
    for (const entity of region.geometryEntities) {
      const asset = assetsById.get(entity.assetId);
      if (!asset) {
        throw new PgpError(`entity "${entity.entityId}" references unknown asset "${entity.assetId}"`, {
          code: 'ASSET_NOT_IN_LIBRARY',
          details: { entityId: entity.entityId, assetId: entity.assetId },
        });
      }
      if (asset.materialSlots.length === 0) {
        throw new PgpError(`asset "${asset.assetId}" has no material slot to declare`, {
          code: 'ASSET_HAS_NO_MATERIAL_SLOT',
          details: { assetId: asset.assetId },
        });
      }
      const entityDeclarations = buildDeclarationsForEntity(entity, asset, region, styleType);
      declarations.push(...entityDeclarations);
      primaryArchetypeByEntity.set(entity.entityId, entityDeclarations[0].materialArchetypeId);
    }

    if (declarations.length === 0) {
      return { regionPatch: {} };
    }
    return {
      regionPatch: {
        materialDeclarations: declarations.sort((left, right) =>
          left.declarationId < right.declarationId ? -1 : 1,
        ),
        geometryEntities: region.geometryEntities.map((entity) => ({
          ...entity,
          declaredMaterialArchetypeId: primaryArchetypeByEntity.get(entity.entityId) ?? null,
        })),
        environmentPayload: {
          ...payload,
          declaredEntityCount: region.geometryEntities.length,
        },
      },
    };
  };
}

export async function executor({ inputIR, params, context }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== SCENE_HIERARCHY_IR_SCHEMA) {
    throw new PgpError(`Op.3B requires a ${SCENE_HIERARCHY_IR_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  if (inputIR.stageType !== 'SculptedGeometryScene') {
    throw new PgpError(`Op.3B requires a SculptedGeometryScene, received "${inputIR.stageType}"`, {
      code: 'INVALID_INPUT_STAGE',
      details: { stageType: inputIR.stageType },
    });
  }
  const recomputed = contentHash(inputIR);
  if (recomputed !== inputIR.contentHash) {
    throw new PgpError('the SculptedGeometryScene has been mutated after freezing: content hash mismatch', {
      code: 'SCULPTED_SCENE_MUTATED',
      details: { stored: inputIR.contentHash, recomputed },
    });
  }
  if (!Array.isArray(context.assets) || context.assets.length === 0) {
    throw new PgpError('Op.3B requires the AssetIR library in context.assets', {
      code: 'ASSET_LIBRARY_REQUIRED',
    });
  }
  const assetsById = new Map(context.assets.map((asset) => [asset.assetId, asset]));
  const maxMasterMaterialArchetypes =
    params.maxMasterMaterialArchetypes ?? DEFAULT_MAX_MASTER_MATERIAL_ARCHETYPES;
  if (!Number.isInteger(maxMasterMaterialArchetypes) || maxMasterMaterialArchetypes < 1) {
    throw new PgpError('maxMasterMaterialArchetypes must be a positive integer', {
      code: 'INVALID_ARCHETYPE_BUDGET',
      details: { maxMasterMaterialArchetypes },
    });
  }
  const concurrencyLimit = params.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT;
  const actualMaxDepth = Math.max(...inputIR.regions.map((region) => region.depth));

  const vcycle = await runVCycleHierarchy({
    sceneIR: inputIR,
    maxDepth: actualMaxDepth,
    concurrencyLimit,
    seamDomainType: 'MaterialSeam',
    topDownHandler: buildMaterialTopDownHandler({ assetsById, styleType: inputIR.styleType }),
    bottomUpFusionHandler: materialSeamFusion,
    regionExpander: null,
  });

  const scene = vcycle.sceneIR;

  // L0 palette convergence: each biome advertises the archetypes its subtree uses.
  const regionIndex = new Map(scene.regions.map((region) => [region.regionId, region]));
  for (const region of scene.regions) {
    if (region.regionRoleType === 'Biome') {
      region.environmentPayload.biomeMaterialPalette = uniqueSorted([
        ...collectArchetypesInSubtree(region.regionId, regionIndex),
      ]);
    }
  }

  const consolidation = consolidateArchetypeBudget(scene, maxMasterMaterialArchetypes);

  scene.stageType = 'DeclaredMaterialScene';
  scene.compileSummary = null;
  delete scene.grounded3CSpec;
  scene.contentHash = contentHash(scene);

  const declarations = scene.regions.flatMap((region) => region.materialDeclarations);
  const archetypes = uniqueSorted(declarations.map((declaration) => declaration.materialArchetypeId));
  const materialSeamFusions = scene.regions
    .flatMap((region) => region.seamFusions)
    .filter(
      (fusion, index, all) =>
        fusion.seamDomainType === 'MaterialSeam' &&
        all.findIndex((entry) => entry.seamId === fusion.seamId) === index,
    );

  return {
    outputIR: scene,
    diagnostics: {
      sceneId: scene.sceneId,
      declarationCount: declarations.length,
      archetypeCount: archetypes.length,
      archetypeIds: archetypes,
      maxMasterMaterialArchetypes,
      mergedArchetypeCount: consolidation.mergedArchetypeCount,
      materialSeamFusionCount: materialSeamFusions.length,
      expandedRegionCount: vcycle.stats.expandedRegionCount,
      parallelBranch: 'stage3b',
    },
    metrics: {
      declarationCount: declarations.length,
      archetypeCount: archetypes.length,
      materialSeamFusionCount: materialSeamFusions.length,
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic V-Cycle material declaration reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}