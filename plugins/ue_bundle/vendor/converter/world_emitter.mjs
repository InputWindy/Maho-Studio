/**
 * Dual-mode world emitter.
 *
 *   Legacy mode -> one `.mscene` (`FSceneDocument` v1) whose entity records carry the frozen
 *                  `ESceneComponentMask` bits (Transform = 1, Velocity = 2, Mesh = 4, Camera = 8).
 *   Wave A mode -> `.mworld` world contract + `Regions/<Zone>/Entities/*.mentity` +
 *                  `Regions/<Zone>/Clusters/*.mcluster` + `Layers/*.mlayer` +
 *                  `benchmark_cameras.json` for same-shot UE-vs-Maho pixel comparison.
 *
 * Every number is converted by `coord_math.mjs`, every identity is a deterministic 32-hex guid,
 * and every collection is emitted in a stable order, so two runs over the same Bundle produce
 * byte-identical files.
 */

import {
  cameraBasisFromQuaternion,
  focalLengthToVerticalFovRadians,
  horizontalFovToVerticalRadians,
  normalizeVector,
  positionToMaho,
  quatToEulerXyz,
  rotatorToQuaternionMaho,
  scaleToMaho,
  ueTransformToMaho,
} from './coord_math.mjs';
import { deterministicGuid32, fnv1a64Hex, safeFileStem, stringifyCanonical } from './canonical_json.mjs';

/** `ESceneComponentMask` bits, mirrored from `IGameWorld.h`. */
export const SCENE_COMPONENT_MASK = Object.freeze({
  None: 0,
  Transform: 1,
  Velocity: 2,
  Mesh: 4,
  Camera: 8,
  All: 15,
});

/** The three Maho streaming grids, with the frozen defaults from the world-partition contract. */
export const WORLD_GRIDS = Object.freeze([
  Object.freeze({ gridName: 'SmallProps', gridType: 'SmallProps', cellSize: 64, loadingRange: 128, priority: 0 }),
  Object.freeze({ gridName: 'MainArch', gridType: 'MainArch', cellSize: 256, loadingRange: 512, priority: 10 }),
  Object.freeze({ gridName: 'Landmark', gridType: 'Landmark', cellSize: 1024, loadingRange: 2048, priority: 20 }),
]);

/** LWC tile defaults: `tileSize` must be a power of two >= 1024 and `maxRelativeOffset = tileSize / 2`. */
export const LWC_DEFAULTS = Object.freeze({
  origin: Object.freeze([0, 0, 0]),
  tileSize: 16_384,
  maxRelativeOffset: 8192,
  authoringPrecision: 'float64',
});

const ENTITY_TOKEN_PATTERN = /[^A-Za-z0-9_]+/g;

function toToken(value, fallback = 'Default') {
  const token = String(value ?? '')
    .replace(ENTITY_TOKEN_PATTERN, '_')
    .replace(/^_+|_+$/g, '');
  return token.length > 0 ? token : fallback;
}

function degrees(radians) {
  return (radians * 180) / Math.PI;
}

function round(value, decimals = 6) {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundAll(values, decimals = 6) {
  return values.map((component) => round(component, decimals));
}

/**
 * Resolve the streaming grid one bounding box belongs to.
 *
 * @param {{ min: number[], max: number[] }} bounds
 * @param {number} [landmarkThresholdMeters]
 * @returns {string}
 */
export function gridNameForBounds(bounds, landmarkThresholdMeters = 50) {
  const size = Math.max(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  );
  // The grid cell must be able to hold the object; pick the smallest cell that fits twice over.
  if (size > landmarkThresholdMeters * 4) {
    return 'Landmark';
  }
  if (size > 4) {
    return 'MainArch';
  }
  return 'SmallProps';
}

/**
 * Derive the region (semantic zone) of an actor: explicit field, else its first data layer, else Default.
 *
 * @param {{ region?: string, dataLayers?: string[] }} record
 * @returns {string}
 */
export function regionForRecord(record) {
  if (typeof record.region === 'string' && record.region.length > 0) {
    return toToken(record.region);
  }
  const layer = (record.dataLayers ?? [])[0];
  if (typeof layer === 'string' && layer.length > 0) {
    return toToken(layer.replace(/^DL_/, ''));
  }
  return 'Default';
}

function emptyGuid() {
  return '0'.repeat(32);
}

function materialGuidFor(materialId, materialIndex) {
  if (typeof materialId !== 'string' || materialId.length === 0) {
    return emptyGuid();
  }
  const entry = materialIndex?.get?.(materialId) ?? null;
  return entry?.materialInstanceGuid ?? entry?.guid ?? emptyGuid();
}

function meshGuidFor(meshId, meshIndex) {
  if (typeof meshId !== 'string' || meshId.length === 0) {
    return emptyGuid();
  }
  const entry = meshIndex?.get?.(meshId) ?? null;
  return entry?.guid ?? deterministicGuid32('mesh', meshId);
}

/**
 * Build the UE-space AABB of one actor record in Maho space.
 *
 * @param {object} actor
 * @returns {{ min: number[], max: number[] }}
 */
export function actorBoundsMaho(actor) {
  const transform = ueTransformToMaho(actor.transform ?? {});
  const extent = (actor.bounds?.boxExtent ?? [0, 0, 0]).map((component) => Math.abs(component) * 0.01);
  const scale = transform.scale.map((component) => Math.abs(component));
  const half = [
    Math.max(extent[1] * scale[0], 0.01),
    Math.max(extent[2] * scale[1], 0.01),
    Math.max(extent[0] * scale[2], 0.01),
  ];
  const center = transform.position;
  return {
    min: roundAll([center[0] - half[0], center[1] - half[1], center[2] - half[2]]),
    max: roundAll([center[0] + half[0], center[1] + half[1], center[2] + half[2]]),
  };
}

function mergeBounds(target, bounds) {
  for (let axis = 0; axis < 3; axis += 1) {
    target.min[axis] = Math.min(target.min[axis], bounds.min[axis]);
    target.max[axis] = Math.max(target.max[axis], bounds.max[axis]);
  }
}

/**
 * Emit the legacy `.mscene` (`FSceneDocument` v1) for a Bundle world.
 *
 * @param {object} request
 * @param {object} request.world parsed `world.json`
 * @param {Map<string, object>} [request.meshIndex]
 * @param {Map<string, object>} [request.materialIndex]
 * @param {string} [request.sceneName]
 * @returns {{ document: object, stats: object }}
 */
export function emitLegacyScene(request) {
  const { world } = request;
  const meshIndex = request.meshIndex ?? new Map();
  const materialIndex = request.materialIndex ?? new Map();
  const sceneName = request.sceneName ?? world.worldName ?? 'Scene';
  const entities = [];

  const actorRecords = [...(world.actors ?? [])].sort(byNameThenGuid);
  for (const actor of actorRecords) {
    const transform = ueTransformToMaho(actor.transform ?? {});
    let componentMask = SCENE_COMPONENT_MASK.Transform;
    const record = {
      $type: 'FSceneEntityRecord',
      $version: 1,
      ComponentMask: componentMask,
      Transform: {
        $type: 'FTransformComponent',
        $version: 1,
        Position: roundAll(transform.position),
        RotationEuler: roundAll(transform.rotationEuler),
        Scale: roundAll(transform.scale),
      },
      Velocity: {
        $type: 'FVelocityComponent',
        $version: 1,
        LinearVelocity: [0, 0, 0],
        AngularVelocity: [0, 0, 0],
      },
      Mesh: {
        $type: 'FMeshRenderComponent',
        $version: 1,
        MeshId: 0,
        BaseColor: [1, 1, 1, 1],
        bVisible: true,
        MeshAssetGuid: emptyGuid(),
        AlbedoAssetGuid: emptyGuid(),
      },
      Camera: {
        $type: 'FCameraComponent',
        $version: 1,
        Target: [0, 0, -1],
        Up: [0, 1, 0],
        FovYRadians: round((60 * Math.PI) / 180),
        NearZ: 0.1,
        FarZ: 500,
        bPrimary: false,
      },
    };
    if (typeof actor.meshId === 'string' && actor.meshId.length > 0) {
      componentMask |= SCENE_COMPONENT_MASK.Mesh;
      record.Mesh.MeshAssetGuid = meshGuidFor(actor.meshId, meshIndex);
      const albedo = materialIndex?.get?.(actor.materialIds?.[0] ?? '')?.albedoTextureGuid ?? emptyGuid();
      record.Mesh.AlbedoAssetGuid = albedo;
    }
    record.ComponentMask = componentMask;
    entities.push(record);
  }

  for (const camera of [...(world.bookmarkCameras ?? [])].sort(byNameThenGuid)) {
    const transform = ueTransformToMaho(camera.transform ?? {});
    const quaternion = transform.quaternion;
    const basis = cameraBasisFromQuaternion(quaternion);
    const fovY = cameraFovYRadians(camera);
    entities.push({
      $type: 'FSceneEntityRecord',
      $version: 1,
      ComponentMask: SCENE_COMPONENT_MASK.Transform | SCENE_COMPONENT_MASK.Camera,
      Transform: {
        $type: 'FTransformComponent',
        $version: 1,
        Position: roundAll(transform.position),
        RotationEuler: roundAll(transform.rotationEuler),
        Scale: roundAll(transform.scale),
      },
      Velocity: {
        $type: 'FVelocityComponent',
        $version: 1,
        LinearVelocity: [0, 0, 0],
        AngularVelocity: [0, 0, 0],
      },
      Mesh: {
        $type: 'FMeshRenderComponent',
        $version: 1,
        MeshId: 0,
        BaseColor: [1, 1, 1, 1],
        bVisible: false,
        MeshAssetGuid: emptyGuid(),
        AlbedoAssetGuid: emptyGuid(),
      },
      Camera: {
        $type: 'FCameraComponent',
        $version: 1,
        Target: roundAll(basis.forward.map((component) => component * -1)),
        Up: roundAll(basis.up),
        FovYRadians: round(fovY),
        NearZ: round((camera.nearClipPlane ?? 10) * 0.01),
        FarZ: round((camera.farClipPlane ?? 50_000) * 0.01),
        bPrimary: camera.cameraSourceType === 'CameraActor',
      },
    });
  }

  for (const light of [...(world.lights ?? [])].sort(byNameThenGuid)) {
    const transform = ueTransformToMaho(light.transform ?? {});
    entities.push({
      $type: 'FSceneEntityRecord',
      $version: 1,
      ComponentMask: SCENE_COMPONENT_MASK.Transform,
      Transform: {
        $type: 'FTransformComponent',
        $version: 1,
        Position: roundAll(transform.position),
        RotationEuler: roundAll(transform.rotationEuler),
        Scale: roundAll(transform.scale),
      },
      Velocity: {
        $type: 'FVelocityComponent',
        $version: 1,
        LinearVelocity: [0, 0, 0],
        AngularVelocity: [0, 0, 0],
      },
      Mesh: {
        $type: 'FMeshRenderComponent',
        $version: 1,
        MeshId: 0,
        BaseColor: [1, 1, 1, 1],
        bVisible: false,
        MeshAssetGuid: emptyGuid(),
        AlbedoAssetGuid: emptyGuid(),
      },
      Camera: {
        $type: 'FCameraComponent',
        $version: 1,
        Target: [0, 0, -1],
        Up: [0, 1, 0],
        FovYRadians: round((60 * Math.PI) / 180),
        NearZ: 0.1,
        FarZ: 500,
        bPrimary: false,
      },
    });
  }

  const document = {
    $type: 'FSceneDocument',
    $version: 1,
    SchemaVersion: 1,
    Name: sceneName,
    Entities: entities,
  };
  const counts = {
    entityCount: entities.length,
    meshEntityCount: entities.filter((entity) => (entity.ComponentMask & SCENE_COMPONENT_MASK.Mesh) !== 0).length,
    cameraEntityCount: entities.filter((entity) => (entity.ComponentMask & SCENE_COMPONENT_MASK.Camera) !== 0).length,
    transformOnlyEntityCount: entities.filter((entity) => entity.ComponentMask === SCENE_COMPONENT_MASK.Transform).length,
  };
  return { document, stats: counts };
}

/**
 * Camera vertical FOV in radians, preferring an explicit focal length when the Bundle has one.
 *
 * @param {object} camera
 * @returns {number}
 */
export function cameraFovYRadians(camera) {
  if (typeof camera.focalLengthMm === 'number' && camera.focalLengthMm > 0) {
    return focalLengthToVerticalFovRadians(camera.focalLengthMm, camera.sensorHeightMm ?? 24);
  }
  const horizontal = typeof camera.fieldOfViewDegrees === 'number' ? camera.fieldOfViewDegrees : 90;
  return horizontalFovToVerticalRadians(horizontal, camera.aspectRatio ?? 16 / 9);
}

function byNameThenGuid(left, right) {
  const leftKey = String(left.actorName ?? left.cameraName ?? left.lightName ?? left.cameraId ?? left.lightId ?? left.clusterId ?? '');
  const rightKey = String(
    right.actorName ?? right.cameraName ?? right.lightName ?? right.cameraId ?? right.lightId ?? right.clusterId ?? '',
  );
  if (leftKey !== rightKey) {
    return leftKey < rightKey ? -1 : 1;
  }
  const leftGuid = String(left.actorGuid ?? left.cameraGuid ?? left.lightGuid ?? '');
  const rightGuid = String(right.actorGuid ?? right.cameraGuid ?? right.lightGuid ?? '');
  return leftGuid < rightGuid ? -1 : leftGuid > rightGuid ? 1 : 0;
}

/**
 * Build the `benchmark_cameras.json` payload (`FBenchmarkCameraSet`).
 *
 * @param {object} world
 * @returns {{ document: object, cameraCount: number }}
 */
export function buildBenchmarkCameras(world) {
  const worldName = world.worldName ?? 'World';
  const cameras = [...(world.bookmarkCameras ?? [])].sort(byNameThenGuid).map((camera) => {
    const transform = ueTransformToMaho(camera.transform ?? {});
    const basis = cameraBasisFromQuaternion(transform.quaternion);
    const fovY = cameraFovYRadians(camera);
    const targetDistance =
      typeof camera.focusDistance === 'number' && camera.focusDistance > 0 ? camera.focusDistance * 0.01 : 100;
    const target = [
      transform.position[0] + basis.forward[0] * targetDistance,
      transform.position[1] + basis.forward[1] * targetDistance,
      transform.position[2] + basis.forward[2] * targetDistance,
    ];
    const record = {
      cameraId: camera.cameraId ?? toToken(camera.cameraName ?? 'Camera'),
      cameraName: camera.cameraName ?? camera.cameraId ?? 'Camera',
      cameraSourceType: camera.cameraSourceType ?? 'CameraActor',
      cameraGuid: deterministicGuid32('camera', camera.cameraId ?? camera.cameraName ?? 'Camera'),
      region: regionForRecord(camera),
      position: roundAll(transform.position),
      target: roundAll(target),
      up: roundAll(normalizeVector(basis.up, [0, 1, 0])),
      forward: roundAll(normalizeVector(basis.forward, [0, 0, -1])),
      fovYRadians: round(fovY),
      nearZ: round((camera.nearClipPlane ?? 10) * 0.01),
      farZ: round((camera.farClipPlane ?? 50_000) * 0.01),
      aspectRatio: round(camera.aspectRatio ?? 16 / 9, 6),
      fieldOfViewDegrees: round(camera.fieldOfViewDegrees ?? (fovY * 180) / Math.PI, 6),
    };
    if (typeof camera.focalLengthMm === 'number' && camera.focalLengthMm > 0) {
      record.focalLengthMm = round(camera.focalLengthMm, 4);
      record.aperture = round(camera.aperture ?? 2.8, 4);
    }
    return record;
  });
  return {
    document: {
      $type: 'FBenchmarkCameraSet',
      $version: 1,
      worldName,
      worldGuid: deterministicGuid32('world', worldName),
      cameras,
    },
    cameraCount: cameras.length,
  };
}

function lightComponentType(lightType) {
  switch (lightType) {
    case 'Directional':
      return 'FDirectionalLightComponent';
    case 'Spot':
      return 'FSpotLightComponent';
    case 'Rect':
      return 'FRectLightComponent';
    case 'Sky':
      return 'FSkyLightComponent';
    default:
      return 'FPointLightComponent';
  }
}

function buildLightComponent(light) {
  const component = {
    $type: lightComponentType(light.lightType),
    intensityLumens: round(light.intensityLumens ?? 0, 4),
    colorKelvin: round(light.temperatureKelvin ?? 6500, 4),
    color: roundAll(light.color ?? [1, 1, 1]),
    attenuationRadius: round((light.attenuationRadius ?? 1000) * 0.01, 4),
    bCastShadow: light.castShadow !== false,
    bAffectsWorld: light.affectsWorld !== false,
    volumetricScatteringIntensity: round(light.volumetricScatteringIntensity ?? 1, 4),
  };
  if (light.lightType === 'Spot') {
    component.innerConeAngle = round(light.innerConeAngle ?? 0, 4);
    component.outerConeAngle = round(light.outerConeAngle ?? 44, 4);
  }
  if (light.lightType === 'Rect') {
    component.sourceRadius = round(light.sourceRadius ?? 0, 4);
    component.sourceWidth = round(light.sourceWidth ?? 0, 4);
  }
  return component;
}

/**
 * Emit the Wave A world: `.mworld`, per-region entities and clusters, data layers, benchmark cameras.
 *
 * @param {object} request
 * @param {object} request.world parsed `world.json`
 * @param {Map<string, object>} [request.meshIndex]
 * @param {Map<string, object>} [request.materialIndex]
 * @param {string} [request.worldName]
 * @param {string} [request.licensePoolType]
 * @returns {{ files: Array<{ relativePath: string, document: object }>, stats: object }}
 */
export function emitWaveAWorld(request) {
  const { world } = request;
  const meshIndex = request.meshIndex ?? new Map();
  const materialIndex = request.materialIndex ?? new Map();
  const worldName = toToken(request.worldName ?? world.worldName ?? 'World', 'World');
  const files = [];
  // Two source records can legitimately share a display name (every light component is called
  // `LightComponent0`), and the artifact path is derived from that name. A silently overwritten
  // `.mentity` would lose an entity, so every emitted path is made unique here as a last line of
  // defence, independently of how well the exporter named its records.
  const usedPaths = new Set();
  const uniquePath = (relativePath) => {
    if (!usedPaths.has(relativePath)) {
      usedPaths.add(relativePath);
      return relativePath;
    }
    const suffix = relativePath.lastIndexOf('.');
    const stem = suffix >= 0 ? relativePath.slice(0, suffix) : relativePath;
    const extension = suffix >= 0 ? relativePath.slice(suffix) : '';
    let index = 2;
    let candidate = `${stem}_${index}${extension}`;
    while (usedPaths.has(candidate)) {
      index += 1;
      candidate = `${stem}_${index}${extension}`;
    }
    usedPaths.add(candidate);
    return candidate;
  };
  const worldBounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  let entityCount = 0;
  let clusterCount = 0;
  let layerCount = 0;

  const entityByPath = new Map();

  // ── Actors -> .mentity ─────────────────────────────────────────────────────────────────────
  for (const actor of [...(world.actors ?? [])].sort(byNameThenGuid)) {
    const transform = ueTransformToMaho(actor.transform ?? {});
    const bounds = actorBoundsMaho(actor);
    mergeBounds(worldBounds, bounds);
    const region = regionForRecord(actor);
    const displayName = actor.actorName ?? actor.actorGuid ?? 'Actor';
    const entityGuid = actor.actorGuid ?? deterministicGuid32('entity', displayName);
    const components = [];
    if (typeof actor.meshId === 'string' && actor.meshId.length > 0) {
      components.push({
        $type: 'FMeshRenderComponent',
        meshAssetGuid: meshGuidFor(actor.meshId, meshIndex),
        materialSlotGuids: (actor.materialIds ?? []).map((materialId) => materialGuidFor(materialId, materialIndex)),
        bCastShadow: actor.castShadow !== false,
        bVisible: actor.bVisible !== false,
      });
    }
    const document = {
      $type: 'FEntityDocument',
      $version: 1,
      entityGuid,
      displayName,
      region,
      gridName: actor.gridName ?? gridNameForBounds(bounds),
      worldBounds: bounds,
      dataLayers: [...(actor.dataLayers ?? [])].sort(),
      parentGuid: '',
      revision: 1,
      transform: {
        translation: roundAll(transform.position),
        rotation: roundAll(transform.rotationEuler.map(degrees)),
        scale: roundAll(transform.scale),
      },
      components: components.sort(byTypeName),
      tags: [...(actor.tags ?? [])].sort(),
    };
    const relativePath = `Content/Worlds/${worldName}/Regions/${region}/Entities/ent_${entityGuid.slice(0, 8)}_${safeFileStem(displayName, 'Actor')}.mentity`;
    files.push({ relativePath: uniquePath(relativePath), document });
    entityByPath.set(relativePath, document);
    entityCount += 1;
  }

  // ── Lights -> .mentity (component vocabulary of the OFPA format) ──────────────────────────
  for (const light of [...(world.lights ?? [])].sort(byNameThenGuid)) {
    const transform = ueTransformToMaho(light.transform ?? {});
    const radius = Math.max(1, (light.attenuationRadius ?? 1000) * 0.01);
    const bounds = {
      min: roundAll([transform.position[0] - radius, transform.position[1] - radius, transform.position[2] - radius]),
      max: roundAll([transform.position[0] + radius, transform.position[1] + radius, transform.position[2] + radius]),
    };
    mergeBounds(worldBounds, bounds);
    const region = regionForRecord(light);
    const displayName = light.lightName ?? light.lightId ?? 'Light';
    const entityGuid = deterministicGuid32('light', light.lightId ?? displayName);
    files.push({
      relativePath: uniquePath(`Content/Worlds/${worldName}/Regions/${region}/Entities/ent_${entityGuid.slice(0, 8)}_${safeFileStem(displayName, 'Light')}.mentity`),
      document: {
        $type: 'FEntityDocument',
        $version: 1,
        entityGuid,
        displayName,
        region,
        gridName: 'Landmark',
        worldBounds: bounds,
        dataLayers: [...(light.dataLayers ?? [])].sort(),
        parentGuid: '',
        revision: 1,
        transform: {
          translation: roundAll(transform.position),
          rotation: roundAll(transform.rotationEuler.map(degrees)),
          scale: roundAll(transform.scale),
        },
        components: [buildLightComponent(light)],
        tags: ['light', String(light.lightType ?? 'Point').toLowerCase()],
      },
    });
    entityCount += 1;
  }

  // ── HISM / foliage clusters -> .mcluster ──────────────────────────────────────────────────
  const clusterSources = [
    ...(world.hismClusters ?? []).map((cluster) => ({ ...cluster, clusterSourceType: 'HISM' })),
    ...(world.foliageClusters ?? []).map((cluster) => ({ ...cluster, clusterSourceType: 'Foliage' })),
  ].sort((left, right) => (left.clusterId < right.clusterId ? -1 : left.clusterId > right.clusterId ? 1 : 0));

  for (const cluster of clusterSources) {
    const region = regionForRecord(cluster);
    const displayName = cluster.clusterName ?? cluster.clusterId ?? 'Cluster';
    const clusterGuid = cluster.clusterId ?? deterministicGuid32('cluster', displayName);
    const instances = [];
    const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    const sortedInstances = [...(cluster.instances ?? [])].sort((left, right) => {
      const leftKey = `${left.location?.[0]},${left.location?.[1]},${left.location?.[2]}`;
      const rightKey = `${right.location?.[0]},${right.location?.[1]},${right.location?.[2]}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
    sortedInstances.forEach((instance, localId) => {
      const transform = ueTransformToMaho(instance);
      instances.push({
        localId,
        transform: {
          translation: roundAll(transform.position),
          rotation: roundAll(transform.rotationEuler.map(degrees)),
          scale: roundAll(transform.scale),
        },
      });
      const size = Math.max(0.25, Math.abs(instance.boundsRadius ?? 50) * 0.01);
      mergeBounds(bounds, {
        min: [transform.position[0] - size, transform.position[1] - size, transform.position[2] - size],
        max: [transform.position[0] + size, transform.position[1] + size, transform.position[2] + size],
      });
    });
    if (instances.length === 0) {
      const fallback = ueTransformToMaho(cluster.transform ?? {});
      mergeBounds(bounds, {
        min: [fallback.position[0] - 1, fallback.position[1] - 1, fallback.position[2] - 1],
        max: [fallback.position[0] + 1, fallback.position[1] + 1, fallback.position[2] + 1],
      });
    }
    mergeBounds(worldBounds, bounds);
    const generatorSeed = cluster.scatterSeed ?? 0;
    const areaHectares = Math.max(
      0.0001,
      ((bounds.max[0] - bounds.min[0]) * (bounds.max[2] - bounds.min[2])) / 10_000,
    );
    files.push({
      relativePath: uniquePath(`Content/Worlds/${worldName}/Regions/${region}/Clusters/cls_${safeFileStem(displayName, 'Cluster')}.mcluster`),
      document: {
        $type: 'FClusterDocument',
        $version: 1,
        clusterGuid: String(clusterGuid).replace(/[^0-9a-f]/gi, '').length === 32 ? String(clusterGuid) : deterministicGuid32('cluster', clusterGuid),
        displayName,
        region,
        gridName: 'SmallProps',
        dataLayers: [...(cluster.dataLayers ?? [])].sort(),
        revision: 1,
        generator: {
          generatorType: cluster.clusterSourceType === 'Foliage' ? 'PointScatter' : 'ExportedInstances',
          seed: generatorSeed,
          densityPerHectare: round(instances.length / areaHectares, 4),
          regionBox: { min: bounds.min, max: bounds.max },
        },
        assets: [{ assetGuid: meshGuidFor(cluster.meshId, meshIndex), weight: 1 }],
        instances,
        determinism: { generatorVersion: 1, hashAlgorithm: 'fnv1a64-pair' },
      },
    });
    clusterCount += 1;
  }

  // ── Data layers -> .mlayer (one document per layer, deterministic bit assignment) ─────────
  const dataLayers = assignLayerBits(world.dataLayers ?? []);
  for (const layer of dataLayers) {
    files.push({
      relativePath: uniquePath(`Content/Worlds/${worldName}/Layers/${safeFileStem(layer.layerName, 'DL_Default')}.mlayer`),
      document: {
        $type: 'FDataLayerDocument',
        $version: 1,
        layerGuid: deterministicGuid32('data-layer', layer.layerName),
        layerName: layer.layerName,
        usageType: layer.usageType ?? 'Runtime',
        layerBit: layer.layerBit,
        parentLayerName: layer.parentLayerName ?? '',
        initialStateType: layer.initialStateType ?? 'Activated',
        revision: 1,
        operations: [],
      },
    });
    layerCount += 1;
  }

  // ── `.mworld` world contract ─────────────────────────────────────────────────────────────
  const bounds = finalizeWorldBounds(worldBounds, world);
  const worldGuid = deterministicGuid32('world', worldName);
  const hlodLayers = [
    { layerName: 'HLOD0_Near', hlodLayerType: 'Instancing', level: 0, cellSize: 512, loadingRange: 2048, parentLayerIndex: 1, bSpatiallyLoaded: true },
    { layerName: 'HLOD1_Far', hlodLayerType: 'InstancedMeshMerge', level: 1, cellSize: 2048, loadingRange: 8192, parentLayerIndex: 2, bSpatiallyLoaded: true },
    { layerName: 'HLOD2_Skyline', hlodLayerType: 'MeshSimplify', level: 2, cellSize: 8192, loadingRange: 32_768, parentLayerIndex: -1, bSpatiallyLoaded: true },
  ];
  const grids = WORLD_GRIDS.map((grid) => ({
    gridName: grid.gridName,
    gridType: grid.gridType,
    cellSize: grid.cellSize,
    loadingRange: grid.loadingRange,
    origin: [0, 0],
    maxLevelCount: 0,
    blockOnSlowStreaming: false,
    enableZCulling: true,
    priority: grid.priority,
  })).sort((left, right) => (left.gridName < right.gridName ? -1 : left.gridName > right.gridName ? 1 : 0));
  const layerRecords = dataLayers
    .map((layer) => ({
      layerName: layer.layerName,
      usageType: layer.usageType ?? 'Runtime',
      layerBit: layer.layerBit,
      initialStateType: layer.initialStateType ?? 'Activated',
      parentLayerName: layer.parentLayerName ?? '',
      isExternalCap: layer.isExternalCap === true,
      priority: layer.priority ?? 0,
    }))
    .sort((left, right) => left.layerBit - right.layerBit);
  const lwc = {
    origin: [...LWC_DEFAULTS.origin],
    tileSize: LWC_DEFAULTS.tileSize,
    maxRelativeOffset: LWC_DEFAULTS.maxRelativeOffset,
    authoringPrecision: LWC_DEFAULTS.authoringPrecision,
  };
  const streaming = {
    unloadHysteresisRatio: 0.25,
    sourceQuantizationStep: 2,
    maxCellsPerUpdate: 8,
    timeBudgetMs: 1.5,
    dataLayerLogicType: 'Or',
  };
  const worldSchemaHash = fnv1a64Hex(
    stringifyCanonical({ grids, dataLayers: layerRecords, hlodLayers, lwc }),
  );
  const mworld = {
    $type: 'FWorldDocument',
    $version: 1,
    worldGuid,
    displayName: worldName,
    contentRoot: `Content/Worlds/${worldName}`,
    worldBounds: bounds,
    lwc,
    grids,
    dataLayers: layerRecords,
    hlodLayers,
    streaming,
    worldSchemaHash,
    sourceEngine: 'UE5.6',
    licensePoolType: request.licensePoolType ?? 'LocalBenchmarkOnly',
    worldFxPath: `WorldFX/${worldName}.mworldfx.json`,
  };
  files.push({ relativePath: `Content/Worlds/${worldName}/${worldName}.mworld`, document: mworld });

  // ── Benchmark cameras ────────────────────────────────────────────────────────────────────
  const benchmark = buildBenchmarkCameras(world);
  files.push({
    relativePath: `Content/Worlds/${worldName}/benchmark_cameras.json`,
    document: benchmark.document,
  });

  files.sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
  return {
    files,
    stats: {
      entityCount,
      clusterCount,
      layerCount,
      cameraCount: benchmark.cameraCount,
      worldBounds: bounds,
      worldSchemaHash,
    },
  };
}

function byTypeName(left, right) {
  return left.$type < right.$type ? -1 : left.$type > right.$type ? 1 : 0;
}

/**
 * Assign a unique `layerBit` to every data layer: runtime layers take the lowest free bits in name
 * order, editor layers are pinned to bit 63 (the documented convention).
 *
 * @param {object[]} dataLayers
 * @returns {object[]}
 */
export function assignLayerBits(dataLayers) {
  const sorted = [...dataLayers].sort((left, right) =>
    left.layerName < right.layerName ? -1 : left.layerName > right.layerName ? 1 : 0,
  );
  const used = new Set();
  for (const layer of sorted) {
    if (Number.isInteger(layer.layerBit)) {
      used.add(layer.layerBit);
    }
  }
  let cursor = 0;
  const output = [];
  for (const layer of sorted) {
    let layerBit = layer.layerBit;
    if (!Number.isInteger(layerBit)) {
      if ((layer.usageType ?? 'Runtime') === 'Editor') {
        layerBit = 63;
      } else {
        while (used.has(cursor)) {
          cursor += 1;
        }
        layerBit = cursor;
        cursor += 1;
      }
      used.add(layerBit);
    }
    output.push({ ...layer, layerBit });
  }
  return output;
}

function finalizeWorldBounds(bounds, world) {
  const fallback = { min: [-512, 0, -512], max: [512, 512, 512] };
  let min = Number.isFinite(bounds.min[0]) ? bounds.min.map((value) => round(value, 4)) : fallback.min;
  let max = Number.isFinite(bounds.max[0]) ? bounds.max.map((value) => round(value, 4)) : fallback.max;
  // A landscape patch extends far beyond the placed actors: fold its own extent in.
  const landscape = world.landscape ?? null;
  if (landscape !== null) {
    const location = positionToMaho(landscape.location ?? [0, 0, 0]);
    const scale = scaleToMaho(landscape.scale ?? [1, 1, 1]);
    // UE landscape scale is centimetres per quad; `quads` counts quads along the longest axis.
    const quads = (landscape.sectionSize ?? 63) * (landscape.componentCountX ?? 1);
    const half = Math.abs(quads * scale[0] * 0.01) / 2;
    min = [Math.min(min[0], location[0] - half), Math.min(min[1], location[1] - half), Math.min(min[2], location[2] - half)];
    max = [Math.max(max[0], location[0] + half), Math.max(max[1], location[1] + half), Math.max(max[2], location[2] + half)];
  }
  for (let axis = 0; axis < 3; axis += 1) {
    if (!(max[axis] > min[axis])) {
      max[axis] = min[axis] + 1;
    }
  }
  // Enforce the 40 km diagonal ceiling by expanding symmetrically only when the scene is smaller.
  const diagonal = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  if (diagonal > 40_000) {
    const shrink = 40_000 / diagonal;
    const center = [0, 1, 2].map((axis) => 0.5 * (min[axis] + max[axis]));
    min = [0, 1, 2].map((axis) => round(center[axis] + (min[axis] - center[axis]) * shrink, 4));
    max = [0, 1, 2].map((axis) => round(center[axis] + (max[axis] - center[axis]) * shrink, 4));
  }
  return { min, max };
}

/**
 * UE's own collision profile name for "this component never collides".
 *
 * `UCollisionProfile::NoCollision_ProfileName`
 * (`Engine/Source/Runtime/Engine/Classes/Engine/CollisionProfile.h:189`). A placed actor whose component
 * carries this profile declares, in UE's own vocabulary, that it must not take part in collision — which
 * is the per-INSTANCE half of the data the importer's collision bake reads (the per-MESH half is the
 * `collision` block of `meshes[]`).
 */
const NO_COLLISION_PROFILE_NAME = 'NoCollision';

/**
 * The collision surface ONE placed actor declares, in the manifest's own vocabulary.
 *
 * Returns an empty object when the actor says nothing, so an instance record stays exactly as it was
 * before the field existed and the importer inherits its mesh's collision mode. Only an EXPLICIT
 * `NoCollision` profile is forwarded: any other profile name (`BlockAll`, a project profile) is a
 * collision-CHANNEL configuration, not a collision-GEOMETRY statement, and mapping it to a trace flag
 * would be a guess.
 *
 * @param {object} actor
 * @returns {{ collisionType?: string }}
 */
function instanceCollisionOverride(actor) {
  return actor?.collisionProfileName === NO_COLLISION_PROFILE_NAME ? { collisionType: 'NoCollision' } : {};
}

/**
 * Emit the host-side binding plan for one converted scene.
 *
 * The Bundle's mesh/texture/material identities are deterministic hashes the bridge itself owns. A
 * live Maho host, however, keys assets by the guids its own DCC importer minted, so the `.mscene` the
 * bridge writes cannot be loaded verbatim: somebody has to translate "bridge mesh -> imported mesh".
 * That translation is this document - per entity, the `.glb` to import, the visible albedo PNG to
 * import and bind, the exact Maho-space transform, and the camera stations worth shooting - so the
 * `load-into-maho` step never has to guess.
 *
 * @param {object} request
 * @param {object} request.world parsed `world.json`
 * @param {Array<object>} [request.meshStats] `conversion_report.json` mesh entries
 * @param {Map<string, object>} [request.materialIndex]
 * @param {Array<object>} [request.textureStats] `conversion_report.json` texture entries
 * @param {string} [request.sceneName]
 * @returns {{ document: object, stats: object }}
 */
export function emitSceneBindingPlan(request) {
  const { world } = request;
  const sceneName = request.sceneName ?? world.worldName ?? 'Scene';
  const meshById = new Map((request.meshStats ?? []).map((entry) => [entry.meshId, entry]));
  const texturePathByGuid = new Map(
    (request.textureStats ?? []).map((entry) => [entry.textureGuid, entry.relativePath]),
  );
  const materialIndex = request.materialIndex ?? new Map();

  const meshes = [...(request.meshStats ?? [])]
    .sort((left, right) => (left.meshId < right.meshId ? -1 : left.meshId > right.meshId ? 1 : 0))
    .map((entry) => ({
      meshId: entry.meshId,
      meshName: entry.meshName,
      glbPath: entry.relativePath,
      unitType: entry.unitType ?? 'Meter',
      unitScaleToMeters: entry.unitScaleToMeters ?? 1,
      boundsMeters: entry.boundsMeters ?? null,
      slots: (entry.materialSlots ?? []).map((slot) => {
        const material = materialIndex.get(slot.materialId) ?? null;
        return {
          slotIndex: slot.slotIndex,
          materialId: slot.materialId ?? '',
          albedoTextureGuid: material?.albedoTextureGuid ?? '0'.repeat(32),
          albedoPng: texturePathByGuid.get(material?.albedoTextureGuid) ?? null,
        };
      }),
    }));

  const entities = [];
  for (const actor of [...(world.actors ?? [])].sort(byNameThenGuid)) {
    const mesh = meshById.get(actor.meshId) ?? null;
    if (mesh === null) {
      continue;
    }
    const transform = ueTransformToMaho(actor.transform ?? {});
    const materialIds = actor.materialIds ?? [];
    const slots = (mesh.materialSlots ?? []).map((slot, index) => {
      const materialId = materialIds[index] ?? materialIds[0] ?? slot.materialId ?? '';
      const material = materialIndex.get(materialId) ?? null;
      const albedoGuid = material?.albedoTextureGuid ?? '0'.repeat(32);
      return {
        slotIndex: slot.slotIndex ?? index,
        materialId,
        albedoTextureGuid: albedoGuid,
        albedoPng: texturePathByGuid.get(albedoGuid) ?? null,
      };
    });
    entities.push({
      entityGuid: actor.actorGuid ?? deterministicGuid32('entity', actor.actorName ?? 'Actor'),
      displayName: actor.actorName ?? 'Actor',
      meshId: actor.meshId,
      meshName: mesh.meshName,
      glbPath: mesh.relativePath,
      slotCount: Math.max(1, slots.length),
      slots,
      // No tint is invented for an art asset: the visible colour comes from the baked albedo texture,
      // and a synthetic orange/blue tint on top of it is exactly what makes a real level look wrong.
      baseColor: [1, 1, 1, 1],
      boundsMeters: mesh.boundsMeters ?? null,
      position: roundAll(transform.position),
      rotationEuler: roundAll(transform.rotationEuler),
      scale: roundAll(transform.scale),
    });
  }

  const cameras = (request.benchmarkCameras ?? []).map((camera) => ({
    cameraId: camera.cameraId,
    position: roundAll(camera.position ?? [0, 0, 0]),
    target: roundAll(camera.target ?? [0, 0, -1]),
    up: roundAll(camera.up ?? [0, 1, 0]),
    fovYRadians: round(camera.fovYRadians ?? (60 * Math.PI) / 180),
  }));

  const bounds = request.worldBounds ?? null;
  const document = {
    $type: 'FSceneBindingPlan',
    $version: 1,
    sceneName,
    meshCount: meshes.length,
    entityCount: entities.length,
    worldBounds: bounds,
    meshes,
    entities,
    cameras,
  };
  return {
    document,
    stats: {
      meshCount: meshes.length,
      entityCount: entities.length,
      entitiesWithAlbedo: entities.filter((entity) => entity.slots.some((slot) => slot.albedoPng !== null)).length,
      cameraCount: cameras.length,
    },
  };
}

/**
 * Emit one `FWorldFxDocument` file record.
 *
 * @param {string} worldName
 * @param {object} document
 * @returns {{ relativePath: string, document: object }}
 */
export function worldFxFile(worldName, document) {
  const token = toToken(worldName, 'World');
  return {
    relativePath: `Content/Worlds/${token}/WorldFX/${token}.mworldfx.json`,
    document,
  };
}

/**
 * Convert `world.json.playerStarts[]` into Maho-space spawn points.
 *
 * @param {object} world
 * @returns {Array<{ playerStartId: string, name: string, position: number[], forward: number[], yawRadians: number }>}
 */
export function buildPlayerStarts(world) {
  const records = [];
  for (const entry of world?.playerStarts ?? []) {
    const transform = ueTransformToMaho(entry.transform ?? {});
    const basis = cameraBasisFromQuaternion(transform.quaternion);
    const forward = normalizeVector(basis.forward, [0, 0, -1]);
    records.push({
      playerStartId: entry.playerStartId ?? toToken(entry.playerStartName ?? 'PlayerStart'),
      name: entry.playerStartName ?? entry.playerStartId ?? 'PlayerStart',
      playerStartClassType: entry.playerStartClassType ?? 'PlayerStart',
      region: regionForRecord(entry),
      position: roundAll(transform.position),
      forward: roundAll(forward),
      yawRadians: round(Math.atan2(-forward[0], -forward[2])),
    });
  }
  return records.sort((left, right) => (left.playerStartId < right.playerStartId ? -1 : left.playerStartId > right.playerStartId ? 1 : 0));
}

/** Maho-space half extent (metres) assumed for one instanced-mesh record that carries no radius. */
const DEFAULT_INSTANCE_RADIUS_CM = 50;

function instanceBoundsAround(position, radiusCm) {
  const half = Math.max(0.25, Math.abs(radiusCm ?? DEFAULT_INSTANCE_RADIUS_CM) * 0.01);
  return {
    min: roundAll([position[0] - half, position[1] - half, position[2] - half]),
    max: roundAll([position[0] + half, position[1] + half, position[2] + half]),
  };
}

function materialNameOf(materialsDocument, materialId) {
  for (const master of materialsDocument.masterMaterials ?? []) {
    if (master.materialId === materialId) {
      return master.materialName ?? materialId;
    }
  }
  for (const instance of materialsDocument.materialInstances ?? []) {
    if (instance.materialInstanceId === materialId) {
      return instance.materialInstanceName ?? materialId;
    }
  }
  return materialId ?? '';
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function colorOrNull(value, length = 3) {
  if (!Array.isArray(value) || value.length < length) {
    return null;
  }
  const components = value.slice(0, length).map((entry) => finiteOrNull(entry));
  return components.every((entry) => entry !== null) ? components : null;
}

function materialRecordById(materialsDocument, materialId) {
  const master = (materialsDocument.masterMaterials ?? []).find((entry) => entry.materialId === materialId);
  if (master !== undefined) {
    return { record: master, isInstance: false };
  }
  const instance = (materialsDocument.materialInstances ?? []).find(
    (entry) => entry.materialInstanceId === materialId,
  );
  if (instance !== undefined) {
    return { record: instance, isInstance: true };
  }
  return { record: null, isInstance: false };
}

/** Neutral stylized defaults, mirrored from `ue_material_extractor.py` (an unabridged UE project). */
export const MAHO_STYLIZED_DEFAULTS = Object.freeze({
  shadowTint: Object.freeze([0.35, 0.38, 0.48]),
  directLightScale: 1,
  shadowDirectLightScale: 0.5,
  toonRampHardness: 1,
  uvTiling: Object.freeze([1, 1]),
  emissiveIntensity: 1,
});

/**
 * Neutral PBR factor defaults.
 *
 * `textureDrivenFactor` is the only correct neutral for a channel a texture authors: the surface
 * evaluates `roughnessFactor * ORM.g` / `metallicFactor * ORM.b`, so the previous `0.0` metallic
 * default multiplied every packed metal channel to zero and turned all pipework / steel beams /
 * painted plate into matte plastic. A plain material without such a texture keeps `0.6` / `0.0`.
 */
export const MAHO_PBR_FACTOR_DEFAULTS = Object.freeze({
  roughnessFactor: 0.6,
  metallicFactor: 0,
  textureDrivenFactor: 1,
});

/** Vector parameter name fragments that disqualify a value from being the base colour. */
const BASE_COLOR_VECTOR_EXCLUDED_PATTERNS = Object.freeze([
  'shadow', 'emissive', 'vertexemissive', 'mask', 'breakface', 'distort', 'noise', 'foam',
  'normal', 'opacity', 'height', 'specular',
]);

/**
 * Base-colour vector parameter patterns, most specific first.
 *
 * `colorglass` is the vector a translucent glass master (`M_BaseGlass`, `M_Glass`, `MI_BaseGlass02/04`)
 * tints its pane with; it is ranked before the generic `color` / `tint` tier so a glass keeps the real
 * RGB its artist authored instead of collapsing to the default white.
 */
const BASE_COLOR_VECTOR_PATTERNS = Object.freeze([
  'basecolormultiply', 'basecolor', 'tintcolor', 'rbasecolortint', 'grasscolor', 'colorglass',
  'maintex', 'albedo', 'diffuse', 'color', 'tint',
]);

/**
 * The three-tone paint channels of a realistic industrial master (`M_3ColorsMaskBase` names them
 * `ColorA` / `ColorB` / `ColorC`; some projects spell them `Color A`).
 *
 * They are a SECONDARY tint: a spelled-out `BaseColor` / `Color` / `Tint` always outranks them (so a
 * `ColorA` can never replace an authored main colour), but they still beat the default pure white —
 * which is what keeps `MI_ConcretePillar_Painted01` / `MI_MetalWall_Painted_02` in their real paint
 * colour instead of collapsing to white.
 */
const BASE_COLOR_TONE_PATTERNS = Object.freeze(['colora', 'colorb', 'colorc', 'colord']);

/** Priority offset that ranks every tone channel below the last named base-colour pattern. */
const BASE_COLOR_TONE_PRIORITY_OFFSET = 100;

const SHADOW_TINT_PATTERNS = Object.freeze(['中分阴影颜色', '侧边阴影', 'shadowcolor', 'shadowtint']);
const TOON_RAMP_HARDNESS_PATTERNS = Object.freeze([
  'ndotl阴影强度', '实时阴影软硬', 'toonramphardness', 'shadowhardness', 'shadowscale',
]);
const UV_TILING_X_PATTERNS = Object.freeze(['basecolortillingx', 'basecolortilingx', 'uvtilingx', 'tilingx']);
const UV_TILING_Y_PATTERNS = Object.freeze(['basecolortillingy', 'basecolortilingy', 'uvtilingy', 'tilingy']);
const EMISSIVE_INTENSITY_PATTERNS = Object.freeze([
  'emissiveintensity', 'emissiveintesity', 'emissivelevel', 'emissionintensity', 'emissionlevel',
  'emissivepower', 'emissivestrength', 'emissivescale',
]);

/**
 * Shorthand base-colour parameter names of a realistic industrial master material.
 *
 * `BC` / `B_C` compact to `bc`, `Base` to `base`, and `BC/A` (the colour+alpha pair a decal master
 * binds, e.g. `M_StyleDecals01`) compacts to `bca`. They are all the SAME absolute-primary tier: a
 * `BC/A` slot is the visible colour map with its own alpha, not a secondary channel.
 */
const BASE_COLOR_SHORT_PARAMETER_NAMES = Object.freeze(['bc', 'bca', 'base']);

/** Score of a shorthand base-colour name: the same absolute-primary tier as `basecolor` / `albedo`. */
const BASE_COLOR_SHORT_PARAMETER_PRIORITY = 94;

/**
 * Collect the vector / scalar parameters of one material through its whole parent chain.
 *
 * Child overrides win; the first definition of a name is kept. This is what lets an old Bundle
 * (which only carries `scalarOverrides` / `vectorOverrides` / `textureOverrides`) be re-derived on
 * the conversion side without re-exporting it from the editor.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {number} [depth]
 * @param {{ vectors: Map<string, number[]>, scalars: Map<string, number> }} [accumulator]
 * @returns {{ vectors: Map<string, number[]>, scalars: Map<string, number> }}
 */
export function collectMaterialParameters(materialsDocument, materialId, depth = 0, accumulator = null) {
  const state = accumulator ?? { vectors: new Map(), scalars: new Map() };
  if (depth > 8) {
    return state;
  }
  const { record, isInstance } = materialRecordById(materialsDocument, materialId);
  if (record === null) {
    return state;
  }
  const vectorEntries = [...(record.vectorOverrides ?? []), ...(record.vectorParameters ?? [])];
  for (const entry of vectorEntries) {
    const key = compactMaterialName(entry?.name);
    if (key.length === 0 || state.vectors.has(key)) {
      continue;
    }
    const components = colorOrNull(entry?.value, 3);
    if (components !== null) {
      state.vectors.set(key, components);
    }
  }
  const scalarEntries = [...(record.scalarOverrides ?? []), ...(record.scalarParameters ?? [])];
  for (const entry of scalarEntries) {
    const key = compactMaterialName(entry?.name);
    if (key.length === 0 || state.scalars.has(key)) {
      continue;
    }
    const value = finiteOrNull(entry?.value);
    if (value !== null) {
      state.scalars.set(key, value);
    }
  }
  if (isInstance) {
    collectMaterialParameters(materialsDocument, record.parentMaterialId, depth + 1, state);
  }
  return state;
}

/**
 * First parameter of one map whose compact name matches a pattern (patterns are tried in order).
 *
 * @param {Map<string, any>} parameters
 * @param {string[]} patterns
 * @param {string[]} [exclude]
 * @returns {any}
 */
function findParameter(parameters, patterns, exclude = []) {
  const keys = [...parameters.keys()].sort();
  for (const pattern of patterns) {
    for (const key of keys) {
      if (!key.includes(pattern)) {
        continue;
      }
      if (exclude.some((token) => key.includes(token))) {
        continue;
      }
      return parameters.get(key);
    }
  }
  return null;
}

/**
 * The visible base-colour tint, merged across `BaseColor_Multiply` / `Color` / `TintColor`.
 *
 * An all-zero candidate is never used (an unset parameter must not wipe the white base), and a white
 * `BaseColor_Multiply` does not hide a coloured `Color` parameter (coloured / blockout materials).
 *
 * @param {Map<string, number[]>} vectors
 * @returns {number[] | null}
 */
export function pickBaseColorFactor(vectors) {
  const candidates = [];
  for (const key of [...vectors.keys()].sort()) {
    if (BASE_COLOR_VECTOR_EXCLUDED_PATTERNS.some((token) => key.includes(token))) {
      continue;
    }
    const rgb = vectors.get(key);
    if (!Array.isArray(rgb) || rgb.length < 3) {
      continue;
    }
    if (rgb.every((component) => Math.abs(component) <= 1e-6)) {
      continue;
    }
    let priority = BASE_COLOR_VECTOR_PATTERNS.length;
    for (let index = 0; index < BASE_COLOR_VECTOR_PATTERNS.length; index += 1) {
      if (key.includes(BASE_COLOR_VECTOR_PATTERNS[index])) {
        priority = index;
        break;
      }
    }
    // `ColorA` / `ColorB` / `ColorC` (the three-tone paint channels) must beat the default white but
    // stay BELOW every named base colour: demote them to their own tier unless they are themselves an
    // explicit `BaseColorA` override.
    if (!key.includes('basecolor')) {
      const toneIndex = BASE_COLOR_TONE_PATTERNS.findIndex((pattern) => key.endsWith(pattern));
      if (toneIndex >= 0) {
        priority = BASE_COLOR_TONE_PRIORITY_OFFSET + toneIndex;
      }
    }
    if (priority === BASE_COLOR_VECTOR_PATTERNS.length) {
      continue;
    }
    candidates.push({ priority, rgb });
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((left, right) => left.priority - right.priority);
  const first = candidates[0].rgb;
  if (first.every((component) => component >= 0.999)) {
    const coloured = candidates.find((entry) => !entry.rgb.every((component) => component >= 0.999));
    if (coloured !== undefined) {
      return [coloured.rgb[0], coloured.rgb[1], coloured.rgb[2], 1];
    }
  }
  return [first[0], first[1], first[2], 1];
}

/**
 * Scalar parameter names that carry a surface's OVERALL opacity, most specific first.
 *
 * A realistic industrial glass master (`M_BaseGlass`, `M_Glass`, `MI_BaseGlass02/04`) stores its
 * translucency in `Opacity` or `OPS` — never in the colour vector — so ignoring these scalars is what
 * painted every window, lamp shade and bottle as an opaque brick.
 */
export const TRANSLUCENT_OPACITY_SCALAR_PATTERNS = Object.freeze(['opacity', 'ops', 'glassopacity', 'alpha']);

/**
 * Scalars that contain an opacity token but are NOT the surface opacity.
 *
 * `opacitylevel` is UE's DECAL convention (`M_DecalMapMaster`'s "how strong is this stain" knob, e.g.
 * `MI_Decal_FloorTraces1` at `2.0`): it MULTIPLIES the authored coverage, so reading it as the surface
 * alpha would clamp `2.0` down to `1.0` and read a `0.4` as "this decal is 40 % transparent" instead of
 * "paint it at 40 % strength". It is emitted as its own `opacityLevel` field instead.
 */
const TRANSLUCENT_OPACITY_EXCLUDED_SCALARS = Object.freeze([
  'opacitymask', 'opacitymaskclip', 'opacityclip', 'alphacutoff', 'cloudopacity', 'fresnel',
  'opacitylevel',
]);

// ── W3-R4: the FABRICATED opacity is gone ────────────────────────────────────────────────────────
//
// Two constants used to live here and both are DELETED, on purpose and permanently:
//
//   `TRANSLUCENT_MIN_OPACITY = 0.05` -- a "keep the pane drawable" FLOOR that rewrote the authored value
//   (an author who writes `Opacity = 0` for an invisible pane got `0.05`). A surface's transparency is
//   author data; a converter must not silently improve it.
//
//   `TRANSLUCENT_DEFAULT_GLASS_OPACITY = 0.38` + `GLASS_MATERIAL_NAME_PATTERN` -- the converter used to
//   recognise glass by MATERIAL NAME (`/glass|window|windscreen/`) and then stamp a "physically
//   plausible" opacity on it. A name is not a surface property, it is a localisation accident: every
//   `M_*Glass*` master got the same fabricated alpha whether it authored `Opacity = 0.30` or nothing at
//   all, and a window its artist deliberately authored as an OPAQUE pane could not be expressed at all.
//   Neither constant has an industrial source: UE's translucency IS the material's `Opacity` pin
//   (`MaterialExpressionScalarParameter` feeding the master's `Opacity` input) and UE renders whatever
//   value that pin holds -- including `1.0`.
//
// The rule that replaces them: opacity comes ONLY from the authored pin (`pickOpacityScalar`); a material
// that authors none keeps its authored `baseColorFactor[3]`, i.e. it renders opaque.

/**
 * The authored opacity scalar of one material.
 *
 * @param {Map<string, number>} scalars `collectMaterialParameters` scalar map
 * @returns {number | null} `null` when the material stores no opacity scalar at all
 */
export function pickOpacityScalar(scalars) {
  const raw = findParameter(scalars, TRANSLUCENT_OPACITY_SCALAR_PATTERNS, TRANSLUCENT_OPACITY_EXCLUDED_SCALARS);
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  // Alpha is DEFINED on [0, 1] (the value multiplies the colour's alpha in the blend), so an authored
  // out-of-domain scalar is brought into the domain. That is a unit normalisation, not a look fix: `0`
  // and `1` are both legal and are emitted verbatim.
  return Math.min(1, Math.max(0, raw));
}

/**
 * Resolve the alpha a Translucent / Additive material must be emitted with (`baseColorFactor[3]`).
 *
 * The ONE source is the material's authored opacity: an `Opacity` / `OPS` / `Alpha` scalar (the UE master
 * material pins that carry translucency). Nothing else may invent an alpha:
 *   - a material that authors `Opacity = 0.30` emits `0.30` verbatim;
 *   - a material that authors nothing returns `null`, and the caller keeps its authored
 *     `baseColorFactor[3]` -- i.e. an opaque surface. That is the honest outcome: a glass master with no
 *     opacity pin renders opaque because its AUTHOR did not say how transparent it is;
 *   - an albedo map whose own alpha channel carries the cutout needs no factor at all (a neutral `1.0`
 *     lets the texture own the alpha), which is exactly what `null` preserves.
 *
 * DELETED here: the `glass|window|windscreen` NAME regex and the `0.38` "physically plausible glass"
 * constant. Both fabricated a surface property from a material's NAME, so a renamed window became a
 * brick and a genuinely opaque window could not be authored. Neither had an industrial source: UE's own
 * translucency is the material's `Opacity` pin (`MaterialExpressionScalarParameter` -> the master's
 * `Opacity` input), and UE renders whatever value that pin holds, including `1.0`.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {{ blendModeType?: string }} [context]
 * @returns {number | null} the alpha to emit, or `null` when nothing must be overridden
 */
export function resolveMaterialOpacity(materialsDocument, materialId, context = {}) {
  const blendModeType = context.blendModeType ?? 'Opaque';
  // `Modulate` is a BLENDED surface too (UE's multiply recipe): it keeps the same opacity resolution the
  // material had when the bridge still folded it onto `Translucent`, so the puddles' authored alpha path
  // is byte-identical to the previous conversion.
  if (blendModeType !== 'Translucent' && blendModeType !== 'Additive' && blendModeType !== 'Modulate') {
    return null;
  }
  const { scalars } = collectMaterialParameters(materialsDocument, materialId);
  return pickOpacityScalar(scalars);
}

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// The standard UE SPRITE-SHEET / FLIPBOOK sub-UV contract (`Length` / `Height` / `SelectX` / `SelectY`)
// ══════════════════════════════════════════════════════════════════════════════════════════════════
//
// Almost every decal master in a realistic industrial project is ONE atlas image: `M_DecalMapMaster`,
// `M_DecalMap_DirtStains`, `M_TrainDecals01`, `M_StyleDecals01`. The artist selects the cell with four
// SCALAR parameters that UE's own `TextureSample` flipbook math consumes:
//
//   Length  columns of the sprite sheet (2, 4, 5, 20 ...)
//   Height  rows of the sprite sheet   (1, 2, 4, 5 ...)
//   SelectX 1-based COLUMN index      (so `(SelectX - 1) / Length` is the U offset)
//   SelectY 1-based ROW index         (so `(SelectY - 1) / Height` is the V offset, measured from the
//                                      TOP of the image -- texture V == 0 -- which is UE's own row order)
//   CellSizeX / CellSizeY  the size of one cell as a FRACTION of the sheet, normally 1.0 (a `0.5` would
//                          mean "only use the middle half of the cell", which is a legal but rare trim)
//
// The runtime therefore needs `uvSubRect = [offsetU, offsetV, scaleU, scaleV]` and samples
// `atlasUv = uvSubRect.xy + uv * uvSubRect.zw`. Emitting it ONLY where an atlas really exists keeps every
// non-atlas material's record byte-identical to the pre-SubUV conversion (the compatibility contract).
//
// `OpacityLevel` is the matching STRENGTH scalar (`MI_Decal_DirtStains1 = 1.3`,
// `MI_Decal_FloorTraces1 = 2.0`): a multiplier, never an alpha, which is why it is refused as a surface
// opacity above and shipped as its own field.

/** Compacted scalar names of the sprite-sheet grid. */
const SUBUV_LENGTH_NAMES = Object.freeze(['length', 'columns', 'columncount', 'subuvcolumns']);
const SUBUV_HEIGHT_NAMES = Object.freeze(['height', 'rows', 'rowcount', 'subuvrows']);
const SUBUV_SELECTX_NAMES = Object.freeze(['selectx', 'columnindex', 'subuvselectx']);
const SUBUV_SELECTY_NAMES = Object.freeze(['selecty', 'rowindex', 'subuvselecty']);
const SUBUV_CELLSIZEX_NAMES = Object.freeze(['cellsizex', 'subuvcellsizex']);
const SUBUV_CELLSIZEY_NAMES = Object.freeze(['cellsizey', 'subuvcellsizey']);

/** Compacted scalar name of the decal strength multiplier. */
const OPACITY_LEVEL_NAMES = Object.freeze(['opacitylevel', 'decalopacitylevel']);

/**
 * First finite scalar of `names` (in the given order), or `null`.
 *
 * @param {Map<string, number>} scalars
 * @param {string[]} names
 * @returns {number | null}
 */
function firstScalarOf(scalars, names) {
  for (const name of names) {
    const value = scalars.get(name);
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

/**
 * The sprite-sheet sub-rect of one material, or `null` when it samples a whole image.
 *
 * The four numbers are `[offsetU, offsetV, scaleU, scaleV]` in the SAME units the fragment stage samples
 * with, so the shader does one multiply-add and never re-derives a row / column from indices.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @returns {{ uvSubRect: number[], columns: number, rows: number, selectX: number, selectY: number } | null}
 */
export function resolveMaterialUvSubRect(materialsDocument, materialId) {
  const { scalars } = collectMaterialParameters(materialsDocument, materialId);
  const columns = firstScalarOf(scalars, SUBUV_LENGTH_NAMES);
  const rows = firstScalarOf(scalars, SUBUV_HEIGHT_NAMES);
  const rawColumns = columns === null ? 1 : Math.round(columns);
  const rawRows = rows === null ? 1 : Math.round(rows);
  // A grid of `1 x 1` (or a malformed `0`) IS the whole image: there is no sub-rect to emit.
  if (!(rawColumns > 1) && !(rawRows > 1)) {
    return null;
  }
  const gridColumns = Math.max(1, rawColumns);
  const gridRows = Math.max(1, rawRows);
  const selectX = Math.min(Math.max(Math.round(firstScalarOf(scalars, SUBUV_SELECTX_NAMES) ?? 1), 1),
    gridColumns);
  const selectY = Math.min(Math.max(Math.round(firstScalarOf(scalars, SUBUV_SELECTY_NAMES) ?? 1), 1),
    gridRows);
  // `CellSize` is the fraction of the SHEET one cell covers (1.0 by default). A `0` / negative value is
  // an unset parameter on some masters, so it degrades to "the whole cell" instead of an empty rect.
  const cellSizeXRaw = firstScalarOf(scalars, SUBUV_CELLSIZEX_NAMES) ?? 1;
  const cellSizeYRaw = firstScalarOf(scalars, SUBUV_CELLSIZEY_NAMES) ?? 1;
  const cellSizeX = cellSizeXRaw > 0 ? cellSizeXRaw : 1;
  const cellSizeY = cellSizeYRaw > 0 ? cellSizeYRaw : 1;
  const scaleU = cellSizeX / gridColumns;
  const scaleV = cellSizeY / gridRows;
  const offsetU = (selectX - 1) / gridColumns;
  // Row 1 is the TOP row, i.e. texture V == 0: UE's flipbook authors rows downwards through the image.
  const offsetV = (selectY - 1) / gridRows;
  return {
    uvSubRect: [round(offsetU, 6), round(offsetV, 6), round(scaleU, 6), round(scaleV, 6)],
    columns: gridColumns,
    rows: gridRows,
    selectX,
    selectY,
  };
}

/**
 * The `OpacityLevel` strength multiplier of one material, or `null` when it declares none.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @returns {number | null}
 */
export function resolveMaterialOpacityLevel(materialsDocument, materialId) {
  const { scalars } = collectMaterialParameters(materialsDocument, materialId);
  const value = firstScalarOf(scalars, OPACITY_LEVEL_NAMES);
  if (value === null || value < 0) {
    return null;
  }
  return round(Math.min(value, 8), 6);
}

/**
 * Marker that separates the two source texture ids inside a derived "albedo + baked alpha" texture id.
 *
 * A Masked mesh (chain-link fence, metal grating) keeps its real cutout in a SEPARATE `Mask` image
 * while its `..._BC` alpha channel is fully opaque. The bridge therefore mints a derived RGBA albedo
 * `<albedo>__alpha_<mask>` so the one colour-map slot the shader samples carries the real alpha —
 * without ever overwriting the shared `..._BC` PNG another opaque material still uses.
 */
export const DERIVED_ALPHA_TEXTURE_MARKER = '__alpha_';

/**
 * Build the id of the derived RGBA albedo of one `(albedo, mask)` pair.
 *
 * @param {string} albedoTextureId
 * @param {string} maskTextureId
 * @returns {string}
 */
export function makeDerivedAlphaTextureId(albedoTextureId, maskTextureId) {
  return `${albedoTextureId}${DERIVED_ALPHA_TEXTURE_MARKER}${maskTextureId}`;
}

/**
 * The plain albedo a derived alpha texture was baked from, or `null` for an ordinary texture id.
 *
 * @param {string} textureId
 * @returns {string | null}
 */
export function derivedAlphaSourceTextureId(textureId) {
  if (typeof textureId !== 'string' || textureId.length === 0) {
    return null;
  }
  const index = textureId.indexOf(DERIVED_ALPHA_TEXTURE_MARKER);
  if (index <= 0) {
    return null;
  }
  const source = textureId.slice(0, index);
  return source.length > 0 ? source : null;
}

/**
 * Marker that separates the sources inside a derived "three-colour mask albedo" texture id.
 *
 * A UE `M_3ColorsMaskBase` master paints a GREY `..._BC` map through a separate `Mask` image and
 * three `ColorA` / `ColorB` / `ColorC` vector parameters (`tinted = albedo * lerp(lerp(lerp(1, A, r),
 * B, g), C, b)`). The runtime samples one albedo texture and one `baseColorFactor`, so the bridge
 * mints a derived colour map `<albedo>__tint_<mask>__<digest>` per `(albedo, mask, colours)` triple —
 * the shared `..._BC` PNG is never rewritten.
 */
export const DERIVED_TINT_TEXTURE_MARKER = '__tint_';

/**
 * Build the id of the derived tinted albedo of one `(albedo, mask, colours)` triple.
 *
 * @param {string} albedoTextureId the texture whose RGB is being tinted
 * @param {string} maskTextureId the RGB mask that selects the three colours
 * @param {string} colorsDigest a stable digest of the three linear colour vectors
 * @returns {string}
 */
export function makeDerivedTintTextureId(albedoTextureId, maskTextureId, colorsDigest) {
  return `${albedoTextureId}${DERIVED_TINT_TEXTURE_MARKER}${maskTextureId}__${colorsDigest}`;
}

/**
 * Whether a texture id names a derived three-colour tint bake.
 *
 * @param {string} textureId
 * @returns {boolean}
 */
export function isDerivedTintTextureId(textureId) {
  return typeof textureId === 'string' && textureId.includes(DERIVED_TINT_TEXTURE_MARKER);
}

/**
 * The plain albedo a derived tint texture was baked from, or `null` for an ordinary texture id.
 *
 * @param {string} textureId
 * @returns {string | null}
 */
export function derivedTintSourceTextureId(textureId) {
  if (!isDerivedTintTextureId(textureId)) {
    return null;
  }
  const source = textureId.slice(0, textureId.indexOf(DERIVED_TINT_TEXTURE_MARKER));
  return source.length > 0 ? source : null;
}

/**
 * Marker that separates the source mask inside a derived "decal colour + alpha" texture id.
 *
 * A `MD_DeferredDecal` material frequently owns NO colour map: `M_DecalMapMaster` binds BaseColor to a
 * `Color` VECTOR and takes Opacity from a separate mask image. The runtime samples one albedo whose
 * alpha is the coverage, so the bridge mints `<mask>__decal_<digest>` — the authored colour baked into
 * RGB and the mask's coverage baked into A. The shared mask PNG is never rewritten.
 */
export const DERIVED_DECAL_TEXTURE_MARKER = '__decal_';

/**
 * Build the id of the derived decal albedo of one `(mask, colour)` pair.
 *
 * @param {string} maskTextureId
 * @param {string} coloursDigest a stable digest of the authored colour(s)
 * @returns {string}
 */
export function makeDerivedDecalTextureId(maskTextureId, coloursDigest) {
  return `${maskTextureId}${DERIVED_DECAL_TEXTURE_MARKER}${coloursDigest}`;
}

/**
 * Whether a texture id names a derived decal colour bake.
 *
 * @param {string} textureId
 * @returns {boolean}
 */
export function isDerivedDecalTextureId(textureId) {
  return typeof textureId === 'string' && textureId.includes(DERIVED_DECAL_TEXTURE_MARKER);
}

/**
 * The mask a derived decal albedo was baked from, or `null` for an ordinary texture id.
 *
 * @param {string} textureId
 * @returns {string | null}
 */
export function derivedDecalSourceTextureId(textureId) {
  if (!isDerivedDecalTextureId(textureId)) {
    return null;
  }
  const source = textureId.slice(0, textureId.indexOf(DERIVED_DECAL_TEXTURE_MARKER));
  return source.length > 0 ? source : null;
}

/** The one UE material domain whose colour is not carried by a `..._BC` map. */
export const DECAL_MATERIAL_DOMAIN_TYPE = 'MD_DEFERRED_DECAL';

/**
 * Parameter names of the three colour vectors of a `M_3ColorsMaskBase`-style master.
 *
 * The exporter compacts parameter names, so `ColorA`, `Color A` and `color_a` are all `colora`; the
 * lookup is therefore done on compacted keys and the three spellings need no separate table. Shared by
 * the three-colour albedo bake and the decal colour bake (both are re-exported by `bridge_pipeline`).
 */
export const THREE_COLOR_VECTOR_PARAMETER_KEYS = Object.freeze(['colora', 'colorb', 'colorc']);

/** Vector-parameter names (compacted) that carry a decal's single authored colour, in priority order. */
const DECAL_COLOUR_VECTOR_KEYS = Object.freeze(['color', 'decalcolor', 'basecolor', 'tintcolor', 'tint']);

/** `slotMap` keys through which the exporter records a decal's opacity / mask texture binding. */
const DECAL_MASK_SLOT_KEYS = Object.freeze(['Opacity', 'Alpha', 'OpacityMask', 'Mask']);

/** Texture-parameter name fragments that can name a decal mask when the slot map is absent. */
const DECAL_MASK_PARAMETER_TOKENS = Object.freeze(['opacity', 'alpha', 'mask']);

/**
 * Whether a material's `domainType` is the deferred-decal domain (tolerant to the `MD_` prefix and case).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isDecalDomainType(value) {
  const compact = compactMaterialName(value);
  return compact.includes('decal') && compact.includes('deferred');
}

/**
 * The independent mask texture id of one deferred-decal material, or `null`.
 *
 * The `slotMap` the exporter writes is the strongest evidence — `Opacity: {bindingType:
 * TextureParameter, textureId}` is UE's own resolved binding — so it is consulted first, then the raw
 * parameter lists by name. A normal map never qualifies, and neither does a colour map: baking a
 * `..._BC` image into the alpha channel would overwrite authored cutout data with colour.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @returns {string | null}
 */
export function resolveDecalMaskTextureId(materialsDocument, materialId) {
  const textureById = new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, texture]));
  const usable = (textureId) => {
    if (typeof textureId !== 'string' || textureId.length === 0) {
      return false;
    }
    const texture = textureById.get(textureId);
    if (texture === undefined || texture.isNormalMap === true) {
      return false;
    }
    return !isAlbedoTextureRecord(texture);
  };
  let current = materialId;
  for (let depth = 0; depth < 9 && typeof current === 'string' && current.length > 0; depth += 1) {
    const { record, isInstance } = materialRecordById(materialsDocument, current);
    if (record === null) {
      break;
    }
    const slotMap = record.slotMap ?? {};
    for (const key of DECAL_MASK_SLOT_KEYS) {
      const binding = slotMap[key];
      if (binding?.bindingType === 'TextureParameter' && usable(binding.textureId)) {
        return binding.textureId;
      }
    }
    for (const entry of [...(record.textureParameters ?? []), ...(record.textureOverrides ?? [])]) {
      const compact = compactMaterialName(entry?.name);
      if (compact.length === 0 || !DECAL_MASK_PARAMETER_TOKENS.some((token) => compact.includes(token))) {
        continue;
      }
      if (baseColorTexturePriority(entry?.name) > 0) {
        continue;
      }
      if (usable(entry?.textureId)) {
        return entry.textureId;
      }
    }
    current = isInstance ? record.parentMaterialId : null;
  }
  return null;
}

/**
 * Resolve the colour + mask bake of one `MD_DeferredDecal` material, or `null`.
 *
 * This is the answer to "39 decal materials reach the manifest with `albedoTextureId: null`": those
 * materials really have no colour map. Their colour is a `Color` vector (or `Color A/B/C` through an
 * `ID mask`) and their shape is a separate mask image, so the pair is baked into ONE RGBA albedo
 * (`<mask>__decal_<digest>`) that the runtime can sample.
 *
 * Returns `null` — i.e. the material legitimately keeps `albedoTextureId: null` — when it is not a
 * decal, when it owns no mask, or when it declares no colour vector at all (the pure normal-dent decals
 * `MI_MetalDents01/02`, whose only maps are a normal map and an alpha mask).
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @returns {{ textureId: string, maskTextureId: string, modeType: 'SingleColor'|'ThreeColorMask',
 *   color: number[]|null, colorA: number[]|null, colorB: number[]|null, colorC: number[]|null,
 *   coloursDigest: string } | null}
 */
export function resolveDecalColourBinding(materialsDocument, materialId) {
  const surface = resolveMaterialSurface(materialsDocument, materialId);
  if (!isDecalDomainType(surface.domainType)) {
    return null;
  }
  const maskTextureId = resolveDecalMaskTextureId(materialsDocument, materialId);
  if (maskTextureId === null) {
    return null;
  }
  const { vectors } = collectMaterialParameters(materialsDocument, materialId);
  const readVector = (key) => {
    const value = vectors.get(key);
    if (!Array.isArray(value) || value.length < 3) {
      return null;
    }
    const components = value.slice(0, 3).map((component) => finiteOrNull(component));
    if (!components.every((component) => component !== null)) {
      return null;
    }
    return components.map((component) => Math.max(0, component));
  };
  const threeColorKeys = THREE_COLOR_VECTOR_PARAMETER_KEYS.filter((key) => vectors.has(key));
  if (threeColorKeys.length >= 2) {
    const colorA = readVector('colora');
    const colorB = readVector('colorb');
    const colorC = readVector('colorc');
    const present = [colorA, colorB, colorC].filter((value) => value !== null);
    if (present.length >= 2) {
      const colours = {
        modeType: 'ThreeColorMask',
        color: null,
        colorA,
        colorB,
        colorC,
      };
      return withDecalTextureId(colours, maskTextureId);
    }
  }
  const colourKey = DECAL_COLOUR_VECTOR_KEYS.find((key) => readVector(key) !== null);
  if (colourKey === undefined) {
    return null;
  }
  const colour = readVector(colourKey);
  return withDecalTextureId(
    { modeType: 'SingleColor', color: colour, colorA: null, colorB: null, colorC: null },
    maskTextureId,
  );
}

/**
 * Attach the derived texture id (and the content digest it encodes) to one decal colour binding.
 *
 * @param {object} colours
 * @param {string} maskTextureId
 * @returns {object}
 */
function withDecalTextureId(colours, maskTextureId) {
  const coloursDigest = fnv1a64Hex(
    colours.modeType === 'ThreeColorMask'
      ? ['decal-colour-v1', colours.colorA, colours.colorB, colours.colorC]
      : ['decal-colour-v1', colours.color],
  ).slice(0, 12);
  return {
    ...colours,
    maskTextureId,
    coloursDigest,
    textureId: makeDerivedDecalTextureId(maskTextureId, coloursDigest),
  };
}

/**
 * Resolve every stylized / PBR surface field of one material: explicit exporter fields first, then
 * the raw parameter lists (which is what makes an OLD Bundle immediately benefit), then defaults.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {object} surface `resolveMaterialSurface` result
 * @returns {object}
 */
export function resolveMaterialStyle(materialsDocument, materialId, surface) {
  const { vectors, scalars } = collectMaterialParameters(materialsDocument, materialId);
  const uvX = findParameter(scalars, UV_TILING_X_PATTERNS);
  const uvY = findParameter(scalars, UV_TILING_Y_PATTERNS);
  let uvTiling = surface.uvTiling ?? null;
  if (uvTiling === null) {
    if (uvX !== null || uvY !== null) {
      uvTiling = [uvX ?? MAHO_STYLIZED_DEFAULTS.uvTiling[0], uvY ?? MAHO_STYLIZED_DEFAULTS.uvTiling[1]];
    } else {
      const vector = findParameter(vectors, ['uvtiling', 'tiling']);
      if (Array.isArray(vector) && vector.length >= 2) {
        uvTiling = [vector[0], vector[1]];
      }
    }
  }
  const emissiveVector = findParameter(vectors, ['emissivecolor', 'vertexemissive', 'emissive'], ['shadow']);
  return {
    baseColorFactor: surface.baseColorFactor ?? pickBaseColorFactor(vectors),
    emissiveFactor:
      surface.emissiveFactor ??
      (Array.isArray(emissiveVector) && emissiveVector.length >= 3 ? emissiveVector.slice(0, 3) : null),
    shadowTint: surface.shadowTint ?? findParameter(vectors, SHADOW_TINT_PATTERNS) ?? [...MAHO_STYLIZED_DEFAULTS.shadowTint],
    directLightScale:
      surface.directLightScale ?? findParameter(scalars, ['directlightscale'], ['shadow']) ?? MAHO_STYLIZED_DEFAULTS.directLightScale,
    shadowDirectLightScale:
      surface.shadowDirectLightScale ?? findParameter(scalars, ['shadowdirectlightscale']) ?? MAHO_STYLIZED_DEFAULTS.shadowDirectLightScale,
    toonRampHardness:
      surface.toonRampHardness ?? findParameter(scalars, TOON_RAMP_HARDNESS_PATTERNS) ?? MAHO_STYLIZED_DEFAULTS.toonRampHardness,
    uvTiling: uvTiling ?? [...MAHO_STYLIZED_DEFAULTS.uvTiling],
    emissiveIntensity:
      surface.emissiveIntensity ?? findParameter(scalars, EMISSIVE_INTENSITY_PATTERNS) ?? MAHO_STYLIZED_DEFAULTS.emissiveIntensity,
  };
}

/**
 * The editor white-box classification is NOT made here.
 *
 * `world.json` / `materials.json` carry it as two explicit booleans (`actors[].isBlockout`,
 * `hismClusters[].isBlockout`, `materials[].isBlockoutMaterial`) that the UE exporter writes from the
 * data which really owns the fact: the DataLayer INITIAL RUNTIME STATE (a draft layer starts
 * `Unloaded`) and the project's editor-tool material rule table (`ue_exporter/blockout_rules.json`).
 * This converter used to keep its own material-name token list, and the importer kept a SECOND one
 * with different tokens (`blockouttools` / `blockout` / `mi_ld_` / `worldgridmaterial`), so the two
 * could -- and did -- disagree about the same asset. Both lists are gone: the emitter below only
 * transports the Bundle's flag, and no code below reads a material or layer NAME to decide it.
 */

/**
 * Resolve one material's PBR factors and per-slot texture ids through its parent chain.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {number} [depth]
 * @returns {object}
 */
export function resolveMaterialSurface(materialsDocument, materialId, depth = 0) {
  const empty = {
    baseColorFactor: null,
    roughnessFactor: null,
    metallicFactor: null,
    emissiveFactor: null,
    alphaCutoff: null,
    normalTextureId: null,
    ormTextureId: null,
    roughnessTextureId: null,
    metallicTextureId: null,
    ambientOcclusionTextureId: null,
    emissiveTextureId: null,
    blendModeType: null,
    // `MD_*`: the UE material domain. A `MD_DEFERRED_DECAL` master carries its colour in a vector
    // parameter and its shape in a separate mask image (see `resolveDecalColourBinding`).
    domainType: null,
    shadingModelType: null,
    twoSided: null,
    shadowTint: null,
    directLightScale: null,
    shadowDirectLightScale: null,
    toonRampHardness: null,
    uvTiling: null,
    emissiveIntensity: null,
  };
  if (depth > 8) {
    return empty;
  }
  const { record, isInstance } = materialRecordById(materialsDocument, materialId);
  if (record === null) {
    return empty;
  }
  const inherited = isInstance
    ? resolveMaterialSurface(materialsDocument, record.parentMaterialId, depth + 1)
    : empty;
  const pick = (own, parent) => (own === null || own === undefined ? parent : own);
  return {
    baseColorFactor: colorOrNull(record.baseColorFactor, 4) ?? inherited.baseColorFactor,
    roughnessFactor: pick(finiteOrNull(record.roughnessFactor), inherited.roughnessFactor),
    metallicFactor: pick(finiteOrNull(record.metallicFactor), inherited.metallicFactor),
    emissiveFactor: colorOrNull(record.emissiveFactor, 3) ?? inherited.emissiveFactor,
    alphaCutoff: pick(finiteOrNull(record.alphaCutoff), inherited.alphaCutoff),
    normalTextureId: pick(record.normalTextureId, inherited.normalTextureId),
    ormTextureId: pick(record.ormTextureId, inherited.ormTextureId),
    roughnessTextureId: pick(record.roughnessTextureId, inherited.roughnessTextureId),
    metallicTextureId: pick(record.metallicTextureId, inherited.metallicTextureId),
    ambientOcclusionTextureId: pick(
      record.ambientOcclusionTextureId,
      inherited.ambientOcclusionTextureId,
    ),
    emissiveTextureId: pick(record.emissiveTextureId, inherited.emissiveTextureId),
    blendModeType: pick(record.blendModeType, inherited.blendModeType),
    domainType: pick(record.domainType, inherited.domainType),
    shadingModelType: pick(record.shadingModelType, inherited.shadingModelType),
    twoSided: typeof record.twoSided === 'boolean' ? record.twoSided : inherited.twoSided,
    shadowTint: colorOrNull(record.shadowTint, 3) ?? inherited.shadowTint,
    directLightScale: pick(finiteOrNull(record.directLightScale), inherited.directLightScale),
    shadowDirectLightScale: pick(
      finiteOrNull(record.shadowDirectLightScale),
      inherited.shadowDirectLightScale,
    ),
    toonRampHardness: pick(finiteOrNull(record.toonRampHardness), inherited.toonRampHardness),
    uvTiling: colorOrNull(record.uvTiling, 2) ?? inherited.uvTiling,
    emissiveIntensity: pick(finiteOrNull(record.emissiveIntensity), inherited.emissiveIntensity),
  };
}

/** Texture roles that may legally become a visible albedo. */
export const ALBEDO_TEXTURE_ROLES = Object.freeze(['Albedo', 'Emissive']);

/**
 * Image-name suffixes that UNAMBIGUOUSLY name a visible colour map.
 *
 * This is the last line of defence for a Bundle whose exporter mis-classified a colour map: an
 * industrial project ships `T_MetalGrid01_BC` / `T_ArmCover01_BC` / `T_MetalWall_02_BC`, and an
 * exporter that keyed its role purely off `srgb` (or off a subject word such as `metal` / `arm` that
 * also appears in a channel-pack token table) stamped them `role: "Mask"`. Their BaseColor slot then
 * resolved to `null` and the whole material family rendered flat white. The suffix is authoritative:
 * a `_BC` image is a colour map whatever metadata says.
 */
export const ALBEDO_TEXTURE_NAME_SUFFIX_PATTERN = /(_bc|_basecolor|_albedo|_diffuse)$/i;

/** …and the suffixes that prove an image is channel data (ORM / MSK / mask / normal). */
export const NON_ALBEDO_TEXTURE_NAME_SUFFIX_PATTERN = /(_orm|_msk|_mask|_n|_normal)$/i;

/**
 * Whether a texture id / asset name carries an unambiguous colour-map suffix.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAlbedoTextureName(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  const lowered = value.toLowerCase();
  if (!ALBEDO_TEXTURE_NAME_SUFFIX_PATTERN.test(lowered)) {
    return false;
  }
  return !NON_ALBEDO_TEXTURE_NAME_SUFFIX_PATTERN.test(lowered);
}

/**
 * Whether one Bundle texture record may be bound as an albedo map.
 *
 * Evidence is evaluated from the strongest signal to the weakest:
 *   1. a normal map is never an albedo;
 *   2. an explicit colour-map file suffix (`_bc` / `_basecolor` / `_albedo` / `_diffuse`) wins over a
 *      mis-classified `role` — this is the Bug 3C repair, and it never accepts a `_orm` / `_msk` /
 *      `_mask` / `_n` / `_normal` image;
 *   3. an explicit role is taken at its word (`Mask` / `Orm` / `Normal` are channel data);
 *   4. a Bundle written before roles existed carries no `role`, so the normal-map flag is the only
 *      remaining guard.
 *
 * @param {object|null|undefined} texture
 * @returns {boolean}
 */
export function isAlbedoTextureRecord(texture) {
  if (!texture || typeof texture !== 'object') {
    return false;
  }
  if (texture.isNormalMap === true) {
    return false;
  }
  if (isAlbedoTextureName(texture.textureId) || isAlbedoTextureName(texture.textureName)) {
    return true;
  }
  if (typeof texture.role === 'string' && texture.role.length > 0) {
    return ALBEDO_TEXTURE_ROLES.includes(texture.role);
  }
  return true;
}

/**
 * Score one texture *parameter* name as "this is the visible base colour" (mirrors the Python rule).
 *
 * @param {string} name
 * @returns {number} `-1` never, `20` documented fallback, `94` shorthand primary (`BC` / `B_C` /
 *   `BC/A` / `Base`), `95..100` spelled-out absolute primary, `0` no opinion
 */
export function baseColorTexturePriority(name) {
  const key = compactMaterialName(name);
  if (key.length === 0) {
    return 0;
  }
  if (BASE_COLOR_VECTOR_EXCLUDED_PATTERNS.some((token) => key.includes(token))) {
    return -1;
  }
  // `BC` / `B_C` / `Base` are how an industrial master material names its base-colour slot; they
  // must beat every secondary candidate instead of scoring "no opinion" and losing the slot.
  if (BASE_COLOR_SHORT_PARAMETER_NAMES.includes(key)) {
    return BASE_COLOR_SHORT_PARAMETER_PRIORITY;
  }
  if (['gridtexture', 'rbasecolor', 'grasstexture'].some((token) => key.includes(token))) {
    return 20;
  }
  const primaries = ['basecolortexture', 'basecolor', 'albedomap', 'albedo', 'maintex', 'diffuse'];
  for (let index = 0; index < primaries.length; index += 1) {
    if (key.includes(primaries[index])) {
      return 100 - index;
    }
  }
  return 0;
}

/**
 * Choose a material's own base-colour texture with the same priority rule the exporter uses.
 *
 * Only textures this conversion actually declared are candidates, so an old Bundle can gain a
 * correct albedo binding without ever referencing a texture id the manifest does not carry.
 *
 * @param {object} record
 * @param {Map<string, object>} textureById `textureId -> textureStats entry`
 * @returns {string | null}
 */
function nativeBaseColorTextureId(record, textureById) {
  const candidates = [...(record.textureOverrides ?? []), ...(record.textureParameters ?? [])];
  let best = null;
  let bestPriority = 0;
  for (const entry of candidates) {
    const textureId = entry?.textureId;
    if (typeof textureId !== 'string' || textureId.length === 0) {
      continue;
    }
    const texture = textureById.get(textureId);
    // A `Mask`/`Orm`/`Normal` record is never a candidate, but a colour-map NAME (`..._BC`) is
    // accepted even when the exporter stamped the wrong role on it (Bug 3C).
    if (texture === undefined || !isAlbedoTextureRecord(texture)) {
      continue;
    }
    const priority = baseColorTexturePriority(entry?.name);
    if (priority > bestPriority) {
      bestPriority = priority;
      best = textureId;
    }
  }
  return best;
}

function auditByMaterialId(audits) {
  const index = new Map();
  for (const audit of audits ?? []) {
    if (typeof audit?.materialId === 'string') {
      index.set(audit.materialId, audit);
    }
  }
  return index;
}

/**
 * The blend recipes an imported UE material may carry in the scene manifest.
 *
 * `Modulate` is UE's `BLEND_Modulate` and is preserved VERBATIM rather than folded onto `Translucent`.
 * That distinction is not cosmetic: a modulate decal (`M_DecalMap_Puddles`, authored `Color = 0.7`) is a
 * multiplicative ABSORPTION -- it must draw with `DstColor / Zero`, and its fragment stage writes
 * `mix(vec3(1), Albedo.rgb, Opacity)`. Folding it onto `Translucent` made the runtime LERP the frame
 * toward the 0.7 grey, which turns every wet floor into a white powder patch and buries the yellow lane
 * lines. `BLEND_AlphaComposite` / `BLEND_AlphaHoldout` still have no Maho recipe of their own and are
 * folded onto the nearest one.
 */
export const MAHO_BLEND_MODE_TYPE_VALUES = Object.freeze([
  'Opaque',
  'Masked',
  'Translucent',
  'Additive',
  'Modulate',
]);

/**
 * The five Maho shading models an imported UE material may collapse onto.
 *
 * This is the single most important normalisation of the whole bridge: a project that ships its art
 * as `MSM_STYLIZE_UNLIT` (a stylized LIT model, NOT unlit) must land on `StylizedToon`, never on
 * `Unlit` / `DefaultLit`, or every surface loses its authored shadow tint and light ratio.
 */
export const MAHO_SHADING_MODEL_TYPE_VALUES = Object.freeze([
  'DefaultLit',
  'StylizedToon',
  'SubsurfaceFoliage',
  'Unlit',
  'WaterOptical',
]);

/** Lower-case a material name and drop every separator so prefix / suffix rules cannot miss. */
export function compactMaterialName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s_\-./]+/g, '');
}

/**
 * Normalise any UE shading-model spelling (or an already-normalised Maho one) to one of the five
 * Maho `EShadingModelType` values.
 *
 * @param {string} value
 * @returns {string | null} `null` for an absent value (the caller then falls back to `DefaultLit`)
 */
export function normalizeShadingModel(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const key = compactMaterialName(value.replace(/^MSM_/i, ''));
  // `MSM_STYLIZE_UNLIT` is a stylized LIT model: its `Unlit` suffix is a UE naming accident.
  if (
    key.includes('stylizeunlit') ||
    key.includes('stylizedunlit') ||
    key.includes('stylizetoon') ||
    key.includes('stylizedtoon') ||
    key === 'toon'
  ) {
    return 'StylizedToon';
  }
  if (
    key.includes('stylizefoliage') ||
    key.includes('stylizedfoliage') ||
    key.includes('twosidedfoliage') ||
    key.includes('subsurfacefoliage')
  ) {
    return 'SubsurfaceFoliage';
  }
  if (key.includes('singlelayerwater') || key.includes('wateroptical') || key === 'water') {
    return 'WaterOptical';
  }
  if (key === 'unlit' || key === 'msmunlit') {
    return 'Unlit';
  }
  return 'DefaultLit';
}

/**
 * Normalise any UE blend-mode spelling (or an already-normalised Maho one) to one of the Maho scene
 * manifest's blend values.
 *
 * `BLEND_Modulate` is PRESERVED as `Modulate` (round 4): the runtime maps it onto the hardware multiply
 * blend + the `GD_DECAL_MODULATE` fragment variant. Everything else without its own recipe
 * (`BLEND_AlphaComposite` / `BLEND_AlphaHoldout`) is folded onto `Translucent`.
 *
 * @param {string} value
 * @returns {string | null} `null` for an absent value (the caller then falls back to `Opaque`)
 */
export function normalizeBlendMode(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const key = compactMaterialName(value.replace(/^BLEND_/i, ''));
  if (key === 'masked' || key === 'alphaholdout') {
    return 'Masked';
  }
  // `modulate` BEFORE the generic translucent arm: it is a different raster recipe (multiply), not a
  // synonym for straight-alpha compositing.
  if (key === 'modulate') {
    return 'Modulate';
  }
  if (key === 'translucent' || key === 'alphacomposite' || key === 'premultipliedalpha') {
    return 'Translucent';
  }
  if (key === 'additive') {
    return 'Additive';
  }
  if (key === 'opaque' || key === 'default') {
    return 'Opaque';
  }
  return null;
}

/**
 * Emit `world_scene_manifest.json`: the single deterministic index a Maho runtime needs to load the
 * converted level without re-deriving anything from the Bundle.
 *
 * Everything is in Maho units (metres, `+Y` up, right-handed) and every collection is sorted, so two
 * conversions of the same Bundle produce byte-identical manifests.
 *
 * @param {object} request
 * @param {object} request.world parsed `world.json`
 * @param {Array<object>} [request.meshStats] `conversion_report.json` mesh entries
 * @param {Array<object>} [request.textureStats] `conversion_report.json` texture entries
 * @param {object} [request.materialsDocument] parsed `materials.json`
 * @param {Array<object>} [request.materialAudits] `translateMaterials` audits (strategy / blend mode)
 * @param {Array<object>} [request.materialIndex] `translateMaterials` index (artifact paths)
 * @param {object} [request.worldFxDocument] mapped `FWorldFxDocument`
 * @param {Array<object>} [request.benchmarkCameras] `benchmark_cameras.json` cameras
 * @param {{ min: number[], max: number[] } | null} [request.worldBounds]
 * @param {Map<string, string>} [request.albedoTextureIdByMaterial]
 * @param {Map<string, string>} [request.opacityMaskTextureIdByMaterial] materialId -> the independent
 *   mask texture a decal's RGBA albedo was baked from
 * @param {Set<string>} [request.albedoCarriesColourMaterialIds] materials whose albedo texture ALREADY
 *   carries the authored colour (a three-colour mask bake, a decal colour bake), so `baseColorFactor`
 *   must stay neutral instead of tinting it a second time
 * @param {Map<string, string>} [request.referenceShots] cameraId -> project-relative shot path
 * @returns {{ document: object, stats: object }}
 */
export function emitWorldSceneManifest(request) {
  const { world } = request;
  const materialsDocument = request.materialsDocument ?? { masterMaterials: [], materialInstances: [], textures: [] };
  const meshStats = [...(request.meshStats ?? [])].sort((left, right) =>
    left.meshId < right.meshId ? -1 : left.meshId > right.meshId ? 1 : 0,
  );
  const textureStats = [...(request.textureStats ?? [])].sort((left, right) =>
    left.textureId < right.textureId ? -1 : left.textureId > right.textureId ? 1 : 0,
  );
  const audits = auditByMaterialId(request.materialAudits);
  const materialFileById = new Map();
  for (const entry of request.materialIndex ?? []) {
    materialFileById.set(entry.materialId ?? entry.materialInstanceId, entry);
  }
  const albedoTextureIdByMaterial = request.albedoTextureIdByMaterial ?? new Map();
  const opacityMaskTextureIdByMaterial = request.opacityMaskTextureIdByMaterial ?? new Map();
  const worldName = world.worldName ?? 'World';

  // ── meshes ────────────────────────────────────────────────────────────────────────────────
  const meshes = meshStats.map((entry) => {
    // The AUTHORED collision surface of this mesh, straight from the Bundle's `collision` block
    // (`glb_converter.mjs:collectCollisionMetadata`, filled from the UE exporter's
    // `collision_metadata()`: `UStaticMesh::GetBodySetup()` -> `CollisionTraceFlag`,
    // `AggGeom.ConvexElems.Count + BoxElems.Count`, and `UBodySetup::bNeverNeedsCookedCollisionData`).
    //
    // This is the data that REPLACES the importer's asset-name tables: whether a mesh is architecture
    // (`SimpleAndComplex` + simple primitives) or a prop (`ComplexAsSimple`) is something the artist
    // authored in the mesh editor, and it travels here instead of being re-guessed from a string.
    // Every field is OMITTED when the Bundle reports nothing, so an older conversion keeps its exact
    // pre-field shape and the importer falls back to the project default collision mode.
    const collision = entry.collision ?? null;
    const simpleCollisionCount = collision === null
      ? 0
      : Math.max(0, Number(collision.convexElementCount ?? 0)) + Math.max(0, Number(collision.simpleCollisionBoxCount ?? 0));
    return {
      meshId: entry.meshId,
      meshName: entry.meshName,
      // Which UE asset class produced this `.glb`. Additive: an older Bundle carries no `meshType` and
      // everything it exported was a `UStaticMesh`, so the default keeps those conversions identical.
      meshType: entry.meshType === 'SkeletalMesh' ? 'SkeletalMesh' : 'StaticMesh',
      glbPath: entry.relativePath,
      boundsMin: (entry.boundsMeters?.min ?? [0, 0, 0]).map((value) => round(value, 6)),
      boundsMax: (entry.boundsMeters?.max ?? [0, 0, 0]).map((value) => round(value, 6)),
      ...(typeof collision?.collisionType === 'string' && collision.collisionType.length > 0
        ? { collisionType: collision.collisionType }
        : {}),
      ...(simpleCollisionCount > 0 ? { collisionPrimitiveCount: simpleCollisionCount } : {}),
      ...(collision?.neverNeedsCookedCollisionData === true ? { isBackdrop: true } : {}),
      materialSlots: [...(entry.materialSlots ?? [])]
        .sort((left, right) => (left.slotIndex ?? 0) - (right.slotIndex ?? 0))
        .map((slot) => ({
          slotIndex: slot.slotIndex ?? 0,
          materialId: slot.materialId ?? '',
          materialName: materialNameOf(materialsDocument, slot.materialId ?? ''),
        })),
    };
  });

  // ── textures ─────────────────────────────────────────────────────────────────────────────
  const textures = textureStats.map((entry) => ({
    textureId: entry.textureId,
    pngPath: entry.relativePath,
    srgb: entry.srgb !== false,
    isNormalMap: entry.isNormalMap === true,
  }));

  // ── materials (masters + instances, each with its resolved surface) ──────────────────────
  const textureById = new Map(textureStats.map((entry) => [entry.textureId, entry]));
  const materialEntries = [
    ...(materialsDocument.masterMaterials ?? []).map((record) => ({ record, isInstance: false })),
    ...(materialsDocument.materialInstances ?? []).map((record) => ({ record, isInstance: true })),
  ];
  const materials = materialEntries
    .map(({ record, isInstance }) => {
      const materialId = isInstance ? record.materialInstanceId : record.materialId;
      const materialName = isInstance ? record.materialInstanceName ?? materialId : record.materialName ?? materialId;
      const surface = resolveMaterialSurface(materialsDocument, materialId);
      const audit = audits.get(materialId);
      const indexEntry = materialFileById.get(materialId);
      // Re-derive the stylized / PBR fields from the raw parameter lists as well: an OLD Bundle (one
      // that only carries scalarOverrides / vectorOverrides / textureOverrides) then gains the full
      // stylized look on a plain re-convert, without a second editor export.
      const style = resolveMaterialStyle(materialsDocument, materialId, surface);
      const emissiveFactor = style.emissiveFactor ?? [0, 0, 0];
      // SubUV: the sprite-sheet cell an atlas material samples, and its strength multiplier. Both are
      // OMITTED when the material has neither, so a non-atlas record keeps its exact pre-SubUV shape.
      const uvSubRect = resolveMaterialUvSubRect(materialsDocument, materialId);
      const opacityLevel = resolveMaterialOpacityLevel(materialsDocument, materialId);
      // The raw UE enum (`MSM_*`) is authoritative and is normalised first; the translator audit is
      // only a fallback, because it has already collapsed the UE spelling and would lose the
      // `MSM_STYLIZE_UNLIT -> StylizedToon` distinction.
      const shadingModelType =
        normalizeShadingModel(surface.shadingModelType) ??
        normalizeShadingModel(audit?.shadingModelType) ??
        'DefaultLit';
      const blendModeType =
        normalizeBlendMode(surface.blendModeType) ??
        normalizeBlendMode(audit?.blendModeType) ??
        'Opaque';
      const albedoTextureId =
        albedoTextureIdByMaterial.get(materialId) ?? nativeBaseColorTextureId(record, textureById);
      // A translucent surface's alpha comes from the material's OWN `Opacity` pin and nowhere else (see
      // `resolveMaterialOpacity`): no name match, no "plausible glass" constant. `null` means the author
      // pinned none, and then `baseColorFactor[3]` keeps the authored value (opaque).
      const opacity = resolveMaterialOpacity(materialsDocument, materialId, { blendModeType });
      const baseColorFactor = [...(style.baseColorFactor ?? [1, 1, 1, 1])];
      // A three-colour / decal material's albedo is a DERIVED image that already carries the authored
      // colour, so its tint vector must be neutral: keeping `ColorA` (or a decal's `Color`) here would
      // multiply the baked colour a second time and darken every painted surface.
      if (request.albedoCarriesColourMaterialIds?.has?.(materialId) === true) {
        baseColorFactor[0] = 1;
        baseColorFactor[1] = 1;
        baseColorFactor[2] = 1;
      }
      if (opacity !== null) {
        baseColorFactor[3] = opacity;
      }
      const normalTextureId = surface.normalTextureId ?? null;
      const ormTextureId = surface.ormTextureId ?? null;
      const roughnessTextureId = surface.roughnessTextureId ?? null;
      const metallicTextureId = surface.metallicTextureId ?? null;
      // A channel a texture authors is MULTIPLIED by its factor in the shader (`Roughness * ORM.g`,
      // `Metalness * ORM.b`), so its only correct neutral is 1.0. Defaulting metallic to 0.0 zeroed
      // every packed metal channel and rendered all metal as matte plastic; a plain material with no
      // such texture keeps the neutral 0.6 / 0.0 look. An explicitly authored scalar still wins.
      const roughnessTextureDriven = ormTextureId !== null || roughnessTextureId !== null;
      const metallicTextureDriven = ormTextureId !== null || metallicTextureId !== null;
      const roughnessFactor =
        surface.roughnessFactor ??
        (roughnessTextureDriven
          ? MAHO_PBR_FACTOR_DEFAULTS.textureDrivenFactor
          : MAHO_PBR_FACTOR_DEFAULTS.roughnessFactor);
      const metallicFactor =
        surface.metallicFactor ??
        (metallicTextureDriven
          ? MAHO_PBR_FACTOR_DEFAULTS.textureDrivenFactor
          : MAHO_PBR_FACTOR_DEFAULTS.metallicFactor);
      return {
        materialId,
        materialName,
        materialContainerType: isInstance ? 'MaterialInstance' : 'MasterMaterial',
        strategyType: audit?.materialStrategyType ?? (isInstance ? 'MaterialInstance' : 'SlotMap'),
        blendModeType,
        shadingModelType,
        twoSided: record.twoSided === true || surface.twoSided === true,
        baseColorFactor: baseColorFactor.map((value) => round(finiteOrNull(value) ?? 1, 6)),
        roughnessFactor: round(roughnessFactor, 6),
        metallicFactor: round(metallicFactor, 6),
        emissiveFactor: emissiveFactor.map((value) => round(finiteOrNull(value) ?? 0, 6)),
        emissiveIntensity: round(style.emissiveIntensity, 6),
        alphaCutoff: round(surface.alphaCutoff ?? 0.5, 6),
        shadowTint: style.shadowTint.map((value) => round(finiteOrNull(value) ?? 0, 6)),
        directLightScale: round(style.directLightScale, 6),
        shadowDirectLightScale: round(style.shadowDirectLightScale, 6),
        toonRampHardness: round(style.toonRampHardness, 6),
        uvTiling: style.uvTiling.map((value) => round(finiteOrNull(value) ?? 1, 6)),
        // TRANSPORT ONLY: the exporter stamped this from the project's editor-tool rule table.
        isBlockoutMaterial: record.isBlockoutMaterial === true,
        albedoTextureId,
        // Only a decal whose colour+coverage were BAKED into `albedoTextureId` carries this field: it
        // names the independent mask the bake started from, so a downstream consumer (or a reviewer)
        // can still address the source image the runtime no longer has to sample.
        ...(opacityMaskTextureIdByMaterial.get(materialId) === undefined
          ? {}
          : { opacityMaskTextureId: opacityMaskTextureIdByMaterial.get(materialId) }),
        normalTextureId,
        ormTextureId,
        roughnessTextureId,
        metallicTextureId,
        emissiveTextureId: surface.emissiveTextureId ?? null,
        ambientOcclusionTextureId: surface.ambientOcclusionTextureId ?? null,
        mmatPath: isInstance ? null : indexEntry?.materialFile ?? null,
        mmatinstPath: isInstance ? indexEntry?.file ?? null : indexEntry?.materialInstanceFile ?? null,
        // W3-R3: the sprite-sheet cell (`Length` / `Height` / `SelectX` / `SelectY` -> a UV rectangle)
        // and the decal strength multiplier (`OpacityLevel`). Emitted ONLY where the material really
        // authors them, so every other record stays byte-identical to the pre-SubUV conversion.
        ...(uvSubRect === null ? {} : { uvSubRect: uvSubRect.uvSubRect }),
        ...(opacityLevel === null ? {} : { opacityLevel }),
      };
    })
    .sort((left, right) => (left.materialId < right.materialId ? -1 : left.materialId > right.materialId ? 1 : 0));

  // ── instances: static actors + expanded HISM / foliage instances ─────────────────────────
  //
  // `isBlockout` is transported from the Bundle record and nothing else: the exporter decided it from
  // the actor's DataLayer initial states (see the module-level note above). This emitter used to
  // re-decide it from `_WB_` layer names and material-name tokens, which is exactly the second
  // implementation that made the converter and the importer disagree.
  const instances = [];
  for (const actor of [...(world.actors ?? [])].sort(byNameThenGuid)) {
    const transform = ueTransformToMaho(actor.transform ?? {});
    const bounds = actorBoundsMaho(actor);
    instances.push({
      guid: actor.actorGuid ?? deterministicGuid32('entity', actor.actorName ?? 'Actor'),
      name: actor.actorName ?? actor.actorGuid ?? 'Actor',
      componentName: actor.componentName ?? null,
      meshId: actor.meshId ?? null,
      position: roundAll(transform.position),
      rotationEuler: roundAll(transform.rotationEuler),
      // `scaleToMaho` is an axis PERMUTATION, never an absolute value: a mirrored placement keeps its
      // negative component, and `isMirrored` records det(scale) < 0 so a consumer never has to guess.
      scale: roundAll(transform.scale),
      isMirrored: resolveIsMirrored(actor.isMirrored, transform.scale),
      materialIds: [...(actor.materialIds ?? [])],
      boundsMin: bounds.min,
      boundsMax: bounds.max,
      castShadow: actor.castShadow !== false,
      region: regionForRecord(actor),
      dataLayers: [...(actor.dataLayers ?? [])].sort(),
      isBlockout: actor.isBlockout === true,
      // The per-instance collision override (see `instanceCollisionOverride`): OMITTED unless the actor
      // explicitly declares that it never collides, so the importer inherits the mesh's authored mode.
      ...instanceCollisionOverride(actor),
      instanceSourceType: 'StaticActor',
    });
  }
  for (const cluster of [...(world.hismClusters ?? [])]
    .map((entry) => ({ ...entry, instanceSourceType: 'HierarchicalInstance' }))
    .concat([...(world.foliageClusters ?? [])].map((entry) => ({ ...entry, instanceSourceType: 'Foliage' })))
    .sort((left, right) => (left.clusterId < right.clusterId ? -1 : left.clusterId > right.clusterId ? 1 : 0))) {
    const sorted = [...(cluster.instances ?? [])].sort((left, right) => {
      const leftKey = `${left.location?.[0]},${left.location?.[1]},${left.location?.[2]}`;
      const rightKey = `${right.location?.[0]},${right.location?.[1]},${right.location?.[2]}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
    sorted.forEach((instance, localId) => {
      const transform = ueTransformToMaho(instance);
      const bounds = instanceBoundsAround(transform.position, instance.boundsRadius);
      instances.push({
        guid: deterministicGuid32('instance', `${cluster.clusterId}|${localId}`),
        name: `${cluster.clusterName ?? cluster.clusterId}_Instance_${localId}`,
        meshId: cluster.meshId ?? null,
        position: roundAll(transform.position),
        rotationEuler: roundAll(transform.rotationEuler),
        scale: roundAll(transform.scale),
        isMirrored: resolveIsMirrored(instance.isMirrored, transform.scale, instance.scale),
        materialIds: [...(cluster.materialIds ?? [])],
        boundsMin: bounds.min,
        boundsMax: bounds.max,
        castShadow: cluster.castShadow !== false,
        region: regionForRecord(cluster),
        dataLayers: [...(cluster.dataLayers ?? [])].sort(),
        isBlockout: cluster.isBlockout === true,
        instanceSourceType: cluster.instanceSourceType,
        clusterId: cluster.clusterId,
        localInstanceId: localId,
      });
    });
  }
  instances.sort((left, right) => (left.guid < right.guid ? -1 : left.guid > right.guid ? 1 : 0));

  // ── lights, in Maho space with a unit direction ──────────────────────────────────────────
  const lights = [...(world.lights ?? [])].sort(byNameThenGuid).map((light) => {
    const transform = ueTransformToMaho(light.transform ?? {});
    const basis = cameraBasisFromQuaternion(transform.quaternion);
    return {
      lightId: light.lightId ?? toToken(light.lightName ?? 'Light'),
      lightName: light.lightName ?? light.lightId ?? 'Light',
      lightType: light.lightType ?? 'Point',
      position: roundAll(transform.position),
      rotationEuler: roundAll(transform.rotationEuler),
      direction: roundAll(normalizeVector(basis.forward, [0, 0, -1])),
      color: roundAll(light.color ?? [1, 1, 1]),
      intensity: round(light.intensity ?? 0, 4),
      intensityUnit: light.intensityUnit ?? 'Lumens',
      attenuationRadius: round((light.attenuationRadius ?? 1000) * 0.01, 4),
      innerConeAngle: round(light.innerConeAngle ?? 0, 4),
      outerConeAngle: round(light.outerConeAngle ?? 44, 4),
      castShadow: light.castShadow !== false,
      // UE `ULightComponent::VolumetricScatteringIntensity`: the light's OWN share of the participating
      // medium. It is carried on the LIGHT (never folded into a global constant) because that is where
      // the author put it -- this factory authors `0.0` on its directional light, so the 15-lux deep-orange
      // sun must not fill the Froxel volume, while its eight interior spots keep their own share.
      volumetricScatteringIntensity: round(light.volumetricScatteringIntensity ?? 1, 4),
      // The rest of the light's authored physics. Dropping these is why a converted level could not
      // reproduce a soft shadow (`sourceRadius`), a bounced fill (`indirectLightingIntensity`) or a
      // non-inverse-square falloff: all four are real `ULightComponent` state.
      useInverseSquaredFalloff: light.useInverseSquaredFalloff !== false,
      sourceRadiusMeters: round((light.sourceRadius ?? 0) * 0.01, 4),
      sourceLengthMeters: round((light.sourceLength ?? 0) * 0.01, 4),
      lightFalloffExponent: round(light.lightFalloffExponent ?? 8, 4),
      indirectLightingIntensity: round(light.indirectLightingIntensity ?? 1, 4),
      specularScale: round(light.specularScale ?? 1, 4),
      diffuseScale: round(light.diffuseScale ?? 1, 4),
      affectsWorld: light.affectsWorld !== false,
      mobilityType: light.mobilityType ?? 'Stationary',
      componentName: light.componentName ?? null,
      region: regionForRecord(light),
      dataLayers: [...(light.dataLayers ?? [])].sort(),
    };
  });

  // ── decals / skeletal instances / reflection probes / emitters / audio ───────────────────
  //
  // All five were 0% converted before this pass. Each one is emitted through `coord_math.mjs`
  // (`ueTransformToMaho` for the frame, `0.01` for every length) and sorted by its own id, so the
  // manifest stays byte-identical across runs.
  const decals = [...(world.decals ?? [])]
    .map((record) => decalRecordMaho(record))
    .sort((left, right) => (left.decalId < right.decalId ? -1 : left.decalId > right.decalId ? 1 : 0));
  const skeletalInstances = [...(world.skeletalMeshes ?? [])]
    .map((record) => skeletalInstanceRecord(record))
    .sort((left, right) =>
      left.guid < right.guid ? -1 : left.guid > right.guid ? 1 : 0,
    );
  const reflectionCaptures = [...(world.reflectionCaptures ?? [])]
    .map((record) => reflectionCaptureRecordMaho(record))
    .sort((left, right) => (left.captureId < right.captureId ? -1 : left.captureId > right.captureId ? 1 : 0));
  const emitters = [...(world.emitters ?? [])]
    .map((record) => emitterRecordMaho(record))
    .sort((left, right) => (left.emitterId < right.emitterId ? -1 : left.emitterId > right.emitterId ? 1 : 0));
  const audioSources = [...(world.audioSources ?? [])]
    .map((record) => audioSourceRecordMaho(record))
    .sort((left, right) => (left.audioId < right.audioId ? -1 : left.audioId > right.audioId ? 1 : 0));

  // ── worldFx (Atmosphere / HeightFog / SkyLight / VolumetricCloud / PostProcess) ───────────
  const fx = request.worldFxDocument ?? {};
  const worldFx = {
    atmosphere: fx.atmosphere ?? null,
    volumetricCloud: fx.volumetricCloud ?? null,
    heightFog: fx.heightFog ?? null,
    postProcess: fx.postProcess ?? null,
    skyLight: fx.atmosphere?.skyLight ?? null,
    terrain: fx.terrain ?? null,
    water: fx.water ?? null,
    foliage: fx.foliage ?? null,
  };

  // ── cameras (same source as benchmark_cameras.json) ────────────────────────────────────
  const referenceShots = request.referenceShots ?? new Map();
  const cameras = [...(request.benchmarkCameras ?? [])].map((camera) => ({
    cameraId: camera.cameraId,
    name: camera.cameraName ?? camera.cameraId,
    cameraSourceType: camera.cameraSourceType ?? 'CameraActor',
    position: roundAll(camera.position ?? [0, 0, 0]),
    target: roundAll(camera.target ?? [0, 0, 0]),
    up: roundAll(camera.up ?? [0, 1, 0]),
    fovYRadians: round(camera.fovYRadians ?? (60 * Math.PI) / 180),
    nearZ: round(camera.nearZ ?? 0.1, 6),
    farZ: round(camera.farZ ?? 500, 6),
    ueReferenceShot: referenceShots.get(camera.cameraId) ?? null,
  }));

  const bounds = request.worldBounds ?? null;
  const playerStarts = buildPlayerStarts(world);
  const document = {
    $type: 'FMahoWorldSceneManifest',
    $version: 1,
    worldName,
    worldGuid: deterministicGuid32('world', worldName),
    worldBoundsMin: bounds === null ? [-512, 0, -512] : roundAll(bounds.min, 4),
    worldBoundsMax: bounds === null ? [512, 512, 512] : roundAll(bounds.max, 4),
    meshes,
    textures,
    materials,
    instances,
    skeletalInstances,
    decals,
    reflectionCaptures,
    emitters,
    audioSources,
    lights,
    worldFx,
    playerStarts,
    benchmarkCameras: cameras,
  };
  return {
    document,
    stats: {
      meshCount: meshes.length,
      skeletalMeshCount: meshes.filter((entry) => entry.meshType === 'SkeletalMesh').length,
      textureCount: textures.length,
      materialCount: materials.length,
      instanceCount: instances.length,
      staticInstanceCount: instances.filter((entry) => entry.instanceSourceType === 'StaticActor').length,
      instancedMeshCount: instances.filter((entry) => entry.instanceSourceType !== 'StaticActor').length,
      mirroredInstanceCount: instances.filter((entry) => entry.isMirrored === true).length,
      skeletalInstanceCount: skeletalInstances.length,
      mirroredSkeletalInstanceCount: skeletalInstances.filter((entry) => entry.isMirrored === true).length,
      decalCount: decals.length,
      reflectionCaptureCount: reflectionCaptures.length,
      emitterCount: emitters.length,
      audioSourceCount: audioSources.length,
      lightCount: lights.length,
      playerStartCount: playerStarts.length,
      cameraCount: cameras.length,
      referenceShotCount: cameras.filter((camera) => camera.ueReferenceShot !== null).length,
    },
  };
}

/**
 * Whether an instance is MIRRORED, i.e. `det(scale) < 0`.
 *
 * UE encodes a mirrored placement as a negative scale component (`(-1, 1, 1)` reflects across the YZ
 * plane) and nothing else: there is no separate "mirror" flag in the transform. `scaleToMaho` is an
 * axis permutation, so the sign survives the conversion; this helper simply makes the derived flag
 * explicit (and prefers the Bundle's own flag when it carries one).
 *
 * @param {unknown} declared The Bundle's explicit `isMirrored` flag, when present.
 * @param {number[]} mahoScale The scale already converted to Maho space.
 * @param {number[]|null} [ueScale] Raw UE scale, used only when `mahoScale` is unusable.
 * @returns {boolean}
 */
export function resolveIsMirrored(declared, mahoScale, ueScale = null) {
  if (typeof declared === 'boolean') {
    return declared;
  }
  const scale = Array.isArray(mahoScale) && mahoScale.length === 3 ? mahoScale : ueScale;
  if (!Array.isArray(scale) || scale.length !== 3) {
    return false;
  }
  const determinant =
    (finiteOrNull(scale[0]) ?? 1) * (finiteOrNull(scale[1]) ?? 1) * (finiteOrNull(scale[2]) ?? 1);
  return determinant < 0;
}

/** `cm -> m` with a finite fallback, used by every completeness collection below. */
function metersOr(centimeters, fallback = 0) {
  return round((finiteOrNull(centimeters) ?? fallback) * 0.01, 6);
}

/**
 * Emit one `skeletalInstances[]` record: a visible `USkeletalMeshComponent` in Maho space.
 *
 * @param {object} record `world.skeletalMeshes[]` entry
 * @returns {object}
 */
export function skeletalInstanceRecord(record) {
  const transform = ueTransformToMaho(record.transform ?? {});
  const boxExtent = record.bounds?.boxExtent;
  // The local box extent is a DELTA, so only its MAGNITUDE survives the conversion.
  //
  // This used to go through `positionToMaho`, whose Z axis is `-0.01 * ue.x`: a positive half-extent
  // came out NEGATIVE on Maho Z, so `min[2] = center - half` landed ABOVE `max[2] = center + half`. All
  // 33 skeletal instances shipped an inverted AABB (`BP_Truck_4` had min.z 43.40 against max.z 36.42);
  // a frustum cull or a spatial acceleration tree that trusts the two corners therefore discards every
  // one of them — including the truck cabs. A half-extent is a length, so it takes the same axis
  // PERMUTATION `actorBoundsMaho` applies to static instances, with the reflection's sign dropped.
  const extentCm = (axis) => Math.abs(finiteOrNull(boxExtent?.[axis]) ?? 0) * 0.01;
  const halfExtent =
    Array.isArray(boxExtent) && boxExtent.length === 3
      ? [extentCm(1), extentCm(2), extentCm(0)]
      : [0.5, 0.5, 0.5];
  const bounds = {
    min: transform.position.map((value, axis) => round(value - halfExtent[axis], 6)),
    max: transform.position.map((value, axis) => round(value + halfExtent[axis], 6)),
  };
  // Conservation, not cosmetics: whatever a hand-written Bundle carries, the emitted box is ordered.
  for (let axis = 0; axis < 3; axis += 1) {
    if (bounds.min[axis] > bounds.max[axis]) {
      const lower = Math.min(bounds.min[axis], bounds.max[axis]);
      const upper = Math.max(bounds.min[axis], bounds.max[axis]);
      bounds.min[axis] = lower;
      bounds.max[axis] = upper;
    }
  }
  return {
    guid: record.actorGuid ?? deterministicGuid32('skeletal-instance', record.meshId ?? 'SkeletalMesh'),
    name: record.actorName ?? 'SkeletalMesh',
    componentName: record.componentName ?? null,
    skeletalMeshName: record.skeletalMeshName ?? null,
    meshId: record.meshId ?? null,
    meshType: 'SkeletalMesh',
    position: roundAll(transform.position),
    rotationEuler: roundAll(transform.rotationEuler),
    scale: roundAll(transform.scale),
    isMirrored: resolveIsMirrored(record.isMirrored, transform.scale),
    materialIds: [...(record.materialIds ?? [])],
    boundsMin: bounds.min,
    boundsMax: bounds.max,
    castShadow: record.castShadow !== false,
    region: regionForRecord(record),
    dataLayers: [...(record.dataLayers ?? [])].sort(),
  };
}

/**
 * Emit one `decals[]` record: a `UDecalComponent` in Maho space.
 *
 * @param {object} record `world.decals[]` entry
 * @returns {object}
 */
export function decalRecordMaho(record) {
  const transform = ueTransformToMaho(record.transform ?? {});
  const size = Array.isArray(record.decalSize) ? record.decalSize : [50, 50, 50];
  // `DecalSize` is the projection box HALF extent in UE centimetres and, like every other extent, it
  // is a DELTA: the same metric axis permutation as a position applies. Its sign is irrelevant for a
  // half extent, so the magnitudes are taken back out of the reflection, giving `(40, 260, 40)` cm ->
  // `(2.6, 0.4, 0.4)` m.
  const halfExtentMeters = positionToMaho([
    Math.abs(finiteOrNull(size[0]) ?? 50),
    Math.abs(finiteOrNull(size[1]) ?? 50),
    Math.abs(finiteOrNull(size[2]) ?? 50),
  ]).map((value) => round(Math.abs(value), 6));
  return {
    decalId: record.decalId ?? 'decal_unknown',
    decalName: record.decalName ?? record.decalId ?? 'Decal',
    componentName: record.componentName ?? null,
    materialId: record.materialId ?? null,
    position: roundAll(transform.position),
    rotationEuler: roundAll(transform.rotationEuler),
    scale: roundAll(transform.scale),
    halfExtentMeters,
    sizeMeters: [round(halfExtentMeters[0] * 2, 6), round(halfExtentMeters[1] * 2, 6), round(halfExtentMeters[2] * 2, 6)],
    sortOrder: round(finiteOrNull(record.sortOrder) ?? 0, 4),
    fadeScreenSize: round(finiteOrNull(record.fadeScreenSize) ?? 0.01, 6),
    fadeStartDelay: round(finiteOrNull(record.fadeStartDelay) ?? 0, 4),
    fadeDuration: round(finiteOrNull(record.fadeDuration) ?? 1, 4),
    bVisible: record.bVisible !== false,
    region: regionForRecord(record),
    dataLayers: [...(record.dataLayers ?? [])].sort(),
  };
}

/**
 * Emit one `reflectionCaptures[]` record.
 *
 * @param {object} record `world.reflectionCaptures[]` entry
 * @returns {object}
 */
export function reflectionCaptureRecordMaho(record) {
  const transform = ueTransformToMaho(record.transform ?? {});
  return {
    captureId: record.captureId ?? 'capture_unknown',
    captureName: record.captureName ?? record.captureId ?? 'ReflectionCapture',
    captureType: record.captureType === 'Box' ? 'Box' : 'Sphere',
    componentName: record.componentName ?? null,
    position: roundAll(transform.position),
    rotationEuler: roundAll(transform.rotationEuler),
    scale: roundAll(transform.scale),
    influenceRadiusMeters: metersOr(record.influenceRadius, 3000),
    boxTransitionDistanceMeters: metersOr(record.boxTransitionDistance, 100),
    brightness: round(finiteOrNull(record.brightness) ?? 1, 4),
    bVisible: record.bVisible !== false,
    region: regionForRecord(record),
    dataLayers: [...(record.dataLayers ?? [])].sort(),
  };
}

/**
 * Emit one `emitters[]` record.
 *
 * @param {object} record `world.emitters[]` entry
 * @returns {object}
 */
export function emitterRecordMaho(record) {
  const transform = ueTransformToMaho(record.transform ?? {});
  return {
    emitterId: record.emitterId ?? 'emitter_unknown',
    emitterName: record.emitterName ?? record.emitterId ?? 'Emitter',
    componentName: record.componentName ?? null,
    emitterSystemType: record.emitterSystemType === 'Niagara' ? 'Niagara' : 'Cascade',
    templateAssetPath: record.templateAssetPath ?? '',
    templateName: record.templateName ?? '',
    position: roundAll(transform.position),
    rotationEuler: roundAll(transform.rotationEuler),
    scale: roundAll(transform.scale),
    bAutoActivate: record.bAutoActivate !== false,
    bVisible: record.bVisible !== false,
    region: regionForRecord(record),
    dataLayers: [...(record.dataLayers ?? [])].sort(),
  };
}

/**
 * Emit one `audioSources[]` record.
 *
 * @param {object} record `world.audioSources[]` entry
 * @returns {object}
 */
export function audioSourceRecordMaho(record) {
  const transform = ueTransformToMaho(record.transform ?? {});
  return {
    audioId: record.audioId ?? 'audio_unknown',
    audioName: record.audioName ?? record.audioId ?? 'AudioSource',
    componentName: record.componentName ?? null,
    soundAssetPath: record.soundAssetPath ?? '',
    soundName: record.soundName ?? '',
    position: roundAll(transform.position),
    rotationEuler: roundAll(transform.rotationEuler),
    scale: roundAll(transform.scale),
    volumeMultiplier: round(finiteOrNull(record.volumeMultiplier) ?? 1, 4),
    pitchMultiplier: round(finiteOrNull(record.pitchMultiplier) ?? 1, 4),
    bAutoActivate: record.bAutoActivate !== false,
    attenuationRadiusMeters: metersOr(record.attenuationRadius, 0),
    region: regionForRecord(record),
    dataLayers: [...(record.dataLayers ?? [])].sort(),
  };
}

/**
 * Validate one `world_scene_manifest.json` document against the `FMahoWorldSceneManifest` contract.
 *
 * The engine loads this file directly, so a broken cross-reference (a material id no `materials[]`
 * entry declares, a texture id no `textures[]` entry carries) is a hard failure rather than a
 * cosmetic one. Reported paths are dotted so a failing conversion can be fixed without guessing.
 *
 * @param {object} document
 * @returns {{ ok: boolean, errors: Array<{ path: string, code: string, message: string }>, stats: object }}
 */
export function validateWorldSceneManifest(document) {
  const errors = [];
  const fail = (path, code, message) => errors.push({ path, code, message });
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, errors: [{ path: 'worldSceneManifest', code: 'SCHEMA_TYPE', message: 'must be an object' }], stats: {} };
  }
  if (document.$type !== 'FMahoWorldSceneManifest') {
    fail('worldSceneManifest.$type', 'SCHEMA_VALUE', 'must be "FMahoWorldSceneManifest"');
  }
  if (document.$version !== 1) {
    fail('worldSceneManifest.$version', 'SCHEMA_VALUE', 'must be 1');
  }
  if (typeof document.worldName !== 'string' || document.worldName.length === 0) {
    fail('worldSceneManifest.worldName', 'SCHEMA_REQUIRED', 'must be a non-empty string');
  }
  for (const key of ['worldBoundsMin', 'worldBoundsMax']) {
    if (!Array.isArray(document[key]) || document[key].length !== 3 || !document[key].every((entry) => typeof entry === 'number')) {
      fail(`worldSceneManifest.${key}`, 'SCHEMA_TYPE', 'must be three numbers');
    }
  }
  for (const key of ['meshes', 'textures', 'materials', 'instances', 'lights', 'playerStarts', 'benchmarkCameras']) {
    if (!Array.isArray(document[key])) {
      fail(`worldSceneManifest.${key}`, 'SCHEMA_TYPE', 'must be an array');
    }
  }
  if (document.worldFx === null || typeof document.worldFx !== 'object') {
    fail('worldSceneManifest.worldFx', 'SCHEMA_TYPE', 'must be an object');
  } else {
    // `worldFx.skyLight.color` is a NORMALISED LINEAR triple. The exporter used to copy
    // `USkyLightComponent::LightColor` (an `FColor`, 0-255 sRGB) into it raw, so the manifest carried
    // `[196, 240, 255]` and the engine multiplied the sky probe by 255. Any component outside `[0, 1]`
    // is that leak, not a legal HDR value: luminance belongs to `intensityScale`.
    const skyLightColor = document.worldFx.skyLight?.color;
    if (Array.isArray(skyLightColor) && skyLightColor.length === 3) {
      skyLightColor.forEach((component, channel) => {
        if (!(typeof component === 'number' && component >= 0 && component <= 1)) {
          fail(
            `worldSceneManifest.worldFx.skyLight.color[${channel}]`,
            'SCHEMA_RANGE',
            `must be a normalised linear component in [0, 1] (got ${component}); a 0-255 FColor has to ` +
              'be converted to linear before it reaches the manifest',
          );
        }
      });
    }
  }
  // Additive completeness collections. They are validated only when present, so a manifest emitted by
  // an older converter keeps validating unchanged.
  for (const key of ['skeletalInstances', 'decals', 'reflectionCaptures', 'emitters', 'audioSources']) {
    if (document[key] !== undefined && !Array.isArray(document[key])) {
      fail(`worldSceneManifest.${key}`, 'SCHEMA_TYPE', 'must be an array');
    }
  }
  const meshIds = new Set();
  for (const [index, mesh] of (document.meshes ?? []).entries()) {
    const path = `worldSceneManifest.meshes[${index}]`;
    if (typeof mesh.meshId !== 'string' || mesh.meshId.length === 0) {
      fail(`${path}.meshId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
      continue;
    }
    if (meshIds.has(mesh.meshId)) {
      fail(`${path}.meshId`, 'SCHEMA_UNIQUE', `duplicate mesh id "${mesh.meshId}"`);
    }
    meshIds.add(mesh.meshId);
    if (typeof mesh.glbPath !== 'string' || !mesh.glbPath.endsWith('.glb')) {
      fail(`${path}.glbPath`, 'SCHEMA_FORMAT', 'must be a .glb path');
    }
  }
  const textureIds = new Set((document.textures ?? []).map((texture) => texture.textureId));
  const materialIds = new Set((document.materials ?? []).map((material) => material.materialId));
  for (const [index, texture] of (document.textures ?? []).entries()) {
    const path = `worldSceneManifest.textures[${index}]`;
    if (typeof texture.textureId !== 'string' || texture.textureId.length === 0) {
      fail(`${path}.textureId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (typeof texture.pngPath !== 'string' || !texture.pngPath.endsWith('.png')) {
      fail(`${path}.pngPath`, 'SCHEMA_FORMAT', 'must be a .png path');
    }
  }
  const slotKeys = [
    'albedoTextureId',
    // Set only on a decal whose RGBA albedo was baked from an independent colour + mask pair.
    'opacityMaskTextureId',
    'normalTextureId',
    'ormTextureId',
    'roughnessTextureId',
    'metallicTextureId',
    'emissiveTextureId',
    'ambientOcclusionTextureId',
  ];
  for (const [index, material] of (document.materials ?? []).entries()) {
    const path = `worldSceneManifest.materials[${index}]`;
    if (typeof material.materialId !== 'string' || material.materialId.length === 0) {
      fail(`${path}.materialId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    for (const key of ['baseColorFactor', 'roughnessFactor', 'metallicFactor', 'emissiveFactor', 'alphaCutoff']) {
      const value = material[key];
      const isNumberArray = Array.isArray(value) && value.every((entry) => typeof entry === 'number');
      if (typeof value !== 'number' && !isNumberArray) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a number or an array of numbers');
      }
    }
    for (const key of slotKeys) {
      const value = material[key];
      // An ABSENT slot is legal: `opacityMaskTextureId` is emitted only on a decal whose albedo was
      // baked from an independent colour + mask pair, so a plain material simply does not carry it.
      if (value === undefined) {
        continue;
      }
      if (value !== null && typeof value !== 'string') {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a texture id or null');
        continue;
      }
      if (typeof value === 'string' && textureIds.size > 0 && !textureIds.has(value)) {
        fail(`${path}.${key}`, 'REF_UNRESOLVED', `texture "${value}" is not declared in textures[]`);
      }
    }
    for (const key of ['mmatPath', 'mmatinstPath']) {
      const value = material[key];
      if (value !== null && (typeof value !== 'string' || value.length === 0)) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a path or null');
      }
    }
    for (const [key, length] of [['shadowTint', 3], ['uvTiling', 2], ['uvSubRect', 4]]) {
      const value = material[key];
      if (value === undefined || value === null) {
        continue;
      }
      if (!Array.isArray(value) || value.length !== length || !value.every((entry) => typeof entry === 'number')) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', `must be ${length} numbers`);
      }
    }
    // The SubUV rectangle is `[offsetU, offsetV, scaleU, scaleV]`: a cell of the sheet, so it must be a
    // real, positive sub-window inside `[0, 1]`. A scale of 0 would sample one texel of the atlas for
    // the whole decal (the "the line became a smear" bug), and a negative scale is a mirror the runtime
    // supports but a converter must never invent.
    if (Array.isArray(material.uvSubRect) && material.uvSubRect.length === 4) {
      const [offsetU, offsetV, scaleU, scaleV] = material.uvSubRect;
      const bInside = offsetU >= 0 && offsetV >= 0 && offsetU <= 1 && offsetV <= 1;
      if (!(scaleU > 0) || !(scaleV > 0) || !bInside || offsetU + scaleU > 1.000001 || offsetV + scaleV > 1.000001) {
        fail(`${path}.uvSubRect`, 'SCHEMA_RANGE',
          'must be a positive sub-rectangle of the unit square (offset in [0,1], offset + scale <= 1)');
      }
    }
    if (material.opacityLevel !== undefined && material.opacityLevel !== null) {
      if (typeof material.opacityLevel !== 'number' || !Number.isFinite(material.opacityLevel)
          || material.opacityLevel < 0) {
        fail(`${path}.opacityLevel`, 'SCHEMA_TYPE', 'must be a finite, non-negative number');
      }
    }
    for (const key of ['directLightScale', 'shadowDirectLightScale', 'toonRampHardness', 'emissiveIntensity']) {
      const value = material[key];
      if (value === undefined || value === null) {
        continue;
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be a finite number');
      }
    }
    if (material.isBlockoutMaterial !== undefined && typeof material.isBlockoutMaterial !== 'boolean') {
      fail(`${path}.isBlockoutMaterial`, 'SCHEMA_TYPE', 'must be a boolean');
    }
  }
  for (const [index, instance] of (document.instances ?? []).entries()) {
    const path = `worldSceneManifest.instances[${index}]`;
    if (typeof instance.guid !== 'string' || !/^[0-9a-f]{32}$/.test(instance.guid)) {
      fail(`${path}.guid`, 'SCHEMA_FORMAT', 'must be 32 lowercase hex characters');
    }
    if (instance.meshId !== null && instance.meshId !== undefined && typeof instance.meshId === 'string') {
      if (meshIds.size > 0 && !meshIds.has(instance.meshId)) {
        fail(`${path}.meshId`, 'REF_UNRESOLVED', `mesh "${instance.meshId}" is not declared in meshes[]`);
      }
    }
    for (const key of ['position', 'rotationEuler', 'scale', 'boundsMin', 'boundsMax']) {
      if (!Array.isArray(instance[key]) || instance[key].length !== 3) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be three numbers');
        continue;
      }
      if (key === 'boundsMin' || key === 'boundsMax') {
        continue;
      }
      if (!instance[key].every((entry) => typeof entry === 'number')) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be three numbers');
      }
    }
    for (const materialId of instance.materialIds ?? []) {
      if (materialIds.size > 0 && !materialIds.has(materialId)) {
        fail(`${path}.materialIds`, 'REF_UNRESOLVED', `material "${materialId}" is not declared in materials[]`);
      }
    }
    if (instance.isBlockout !== undefined && typeof instance.isBlockout !== 'boolean') {
      fail(`${path}.isBlockout`, 'SCHEMA_TYPE', 'must be a boolean');
    }
    if (instance.isMirrored !== undefined && typeof instance.isMirrored !== 'boolean') {
      fail(`${path}.isMirrored`, 'SCHEMA_TYPE', 'must be a boolean');
    }
  }
  // Each completeness record must be addressable by id and carry a real Maho position, and every
  // material / mesh it names must resolve — a dangling decal material is as broken as a dangling mesh.
  const validatePosition = (path, value) => {
    if (!Array.isArray(value) || value.length !== 3 || !value.every((entry) => typeof entry === 'number')) {
      fail(`${path}.position`, 'SCHEMA_TYPE', 'must be three numbers');
      return false;
    }
    return true;
  };
  const validateMahoTransform = (path, record) => {
    validatePosition(path, record.position);
    for (const key of ['rotationEuler', 'scale']) {
      if (!Array.isArray(record[key]) || record[key].length !== 3) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be three numbers');
      }
    }
  };
  for (const [index, record] of (document.skeletalInstances ?? []).entries()) {
    const path = `worldSceneManifest.skeletalInstances[${index}]`;
    if (typeof record.guid !== 'string' || !/^[0-9a-f]{32}$/.test(record.guid)) {
      fail(`${path}.guid`, 'SCHEMA_FORMAT', 'must be 32 lowercase hex characters');
    }
    if (record.meshId !== null && meshIds.size > 0 && !meshIds.has(record.meshId)) {
      fail(`${path}.meshId`, 'REF_UNRESOLVED', `mesh "${record.meshId}" is not declared in meshes[]`);
    }
    if (record.meshType !== undefined && record.meshType !== 'SkeletalMesh') {
      fail(`${path}.meshType`, 'SCHEMA_VALUE', 'must be "SkeletalMesh"');
    }
    validateMahoTransform(path, record);
    for (const materialId of record.materialIds ?? []) {
      if (materialIds.size > 0 && !materialIds.has(materialId)) {
        fail(`${path}.materialIds`, 'REF_UNRESOLVED', `material "${materialId}" is not declared in materials[]`);
      }
    }
  }
  // ── `boundsMin[i] <= boundsMax[i]` is a HARD conservation property ───────────────────────────
  //
  // The two corners ARE the AABB: a frustum cull and a spatial acceleration tree derive their test from
  // them alone, so one inverted axis makes an object permanently invisible (it was 33/33 skeletal
  // instances, truck cabs included). Refuse it here, on both collections, so no hand-written or
  // old-converter manifest can ship it.
  for (const collectionName of ['instances', 'skeletalInstances']) {
    for (const [index, record] of (document[collectionName] ?? []).entries()) {
      const boundsMin = record?.boundsMin;
      const boundsMax = record?.boundsMax;
      if (
        !Array.isArray(boundsMin) ||
        boundsMin.length !== 3 ||
        !Array.isArray(boundsMax) ||
        boundsMax.length !== 3
      ) {
        continue;
      }
      const invertedAxis = [0, 1, 2].find(
        (axis) =>
          !(Number.isFinite(boundsMin[axis]) && Number.isFinite(boundsMax[axis])) ||
          boundsMin[axis] > boundsMax[axis],
      );
      if (invertedAxis !== undefined) {
        fail(
          `worldSceneManifest.${collectionName}[${index}].boundsMin`,
          'SCHEMA_RANGE',
          `boundsMin[${invertedAxis}] (${boundsMin[invertedAxis]}) must not exceed boundsMax[${invertedAxis}] ` +
            `(${boundsMax[invertedAxis]}): an inverted AABB is culled away by construction`,
        );
      }
    }
  }
  for (const [index, record] of (document.decals ?? []).entries()) {
    const path = `worldSceneManifest.decals[${index}]`;
    if (typeof record.decalId !== 'string' || record.decalId.length === 0) {
      fail(`${path}.decalId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (record.materialId !== null && record.materialId !== undefined && record.materialId !== '') {
      if (materialIds.size > 0 && !materialIds.has(record.materialId)) {
        fail(`${path}.materialId`, 'REF_UNRESOLVED', `material "${record.materialId}" is not declared in materials[]`);
      }
    }
    validateMahoTransform(path, record);
    if (!Array.isArray(record.halfExtentMeters) || record.halfExtentMeters.length !== 3) {
      fail(`${path}.halfExtentMeters`, 'SCHEMA_TYPE', 'must be three numbers');
    }
  }
  for (const [index, record] of (document.reflectionCaptures ?? []).entries()) {
    const path = `worldSceneManifest.reflectionCaptures[${index}]`;
    if (typeof record.captureId !== 'string' || record.captureId.length === 0) {
      fail(`${path}.captureId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (record.captureType !== undefined && !['Sphere', 'Box'].includes(record.captureType)) {
      fail(`${path}.captureType`, 'SCHEMA_ENUM', 'must be "Sphere" or "Box"');
    }
    validateMahoTransform(path, record);
  }
  for (const [index, record] of (document.emitters ?? []).entries()) {
    const path = `worldSceneManifest.emitters[${index}]`;
    if (typeof record.emitterId !== 'string' || record.emitterId.length === 0) {
      fail(`${path}.emitterId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (record.emitterSystemType !== undefined && !['Cascade', 'Niagara'].includes(record.emitterSystemType)) {
      fail(`${path}.emitterSystemType`, 'SCHEMA_ENUM', 'must be "Cascade" or "Niagara"');
    }
    validateMahoTransform(path, record);
  }
  for (const [index, record] of (document.audioSources ?? []).entries()) {
    const path = `worldSceneManifest.audioSources[${index}]`;
    if (typeof record.audioId !== 'string' || record.audioId.length === 0) {
      fail(`${path}.audioId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    validateMahoTransform(path, record);
  }
  for (const [index, light] of (document.lights ?? []).entries()) {
    const path = `worldSceneManifest.lights[${index}]`;
    if (!['Directional', 'Point', 'Spot', 'Rect', 'Sky'].includes(light.lightType)) {
      fail(`${path}.lightType`, 'SCHEMA_ENUM', 'must be Directional, Point, Spot, Rect or Sky');
    }
    const direction = light.direction ?? [];
    const length = Math.hypot(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
    if (!(direction.length === 3) || Math.abs(length - 1) > 1e-4) {
      fail(`${path}.direction`, 'SCHEMA_FORMAT', 'must be a unit vector');
    }
  }
  for (const [index, playerStart] of (document.playerStarts ?? []).entries()) {
    const path = `worldSceneManifest.playerStarts[${index}]`;
    if (typeof playerStart.name !== 'string' || playerStart.name.length === 0) {
      fail(`${path}.name`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    if (!Array.isArray(playerStart.position) || playerStart.position.length !== 3) {
      fail(`${path}.position`, 'SCHEMA_TYPE', 'must be three numbers');
    }
    if (typeof playerStart.yawRadians !== 'number' || !Number.isFinite(playerStart.yawRadians)) {
      fail(`${path}.yawRadians`, 'SCHEMA_TYPE', 'must be a finite number');
    }
  }
  for (const [index, camera] of (document.benchmarkCameras ?? []).entries()) {
    const path = `worldSceneManifest.benchmarkCameras[${index}]`;
    if (typeof camera.cameraId !== 'string' || camera.cameraId.length === 0) {
      fail(`${path}.cameraId`, 'SCHEMA_REQUIRED', 'must be a non-empty string');
    }
    for (const key of ['position', 'target', 'up']) {
      if (!Array.isArray(camera[key]) || camera[key].length !== 3) {
        fail(`${path}.${key}`, 'SCHEMA_TYPE', 'must be three numbers');
      }
    }
    if (typeof camera.fovYRadians !== 'number' || !(camera.fovYRadians > 0)) {
      fail(`${path}.fovYRadians`, 'SCHEMA_TYPE', 'must be a positive number');
    }
    if (camera.ueReferenceShot !== null && typeof camera.ueReferenceShot !== 'string') {
      fail(`${path}.ueReferenceShot`, 'SCHEMA_TYPE', 'must be a relative path or null');
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    stats: {
      meshCount: document.meshes?.length ?? 0,
      textureCount: document.textures?.length ?? 0,
      materialCount: document.materials?.length ?? 0,
      instanceCount: document.instances?.length ?? 0,
      mirroredInstanceCount: (document.instances ?? []).filter((entry) => entry.isMirrored === true).length,
      skeletalInstanceCount: document.skeletalInstances?.length ?? 0,
      decalCount: document.decals?.length ?? 0,
      reflectionCaptureCount: document.reflectionCaptures?.length ?? 0,
      emitterCount: document.emitters?.length ?? 0,
      audioSourceCount: document.audioSources?.length ?? 0,
      lightCount: document.lights?.length ?? 0,
      playerStartCount: document.playerStarts?.length ?? 0,
      cameraCount: document.benchmarkCameras?.length ?? 0,
    },
  };
}

/**
 * Emit the scene document file record for a world.
 *
 * @param {string} sceneName
 * @param {object} document
 * @returns {{ relativePath: string, document: object }}
 */
export function sceneFile(sceneName, document) {
  return {
    relativePath: `Content/Scenes/${safeFileStem(sceneName, 'Scene')}.mscene`,
    document,
  };
}

/**
 * Compute the rotation a Maho camera needs so `-Z` points at `target` (used by diagnostics/tests).
 *
 * @param {number[]} position
 * @param {number[]} target
 * @returns {number[]} Euler radians
 */
export function lookAtEuler(position, target) {
  const forward = normalizeVector(
    [target[0] - position[0], target[1] - position[1], target[2] - position[2]],
    [0, 0, -1],
  );
  const yaw = Math.atan2(-forward[0], -forward[2]);
  const pitch = Math.asin(Math.max(-1, Math.min(1, forward[1])));
  return quatToEulerXyz(rotatorToQuaternionMaho([(pitch * 180) / Math.PI, (yaw * 180) / Math.PI, 0]));
}
