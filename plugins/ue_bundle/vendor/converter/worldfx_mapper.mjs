/**
 * UE 5.6 environment actors -> the six Maho WorldFX configuration blocks plus the light rig.
 *
 *   Atmosphere        <- ASkyAtmosphere / USkyAtmosphereComponent (+ USkyLightComponent environment)
 *   VolumetricCloud   <- AVolumetricCloud / UVolumetricCloudComponent
 *   Terrain           <- ALandscape / ALandscapeStreamingProxy (+ heightmap/weightmap assets)
 *   Water             <- AWaterBody* / UWaterBodyComponent
 *   Foliage           <- AInstancedFoliageActor / UFoliageInstancedStaticMeshComponent
 *   PostProcess       <- APostProcessVolume / UPostProcessComponent
 *   Lights            <- Directional / Point / Spot / Rect / Sky light components
 *
 * Everything is converted into Maho units here: lengths become metres (`0.01 * ue`), directions
 * use the frozen `D_maho = (y, z, -x)` reflection, angles stay in degrees at the authoring
 * boundary and become radians only where a Maho struct stores radians.
 */

import {
  boxToMahoCenterExtent,
  directionToMaho,
  normalizeVector,
  positionToMaho,
  rotatorToQuaternionMaho,
  scaleToMaho,
  ueTransformToMaho,
} from './coord_math.mjs';
import { deterministicGuid32 } from './canonical_json.mjs';

/** The six WorldFX block names every emitted document carries (absent blocks are `null`). */
export const WORLD_FX_BLOCK_NAMES = Object.freeze([
  'atmosphere',
  'volumetricCloud',
  'terrain',
  'water',
  'foliage',
  'postProcess',
]);

/** Maho light type names, derived from the UE component class. */
export const MAHO_LIGHT_TYPES = Object.freeze(['Directional', 'Point', 'Spot', 'Rect', 'Sky']);

const UE_LIGHT_CLASS_MAP = Object.freeze({
  DirectionalLightComponent: 'Directional',
  PointLightComponent: 'Point',
  SpotLightComponent: 'Spot',
  RectLightComponent: 'Rect',
  SkyLightComponent: 'Sky',
});

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function colorOr(value, fallback) {
  if (!Array.isArray(value) || value.length < 3) {
    return [...fallback];
  }
  return [finiteOr(value[0], fallback[0]), finiteOr(value[1], fallback[1]), finiteOr(value[2], fallback[2])];
}

function meters(centimeters, fallback = 0) {
  return finiteOr(centimeters, fallback) * 0.01;
}

/** Round to the 6 decimals the Bundle contract fixes every colour component at. */
function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

/** The exact inverse of UE's `FLinearColor(FColor)` transfer function (`sRGB` byte -> linear). */
function srgbByteToLinear(byte) {
  const srgb = Math.max(0, Math.min(1, byte / 255));
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/**
 * Read a Bundle colour triple as NORMALISED linear RGB in `[0, 1]`.
 *
 * The Bundle contract is linear unit-range colour: `world.json` publishes `skyLight.color` as linear
 * RGB, the same as every other colour in the file. `USkyLightComponent::LightColor` is an `FColor`
 * (0-255, sRGB-encoded) though, and an exporter that read `r/g/b` straight off it wrote
 * `[196, 240, 255]` into `worldFx.skyLight.color` — the manifest then passed those integers through
 * untouched and a consumer that (correctly) treats the field as linear multiplied the sky probe by 255,
 * blowing the whole level out to white.
 *
 * This is the fail-safe on the conversion side, so a legacy Bundle cannot poison a project:
 *   * any component above 1 proves the triple is a raw FColor, so it is divided by 255 and de-gamma'd
 *     by UE's own transfer function (`0.552011, 0.871367, 1.0` for `196, 240, 255` — the value the
 *     correct exporter publishes);
 *   * an already-linear triple is only clamped to `[0, 1]`, which is the documented valid range.
 *
 * @param {unknown} value the raw Bundle triple
 * @param {number[]} fallback used when the record carries no usable triple
 * @returns {number[]} exactly three finite linear components in `[0, 1]`
 */
export function normalizeLinearColorTriple(value, fallback = [1, 1, 1]) {
  const color = colorOr(value, fallback);
  const looksLikeByteColor = color.some((component) => component > 1 + 1e-6);
  return color.map((component) =>
    round6(Math.max(0, Math.min(1, looksLikeByteColor ? srgbByteToLinear(component) : component))),
  );
}

/**
 * Map the atmosphere + sky-light block.
 *
 * @param {object | null} atmosphere
 * @param {object | null} skyLight
 * @returns {object | null}
 */
export function mapAtmosphere(atmosphere, skyLight) {
  if ((atmosphere ?? null) === null && (skyLight ?? null) === null) {
    return null;
  }
  const source = atmosphere ?? {};
  return {
    atmosphereType: 'PhysicalSky',
    rayleighScatteringScale: finiteOr(source.rayleighScatteringScale, 1),
    rayleighScatteringCoefficient: colorOr(source.rayleighScattering, [5.802, 13.558, 33.1]),
    mieScatteringScale: finiteOr(source.mieScatteringScale, 1),
    mieAnisotropy: finiteOr(source.mieAnisotropy, 0.8),
    absorptionScale: finiteOr(source.absorptionScale, 1),
    groundAlbedo: colorOr(source.groundAlbedo, [0.4, 0.4, 0.4]),
    atmosphereHeightMeters: finiteOr(source.atmosphereHeightKm, 60) * 1000,
    rayleighDensityLayerHeightMeters: finiteOr(source.rayleighDensityLayerHeightKm, 8) * 1000,
    multiScatteringFactor: finiteOr(source.multiScatteringFactor, 1),
    skyLight:
      (skyLight ?? null) === null
        ? null
        : {
            intensityScale: finiteOr(skyLight.intensityScale ?? skyLight.intensity, 1),
            // NEVER raw: `USkyLightComponent::LightColor` is an FColor. See
            // `normalizeLinearColorTriple` — a legacy 0-255 triple is normalised here instead of being
            // carried into the manifest for a consumer to multiply by 255.
            color: normalizeLinearColorTriple(skyLight.color, [1, 1, 1]),
            cubemapTextureId: skyLight.cubemapTextureId ?? '',
            // The full `USkyLightComponent` surface: without `sourceType` a captured-scene sky and a
            // cubemap sky are indistinguishable, and without `skyDistanceThreshold` the probe cannot
            // know which pixels belong to the sky at all.
            sourceType: skyLight.sourceType ?? 'CapturedScene',
            cubemapAssetPath: skyLight.cubemapAssetPath ?? '',
            lowerHemisphereColor: colorOr(skyLight.lowerHemisphereColor, [0, 0, 0]),
            bLowerHemisphereIsSolidColor: skyLight.bLowerHemisphereIsSolidColor === true,
            bRealTimeCapture: (skyLight.bRealTimeCapture ?? skyLight.realTimeCapture) === true,
            skyDistanceThresholdMeters: meters(skyLight.skyDistanceThreshold, 150000),
            indirectLightingIntensity: finiteOr(skyLight.indirectLightingIntensity, 1),
            volumetricScatteringIntensity: finiteOr(skyLight.volumetricScatteringIntensity, 1),
          },
  };
}

/**
 * Map the volumetric-cloud block.
 *
 * @param {object | null} volumetricCloud
 * @returns {object | null}
 */
export function mapVolumetricCloud(volumetricCloud) {
  if ((volumetricCloud ?? null) === null) {
    return null;
  }
  const source = volumetricCloud;
  return {
    layerBottomAltitudeMeters: finiteOr(source.layerBottomAltitudeKm, 4) * 1000,
    layerHeightMeters: finiteOr(source.layerHeightKm, 10) * 1000,
    tracingStartMaxDistanceMeters: finiteOr(source.tracingStartMaxDistanceKm, 350) * 1000,
    planetRadiusMeters: finiteOr(source.planetRadiusKm, 6360) * 1000,
    densityMultiplier: finiteOr(source.densityMultiplier, 1),
    extinctionScale: finiteOr(source.extinctionScale, 1),
    albedo: colorOr(source.albedo, [1, 1, 1]),
    bGroundAlbedoContribution: source.groundAlbedoContribution !== false,
  };
}

/**
 * Map the terrain (landscape) block.
 *
 * @param {object | null} landscape
 * @param {Map<string, string>} [textureNameById]
 * @returns {object | null}
 */
export function mapTerrain(landscape, textureNameById = new Map()) {
  if ((landscape ?? null) === null) {
    return null;
  }
  const source = landscape;
  const resolveWeightmap = (entry) => textureNameById.get(entry.textureId ?? entry.layerName) ?? entry.layerName;
  return {
    terrainType: 'Heightfield',
    landscapeName: source.landscapeName ?? 'Landscape',
    heightmapFile: source.heightmapFile ?? '',
    heightmapResolution: {
      width: finiteOr(source.heightmapResolution?.width, 0),
      height: finiteOr(source.heightmapResolution?.height, 0),
    },
    sectionSize: finiteOr(source.sectionSize, 63),
    componentsX: finiteOr(source.componentCountX, 1),
    componentsY: finiteOr(source.componentCountY, 1),
    // UE height scale/offset are centimetres; Maho wants metres.
    heightScaleMeters: meters(source.heightScale, 100),
    heightOffsetMeters: meters(source.heightOffset, 0),
    layerNames: (source.weightmaps ?? []).map((entry) => resolveWeightmap(entry)),
    weightmapFiles: (source.weightmaps ?? []).map((entry) => entry.file ?? ''),
    materialId: source.materialId ?? '',
    collisionType: source.collisionType ?? 'Default',
    bCastShadow: source.castShadow !== false,
    location: positionToMaho(source.location ?? [0, 0, 0]),
    scale: scaleToMaho(source.scale ?? [1, 1, 1]),
  };
}

/**
 * Map the water block from one or more UE water bodies.
 *
 * @param {object[]} waterBodies
 * @returns {object | null}
 */
export function mapWater(waterBodies) {
  if (!Array.isArray(waterBodies) || waterBodies.length === 0) {
    return null;
  }
  const bodies = [...waterBodies]
    .sort((left, right) =>
      (left.waterBodyId ?? '') < (right.waterBodyId ?? '')
        ? -1
        : (left.waterBodyId ?? '') > (right.waterBodyId ?? '')
          ? 1
          : 0,
    )
    .map((body) => {
      const transform = ueTransformToMaho(body.transform ?? {});
      const extent = (body.boxExtent ?? [0, 0, 0]).map((component) => meters(component));
      return {
        waterBodyId: body.waterBodyId ?? 'WaterBody',
        waterBodyType: normalizeWaterBodyType(body.waterBodyType),
        guid: deterministicGuid32('water-body', body.waterBodyId ?? 'WaterBody'),
        position: transform.position,
        rotationEuler: transform.rotationEuler,
        scale: transform.scale,
        halfExtentMeters: [Math.abs(extent[1]), Math.abs(extent[2]), Math.abs(extent[0])],
        wavesHeightMeters: meters(body.wavesHeight, 20),
        waveSpeed: finiteOr(body.waveSpeed, 1),
        waterColor: colorOr(body.waterColor, [0.0, 0.35, 0.55]),
        extinctionScale: finiteOr(body.extinctionScale, 1),
        bGenerateCollision: body.generateCollision !== false,
      };
    });
  return { waterBodyCount: bodies.length, waterBodies: bodies };
}

function normalizeWaterBodyType(value) {
  switch (value) {
    case 'Ocean':
    case 'Lake':
    case 'River':
    case 'Custom':
      return value;
    default:
      return 'Lake';
  }
}

/**
 * Map the foliage block from HISM / foliage clusters.
 *
 * @param {object[]} foliageClusters
 * @returns {object | null}
 */
export function mapFoliage(foliageClusters) {
  if (!Array.isArray(foliageClusters) || foliageClusters.length === 0) {
    return null;
  }
  const clusters = [...foliageClusters]
    .sort((left, right) =>
      (left.clusterId ?? '') < (right.clusterId ?? '') ? -1 : (left.clusterId ?? '') > (right.clusterId ?? '') ? 1 : 0,
    )
    .map((cluster) => ({
      clusterId: cluster.clusterId,
      meshId: cluster.meshId,
      materialIds: [...(cluster.materialIds ?? [])],
      instanceCount: (cluster.instances ?? []).length,
      cullDistanceMeters: meters(cluster.cullDistance, 20000),
      bCastShadow: cluster.castShadow !== false,
      scatterSeed: cluster.scatterSeed ?? 0,
    }));
  const instanceCount = clusters.reduce((total, cluster) => total + cluster.instanceCount, 0);
  return {
    foliageType: 'InstancedScatter',
    clusterCount: clusters.length,
    instanceCount,
    clusters,
  };
}

/**
 * Map the post-process block.
 *
 * The two exposure BOUNDS are the one thing here that is not a straight copy. UE authors them as a
 * `brightness` RATIO (`PostProcessVolume.autoExposureMinBrightness` / `...MaxBrightness`) and its
 * `FPostProcessSettings` converts them with `log2(brightness)` before the histogram ever sees them, so
 * the exported document carries the unambiguous `EV100` form: `EV100 = log2(brightness)`.
 *
 *   * a `brightness` of `1.0` -> `EV100 0.0` (exposure multiplier `2^-0 = 1`);
 *   * `minEv100 == maxEv100` is the LOCKED form -- this factory authors `1.0 / 1.0`, i.e. a fixed 1x
 *     exposure, and that is exactly what the source project looks like;
 *   * a level that never authored the pair (both fields missing) leaves both out, and the engine keeps
 *     its own `-4 .. +12` window, so an already-converted bundle is unchanged.
 *
 * @param {object | null} postProcess
 * @returns {object | null}
 */
export function mapPostProcess(postProcess) {
  const source = postProcess ?? {};
  const hasAny = Object.keys(source).length > 0;
  if (!hasAny) {
    return null;
  }
  const saturation = source.colorSaturation ?? [1, 1, 1, 1];
  const record = {
    exposureCompensation: finiteOr(source.exposureCompensation, 0),
    bloomIntensity: finiteOr(source.bloomIntensity, 0.5),
    bloomThreshold: finiteOr(source.bloomThreshold, 1),
    colorSaturation: [finiteOr(saturation[0], 1), finiteOr(saturation[1], 1), finiteOr(saturation[2], 1)],
    colorContrast: colorOr(source.colorContrast, [1, 1, 1]),
    vignetteIntensity: finiteOr(source.vignetteIntensity, 0),
    filmGrainIntensity: finiteOr(source.filmGrainIntensity, 0),
    motionBlurAmount: finiteOr(source.motionBlurAmount, 0),
    bAutoExposure: source.autoExposure !== false,
    bAmbientOcclusion: source.ambientOcclusion !== false,
    // ── The authored tonemap / white balance / AO / grading rig ─────────────────────────────
    //
    // These are the fields that decide what the image LOOKS like: the factory authors
    // `filmSlope 0.84 / filmToe 0.55 / filmShoulder 0.26 / filmBlackClip 0.0`, `whiteTemp 6500`,
    // `whiteTint 0`, `vignetteIntensity 0.59` and a full AO + colour-grading stack. Dropping them
    // (as this mapper used to) makes a converted level render with UE's neutral default curve.
    filmSlope: finiteOr(source.filmSlope, 0.88),
    filmToe: finiteOr(source.filmToe, 0.55),
    filmShoulder: finiteOr(source.filmShoulder, 0.26),
    filmBlackClip: finiteOr(source.filmBlackClip, 0),
    filmWhiteClip: finiteOr(source.filmWhiteClip, 1),
    whiteTemp: finiteOr(source.whiteTemp, 6500),
    whiteTint: finiteOr(source.whiteTint, 0),
    ambientOcclusionIntensity: finiteOr(source.ambientOcclusionIntensity, 0.5),
    ambientOcclusionRadiusMeters: meters(source.ambientOcclusionRadius, 100),
    ambientOcclusionPower: finiteOr(source.ambientOcclusionPower, 1),
    ambientOcclusionBias: finiteOr(source.ambientOcclusionBias, 0),
    colorGamma: colorOr(source.colorGamma, [1, 1, 1]),
    colorGain: colorOr(source.colorGain, [1, 1, 1]),
    colorOffset: colorOr(source.colorOffset, [0, 0, 0]),
    autoExposureMethodType: source.autoExposureMethodType ?? 'Histogram',
    // Which of the above the VOLUME really owns (`bOverride_*`), so a consumer can tell an authored
    // value from one this converter had to default.
    authoredOverrides: [...(source.overrides ?? [])].map((entry) => String(entry)).sort(),
  };
  const minEv100 = brightnessToEv100(source.autoExposureMinBrightness);
  const maxEv100 = brightnessToEv100(source.autoExposureMaxBrightness);
  if (minEv100 !== null) {
    record.minEv100 = minEv100;
  }
  if (maxEv100 !== null) {
    record.maxEv100 = maxEv100;
  }
  return record;
}

/**
 * UE `autoExposure*Brightness` -> `EV100` (UE's own `log2`), or `null` when the level never authored it.
 *
 * @param {unknown} brightness
 * @returns {number | null}
 */
export function brightnessToEv100(brightness) {
  if (typeof brightness !== 'number' || !Number.isFinite(brightness) || brightness <= 0) {
    return null;
  }
  return Math.log2(brightness);
}

/**
 * Convert one UE light record into a Maho light record.
 *
 * @param {object} light
 * @returns {object | null}
 */
export function mapLight(light) {
  if (light === null || typeof light !== 'object') {
    return null;
  }
  const lightType = UE_LIGHT_CLASS_MAP[light.lightType] ?? normalizeMahoLightType(light.lightType);
  const transform = ueTransformToMaho(light.transform ?? {});
  const rotation = light.transform?.rotation ?? [0, 0, 0];
  const intensityUnit = light.intensityUnit ?? (lightType === 'Directional' ? 'Lux' : 'Lumens');
  const rawIntensity = finiteOr(light.intensity, 0);
  let intensityLumens = rawIntensity;
  let conversionNote = null;
  if (lightType !== 'Directional' && lightType !== 'Sky') {
    if (intensityUnit === 'Candelas') {
      // A point light's luminous flux spreads over the full sphere: lm = cd * 4π.
      intensityLumens = rawIntensity * 4 * Math.PI;
      conversionNote = 'candelas -> lumens (x4pi, full-sphere assumption)';
    } else if (intensityUnit === 'Unitless') {
      conversionNote = 'unitless UE intensity carried through unchanged';
    }
  }
  const record = {
    lightId: light.lightId ?? `Light_${light.lightName ?? 'Unnamed'}`,
    lightName: light.lightName ?? light.lightId ?? 'Light',
    lightType,
    guid: deterministicGuid32('light', light.lightId ?? light.lightName ?? 'Light'),
    position: transform.position,
    rotationEuler: transform.rotationEuler,
    quaternion: rotatorToQuaternionMaho(rotation),
    forward: normalizeVector(directionToMaho(light.transform?.forward ?? [1, 0, 0]), [0, 0, -1]),
    color: colorOr(light.color, [1, 1, 1]),
    intensityLumens,
    intensityUnit,
    attenuationRadiusMeters: meters(light.attenuationRadius, 1000),
    innerConeAngleDegrees: finiteOr(light.innerConeAngle, 0),
    outerConeAngleDegrees: finiteOr(light.outerConeAngle, 44),
    temperatureKelvin: finiteOr(light.temperatureKelvin, 6500),
    bUseTemperature: light.useTemperature === true,
    sourceRadiusMeters: meters(light.sourceRadius, 0),
    sourceLengthMeters: meters(light.sourceLength, 0),
    // `useInverseSquaredFalloff` is UE's physical-falloff switch; when it is on the exponent is forced
    // to 8.0 (a true 1/r^2) and an authored exponent is meaningless, so the pair travels together.
    useInverseSquaredFalloff: light.useInverseSquaredFalloff !== false,
    lightFalloffExponent: finiteOr(light.lightFalloffExponent, 8),
    indirectLightingIntensity: finiteOr(light.indirectLightingIntensity, 1),
    specularScale: finiteOr(light.specularScale, 1),
    diffuseScale: finiteOr(light.diffuseScale, 1),
    bCastShadow: light.castShadow !== false,
    bAffectsWorld: light.affectsWorld !== false,
    volumetricScatteringIntensity: finiteOr(light.volumetricScatteringIntensity, 1),
    mobilityType: light.mobilityType ?? 'Stationary',
  };
  if (conversionNote !== null) {
    record.intensityConversionNote = conversionNote;
  }
  return record;
}

function normalizeMahoLightType(value) {
  switch (value) {
    case 'Directional':
    case 'Point':
    case 'Spot':
    case 'Rect':
    case 'Sky':
      return value;
    default:
      return 'Point';
  }
}

/**
 * Map lights, sorted by id for determinism.
 *
 * @param {object[]} lights
 * @returns {object[]}
 */
export function mapLights(lights) {
  if (!Array.isArray(lights)) {
    return [];
  }
  return [...lights]
    .filter((light) => light !== null && typeof light === 'object')
    .map((light) => mapLight(light))
    .filter((light) => light !== null)
    .sort((left, right) => (left.lightId < right.lightId ? -1 : left.lightId > right.lightId ? 1 : 0));
}

/**
 * Map a light's world-space bounds (used for the `.mentity` OFPA bounding box).
 *
 * @param {object} light
 * @returns {{ min: number[], max: number[] }}
 */
export function lightBounds(light) {
  const center = positionToMaho(light.location ?? [0, 0, 0]);
  const radius = Math.max(1, meters(light.attenuationRadius, 1000));
  return {
    min: [center[0] - radius, center[1] - radius, center[2] - radius],
    max: [center[0] + radius, center[1] + radius, center[2] + radius],
  };
}

/**
 * Build the complete `FWorldFxDocument` for one Bundle world.
 *
 * @param {object} world parsed `world.json`
 * @param {{ textureNameById?: Map<string, string> }} [options]
 * @returns {{ document: object, audits: object[], stats: object }}
 */
export function mapWorldFx(world, options = {}) {
  if (world === null || typeof world !== 'object') {
    throw new TypeError('mapWorldFx requires a parsed world document');
  }
  const worldFx = world.worldFx ?? {};
  const textureNameById = options.textureNameById ?? new Map();
  const atmosphere = mapAtmosphere(worldFx.atmosphere ?? null, worldFx.skyLight ?? null);
  const volumetricCloud = mapVolumetricCloud(worldFx.volumetricCloud ?? null);
  const terrain = mapTerrain(world.landscape ?? null, textureNameById);
  const water = mapWater(world.waterBodies ?? []);
  const foliage = mapFoliage(world.foliageClusters ?? []);
  const postProcess = mapPostProcess(worldFx.postProcess ?? worldFx.heightFog ?? null);
  const lights = mapLights(world.lights ?? []);
  const heightFog = worldFx.heightFog
    ? {
        fogDensity: finiteOr(worldFx.heightFog.fogDensity, 0.02),
        fogHeightFalloff: finiteOr(worldFx.heightFog.fogHeightFalloff, 0.2),
        fogInscatteringColor: colorOr(worldFx.heightFog.fogInscatteringColor, [0.72, 0.79, 0.87]),
        startDistanceMeters: meters(worldFx.heightFog.startDistance, 0),
        fogMaxOpacity: finiteOr(worldFx.heightFog.fogMaxOpacity, 1),
        bVolumetricFog: worldFx.heightFog.volumetricFog !== false,
      }
    : null;

  const audits = [];
  for (const [blockName, block] of Object.entries({
    atmosphere,
    volumetricCloud,
    terrain,
    water,
    foliage,
    postProcess,
  })) {
    if (block === null) {
      audits.push({ blockName, statusType: 'Absent', note: 'the UE level has no actor for this WorldFX block' });
    }
  }
  if (heightFog !== null) {
    audits.push({
      blockName: 'atmosphere.heightFog',
      statusType: 'Folded',
      note: 'UE ExponentialHeightFog is carried as the atmosphere block height-fog sub-record',
    });
  }
  if (terrain === null && (world.landscape ?? null) !== null) {
    audits.push({
      blockName: 'terrain',
      statusType: 'Degraded',
      note: 'a landscape actor was present but produced no terrain record',
    });
  }

  const document = {
    $type: 'FWorldFxDocument',
    $version: 1,
    worldName: world.worldName ?? 'World',
    worldGuid: deterministicGuid32('world', world.worldName ?? 'World'),
    atmosphere,
    volumetricCloud,
    terrain,
    water,
    foliage,
    postProcess,
    heightFog,
    // The sky light is authored inside the atmosphere block (that is where the engine's sky rig reads
    // it), but it is also exposed directly so an audit can compare it field by field.
    skyLight: atmosphere?.skyLight ?? null,
    lights,
    audit: audits,
  };

  return {
    document,
    audits,
    stats: {
      blockCount: WORLD_FX_BLOCK_NAMES.filter((name) => document[name] !== null).length,
      lightCount: lights.length,
      waterBodyCount: water?.waterBodyCount ?? 0,
      foliageClusterCount: foliage?.clusterCount ?? 0,
      foliageInstanceCount: foliage?.instanceCount ?? 0,
    },
  };
}

/**
 * Convenience re-export used by the world emitter for light bounding boxes.
 *
 * @param {number[]} origin
 * @param {number[]} boxExtent
 * @returns {{ center: number[], extent: number[] }}
 */
export function boundsToMahoCenterExtent(origin, boxExtent) {
  return boxToMahoCenterExtent(origin, boxExtent);
}
