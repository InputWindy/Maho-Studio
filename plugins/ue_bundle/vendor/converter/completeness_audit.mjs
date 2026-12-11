/**
 * Three-way export-completeness audit: UE level -> Bundle v1 -> Maho project.
 *
 * The pipeline has three independent record stores, and "the conversion worked" only means something if
 * all three agree:
 *
 *   1. `<bundle>/export_completeness_report.json` — what the UE level REALLY contains, per component
 *      class, counted by the exporter while it walked the level.
 *   2. the Bundle documents (`world.json`, `materials.json`, `meshes/index.json`) — what the exporter
 *      actually wrote down.
 *   3. `world_scene_manifest.json` — what the converter actually carried into Maho space.
 *
 * This module reconciles them. It is deliberately a PURE function over already-parsed documents so the
 * conversion report and the standalone `scripts/audit_export_completeness.mjs` gate can never drift
 * apart: they call the same code.
 *
 * Zero third-party dependencies, zero clock, zero randomness: two runs over the same inputs produce
 * byte-identical output.
 */

/**
 * How many synthetic PlayerStart eye cameras the exporter adds to `bookmarkCameras[]`.
 *
 * Mirrors `player_start_eye_cameras(..., limit=2)` in `ue_exporter/ue_export_to_maho.py`: the two are
 * one contract, so a change on either side has to change both (the test suite pins it).
 */
export const PLAYER_START_EYE_CAMERA_LIMIT = 2;

/** The UE component / actor classes the coverage table is keyed by. */
export const COMPLETENESS_CLASS_NAMES = Object.freeze([
  'StaticMeshComponent',
  'InstancedStaticMeshComponent',
  'SkeletalMeshComponent',
  'DecalComponent',
  'LightComponent',
  'SkyLightComponent',
  'ReflectionCaptureComponent',
  'ParticleSystemComponent',
  'NiagaraComponent',
  'AudioComponent',
  'CameraComponent',
  'SkyAtmosphereComponent',
  'VolumetricCloudComponent',
  'ExponentialHeightFogComponent',
  'PostProcessVolume',
  'Landscape',
  'WaterBody',
  'PlayerStart',
  'Foliage',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function round(value, decimals = 6) {
  return Number(Number(value).toFixed(decimals));
}

function ratio(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return 1;
  }
  return round(numerator / denominator, 6);
}

/**
 * The distinct `clusterId`s of one instance source type: a HISM / foliage CLUSTER is one UE component,
 * while `instances[]` holds its expanded members, so the two must be counted differently.
 *
 * @param {object[]} instances
 * @param {string} sourceType
 * @returns {number}
 */
function distinctClusterCount(instances, sourceType) {
  const ids = new Set();
  for (const instance of instances) {
    if (instance?.instanceSourceType !== sourceType) {
      continue;
    }
    ids.add(instance.clusterId ?? '');
  }
  return ids.size;
}

/**
 * How many `CameraComponent` records the level really owns.
 *
 * The exporter also mints ONE synthetic bookmark camera per `APlayerStart` (the eye-height viewpoint
 * used for reference shots), and it caps those at two (`player_start_eye_cameras(..., limit=2)`). So
 * `bookmarkCameras[]` is legitimately larger than the level's component count; the synthetic records
 * are subtracted before comparing against the UE denominator.
 *
 * @param {object} world
 * @param {number} totalRecords
 * @returns {number}
 */
export function syntheticEyeCameraCount(world, totalRecords) {
  const playerStarts = arrayOrEmpty(world?.playerStarts).length;
  return Math.min(PLAYER_START_EYE_CAMERA_LIMIT, playerStarts, totalRecords);
}

/**
 * The per-class record counts the BUNDLE really carries.
 *
 * @param {object} world parsed `world.json`
 * @returns {Record<string, number>}
 */
export function bundleClassCounts(world) {
  const lights = arrayOrEmpty(world?.lights).length;
  const emitters = arrayOrEmpty(world?.emitters);
  const decals = arrayOrEmpty(world?.decals);
  const captures = arrayOrEmpty(world?.reflectionCaptures);
  const cameraRecords = arrayOrEmpty(world?.bookmarkCameras).length;
  const worldFx = isPlainObject(world?.worldFx) ? world.worldFx : {};
  return {
    StaticMeshComponent: arrayOrEmpty(world?.actors).length,
    InstancedStaticMeshComponent: arrayOrEmpty(world?.hismClusters).length,
    SkeletalMeshComponent: arrayOrEmpty(world?.skeletalMeshes).length,
    DecalComponent: decals.length,
    LightComponent: lights,
    SkyLightComponent: worldFx.skyLight ? 1 : 0,
    ReflectionCaptureComponent: captures.length,
    ParticleSystemComponent: emitters.filter((entry) => entry?.emitterSystemType !== 'Niagara').length,
    NiagaraComponent: emitters.filter((entry) => entry?.emitterSystemType === 'Niagara').length,
    AudioComponent: arrayOrEmpty(world?.audioSources).length,
    CameraComponent: Math.max(0, cameraRecords - syntheticEyeCameraCount(world, cameraRecords)),
    SkyAtmosphereComponent: worldFx.atmosphere ? 1 : 0,
    VolumetricCloudComponent: worldFx.volumetricCloud ? 1 : 0,
    ExponentialHeightFogComponent: worldFx.heightFog ? 1 : 0,
    PostProcessVolume: worldFx.postProcess ? 1 : 0,
    Landscape: world?.landscape ? 1 : 0,
    WaterBody: arrayOrEmpty(world?.waterBodies).length,
    PlayerStart: arrayOrEmpty(world?.playerStarts).length,
    Foliage: arrayOrEmpty(world?.foliageClusters).length,
  };
}

/**
 * The per-class record counts the MAHO `world_scene_manifest.json` really carries.
 *
 * @param {object} manifest parsed `world_scene_manifest.json`
 * @returns {Record<string, number>}
 */
export function mahoClassCounts(manifest) {
  const instances = arrayOrEmpty(manifest?.instances);
  const emitters = arrayOrEmpty(manifest?.emitters);
  const worldFx = isPlainObject(manifest?.worldFx) ? manifest.worldFx : {};
  const cameraRecords = arrayOrEmpty(manifest?.benchmarkCameras).length;
  return {
    StaticMeshComponent: instances.filter((entry) => entry?.instanceSourceType === 'StaticActor').length,
    InstancedStaticMeshComponent: distinctClusterCount(instances, 'HierarchicalInstance'),
    SkeletalMeshComponent: arrayOrEmpty(manifest?.skeletalInstances).length,
    DecalComponent: arrayOrEmpty(manifest?.decals).length,
    LightComponent: arrayOrEmpty(manifest?.lights).length,
    SkyLightComponent: worldFx.skyLight ? 1 : 0,
    ReflectionCaptureComponent: arrayOrEmpty(manifest?.reflectionCaptures).length,
    ParticleSystemComponent: emitters.filter((entry) => entry?.emitterSystemType !== 'Niagara').length,
    NiagaraComponent: emitters.filter((entry) => entry?.emitterSystemType === 'Niagara').length,
    AudioComponent: arrayOrEmpty(manifest?.audioSources).length,
    CameraComponent: Math.max(
      0,
      cameraRecords -
        Math.min(PLAYER_START_EYE_CAMERA_LIMIT, arrayOrEmpty(manifest?.playerStarts).length, cameraRecords),
    ),
    SkyAtmosphereComponent: worldFx.atmosphere ? 1 : 0,
    VolumetricCloudComponent: worldFx.volumetricCloud ? 1 : 0,
    ExponentialHeightFogComponent: worldFx.heightFog ? 1 : 0,
    PostProcessVolume: worldFx.postProcess ? 1 : 0,
    Landscape: worldFx.terrain ? 1 : 0,
    WaterBody: worldFx.water?.waterBodyCount ?? 0,
    PlayerStart: arrayOrEmpty(manifest?.playerStarts).length,
    Foliage: worldFx.foliage?.clusterCount ?? distinctClusterCount(instances, 'Foliage'),
  };
}

/**
 * Every id a Maho `world_scene_manifest.json` assumes resolves, checked against the Bundle.
 *
 * @param {object} request
 * @returns {{ dangling: object[], count: number }}
 */
export function collectDanglingReferences(request) {
  const { world, materialsDocument, meshIndexDocument, sceneManifestDocument: manifest } = request;
  const materialIds = new Set([
    ...arrayOrEmpty(materialsDocument?.masterMaterials).map((entry) => entry?.materialId),
    ...arrayOrEmpty(materialsDocument?.materialInstances).map((entry) => entry?.materialInstanceId),
  ]);
  const textureIds = new Set(arrayOrEmpty(materialsDocument?.textures).map((entry) => entry?.textureId));
  const bundleMeshIds = new Set(arrayOrEmpty(meshIndexDocument?.meshes).map((entry) => entry?.meshId));
  const manifestMeshIds = new Set(arrayOrEmpty(manifest?.meshes).map((entry) => entry?.meshId));
  const manifestMaterialIds = new Set(arrayOrEmpty(manifest?.materials).map((entry) => entry?.materialId));
  const manifestTextureIds = new Set(arrayOrEmpty(manifest?.textures).map((entry) => entry?.textureId));
  const dangling = [];

  const checkBundleMaterial = (materialId, path) => {
    if (typeof materialId !== 'string' || materialId.length === 0) {
      return;
    }
    if (materialIds.size > 0 && !materialIds.has(materialId)) {
      dangling.push({ path, domainType: 'Bundle', id: materialId, referenceType: 'Material' });
    }
  };
  const checkBundleMesh = (meshId, path) => {
    if (typeof meshId !== 'string' || meshId.length === 0) {
      return;
    }
    if (bundleMeshIds.size > 0 && !bundleMeshIds.has(meshId)) {
      dangling.push({ path, domainType: 'Bundle', id: meshId, referenceType: 'Mesh' });
    }
  };
  const checkMahoMaterial = (materialId, path) => {
    if (typeof materialId !== 'string' || materialId.length === 0) {
      return;
    }
    if (manifestMaterialIds.size > 0 && !manifestMaterialIds.has(materialId)) {
      dangling.push({ path, domainType: 'Maho', id: materialId, referenceType: 'Material' });
    }
  };
  const checkMahoMesh = (meshId, path) => {
    if (typeof meshId !== 'string' || meshId.length === 0) {
      return;
    }
    if (manifestMeshIds.size > 0 && !manifestMeshIds.has(meshId)) {
      dangling.push({ path, domainType: 'Maho', id: meshId, referenceType: 'Mesh' });
    }
  };
  const checkMahoTexture = (textureId, path) => {
    if (typeof textureId !== 'string' || textureId.length === 0) {
      return;
    }
    if (manifestTextureIds.size > 0 && !manifestTextureIds.has(textureId)) {
      dangling.push({ path, domainType: 'Maho', id: textureId, referenceType: 'Texture' });
    }
  };

  // ── Bundle-side references ────────────────────────────────────────────────────────────────
  arrayOrEmpty(world?.actors).forEach((actor, index) => {
    checkBundleMesh(actor?.meshId, `world.actors[${index}].meshId`);
    arrayOrEmpty(actor?.materialIds).forEach((id, materialIndex) =>
      checkBundleMaterial(id, `world.actors[${index}].materialIds[${materialIndex}]`),
    );
  });
  arrayOrEmpty(world?.decals).forEach((decal, index) =>
    checkBundleMaterial(decal?.materialId, `world.decals[${index}].materialId`),
  );
  arrayOrEmpty(world?.skeletalMeshes).forEach((record, index) => {
    checkBundleMesh(record?.meshId, `world.skeletalMeshes[${index}].meshId`);
    arrayOrEmpty(record?.materialIds).forEach((id, materialIndex) =>
      checkBundleMaterial(id, `world.skeletalMeshes[${index}].materialIds[${materialIndex}]`),
    );
  });
  arrayOrEmpty(meshIndexDocument?.meshes).forEach((mesh, index) => {
    arrayOrEmpty(mesh?.materialSlots).forEach((slot, slotIndex) =>
      checkBundleMaterial(slot?.materialId, `meshes/index.meshes[${index}].materialSlots[${slotIndex}].materialId`),
    );
  });
  arrayOrEmpty(materialsDocument?.masterMaterials).forEach((master, index) => {
    arrayOrEmpty(master?.textureParameters).forEach((entry, entryIndex) => {
      if (textureIds.size > 0 && typeof entry?.textureId === 'string' && !textureIds.has(entry.textureId)) {
        dangling.push({
          path: `materials.masterMaterials[${index}].textureParameters[${entryIndex}].textureId`,
          domainType: 'Bundle',
          id: entry.textureId,
          referenceType: 'Texture',
        });
      }
    });
  });

  // ── Maho-side references ──────────────────────────────────────────────────────────────────
  arrayOrEmpty(manifest?.meshes).forEach((mesh, index) => {
    arrayOrEmpty(mesh?.materialSlots).forEach((slot, slotIndex) =>
      checkMahoMaterial(slot?.materialId, `worldSceneManifest.meshes[${index}].materialSlots[${slotIndex}].materialId`),
    );
  });
  arrayOrEmpty(manifest?.instances).forEach((instance, index) => {
    checkMahoMesh(instance?.meshId, `worldSceneManifest.instances[${index}].meshId`);
    arrayOrEmpty(instance?.materialIds).forEach((id, materialIndex) =>
      checkMahoMaterial(id, `worldSceneManifest.instances[${index}].materialIds[${materialIndex}]`),
    );
  });
  arrayOrEmpty(manifest?.skeletalInstances).forEach((record, index) => {
    checkMahoMesh(record?.meshId, `worldSceneManifest.skeletalInstances[${index}].meshId`);
    arrayOrEmpty(record?.materialIds).forEach((id, materialIndex) =>
      checkMahoMaterial(id, `worldSceneManifest.skeletalInstances[${index}].materialIds[${materialIndex}]`),
    );
  });
  arrayOrEmpty(manifest?.decals).forEach((decal, index) => {
    if (typeof decal?.materialId === 'string' && decal.materialId.length > 0) {
      checkMahoMaterial(decal.materialId, `worldSceneManifest.decals[${index}].materialId`);
    }
  });
  const materialSlotKeys = [
    'albedoTextureId',
    // A baked decal keeps its source mask addressable here, so it must resolve like any other slot.
    'opacityMaskTextureId',
    'normalTextureId',
    'ormTextureId',
    'roughnessTextureId',
    'metallicTextureId',
    'emissiveTextureId',
    'ambientOcclusionTextureId',
  ];
  arrayOrEmpty(manifest?.materials).forEach((material, index) => {
    for (const key of materialSlotKeys) {
      checkMahoTexture(material?.[key], `worldSceneManifest.materials[${index}].${key}`);
    }
  });

  dangling.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : left.id < right.id ? -1 : 1,
  );
  return { dangling, count: dangling.length };
}

/**
 * The decal-material coverage: every decal material must exist AND its albedo PNG must be on disk.
 *
 * @param {object} request
 * @returns {object}
 */
export function auditDecalMaterials(request) {
  const { world, materialsDocument, sceneManifestDocument: manifest } = request;
  const decals = arrayOrEmpty(world?.decals);
  const distinctMaterialIds = [...new Set(decals.map((decal) => decal?.materialId).filter(Boolean))].sort();
  const manifestDecalMaterials = new Set(
    arrayOrEmpty(manifest?.decals).map((decal) => decal?.materialId).filter(Boolean),
  );
  const manifestMaterialById = new Map(
    arrayOrEmpty(manifest?.materials).map((material) => [material?.materialId, material]),
  );
  const missingMaterialIds = [];
  const withoutAlbedoTextureIds = [];
  const missingAlbedoPngMaterialIds = [];
  for (const materialId of distinctMaterialIds) {
    const material = manifestMaterialById.get(materialId) ?? null;
    if (material === null || !manifestDecalMaterials.has(materialId)) {
      missingMaterialIds.push(materialId);
      continue;
    }
    if (typeof material.albedoTextureId !== 'string' || material.albedoTextureId.length === 0) {
      withoutAlbedoTextureIds.push(materialId);
      continue;
    }
    if (Array.isArray(request.missingPngTextureIds) && request.missingPngTextureIds.includes(material.albedoTextureId)) {
      missingAlbedoPngMaterialIds.push(materialId);
    }
  }
  return {
    decalCount: decals.length,
    distinctDecalMaterialCount: distinctMaterialIds.length,
    decalMaterialIds: distinctMaterialIds,
    unresolvedDecalMaterialIds: missingMaterialIds.sort(),
    decalMaterialsWithoutAlbedoTextureIds: withoutAlbedoTextureIds.sort(),
    decalMaterialsWithMissingAlbedoPngIds: missingAlbedoPngMaterialIds.sort(),
    bundleMasterMaterialCount: arrayOrEmpty(materialsDocument?.masterMaterials).length,
    bundleMaterialInstanceCount: arrayOrEmpty(materialsDocument?.materialInstances).length,
    textureCount: arrayOrEmpty(materialsDocument?.textures).length,
  };
}

/**
 * Skeletal-mesh coverage: how many `SK_*` `.glb` files the Bundle carries and how many are non-empty.
 *
 * @param {object} request
 * @returns {object}
 */
export function auditSkeletalMeshes(request) {
  const meshIndexDocument = request.meshIndexDocument;
  const sceneManifestDocument = request.sceneManifestDocument;
  const skeletalEntries = arrayOrEmpty(meshIndexDocument?.meshes).filter(
    (mesh) => mesh?.meshType === 'SkeletalMesh',
  );
  const emptyGlbMeshIds = [];
  if (typeof request.bundleDir === 'string' && request.fileSystem !== null && request.fileSystem !== undefined) {
    for (const mesh of skeletalEntries) {
      const absolute = request.fileSystem.join(request.bundleDir, mesh.file);
      const size = request.fileSystem.sizeOf(absolute);
      if (size <= 0) {
        emptyGlbMeshIds.push(mesh.meshId);
      }
    }
  }
  return {
    skeletalMeshFileCount: skeletalEntries.length,
    skeletalMeshIds: skeletalEntries.map((mesh) => mesh.meshId).sort(),
    emptyGlbMeshIds: emptyGlbMeshIds.sort(),
    skeletalInstanceCount: arrayOrEmpty(request.world?.skeletalMeshes).length,
    convertedSkeletalInstanceCount: arrayOrEmpty(sceneManifestDocument?.skeletalInstances).length,
    convertedSkeletalMeshCount: arrayOrEmpty(sceneManifestDocument?.meshes).filter(
      (mesh) => mesh?.meshType === 'SkeletalMesh',
    ).length,
  };
}

/**
 * Mirror coverage: how many records have `det(scale) < 0` on each side of the pipeline.
 *
 * @param {object} request
 * @returns {object}
 */
export function auditMirrors(request) {
  const actors = arrayOrEmpty(request.world?.actors);
  const derivedMirrored = actors.filter((actor) => {
    const scale = actor?.transform?.scale;
    return Array.isArray(scale) && scale.length === 3 && scale[0] * scale[1] * scale[2] < 0;
  }).length;
  const declaredMirrored = actors.filter((actor) => actor?.isMirrored === true).length;
  const manifestInstances = arrayOrEmpty(request.sceneManifestDocument?.instances);
  const manifestMirrored = manifestInstances.filter((instance) => instance?.isMirrored === true).length;
  const skeletalMirrored = arrayOrEmpty(request.sceneManifestDocument?.skeletalInstances).filter(
    (instance) => instance?.isMirrored === true,
  ).length;
  return {
    bundleActorCount: actors.length,
    bundleDerivedMirroredActorCount: derivedMirrored,
    bundleDeclaredMirroredActorCount: declaredMirrored,
    bundleMirrorFlagAgreesWithDeterminant: derivedMirrored === declaredMirrored,
    mahoMirroredInstanceCount: manifestMirrored,
    mahoMirroredSkeletalInstanceCount: skeletalMirrored,
    mirrorsConserved: derivedMirrored <= manifestMirrored,
  };
}

/**
 * The classes whose Bundle record is a CLUSTER but whose Maho record is one entry per expanded
 * INSTANCE.
 *
 * A HISM / foliage component becomes one `world.hismClusters[]` entry and N `instances[]` entries. The
 * two are not comparable one-to-one, and a cluster with ZERO placed instances (an empty HISM component)
 * legitimately produces no Maho instance at all — that is full conservation, not a loss. These classes
 * are therefore reconciled on their expanded instance counts, and only a cluster that HAD instances and
 * lost them counts as a break.
 */
const INSTANCED_CLASS_NAMES = Object.freeze(['InstancedStaticMeshComponent', 'Foliage']);

/**
 * How many instances a Bundle's clusters expand to.
 *
 * @param {object} world
 * @param {string} className
 * @returns {number}
 */
function bundleExpandedInstanceCount(world, className) {
  const clusters =
    className === 'Foliage' ? arrayOrEmpty(world?.foliageClusters) : arrayOrEmpty(world?.hismClusters);
  return clusters.reduce((total, cluster) => total + arrayOrEmpty(cluster?.instances).length, 0);
}

/**
 * How many expanded instances of one source type the Maho manifest carries.
 *
 * @param {object} manifest
 * @param {string} className
 * @returns {number}
 */
function mahoExpandedInstanceCount(manifest, className) {
  const sourceType = className === 'Foliage' ? 'Foliage' : 'HierarchicalInstance';
  return arrayOrEmpty(manifest?.instances).filter((entry) => entry?.instanceSourceType === sourceType).length;
}

/**
 * Whether an instance-driven class was conserved from Bundle to Maho.
 *
 * @param {string} className
 * @param {object} request
 * @returns {{ conserved: boolean, bundleInstanceCount: number, mahoInstanceCount: number }}
 */
function instancedConservation(className, request) {
  const bundleInstanceCount = bundleExpandedInstanceCount(request.world, className);
  const mahoInstanceCount = mahoExpandedInstanceCount(request.sceneManifestDocument, className);
  return {
    conserved: bundleInstanceCount === mahoInstanceCount,
    bundleInstanceCount,
    mahoInstanceCount,
  };
}

/**
 * Every record of one manifest AABB collection whose `boundsMin`/`boundsMax` pair is not ordered.
 *
 * @param {unknown} records
 * @returns {Array<object>}
 */
function invertedBoundsRecords(records) {
  const inverted = [];
  arrayOrEmpty(records).forEach((record, index) => {
    const boundsMin = record?.boundsMin;
    const boundsMax = record?.boundsMax;
    const id = record?.guid ?? record?.name ?? `#${index}`;
    if (
      !Array.isArray(boundsMin) ||
      boundsMin.length !== 3 ||
      !Array.isArray(boundsMax) ||
      boundsMax.length !== 3
    ) {
      inverted.push({ index, id, axis: null, reasonType: 'MissingBounds' });
      return;
    }
    const axis = [0, 1, 2].find(
      (candidate) =>
        !(Number.isFinite(boundsMin[candidate]) && Number.isFinite(boundsMax[candidate])) ||
        boundsMin[candidate] > boundsMax[candidate],
    );
    if (axis !== undefined) {
      inverted.push({ index, id, axis, boundsMin, boundsMax, reasonType: 'InvertedAxis' });
    }
  });
  return inverted;
}

/**
 * The AABB conservation gate: `boundsMin[i] <= boundsMax[i]` for EVERY placed record.
 *
 * The two corners ARE the box: a frustum cull and a spatial acceleration tree derive their acceptance
 * test from them and nothing else. One inverted axis therefore does not "look slightly wrong" — the
 * object is culled away on every frame and never reaches the GPU. That is exactly what happened to all
 * 33 `skeletalInstances` (the converter reflected a positive half-extent through the Z-negating Maho
 * axis permutation, so `min.z` ended up ~7 m ABOVE `max.z` on `BP_Truck_4`, truck cab included).
 *
 * @param {object} [sceneManifestDocument]
 * @returns {{ checkedInstanceCount: number, checkedSkeletalInstanceCount: number,
 *   invertedInstanceCount: number, invertedSkeletalInstanceCount: number, invertedCount: number,
 *   instances: Array<object>, skeletalInstances: Array<object> }}
 */
export function auditBoundsOrdering(sceneManifestDocument) {
  const instances = invertedBoundsRecords(sceneManifestDocument?.instances);
  const skeletalInstances = invertedBoundsRecords(sceneManifestDocument?.skeletalInstances);
  return {
    checkedInstanceCount: arrayOrEmpty(sceneManifestDocument?.instances).length,
    checkedSkeletalInstanceCount: arrayOrEmpty(sceneManifestDocument?.skeletalInstances).length,
    invertedInstanceCount: instances.length,
    invertedSkeletalInstanceCount: skeletalInstances.length,
    invertedCount: instances.length + skeletalInstances.length,
    instances,
    skeletalInstances,
  };
}

/**
 * Build the whole completeness audit.
 *
 * @param {object} request
 * @param {object} request.world parsed `world.json`
 * @param {object} [request.materialsDocument] parsed `materials.json`
 * @param {object} [request.meshIndexDocument] parsed `meshes/index.json`
 * @param {object} [request.exportCompletenessReport] parsed `export_completeness_report.json`
 * @param {object} [request.sceneManifestDocument] parsed `world_scene_manifest.json`
 * @param {string} [request.bundleDir] used only for the on-disk `.glb` size check
 * @param {{ join: Function, sizeOf: Function }} [request.fileSystem]
 * @param {string[]} [request.missingPngTextureIds] texture ids whose PNG is absent
 * @returns {object}
 */
export function buildCompletenessAudit(request = {}) {
  const bundleCounts = bundleClassCounts(request.world);
  const mahoCounts = mahoClassCounts(request.sceneManifestDocument);
  const report = isPlainObject(request.exportCompletenessReport) ? request.exportCompletenessReport : null;
  const reportedClasses = isPlainObject(report?.classes) ? report.classes : null;
  const classes = {};
  const failures = [];
  let totalUe = 0;
  let totalBundle = 0;
  let totalMaho = 0;
  let totalRefused = 0;
  for (const className of COMPLETENESS_CLASS_NAMES) {
    const reported = reportedClasses?.[className] ?? null;
    const ueTotalCount = reported === null ? null : Number(reported.ueTotalCount ?? 0);
    const bundleCount = bundleCounts[className] ?? 0;
    const mahoCount = mahoCounts[className] ?? 0;
    const refusedCount = reported === null ? 0 : Number(reported.refusedAsCollisionOrHiddenCount ?? 0);
    const entry = {
      classType: className,
      ueTotalCount,
      bundleCount,
      mahoCount,
      refusedAsCollisionOrHiddenCount: refusedCount,
      nonAssetComponentCount: Number(reported?.nonAssetComponentCount ?? 0),
      // `coverageRatio` is ACCOUNTED coverage: exported + deliberately refused over the denominator.
      // `exportedRatio` is the plain exported share. A class is only incomplete when the two do not add
      // up — that is the number `unexportedCount` carries.
      coverageRatio: ueTotalCount === null ? null : ratio(bundleCount + refusedCount, ueTotalCount),
      exportedRatio: ueTotalCount === null ? null : ratio(bundleCount, ueTotalCount),
      conversionRatio: ratio(mahoCount, bundleCount),
      conserved: mahoCount === bundleCount,
      unexportedCount: reported === null ? null : Number(reported.unexportedCount ?? 0),
      unexportedBreakdown: reported?.unexportedBreakdown ?? [],
    };
    // A cluster-backed class is reconciled on its EXPANDED instance counts: one HISM component becomes N
    // `instances[]` entries, and an empty HISM produces none at all.
    if (INSTANCED_CLASS_NAMES.includes(className)) {
      const instanced = instancedConservation(className, request);
      entry.bundleExpandedInstanceCount = instanced.bundleInstanceCount;
      entry.mahoExpandedInstanceCount = instanced.mahoInstanceCount;
      entry.conserved = instanced.conserved;
      entry.conversionRatio = ratio(instanced.mahoInstanceCount, instanced.bundleInstanceCount);
    }
    if (ueTotalCount !== null) {
      totalUe += ueTotalCount;
      if (bundleCount + refusedCount !== ueTotalCount) {
        failures.push({
          code: 'EXPORT_COVERAGE_INCOMPLETE',
          classType: className,
          message:
            `UE has ${ueTotalCount} ${className}, the Bundle carries ${bundleCount} and explicitly ` +
            `refused ${refusedCount}: ${ueTotalCount - bundleCount - refusedCount} silently dropped`,
        });
      }
    }
    if (!entry.conserved) {
      failures.push({
        code: 'CONVERSION_NOT_CONSERVED',
        classType: className,
        message:
          INSTANCED_CLASS_NAMES.includes(className)
            ? `the Bundle expands ${entry.bundleExpandedInstanceCount} ${className} instances but the ` +
              `Maho manifest carries ${entry.mahoExpandedInstanceCount}`
            : `the Bundle carries ${bundleCount} ${className} but the Maho manifest carries ${mahoCount}`,
      });
    }
    totalBundle += bundleCount;
    totalMaho += mahoCount;
    totalRefused += refusedCount;
    classes[className] = entry;
  }

  const references = collectDanglingReferences(request);
  const decals = auditDecalMaterials(request);
  const skeletal = auditSkeletalMeshes(request);
  const mirrors = auditMirrors(request);
  const bounds = auditBoundsOrdering(request.sceneManifestDocument);

  if (references.count > 0) {
    failures.push({
      code: 'DANGLING_REFERENCE',
      classType: null,
      message: `${references.count} reference(s) do not resolve (first: ${references.dangling[0]?.path})`,
    });
  }
  if (!mirrors.bundleMirrorFlagAgreesWithDeterminant) {
    failures.push({
      code: 'MIRROR_FLAG_MISMATCH',
      classType: 'StaticMeshComponent',
      message: `isMirrored disagrees with det(scale) on ${Math.abs(
        mirrors.bundleDerivedMirroredActorCount - mirrors.bundleDeclaredMirroredActorCount,
      )} actor record(s)`,
    });
  }
  if (skeletal.emptyGlbMeshIds.length > 0) {
    failures.push({
      code: 'EMPTY_SKELETAL_GLB',
      classType: 'SkeletalMeshComponent',
      message: `${skeletal.emptyGlbMeshIds.length} skeletal .glb file(s) are empty`,
    });
  }
  if (decals.unresolvedDecalMaterialIds.length > 0) {
    failures.push({
      code: 'DECAL_MATERIAL_UNRESOLVED',
      classType: 'DecalComponent',
      message: `${decals.unresolvedDecalMaterialIds.length} decal material(s) never reached the Maho manifest`,
    });
  }
  // The AABB ordering gate. A record whose `boundsMin > boundsMax` on any axis is never culled IN: the
  // frustum test rejects it by construction, so the object is invisible even though it was converted.
  for (const [collectionName, count, first] of [
    ['instances', bounds.invertedInstanceCount, bounds.instances[0]],
    ['skeletalInstances', bounds.invertedSkeletalInstanceCount, bounds.skeletalInstances[0]],
  ]) {
    if (count === 0) {
      continue;
    }
    failures.push({
      code: 'BOUNDS_INVERTED',
      classType: collectionName === 'skeletalInstances' ? 'SkeletalMeshComponent' : 'StaticMeshComponent',
      message:
        `${collectionName}: ${count} record(s) carry boundsMin > boundsMax` +
        (first === undefined ? '' : ` (first: ${first.id}, axis ${first.axis})`) +
        '; an inverted AABB is rejected by every frustum / spatial-culling test',
    });
  }

  return {
    ok: failures.length === 0,
    sourceReportPresent: report !== null,
    sourceReportType: report?.$type ?? null,
    levelActorCount: report?.levelActorCount ?? null,
    totals: {
      ueTotalCount: totalUe,
      bundleCount: totalBundle,
      mahoCount: totalMaho,
      refusedAsCollisionOrHiddenCount: totalRefused,
      coverageRatio: ratio(totalBundle + totalRefused, totalUe),
      exportedRatio: ratio(totalBundle, totalUe),
      conversionRatio: ratio(totalMaho, totalBundle),
    },
    classes,
    failures,
    failureCount: failures.length,
    references,
    decalMaterials: decals,
    skeletalMeshes: skeletal,
    mirrors,
    bounds,
  };
}

/**
 * A compact, human-readable table of the audit (one row per UE class).
 *
 * @param {object} audit
 * @returns {string}
 */
export function formatCompletenessTable(audit) {
  const header = ['UE class', 'UE total', 'Bundle', 'Refused', 'Maho', 'Accounted', 'Conserved'];
  const rows = [header];
  for (const entry of Object.values(audit.classes ?? {})) {
    rows.push([
      entry.classType,
      entry.ueTotalCount === null ? '-' : String(entry.ueTotalCount),
      String(entry.bundleCount),
      String(entry.refusedAsCollisionOrHiddenCount ?? 0),
      // A cluster-backed class is shown by expanded instances, because that is what really lands in
      // `instances[]` (an empty HISM component contributes none).
      entry.bundleExpandedInstanceCount === undefined
        ? String(entry.mahoCount)
        : `${entry.mahoExpandedInstanceCount}/${entry.bundleExpandedInstanceCount}`,
      entry.coverageRatio === null ? '-' : `${(entry.coverageRatio * 100).toFixed(2)}%`,
      entry.conserved ? 'yes' : 'NO',
    ]);
  }
  const widths = header.map((_, column) =>
    rows.reduce((widest, row) => Math.max(widest, (row[column] ?? '').length), 0),
  );
  return rows
    .map((row) => row.map((cell, column) => String(cell ?? '').padEnd(widths[column])).join('  ').trimEnd())
    .join('\n');
}