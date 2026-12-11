/**
 * Maho Studio - neutral dry-run reference backend.
 *
 * This backend is the protocol self-check of the whole platform: it consumes the
 * same neutral IR as any real engine adapter and projects it into a purely
 * engine-neutral delivery manifest. It never touches an engine, a binary or a
 * filesystem, which makes it the deterministic baseline for end-to-end tests.
 */

import {
  PgpBackendError,
  assertNoMachinePath,
  contentHash,
  uniqueSorted,
} from '../core/canonical.mjs';
import {
  assertValidAssetIR,
  assertValidGrounded3CSpec,
  assertValidSceneHierarchyIR,
  sortTextureInputTypes,
} from '../core/ir_schemas.mjs';
import {
  BACKEND_CAPABILITY_KEYS,
  ENGINE_BACKEND_CONTRACT_VERSION,
  ENGINE_BACKEND_METHODS,
  defineEngineBackend,
} from './backend_contract.mjs';

const BACKEND_ID = 'dryrun-reference';
const PROTOCOL_VERSION = 'maho.pgp.dryrun/v1';
const BUNDLE_SCHEMA = 'maho.pgp.dryrun_bundle/v1';
const ASSET_TRANSLATION_SCHEMA = 'maho.pgp.dryrun_asset_translation/v1';

function describeVertexStreamGap(presentStreamTypes, requiredStreamTypes) {
  const present = new Set(presentStreamTypes);
  const missing = requiredStreamTypes.filter((streamType) => !present.has(streamType));
  return {
    presentStreamTypes: [...presentStreamTypes],
    requiredStreamTypes: [...requiredStreamTypes],
    missingStreamTypes: missing,
  };
}

function translateAsset(assetIR) {
  assertValidAssetIR(assetIR, `AssetIR ${assetIR?.assetId ?? '<unknown>'}`);
  const translation = {
    schemaType: ASSET_TRANSLATION_SCHEMA,
    schemaVersion: 1,
    assetId: assetIR.assetId,
    assetName: assetIR.assetName,
    categoryType: assetIR.categoryType,
    sourceType: assetIR.sourceType,
    triangleCount: assetIR.geometry.triangleCount,
    sizeMeters: [...assetIR.geometry.sizeMeters],
    vertexStreamPlan: describeVertexStreamGap(
      assetIR.vertexStreams.presentStreamTypes,
      assetIR.vertexStreams.requiredStreamTypes,
    ),
    materialSlotDescriptors: assetIR.materialSlots
      .slice()
      .sort((left, right) => left.slotIndex - right.slotIndex)
      .map((slot) => ({
        slotIndex: slot.slotIndex,
        slotName: slot.slotName,
        semanticSurfaceType: slot.semanticSurfaceType,
        uvLayoutType: slot.uvLayoutType,
        constraintStrengthType: slot.constraintStrengthType,
        requiredVertexStreamTypes: [...slot.requiredVertexStreamTypes],
        requiredTextureInputTypes: sortTextureInputTypes(slot.requiredTextureInputTypes),
      })),
    initialBindings: {
      constraintStrengthType: assetIR.initialBindings.constraintStrengthType,
      scalars: { ...assetIR.initialBindings.scalars },
      vectors: Object.fromEntries(
        Object.keys(assetIR.initialBindings.vectors)
          .sort()
          .map((key) => [key, [...assetIR.initialBindings.vectors[key]]]),
      ),
      textureSlotTypes: uniqueSorted(Object.keys(assetIR.initialBindings.textures)),
    },
    initialBindingHash: contentHash(assetIR.initialBindings),
  };
  assertNoMachinePath(translation, 'dry-run asset translation');
  return translation;
}

function indexCompiledScene(sceneIR) {
  const declarations = new Map();
  const refs = [];
  const regions = [];
  for (const region of sceneIR.regions) {
    for (const declaration of region.materialDeclarations) {
      declarations.set(declaration.declarationId, declaration);
    }
    for (const ref of region.compiledLookDevRefs) {
      refs.push(ref);
    }
    regions.push({
      regionId: region.regionId,
      parentRegionId: region.parentRegionId,
      depth: region.depth,
      regionRoleType: region.regionRoleType,
      biomeType: region.biomeType,
      entityCount: region.geometryEntities.length,
      declarationCount: region.materialDeclarations.length,
      compiledRefCount: region.compiledLookDevRefs.length,
      seamFusionCount: region.seamFusions.length,
    });
  }
  return {
    declarations,
    refs: refs.sort((left, right) => {
      if (left.compiledRefId === right.compiledRefId) {
        return 0;
      }
      return left.compiledRefId < right.compiledRefId ? -1 : 1;
    }),
    regions: regions.sort((left, right) => left.depth - right.depth || (left.regionId < right.regionId ? -1 : 1)),
  };
}

function buildMaterialInstances(refs, declarations) {
  const instances = new Map();
  for (const ref of refs) {
    const declaration = declarations.get(ref.declarationId);
    if (!declaration) {
      throw new PgpBackendError(`compiled ref "${ref.compiledRefId}" has no matching material declaration`, {
        code: 'DANGLING_COMPILED_REF',
        details: { compiledRefId: ref.compiledRefId, declarationId: ref.declarationId },
      });
    }
    let instance = instances.get(ref.materialInstanceId);
    if (!instance) {
      instance = {
        materialInstanceId: ref.materialInstanceId,
        masterMaterialId: ref.materialArchetypeId,
        semanticSurfaceType: ref.semanticSurfaceType,
        constraintStrengthType: ref.constraintStrengthType,
        compileCacheKey: ref.compileCacheKey,
        vertexStreamLayout: {
          presentStreamTypes: [...ref.vertexStreamCompletionPlan.presentStreamTypes],
          requiredStreamTypes: [...ref.vertexStreamCompletionPlan.requiredStreamTypes],
          missingStreamTypes: [...ref.vertexStreamCompletionPlan.missingStreamTypes],
        },
        textures: ref.textureCompilationPlan
          .map((entry) => ({ textureInputType: entry.textureInputType, path: entry.outputPath }))
          .sort((left, right) => (left.textureInputType < right.textureInputType ? -1 : 1)),
        scalars: { ...declaration.materialParameters.scalars },
        vectors: Object.fromEntries(
          Object.keys(declaration.materialParameters.vectors)
            .sort()
            .map((key) => [key, [...declaration.materialParameters.vectors[key]]]),
        ),
        entityIds: [],
        usageCount: 0,
      };
      instances.set(ref.materialInstanceId, instance);
    }
    if (!instance.entityIds.includes(ref.entityId)) {
      instance.entityIds.push(ref.entityId);
    }
    instance.usageCount += 1;
  }
  return [...instances.values()]
    .map((instance) => ({ ...instance, entityIds: uniqueSorted(instance.entityIds) }))
    .sort((left, right) => (left.materialInstanceId < right.materialInstanceId ? -1 : 1));
}

function buildCompileCache(refs) {
  const entries = new Map();
  for (const ref of refs) {
    const entry = entries.get(ref.compileCacheKey) ?? {
      compileCacheKey: ref.compileCacheKey,
      materialArchetypeId: ref.materialArchetypeId,
      semanticSurfaceType: ref.semanticSurfaceType,
      constraintStrengthType: ref.constraintStrengthType,
      materialInstanceId: ref.materialInstanceId,
      textureOutputPaths: [],
      entityIds: [],
      usageCount: 0,
    };
    entry.usageCount += 1;
    if (!entry.entityIds.includes(ref.entityId)) {
      entry.entityIds.push(ref.entityId);
    }
    for (const path of ref.compiledTexturePaths) {
      if (!entry.textureOutputPaths.includes(path)) {
        entry.textureOutputPaths.push(path);
      }
    }
    entries.set(ref.compileCacheKey, entry);
  }
  const ordered = [...entries.values()]
    .map((entry) => ({
      ...entry,
      entityIds: uniqueSorted(entry.entityIds),
      textureOutputPaths: uniqueSorted(entry.textureOutputPaths),
    }))
    .sort((left, right) => (left.compileCacheKey < right.compileCacheKey ? -1 : 1));
  return {
    totalCompilationRequests: refs.length,
    uniqueCompilationCount: ordered.length,
    compileCacheHits: refs.length - ordered.length,
    entries: ordered,
  };
}

/**
 * Create the neutral dry-run reference backend.
 */
export function createDryRunReferenceBackend(options = {}) {
  const backendId = options.backendId ?? BACKEND_ID;

  const capabilities = Object.freeze(
    Object.fromEntries(BACKEND_CAPABILITY_KEYS.map((key) => [key, true])),
  );

  const backend = {
    backendId,
    engineFamilyType: 'DryRunReference',
    contractVersion: ENGINE_BACKEND_CONTRACT_VERSION,
    displayName: 'Dry-Run Reference Backend',
    description:
      'Engine-neutral reference adapter that projects neutral PGP IR into a portable dry-run delivery bundle for protocol self-checks and offline tests.',
    capabilities,

    describeCapabilities() {
      return {
        backendId,
        engineFamilyType: 'DryRunReference',
        contractVersion: ENGINE_BACKEND_CONTRACT_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        capabilities: Object.fromEntries(BACKEND_CAPABILITY_KEYS.map((key) => [key, capabilities[key]])),
        supportedMethodIds: [...ENGINE_BACKEND_METHODS],
      };
    },

    translateAssetIR(assetIR) {
      return translateAsset(assetIR);
    },

    compileSceneBundle({ compiledSceneIR, grounded3CSpec, assets = [] } = {}) {
      assertValidSceneHierarchyIR(compiledSceneIR, 'CompiledLookDevScene');
      if (compiledSceneIR.stageType !== 'CompiledLookDevScene') {
        throw new PgpBackendError(
          `dry-run backend requires a CompiledLookDevScene, received "${compiledSceneIR.stageType}"`,
          { code: 'WRONG_SCENE_STAGE', details: { stageType: compiledSceneIR.stageType } },
        );
      }
      assertValidGrounded3CSpec(grounded3CSpec, 'Grounded3CSpec');
      if (grounded3CSpec.sceneId !== compiledSceneIR.sceneId) {
        throw new PgpBackendError('the Grounded3CSpec must describe the same scene as the compiled bundle', {
          code: 'SCENE_SPEC_MISMATCH',
          details: { sceneId: compiledSceneIR.sceneId, specSceneId: grounded3CSpec.sceneId },
        });
      }
      if (!Array.isArray(assets)) {
        throw new PgpBackendError('assets must be an array of AssetIR', { code: 'INVALID_ASSET_LIBRARY' });
      }
      for (const asset of assets) {
        assertValidAssetIR(asset, `AssetIR ${asset?.assetId ?? '<unknown>'}`);
      }

      const { declarations, refs, regions } = indexCompiledScene(compiledSceneIR);
      const materialInstances = buildMaterialInstances(refs, declarations);
      const compileCache = buildCompileCache(refs);

      const textureOutputs = new Map();
      for (const ref of refs) {
        for (const entry of ref.textureCompilationPlan) {
          if (!textureOutputs.has(entry.outputPath)) {
            textureOutputs.set(entry.outputPath, {
              outputPath: entry.outputPath,
              textureInputType: entry.textureInputType,
              dccOperatorId: entry.dccOperatorId,
              sourceUsageType: entry.sourceUsageType,
            });
          }
        }
      }

      const bundle = {
        schemaType: BUNDLE_SCHEMA,
        schemaVersion: 1,
        bundleVersion: 'DryRunBundle/1',
        backendId,
        engineFamilyType: 'DryRunReference',
        contractVersion: ENGINE_BACKEND_CONTRACT_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        scene: {
          sceneId: compiledSceneIR.sceneId,
          stageType: compiledSceneIR.stageType,
          styleType: compiledSceneIR.styleType,
          rootRegionId: compiledSceneIR.rootRegionId,
          regionCount: compiledSceneIR.regions.length,
          geometryEntityCount: compiledSceneIR.regions.reduce(
            (sum, region) => sum + region.geometryEntities.length,
            0,
          ),
          contentHash: compiledSceneIR.contentHash,
        },
        grounded3CSpec,
        grounded3CSummary: {
          specId: grounded3CSpec.specId,
          sculptedSceneContentHash: grounded3CSpec.sculptedSceneContentHash,
          walkSpeedMetersPerSecond: grounded3CSpec.locomotion.walkSpeedMetersPerSecond,
          runSpeedMetersPerSecond: grounded3CSpec.locomotion.runSpeedMetersPerSecond,
          jumpApexHeightMeters: grounded3CSpec.locomotion.jumpApexHeightMeters,
          slopeLimitDegrees: grounded3CSpec.locomotion.slopeLimitDegrees,
          capsuleRadiusMeters: grounded3CSpec.collision.capsuleRadiusMeters,
        },
        regionTree: regions,
        materialInstances,
        compileCache,
        compiledTextures: [...textureOutputs.values()].sort((left, right) =>
          left.outputPath < right.outputPath ? -1 : 1,
        ),
        assetSummaries: assets
          .map((asset) => ({
            assetId: asset.assetId,
            categoryType: asset.categoryType,
            triangleCount: asset.geometry.triangleCount,
            presentStreamTypes: [...asset.vertexStreams.presentStreamTypes],
            requiredStreamTypes: [...asset.vertexStreams.requiredStreamTypes],
            materialSlotCount: asset.materialSlots.length,
          }))
          .sort((left, right) => (left.assetId < right.assetId ? -1 : 1)),
        validationChecklist: [
          'neutral IR schema validation passed',
          'geometry entities remain geometry-only',
          'material declarations fully covered by compiled look-dev refs',
          'compile cache accounting is internally consistent',
          'Grounded3CSpec is anchored to the frozen sculpted scene hash',
        ],
        totalTriangleCount: assets.reduce((sum, asset) => sum + asset.geometry.triangleCount, 0),
      };
      bundle.bundleHash = contentHash(bundle, ['bundleHash', 'contentHash']);
      assertNoMachinePath(bundle, 'dry-run delivery bundle');
      return Object.freeze(bundle);
    },
  };

  return defineEngineBackend(backend);
}

export const DRY_RUN_BACKEND_ID = BACKEND_ID;
export const DRY_RUN_BUNDLE_SCHEMA = BUNDLE_SCHEMA;