/**
 * Op.4 - pgp.stage4.compile_dcc_lookdev
 *
 * The DCC compilation operator. It turns declared materials into compiled
 * look-dev products through three genuinely derived plans:
 *
 *   1. Vertex stream completion
 *        requiredStreamTypes - presentStreamTypes -> per-stream DCC operator plan
 *        (semantic mask baking, smooth outline normals, UV rebake, tangents...)
 *
 *   2. Texture compilation
 *        driven by `constraintStrengthType`:
 *          LockDetail      -> transfer source high-frequency detail, delight, repack
 *          GuideStructure  -> extract structure/height/curvature masks, then re-synthesise
 *          IgnoreReference -> fully procedural synthesis, source textures ignored
 *
 *   3. Cross-entity compile cache
 *        a deterministic SHA-256 `compileCacheKey` over the semantic compilation
 *        descriptor; identical descriptors compile once, producing
 *        `compileCacheHits` and `uniqueCompilationCount` that are cross-checked
 *        by the schema validator.
 */

import {
  PgpError,
  canonicalStringify,
  contentHash,
  isPlainObject,
  roundMetric,
  sha256Hex,
  uniqueSorted,
} from '../core/canonical.mjs';
import {
  PGP_SCHEMA_VERSION,
  SCENE_HIERARCHY_IR_SCHEMA,
  sortTextureInputTypes,
  sortVertexStreamTypes,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.stage4CompileDcc;

const VERTEX_STREAM_COMPILERS = Object.freeze({
  Position: {
    dccOperatorId: 'dcc.geom.rebuild_position_stream',
    method: 'Rebuild the object-space position stream from the sculpted mesh',
  },
  Normal: {
    dccOperatorId: 'dcc.geom.recompute_normals',
    method: 'Recompute smooth vertex normals from the sculpted topology',
  },
  Tangent: {
    dccOperatorId: 'dcc.geom.recompute_tangents',
    method: 'Recompute MikkTSpace tangents from the final UV0 layout',
  },
  TexCoord0: {
    dccOperatorId: 'dcc.uv.rebake_unique_uv0',
    method: 'Rebake a unique UV0 atlas from the sculpted shell',
  },
  TexCoord1: {
    dccOperatorId: 'dcc.uv.generate_lightmap_uv1',
    method: 'Generate a non-overlapping lightmap UV1 channel',
  },
  Color0SemanticMasks: {
    dccOperatorId: 'dcc.bake.semantic_mask_ao_curvature',
    method: 'Bake AO, curvature and thickness into Color0 semantic masks',
  },
  SmoothOutlineNormal: {
    dccOperatorId: 'dcc.geom.smooth_outline_normals',
    method: 'Bake averaged smooth outline normals for stylised silhouette rendering',
  },
});

const TEXTURE_COMPILERS = Object.freeze({
  LockDetail: Object.freeze({
    defaultOperatorId: 'dcc.tex.transfer_lock_detail',
    byInputType: Object.freeze({
      Albedo: 'dcc.tex.transfer_lock_detail',
      Normal: 'dcc.tex.transfer_lock_detail_normal',
      Orm: 'dcc.tex.repack_orm_lock_detail',
      Height: 'dcc.tex.transfer_lock_detail_height',
      Emissive: 'dcc.tex.transfer_lock_detail_emissive',
    }),
    sourceUsageType: 'FullTransfer',
  }),
  GuideStructure: Object.freeze({
    defaultOperatorId: 'dcc.tex.synthesize_from_structure',
    byInputType: Object.freeze({
      Albedo: 'dcc.tex.synthesize_from_structure',
      Normal: 'dcc.tex.synthesize_normal_from_structure',
      Orm: 'dcc.tex.synthesize_orm_from_structure',
      Height: 'dcc.tex.extract_structure_height',
      CurvatureMask: 'dcc.tex.extract_structure_curvature',
      AoMask: 'dcc.tex.extract_structure_ao',
      StylizedRamp: 'dcc.tex.synthesize_stylized_ramp',
    }),
    sourceUsageType: 'StructureOnly',
  }),
  IgnoreReference: Object.freeze({
    defaultOperatorId: 'dcc.tex.procedural_synthesize',
    byInputType: Object.freeze({
      Albedo: 'dcc.tex.procedural_synthesize_albedo',
      Normal: 'dcc.tex.procedural_synthesize_normal',
      Orm: 'dcc.tex.procedural_synthesize_orm',
      AoMask: 'dcc.tex.procedural_synthesize_ao',
      StylizedRamp: 'dcc.tex.synthesize_stylized_ramp',
    }),
    sourceUsageType: 'Ignored',
  }),
});

const TEXTURE_SLOT_BY_INPUT_TYPE = Object.freeze({
  Albedo: 'albedo',
  Normal: 'normal',
  Orm: 'orm',
  Emissive: 'emissive',
  Height: 'height',
  CurvatureMask: 'curvature',
  AoMask: 'ao',
});

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Compile',
  skillId: 'pgp-stage4-compile-dcc',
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
    'Compile declared materials into DCC look-dev products: derive vertex stream completion plans, derive per-constraint texture compilation plans, and deduplicate compilation by content hash.',
  stageOrdinal: 4,
  expectedInputStageType: 'DeclaredMaterialScene',
  expectedOutputStageType: 'CompiledLookDevScene',
});

function toSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function deriveVertexStreamCompletionPlan(entity, declaration, asset) {
  const presentStreamTypes = sortVertexStreamTypes(entity.vertexStreamPlan.presentStreamTypes);
  const requiredStreamTypes = sortVertexStreamTypes(declaration.requiredVertexStreamTypes);
  const present = new Set(presentStreamTypes);
  const missingStreamTypes = requiredStreamTypes.filter((streamType) => !present.has(streamType));
  const estimatedVertexWrites = asset.geometry.triangleCount * 3;
  const completionSteps = missingStreamTypes.map((streamType) => {
    const compiler = VERTEX_STREAM_COMPILERS[streamType];
    if (!compiler) {
      throw new PgpError(`no DCC vertex stream compiler is registered for "${streamType}"`, {
        code: 'UNKNOWN_VERTEX_STREAM_COMPILER',
        details: { streamType },
      });
    }
    return {
      streamType,
      dccOperatorId: compiler.dccOperatorId,
      method: compiler.method,
      estimatedVertexWrites,
    };
  });
  return {
    presentStreamTypes,
    requiredStreamTypes,
    missingStreamTypes,
    completionSteps,
    satisfied: missingStreamTypes.length === 0,
  };
}

function dccOperatorIdForTexture(constraintStrengthType, textureInputType, uvLayoutType) {
  const compiler = TEXTURE_COMPILERS[constraintStrengthType];
  if (!compiler) {
    throw new PgpError(`no texture compiler is registered for "${constraintStrengthType}"`, {
      code: 'UNKNOWN_CONSTRAINT_STRENGTH_TYPE',
      details: { constraintStrengthType },
    });
  }
  if (uvLayoutType === 'Triplanar') {
    return 'dcc.tex.triplanar_project';
  }
  return compiler.byInputType[textureInputType] ?? compiler.defaultOperatorId;
}

function sourceRefForTexture(asset, declaration, textureInputType) {
  if (declaration.constraintStrengthType === 'IgnoreReference') {
    return null;
  }
  const slotKey = TEXTURE_SLOT_BY_INPUT_TYPE[textureInputType];
  if (!slotKey) {
    return null;
  }
  return asset.initialBindings.textures[slotKey] ?? null;
}

function deriveTextureCompilationPlan(asset, declaration, compileCacheKey) {
  const compiler = TEXTURE_COMPILERS[declaration.constraintStrengthType];
  const archetypeSlug = toSlug(declaration.materialArchetypeId);
  return sortTextureInputTypes(declaration.requiredTextureInputTypes).map((textureInputType) => ({
    textureInputType,
    dccOperatorId: dccOperatorIdForTexture(
      declaration.constraintStrengthType,
      textureInputType,
      declaration.uvLayoutType,
    ),
    outputPath: `textures/compiled/${archetypeSlug}/${toSlug(textureInputType)}_${compileCacheKey.slice(0, 12)}.png`,
    sourceRef: sourceRefForTexture(asset, declaration, textureInputType),
    sourceUsageType: compiler.sourceUsageType,
    constraintStrengthType: declaration.constraintStrengthType,
  }));
}

/**
 * Semantic compilation descriptor. Entity identity, region identity and time are
 * deliberately excluded so that identical material work compiles exactly once.
 */
function buildCompileDescriptor({ asset, entity, declaration, styleType, vertexStreamPlan }) {
  const includeSourceTextures =
    declaration.constraintStrengthType === 'LockDetail' ||
    declaration.constraintStrengthType === 'GuideStructure';
  return {
    materialArchetypeId: declaration.materialArchetypeId,
    semanticSurfaceType: declaration.semanticSurfaceType,
    uvLayoutType: declaration.uvLayoutType,
    constraintStrengthType: declaration.constraintStrengthType,
    styleType,
    requiredVertexStreamTypes: sortVertexStreamTypes(declaration.requiredVertexStreamTypes),
    requiredTextureInputTypes: sortTextureInputTypes(declaration.requiredTextureInputTypes),
    presentStreamTypes: sortVertexStreamTypes(vertexStreamPlan.presentStreamTypes),
    missingStreamTypes: vertexStreamPlan.missingStreamTypes,
    parameterScalars: declaration.materialParameters.scalars,
    parameterVectors: declaration.materialParameters.vectors,
    sourceTriangleCount: asset.geometry.triangleCount,
    sourceTextureSetHash: includeSourceTextures
      ? sha256Hex(canonicalStringify(asset.initialBindings.textures))
      : null,
  };
}

export async function executor({ inputIR, params, context }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== SCENE_HIERARCHY_IR_SCHEMA) {
    throw new PgpError(`Op.4 requires a ${SCENE_HIERARCHY_IR_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  if (inputIR.stageType !== 'DeclaredMaterialScene') {
    throw new PgpError(`Op.4 requires a DeclaredMaterialScene, received "${inputIR.stageType}"`, {
      code: 'INVALID_INPUT_STAGE',
      details: { stageType: inputIR.stageType },
    });
  }
  const recomputedInputHash = contentHash(inputIR);
  if (recomputedInputHash !== inputIR.contentHash) {
    throw new PgpError('the DeclaredMaterialScene has been mutated after declaration: content hash mismatch', {
      code: 'DECLARED_SCENE_MUTATED',
      details: { stored: inputIR.contentHash, recomputed: recomputedInputHash },
    });
  }
  if (!Array.isArray(context.assets) || context.assets.length === 0) {
    throw new PgpError('Op.4 requires the AssetIR library in context.assets', {
      code: 'ASSET_LIBRARY_REQUIRED',
    });
  }
  const assetsById = new Map(context.assets.map((asset) => [asset.assetId, asset]));

  const scene = structuredClone(inputIR);
  scene.stageType = 'CompiledLookDevScene';
  const styleType = scene.styleType;

  const artifactCache = new Map();
  let compileCacheHits = 0;
  let totalCompilationRequests = 0;
  let vertexStreamCompletionCount = 0;
  const compiledTexturePaths = new Set();

  for (const region of scene.regions) {
    const entitiesById = new Map(region.geometryEntities.map((entity) => [entity.entityId, entity]));
    const refs = [];
    for (const declaration of region.materialDeclarations) {
      totalCompilationRequests += 1;
      const entity = entitiesById.get(declaration.entityId);
      if (!entity) {
        throw new PgpError(
          `declaration "${declaration.declarationId}" references entity "${declaration.entityId}" outside its region`,
          { code: 'DECLARATION_ENTITY_UNKNOWN', details: { declarationId: declaration.declarationId } },
        );
      }
      const asset = assetsById.get(entity.assetId);
      if (!asset) {
        throw new PgpError(`entity "${entity.entityId}" references unknown asset "${entity.assetId}"`, {
          code: 'ASSET_NOT_IN_LIBRARY',
          details: { entityId: entity.entityId, assetId: entity.assetId },
        });
      }

      const vertexStreamPlan = deriveVertexStreamCompletionPlan(entity, declaration, asset);
      const descriptor = buildCompileDescriptor({
        asset,
        entity,
        declaration,
        styleType,
        vertexStreamPlan,
      });
      const compileCacheKey = contentHash(descriptor);

      let artifact = artifactCache.get(compileCacheKey);
      if (artifact) {
        compileCacheHits += 1;
      } else {
        const textureCompilationPlan = deriveTextureCompilationPlan(asset, declaration, compileCacheKey);
        artifact = {
          materialInstanceId: `mi_${compileCacheKey.slice(0, 16)}`,
          vertexStreamCompletionPlan: vertexStreamPlan,
          textureCompilationPlan,
          compiledTexturePaths: uniqueSorted(textureCompilationPlan.map((entry) => entry.outputPath)),
        };
        artifactCache.set(compileCacheKey, artifact);
      }

      if (artifact.vertexStreamCompletionPlan.missingStreamTypes.length > 0) {
        vertexStreamCompletionCount += 1;
      }
      for (const path of artifact.compiledTexturePaths) {
        compiledTexturePaths.add(path);
      }

      refs.push({
        compiledRefId: `cref_${declaration.declarationId}`,
        compileCacheKey,
        declarationId: declaration.declarationId,
        entityId: declaration.entityId,
        materialArchetypeId: declaration.materialArchetypeId,
        semanticSurfaceType: declaration.semanticSurfaceType,
        constraintStrengthType: declaration.constraintStrengthType,
        materialInstanceId: artifact.materialInstanceId,
        vertexStreamCompletionPlan: artifact.vertexStreamCompletionPlan,
        textureCompilationPlan: artifact.textureCompilationPlan,
        compiledTexturePaths: [...artifact.compiledTexturePaths],
      });
    }
    region.compiledLookDevRefs = refs.sort((left, right) =>
      left.compiledRefId < right.compiledRefId ? -1 : 1,
    );
  }

  const uniqueCompilationCount = artifactCache.size;
  if (compileCacheHits + uniqueCompilationCount !== totalCompilationRequests) {
    throw new PgpError('compile cache accounting is inconsistent', {
      code: 'COMPILE_CACHE_ACCOUNTING_MISMATCH',
      details: { totalCompilationRequests, compileCacheHits, uniqueCompilationCount },
    });
  }

  scene.compileSummary = {
    totalCompilationRequests,
    compileCacheHits,
    uniqueCompilationCount,
    compiledTextureCount: compiledTexturePaths.size,
    vertexStreamCompletionCount,
  };
  delete scene.grounded3CSpec;
  scene.contentHash = contentHash(scene);

  const constraintHistogram = {};
  for (const region of scene.regions) {
    for (const declaration of region.materialDeclarations) {
      constraintHistogram[declaration.constraintStrengthType] =
        (constraintHistogram[declaration.constraintStrengthType] ?? 0) + 1;
    }
  }

  return {
    outputIR: scene,
    diagnostics: {
      sceneId: scene.sceneId,
      totalCompilationRequests,
      compileCacheHits,
      uniqueCompilationCount,
      compiledTextureCount: scene.compileSummary.compiledTextureCount,
      vertexStreamCompletionCount,
      compileCacheHitRate: roundMetric(
        totalCompilationRequests === 0 ? 0 : compileCacheHits / totalCompilationRequests,
        4,
      ),
      constraintHistogram: Object.fromEntries(
        Object.keys(constraintHistogram)
          .sort()
          .map((key) => [key, constraintHistogram[key]]),
      ),
    },
    metrics: {
      totalCompilationRequests,
      compileCacheHits,
      uniqueCompilationCount,
      compiledTextureCount: scene.compileSummary.compiledTextureCount,
      vertexStreamCompletionCount,
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic DCC look-dev compilation reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}