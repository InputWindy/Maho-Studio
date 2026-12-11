/**
 * The `UE2Maho Intermediate Bundle v1` schema validator.
 *
 * It is deliberately hand-written (no schema library, no third-party dependency) and it reports the
 * exact dotted field path plus a stable machine code for every problem, so a failing UE export can be
 * fixed without guessing. It also enforces the two project red lines that a data file could otherwise
 * smuggle in: the retired classification token (every classification field ends in `Type`) and no
 * host-absolute disk path (drive letter / UNC / user-profile path) in any asset-path field.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The retired four-letter classification token, assembled from character codes so the forbidden
 * word never appears in the source while the guard still rejects it in data.
 */
const FORBIDDEN_CLASSIFICATION_TOKEN = String.fromCharCode(0x4b, 0x69, 0x6e, 0x64);

/** Matches a key that carries the retired token (`token`, `_token`, `token_`, `tokenType`). */
const FORBIDDEN_CLASSIFICATION_PATTERN = new RegExp(
  `(^|_)${FORBIDDEN_CLASSIFICATION_TOKEN}($|_)|${FORBIDDEN_CLASSIFICATION_TOKEN}Type$`,
  'i',
);

/** Error code reported when a Bundle carries the retired classification token. */
export const FORBIDDEN_CLASSIFICATION_CODE = 'VOCABULARY_FORBIDDEN_CLASSIFICATION';

/** Bundle schema version this validator accepts. */
export const BUNDLE_SCHEMA_VERSION = 1;

/** The only accepted licence pools. */
export const LICENSE_POOL_TYPE_VALUES = Object.freeze(['LocalBenchmarkOnly', 'CommercialSafe']);

/** The only accepted source unit / coordinate-system declarations. */
export const SOURCE_UNIT_TYPE_VALUES = Object.freeze(['Centimeter']);
export const COORD_SYSTEM_TYPE_VALUES = Object.freeze(['UE_LeftHanded_ZUp']);

/** The only accepted normal-map conventions. */
export const NORMAL_CONVENTION_TYPE_VALUES = Object.freeze(['DirectX', 'OpenGL']);

/** The only accepted mesh axis conventions (see `glb_converter.mjs`). */
export const MESH_AXIS_CONVENTION_TYPE_VALUES = Object.freeze([
  'UE_ZUp_LeftHanded',
  'UE_GLTF_SwapYZ',
  'GLTF_YUp_RightHanded',
]);

/** The only accepted material strategy tags. */
export const MATERIAL_STRATEGY_TYPE_VALUES = Object.freeze(['SlotMap', 'BakedFallback', 'IrTranspile']);

const LIGHT_TYPE_VALUES = Object.freeze(['Directional', 'Point', 'Spot', 'Rect', 'Sky']);

/** The frozen `EComponentMobility` vocabulary carried by actors, lights and skeletal meshes. */
export const MOBILITY_TYPE_VALUES = Object.freeze(['Static', 'Stationary', 'Movable']);

/**
 * Which UE asset class a `meshes/index.json` entry came from.
 *
 * Additive: a Bundle written before skeletal export carried no `meshType` at all, so an absent field
 * is `StaticMesh` — the only thing the exporter could produce at the time.
 */
export const MESH_TYPE_VALUES = Object.freeze(['StaticMesh', 'SkeletalMesh']);

/** Reflection-capture component flavours the exporter recognises. */
export const REFLECTION_CAPTURE_TYPE_VALUES = Object.freeze(['Sphere', 'Box']);

/** Particle-system flavours the exporter recognises. */
export const EMITTER_SYSTEM_TYPE_VALUES = Object.freeze(['Cascade', 'Niagara']);

/** The light units a `ULightComponent` may author (`ELightUnits`). */
export const LIGHT_INTENSITY_UNIT_VALUES = Object.freeze(['Lux', 'Lumens', 'Candelas', 'Unitless', 'EV']);

/**
 * Numeric `world.lights[]` fields added by the export-completeness upgrade.
 *
 * Every one is `ULightComponent` state that the previous exporter silently dropped, which is why a
 * converted level could not reproduce a single authored soft-shadow / bounced-light value.
 */
const LIGHT_NUMERIC_FIELDS = Object.freeze([
  'sourceRadius',
  'sourceLength',
  'lightFalloffExponent',
  'indirectLightingIntensity',
  'volumetricScatteringIntensity',
  'specularScale',
  'diffuseScale',
]);

/** Numeric `world.worldFx.postProcess` fields (a full `FPostProcessSettings` surface). */
const POST_PROCESS_NUMERIC_FIELDS = Object.freeze([
  'filmSlope',
  'filmToe',
  'filmShoulder',
  'filmBlackClip',
  'filmWhiteClip',
  'whiteTemp',
  'whiteTint',
  'vignetteIntensity',
  'ambientOcclusionIntensity',
  'ambientOcclusionRadius',
  'ambientOcclusionPower',
  'ambientOcclusionBias',
  'bloomIntensity',
  'bloomThreshold',
  'exposureCompensation',
]);

/** Optional 4-vector `world.worldFx.postProcess` colour-grading fields. */
const POST_PROCESS_VECTOR_FIELDS = Object.freeze([
  'colorSaturation',
  'colorContrast',
  'colorGamma',
  'colorGain',
  'colorOffset',
]);

/** Numeric `world.worldFx.skyLight` fields. */
const SKY_LIGHT_NUMERIC_FIELDS = Object.freeze([
  'intensityScale',
  'skyDistanceThreshold',
  'indirectLightingIntensity',
  'volumetricScatteringIntensity',
]);

const HOST_PATH_PATTERN = /(^[A-Za-z]:[\\/])|(^\\\\[^\\]+\\[^\\]+)|(\/(Users|home)\/[^/]+\/)/;

/** Errors carry a stable code plus the precise dotted path. */
export class BundleValidationError extends Error {
  /**
   * @param {string} path
   * @param {string} code
   * @param {string} message
   */
  constructor(path, code, message) {
    super(`${path}: ${message}`);
    this.name = 'BundleValidationError';
    this.path = path;
    this.code = code;
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFiniteNumberArray(value, length = null) {
  if (!Array.isArray(value)) {
    return false;
  }
  if (length !== null && value.length !== length) {
    return false;
  }
  return value.every((entry) => typeof entry === 'number' && Number.isFinite(entry));
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isGuid32(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function collectForbiddenClassificationKeys(value, path, sink) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectForbiddenClassificationKeys(entry, `${path}[${index}]`, sink));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_CLASSIFICATION_PATTERN.test(key)) {
        sink.push({ path: `${path}.${key}`, token: key });
      }
      collectForbiddenClassificationKeys(entry, `${path}.${key}`, sink);
    }
  }
}

function collectHostPaths(value, path, sink) {
  if (typeof value === 'string') {
    if (HOST_PATH_PATTERN.test(value)) {
      sink.push({ path, value });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectHostPaths(entry, `${path}[${index}]`, sink));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      collectHostPaths(entry, `${path}.${key}`, sink);
    }
  }
}

/**
 * Validate the bundle manifest document.
 *
 * @param {object} manifest
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateManifest(manifest, fail) {
  if (!isPlainObject(manifest)) {
    fail('bundle_manifest', 'SCHEMA_TYPE', 'must be a JSON object');
    return;
  }
  if (manifest.version !== BUNDLE_SCHEMA_VERSION) {
    fail('bundle_manifest.version', 'SCHEMA_VALUE', `must be ${BUNDLE_SCHEMA_VERSION}`);
  }
  if (typeof manifest.sourceEngine !== 'string' || !/^UE5\.\d+$/.test(manifest.sourceEngine)) {
    fail('bundle_manifest.sourceEngine', 'SCHEMA_VALUE', 'must look like "UE5.6"');
  }
  if (!isNonEmptyString(manifest.projectName)) {
    fail('bundle_manifest.projectName', 'SCHEMA_REQUIRED', 'must be a non-empty string');
  }
  if (!isNonEmptyString(manifest.mapName)) {
    fail('bundle_manifest.mapName', 'SCHEMA_REQUIRED', 'must be a non-empty string');
  }
  if (!LICENSE_POOL_TYPE_VALUES.includes(manifest.licensePoolType)) {
    fail('bundle_manifest.licensePoolType', 'SCHEMA_ENUM', `must be one of ${LICENSE_POOL_TYPE_VALUES.join(', ')}`);
  }
  if (!SOURCE_UNIT_TYPE_VALUES.includes(manifest.unitType)) {
    fail('bundle_manifest.unitType', 'SCHEMA_ENUM', 'must be "Centimeter"');
  }
  if (!COORD_SYSTEM_TYPE_VALUES.includes(manifest.coordSystemType)) {
    fail('bundle_manifest.coordSystemType', 'SCHEMA_ENUM', 'must be "UE_LeftHanded_ZUp"');
  }
}

function validateTransform(transform, path, fail) {
  if (!isPlainObject(transform)) {
    fail(path, 'SCHEMA_REQUIRED', 'must be a transform object');
    return;
  }
  if (!isFiniteNumberArray(transform.location, 3)) {
    fail(`${path}.location`, 'SCHEMA_TYPE', 'must be three finite numbers');
  }
  if (!isFiniteNumberArray(transform.rotation, 3)) {
    fail(`${path}.rotation`, 'SCHEMA_TYPE', 'must be three finite numbers (pitch, yaw, roll in degrees)');
  }
  if (!isFiniteNumberArray(transform.scale, 3)) {
    fail(`${path}.scale`, 'SCHEMA_TYPE', 'must be three finite numbers');
  }
  if (transform.quaternion !== undefined && transform.quaternion !== null) {
    if (!isFiniteNumberArray(transform.quaternion, 4)) {
      fail(`${path}.quaternion`, 'SCHEMA_TYPE', 'must be four finite numbers');
    }
  }
}

function validateInstance(instance, path, fail) {
  if (!isPlainObject(instance)) {
    fail(path, 'SCHEMA_TYPE', 'must be an instance object');
    return;
  }
  validateTransform(instance, path, fail);
}

function validateWorld(world, fail) {
  if (!isPlainObject(world)) {
    fail('world', 'SCHEMA_TYPE', 'must be a JSON object');
    return;
  }
  if (world.version !== BUNDLE_SCHEMA_VERSION) {
    fail('world.version', 'SCHEMA_VALUE', `must be ${BUNDLE_SCHEMA_VERSION}`);
  }
  if (!isNonEmptyString(world.worldName)) {
    fail('world.worldName', 'SCHEMA_REQUIRED', 'must be a non-empty string');
  }
  for (const key of ['actors', 'hismClusters', 'foliageClusters', 'dataLayers', 'lights', 'bookmarkCameras']) {
    if (world[key] !== undefined && !Array.isArray(world[key])) {
      fail(`world.${key}`, 'SCHEMA_TYPE', 'must be an array');
    }
  }
  // Additive v1 collections: absent in an older Bundle, but when present each must be an array of
  // well-formed records. This is what lets `audit_export_completeness.mjs` trust them.
  for (const key of ['decals', 'skeletalMeshes', 'reflectionCaptures', 'emitters', 'audioSources']) {
    if (world[key] !== undefined && !Array.isArray(world[key])) {
      fail(`world.${key}`, 'SCHEMA_TYPE', 'must be an array');
    }
  }
  if (world.waterBodies !== undefined && !Array.isArray(world.waterBodies)) {
    fail('world.waterBodies', 'SCHEMA_TYPE', 'must be an array');
  }
  if (world.worldFx !== undefined && world.worldFx !== null && !isPlainObject(world.worldFx)) {
    fail('world.worldFx', 'SCHEMA_TYPE', 'must be an object');
  }

  (world.actors ?? []).forEach((actor, index) => {
    const path = `world.actors[${index}]`;
    if (!isPlainObject(actor)) {
      fail(path, 'SCHEMA_TYPE', 'must be an actor object');
      return;
    }
    if (!isNonEmptyString(actor.actorName)) {
      fail(`${path}.actorName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (!isNonEmptyString(actor.actorClassType)) {
      fail(`${path}.actorClassType`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (actor.actorGuid !== undefined && !isGuid32(actor.actorGuid)) {
      fail(`${path}.actorGuid`, 'SCHEMA_FORMAT', 'must be 32 lowercase hex characters');
    }
    validateTransform(actor.transform, `${path}.transform`, fail);
    for (const key of ['dataLayers', 'materialIds', 'tags']) {
      if (actor[key] !== undefined && !Array.isArray(actor[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be an array');
      }
    }
    if (actor.meshId !== undefined && typeof actor.meshId !== 'string') {
      fail(`${path}.meshId`, 'SCHEMA_TYPE', 'must be a string');
    }
    if (actor.bounds !== undefined) {
      if (!isPlainObject(actor.bounds)) {
        fail(`${path}.bounds`, 'SCHEMA_TYPE', 'must be an object');
      } else if (actor.bounds.boxExtent !== undefined && !isFiniteNumberArray(actor.bounds.boxExtent, 3)) {
        fail(`${path}.bounds.boxExtent`, 'SCHEMA_TYPE', 'must be three finite numbers');
      }
    }
    if (actor.componentName !== undefined && typeof actor.componentName !== 'string') {
      fail(`${path}.componentName`, 'SCHEMA_TYPE', 'must be a string');
    }
    // The mobility vocabulary is frozen: UE spells the enum differently per build
    // (`Static`, `STATIC`, `ComponentMobility.STATIC`), so the exporter normalises it and the contract
    // rejects anything that is not the canonical spelling.
    if (actor.mobilityType !== undefined && !MOBILITY_TYPE_VALUES.includes(actor.mobilityType)) {
      fail(`${path}.mobilityType`, 'SCHEMA_ENUM', `must be one of ${MOBILITY_TYPE_VALUES.join(', ')}`);
    }
    // `isMirrored` is the explicit det(scale) < 0 flag. It must agree with the transform it describes:
    // a record that claims to be mirrored while carrying only positive scale (or the reverse) would
    // make every downstream mirror audit worthless.
    if (actor.isMirrored !== undefined) {
      if (typeof actor.isMirrored !== 'boolean') {
        fail(`${path}.isMirrored`, 'SCHEMA_TYPE', 'must be a boolean');
      } else {
        const scale = actor.transform?.scale;
        if (isFiniteNumberArray(scale, 3)) {
          const determinant = scale[0] * scale[1] * scale[2];
          if (actor.isMirrored !== determinant < 0) {
            fail(
              `${path}.isMirrored`,
              'SCHEMA_VALUE',
              `disagrees with det(transform.scale)=${determinant}: mirrored must be ${determinant < 0}`,
            );
          }
        }
      }
    }
  });

  for (const collectionName of ['hismClusters', 'foliageClusters']) {
    (world[collectionName] ?? []).forEach((cluster, index) => {
      const path = `world.${collectionName}[${index}]`;
      if (!isPlainObject(cluster)) {
        fail(path, 'SCHEMA_TYPE', 'must be a cluster object');
        return;
      }
      if (!isNonEmptyString(cluster.clusterId)) {
        fail(`${path}.clusterId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      }
      if (!isNonEmptyString(cluster.meshId)) {
        fail(`${path}.meshId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      }
      if (!Array.isArray(cluster.instances)) {
        fail(`${path}.instances`, 'SCHEMA_REQUIRED', 'must be an array');
      } else {
        cluster.instances.forEach((instance, instanceIndex) =>
          validateInstance(instance, `${path}.instances[${instanceIndex}]`, fail),
        );
      }
    });
  }

  (world.dataLayers ?? []).forEach((layer, index) => {
    const path = `world.dataLayers[${index}]`;
    if (!isPlainObject(layer)) {
      fail(path, 'SCHEMA_TYPE', 'must be a data-layer object');
      return;
    }
    if (!isNonEmptyString(layer.layerName)) {
      fail(`${path}.layerName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (layer.usageType !== undefined && !['Runtime', 'Editor', 'Unknown'].includes(layer.usageType)) {
      fail(`${path}.usageType`, 'SCHEMA_ENUM', 'must be Runtime, Editor or Unknown');
    }
    if (layer.initialStateType !== undefined && !['Activated', 'Unloaded'].includes(layer.initialStateType)) {
      fail(`${path}.initialStateType`, 'SCHEMA_ENUM', 'must be Activated or Unloaded');
    }
    if (layer.parentLayerName !== undefined && typeof layer.parentLayerName !== 'string') {
      fail(`${path}.parentLayerName`, 'SCHEMA_TYPE', 'must be a string');
    }
  });

  (world.lights ?? []).forEach((light, index) => {
    const path = `world.lights[${index}]`;
    if (!isPlainObject(light)) {
      fail(path, 'SCHEMA_TYPE', 'must be a light object');
      return;
    }
    if (!LIGHT_TYPE_VALUES.includes(light.lightType)) {
      fail(`${path}.lightType`, 'SCHEMA_ENUM', `must be one of ${LIGHT_TYPE_VALUES.join(', ')}`);
    }
    validateTransform(light.transform, `${path}.transform`, fail);
    if (light.color !== undefined && !isFiniteNumberArray(light.color, 3)) {
      fail(`${path}.color`, 'SCHEMA_TYPE', 'must be three finite numbers');
    }
    if (light.intensity !== undefined && !Number.isFinite(light.intensity)) {
      fail(`${path}.intensity`, 'SCHEMA_TYPE', 'must be a finite number');
    }
    // F4: the AUTHORED `ELightUnits` wins. A Bundle that labels every point light "Lumens" because it
    // never read `intensity_units` is exactly the defect this contract forbids.
    if (light.intensityUnit !== undefined && !LIGHT_INTENSITY_UNIT_VALUES.includes(light.intensityUnit)) {
      fail(
        `${path}.intensityUnit`,
        'SCHEMA_ENUM',
        `must be one of ${LIGHT_INTENSITY_UNIT_VALUES.join(', ')}`,
      );
    }
    for (const key of LIGHT_NUMERIC_FIELDS) {
      if (light[key] !== undefined && !Number.isFinite(light[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
    for (const key of ['useInverseSquaredFalloff', 'affectsWorld']) {
      if (light[key] !== undefined && typeof light[key] !== 'boolean') {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a boolean');
      }
    }
    if (light.mobilityType !== undefined && !MOBILITY_TYPE_VALUES.includes(light.mobilityType)) {
      fail(`${path}.mobilityType`, 'SCHEMA_ENUM', `must be one of ${MOBILITY_TYPE_VALUES.join(', ')}`);
    }
  });

  (world.bookmarkCameras ?? []).forEach((camera, index) => {
    const path = `world.bookmarkCameras[${index}]`;
    if (!isPlainObject(camera)) {
      fail(path, 'SCHEMA_TYPE', 'must be a camera object');
      return;
    }
    if (!isNonEmptyString(camera.cameraId)) {
      fail(`${path}.cameraId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    validateTransform(camera.transform, `${path}.transform`, fail);
    if (camera.fieldOfViewDegrees !== undefined) {
      if (
        typeof camera.fieldOfViewDegrees !== 'number' ||
        !Number.isFinite(camera.fieldOfViewDegrees) ||
        camera.fieldOfViewDegrees <= 0 ||
        camera.fieldOfViewDegrees >= 180
      ) {
        fail(`${path}.fieldOfViewDegrees`, 'SCHEMA_RANGE', 'must be inside (0, 180)');
      }
    }
  });

  (world.waterBodies ?? []).forEach((body, index) => {
    const path = `world.waterBodies[${index}]`;
    if (!isPlainObject(body)) {
      fail(path, 'SCHEMA_TYPE', 'must be a water-body object');
      return;
    }
    if (!isNonEmptyString(body.waterBodyId)) {
      fail(`${path}.waterBodyId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (body.waterBodyType !== undefined && !['Ocean', 'Lake', 'River', 'Custom'].includes(body.waterBodyType)) {
      fail(`${path}.waterBodyType`, 'SCHEMA_ENUM', 'must be Ocean, Lake, River or Custom');
    }
  });

  validateDecals(world.decals, fail);
  validateSkeletalMeshes(world.skeletalMeshes, fail);
  validateReflectionCaptures(world.reflectionCaptures, fail);
  validateEmitters(world.emitters, fail);
  validateAudioSources(world.audioSources, fail);
  validateWorldFxBlocks(world.worldFx, fail);

  const landscape = world.landscape;
  if (landscape !== undefined && landscape !== null) {
    if (!isPlainObject(landscape)) {
      fail('world.landscape', 'SCHEMA_TYPE', 'must be an object or null');
    } else {
      if (!isNonEmptyString(landscape.heightmapFile)) {
        fail('world.landscape.heightmapFile', 'SCHEMA_REQUIRED', 'must point at the emitted heightmap');
      }
      const resolution = landscape.heightmapResolution;
      if (
        !isPlainObject(resolution) ||
        !Number.isInteger(resolution.width) ||
        !Number.isInteger(resolution.height) ||
        resolution.width <= 0 ||
        resolution.height <= 0
      ) {
        fail('world.landscape.heightmapResolution', 'SCHEMA_REQUIRED', 'must carry positive integer width/height');
      }
    }
  }

  // `playerStarts` is additive: a Bundle written before it existed is still valid, but when the key
  // is present every record must carry the id, the name and a full transform.
  if (world.playerStarts !== undefined) {
    if (!Array.isArray(world.playerStarts)) {
      fail('world.playerStarts', 'SCHEMA_TYPE', 'must be an array');
    } else {
      world.playerStarts.forEach((start, index) => {
        const path = `world.playerStarts[${index}]`;
        if (!isPlainObject(start)) {
          fail(path, 'SCHEMA_TYPE', 'must be a player-start object');
          return;
        }
        if (!isNonEmptyString(start.playerStartId)) {
          fail(`${path}.playerStartId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
        }
        if (!isNonEmptyString(start.playerStartName)) {
          fail(`${path}.playerStartName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
        }
        validateTransform(start.transform, `${path}.transform`, fail);
      });
    }
  }

  const worldFx = world.worldFx ?? {};
  if (isPlainObject(worldFx)) {
    for (const blockName of ['atmosphere', 'volumetricCloud', 'heightFog', 'postProcess', 'skyLight']) {
      const block = worldFx[blockName];
      if (block !== undefined && block !== null && !isPlainObject(block)) {
        fail(`world.worldFx.${blockName}`, 'SCHEMA_TYPE', 'must be an object or null');
      }
    }
  }
}

/**
 * Validate an optional `world.decals[]` collection.
 *
 * @param {unknown} decals
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateDecals(decals, fail) {
  if (decals === undefined || decals === null) {
    return;
  }
  const seen = new Set();
  decals.forEach((decal, index) => {
    const path = `world.decals[${index}]`;
    if (!isPlainObject(decal)) {
      fail(path, 'SCHEMA_TYPE', 'must be a decal object');
      return;
    }
    if (!isNonEmptyString(decal.decalId)) {
      fail(`${path}.decalId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (seen.has(decal.decalId)) {
      fail(`${path}.decalId`, 'SCHEMA_UNIQUE', `duplicate decal id "${decal.decalId}"`);
    } else {
      seen.add(decal.decalId);
    }
    if (!isNonEmptyString(decal.decalName)) {
      fail(`${path}.decalName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    validateTransform(decal.transform, `${path}.transform`, fail);
    if (decal.decalSize !== undefined && !isFiniteNumberArray(decal.decalSize, 3)) {
      fail(`${path}.decalSize`, 'SCHEMA_TYPE', 'must be three finite numbers (UE half extent, cm)');
    }
    for (const key of ['sortOrder', 'fadeScreenSize', 'fadeStartDelay', 'fadeInDuration', 'fadeDuration']) {
      if (decal[key] !== undefined && !Number.isFinite(decal[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
    if (decal.bVisible !== undefined && typeof decal.bVisible !== 'boolean') {
      fail(`${path}.bVisible`, 'SCHEMA_TYPE', 'must be a boolean');
    }
    if (decal.materialId !== undefined && typeof decal.materialId !== 'string') {
      fail(`${path}.materialId`, 'SCHEMA_TYPE', 'must be a string');
    }
    if (decal.dataLayers !== undefined && !Array.isArray(decal.dataLayers)) {
      fail(`${path}.dataLayers`, 'SCHEMA_TYPE', 'must be an array');
    }
  });
}

/**
 * Validate an optional `world.skeletalMeshes[]` collection.
 *
 * @param {unknown} records
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateSkeletalMeshes(records, fail) {
  if (records === undefined || records === null) {
    return;
  }
  records.forEach((record, index) => {
    const path = `world.skeletalMeshes[${index}]`;
    if (!isPlainObject(record)) {
      fail(path, 'SCHEMA_TYPE', 'must be a skeletal-mesh object');
      return;
    }
    if (!isNonEmptyString(record.actorName)) {
      fail(`${path}.actorName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (!isNonEmptyString(record.meshId)) {
      fail(`${path}.meshId`, 'SCHEMA_REQUIRED', 'must point at a meshes/index entry');
    }
    if (record.actorGuid !== undefined && !isGuid32(record.actorGuid)) {
      fail(`${path}.actorGuid`, 'SCHEMA_FORMAT', 'must be 32 lowercase hex characters');
    }
    validateTransform(record.transform, `${path}.transform`, fail);
    if (record.materialIds !== undefined && !Array.isArray(record.materialIds)) {
      fail(`${path}.materialIds`, 'SCHEMA_TYPE', 'must be an array');
    }
    if (record.boneCount !== undefined && !Number.isInteger(record.boneCount)) {
      fail(`${path}.boneCount`, 'SCHEMA_TYPE', 'must be an integer');
    }
    if (record.mobilityType !== undefined && !['Static', 'Stationary', 'Movable'].includes(record.mobilityType)) {
      fail(`${path}.mobilityType`, 'SCHEMA_ENUM', 'must be Static, Stationary or Movable');
    }
  });
}

/**
 * Validate an optional `world.reflectionCaptures[]` collection.
 *
 * @param {unknown} records
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateReflectionCaptures(records, fail) {
  if (records === undefined || records === null) {
    return;
  }
  const seen = new Set();
  records.forEach((record, index) => {
    const path = `world.reflectionCaptures[${index}]`;
    if (!isPlainObject(record)) {
      fail(path, 'SCHEMA_TYPE', 'must be a reflection-capture object');
      return;
    }
    if (!isNonEmptyString(record.captureId)) {
      fail(`${path}.captureId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (seen.has(record.captureId)) {
      fail(`${path}.captureId`, 'SCHEMA_UNIQUE', `duplicate capture id "${record.captureId}"`);
    } else {
      seen.add(record.captureId);
    }
    if (
      record.captureType !== undefined &&
      !REFLECTION_CAPTURE_TYPE_VALUES.includes(record.captureType)
    ) {
      fail(
        `${path}.captureType`,
        'SCHEMA_ENUM',
        `must be one of ${REFLECTION_CAPTURE_TYPE_VALUES.join(', ')}`,
      );
    }
    validateTransform(record.transform, `${path}.transform`, fail);
    for (const key of ['influenceRadius', 'boxTransitionDistance', 'brightness']) {
      if (record[key] !== undefined && !Number.isFinite(record[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
  });
}

/**
 * Validate an optional `world.emitters[]` collection.
 *
 * @param {unknown} records
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateEmitters(records, fail) {
  if (records === undefined || records === null) {
    return;
  }
  const seen = new Set();
  records.forEach((record, index) => {
    const path = `world.emitters[${index}]`;
    if (!isPlainObject(record)) {
      fail(path, 'SCHEMA_TYPE', 'must be an emitter object');
      return;
    }
    if (!isNonEmptyString(record.emitterId)) {
      fail(`${path}.emitterId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (seen.has(record.emitterId)) {
      fail(`${path}.emitterId`, 'SCHEMA_UNIQUE', `duplicate emitter id "${record.emitterId}"`);
    } else {
      seen.add(record.emitterId);
    }
    if (
      record.emitterSystemType !== undefined &&
      !EMITTER_SYSTEM_TYPE_VALUES.includes(record.emitterSystemType)
    ) {
      fail(
        `${path}.emitterSystemType`,
        'SCHEMA_ENUM',
        `must be one of ${EMITTER_SYSTEM_TYPE_VALUES.join(', ')}`,
      );
    }
    validateTransform(record.transform, `${path}.transform`, fail);
    for (const key of ['bAutoActivate', 'bVisible']) {
      if (record[key] !== undefined && typeof record[key] !== 'boolean') {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a boolean');
      }
    }
  });
}

/**
 * Validate an optional `world.audioSources[]` collection.
 *
 * @param {unknown} records
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateAudioSources(records, fail) {
  if (records === undefined || records === null) {
    return;
  }
  const seen = new Set();
  records.forEach((record, index) => {
    const path = `world.audioSources[${index}]`;
    if (!isPlainObject(record)) {
      fail(path, 'SCHEMA_TYPE', 'must be an audio-source object');
      return;
    }
    if (!isNonEmptyString(record.audioId)) {
      fail(`${path}.audioId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (seen.has(record.audioId)) {
      fail(`${path}.audioId`, 'SCHEMA_UNIQUE', `duplicate audio id "${record.audioId}"`);
    } else {
      seen.add(record.audioId);
    }
    validateTransform(record.transform, `${path}.transform`, fail);
    for (const key of ['volumeMultiplier', 'pitchMultiplier', 'attenuationRadius']) {
      if (record[key] !== undefined && !Number.isFinite(record[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
    if (record.bAutoActivate !== undefined && typeof record.bAutoActivate !== 'boolean') {
      fail(`${path}.bAutoActivate`, 'SCHEMA_TYPE', 'must be a boolean');
    }
  });
}

/**
 * Validate the additive `world.worldFx.postProcess` / `world.worldFx.skyLight` fields.
 *
 * @param {unknown} worldFx
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateWorldFxBlocks(worldFx, fail) {
  if (!isPlainObject(worldFx)) {
    return;
  }
  const postProcess = worldFx.postProcess;
  if (isPlainObject(postProcess)) {
    for (const key of POST_PROCESS_NUMERIC_FIELDS) {
      if (postProcess[key] !== undefined && postProcess[key] !== null && !Number.isFinite(postProcess[key])) {
        fail(`world.worldFx.postProcess.${key}`, 'SCHEMA_TYPE', 'must be a finite number or null');
      }
    }
    for (const key of POST_PROCESS_VECTOR_FIELDS) {
      const value = postProcess[key];
      if (value === undefined || value === null) {
        continue;
      }
      // `FPostProcessSettings` grades with an FVector4, but the RGB-only path (and every Bundle
      // written before the grading export existed) carries three components. Both are legal.
      if (!isFiniteNumberArray(value) || (value.length !== 3 && value.length !== 4)) {
        fail(`world.worldFx.postProcess.${key}`, 'SCHEMA_TYPE', 'must be three or four finite numbers');
      }
    }
    for (const key of ['autoExposureMinBrightness', 'autoExposureMaxBrightness']) {
      const value = postProcess[key];
      if (value !== undefined && value !== null && !Number.isFinite(value)) {
        fail(`world.worldFx.postProcess.${key}`, 'SCHEMA_TYPE', 'must be a finite number or null');
      }
    }
    for (const key of ['bAutoExposure']) {
      if (postProcess[key] !== undefined && typeof postProcess[key] !== 'boolean') {
        fail(`world.worldFx.postProcess.${key}`, 'SCHEMA_TYPE', 'must be a boolean');
      }
    }
    if (postProcess.overrides !== undefined && !Array.isArray(postProcess.overrides)) {
      fail('world.worldFx.postProcess.overrides', 'SCHEMA_TYPE', 'must be an array of override names');
    }
  }
  const skyLight = worldFx.skyLight;
  if (isPlainObject(skyLight)) {
    for (const key of SKY_LIGHT_NUMERIC_FIELDS) {
      if (skyLight[key] !== undefined && !Number.isFinite(skyLight[key])) {
        fail(`world.worldFx.skyLight.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
    for (const key of ['color', 'lowerHemisphereColor']) {
      if (skyLight[key] !== undefined && !isFiniteNumberArray(skyLight[key], 3)) {
        fail(`world.worldFx.skyLight.${key}`, 'SCHEMA_TYPE', 'must be three finite numbers');
      }
    }
    // ── `skyLight.color` is a NORMALISED LINEAR triple, not a raw `FColor` ────────────────────
    //
    // `USkyLightComponent::LightColor` is an `FColor` (0-255, sRGB). An exporter that publishes
    // `r/g/b` straight off that struct writes `[196, 240, 255]` here; a consumer that treats the field
    // as linear (as the contract says) then multiplies the sky by 255 and the level blows out to white.
    // The Bundle boundary is where that leak must be refused: range violations are never "a value a
    // tolerant reader can rescale", they are a broken export.
    const skyLightColor = skyLight.color;
    if (isFiniteNumberArray(skyLightColor, 3)) {
      skyLightColor.forEach((component, channel) => {
        if (component < 0 || component > 1) {
          fail(
            `world.worldFx.skyLight.color[${channel}]`,
            'SCHEMA_RANGE',
            `must be a normalised linear component in [0, 1] (got ${component}); a 0-255 FColor has to ` +
              'be converted through the exporter\'s `linear_color_from_light`',
          );
        }
      });
    }
    for (const key of ['bLowerHemisphereIsSolidColor', 'bRealTimeCapture']) {
      if (skyLight[key] !== undefined && typeof skyLight[key] !== 'boolean') {
        fail(`world.worldFx.skyLight.${key}`, 'SCHEMA_TYPE', 'must be a boolean');
      }
    }
  }
}

const SURFACE_VECTOR_FIELDS = Object.freeze({ baseColorFactor: 4, emissiveFactor: 3, shadowTint: 3, uvTiling: 2 });
const SURFACE_SCALAR_FIELDS = Object.freeze([
  'roughnessFactor',
  'metallicFactor',
  'alphaCutoff',
  'directLightScale',
  'shadowDirectLightScale',
  'toonRampHardness',
  'emissiveIntensity',
]);

/**
 * Validate the optional stylized / PBR surface fields a material record may declare.
 *
 * @param {object} record
 * @param {string} path
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateSurfaceFields(record, path, fail) {
  for (const [key, length] of Object.entries(SURFACE_VECTOR_FIELDS)) {
    const value = record[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (!isFiniteNumberArray(value, length)) {
      fail(`${path}.${key}`, 'SCHEMA_TYPE', `must be ${length} finite numbers or null`);
    }
  }
  for (const key of SURFACE_SCALAR_FIELDS) {
    const value = record[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number or null');
    }
  }
}

function validateMaterials(materials, fail) {
  if (!isPlainObject(materials)) {
    fail('materials', 'SCHEMA_TYPE', 'must be a JSON object');
    return;
  }
  if (materials.version !== BUNDLE_SCHEMA_VERSION) {
    fail('materials.version', 'SCHEMA_VALUE', `must be ${BUNDLE_SCHEMA_VERSION}`);
  }
  for (const key of ['masterMaterials', 'materialInstances', 'textures']) {
    if (materials[key] !== undefined && !Array.isArray(materials[key])) {
      fail(`materials.${key}`, 'SCHEMA_TYPE', 'must be an array');
    }
  }
  const materialIds = new Set();
  (materials.masterMaterials ?? []).forEach((master, index) => {
    const path = `materials.masterMaterials[${index}]`;
    if (!isPlainObject(master)) {
      fail(path, 'SCHEMA_TYPE', 'must be a material object');
      return;
    }
    if (!isNonEmptyString(master.materialId)) {
      fail(`${path}.materialId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (materialIds.has(master.materialId)) {
      fail(`${path}.materialId`, 'SCHEMA_UNIQUE', `duplicate material id "${master.materialId}"`);
    } else {
      materialIds.add(master.materialId);
    }
    if (!isNonEmptyString(master.materialName)) {
      fail(`${path}.materialName`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    validateSurfaceFields(master, path, fail);
    if (master.materialStrategyType !== undefined && !MATERIAL_STRATEGY_TYPE_VALUES.includes(master.materialStrategyType)) {
      fail(`${path}.materialStrategyType`, 'SCHEMA_ENUM', `must be one of ${MATERIAL_STRATEGY_TYPE_VALUES.join(', ')}`);
    }
    for (const key of ['scalarParameters', 'vectorParameters', 'textureParameters', 'staticSwitchParameters']) {
      if (master[key] !== undefined && !Array.isArray(master[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be an array');
      }
    }
    (master.scalarParameters ?? []).forEach((entry, entryIndex) => {
      const entryPath = `${path}.scalarParameters[${entryIndex}]`;
      if (!isNonEmptyString(entry.name)) {
        fail(`${entryPath}.name`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      }
      if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
        fail(`${entryPath}.value`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    });
    (master.vectorParameters ?? []).forEach((entry, entryIndex) => {
      const entryPath = `${path}.vectorParameters[${entryIndex}]`;
      if (!isNonEmptyString(entry.name)) {
        fail(`${entryPath}.name`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      }
      if (!isFiniteNumberArray(entry.value) || entry.value.length < 3 || entry.value.length > 4) {
        fail(`${entryPath}.value`, 'SCHEMA_TYPE', 'must be three or four finite numbers');
      }
    });
    (master.textureParameters ?? []).forEach((entry, entryIndex) => {
      const entryPath = `${path}.textureParameters[${entryIndex}]`;
      if (!isNonEmptyString(entry.name)) {
        fail(`${entryPath}.name`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      }
      if (!isNonEmptyString(entry.textureId)) {
        fail(`${entryPath}.textureId`, 'SCHEMA_REQUIRED', 'must reference a texture id');
      }
      if (
        entry.normalConventionType !== undefined &&
        entry.normalConventionType !== null &&
        !NORMAL_CONVENTION_TYPE_VALUES.includes(entry.normalConventionType)
      ) {
        fail(`${entryPath}.normalConventionType`, 'SCHEMA_ENUM', 'must be DirectX or OpenGL');
      }
    });
    if (master.bakedTextures !== undefined && master.bakedTextures !== null) {
      if (!isPlainObject(master.bakedTextures)) {
        fail(`${path}.bakedTextures`, 'SCHEMA_TYPE', 'must be an object');
      }
    }
    if (master.expressionGraph !== undefined && master.expressionGraph !== null) {
      const graph = master.expressionGraph;
      if (!isPlainObject(graph)) {
        fail(`${path}.expressionGraph`, 'SCHEMA_TYPE', 'must be an object');
      } else if (graph.nodes !== undefined) {
        if (!Array.isArray(graph.nodes)) {
          fail(`${path}.expressionGraph.nodes`, 'SCHEMA_TYPE', 'must be an array');
        } else {
          graph.nodes.forEach((node, nodeIndex) => {
            const nodePath = `${path}.expressionGraph.nodes[${nodeIndex}]`;
            if (!isPlainObject(node)) {
              fail(nodePath, 'SCHEMA_TYPE', 'must be a node object');
              return;
            }
            if (!isNonEmptyString(node.nodeId)) {
              fail(`${nodePath}.nodeId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
            }
            if (!isNonEmptyString(node.nodeType)) {
              fail(`${nodePath}.nodeType`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
            }
            if (node.inputs !== undefined && !Array.isArray(node.inputs)) {
              fail(`${nodePath}.inputs`, 'SCHEMA_TYPE', 'must be an array');
            }
          });
        }
        if (graph.outputs !== undefined && !isPlainObject(graph.outputs)) {
          fail(`${path}.expressionGraph.outputs`, 'SCHEMA_TYPE', 'must be an object');
        }
      }
    }
  });

  (materials.materialInstances ?? []).forEach((instance, index) => {
    const path = `materials.materialInstances[${index}]`;
    if (!isPlainObject(instance)) {
      fail(path, 'SCHEMA_TYPE', 'must be a material-instance object');
      return;
    }
    if (!isNonEmptyString(instance.materialInstanceId)) {
      fail(`${path}.materialInstanceId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (materialIds.has(instance.materialInstanceId)) {
      fail(`${path}.materialInstanceId`, 'SCHEMA_UNIQUE', `duplicate material id "${instance.materialInstanceId}"`);
    } else {
      materialIds.add(instance.materialInstanceId);
    }
    if (!isNonEmptyString(instance.parentMaterialId)) {
      fail(`${path}.parentMaterialId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    for (const key of ['scalarOverrides', 'vectorOverrides', 'textureOverrides', 'staticSwitchOverrides']) {
      if (instance[key] !== undefined && !Array.isArray(instance[key])) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be an array');
      }
    }
    validateSurfaceFields(instance, path, fail);
  });

  (materials.textures ?? []).forEach((texture, index) => {
    const path = `materials.textures[${index}]`;
    if (!isPlainObject(texture)) {
      fail(path, 'SCHEMA_TYPE', 'must be a texture object');
      return;
    }
    if (!isNonEmptyString(texture.textureId)) {
      fail(`${path}.textureId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (!isNonEmptyString(texture.file)) {
      fail(`${path}.file`, 'SCHEMA_REQUIRED', 'must be a bundle-relative file path');
    }
    if (texture.isNormalMap === true && (texture.normalConventionType === undefined || texture.normalConventionType === null)) {
      fail(`${path}.normalConventionType`, 'SCHEMA_REQUIRED', 'a normal map must declare DirectX or OpenGL');
    }
    if (
      texture.normalConventionType !== undefined &&
      texture.normalConventionType !== null &&
      !NORMAL_CONVENTION_TYPE_VALUES.includes(texture.normalConventionType)
    ) {
      fail(`${path}.normalConventionType`, 'SCHEMA_ENUM', 'must be DirectX or OpenGL');
    }
  });
}

function validateMeshIndex(meshIndexDocument, fail) {  if (!isPlainObject(meshIndexDocument)) {
    fail('meshes/index', 'SCHEMA_TYPE', 'must be a JSON object');
    return;
  }
  if (!Array.isArray(meshIndexDocument.meshes)) {
    fail('meshes/index.meshes', 'SCHEMA_REQUIRED', 'must be an array');
    return;
  }
  const ids = new Set();
  meshIndexDocument.meshes.forEach((mesh, index) => {
    const path = `meshes/index.meshes[${index}]`;
    if (!isPlainObject(mesh)) {
      fail(path, 'SCHEMA_TYPE', 'must be a mesh object');
      return;
    }
    if (!isNonEmptyString(mesh.meshId)) {
      fail(`${path}.meshId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    } else if (ids.has(mesh.meshId)) {
      fail(`${path}.meshId`, 'SCHEMA_UNIQUE', `duplicate mesh id "${mesh.meshId}"`);
    } else {
      ids.add(mesh.meshId);
    }
    if (!isNonEmptyString(mesh.file)) {
      fail(`${path}.file`, 'SCHEMA_REQUIRED', 'must be a bundle-relative .glb path');
    } else if (!mesh.file.toLowerCase().endsWith('.glb')) {
      fail(`${path}.file`, 'SCHEMA_FORMAT', 'must end with .glb');
    }
    if (mesh.materialSlots !== undefined && !Array.isArray(mesh.materialSlots)) {
      fail(`${path}.materialSlots`, 'SCHEMA_TYPE', 'must be an array');
    }
    if (
      mesh.axisConventionType !== undefined &&
      mesh.axisConventionType !== null &&
      !MESH_AXIS_CONVENTION_TYPE_VALUES.includes(mesh.axisConventionType)
    ) {
      fail(
        `${path}.axisConventionType`,
        'SCHEMA_ENUM',
        `must be one of ${MESH_AXIS_CONVENTION_TYPE_VALUES.join(', ')}`,
      );
    }
    if (mesh.unitType !== undefined && !['Centimeter', 'Meter'].includes(mesh.unitType)) {
      fail(`${path}.unitType`, 'SCHEMA_ENUM', 'must be "Centimeter" or "Meter"');
    }
    if (mesh.meshType !== undefined && !MESH_TYPE_VALUES.includes(mesh.meshType)) {
      fail(`${path}.meshType`, 'SCHEMA_ENUM', `must be one of ${MESH_TYPE_VALUES.join(', ')}`);
    }
  });
}

/**
 * Validate the optional `<bundle>/export_completeness_report.json`.
 *
 * This file is the exporter's own reconciliation of the level it just walked: per UE component class
 * it states how many components exist, how many became a Bundle record, how many were refused as
 * collision/helpers, and a reason breakdown for the remainder. The converter and the audit script
 * treat it as the reference denominator, so a malformed one is a hard failure rather than a silent
 * "0 of 0 = 100%".
 *
 * @param {unknown} report
 * @param {(path: string, code: string, message: string) => void} fail
 */
export function validateExportCompletenessReport(report, fail) {
  if (report === undefined || report === null) {
    return;
  }
  if (!isPlainObject(report)) {
    fail('export_completeness_report', 'SCHEMA_TYPE', 'must be a JSON object');
    return;
  }
  if (report.$type !== undefined && report.$type !== 'FExportCompletenessReport') {
    fail('export_completeness_report.$type', 'SCHEMA_VALUE', 'must be "FExportCompletenessReport"');
  }
  if (report.$version !== undefined && report.$version !== 1) {
    fail('export_completeness_report.$version', 'SCHEMA_VALUE', 'must be 1');
  }
  const classes = report.classes;
  if (classes === undefined || classes === null) {
    fail('export_completeness_report.classes', 'SCHEMA_REQUIRED', 'must carry a per-class reconciliation table');
    return;
  }
  if (!isPlainObject(classes)) {
    fail('export_completeness_report.classes', 'SCHEMA_TYPE', 'must be an object keyed by UE component class');
    return;
  }
  for (const [className, entry] of Object.entries(classes)) {
    const path = `export_completeness_report.classes.${className}`;
    if (!isPlainObject(entry)) {
      fail(path, 'SCHEMA_TYPE', 'must be a class report object');
      continue;
    }
    for (const key of ['ueTotalCount', 'exportedCount']) {
      if (!Number.isInteger(entry[key]) || entry[key] < 0) {
        fail(`${path}.${key}`, 'SCHEMA_REQUIRED', 'must be a non-negative integer');
      }
    }
    for (const key of ['refusedAsCollisionOrHiddenCount', 'unexportedCount', 'nonAssetComponentCount']) {
      if (entry[key] !== undefined && (!Number.isInteger(entry[key]) || entry[key] < 0)) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a non-negative integer');
      }
    }
    // The one invariant that matters: nothing may be silently dropped.
    if (
      Number.isInteger(entry.ueTotalCount) &&
      Number.isInteger(entry.exportedCount) &&
      Number.isInteger(entry.refusedAsCollisionOrHiddenCount ?? 0) &&
      Number.isInteger(entry.unexportedCount) &&
      entry.unexportedCount !== Math.max(0, entry.ueTotalCount - entry.exportedCount - (entry.refusedAsCollisionOrHiddenCount ?? 0))
    ) {
      fail(
        `${path}.unexportedCount`,
        'SCHEMA_VALUE',
        'must equal ueTotalCount - exportedCount - refusedAsCollisionOrHiddenCount',
      );
    }
    if (entry.unexportedBreakdown !== undefined) {
      if (!Array.isArray(entry.unexportedBreakdown)) {
        fail(`${path}.unexportedBreakdown`, 'SCHEMA_TYPE', 'must be an array');
      } else {
        entry.unexportedBreakdown.forEach((reason, reasonIndex) => {
          if (!isPlainObject(reason) || !isNonEmptyString(reason.reason) || !Number.isInteger(reason.count)) {
            fail(
              `${path}.unexportedBreakdown[${reasonIndex}]`,
              'SCHEMA_TYPE',
              'must be { reason: string, count: integer }',
            );
          }
        });
      }
    }
  }
}

/**
 * Run cross-file reference checks (ids that must resolve).
 *
 * @param {object} bundle
 * @param {(path: string, code: string, message: string) => void} fail
 */
function validateReferences(bundle, fail) {
  const materialIds = new Set([
    ...(bundle.materials?.masterMaterials ?? []).map((master) => master.materialId),
    ...(bundle.materials?.materialInstances ?? []).map((instance) => instance.materialInstanceId),
  ]);
  const textureIds = new Set((bundle.materials?.textures ?? []).map((texture) => texture.textureId));
  const meshIds = new Set((bundle.meshIndex?.meshes ?? []).map((mesh) => mesh.meshId));

  (bundle.world?.actors ?? []).forEach((actor, index) => {
    if (typeof actor.meshId === 'string' && actor.meshId.length > 0 && meshIds.size > 0 && !meshIds.has(actor.meshId)) {
      fail(`world.actors[${index}].meshId`, 'REF_UNRESOLVED', `mesh "${actor.meshId}" is not in meshes/index.json`);
    }
    (actor.materialIds ?? []).forEach((materialId, materialIndex) => {
      if (materialIds.size > 0 && !materialIds.has(materialId)) {
        fail(
          `world.actors[${index}].materialIds[${materialIndex}]`,
          'REF_UNRESOLVED',
          `material "${materialId}" is not declared in materials.json`,
        );
      }
    });
  });
  for (const collectionName of ['hismClusters', 'foliageClusters']) {
    (bundle.world?.[collectionName] ?? []).forEach((cluster, index) => {
      if (meshIds.size > 0 && typeof cluster.meshId === 'string' && !meshIds.has(cluster.meshId)) {
        fail(
          `world.${collectionName}[${index}].meshId`,
          'REF_UNRESOLVED',
          `mesh "${cluster.meshId}" is not in meshes/index.json`,
        );
      }
    });
  }
  // Decals: the whole point of the completeness upgrade is that their 76 materials and PNGs really
  // reach `materials.json`, so an unresolvable `materialId` is a hard reference failure.
  (bundle.world?.decals ?? []).forEach((decal, index) => {
    if (
      materialIds.size > 0 &&
      typeof decal.materialId === 'string' &&
      decal.materialId.length > 0 &&
      !materialIds.has(decal.materialId)
    ) {
      fail(
        `world.decals[${index}].materialId`,
        'REF_UNRESOLVED',
        `decal material "${decal.materialId}" is not declared in materials.json`,
      );
    }
  });
  // Skeletal meshes: the `.glb` and every material slot must resolve exactly like a static mesh.
  (bundle.world?.skeletalMeshes ?? []).forEach((record, index) => {
    if (
      meshIds.size > 0 &&
      typeof record.meshId === 'string' &&
      record.meshId.length > 0 &&
      !meshIds.has(record.meshId)
    ) {
      fail(
        `world.skeletalMeshes[${index}].meshId`,
        'REF_UNRESOLVED',
        `skeletal mesh "${record.meshId}" is not in meshes/index.json`,
      );
    }
    (record.materialIds ?? []).forEach((materialId, materialIndex) => {
      if (materialIds.size > 0 && !materialIds.has(materialId)) {
        fail(
          `world.skeletalMeshes[${index}].materialIds[${materialIndex}]`,
          'REF_UNRESOLVED',
          `material "${materialId}" is not declared in materials.json`,
        );
      }
    });
  });
  (bundle.materials?.masterMaterials ?? []).forEach((master, index) => {
    (master.textureParameters ?? []).forEach((entry, entryIndex) => {
      if (textureIds.size > 0 && !textureIds.has(entry.textureId)) {
        fail(
          `materials.masterMaterials[${index}].textureParameters[${entryIndex}].textureId`,
          'REF_UNRESOLVED',
          `texture "${entry.textureId}" is not declared in materials.json textures`,
        );
      }
    });
  });
  (bundle.materials?.materialInstances ?? []).forEach((instance, index) => {
    const parentId = instance.parentMaterialId;
    if (materialIds.size > 0 && !materialIds.has(parentId)) {
      fail(
        `materials.materialInstances[${index}].parentMaterialId`,
        'REF_UNRESOLVED',
        `parent "${parentId}" is not declared in materials.json`,
      );
    }
    (instance.textureOverrides ?? []).forEach((entry, entryIndex) => {
      if (entry.textureId !== undefined && textureIds.size > 0 && !textureIds.has(entry.textureId)) {
        fail(
          `materials.materialInstances[${index}].textureOverrides[${entryIndex}].textureId`,
          'REF_UNRESOLVED',
          `texture "${entry.textureId}" is not declared in materials.json textures`,
        );
      }
    });
  });
}

/**
 * Validate an in-memory Bundle.
 *
 * @param {object} bundle
 * @param {{ manifest?: object, world?: object, materials?: object, meshIndex?: object, checkFiles?: boolean, bundleDir?: string }} [bundle]
 * @returns {{ ok: boolean, errors: Array<{path: string, code: string, message: string}>, warnings: Array<{path: string, code: string, message: string}>, stats: object }}
 */
export function validateBundleObject(bundle = {}) {
  const errors = [];
  const warnings = [];
  const fail = (path, code, message) => {
    errors.push({ path, code, message });
  };
  const warn = (path, code, message) => {
    warnings.push({ path, code, message });
  };

  validateManifest(bundle.manifest, fail);
  validateWorld(bundle.world, fail);
  validateMaterials(bundle.materials, fail);
  if (bundle.meshIndex !== undefined) {
    validateMeshIndex(bundle.meshIndex, fail);
  } else {
    warn('meshes/index', 'BUNDLE_OPTIONAL', 'the bundle carries no meshes/index.json; mesh metadata is inferred');
  }
  validateExportCompletenessReport(bundle.exportCompletenessReport, fail);
  validateReferences(bundle, fail);

  // Vocabulary red lines.
  const forbiddenKeys = [];
  const hostPaths = [];
  for (const [documentName, document] of Object.entries({
    bundle_manifest: bundle.manifest,
    world: bundle.world,
    materials: bundle.materials,
    'meshes/index': bundle.meshIndex,
    export_completeness_report: bundle.exportCompletenessReport,
  })) {
    if (document === undefined || document === null) {
      continue;
    }
    collectForbiddenClassificationKeys(document, documentName, forbiddenKeys);
    collectHostPaths(document, documentName, hostPaths);
  }
  for (const token of forbiddenKeys) {
    fail(
      token.path,
      FORBIDDEN_CLASSIFICATION_CODE,
      `the retired classification token is forbidden in the Bundle vocabulary (found key "${token.token}")`,
    );
  }
  for (const entry of hostPaths) {
    fail(entry.path, 'PRIVACY_HOST_PATH', `host-absolute disk paths must never be recorded ("${entry.value}")`);
  }

  // File existence.
  if (bundle.checkFiles === true && typeof bundle.bundleDir === 'string') {
    for (const [label, relativePath] of [
      ['bundle_manifest.json', 'bundle_manifest.json'],
      ['world.json', 'world.json'],
      ['materials.json', 'materials.json'],
    ]) {
      if (!existsSync(join(bundle.bundleDir, relativePath))) {
        fail(label, 'BUNDLE_MISSING_FILE', `required file "${relativePath}" is absent`);
      }
    }
    for (const mesh of bundle.meshIndex?.meshes ?? []) {
      const absolute = resolve(bundle.bundleDir, mesh.file);
      if (!existsSync(absolute)) {
        fail(`meshes/index.meshes[${relativeOrSelf(mesh.meshId)}].file`, 'BUNDLE_MISSING_FILE', `missing "${mesh.file}"`);
      }
    }
    for (const texture of bundle.materials?.textures ?? []) {
      const absolute = resolve(bundle.bundleDir, texture.file);
      if (!existsSync(absolute)) {
        fail(`materials.textures[${texture.textureId}].file`, 'BUNDLE_MISSING_FILE', `missing "${texture.file}"`);
      }
    }
    const landscape = bundle.world?.landscape ?? null;
    if (landscape !== null && isNonEmptyString(landscape.heightmapFile)) {
      if (!existsSync(resolve(bundle.bundleDir, landscape.heightmapFile))) {
        fail('world.landscape.heightmapFile', 'BUNDLE_MISSING_FILE', `missing "${landscape.heightmapFile}"`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      actorCount: bundle.world?.actors?.length ?? 0,
      clusterCount: (bundle.world?.hismClusters?.length ?? 0) + (bundle.world?.foliageClusters?.length ?? 0),
      masterMaterialCount: bundle.materials?.masterMaterials?.length ?? 0,
      materialInstanceCount: bundle.materials?.materialInstances?.length ?? 0,
      textureCount: bundle.materials?.textures?.length ?? 0,
      meshCount: bundle.meshIndex?.meshes?.length ?? 0,
      skeletalMeshCount: (bundle.meshIndex?.meshes ?? []).filter((mesh) => mesh.meshType === 'SkeletalMesh').length,
      cameraCount: bundle.world?.bookmarkCameras?.length ?? 0,
      lightCount: bundle.world?.lights?.length ?? 0,
      decalCount: bundle.world?.decals?.length ?? 0,
      skeletalMeshInstanceCount: bundle.world?.skeletalMeshes?.length ?? 0,
      reflectionCaptureCount: bundle.world?.reflectionCaptures?.length ?? 0,
      emitterCount: bundle.world?.emitters?.length ?? 0,
      audioSourceCount: bundle.world?.audioSources?.length ?? 0,
      playerStartCount: bundle.world?.playerStarts?.length ?? 0,
      hasCompletenessReport: isPlainObject(bundle.exportCompletenessReport),
      errorCount: errors.length,
      warningCount: warnings.length,
    },
  };
}

function relativeOrSelf(value) {
  return typeof value === 'string' ? value : String(value);
}

/**
 * Read and validate a Bundle directory.
 *
 * @param {string} bundleDir
 * @param {{ checkFiles?: boolean }} [options]
 * @returns {{ ok: boolean, errors: object[], warnings: object[], stats: object, bundle: object }}
 */
export function validateBundleDirectory(bundleDir, options = {}) {
  const absolute = resolve(bundleDir);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    return {
      ok: false,
      errors: [{ path: 'bundleDir', code: 'BUNDLE_MISSING_DIR', message: `"${bundleDir}" is not a directory` }],
      warnings: [],
      stats: {},
      bundle: {},
    };
  }
  const errors = [];
  const bundle = {};
  const readers = [
    ['manifest', 'bundle_manifest.json'],
    ['world', 'world.json'],
    ['materials', 'materials.json'],
    ['meshIndex', join('meshes', 'index.json')],
    // OPTIONAL: the exporter's own completeness reconciliation. Bundles written before it existed
    // simply do not carry the file.
    ['exportCompletenessReport', 'export_completeness_report.json'],
  ];
  for (const [key, relativePath] of readers) {
    const filePath = join(absolute, relativePath);
    if (!existsSync(filePath)) {
      if (key === 'meshIndex' || key === 'exportCompletenessReport') {
        continue;
      }
      errors.push({ path: relativePath, code: 'BUNDLE_MISSING_FILE', message: `required file "${relativePath}" is absent` });
      continue;
    }
    try {
      bundle[key] = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      errors.push({
        path: relativePath,
        code: 'BUNDLE_JSON_PARSE',
        message: `"${relativePath}" is not valid JSON: ${error.message}`,
      });
    }
  }
  const result = validateBundleObject({
    ...bundle,
    bundleDir: absolute,
    checkFiles: options.checkFiles !== false,
  });
  return {
    ok: errors.length === 0 && result.ok,
    errors: [...errors, ...result.errors],
    warnings: result.warnings,
    stats: result.stats,
    bundle,
  };
}

/**
 * Throw a `BundleValidationError` when a bundle is invalid (first error wins).
 *
 * @param {string} bundleDir
 * @returns {ReturnType<typeof validateBundleDirectory>}
 */
export function assertValidBundle(bundleDir) {
  const result = validateBundleDirectory(bundleDir);
  if (!result.ok) {
    const first = result.errors[0];
    throw new BundleValidationError(first.path, first.code, first.message);
  }
  return result;
}
