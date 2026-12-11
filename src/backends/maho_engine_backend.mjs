/**
 * Maho Studio - Maho Engine adapter backend (one peer among many).
 *
 * This module is the ONLY place in the repository that knows Maho Engine protocol vocabulary
 * (`world_scene_manifest`, `.mmat` / `.mmatinst` documents, `MASP/1`). It is registered through
 * the neutral `BackendRegistry` exactly like the dry-run reference backend, so the kernel, IR
 * contracts, operators and CLI stay completely engine-agnostic.
 *
 * TWO HALVES, ONE OWNER
 *   1. PROJECTION (`translateAssetIR` / `compileSceneBundle`) is PURE data translation: no engine
 *      process, no binary, no filesystem, no assumption that the engine is installed. It answers
 *      "what would the engine load, and under which planned path".
 *   2. EXPORT (`exportMahoWorldPackage`) is the project-side half. It owns the ONE filesystem in
 *      this repository that is allowed to hold engine artifacts, and it is the only function here
 *      that writes a byte: `describeCompileRequest` -> `partitionByCache` -> `compileLookDevRequest`
 *      for the misses -> the returned `.png` / `.glb` bytes are written into `<project>/Content`,
 *      the material emitters turn each surface into real `.mmat.json` / `.mmatinst.json`
 *      documents, and one `world_scene_manifest.json` is written in the exact shape
 *      `MahoEngine2`'s `ManifestParser.cpp` reads - including the deterministic `benchmarkCameras[]`
 *      poses (`cam_overview` / `cam_entry`) a visual review renders without an authored camera.
 *
 * WHY THE BUNDLE CARRIES DESCRIPTORS, NOT ASSETS
 *   `compileSceneBundle` reports `FMaterialDescriptor` / `FMaterialInstanceDescriptor` records: the
 *   PLAN for a material (archetype, surface, cache key, planned path, usage counts). A `.mmat.json`
 *   document is a different object with its own identity (`Guid`, `Params` schema, `SurfaceCode`)
 *   that only exists once a project has written it, and it is emitted by
 *   `maho_material_emitter.mjs`. Naming the two the same thing is how a report ends up claiming a
 *   file it never produced, so the descriptor vocabulary is deliberately distinct.
 *
 * Hard rules honoured here:
 *   - zero hard-coded machine paths: every path a DOCUMENT carries is a project-relative POSIX
 *     path, and the manifest is checked against `assertNoMachinePath` before it is written;
 *   - zero dependency on a Maho Engine source tree (no imports outside this repository, no
 *     assumption that the engine is installed).
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  PgpBackendError,
  assertNoMachinePath,
  canonicalJsonFile,
  canonicalStringify,
  compareText,
  contentHash,
  isPlainObject,
  roundMetric,
  sha256Hex,
  uniqueSorted,
} from '../core/canonical.mjs';
import {
  STYLE_TYPES,
  TEXTURE_ROLE_BY_INPUT_TYPE,
  assertValidAssetIR,
  assertValidGrounded3CSpec,
  assertValidSceneHierarchyIR,
  sortTextureInputTypes,
  sortVertexStreamTypes,
} from '../core/ir_schemas.mjs';
import {
  buildCompileDescriptor,
  describeCompileRequest,
  deriveVertexStreamCompletionPlan,
} from '../operators/op_stage4_compile_dcc.mjs';
import {
  compileLookDevRequest,
  meshArtifactPathFor,
  partitionByCache,
} from '../executors/lookdev_compiler.mjs';
import {
  emitMahoMasterMaterial,
  emitMahoMaterialInstance,
  mapSemanticSurfaceToMahoShading,
} from './maho_material_emitter.mjs';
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
        // A DESCRIPTOR, not an asset: this record plans the master (surface, cache identity, usage)
        // and names where the `.mmat.json` will be written. The document itself is emitted by
        // `maho_material_emitter.mjs::emitMahoMasterMaterial` during a project export.
        assetClassType: 'FMaterialDescriptor',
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
        // A DESCRIPTOR, not an asset: the `.mmatinst.json` document (values only, guid identity)
        // is emitted during a project export, not here.
        assetClassType: 'FMaterialInstanceDescriptor',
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
      'Adapter that projects neutral PGP IR onto Maho Engine authoring contracts: world_scene_manifest, .mmat / .mmatinst material documents and the MASP/1 session contract, plus a native world package exporter. Pure data translation, with the one filesystem isolated inside exportMahoWorldPackage().',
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

    /**
     * Export the native Maho Engine world package of one declared scene into a project directory.
     *
     * This is the only method of this backend that touches a filesystem. It asks the stateless DCC
     * pipeline for bytes (`describeCompileRequest` -> `partitionByCache` -> `compileLookDevRequest`
     * for the misses), writes them under `<project>/Content`, emits real `.mmat.json` /
     * `.mmatinst.json` documents through `maho_material_emitter.mjs`, and writes one
     * `world_scene_manifest.json` in the shape `MahoEngine2`'s `ManifestParser.cpp` reads -
     * including the two deterministic `benchmarkCameras[]` poses (`cam_overview` / `cam_entry`),
     * which are what a headless capture renders when nobody authored a camera.
     *
     * @param {{
     *   declaredScene: object,
     *   assets: object[],
     *   payloadRootDirectory: string,
     *   projectOutDir: string,
     *   bakeResolution?: number,
     *   bakeSeed?: number,
     *   styleType?: string,
     * }} request
     * @returns {Promise<object>} the export report
     */
    async exportMahoWorldPackage(request = {}) {
      return exportWorldPackage(request);
    },
  };

  return defineEngineBackend(backend);
}

/* ------------------------------------------------------------------------- */
/* Native world package (the project-side export)                             */
/* ------------------------------------------------------------------------- */

/** Project-relative directory that holds every byte the engine loads. */
const WORLD_CONTENT_DIRECTORY = 'Content';

/** Where the world manifest lands, relative to the project directory. */
const WORLD_MANIFEST_DIRECTORY = 'Content/Worlds';

/** The one file name `MahoEngine2`'s `ManifestParser.cpp` searches for, recursively. */
const WORLD_MANIFEST_FILE_NAME = 'world_scene_manifest.json';

/** The `sourceEngine` value the engine reads to know which pipeline produced a package. */
const WORLD_SOURCE_ENGINE = 'MahoStudio';

/** Project-relative folders of the two material document families. */
const WORLD_MASTER_MATERIAL_DIRECTORY = 'Content/Materials/masters';
const WORLD_MATERIAL_INSTANCE_DIRECTORY = 'Content/Materials/instances';

/** Real engine document suffixes: these files ARE assets, unlike the descriptor records above. */
const MASTER_MATERIAL_FILE_EXTENSION = '.mmat.json';
const MATERIAL_INSTANCE_FILE_EXTENSION = '.mmatinst.json';

/** The mesh-side sidecar the project keeps beside each compiled `.glb`. */
const MESH_METADATA_FILE_EXTENSION = '.meta.json';
const MESH_METADATA_SCHEMA = 'maho.project.mesh_metadata/v1';
const MESH_ARTIFACT_FILE_EXTENSION = '.glb';

/** `ProjectImport::KUnboundVertexAuxSlot`: "this material reads no generic vertex slot". */
const UNBOUND_VERTEX_AUX_SLOT = 0xff;

/** `FProjectMaterialDesc::TangentSlot`'s own default: slot 0 is the tangent basis. */
const TANGENT_VERTEX_AUX_SLOT = 0;

/** The role `GENERIC_VERTEX_SLOT_BINDINGS` declares for the octahedral outline normal. */
const OUTLINE_NORMAL_ROLE_TYPE = 'OutlineNormal';

/** Identifier of the projected sun in `lights[]`. */
const SUN_LIGHT_ID = 'sun_l0';
const SUN_LIGHT_NAME = 'Sun';

/** Name of the first (and, for a whole world, only needed) player start. */
const PLAYER_START_NAME = 'player_start_0';

/** Studio authors rotations in degrees; `rotationEuler` is the ECS component's radian field. */
const DEGREES_TO_RADIANS = Math.PI / 180;

/** Characters of a compile key that name a material instance (mirrors Op.4's `mi_<key>` rule). */
const MATERIAL_INSTANCE_KEY_LENGTH = 16;

/** Characters of a compile key that name a texture / mesh artifact. */
const ARTIFACT_KEY_LENGTH = 12;

/** Identifier and display name of the whole-world 3/4 review pose. */
const OVERVIEW_CAMERA_ID = 'cam_overview';
const OVERVIEW_CAMERA_NAME = 'Overview';

/** Identifier and display name of the spawn's own eye-line review pose. */
const ENTRY_CAMERA_ID = 'cam_entry';
const ENTRY_CAMERA_NAME = 'Entry';

/** Rounding of one camera record: `0.1 mm` for metres, `1e-6 rad` for the lens. */
const CAMERA_METRES_DECIMALS = 4;
const CAMERA_RADIANS_DECIMALS = 6;

/**
 * Vertical lens of every benchmark camera, in radians (`60` degrees).
 *
 * `ManifestParser.cpp` clamps `fovYRadians` into `[0.15, 2.6]`, and `FProjectBenchmarkCameraDesc`
 * defaults to `60 * KDegToRad` itself: publishing the engine's own default keeps a published pose and
 * the fallback the importer would otherwise substitute from being two different lenses.
 */
const BENCHMARK_CAMERA_FOV_Y_RADIANS = roundMetric(60 * DEGREES_TO_RADIANS, CAMERA_RADIANS_DECIMALS);

/** Near plane in metres; `ManifestParser.cpp` replaces anything `<= 0.001` with its own `0.1`. */
const BENCHMARK_CAMERA_NEAR_Z = 0.1;

/**
 * Declared far plane in metres.
 *
 * It is a LOWER BOUND, never a cap: each pose's far plane is widened to reach the farthest corner
 * of the box that pose exists to frame (`farthestWorldCornerDistance`). A benchmark pose whose own
 * subject is clipped by its far plane is not a benchmark pose, and this keeps the value honest for
 * a 20 m courtyard and a 20 km terrain alike.
 */
const BENCHMARK_CAMERA_FAR_Z = 5000.0;

/**
 * The 3/4 overview bearing above the world centre, in degrees.
 *
 * Elevation and azimuth use the same convention as `environmentPayload.sun`: azimuth is measured
 * from `+Z` towards `+X`, so the pose looks down the `+X +Z` diagonal of the world.
 */
const OVERVIEW_ELEVATION_DEGREES = 35;
const OVERVIEW_AZIMUTH_DEGREES = 45;

/** Id and display name of the close-up pose, which frames the densest part of the content. */
const CLOSEUP_CAMERA_ID = 'cam_closeup';
const CLOSEUP_CAMERA_NAME = 'CloseUp';

/**
 * Neighbourhood radius the close-up pose uses to find where the content actually is, in metres.
 *
 * A world box answers "how far apart is the farthest pair", which is the wrong question for a
 * scatter of 1 m props over a 1 400 m plain: the overview pose that frames the BOX then renders the
 * content as sub-pixel speckle. The close-up pose therefore frames the densest NEIGHBOURHOOD
 * instead, and this radius is the scale at which "neighbourhood" is asked. It is a fixed metric
 * distance rather than a fraction of the box on purpose - a fraction would re-scale with the map and
 * answer a different question on every scene.
 */
const CLOSEUP_CLUSTER_RADIUS_METERS = 25;

/**
 * Smallest half-extent the close-up pose will frame, in metres.
 *
 * A cluster of one 0.6 m blade of grass would otherwise put the camera 1.5 m from a single vertex
 * with the rest of the level outside the lens. The floor keeps the pose legible: it frames a room,
 * not a point.
 */
const CLOSEUP_MIN_RADIUS_METERS = 6;

/** How far back the close-up pose stands, as a multiple of the framed half-extent. */
const CLOSEUP_DISTANCE_SCALE = 2.6;

/**
 * How many subject radii the close-up pose frames, i.e. how much air is kept around the subject.
 *
 * `1.0` would touch the subject's own bounding sphere with the frame edges; a little headroom is what
 * makes the object read as an object instead of as a cut-out that fills the picture.
 */
const CLOSEUP_SUBJECT_RADIUS_SCALE = 1.6;

/** Elevation of the close-up pose, in degrees (lower than the overview: the content is at eye level). */
const CLOSEUP_ELEVATION_DEGREES = 18;

/**
 * Eye height of the reference first-person view above the GROUNDED player start, in metres.
 *
 * `buildWorldPlayerStarts` grounds the start ON the terrain, so a camera written at the start's own
 * `y` would sit in the surface with half its frame below ground. The studio's 3C rig is a
 * human-scale capsule (`spec.collision.capsuleHalfHeightMeters`), which is the height this stands in
 * for; the pose is a review reference, not the gameplay camera the 3C rig drives.
 */
const BENCHMARK_CAMERA_EYE_HEIGHT = 1.6;

/** Below this horizontal separation (metres) two points carry no bearing: `atan2(0, 0)` is not one. */
const HORIZONTAL_BEARING_EPSILON = 1e-6;

/** Shortest eye-to-target distance, in metres: a view vector shorter than this is not a direction. */
const BENCHMARK_CAMERA_MIN_LOOK_DISTANCE = 1;

/** How far past the farthest framed corner a far plane must reach, in metres. */
const BENCHMARK_CAMERA_FAR_MARGIN = 1;

/**
 * The emissive level written into `materials[]`.
 *
 * `1.0` is not a placeholder: `emitMahoMaterialInstance` already FOLDS the declared
 * `emissiveIntensity` into the `Emissive` vector it writes, so the manifest restating the same
 * factor would multiply it in twice (`WorldAssets.cpp` reads `emissiveFactor` and
 * `emissiveIntensity` as two independent inputs).
 */
const EMISSIVE_INTENSITY_IDENTITY = 1;

/** Texture inputs whose samples are authored in sRGB. */
const SRGB_TEXTURE_INPUT_TYPES = Object.freeze(['Albedo', 'Emissive', 'StylizedRamp']);

/** Texture inputs that hold a tangent-space normal map. */
const NORMAL_MAP_TEXTURE_INPUT_TYPES = Object.freeze(['Normal']);

/** Resolve one project-relative POSIX path against the project directory. */
function projectAbsolutePath(projectOutDir, relativePosixPath) {
  return path.join(projectOutDir, ...relativePosixPath.split('/'));
}

/** Write one project-relative file, creating the folders it needs. */
async function writeProjectFile(projectOutDir, relativePosixPath, payload) {
  const absolutePath = projectAbsolutePath(projectOutDir, relativePosixPath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, payload);
}

/**
 * Project-relative path of the metadata sidecar that belongs to one compiled mesh.
 *
 * A compiled unit's collision proxies and its generic-slot declarations exist only in the bytes a
 * `compileLookDevRequest()` call returns, so a warm project that keeps just the `.glb` can never
 * rebuild the same manifest twice. The sidecar is what makes the cache honest: it is written with
 * the mesh, it is part of the unit's artifact set (so a tree that lacks it is a cache MISS and gets
 * recompiled), and it makes the cold and warm manifests byte-identical.
 *
 * @param {{ assetId: string, compileCacheKey: string }} unit
 * @returns {string}
 */
function meshMetadataPathFor(unit) {
  const glbPath = meshArtifactPathFor(unit);
  if (!glbPath.endsWith(MESH_ARTIFACT_FILE_EXTENSION)) {
    throw new PgpBackendError(`compiled mesh path "${glbPath}" is not a .glb artifact`, {
      code: 'MESH_ARTIFACT_NOT_GLB',
      details: { glbPath },
    });
  }
  return `${glbPath.slice(0, glbPath.length - MESH_ARTIFACT_FILE_EXTENSION.length)}${MESH_METADATA_FILE_EXTENSION}`;
}

/**
 * The 128-bit identity of one baked texture.
 *
 * `FAssetGuid` is two 64-bit halves parsed from 32 hex characters, so the first 32 hex characters
 * of a SHA-256 ARE a guid. Deriving it from the artifact's project-relative path makes the identity
 * a property of the file the bake published: the same map always lands on the same guid, and two
 * different maps never share one.
 *
 * @param {string} contentPath project-relative POSIX path of the PNG
 * @returns {string}
 */
function textureGuidFor(contentPath) {
  return sha256Hex(
    canonicalStringify({ assetNamespaceType: 'MahoTexture', contentPath }),
  ).slice(0, 32);
}

/** Material instance id of one compiled unit (the same identity Op.4 publishes). */
function materialInstanceIdFor(unit) {
  return `mi_${unit.compileCacheKey.slice(0, MATERIAL_INSTANCE_KEY_LENGTH)}`;
}

/** One master material document per (archetype, semantic surface) pair. */
function masterMaterialKeyFor(declaration) {
  return `${declaration.materialArchetypeId}\u0000${declaration.semanticSurfaceType}`;
}

/** `[x, z]` centre of a region footprint (a missing footprint sits at the origin). */
function footprintCentreXZ(region) {
  const centre = isPlainObject(region?.spatialFootprint) ? region.spatialFootprint.centerXZ : null;
  if (Array.isArray(centre) && centre.length >= 2 && centre.every((entry) => Number.isFinite(entry))) {
    return [centre[0], centre[1]];
  }
  return [0, 0];
}

/** The L0 region the manifest's environment and bounds are projected from. */
function resolveRootRegion(sceneIR) {
  const regions = Array.isArray(sceneIR.regions) ? sceneIR.regions : [];
  const root = regions.find((region) => region.regionId === sceneIR.rootRegionId);
  const resolved = root ?? regions[0];
  if (resolved === undefined) {
    throw new PgpBackendError('a world package needs at least one region', {
      code: 'EMPTY_SCENE',
      details: { sceneId: sceneIR.sceneId },
    });
  }
  return resolved;
}

/**
 * Read the published `worldBoundsMeters` of the root region as a min/max box.
 *
 * The studio authors bounds as EXTENTS around the world centre, while `ManifestParser.cpp` reads a
 * min/max pair (`worldBoundsMin` / `worldBoundsMax`) that the collision bake uses as the world
 * centre when a package ships no player start. Converting here keeps the two conventions from
 * silently disagreeing.
 */
function buildWorldBounds(sceneIR) {
  const root = resolveRootRegion(sceneIR);
  const payload = isPlainObject(root.environmentPayload) ? root.environmentPayload : {};
  const extents = payload.worldBoundsMeters;
  const usable =
    Array.isArray(extents) &&
    extents.length >= 3 &&
    extents.slice(0, 3).every((entry) => Number.isFinite(entry) && entry > 0);
  if (!usable) {
    throw new PgpBackendError('the root region declares no positive worldBoundsMeters', {
      code: 'MISSING_WORLD_BOUNDS',
      details: { regionId: root.regionId },
    });
  }
  const [centreX, centreZ] = footprintCentreXZ(root);
  return {
    min: [centreX - extents[0] / 2, 0, centreZ - extents[2] / 2],
    max: [centreX + extents[0] / 2, extents[1], centreZ + extents[2] / 2],
  };
}

/**
 * Project the L0 `environmentPayload.sun` onto one `lights[]` record.
 *
 * `direction` is the direction the light TRAVELS (`WorldEnvironment.cpp` reconstitutes the sun as
 * `-direction`), so it is the negation of the unit vector towards the sun. Azimuth is measured from
 * `+Z` towards `+X`; elevation is the authored angle above the horizon. The intensity travels in the
 * unit a directional light is graded in (lux) and is not re-curved here.
 */
function buildWorldLights(sceneIR, worldBounds) {
  const root = resolveRootRegion(sceneIR);
  const payload = isPlainObject(root.environmentPayload) ? root.environmentPayload : {};
  const sun = isPlainObject(payload.sun) ? payload.sun : null;
  if (sun === null) {
    throw new PgpBackendError('the root region declares no sun in environmentPayload', {
      code: 'MISSING_SUN_LIGHT',
      details: { regionId: root.regionId },
    });
  }
  const elevationDegrees = sun.elevationDegrees;
  const azimuthDegrees = sun.azimuthDegrees;
  const intensityLux = sun.intensityLux;
  const colour = Array.isArray(sun.colorTint) ? sun.colorTint.slice(0, 3) : null;
  if (!Number.isFinite(elevationDegrees) || !Number.isFinite(azimuthDegrees)) {
    throw new PgpBackendError('the root region sun has no finite elevation / azimuth', {
      code: 'INVALID_SUN_ANGLES',
      details: { elevationDegrees, azimuthDegrees },
    });
  }
  if (!Number.isFinite(intensityLux) || intensityLux <= 0) {
    throw new PgpBackendError('the root region sun has no positive intensityLux', {
      code: 'INVALID_SUN_INTENSITY',
      details: { intensityLux },
    });
  }
  if (colour === null || colour.length < 3 || !colour.every((entry) => Number.isFinite(entry))) {
    throw new PgpBackendError('the root region sun has no finite colour tint', {
      code: 'INVALID_SUN_COLOUR',
      details: { colorTint: sun.colorTint },
    });
  }
  const elevation = elevationDegrees * DEGREES_TO_RADIANS;
  const azimuth = azimuthDegrees * DEGREES_TO_RADIANS;
  const toSun = [
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
    Math.cos(elevation) * Math.cos(azimuth),
  ];
  const length = Math.hypot(...toSun);
  if (!(length > 0)) {
    throw new PgpBackendError('the root region sun projects to a degenerate direction', {
      code: 'INVALID_SUN_ANGLES',
      details: { elevationDegrees, azimuthDegrees },
    });
  }
  const direction = toSun.map((component) => roundMetric(-component / length, 6));
  return [
    {
      lightId: SUN_LIGHT_ID,
      lightName: SUN_LIGHT_NAME,
      // `ParseLightTypeName` maps exactly this spelling onto its directional ordinal.
      lightType: 'Directional',
      position: [
        roundMetric((worldBounds.min[0] + worldBounds.max[0]) / 2, 4),
        roundMetric(worldBounds.max[1], 4),
        roundMetric((worldBounds.min[2] + worldBounds.max[2]) / 2, 4),
      ],
      direction,
      color: colour.map((component) => roundMetric(component, 6)),
      // A directional light is graded in lux (`AtmosphereLuxToLinearSunRadiance`), which is exactly
      // what `environmentPayload.sun.intensityLux` carries.
      intensity: roundMetric(intensityLux, 4),
      castShadow: true,
    },
  ];
}

/**
 * The ground plane a player start is placed on: the L0 terrain's base elevation, else the lowest
 * placed instance, else the origin.
 */
function resolveGroundElevation(sceneIR, positions) {
  const root = resolveRootRegion(sceneIR);
  const payload = isPlainObject(root.environmentPayload) ? root.environmentPayload : {};
  const terrain = isPlainObject(payload.terrainMacro) ? payload.terrainMacro : null;
  if (terrain !== null && Number.isFinite(terrain.baseElevationMeters)) {
    return terrain.baseElevationMeters;
  }
  const heights = positions
    .map((position) => position[1])
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  return heights.length > 0 ? Math.min(...heights) : 0;
}

/** One grounded player start at the world centre, on the resolved ground plane. */
function buildWorldPlayerStarts(sceneIR, positions, worldBounds) {
  const root = resolveRootRegion(sceneIR);
  const [centreX, centreZ] = footprintCentreXZ(root);
  const ground = resolveGroundElevation(sceneIR, positions);
  const clamped = Math.min(Math.max(ground, worldBounds.min[1]), worldBounds.max[1]);
  return [
    {
      name: PLAYER_START_NAME,
      position: [roundMetric(centreX, 4), roundMetric(clamped, 4), roundMetric(centreZ, 4)],
      // The 3C rig owns orientation; a world package invents no facing it cannot support.
      yawRadians: 0,
    },
  ];
}

/** Distance from one point to the farthest corner of the world box. */
function farthestWorldCornerDistance(position, worldBounds) {
  let farthest = 0;
  for (const x of [worldBounds.min[0], worldBounds.max[0]]) {
    for (const y of [worldBounds.min[1], worldBounds.max[1]]) {
      for (const z of [worldBounds.min[2], worldBounds.max[2]]) {
        farthest = Math.max(
          farthest,
          Math.hypot(x - position[0], y - position[1], z - position[2]),
        );
      }
    }
  }
  return farthest;
}

/**
 * The deterministic benchmark poses of a world - what a reviewer renders when no human authored a
 * camera.
 *
 * Two poses, because a visual review always asks two questions:
 *   - `cam_overview` - "does the whole world hold together?": the world box's bounding sphere is
 *     fitted into the vertical lens from an elevated 3/4 bearing. Fitting the SPHERE is the one
 *     formulation that holds for every box size, every yaw and every viewport whose aspect ratio is
 *     `>= 1` (a horizontal fit would clip the top and bottom of a narrow frame; a per-axis fit would
 *     have to know which axis is wider, which is a property of the viewport and not of the world);
 *   - `cam_entry` - "what does the player see first?": the level eye-line view from the grounded
 *     player start toward the world centre.
 *
 * Both poses are pure functions of `worldBounds` and `playerStarts[0]`, so two exports of one scene
 * publish the same framing byte for byte: no clock, no randomness, and no authoring step that a
 * re-export could forget.
 *
 * @param {{ min: number[], max: number[] }} worldBounds inclusive world box, in metres
 * @param {Array<{ name: string, position: number[], yawRadians: number }>} playerStarts
 * @returns {Array<object>} `benchmarkCameras[]` records in the shape `ManifestParser.cpp` reads
 */
function buildWorldBenchmarkCameras(worldBounds, playerStarts, instancePositions = []) {
  const centre = [
    (worldBounds.min[0] + worldBounds.max[0]) / 2,
    (worldBounds.min[1] + worldBounds.max[1]) / 2,
    (worldBounds.min[2] + worldBounds.max[2]) / 2,
  ];
  const halfExtents = [
    (worldBounds.max[0] - worldBounds.min[0]) / 2,
    (worldBounds.max[1] - worldBounds.min[1]) / 2,
    (worldBounds.max[2] - worldBounds.min[2]) / 2,
  ];
  const radius = Math.hypot(halfExtents[0], halfExtents[1], halfExtents[2]);
  if (!(radius > 0)) {
    throw new PgpBackendError('the world box collapsed to a point, so no camera can frame it', {
      code: 'DEGENERATE_WORLD_BOUNDS',
      details: { worldBoundsMin: worldBounds.min, worldBoundsMax: worldBounds.max },
    });
  }
  const start = Array.isArray(playerStarts) ? playerStarts[0] : undefined;
  if (start === undefined) {
    throw new PgpBackendError('the entry benchmark pose needs a player start to stand on', {
      code: 'BENCHMARK_CAMERA_WITHOUT_PLAYER_START',
    });
  }

  /** Round one metric triple of a camera record. */
  const metres = (vector) =>
    vector.map((component) => roundMetric(component, CAMERA_METRES_DECIMALS));
  /** The far plane that actually reaches the geometry this pose frames, with a 1 m guard band. */
  const farPlaneFor = (position) =>
    roundMetric(
      Math.max(
        BENCHMARK_CAMERA_FAR_Z,
        farthestWorldCornerDistance(position, worldBounds) + BENCHMARK_CAMERA_FAR_MARGIN,
      ),
      CAMERA_METRES_DECIMALS,
    );

  // ── cam_overview: the whole box, from an elevated 3/4 bearing ────────────────────────────────
  //
  // `sin(fov / 2)` is the half-angle of the cone that just contains a sphere of `radius` at that
  // distance, so the pose frames the ENTIRE world - nothing is cut off by the lens.
  const overviewDistance = radius / Math.sin(BENCHMARK_CAMERA_FOV_Y_RADIANS / 2);
  const elevation = OVERVIEW_ELEVATION_DEGREES * DEGREES_TO_RADIANS;
  const azimuth = OVERVIEW_AZIMUTH_DEGREES * DEGREES_TO_RADIANS;
  const overviewPosition = [
    centre[0] + overviewDistance * Math.cos(elevation) * Math.sin(azimuth),
    centre[1] + overviewDistance * Math.sin(elevation),
    centre[2] + overviewDistance * Math.cos(elevation) * Math.cos(azimuth),
  ];

  // ── cam_entry: the spawn's own eye line, toward the world centre ─────────────────────────────
  const startPosition = start.position;
  const bearingX = centre[0] - startPosition[0];
  const bearingZ = centre[2] - startPosition[2];
  const separation = Math.hypot(bearingX, bearingZ);
  const yaw = Number.isFinite(start.yawRadians) ? start.yawRadians : 0;
  // A spawn that sits exactly on the centre has no bearing to it (`atan2(0, 0)` is not a direction);
  // the only direction left that is a fact of the manifest is the start's own declared yaw, which is
  // measured like the sun's azimuth - from `+Z` towards `+X`.
  const forward = separation > HORIZONTAL_BEARING_EPSILON
    ? [bearingX / separation, 0, bearingZ / separation]
    : [Math.sin(yaw), 0, Math.cos(yaw)];
  const eye = [
    startPosition[0],
    startPosition[1] + BENCHMARK_CAMERA_EYE_HEIGHT,
    startPosition[2],
  ];
  // A LEVEL view: the target shares the eye's height. Aiming at the centre's `y` instead would pitch
  // a ground-level camera into the ground it stands on, which is a pose no player ever sees. The
  // target lands on the bearing itself, a minimum of one metre ahead so the view vector survives
  // metric rounding even when the spawn stands a hair off the centre.
  const lookDistance = Math.max(separation, BENCHMARK_CAMERA_MIN_LOOK_DISTANCE);
  const entryTarget = [
    eye[0] + forward[0] * lookDistance,
    eye[1],
    eye[2] + forward[2] * lookDistance,
  ];

  return [
    {
      cameraId: OVERVIEW_CAMERA_ID,
      name: OVERVIEW_CAMERA_NAME,
      position: metres(overviewPosition),
      target: metres(centre),
      fovYRadians: BENCHMARK_CAMERA_FOV_Y_RADIANS,
      nearZ: roundMetric(BENCHMARK_CAMERA_NEAR_Z, CAMERA_METRES_DECIMALS),
      farZ: farPlaneFor(overviewPosition),
    },
    {
      cameraId: ENTRY_CAMERA_ID,
      name: ENTRY_CAMERA_NAME,
      position: metres(eye),
      target: metres(entryTarget),
      fovYRadians: BENCHMARK_CAMERA_FOV_Y_RADIANS,
      nearZ: roundMetric(BENCHMARK_CAMERA_NEAR_Z, CAMERA_METRES_DECIMALS),
      farZ: farPlaneFor(eye),
    },
    buildCloseUpCamera(instancePositions, centre, metres, farPlaneFor),
  ];
}

/**
 * The close-up pose: the densest neighbourhood of INSTANCES, not the world box.
 *
 * WHY THIS POSE EXISTS. The overview pose answers "how big is the map"; the entry pose answers "what
 * does the spawn see". Neither answers "does the content look right", and on a scene whose objects
 * are small relative to its extents that question is the only one a reviewer actually asks. The
 * close-up pose is therefore the one pose whose framing is derived from where the geometry IS.
 *
 * The neighbourhood is chosen deterministically: walk the instances in the order the caller produced
 * them (already sorted by entity id), count how many others fall inside
 * `CLOSEUP_CLUSTER_RADIUS_METERS`, and keep the first instance with the highest count. Ties resolve
 * to the earlier instance, so the same scene always yields the same pose, and no clock, hash
 * iteration order or floating-point summation order can move it.
 *
 * @param {number[][]} instancePositions every instance origin, in metres
 * @param {number[]} worldCentre the world-box centre, used only when the scene carries no instances
 * @param {(vector: number[]) => number[]} metres rounds one metric triple
 * @param {(position: number[]) => number} farPlaneFor the far plane that reaches the framed geometry
 * @returns {object} one `benchmarkCameras[]` record
 */
function buildCloseUpCamera(instanceRecords, worldCentre, metres, farPlaneFor) {
  const records = (Array.isArray(instanceRecords) ? instanceRecords : [])
    .filter(
      (record) =>
        record !== null
        && typeof record === 'object'
        && Array.isArray(record.position)
        && record.position.every((component) => Number.isFinite(component)),
    )
    .map((record) => ({
      position: record.position,
      radiusMeters: Number.isFinite(record.radiusMeters) ? Math.max(record.radiusMeters, 0) : 0,
      heightMeters: Number.isFinite(record.heightMeters) ? Math.max(record.heightMeters, 0) : 0,
    }))
    .sort((left, right) =>
      left.position[0] - right.position[0]
      || left.position[2] - right.position[2]
      || left.position[1] - right.position[1],
    );
  if (records.length === 0) {
    // No instance to cluster around: the pose degenerates to the world centre at the minimum radius,
    // which is still a legal, finite pose rather than a camera with no subject at all.
    return closeUpRecord(worldCentre, metres, farPlaneFor, CLOSEUP_MIN_RADIUS_METERS);
  }

  // SCORE BY OCCUPIED VOLUME, NOT BY COUNT.
  //
  // A volume goes as the cube of the radius, so one 9 m building outweighs roughly ten thousand
  // 0.2 m billboards. That is the ratio a reviewer's eye uses: a frame full of billboards reads as
  // empty even when it holds twenty of them, while three buildings read as a place. Scoring by count
  // is what produced a close-up of three specks on the first attempt.
  const radiusSquared = CLOSEUP_CLUSTER_RADIUS_METERS * CLOSEUP_CLUSTER_RADIUS_METERS;
  let bestIndex = 0;
  let bestScore = -1;
  for (let index = 0; index < records.length; index += 1) {
    const anchor = records[index].position;
    let score = 0;
    for (const other of records) {
      const dx = other.position[0] - anchor[0];
      const dz = other.position[2] - anchor[2];
      if (dx * dx + dz * dz > radiusSquared) {
        continue;
      }
      score += other.radiusMeters ** 3;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  // The framed subject is the LARGEST object of the winning neighbourhood, with its neighbours as
  // context. Framing the neighbourhood's AABB instead would push the camera back by the distance
  // BETWEEN the objects, which is exactly the mistake the world-box overview makes at map scale.
  const anchor = records[bestIndex].position;
  let subject = records[bestIndex];
  const clusterCentre = [anchor[0], anchor[1], anchor[2]];
  let memberCount = 0;
  for (const other of records) {
    const dx = other.position[0] - anchor[0];
    const dz = other.position[2] - anchor[2];
    if (dx * dx + dz * dz > radiusSquared) {
      continue;
    }
    memberCount += 1;
    // The SUBJECT is the tallest member, not the widest: a 60 x 80 m water plane has the largest
    // bounding sphere in most scenes and reads as nothing at all seen edge-on, while a 9 m building
    // is what a reviewer means by "the content". Height is the one extent that survives every view
    // direction, which is why it decides what the shot is OF.
    if (other.heightMeters > subject.heightMeters) {
      subject = other;
    }
    clusterCentre[0] += other.position[0];
    clusterCentre[1] += other.position[1];
    clusterCentre[2] += other.position[2];
  }
  clusterCentre[0] /= memberCount;
  clusterCentre[1] /= memberCount;
  clusterCentre[2] /= memberCount;

  // The subject alone decides the distance, with a floor so a cluster of pebbles still frames a room.
  const framedRadius = Math.max(
    subject.heightMeters * CLOSEUP_SUBJECT_RADIUS_SCALE,
    CLOSEUP_MIN_RADIUS_METERS,
  );
  // Aim at the SUBJECT (the thing worth looking at), lifted by its own radius so the shot is not of
  // its base, but keep the neighbourhood centre as the standing point so the context stays in frame.
  const target = [
    subject.position[0],
    subject.position[1] + subject.heightMeters * 0.5,
    subject.position[2],
  ];
  // The orbit centre is the TARGET, never the neighbourhood centroid: standing the camera on the
  // centroid and aiming at the subject pulls the camera back by the distance BETWEEN the two, which
  // is the same 'frame the spread, not the thing' mistake at a smaller scale.
  return closeUpRecord(target, metres, farPlaneFor, framedRadius);
}

/**
 * The bounding-sphere radius of one mesh's local collision proxies.
 *
 * The proxies are the compile stage's own statement of how big the mesh is
 * (`op.mesh.build_collision_proxies`), so this is a measurement of the artifact rather than an
 * assumption from the name. A mesh with no usable proxy answers `0`, which the cluster score then
 * discounts: an unmeasured object must never outrank a measured one.
 *
 * @param {object[] | undefined} collisionProxies
 * @returns {number} radius in metres, `0` when nothing usable was recorded
 */
function boundingSphereRadiusOfProxies(collisionProxies) {
  if (!Array.isArray(collisionProxies)) {
    return { radius: 0, height: 0 };
  }
  let radius = 0;
  let height = 0;
  for (const proxy of collisionProxies) {
    if (proxy === null || typeof proxy !== 'object') {
      continue;
    }
    if (
      !Array.isArray(proxy.min)
      || !Array.isArray(proxy.max)
      || proxy.min.length !== 3
      || proxy.max.length !== 3
      || !proxy.min.every(Number.isFinite)
      || !proxy.max.every(Number.isFinite)
    ) {
      continue;
    }
    const half = [
      (proxy.max[0] - proxy.min[0]) / 2,
      (proxy.max[1] - proxy.min[1]) / 2,
      (proxy.max[2] - proxy.min[2]) / 2,
    ];
    radius = Math.max(radius, Math.hypot(half[0], half[1], half[2]));
    height = Math.max(height, proxy.max[1] - proxy.min[1]);
  }
  return { radius, height };
}

/**
 * Assemble one close-up record.
 *
 * The camera stands `CLOSEUP_DISTANCE_SCALE` framed radii from the TARGET, on the same `+X +Z`
 * bearing the overview uses, at a shallower elevation. `standingPoint` is supplied separately from
 * the target so the pose reads as a camera standing IN the neighbourhood looking AT the subject,
 * rather than one orbiting the subject's own head.
 */
function closeUpRecord(target, metres, farPlaneFor, framedRadius, standingPoint = null) {
  const elevation = CLOSEUP_ELEVATION_DEGREES * DEGREES_TO_RADIANS;
  const azimuth = OVERVIEW_AZIMUTH_DEGREES * DEGREES_TO_RADIANS;
  const distance = framedRadius * CLOSEUP_DISTANCE_SCALE;
  const standing = Array.isArray(standingPoint) ? standingPoint : target;
  const position = [
    standing[0] + distance * Math.cos(elevation) * Math.sin(azimuth),
    Math.max(standing[1], target[1] - framedRadius) + distance * Math.sin(elevation),
    standing[2] + distance * Math.cos(elevation) * Math.cos(azimuth),
  ];
  return {
    cameraId: CLOSEUP_CAMERA_ID,
    name: CLOSEUP_CAMERA_NAME,
    position: metres(position),
    target: metres(target),
    fovYRadians: BENCHMARK_CAMERA_FOV_Y_RADIANS,
    nearZ: roundMetric(BENCHMARK_CAMERA_NEAR_Z, CAMERA_METRES_DECIMALS),
    farZ: farPlaneFor(position),
  };
}

/**
 * Resolve every declaration of a scene to the compile unit it was described under.
 *
 * The link is recomputed, not guessed: `describeCompileRequest` and `compileLookDevRequest` both
 * derive their key through `buildCompileDescriptor`, and the RESOLVED bake knobs come from the
 * described request itself - so this cannot drift from the keys the compiler will use.
 *
 * @param {{ declaredScene: object, assets: object[], bakeResolution?: number, bakeSeed?: number }} request
 * @returns {{ described: object, declarations: object[] }}
 */
function collectWorldDeclarations({ declaredScene, assets, bakeResolution, bakeSeed }) {
  const described = describeCompileRequest({ declaredScene, assets, bakeResolution, bakeSeed });
  const unitsByKey = new Map(described.units.map((unit) => [unit.compileCacheKey, unit]));
  const assetsById = new Map(assets.map((asset) => [asset.assetId, asset]));
  const styleType = declaredScene.styleType;
  const declarations = [];
  for (const region of declaredScene.regions) {
    const entitiesById = new Map(region.geometryEntities.map((entity) => [entity.entityId, entity]));
    for (const declaration of region.materialDeclarations) {
      const entity = entitiesById.get(declaration.entityId);
      const asset = entity === undefined ? undefined : assetsById.get(entity.assetId);
      if (entity === undefined || asset === undefined) {
        // `describeCompileRequest` skips exactly these two cases: there is no unit to export.
        continue;
      }
      const vertexStreamPlan = deriveVertexStreamCompletionPlan(entity, declaration, asset);
      const descriptor = buildCompileDescriptor({
        asset,
        entity,
        declaration,
        styleType,
        vertexStreamPlan,
        bakeResolution: described.bakeResolution,
        bakeSeed: described.bakeSeed,
      });
      const compileCacheKey = contentHash(descriptor);
      const unit = unitsByKey.get(compileCacheKey);
      if (unit === undefined) {
        throw new PgpBackendError(
          `declaration "${declaration.declarationId}" resolved to a compile key the request does not describe`,
          {
            code: 'DESCRIBED_UNIT_MISSING',
            details: { declarationId: declaration.declarationId, compileCacheKey },
          },
        );
      }
      declarations.push({ region, entity, declaration, unit });
    }
  }
  return { described, declarations };
}

/**
 * Group the declarations into the master materials a project must ship.
 *
 * A master document is ONE shading identity (domain + blend + shading model + parameter schema), so
 * its key is the archetype AND the semantic surface: L0 consolidation can merge several surfaces
 * onto one archetype id, and emitting one document for both would make one of them render with the
 * other's blend mode. The required texture inputs are the UNION over the group, because the emitter
 * declares a slot (the ramp LUT) only when asked to - and an instance that binds a slot its parent
 * never declared is silently inert.
 */
function buildMasterSpecifications(declarations) {
  const surfacesByArchetype = new Map();
  for (const { declaration } of declarations) {
    const archetypeId = declaration.materialArchetypeId;
    if (!surfacesByArchetype.has(archetypeId)) {
      surfacesByArchetype.set(archetypeId, new Set());
    }
    surfacesByArchetype.get(archetypeId).add(declaration.semanticSurfaceType);
  }
  const specifications = new Map();
  for (const { declaration } of declarations) {
    const masterKey = masterMaterialKeyFor(declaration);
    let specification = specifications.get(masterKey);
    if (specification === undefined) {
      const surfaces = [...surfacesByArchetype.get(declaration.materialArchetypeId)].sort(compareText);
      specification = {
        masterKey,
        materialName:
          surfaces.length === 1
            ? declaration.materialArchetypeId
            : `${declaration.materialArchetypeId}_${toContentSlug(declaration.semanticSurfaceType)}`,
        semanticSurfaceType: declaration.semanticSurfaceType,
        requiredTextureInputTypes: new Set(),
      };
      specifications.set(masterKey, specification);
    }
    for (const textureInputType of declaration.requiredTextureInputTypes) {
      specification.requiredTextureInputTypes.add(textureInputType);
    }
  }
  return specifications;
}

/** Emit one real `.mmat.json` document per master specification. */
function emitWorldMasters(specifications, styleType) {
  const masters = new Map();
  const names = new Set();
  const contentPaths = new Set();
  const ordered = [...specifications.values()].sort((left, right) =>
    compareText(left.materialName, right.materialName),
  );
  for (const specification of ordered) {
    if (names.has(specification.materialName)) {
      throw new PgpBackendError(`two master materials are named "${specification.materialName}"`, {
        code: 'DUPLICATE_MASTER_MATERIAL_NAME',
        details: { materialName: specification.materialName },
      });
    }
    names.add(specification.materialName);
    const document = emitMahoMasterMaterial({
      materialArchetypeId: specification.materialName,
      semanticSurfaceType: specification.semanticSurfaceType,
      styleType,
      requiredTextureInputTypes: sortTextureInputTypes([...specification.requiredTextureInputTypes]),
    });
    const contentPath = `${WORLD_MASTER_MATERIAL_DIRECTORY}/${toContentSlug(
      specification.materialName,
    )}${MASTER_MATERIAL_FILE_EXTENSION}`;
    if (contentPaths.has(contentPath)) {
      throw new PgpBackendError(`two master materials would be written to "${contentPath}"`, {
        code: 'DUPLICATE_MASTER_MATERIAL_PATH',
        details: { contentPath, materialName: specification.materialName },
      });
    }
    contentPaths.add(contentPath);
    masters.set(specification.masterKey, { specification, document, contentPath });
  }
  return masters;
}

/** The published texture files of one compiled unit, in manifest order. */
function buildTextureRecords(unit) {
  const records = [];
  for (const entry of unit.textureCompilationPlan) {
    if (entry.artifactOutputType !== 'File') {
      continue;
    }
    const roleName = TEXTURE_ROLE_BY_INPUT_TYPE[entry.textureInputType];
    if (typeof roleName !== 'string') {
      throw new PgpBackendError(
        `texture input "${entry.textureInputType}" claims a file but publishes no role`,
        {
          code: 'UNPUBLISHED_TEXTURE_ROLE',
          details: { compileCacheKey: unit.compileCacheKey, textureInputType: entry.textureInputType },
        },
      );
    }
    records.push({
      textureInputType: entry.textureInputType,
      textureId: `tex_${unit.compileCacheKey.slice(0, ARTIFACT_KEY_LENGTH)}_${toContentSlug(
        entry.textureInputType,
      )}`,
      contentPath: entry.outputPath,
      pngPath: `${WORLD_CONTENT_DIRECTORY}/${entry.outputPath}`,
      srgb: SRGB_TEXTURE_INPUT_TYPES.includes(entry.textureInputType),
      isNormalMap: NORMAL_MAP_TEXTURE_INPUT_TYPES.includes(entry.textureInputType),
    });
  }
  return records;
}

/** The declared default of one master parameter, as a 4-component vector. */
function masterParameterDefault(document, name) {
  const parameter = document.Params.find((entry) => entry.Name === name);
  if (parameter === undefined || !Array.isArray(parameter.DefaultFloat4)) {
    return null;
  }
  return [...parameter.DefaultFloat4];
}

/**
 * Build the `materials[]` record and the `.mmatinst.json` document of one compiled unit.
 *
 * Every scalar / vector the record publishes is READ BACK from the instance document instead of
 * being recomputed from the declaration: `WorldAssets.cpp` pushes the manifest's `roughnessFactor`,
 * `metallicFactor` and `baseColorFactor` onto the live instance AFTER `CreateInstance`, so a
 * manifest that disagreed with its own `.mmatinst` would silently overwrite it. Deriving both from
 * one document makes that disagreement unrepresentable.
 */
function emitUnitMaterial({ unit, record, master, textureRecords, styleType, outlineNormalSlot }) {
  const semanticSurfaceType = record.declaration.semanticSurfaceType;
  const materialInstanceId = materialInstanceIdFor(unit);
  const textureGuids = Object.fromEntries(
    textureRecords.map((entry) => [entry.textureInputType, textureGuidFor(entry.contentPath)]),
  );
  const instanceDocument = emitMahoMaterialInstance({
    materialInstanceId,
    masterMaterialGuid: master.document.Guid,
    masterMaterialId: master.document.Name,
    semanticSurfaceType,
    styleType,
    materialParameters: record.declaration.materialParameters,
    textureGuids,
  });
  const contentPath = `${WORLD_MATERIAL_INSTANCE_DIRECTORY}/${toContentSlug(
    materialInstanceId,
  )}${MATERIAL_INSTANCE_FILE_EXTENSION}`;

  const scalarOverride = (name) => instanceDocument.ScalarOverrides.find((entry) => entry.Name === name);
  const vectorOverride = (name) => instanceDocument.VectorOverrides.find((entry) => entry.Name === name);
  const baseColorOverride = vectorOverride('BaseColor');
  const emissiveOverride = vectorOverride('Emissive');
  const roughnessOverride = scalarOverride('Roughness');
  const metallicOverride = scalarOverride('Metallic');
  const shading = mapSemanticSurfaceToMahoShading(semanticSurfaceType, styleType);

  const baseColorFactor = baseColorOverride
    ? [...baseColorOverride.Value]
    : masterParameterDefault(master.document, 'BaseColor') ?? [1, 1, 1, 1];
  const roughnessDefault = masterParameterDefault(master.document, 'Roughness');
  const metallicDefault = masterParameterDefault(master.document, 'Metallic');
  const emissiveDefault = masterParameterDefault(master.document, 'Emissive') ?? [0, 0, 0, 1];
  const emissiveFactor = (emissiveOverride ? emissiveOverride.Value : emissiveDefault).slice(0, 3);

  const textureIdByInputType = new Map(textureRecords.map((entry) => [entry.textureInputType, entry.textureId]));
  const material = {
    materialId: materialInstanceId,
    baseColorFactor: baseColorFactor.map((component) => roundMetric(component, 6)),
    roughnessFactor: roundMetric(
      roughnessOverride ? roughnessOverride.Value : (roughnessDefault?.[0] ?? 1),
      6,
    ),
    metallicFactor: roundMetric(metallicOverride ? metallicOverride.Value : (metallicDefault?.[0] ?? 1), 6),
    emissiveIntensity: EMISSIVE_INTENSITY_IDENTITY,
    emissiveFactor: emissiveFactor.map((component) => roundMetric(component, 6)),
    shadingModelType: shading.shadingModelType,
    blendModeType: shading.blendModeType,
    twoSided: shading.bTwoSided,
    semanticSurfaceType,
    // NEVER a tint slot: `COLOR_0` carries the baked semantic masks, and multiplying them into
    // every albedo is the exact defect `VertexTintSlot = 0xFF` exists to prevent.
    vertexTintSlot: UNBOUND_VERTEX_AUX_SLOT,
    tangentSlot: TANGENT_VERTEX_AUX_SLOT,
    outlineNormalSlot,
    albedoTextureId: textureIdByInputType.get('Albedo') ?? '',
    normalTextureId: textureIdByInputType.get('Normal') ?? '',
    ormTextureId: textureIdByInputType.get('Orm') ?? '',
    emissiveTextureId: textureIdByInputType.get('Emissive') ?? '',
    rampTextureId: textureIdByInputType.get('StylizedRamp') ?? '',
    mmatPath: master.contentPath,
    mmatinstPath: contentPath,
  };
  return { instanceDocument, contentPath, material };
}

/**
 * Export the complete native world package of one declared scene into a project directory.
 *
 * THE STATELESS CONTRACT THIS KEEPS
 *   `describeCompileRequest` answers "what would be produced, under which key" without producing
 *   it; the project (this function) checks its own `Content/` tree for every artifact a unit owns -
 *   its PNGs, its compiled mesh and that mesh's metadata sidecar - and asks `compileLookDevRequest`
 *   for the misses ONLY. Nothing in the DCC pipeline learns where the project is.
 *
 * @param {{
 *   declaredScene: object,
 *   assets: object[],
 *   payloadRootDirectory: string,
 *   projectOutDir: string,
 *   bakeResolution?: number,
 *   bakeSeed?: number,
 *   styleType?: string,
 * }} request
 * @returns {Promise<{
 *   manifestPath: string,
 *   worldName: string,
 *   meshCount: number,
 *   textureCount: number,
 *   materialCount: number,
 *   instanceCount: number,
 *   compiledUnitCount: number,
 *   cachedUnitCount: number,
 *   masterMaterialCount: number,
 *   materialInstanceCount: number,
 * }>}
 */
async function exportWorldPackage(request) {
  if (!isPlainObject(request)) {
    throw new PgpBackendError('exportMahoWorldPackage requires a request object', {
      code: 'INVALID_EXPORT_REQUEST',
    });
  }
  const { declaredScene, assets, payloadRootDirectory, projectOutDir } = request;
  assertValidSceneHierarchyIR(declaredScene, 'DeclaredMaterialScene');
  if (declaredScene.stageType !== 'DeclaredMaterialScene') {
    throw new PgpBackendError(
      `exportMahoWorldPackage requires a DeclaredMaterialScene, received "${declaredScene.stageType}"`,
      { code: 'WRONG_SCENE_STAGE', details: { stageType: declaredScene.stageType } },
    );
  }
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new PgpBackendError('exportMahoWorldPackage requires the AssetIR library in `assets`', {
      code: 'ASSET_LIBRARY_REQUIRED',
    });
  }
  for (const asset of assets) {
    assertValidAssetIR(asset, `AssetIR ${asset?.assetId ?? '<unknown>'}`);
  }
  if (typeof payloadRootDirectory !== 'string' || payloadRootDirectory.length === 0) {
    throw new PgpBackendError(
      'exportMahoWorldPackage requires payloadRootDirectory so the source meshes can be resolved',
      { code: 'PAYLOAD_ROOT_REQUIRED' },
    );
  }
  if (typeof projectOutDir !== 'string' || projectOutDir.length === 0) {
    throw new PgpBackendError('exportMahoWorldPackage requires projectOutDir', {
      code: 'PROJECT_OUT_DIR_REQUIRED',
    });
  }
  const styleType = request.styleType === undefined || request.styleType === null
    ? declaredScene.styleType
    : request.styleType;
  if (!STYLE_TYPES.includes(styleType)) {
    throw new PgpBackendError(`styleType must be one of ${STYLE_TYPES.join(' / ')}`, {
      code: 'INVALID_STYLE_TYPE',
      details: { styleType },
    });
  }
  if (styleType !== declaredScene.styleType) {
    // The style is not a render-time filter: it decided WHICH vertex streams and texture roles the
    // scene compiled. Restyling at export would publish materials whose compiled meshes cannot feed
    // them (a toon master over a mesh that was never given an outline normal), so the declared
    // scene wins and a caller that wants another style re-runs Stage 1..3B.
    throw new PgpBackendError(
      `the declared scene is "${declaredScene.styleType}", so it cannot be exported as "${styleType}"`,
      {
        code: 'STYLE_NOT_DECLARED',
        details: { declaredStyleType: declaredScene.styleType, requestedStyleType: styleType },
      },
    );
  }

  const resolvedProjectOutDir = path.resolve(projectOutDir);
  const resolvedPayloadRootDirectory = path.resolve(payloadRootDirectory);
  const contentRoot = projectAbsolutePath(resolvedProjectOutDir, WORLD_CONTENT_DIRECTORY);

  const { described, declarations } = collectWorldDeclarations({
    declaredScene,
    assets,
    bakeResolution: request.bakeResolution,
    bakeSeed: request.bakeSeed,
  });

  // ── The project-side cache ──────────────────────────────────────────────────────────────────
  //
  // A unit is held only when EVERY byte it owns is already on disk. The mesh and its metadata
  // sidecar join `artifactPaths` because they are artifacts of the same unit: a tree with the PNGs
  // but no compiled mesh is a miss, not a hit.
  const cachePartition = partitionByCache(
    {
      ...described,
      units: described.units.map((unit) => ({
        ...unit,
        artifactPaths: uniqueSorted([
          ...unit.artifactPaths,
          meshArtifactPathFor(unit),
          meshMetadataPathFor(unit),
        ]),
      })),
    },
    (artifactPath) => existsSync(projectAbsolutePath(contentRoot, artifactPath)),
  );

  const compiled = await compileLookDevRequest({
    declaredScene,
    assets,
    payloadRootDirectory: resolvedPayloadRootDirectory,
    missKeys: cachePartition.missingKeys,
    bakeResolution: described.bakeResolution,
    bakeSeed: described.bakeSeed,
  });

  // ── Write what the compile returned, and nothing else ──────────────────────────────────────
  for (const unit of compiled.units) {
    if (unit.statusType !== 'Compiled') {
      continue;
    }
    for (const artifact of unit.artifacts) {
      await writeProjectFile(contentRoot, artifact.artifactPath, artifact.bytes);
    }
    await writeProjectFile(contentRoot, unit.meshArtifact.artifactPath, unit.meshArtifact.bytes);
    await writeProjectFile(
      contentRoot,
      meshMetadataPathFor(unit),
      canonicalJsonFile({
        schemaType: MESH_METADATA_SCHEMA,
        schemaVersion: 1,
        compileCacheKey: unit.compileCacheKey,
        assetId: unit.assetId,
        meshPath: unit.meshArtifact.artifactPath,
        collisionProxies: unit.collisionProxies,
        vertexSlotBindings: unit.vertexSlotBindings,
      }),
    );
  }

  // ── Resolve the mesh-side facts for EVERY unit, warm or cold ────────────────────────────────
  const meshMetadataByKey = new Map();
  for (const unit of described.units) {
    const metadataPath = meshMetadataPathFor(unit);
    let text;
    try {
      text = await readFile(projectAbsolutePath(contentRoot, metadataPath), 'utf8');
    } catch (error) {
      throw new PgpBackendError(
        `compiled mesh metadata "${WORLD_CONTENT_DIRECTORY}/${metadataPath}" is missing: ${error.code ?? error.message}`,
        { code: 'MESH_METADATA_MISSING', details: { compileCacheKey: unit.compileCacheKey } },
      );
    }
    let metadata;
    try {
      metadata = JSON.parse(text);
    } catch (error) {
      throw new PgpBackendError(
        `compiled mesh metadata "${WORLD_CONTENT_DIRECTORY}/${metadataPath}" is not valid JSON: ${error.message}`,
        { code: 'MESH_METADATA_INVALID', details: { compileCacheKey: unit.compileCacheKey } },
      );
    }
    if (!Array.isArray(metadata.collisionProxies) || !Array.isArray(metadata.vertexSlotBindings)) {
      throw new PgpBackendError(
        `compiled mesh metadata "${WORLD_CONTENT_DIRECTORY}/${metadataPath}" is not a mesh metadata document`,
        { code: 'MESH_METADATA_INVALID', details: { compileCacheKey: unit.compileCacheKey } },
      );
    }
    meshMetadataByKey.set(unit.compileCacheKey, metadata);
  }

  // ── Material documents ──────────────────────────────────────────────────────────────────────
  const masterSpecifications = buildMasterSpecifications(declarations);
  const masters = emitWorldMasters(masterSpecifications, styleType);
  for (const master of masters.values()) {
    await writeProjectFile(
      resolvedProjectOutDir,
      master.contentPath,
      canonicalJsonFile(master.document),
    );
  }

  const representativeByUnitKey = new Map();
  for (const record of declarations) {
    if (!representativeByUnitKey.has(record.unit.compileCacheKey)) {
      representativeByUnitKey.set(record.unit.compileCacheKey, record);
    }
  }

  const unitEntries = new Map();
  const textures = [];
  const meshes = [];
  const materials = [];
  for (const unit of described.units) {
    const record = representativeByUnitKey.get(unit.compileCacheKey);
    if (record === undefined) {
      throw new PgpBackendError(`compile unit "${unit.compileCacheKey}" has no declaration to bind`, {
        code: 'UNIT_WITHOUT_DECLARATION',
        details: { compileCacheKey: unit.compileCacheKey },
      });
    }
    const master = masters.get(masterMaterialKeyFor(record.declaration));
    if (master === undefined) {
      throw new PgpBackendError(`compile unit "${unit.compileCacheKey}" has no master material`, {
        code: 'UNIT_WITHOUT_MASTER',
        details: { compileCacheKey: unit.compileCacheKey },
      });
    }
    const metadata = meshMetadataByKey.get(unit.compileCacheKey);
    const outlineBinding = metadata.vertexSlotBindings.find(
      (binding) => binding.roleType === OUTLINE_NORMAL_ROLE_TYPE,
    );
    const textureRecords = buildTextureRecords(unit);
    const { instanceDocument, contentPath, material } = emitUnitMaterial({
      unit,
      record,
      master,
      textureRecords,
      styleType,
      outlineNormalSlot: outlineBinding === undefined ? UNBOUND_VERTEX_AUX_SLOT : outlineBinding.slotIndex,
    });
    await writeProjectFile(
      resolvedProjectOutDir,
      contentPath,
      canonicalJsonFile(instanceDocument),
    );

    const mesh = {
      meshId: `mesh_${toContentSlug(unit.assetId)}_${unit.compileCacheKey.slice(0, ARTIFACT_KEY_LENGTH)}`,
      glbPath: `${WORLD_CONTENT_DIRECTORY}/${meshArtifactPathFor(unit)}`,
      collisionProxies: metadata.collisionProxies,
      vertexSlotBindings: metadata.vertexSlotBindings,
      isBackdrop: false,
    };
    unitEntries.set(unit.compileCacheKey, { unit, material, mesh });
    meshes.push(mesh);
    materials.push(material);
    for (const texture of textureRecords) {
      textures.push({
        textureId: texture.textureId,
        pngPath: texture.pngPath,
        srgb: texture.srgb,
        isNormalMap: texture.isNormalMap,
      });
    }
  }

  // ── Instances: one placement per scene entity, posed in the units the engine reads ──────────
  const primaryByEntity = new Map();
  for (const record of declarations) {
    const entityId = record.entity.entityId;
    const existing = primaryByEntity.get(entityId);
    if (existing === undefined || record.declaration.slotIndex < existing.declaration.slotIndex) {
      primaryByEntity.set(entityId, record);
    }
  }
  const instances = [];
  const instanceIds = new Set();
  const orderedEntities = [...primaryByEntity.values()].sort((left, right) =>
    compareText(left.entity.entityId, right.entity.entityId),
  );
  for (const record of orderedEntities) {
    const entry = unitEntries.get(record.unit.compileCacheKey);
    if (entry === undefined) {
      throw new PgpBackendError(`entity "${record.entity.entityId}" has no exported material`, {
        code: 'ENTITY_WITHOUT_MATERIAL',
        details: { entityId: record.entity.entityId },
      });
    }
    let instanceId = `inst_${toContentSlug(record.entity.entityId)}`;
    if (instanceIds.has(instanceId)) {
      let suffix = 2;
      while (instanceIds.has(`${instanceId}_${suffix}`)) {
        suffix += 1;
      }
      instanceId = `${instanceId}_${suffix}`;
    }
    instanceIds.add(instanceId);
    const transform = record.entity.transform;
    instances.push({
      instanceId,
      meshId: entry.mesh.meshId,
      position: transform.translateMeters.map((component) => roundMetric(component, 6)),
      // `ManifestParser.cpp` honours `rotationEuler` verbatim AS RADIANS, while Studio authors
      // `rotateDegrees`: converting here is the difference between a rotated building and one that
      // is 75 radians (i.e. ~12 full turns) away from where the author put it.
      rotationEuler: transform.rotateDegrees.map((degrees) =>
        roundMetric(degrees * DEGREES_TO_RADIANS, 6),
      ),
      scale: transform.scaleMeters.map((component) => roundMetric(component, 6)),
      // Our compiled GLB publishes ONE material slot per file, so an instance binds exactly one
      // material: listing a slot the file does not have would only exercise the engine's
      // "fall back to the primary material" path.
      materialIds: [entry.material.materialId],
      castShadow: true,
    });
  }

  // ── World-level records ─────────────────────────────────────────────────────────────────────
  const worldBounds = buildWorldBounds(declaredScene);
  for (const instance of instances) {
    for (let axis = 0; axis < 3; axis += 1) {
      worldBounds.min[axis] = Math.min(worldBounds.min[axis], instance.position[axis]);
      worldBounds.max[axis] = Math.max(worldBounds.max[axis], instance.position[axis]);
    }
  }
  const lights = buildWorldLights(declaredScene, worldBounds);
  const playerStarts = buildWorldPlayerStarts(
    declaredScene,
    instances.map((instance) => instance.position),
    worldBounds,
  );
  // The review poses are derived from the FINAL box and the FINAL start, after every instance has
  // widened the box: a camera framed against the pre-instance box would cut off the outer geometry.
  //
  // The close-up pose additionally needs each instance's PHYSICAL SIZE, not just its position: a
  // scatter can put twenty 0.2 m billboards closer together than eight 9 m buildings, and a cluster
  // scored by count alone then frames a constellation of specks. The radius here is the
  // bounding-sphere radius of the mesh's own collision proxies, so "big" means big on screen.
  const meshExtentById = new Map(
    meshes.map((mesh) => [mesh.meshId, boundingSphereRadiusOfProxies(mesh.collisionProxies)]),
  );
  const benchmarkCameras = buildWorldBenchmarkCameras(
    worldBounds,
    playerStarts,
    instances.map((instance) => {
      const extent = meshExtentById.get(instance.meshId) ?? { radius: 0, height: 0 };
      return {
        position: instance.position,
        radiusMeters: extent.radius,
        heightMeters: extent.height,
      };
    }),
  );

  const worldName = toWorldName(declaredScene.sceneId);
  const manifestPath = `${WORLD_MANIFEST_DIRECTORY}/${worldName}/${WORLD_MANIFEST_FILE_NAME}`;
  const manifest = {
    // The engine's own vocabulary, written exactly as `ManifestParser.cpp` reads it.
    sourceEngine: WORLD_SOURCE_ENGINE,
    worldName,
    worldBoundsMin: worldBounds.min.map((component) => roundMetric(component, 4)),
    worldBoundsMax: worldBounds.max.map((component) => roundMetric(component, 4)),
    meshes: meshes.slice().sort((left, right) => compareText(left.meshId, right.meshId)),
    textures: textures.slice().sort((left, right) => compareText(left.textureId, right.textureId)),
    materials: materials.slice().sort((left, right) => compareText(left.materialId, right.materialId)),
    instances,
    lights,
    playerStarts,
    benchmarkCameras,
  };
  assertNoMachinePath(manifest, 'Maho world scene manifest');
  await writeProjectFile(resolvedProjectOutDir, manifestPath, canonicalJsonFile(manifest));

  return {
    manifestPath,
    worldName,
    meshCount: manifest.meshes.length,
    textureCount: manifest.textures.length,
    materialCount: manifest.materials.length,
    instanceCount: manifest.instances.length,
    compiledUnitCount: compiled.compiledUnitCount,
    cachedUnitCount: cachePartition.heldKeys.length,
    masterMaterialCount: masters.size,
    materialInstanceCount: manifest.materials.length,
  };
}

/**
 * PascalCase world name from a scene id (`scene_demo_world` -> `SceneDemoWorld`).
 *
 * It is a directory name under `Content/Worlds`, so it must be a plain identifier on every
 * platform: the slug is the sanitised form, and the capitalisation only makes it readable.
 */
function toWorldName(sceneId) {
  const slug = toContentSlug(sceneId);
  if (slug.length === 0) {
    throw new PgpBackendError('a world package needs a scene id that names a world', {
      code: 'INVALID_WORLD_NAME',
      details: { sceneId },
    });
  }
  return slug
    .split('_')
    .map((segment) => `${segment.slice(0, 1).toUpperCase()}${segment.slice(1)}`)
    .join('');
}

export const MAHO_ENGINE_BACKEND_ID = BACKEND_ID;
export const MAHO_ENGINE_BUNDLE_SCHEMA = BUNDLE_SCHEMA;