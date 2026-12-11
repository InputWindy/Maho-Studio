/**
 * Maho Studio - Maho Engine adapter backend (one peer among many).
 *
 * This module is the ONLY place in the repository that knows Maho Engine
 * protocol vocabulary (`world_scene_manifest`, `FMaterialAsset`,
 * `FMaterialInstanceAsset`, `MASP/1`). It is registered through the neutral
 * `BackendRegistry` exactly like the dry-run reference backend, so the kernel,
 * IR contracts, operators and CLI stay completely engine-agnostic.
 *
 * Hard rules honoured here:
 *   - pure data translation, no engine process, no binary, no filesystem;
 *   - zero hard-coded machine paths: every content path is a virtual,
 *     repository-relative POSIX path;
 *   - zero dependency on a Maho Engine source tree (no imports outside this
 *     repository, no assumption that the engine is installed).
 */

import {
  PgpBackendError,
  assertNoMachinePath,
  contentHash,
  isPlainObject,
  roundMetric,
  uniqueSorted,
} from '../core/canonical.mjs';
import {
  assertValidAssetIR,
  assertValidGrounded3CSpec,
  assertValidSceneHierarchyIR,
  sortTextureInputTypes,
  sortVertexStreamTypes,
} from '../core/ir_schemas.mjs';
import {
  BACKEND_CAPABILITY_KEYS,
  ENGINE_BACKEND_CONTRACT_VERSION,
  ENGINE_BACKEND_METHODS,
  defineEngineBackend,
} from './backend_contract.mjs';

const BACKEND_ID = 'maho-engine';
const PROTOCOL_VERSION = 'MASP/1';
const BUNDLE_SCHEMA = 'maho.engine.world_bundle/v1';
const ASSET_SPEC_SCHEMA = 'maho.engine.asset_spec/v1';
const MANIFEST_TYPE = 'maho.world_scene_manifest/v1';
const GROUNDED_3C_CONFIG_TYPE = 'maho.grounded_3c_config/v1';
const TEXTURE_SOURCE_USAGE_BY_CONSTRAINT = Object.freeze({
  LockDetail: 'FullTransfer',
  GuideStructure: 'StructureOnly',
  IgnoreReference: 'Ignored',
});

export function toContentSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function masterMaterialPath(archetypeId) {
  return `content/materials/masters/${toContentSlug(archetypeId)}.mmat`;
}

function materialInstancePath(materialInstanceId) {
  return `content/materials/instances/${toContentSlug(materialInstanceId)}.minst`;
}

function describeVertexStreamGap(presentStreamTypes, requiredStreamTypes) {
  const present = new Set(presentStreamTypes);
  return {
    presentStreamTypes: [...presentStreamTypes],
    requiredStreamTypes: [...requiredStreamTypes],
    missingStreamTypes: sortVertexStreamTypes(requiredStreamTypes.filter((streamType) => !present.has(streamType))),
  };
}

function translateAsset(assetIR) {
  assertValidAssetIR(assetIR, `AssetIR ${assetIR?.assetId ?? '<unknown>'}`);
  const spec = {
    schemaType: ASSET_SPEC_SCHEMA,
    schemaVersion: 1,
    specVersion: 'MMSPEC/1',
    assetId: assetIR.assetId,
    assetName: assetIR.assetName,
    categoryType: assetIR.categoryType,
    sourceType: assetIR.sourceType,
    mesh: {
      meshPath: assetIR.geometry.meshPath,
      boundsMin: [...assetIR.geometry.boundsMin],
      boundsMax: [...assetIR.geometry.boundsMax],
      sizeMeters: [...assetIR.geometry.sizeMeters],
      frontAxisType: assetIR.geometry.frontAxisType,
      pivotType: assetIR.geometry.pivotType,
      triangleCount: assetIR.geometry.triangleCount,
      lodPaths: [...assetIR.geometry.lodPaths],
    },
    vertexStreamLayout: describeVertexStreamGap(
      assetIR.vertexStreams.presentStreamTypes,
      assetIR.vertexStreams.requiredStreamTypes,
    ),
    materialSlotSpecs: assetIR.materialSlots
      .slice()
      .sort((left, right) => left.slotIndex - right.slotIndex)
      .map((slot) => ({
        slotIndex: slot.slotIndex,
        slotName: slot.slotName,
        surfaceType: slot.semanticSurfaceType,
        uvLayoutType: slot.uvLayoutType,
        constraintStrengthType: slot.constraintStrengthType,
        requiredVertexStreamTypes: sortVertexStreamTypes(slot.requiredVertexStreamTypes),
        requiredTextureInputTypes: sortTextureInputTypes(slot.requiredTextureInputTypes),
        masterMaterialPathHint: masterMaterialPath(
          `mmat_${toContentSlug(slot.semanticSurfaceType)}_source`,
        ),
      })),
    initialParameterOverrides: {
      constraintStrengthType: assetIR.initialBindings.constraintStrengthType,
      scalars: { ...assetIR.initialBindings.scalars },
      vectors: Object.fromEntries(
        Object.keys(assetIR.initialBindings.vectors)
          .sort()
          .map((key) => [key, [...assetIR.initialBindings.vectors[key]]]),
      ),
      textureOverrides: Object.keys(assetIR.initialBindings.textures)
        .sort()
        .map((textureSlotType) => ({
          textureSlotType,
          sourceRef: assetIR.initialBindings.textures[textureSlotType],
          constraintStrengthType: assetIR.initialBindings.constraintStrengthType,
          sourceUsageType:
            TEXTURE_SOURCE_USAGE_BY_CONSTRAINT[assetIR.initialBindings.constraintStrengthType] ?? 'StructureOnly',
        })),
    },
    sourceBindingHash: contentHash(assetIR.initialBindings),
  };
  spec.specHash = contentHash(spec);
  assertNoMachinePath(spec, 'Maho Engine asset spec');
  return Object.freeze(spec);
}

function indexCompiledScene(sceneIR) {
  const declarations = new Map();
  const refs = [];
  for (const region of sceneIR.regions) {
    for (const declaration of region.materialDeclarations) {
      declarations.set(declaration.declarationId, declaration);
    }
    for (const ref of region.compiledLookDevRefs) {
      refs.push(ref);
    }
  }
  return { declarations, refs };
}

function buildMasterMaterials(refs) {
  const masters = new Map();
  for (const ref of refs) {
    let master = masters.get(ref.materialArchetypeId);
    if (!master) {
      master = {
        assetClassType: 'FMaterialAsset',
        masterMaterialId: ref.materialArchetypeId,
        materialPath: masterMaterialPath(ref.materialArchetypeId),
        surfaceType: ref.semanticSurfaceType,
        usageCount: 0,
        vertexStreamLayout: {
          presentStreamTypes: [...ref.vertexStreamCompletionPlan.presentStreamTypes],
          requiredStreamTypes: [...ref.vertexStreamCompletionPlan.requiredStreamTypes],
          missingStreamTypes: [...ref.vertexStreamCompletionPlan.missingStreamTypes],
        },
        textureInputTypes: sortTextureInputTypes(
          ref.textureCompilationPlan.map((entry) => entry.textureInputType),
        ),
        materialInstanceIds: [],
      };
      masters.set(ref.materialArchetypeId, master);
    }
    master.usageCount += 1;
    if (!master.materialInstanceIds.includes(ref.materialInstanceId)) {
      master.materialInstanceIds.push(ref.materialInstanceId);
    }
  }
  return [...masters.values()]
    .map((master) => ({ ...master, materialInstanceIds: uniqueSorted(master.materialInstanceIds) }))
    .sort((left, right) => (left.masterMaterialId < right.masterMaterialId ? -1 : 1));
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
        assetClassType: 'FMaterialInstanceAsset',
        materialInstanceId: ref.materialInstanceId,
        masterMaterialId: ref.materialArchetypeId,
        materialPath: materialInstancePath(ref.materialInstanceId),
        surfaceType: ref.semanticSurfaceType,
        constraintStrengthType: ref.constraintStrengthType,
        compileCacheKey: ref.compileCacheKey,
        entityIds: [],
        usageCount: 0,
        parameterOverrides: {
          scalars: { ...declaration.materialParameters.scalars },
          vectors: Object.fromEntries(
            Object.keys(declaration.materialParameters.vectors)
              .sort()
              .map((key) => [key, [...declaration.materialParameters.vectors[key]]]),
          ),
        },
        textureBindings: ref.textureCompilationPlan
          .map((entry) => ({
            textureInputType: entry.textureInputType,
            texturePath: entry.outputPath,
            sourceUsageType: entry.sourceUsageType,
            dccOperatorId: entry.dccOperatorId,
          }))
          .sort((left, right) => (left.textureInputType < right.textureInputType ? -1 : 1)),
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

function summarizeEnvironment(region) {
  const payload = isPlainObject(region.environmentPayload) ? region.environmentPayload : {};
  const sun = isPlainObject(payload.sun) ? payload.sun : null;
  const sky = isPlainObject(payload.sky) ? payload.sky : null;
  const terrain = isPlainObject(payload.terrainMacro) ? payload.terrainMacro : null;
  return {
    sunElevationDegrees: sun ? roundMetric(sun.elevationDegrees) : null,
    sunAzimuthDegrees: sun ? roundMetric(sun.azimuthDegrees) : null,
    skyModelType: sky ? sky.skyModelType : null,
    biomeToneType: typeof payload.biomeToneType === 'string' ? payload.biomeToneType : null,
    baseElevationMeters: terrain ? roundMetric(terrain.baseElevationMeters ?? 0) : null,
  };
}

function buildWorldSceneManifest(sceneIR) {
  const regionNodes = sceneIR.regions
    .slice()
    .sort((left, right) => left.depth - right.depth || (left.regionId < right.regionId ? -1 : 1))
    .map((region) => ({
      regionId: region.regionId,
      parentRegionId: region.parentRegionId,
      depth: region.depth,
      regionRoleType: region.regionRoleType,
      biomeType: region.biomeType,
      regionName: region.regionName,
      blendBufferMeters: roundMetric(region.spatialFootprint.blendBufferMeters),
      neighborRegionIds: [...region.neighborRegionIds],
      childRegionIds: [...region.childRegionIds],
      environmentSummary: summarizeEnvironment(region),
      geometryEntityCount: region.geometryEntities.length,
      seamFusionCount: region.seamFusions.length,
    }));
  const geometryInstances = sceneIR.regions
    .flatMap((region) =>
      region.geometryEntities.map((entity) => ({
        entityId: entity.entityId,
        assetId: entity.assetId,
        regionId: entity.regionId,
        translateMeters: [...entity.transform.translateMeters],
        rotateDegrees: [...entity.transform.rotateDegrees],
        scaleMeters: [...entity.transform.scaleMeters],
      })),
    )
    .sort((left, right) => (left.entityId < right.entityId ? -1 : 1));

  return {
    manifestType: MANIFEST_TYPE,
    manifestVersion: 'MahoWorldSceneManifest/1',
    worldId: sceneIR.sceneId,
    stageType: sceneIR.stageType,
    styleType: sceneIR.styleType,
    rootRegionId: sceneIR.rootRegionId,
    sceneContentHash: sceneIR.contentHash,
    regionNodes,
    geometryInstances,
    geometryInstanceCount: geometryInstances.length,
    seamFusionCount: regionNodes.reduce((sum, node) => sum + node.seamFusionCount, 0),
  };
}

function buildGrounded3CConfig(spec) {
  return {
    configType: GROUNDED_3C_CONFIG_TYPE,
    configVersion: 'MahoGrounded3C/1',
    specId: spec.specId,
    sceneId: spec.sceneId,
    sourceStageType: spec.sourceStageType,
    sculptedSceneContentHash: spec.sculptedSceneContentHash,
    locomotion: {
      walkSpeed: spec.locomotion.walkSpeedMetersPerSecond,
      runSpeed: spec.locomotion.runSpeedMetersPerSecond,
      sprintSpeed: spec.locomotion.sprintSpeedMetersPerSecond,
      jumpApexHeight: spec.locomotion.jumpApexHeightMeters,
      jumpForwardDistance: spec.locomotion.jumpForwardDistanceMeters,
      coyoteTimeSeconds: spec.locomotion.coyoteTimeSeconds,
      airControlFactor: spec.locomotion.airControlFactor,
      stepHeight: spec.locomotion.stepHeightMeters,
      slopeLimitDegrees: spec.locomotion.slopeLimitDegrees,
      groundSnapDistance: spec.locomotion.groundSnapDistanceMeters,
    },
    camera: {
      followDistance: spec.camera.followDistanceMeters,
      followHeight: spec.camera.followHeightMeters,
      pitchMinDegrees: spec.camera.pitchMinDegrees,
      pitchMaxDegrees: spec.camera.pitchMaxDegrees,
      fieldOfViewDegrees: spec.camera.fieldOfViewDegrees,
      collisionProbeRadius: spec.camera.collisionProbeRadiusMeters,
      shoulderOffset: spec.camera.shoulderOffsetMeters,
      smoothingHalfLifeSeconds: spec.camera.smoothingHalfLifeSeconds,
    },
    collision: {
      capsuleRadius: spec.collision.capsuleRadiusMeters,
      capsuleHalfHeight: spec.collision.capsuleHalfHeightMeters,
      maxClimbAngleDegrees: spec.collision.maxClimbAngleDegrees,
      slideFrictionFactor: spec.collision.slideFrictionFactor,
      groundFrictionFactor: spec.collision.groundFrictionFactor,
      massKilograms: spec.collision.massKilograms,
    },
    calibrationEvidence: {
      terrainSampleCount: spec.evidence.terrainSampleCount,
      sampledSlopeDegrees: spec.evidence.sampledSlopeDegrees,
      maxCoverHeightMeters: spec.evidence.maxCoverHeightMeters,
      traversableWidthMeters: spec.evidence.traversableWidthMeters,
      landmarkSightlineCount: spec.evidence.landmarkSightlineCount,
      calibratedFromHash: spec.evidence.calibratedFromHash,
    },
  };
}

/**
 * Create the Maho Engine adapter backend.
 */
export function createMahoEngineBackend(options = {}) {
  const backendId = options.backendId ?? BACKEND_ID;
  const concurrencyHint = Number.isInteger(options.concurrencyHint) ? options.concurrencyHint : 4;

  const capabilities = Object.freeze({
    supportsAssetIngest: true,
    supportsRealtimeSwarmBus: true,
    supportsHeadlessCapture: true,
    supportsMaterialCook: true,
    supportsWorldExport: true,
  });

  const backend = {
    backendId,
    engineFamilyType: 'MahoEngine',
    contractVersion: ENGINE_BACKEND_CONTRACT_VERSION,
    displayName: 'Maho Engine Backend',
    description:
      'Adapter that projects neutral PGP IR onto Maho Engine authoring contracts: world_scene_manifest, FMaterialAsset, FMaterialInstanceAsset and the MASP/1 session contract. Pure data translation with zero engine coupling.',
    capabilities,

    describeCapabilities() {
      return {
        backendId,
        engineFamilyType: 'MahoEngine',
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
          `Maho Engine backend requires a CompiledLookDevScene, received "${compiledSceneIR.stageType}"`,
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

      const { declarations, refs } = indexCompiledScene(compiledSceneIR);
      const masterMaterials = buildMasterMaterials(refs);
      const materialInstances = buildMaterialInstances(refs, declarations);
      const vertexStreamCompletionCount = refs.filter(
        (ref) => ref.vertexStreamCompletionPlan.missingStreamTypes.length > 0,
      ).length;
      const compiledTexturePaths = uniqueSorted(refs.flatMap((ref) => ref.compiledTexturePaths));

      const bundle = {
        schemaType: BUNDLE_SCHEMA,
        schemaVersion: 1,
        bundleVersion: 'MahoWorldBundle/1',
        backendId,
        engineFamilyType: 'MahoEngine',
        contractVersion: ENGINE_BACKEND_CONTRACT_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        sessionContract: {
          protocolType: PROTOCOL_VERSION,
          sessionModeType: 'OfflineAuthoringSession',
          concurrencyHint,
          capabilityRequest: {
            requestSwarmBus: capabilities.supportsRealtimeSwarmBus,
            requestHeadlessCapture: capabilities.supportsHeadlessCapture,
            requestMaterialCook: capabilities.supportsMaterialCook,
            requestWorldExport: capabilities.supportsWorldExport,
          },
        },
        worldSceneManifest: buildWorldSceneManifest(compiledSceneIR),
        masterMaterials,
        materialInstances,
        grounded3CConfig: buildGrounded3CConfig(grounded3CSpec),
        assetSpecs: assets
          .map((asset) => translateAsset(asset))
          .sort((left, right) => (left.assetId < right.assetId ? -1 : 1)),
        cookPlan: {
          masterMaterialCount: masterMaterials.length,
          materialInstanceCount: materialInstances.length,
          compiledTextureCount: compiledTexturePaths.length,
          vertexStreamCompletionCount,
          totalCompilationRequests: refs.length,
          uniqueCompilationCount: new Set(refs.map((ref) => ref.compileCacheKey)).size,
          compileCacheHits: refs.length - new Set(refs.map((ref) => ref.compileCacheKey)).size,
        },
        stageGates: [
          'scene stage is CompiledLookDevScene',
          'every material declaration is compiled',
          'Grounded3CSpec anchored to the sculpted scene hash',
          'no engine binary or machine path is referenced',
        ],
      };
      bundle.bundleHash = contentHash(bundle, ['bundleHash', 'contentHash']);
      assertNoMachinePath(bundle, 'Maho Engine world bundle');
      return Object.freeze(bundle);
    },
  };

  return defineEngineBackend(backend);
}

export const MAHO_ENGINE_BACKEND_ID = BACKEND_ID;
export const MAHO_ENGINE_BUNDLE_SCHEMA = BUNDLE_SCHEMA;