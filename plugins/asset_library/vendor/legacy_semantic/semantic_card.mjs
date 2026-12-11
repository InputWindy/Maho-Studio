/**
 * `semantic_card` — the AI-Native semantic layer of the asset library.
 *
 * A thumbnail answers "what does it look like". A semantic card answers the questions a scene agent
 * actually asks: *what is this for, where may it stand, how must it be turned, what may never happen
 * to it, and what does it stand next to in the source scene*. Every card is
 *
 *   ONE COMMON HEADER  (identity, purpose, mood, placement, mistakes, co-occurrence, provenance)
 * + EXACTLY ONE PROFILE (the six physical shapes an asset can take in a level)
 *
 *     StaticProp     a solid object: front axis, wall snap, sockets, linkages, acoustics
 *     SurfaceMaterial a material: physical surface, weathering, tile size, receiver roles
 *     LightRig       a light: photometric intensity envelope, colour temperature, mount policy
 *     Foliage        vegetation: stratum, biome, substrate, permeability, sight blocking
 *     VfxEffect      a particle effect: lifecycle, envelope, host affordance, perf tier
 *     SurfaceDecal   a projected decal: projection policy, size, depth, target surfaces
 *
 * WHY SIX PROFILES AND NOT ONE BAG OF OPTIONAL FIELDS
 *   A single flat record makes every field optional in practice, so a light ends up with no unit and
 *   a wall ends up with no front axis — which is exactly how a scene agent produces "a 30 lumen
 *   candle" or "a door snapped into the floor". Splitting the shape per profile means the validator
 *   can demand the COMPLETE physical description of that one profile and refuse the card otherwise.
 *
 * WHY THE LIGHT PROFILE CANNOT PRODUCE A CANDLE
 *   The requirement is structural, not documentary: `recommendedIntensity` is a MANDATORY envelope
 *   `{ unitType, min, default, max }`, and for every local fixture the validator requires
 *   `unitType: 'Lumens'` with `min >= 4000` and `default >= 4000` (real industrial/practical lamps sit
 *   at 4,000–12,000 lm). Sun and moon fixtures are forced onto `Lux`. A 30 lm card is therefore not
 *   "discouraged": it cannot pass validation at all, whatever produced it.
 *
 * PROVENANCE IS MANDATORY
 *   `annotationSourceType` is `Heuristic` for a card built with no model (`buildBaselineSemanticCard`)
 *   and `MultimodalVlm` for a card refined by reading the booth sheet. The merge
 *   (`mergeVlmSemanticCard`) never lets the model rewrite a measured physical fact: it keeps the
 *   baseline identity, the measured geometry, the photometric unit/envelope and the booth preview
 *   path, then clamps whatever the model returned into the physically legal envelope.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  assertNoMachinePath,
  canonicalJsonFile,
  joinPosix,
  roundTo,
  sortStrings,
  uniqueSorted,
} from './canonical_json.mjs';
import { readCatalogIndexForSemantics, readJsonIfExists } from '../../core/catalog_view.mjs';
import { FRONT_AXIS_TYPE_VALUES, PLACEMENT_SURFACE_TYPE_VALUES } from './taxonomy.mjs';

/** The schema id stamped on every card and on the index document. */
export const SEMANTIC_CARD_SCHEMA = 'maho.asset_semantic_card/v1';
/** The schema id stamped on `Catalog/semantic_cards.json`. */
export const SEMANTIC_CARDS_INDEX_SCHEMA = 'maho.asset_semantic_cards_index/v1';
export const SEMANTIC_CARDS_INDEX_TYPE = 'FMahoAssetSemanticCardsIndex';
export const SEMANTIC_CARDS_INDEX_VERSION = 1;
export const SEMANTIC_CARD_VERSION = 1;

/** The six physical shapes a library asset can take. */
export const SEMANTIC_PROFILE_TYPES = Object.freeze([
  'StaticProp',
  'SurfaceMaterial',
  'LightRig',
  'Foliage',
  'VfxEffect',
  'SurfaceDecal',
]);

/** The one profile object each `semanticProfileType` requires (and the others must be absent). */
export const SEMANTIC_PROFILE_FIELD_BY_TYPE = Object.freeze({
  StaticProp: 'staticPropProfile',
  SurfaceMaterial: 'materialProfile',
  LightRig: 'lightProfile',
  Foliage: 'foliageProfile',
  VfxEffect: 'vfxProfile',
  SurfaceDecal: 'decalProfile',
});

export const ANNOTATION_SOURCE_TYPE_VALUES = Object.freeze(['Heuristic', 'MultimodalVlm']);
export const CO_OCCURRENCE_RELATION_TYPE_VALUES = Object.freeze([
  'Adjacent',
  'Facing',
  'Supporting',
  'Container',
  'Companion',
]);
export const SCENE_CONTEXT_TYPE_VALUES = Object.freeze([
  'IndustrialInterior',
  'WarehouseAisle',
  'FactoryFloor',
  'MaintenanceBay',
  'LoadingDock',
  'ExteriorYard',
  'Roofline',
  'UndergroundTunnel',
  'OfficeZone',
  'StreetOutdoor',
  'VegetatedOutdoor',
  'TransitInterior',
  'VerticalCirculation',
  'ServiceCorridor',
  'HazardZone',
]);
export const ACOUSTIC_MATERIAL_TYPE_VALUES = Object.freeze([
  'Concrete',
  'Metal',
  'Wood',
  'Plastic',
  'Glass',
  'Fabric',
  'Rubber',
  'Ceramic',
]);
export const SOCKET_TYPE_VALUES = Object.freeze([
  'Attachment',
  'Mount',
  'Interact',
  'EffectAttach',
  'LightAttach',
  'AudioAttach',
  'CameraAttach',
]);
export const LINKAGE_TYPE_VALUES = Object.freeze([
  'Snap',
  'Hinge',
  'Pivot',
  'Cable',
  'Stack',
  'Dock',
  'Fixed',
]);
export const YAW_SNAP_POLICY_TYPE_VALUES = Object.freeze([
  'Free',
  'SnapTo15',
  'SnapTo45',
  'SnapTo90',
  'AxisLocked',
]);
export const YAW_JITTER_LIMIT_DEGREES = 45;

export const PHYSICAL_SURFACE_TYPE_VALUES = Object.freeze([
  'Metal',
  'Concrete',
  'Wood',
  'Plastic',
  'Glass',
  'Fabric',
  'Rubber',
  'Ceramic',
  'Paint',
  'Composite',
  'Liquid',
  'Soil',
]);
export const WEATHERING_LEVEL_TYPE_VALUES = Object.freeze([
  'Pristine',
  'Light',
  'Moderate',
  'Heavy',
  'Ruined',
]);
export const COLOR_ROLE_TYPE_VALUES = Object.freeze(['Dominant', 'Secondary', 'Accent']);
export const RECEIVER_ROLE_TYPE_VALUES = Object.freeze([
  'Floor',
  'Wall',
  'Ceiling',
  'Ground',
  'LargeProp',
  'SmallProp',
  'Trim',
  'Pipe',
  'Machine',
  'Vehicle',
  'ExteriorFacade',
]);

export const LIGHT_CATEGORY_TYPE_VALUES = Object.freeze([
  'CeilingFixture',
  'WallSconce',
  'StreetLamp',
  'FloodLight',
  'SpotLamp',
  'TaskLamp',
  'EmergencyLight',
  'VehicleHeadLight',
  'VehicleTailLight',
  'EmissivePanel',
  'PracticalLamp',
  'SunLight',
  'MoonLight',
]);
export const MOUNT_POLICY_TYPE_VALUES = Object.freeze([
  'Ceiling',
  'Wall',
  'Pole',
  'Floor',
  'TableTop',
  'Vehicle',
  'SocketDriven',
  'SkyDirection',
]);
export const LIGHT_UNIT_TYPE_VALUES = Object.freeze(['Lumens', 'Lux', 'Candelas', 'Unitless']);
export const NARRATIVE_ROLE_TYPE_VALUES = Object.freeze([
  'AmbientFill',
  'KeyLight',
  'RimLight',
  'TaskLight',
  'AccentGlow',
  'Emergency',
  'Hazard',
  'Moonlight',
]);

export const STRATUM_TYPE_VALUES = Object.freeze([
  'GroundCover',
  'Shrub',
  'Understory',
  'Canopy',
  'Vine',
  'Aquatic',
]);
export const BIOME_AFFINITY_TYPE_VALUES = Object.freeze([
  'Temperate',
  'Boreal',
  'Tropical',
  'Arid',
  'Wetland',
  'IndustrialRuderal',
]);
export const SUBSTRATE_TYPE_VALUES = Object.freeze([
  'Soil',
  'ConcreteCrack',
  'Gravel',
  'Water',
  'Planter',
  'Rooftop',
  'Asphalt',
]);
export const GAMEPLAY_PERMEABILITY_TYPE_VALUES = Object.freeze([
  'Passable',
  'SoftBlock',
  'HardBlock',
]);

export const VFX_LIFECYCLE_TYPE_VALUES = Object.freeze([
  'OneShot',
  'Looping',
  'Persistent',
  'Triggered',
]);
export const VFX_ROLE_TYPE_VALUES = Object.freeze([
  'Sparks',
  'Smoke',
  'Steam',
  'Fire',
  'Dust',
  'Electric',
  'Water',
  'Debris',
  'Glow',
  'Ambient',
]);
export const EMISSION_AXIS_TYPE_VALUES = Object.freeze([
  'PosX',
  'NegX',
  'PosY',
  'NegY',
  'PosZ',
  'NegZ',
  'Radial',
  'Omni',
  'Directed',
]);
export const PERF_COST_TIER_TYPE_VALUES = Object.freeze(['Low', 'Medium', 'High', 'Extreme']);

export const DECAL_CATEGORY_TYPE_VALUES = Object.freeze([
  'HazardWarning',
  'SafetyMarking',
  'Signage',
  'Graffiti',
  'Stain',
  'Label',
  'GroundMarking',
  'Poster',
]);
export const PROJECTION_NORMAL_POLICY_TYPE_VALUES = Object.freeze([
  'WallNormal',
  'FloorUp',
  'SurfaceAligned',
  'LocalZ',
  'AnySurface',
]);

/**
 * The photometric envelope every local fixture is validated against, in lumens.
 *
 * Real industrial practicals (high-bay, strip, wall pack) sit far above a decorative candle: the
 * lower bound is what stops a generated card from describing an unlit level.
 */
export const LOCAL_LIGHT_LUMENS = Object.freeze({
  minimum: 4000,
  default: 6000,
  maximum: 12000,
});
/** The photometric envelope of a sky fixture, in lux. */
export const SUN_LIGHT_LUX = Object.freeze({
  minimum: 10000,
  default: 100000,
  maximum: 120000,
});
/** The photometric envelope of a night-sky fixture, in lux. */
export const MOON_LIGHT_LUX = Object.freeze({ minimum: 0.1, default: 0.5, maximum: 2 });

/** Local fixture categories: everything that is not the sky itself. */
const SKY_LIGHT_CATEGORY_TYPES = Object.freeze(['SunLight', 'MoonLight']);

/** Thrown for every schema violation, so a caller can distinguish "bad card" from "bad I/O". */
export class SemanticCardError extends Error {
  /** @param {string} message @param {{ path?: string | null, value?: unknown }} [details] */
  constructor(message, details = {}) {
    super(message);
    this.name = 'SemanticCardError';
    this.path = details.path ?? null;
    this.value = details.value ?? null;
  }
}

// ── validation primitives ───────────────────────────────────────────────────────────────────

/** @param {string} path @param {string} message @returns {never} */
function reject(path, message) {
  throw new SemanticCardError(`${path} ${message}`, { path });
}

/** @param {unknown} value @param {string} path */
function requireObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    reject(path, 'must be an object');
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {{ minimumLength?: number, maximumLength?: number, pattern?: RegExp }} [options]
 * @returns {string}
 */
function requireString(value, path, options = {}) {
  if (typeof value !== 'string') {
    reject(path, 'must be a string');
  }
  const minimumLength = options.minimumLength ?? 1;
  if (value.length < minimumLength) {
    reject(path, `must be at least ${minimumLength} character(s) long`);
  }
  const maximumLength = options.maximumLength ?? null;
  if (maximumLength !== null && value.length > maximumLength) {
    reject(path, `must be at most ${maximumLength} character(s) long`);
  }
  if (options.pattern && !options.pattern.test(value)) {
    reject(path, `does not match ${String(options.pattern)}`);
  }
  return value;
}

/** @param {unknown} value @param {readonly string[]} allowed @param {string} path @returns {string} */
function requireEnum(value, allowed, path) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    reject(path, `must be one of ${allowed.join(' | ')} (received ${JSON.stringify(value)})`);
  }
  return value;
}

/** @param {unknown} value @param {string} path @returns {boolean} */
function requireBoolean(value, path) {
  if (typeof value !== 'boolean') {
    reject(path, 'must be a boolean');
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {{ minimum?: number, maximum?: number, exclusiveMinimum?: number, exclusiveMaximum?: number }} [range]
 * @returns {number}
 */
function requireNumber(value, path, range = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    reject(path, 'must be a finite number');
  }
  if (range.exclusiveMinimum !== undefined && !(value > range.exclusiveMinimum)) {
    reject(path, `must be greater than ${range.exclusiveMinimum}`);
  }
  if (range.minimum !== undefined && value < range.minimum) {
    reject(path, `must be at least ${range.minimum}`);
  }
  if (range.exclusiveMaximum !== undefined && !(value < range.exclusiveMaximum)) {
    reject(path, `must be less than ${range.exclusiveMaximum}`);
  }
  if (range.maximum !== undefined && value > range.maximum) {
    reject(path, `must be at most ${range.maximum}`);
  }
  return value;
}

/** @param {unknown} value @param {string} path @param {{ minimum?: number, maximum?: number }} [range] */
function requireInteger(value, path, range = {}) {
  if (!Number.isInteger(value)) {
    reject(path, 'must be an integer');
  }
  return requireNumber(value, path, range);
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {{ minimumLength?: number, maximumLength?: number }} [length]
 * @returns {string[]}
 */
function requireStringArray(value, path, length = {}) {
  if (!Array.isArray(value)) {
    reject(path, 'must be an array of strings');
  }
  const minimumLength = length.minimumLength ?? 0;
  const maximumLength = length.maximumLength ?? Number.MAX_SAFE_INTEGER;
  if (value.length < minimumLength) {
    reject(path, `must contain at least ${minimumLength} entry/entries`);
  }
  if (value.length > maximumLength) {
    reject(path, `must contain at most ${maximumLength} entry/entries`);
  }
  for (const [index, entry] of value.entries()) {
    requireString(entry, `${path}[${index}]`, { maximumLength: 120 });
  }
  return value;
}

/** @param {unknown} value @param {string} path @returns {number[]} */
function requireVector3(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    reject(path, 'must be an array of exactly three finite numbers');
  }
  for (const [index, entry] of value.entries()) {
    requireNumber(entry, `${path}[${index}]`);
  }
  return value;
}

/**
 * Reject a vector that carries no direction. A zero emission axis is not a physical light.
 *
 * @param {unknown} value
 * @param {string} path
 */
function requireUnitDirection(value, path) {
  const vector = requireVector3(value, path);
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!(length > 1e-6)) {
    reject(path, 'must be a non-zero direction vector');
  }
  return vector;
}

/** @param {string} path @param {string} expected @param {unknown} actual */
function requireLiteral(expected, actual, path) {
  if (actual !== expected) {
    reject(path, `must be ${JSON.stringify(expected)} (received ${JSON.stringify(actual)})`);
  }
  return actual;
}

// ── profile validation ─────────────────────────────────────────────────────────────────────

/** @param {unknown} value @param {string} path */
function validateOrientation(value, path) {
  const orientation = requireObject(value, path);
  requireEnum(orientation.frontAxisType, FRONT_AXIS_TYPE_VALUES, `${path}.frontAxisType`);
  requireBoolean(orientation.backFlatForWallSnap, `${path}.backFlatForWallSnap`);
  requireNumber(orientation.wallClearanceMeters, `${path}.wallClearanceMeters`, {
    minimum: 0,
    maximum: 10,
  });
  requireEnum(orientation.yawSnapPolicyType, YAW_SNAP_POLICY_TYPE_VALUES, `${path}.yawSnapPolicyType`);
  requireNumber(orientation.allowedYawJitterDegrees, `${path}.allowedYawJitterDegrees`, {
    minimum: 0,
    maximum: YAW_JITTER_LIMIT_DEGREES,
  });
}

/** @param {unknown} value @param {string} path */
function validateSockets(value, path) {
  if (!Array.isArray(value)) {
    reject(path, 'must be an array of socket objects');
  }
  if (value.length > 24) {
    reject(path, 'must contain at most 24 sockets');
  }
  for (const [index, socket] of value.entries()) {
    const socketPath = `${path}[${index}]`;
    requireObject(socket, socketPath);
    requireString(socket.socketName, `${socketPath}.socketName`, { maximumLength: 80 });
    requireEnum(socket.socketType, SOCKET_TYPE_VALUES, `${socketPath}.socketType`);
    requireVector3(socket.localPosition, `${socketPath}.localPosition`);
    requireVector3(socket.localDirection, `${socketPath}.localDirection`);
    requireString(socket.purpose, `${socketPath}.purpose`, { maximumLength: 240 });
  }
}

/** @param {unknown} value @param {string} path */
function validateLinkages(value, path) {
  if (!Array.isArray(value)) {
    reject(path, 'must be an array of linkage objects');
  }
  if (value.length > 16) {
    reject(path, 'must contain at most 16 linkages');
  }
  for (const [index, linkage] of value.entries()) {
    const linkagePath = `${path}[${index}]`;
    requireObject(linkage, linkagePath);
    requireEnum(linkage.linkageType, LINKAGE_TYPE_VALUES, `${linkagePath}.linkageType`);
    requireString(linkage.partnerRoleType, `${linkagePath}.partnerRoleType`, { maximumLength: 80 });
    requireVector3(linkage.offsetMeters, `${linkagePath}.offsetMeters`);
    requireString(linkage.note, `${linkagePath}.note`, { maximumLength: 240 });
  }
}

/** @param {unknown} value @param {string} path */
function validateStaticPropProfile(value, path) {
  const profile = requireObject(value, path);
  validateOrientation(profile.orientation, `${path}.orientation`);
  validateSockets(profile.sockets, `${path}.sockets`);
  validateLinkages(profile.linkages, `${path}.linkages`);
  requireEnum(profile.acousticMaterialType, ACOUSTIC_MATERIAL_TYPE_VALUES, `${path}.acousticMaterialType`);
}

/** @param {unknown} value @param {string} path */
function validateRoughnessRange(value, path) {
  const range = requireObject(value, path);
  const min = requireNumber(range.min, `${path}.min`, { minimum: 0, maximum: 1 });
  const max = requireNumber(range.max, `${path}.max`, { minimum: 0, maximum: 1 });
  if (min > max) {
    reject(path, 'must satisfy min <= max');
  }
}

/** @param {unknown} value @param {string} path */
function validateMaterialProfile(value, path) {
  const profile = requireObject(value, path);
  requireEnum(profile.physicalSurfaceType, PHYSICAL_SURFACE_TYPE_VALUES, `${path}.physicalSurfaceType`);
  requireEnum(profile.weatheringLevelType, WEATHERING_LEVEL_TYPE_VALUES, `${path}.weatheringLevelType`);
  requireNumber(profile.realWorldTileMeters, `${path}.realWorldTileMeters`, {
    exclusiveMinimum: 0,
    maximum: 100,
  });
  requireEnum(profile.dominantColorRoleType, COLOR_ROLE_TYPE_VALUES, `${path}.dominantColorRoleType`);
  validateRoughnessRange(profile.perceivedRoughnessRange, `${path}.perceivedRoughnessRange`);
  requireStringArray(profile.suitableReceiverRoles, `${path}.suitableReceiverRoles`, {
    minimumLength: 1,
  });
  for (const [index, role] of profile.suitableReceiverRoles.entries()) {
    requireEnum(role, RECEIVER_ROLE_TYPE_VALUES, `${path}.suitableReceiverRoles[${index}]`);
  }
  requireStringArray(profile.forbiddenReceiverRoles, `${path}.forbiddenReceiverRoles`);
  for (const [index, role] of profile.forbiddenReceiverRoles.entries()) {
    requireEnum(role, RECEIVER_ROLE_TYPE_VALUES, `${path}.forbiddenReceiverRoles[${index}]`);
  }
  requireString(profile.blendingAdvice, `${path}.blendingAdvice`, { maximumLength: 400 });
  requireStringArray(profile.pairedDecalTypes, `${path}.pairedDecalTypes`);
  for (const [index, decalType] of profile.pairedDecalTypes.entries()) {
    requireEnum(decalType, DECAL_CATEGORY_TYPE_VALUES, `${path}.pairedDecalTypes[${index}]`);
  }
}

/** @param {unknown} value @param {string} path */
function validateIntensityEnvelope(value, path) {
  const envelope = requireObject(value, path);
  const unitType = requireEnum(envelope.unitType, LIGHT_UNIT_TYPE_VALUES, `${path}.unitType`);
  const minimum = requireNumber(envelope.min, `${path}.min`, { minimum: 0 });
  const defaultValue = requireNumber(envelope.default, `${path}.default`, { minimum: 0 });
  const maximum = requireNumber(envelope.max, `${path}.max`, { minimum: 0 });
  if (!(minimum <= defaultValue && defaultValue <= maximum)) {
    reject(path, 'must satisfy min <= default <= max');
  }
  if (unitType === 'Lumens' && minimum <= 0) {
    reject(`${path}.min`, 'must be greater than 0 for a lumen envelope');
  }
  return envelope;
}

/**
 * The structural anti-candle rule.
 *
 * A local fixture may not be described in an ambient unit and may not describe a bulb dimmer than a
 * real practical lamp. The check runs on every validated card, so it also covers VLM output.
 *
 * @param {string} lightCategoryType
 * @param {{ unitType: string, min: number, default: number, max: number }} envelope
 * @param {string} path
 */
function enforceLightPhysics(lightCategoryType, envelope, path) {
  if (SKY_LIGHT_CATEGORY_TYPES.includes(lightCategoryType)) {
    if (envelope.unitType !== 'Lux') {
      reject(`${path}.unitType`, `must be "Lux" for a ${lightCategoryType} fixture`);
    }
    return;
  }
  if (envelope.unitType !== 'Lumens') {
    reject(`${path}.unitType`, `must be "Lumens" for a local fixture (${lightCategoryType})`);
  }
  if (!(envelope.min >= LOCAL_LIGHT_LUMENS.minimum)) {
    reject(
      `${path}.min`,
      `must be at least ${LOCAL_LIGHT_LUMENS.minimum} lm for a local fixture; a sub-4000 lm practical cannot light a level`,
    );
  }
  if (!(envelope.default >= LOCAL_LIGHT_LUMENS.minimum)) {
    reject(
      `${path}.default`,
      `must be at least ${LOCAL_LIGHT_LUMENS.minimum} lm for a local fixture`,
    );
  }
}

/** @param {unknown} value @param {string} path */
function validateLightProfile(value, path) {
  const profile = requireObject(value, path);
  const lightCategoryType = requireEnum(
    profile.lightCategoryType,
    LIGHT_CATEGORY_TYPE_VALUES,
    `${path}.lightCategoryType`,
  );
  if (profile.fixtureAssetId !== null) {
    requireString(profile.fixtureAssetId, `${path}.fixtureAssetId`, { maximumLength: 120 });
  }
  requireVector3(profile.emitSocketLocalPos, `${path}.emitSocketLocalPos`);
  requireUnitDirection(profile.emitDirectionLocal, `${path}.emitDirectionLocal`);
  requireEnum(profile.mountPolicyType, MOUNT_POLICY_TYPE_VALUES, `${path}.mountPolicyType`);
  requireNumber(profile.colorTemperatureKelvin, `${path}.colorTemperatureKelvin`, {
    minimum: 1000,
    maximum: 20000,
  });
  const envelope = validateIntensityEnvelope(profile.recommendedIntensity, `${path}.recommendedIntensity`);
  enforceLightPhysics(lightCategoryType, envelope, `${path}.recommendedIntensity`);
  requireNumber(profile.recommendedAttenuationMeters, `${path}.recommendedAttenuationMeters`, {
    exclusiveMinimum: 0,
    maximum: 2000,
  });
  requireBoolean(profile.castShadowRecommended, `${path}.castShadowRecommended`);
  requireEnum(profile.narrativeRoleType, NARRATIVE_ROLE_TYPE_VALUES, `${path}.narrativeRoleType`);
  requireNumber(profile.spacingRuleMeters, `${path}.spacingRuleMeters`, {
    exclusiveMinimum: 0,
    maximum: 200,
  });
  requireStringArray(profile.mustAttachToRoles, `${path}.mustAttachToRoles`, { minimumLength: 1 });
}

/** @param {unknown} value @param {string} path */
function validateFoliageProfile(value, path) {
  const profile = requireObject(value, path);
  requireEnum(profile.stratumType, STRATUM_TYPE_VALUES, `${path}.stratumType`);
  requireStringArray(profile.biomeAffinityTypes, `${path}.biomeAffinityTypes`, { minimumLength: 1 });
  for (const [index, biome] of profile.biomeAffinityTypes.entries()) {
    requireEnum(biome, BIOME_AFFINITY_TYPE_VALUES, `${path}.biomeAffinityTypes[${index}]`);
  }
  requireEnum(profile.substrateRequirements, SUBSTRATE_TYPE_VALUES, `${path}.substrateRequirements`);
  requireEnum(
    profile.gameplayPermeabilityType,
    GAMEPLAY_PERMEABILITY_TYPE_VALUES,
    `${path}.gameplayPermeabilityType`,
  );
  requireBoolean(profile.blocksLineOfSight, `${path}.blocksLineOfSight`);
  requireString(profile.clusteringRule, `${path}.clusteringRule`, { maximumLength: 240 });
  requireStringArray(profile.companionFoliageRoles, `${path}.companionFoliageRoles`);
}

/** @param {unknown} value @param {string} path */
function validateVfxProfile(value, path) {
  const profile = requireObject(value, path);
  requireEnum(profile.vfxLifecycleType, VFX_LIFECYCLE_TYPE_VALUES, `${path}.vfxLifecycleType`);
  requireNumber(profile.durationSeconds, `${path}.durationSeconds`, { minimum: 0, maximum: 3600 });
  requireEnum(profile.vfxRoleType, VFX_ROLE_TYPE_VALUES, `${path}.vfxRoleType`);
  requireVector3(profile.spatialEnvelopeMeters, `${path}.spatialEnvelopeMeters`);
  requireEnum(profile.emissionAxisType, EMISSION_AXIS_TYPE_VALUES, `${path}.emissionAxisType`);
  requireString(profile.requiredHostAffordance, `${path}.requiredHostAffordance`, { maximumLength: 240 });
  requireString(profile.pairAudioCueType, `${path}.pairAudioCueType`, { maximumLength: 120 });
  requireBoolean(profile.pairLightFlicker, `${path}.pairLightFlicker`);
  requireEnum(profile.perfCostTierType, PERF_COST_TIER_TYPE_VALUES, `${path}.perfCostTierType`);
  requireInteger(profile.maxConcurrentPerBeat, `${path}.maxConcurrentPerBeat`, { minimum: 1, maximum: 32 });
}

/** @param {unknown} value @param {string} path */
function validateDecalProfile(value, path) {
  const profile = requireObject(value, path);
  requireEnum(profile.decalCategoryType, DECAL_CATEGORY_TYPE_VALUES, `${path}.decalCategoryType`);
  requireEnum(
    profile.projectionNormalPolicyType,
    PROJECTION_NORMAL_POLICY_TYPE_VALUES,
    `${path}.projectionNormalPolicyType`,
  );
  requireBoolean(profile.readableOrientationRequired, `${path}.readableOrientationRequired`);
  if (!Array.isArray(profile.recommendedSizeMeters) || profile.recommendedSizeMeters.length !== 2) {
    reject(`${path}.recommendedSizeMeters`, 'must be an array of exactly two numbers [width, height]');
  }
  for (const [index, entry] of profile.recommendedSizeMeters.entries()) {
    requireNumber(entry, `${path}.recommendedSizeMeters[${index}]`, { minimum: 0.01, maximum: 100 });
  }
  requireNumber(profile.projectionDepthMeters, `${path}.projectionDepthMeters`, {
    exclusiveMinimum: 0,
    maximum: 5,
  });
  requireStringArray(profile.targetSurfaceTypes, `${path}.targetSurfaceTypes`, { minimumLength: 1 });
  for (const [index, surface] of profile.targetSurfaceTypes.entries()) {
    requireEnum(surface, PLACEMENT_SURFACE_TYPE_VALUES, `${path}.targetSurfaceTypes[${index}]`);
  }
  requireString(profile.narrativeTrigger, `${path}.narrativeTrigger`, { maximumLength: 240 });
  requireInteger(profile.sortOrderHint, `${path}.sortOrderHint`, { minimum: -1000, maximum: 1000 });
  requireNumber(profile.maxOverlapPerSqm, `${path}.maxOverlapPerSqm`, { minimum: 0, maximum: 64 });
}

/** @param {string} profileType @param {unknown} value @param {string} path */
function validateProfile(profileType, value, path) {
  switch (profileType) {
    case 'StaticProp':
      validateStaticPropProfile(value, path);
      return;
    case 'SurfaceMaterial':
      validateMaterialProfile(value, path);
      return;
    case 'LightRig':
      validateLightProfile(value, path);
      return;
    case 'Foliage':
      validateFoliageProfile(value, path);
      return;
    case 'VfxEffect':
      validateVfxProfile(value, path);
      return;
    case 'SurfaceDecal':
      validateDecalProfile(value, path);
      return;
    default:
      reject('semanticProfileType', `is not one of ${SEMANTIC_PROFILE_TYPES.join(' | ')}`);
  }
}

/**
 * Validate the common header of a card.
 *
 * @param {object} card
 */
function validateCommonHeader(card) {
  requireLiteral(SEMANTIC_CARD_SCHEMA, card.$type, 'card.$type');
  requireLiteral(SEMANTIC_CARD_VERSION, card.$version, 'card.$version');
  requireString(card.assetId, 'card.assetId', {
    maximumLength: 120,
    pattern: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
  });
  requireEnum(card.semanticProfileType, SEMANTIC_PROFILE_TYPES, 'card.semanticProfileType');
  requireString(card.usageSummary, 'card.usageSummary', { minimumLength: 8, maximumLength: 800 });
  requireStringArray(card.moodAndStyleTags, 'card.moodAndStyleTags', { maximumLength: 16 });
  requireStringArray(card.sceneContextTypes, 'card.sceneContextTypes', { minimumLength: 1, maximumLength: 8 });
  for (const [index, contextType] of card.sceneContextTypes.entries()) {
    requireEnum(contextType, SCENE_CONTEXT_TYPE_VALUES, `card.sceneContextTypes[${index}]`);
  }
  requireString(card.placementAdvice, 'card.placementAdvice', { minimumLength: 8, maximumLength: 800 });
  requireStringArray(card.avoidMistakes, 'card.avoidMistakes', { minimumLength: 1, maximumLength: 16 });
  if (!Array.isArray(card.coOccurrenceHints)) {
    reject('card.coOccurrenceHints', 'must be an array of co-occurrence hints');
  }
  if (card.coOccurrenceHints.length > 16) {
    reject('card.coOccurrenceHints', 'must contain at most 16 hints');
  }
  for (const [index, hint] of card.coOccurrenceHints.entries()) {
    const hintPath = `card.coOccurrenceHints[${index}]`;
    requireObject(hint, hintPath);
    requireString(hint.assetId, `${hintPath}.assetId`, { maximumLength: 120 });
    if (hint.assetName !== null) {
      requireString(hint.assetName, `${hintPath}.assetName`, { maximumLength: 200 });
    }
    requireInteger(hint.coCount, `${hintPath}.coCount`, { minimum: 0, maximum: 1000000 });
    requireEnum(hint.relationType, CO_OCCURRENCE_RELATION_TYPE_VALUES, `${hintPath}.relationType`);
    requireNumber(hint.medianDistanceMeters, `${hintPath}.medianDistanceMeters`, {
      minimum: 0,
      maximum: 1000,
    });
  }
  requireEnum(card.annotationSourceType, ANNOTATION_SOURCE_TYPE_VALUES, 'card.annotationSourceType');
  if (card.boothPreviewPath !== null) {
    requireString(card.boothPreviewPath, 'card.boothPreviewPath', { maximumLength: 240 });
    if (!/^Catalog\/booths\/[A-Za-z0-9._-]+\.png$/.test(card.boothPreviewPath)) {
      reject(
        'card.boothPreviewPath',
        'must be a repository-relative POSIX path of the form Catalog/booths/<assetId>_sheet.png',
      );
    }
  }
  if (card.sourceProject !== null && card.sourceProject !== undefined) {
    requireString(card.sourceProject, 'card.sourceProject', { maximumLength: 120 });
  }
}

/**
 * Validate one semantic card against the common header and its own profile.
 *
 * Throws `SemanticCardError` on the first violation — there is no "best effort" acceptance: a card
 * with a missing physical field would otherwise reach a scene agent that has no way to notice.
 *
 * @param {unknown} card
 * @returns {true}
 */
export function validateSemanticCard(card) {
  requireObject(card, 'card');
  validateCommonHeader(card);
  const requiredField = SEMANTIC_PROFILE_FIELD_BY_TYPE[card.semanticProfileType];
  for (const [profileType, field] of Object.entries(SEMANTIC_PROFILE_FIELD_BY_TYPE)) {
    if (field === requiredField) {
      continue;
    }
    if (card[field] !== undefined) {
      reject(
        `card.${field}`,
        `belongs to profile ${profileType} but semanticProfileType is ${card.semanticProfileType}`,
      );
    }
  }
  if (card[requiredField] === undefined) {
    reject(`card.${requiredField}`, `is required for semanticProfileType ${card.semanticProfileType}`);
  }
  validateProfile(card.semanticProfileType, card[requiredField], `card.${requiredField}`);
  return true;
}

// ── profile inference ──────────────────────────────────────────────────────────────────────

/** Name tokens that identify a particle system rather than a solid piece of geometry. */
const VFX_NAME_TOKENS = Object.freeze([
  'vfx',
  'fx',
  'niagara',
  'cascade',
  'emitter',
  'particle',
  'particles',
  'spark',
  'sparks',
  'smoke',
  'steam',
  'flame',
  'flames',
  'dust',
  'debris',
  'muzzleflash',
]);

/**
 * Split an asset name into lowercase word tokens (`SM_SparksV2` -> sm, sparks, v2).
 *
 * @param {string} assetName
 * @returns {string[]}
 */
export function semanticNameTokens(assetName) {
  return String(assetName ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * Infer which of the six physical profiles one catalog asset belongs to.
 *
 * The mapping is a pure function of the asset's own taxonomy fields plus its name tokens, so the
 * same asset always lands in the same profile and no factory asset name needs a special case.
 *
 * @param {{ assetType?: string, categoryType?: string, subCategory?: string, assetName?: string }} catalogAsset
 * @returns {typeof SEMANTIC_PROFILE_TYPES[number]}
 */
export function inferSemanticProfileType(catalogAsset) {
  if (catalogAsset === null || typeof catalogAsset !== 'object') {
    throw new TypeError('inferSemanticProfileType requires a catalog asset object');
  }
  const assetType = String(catalogAsset.assetType ?? 'Mesh');
  const categoryType = String(catalogAsset.categoryType ?? '');
  if (assetType === 'Material' || categoryType === 'Materials') {
    return 'SurfaceMaterial';
  }
  if (categoryType === 'Decals') {
    return 'SurfaceDecal';
  }
  if (categoryType === 'Lighting') {
    return 'LightRig';
  }
  const tokens = semanticNameTokens(catalogAsset.assetName);
  if (tokens.some((token) => VFX_NAME_TOKENS.includes(token))) {
    return 'VfxEffect';
  }
  if (categoryType === 'Foliage') {
    return 'Foliage';
  }
  return 'StaticProp';
}

// ── baseline construction ───────────────────────────────────────────────────────────────────

/** @param {number} value @param {number} minimum @param {number} maximum */
function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

/** @param {string} value */
function titleCaseToken(value) {
  const text = String(value ?? '');
  return text.length === 0 ? '' : `${text[0].toUpperCase()}${text.slice(1)}`;
}

/**
 * Normalize either a catalog index entry or a staged passport into the flat view the builder wants.
 *
 * @param {{ catalogAsset?: object, passport?: object | null }} input
 */
function resolveAssetView(input) {
  const passport = input.passport ?? null;
  const asset = input.catalogAsset ?? passport;
  if (asset === null || typeof asset !== 'object') {
    throw new TypeError('buildBaselineSemanticCard requires a catalogAsset or a passport');
  }
  const geometrySize = passport?.geometry?.sizeMeters ?? null;
  const assetSize = Array.isArray(asset.sizeMeters) ? asset.sizeMeters : null;
  const rawSize = assetSize ?? geometrySize ?? [0, 0, 0];
  const sizeMeters = [0, 1, 2].map((axis) => {
    const value = Number(rawSize[axis]);
    return Number.isFinite(value) ? Math.abs(value) : 0;
  });
  const dominantColorsRgb = Array.isArray(asset.dominantColorsRgb)
    ? asset.dominantColorsRgb
    : (passport?.visual?.dominantColorsRgb ?? []);
  return {
    assetId: String(asset.assetId ?? passport?.assetId ?? ''),
    assetName: String(asset.assetName ?? passport?.assetName ?? ''),
    assetType: String(asset.assetType ?? passport?.assetType ?? 'Mesh'),
    categoryType: String(asset.categoryType ?? passport?.categoryType ?? ''),
    subCategory: String(asset.subCategory ?? passport?.subCategory ?? ''),
    placementSurfaceType: String(asset.placementSurfaceType ?? passport?.placementSurfaceType ?? 'Floor'),
    scaleClassType: String(asset.scaleClassType ?? passport?.scaleClassType ?? 'MediumProp'),
    frontAxisType: String(passport?.frontAxisType ?? asset.frontAxisType ?? 'NegZ'),
    styleTags: sortStrings(asset.styleTags ?? passport?.styleTags ?? []),
    keywords: sortStrings(asset.keywords ?? passport?.keywords ?? []),
    sizeMeters,
    heightMeters: sizeMeters[1],
    footprintMeters: Math.max(sizeMeters[0], sizeMeters[2]),
    dominantColorsRgb,
    hasEmissive: (passport?.visual?.hasEmissive ?? asset.hasEmissive) === true,
    hasTransparency: (passport?.visual?.hasTransparency ?? asset.hasTransparency) === true,
    boothPreviewPath: readBoothPreviewPath(passport, asset),
    sourceProject: passport?.license?.sourceProject ?? null,
    materials: Array.isArray(passport?.materials) ? passport.materials : [],
    materialSlotCount: Array.isArray(passport?.materials) ? passport.materials.length : 0,
  };
}

/**
 * The stored booth-sheet path of an asset, or `null` when no sheet was rendered.
 *
 * @param {object | null} passport
 * @param {object} asset
 * @returns {string | null}
 */
function readBoothPreviewPath(passport, asset) {
  const candidate = passport?.visual?.boothPreviewPath ?? asset.boothPreviewPath ?? null;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

/** @param {object} view */
function inferSceneContextTypes(view) {
  const subCategory = view.subCategory;
  const name = view.assetName.toLowerCase();
  if (view.categoryType === 'Materials') {
    return ['IndustrialInterior'];
  }
  if (view.categoryType === 'Foliage') {
    return ['VegetatedOutdoor', 'ExteriorYard'];
  }
  if (view.categoryType === 'Decals') {
    return ['IndustrialInterior', 'HazardZone'];
  }
  if (view.categoryType === 'Lighting') {
    return view.placementSurfaceType === 'Ceiling'
      ? ['IndustrialInterior', 'FactoryFloor']
      : ['ExteriorYard', 'IndustrialInterior'];
  }
  if (subCategory === 'BackgroundStructure' || name.includes('background')) {
    return ['ExteriorYard', 'Roofline'];
  }
  if (subCategory === 'Floor' || subCategory === 'Path' || subCategory === 'Platform') {
    return ['FactoryFloor', 'WarehouseAisle'];
  }
  if (subCategory === 'Wall' || subCategory === 'Window' || subCategory === 'Door' || subCategory === 'Gate') {
    return ['IndustrialInterior', 'ExteriorYard'];
  }
  if (subCategory === 'Vehicle') {
    return ['LoadingDock', 'FactoryFloor'];
  }
  if (subCategory === 'Furniture' || subCategory === 'Storage') {
    return ['OfficeZone', 'WarehouseAisle'];
  }
  if (subCategory === 'Pipe' || subCategory === 'Beam' || subCategory === 'Ceiling') {
    return ['IndustrialInterior', 'ServiceCorridor'];
  }
  return ['IndustrialInterior', 'FactoryFloor'];
}

/** @param {object} view */
function inferMoodTags(view) {
  const tags = [...view.styleTags.map((tag) => String(tag).toLowerCase())];
  if (view.subCategory.length > 0) {
    tags.push(view.subCategory.toLowerCase());
  }
  if (view.categoryType === 'Architecture') {
    tags.push('structural');
  }
  if (view.hasEmissive) {
    tags.push('emissive');
  }
  if (view.hasTransparency) {
    tags.push('translucent');
  }
  if (view.scaleClassType === 'Landmark') {
    tags.push('monumental');
  }
  if (view.scaleClassType === 'SmallClutter') {
    tags.push('clutter');
  }
  return uniqueSorted(tags).slice(0, 16);
}

/** @param {object} view */
function inferAcousticMaterialType(view) {
  const haystack = `${view.assetName} ${view.subCategory} ${view.keywords.join(' ')}`.toLowerCase();
  if (/glass|window|mirror/.test(haystack)) {
    return 'Glass';
  }
  if (/metal|steel|iron|chrome|alumin|pipe|beam|truss|rail|lift|crane|machine/.test(haystack)) {
    return 'Metal';
  }
  if (/wood|plank|timber|pallet|crate|door|bench|chair|desk/.test(haystack)) {
    return 'Wood';
  }
  if (/carpet|fabric|cloth|curtain|tarp|banner|flag|fabric/.test(haystack)) {
    return 'Fabric';
  }
  if (/rubber|tire|wheel|hose|conveyor/.test(haystack)) {
    return 'Rubber';
  }
  if (/plastic|acr|pvc|lens|screen/.test(haystack)) {
    return 'Plastic';
  }
  if (/ceramic|tile|porcelain/.test(haystack)) {
    return 'Ceramic';
  }
  return 'Concrete';
}

/** @param {object} view */
function inferPhysicalSurfaceType(view) {
  const haystack = `${view.assetName} ${view.subCategory} ${view.keywords.join(' ')}`.toLowerCase();
  if (view.subCategory === 'Metal' || /metal|steel|iron|chrome|alumin|copper/.test(haystack)) {
    return 'Metal';
  }
  if (view.subCategory === 'Glass' || /glass|mirror/.test(haystack)) {
    return 'Glass';
  }
  if (view.subCategory === 'Wood' || /wood|plank|timber/.test(haystack)) {
    return 'Wood';
  }
  if (view.subCategory === 'Plastic' || /plastic|rubber|pvc/.test(haystack)) {
    return 'Plastic';
  }
  if (view.subCategory === 'Fabric' || /fabric|carpet|cloth|tarp/.test(haystack)) {
    return 'Fabric';
  }
  if (view.subCategory === 'Liquid' || /water|liquid/.test(haystack)) {
    return 'Liquid';
  }
  if (/paint|painted/.test(haystack)) {
    return 'Paint';
  }
  if (/soil|dirt|ground|terrain/.test(haystack)) {
    return 'Soil';
  }
  if (/ceramic|tile/.test(haystack)) {
    return 'Ceramic';
  }
  return 'Concrete';
}

/** @param {object} view */
function inferWeatheringLevelType(view) {
  const haystack = `${view.assetName} ${view.keywords.join(' ')}`.toLowerCase();
  if (/ruin|destroy|broken|wreck/.test(haystack)) {
    return 'Ruined';
  }
  if (/rust|corrod|dirty|stain|grunge|wear|damaged|old/.test(haystack)) {
    return 'Heavy';
  }
  if (/weathered|worn|faded|scratched/.test(haystack)) {
    return 'Moderate';
  }
  if (/clean|new|fresh|polished|pristine/.test(haystack)) {
    return 'Pristine';
  }
  return 'Light';
}

/**
 * The real-world size one tile of this material covers, in metres.
 *
 * A material is only usable by a scene agent if it knows how many tiles a 4 m wall needs; the value is
 * derived from the physical surface and the asset's own sub-category, never from a texture resolution.
 *
 * @param {object} view
 */
function inferRealWorldTileMeters(view) {
  switch (inferPhysicalSurfaceType(view)) {
    case 'Concrete':
      return view.subCategory === 'Floor' ? 4 : 2;
    case 'Metal':
      return 1.5;
    case 'Wood':
      return 1;
    case 'Glass':
      return 2;
    case 'Fabric':
      return 1;
    case 'Plastic':
      return 0.5;
    case 'Ceramic':
      return 0.6;
    case 'Paint':
      return 2;
    case 'Soil':
      return 8;
    case 'Liquid':
      return 4;
    default:
      return 2;
  }
}

/** @param {object} view */
function inferColorRoleType(view) {
  const paletteLength = view.dominantColorsRgb.length;
  if (view.scaleClassType === 'Landmark' || view.scaleClassType === 'Architecture') {
    return 'Dominant';
  }
  if (paletteLength >= 3) {
    return 'Accent';
  }
  if (paletteLength === 2) {
    return 'Secondary';
  }
  return 'Dominant';
}

/** @param {object} view */
function inferLightCategoryType(view) {
  const subCategory = view.subCategory;
  const name = view.assetName.toLowerCase();
  if (name.includes('sun') || subCategory === 'SunLight') {
    return 'SunLight';
  }
  if (name.includes('moon')) {
    return 'MoonLight';
  }
  if (subCategory === 'StreetLight') {
    return 'StreetLamp';
  }
  if (subCategory === 'Spotlight') {
    return view.placementSurfaceType === 'Ceiling' ? 'SpotLamp' : 'FloodLight';
  }
  if (subCategory === 'SignalLight') {
    return 'EmergencyLight';
  }
  if (subCategory === 'HeadLight') {
    return 'VehicleHeadLight';
  }
  if (subCategory === 'Emissive') {
    return 'EmissivePanel';
  }
  if (subCategory === 'LampSet' || subCategory === 'LampArch') {
    return 'CeilingFixture';
  }
  if (subCategory === 'Lamp') {
    return view.placementSurfaceType === 'Wall' ? 'WallSconce' : 'PracticalLamp';
  }
  return 'PracticalLamp';
}

/** @param {object} view @param {string} lightCategoryType */
function inferMountPolicyType(view, lightCategoryType) {
  if (lightCategoryType === 'SunLight' || lightCategoryType === 'MoonLight') {
    return 'SkyDirection';
  }
  if (view.placementSurfaceType === 'Ceiling') {
    return 'Ceiling';
  }
  if (view.placementSurfaceType === 'Wall') {
    return 'Wall';
  }
  if (view.placementSurfaceType === 'TableTop') {
    return 'TableTop';
  }
  if (lightCategoryType === 'StreetLamp') {
    return 'Pole';
  }
  if (lightCategoryType === 'VehicleHeadLight' || lightCategoryType === 'VehicleTailLight') {
    return 'Vehicle';
  }
  return 'Ceiling';
}

/** @param {object} view @param {string} lightCategoryType */
function inferColorTemperatureKelvin(view, lightCategoryType) {
  if (lightCategoryType === 'SunLight') {
    return 5600;
  }
  if (lightCategoryType === 'MoonLight') {
    return 4100;
  }
  if (lightCategoryType === 'EmergencyLight') {
    return 6500;
  }
  if (lightCategoryType === 'EmissivePanel') {
    return 6500;
  }
  if (lightCategoryType === 'PracticalLamp' || lightCategoryType === 'WallSconce') {
    return 3000;
  }
  return 4000;
}

/** @param {object} view @param {string} lightCategoryType */
function inferNarrativeRoleType(view, lightCategoryType) {
  if (lightCategoryType === 'SunLight') {
    return 'KeyLight';
  }
  if (lightCategoryType === 'MoonLight') {
    return 'Moonlight';
  }
  if (lightCategoryType === 'EmergencyLight') {
    return 'Emergency';
  }
  if (lightCategoryType === 'SpotLamp' || lightCategoryType === 'FloodLight') {
    return 'KeyLight';
  }
  if (lightCategoryType === 'EmissivePanel') {
    return 'AccentGlow';
  }
  if (lightCategoryType === 'PracticalLamp' || lightCategoryType === 'TaskLamp') {
    return 'TaskLight';
  }
  return 'AmbientFill';
}

/** @param {object} view */
function inferStratumType(view) {
  switch (view.subCategory) {
    case 'Tree':
      return 'Canopy';
    case 'Shrub':
    case 'Plant':
      return 'Understory';
    case 'Grass':
      return 'GroundCover';
    case 'Foliage':
      return view.heightMeters >= 2.5 ? 'Canopy' : 'Understory';
    default:
      return view.heightMeters >= 2.5 ? 'Canopy' : 'GroundCover';
  }
}

/** @param {object} view */
function inferVfxRoleType(view) {
  const tokens = semanticNameTokens(view.assetName);
  const haystack = tokens.join(' ');
  if (/spark/.test(haystack)) {
    return 'Sparks';
  }
  if (/smoke/.test(haystack)) {
    return 'Smoke';
  }
  if (/steam/.test(haystack)) {
    return 'Steam';
  }
  if (/flame|fire/.test(haystack)) {
    return 'Fire';
  }
  if (/dust/.test(haystack)) {
    return 'Dust';
  }
  if (/electric|arc|zap/.test(haystack)) {
    return 'Electric';
  }
  if (/water|drip|leak/.test(haystack)) {
    return 'Water';
  }
  if (/debris|rubble/.test(haystack)) {
    return 'Debris';
  }
  if (/glow|neon/.test(haystack)) {
    return 'Glow';
  }
  return 'Ambient';
}

/** @param {object} view */
function inferDecalCategoryType(view) {
  switch (view.subCategory) {
    case 'Sign':
      return 'Signage';
    case 'Sticker':
      return 'Graffiti';
    case 'Poster':
    case 'Banner':
    case 'Ticker':
      return 'Poster';
    case 'Label':
      return 'Label';
    case 'LayoutMarking':
      return 'GroundMarking';
    default:
      break;
  }
  const haystack = `${view.assetName} ${view.keywords.join(' ')}`.toLowerCase();
  if (/hazard|warning|danger|caution/.test(haystack)) {
    return 'HazardWarning';
  }
  if (/safety|exit|fire|evac/.test(haystack)) {
    return 'SafetyMarking';
  }
  if (/graffiti|spray|tag/.test(haystack)) {
    return 'Graffiti';
  }
  if (/stain|dirt|rust|leak|grunge/.test(haystack)) {
    return 'Stain';
  }
  if (/floor|ground|mark|line|arrow/.test(haystack)) {
    return 'GroundMarking';
  }
  if (/label|plate|nameplate/.test(haystack)) {
    return 'Label';
  }
  return 'Signage';
}

/** @param {object} view */
function inferDecalTargetSurfaceTypes(view) {
  const haystack = `${view.assetName} ${view.keywords.join(' ')}`.toLowerCase();
  if (/floor|ground|mark|line|arrow|paint/.test(haystack)) {
    return ['Floor'];
  }
  if (/ceiling/.test(haystack)) {
    return ['Ceiling'];
  }
  if (view.placementSurfaceType === 'Floor') {
    return ['Floor', 'Wall'];
  }
  return ['Wall', 'Floor'];
}

/** @param {object} view @param {string[]} coOccurrenceHints */
function buildUsageSummary(view, profileType, coOccurrenceHints) {
  const dimensionText = view.sizeMeters.map((value) => roundTo(value, 2).toFixed(2)).join(' x ');
  const companionText =
    coOccurrenceHints.length > 0 ? ` Source-scene companion: ${coOccurrenceHints[0]}.` : '';
  const profileNoun = {
    StaticProp: 'Solid prop',
    SurfaceMaterial: 'Surface material',
    LightRig: 'Light fixture',
    Foliage: 'Vegetation piece',
    VfxEffect: 'Particle effect',
    SurfaceDecal: 'Projected decal',
  }[profileType];
  const purpose = {
    StaticProp: 'placed as a solid, collidable element',
    SurfaceMaterial: 'applied as a shading surface on existing geometry',
    LightRig: 'used as a practical light source with a real photometric budget',
    Foliage: 'scattered as vegetation that reads as part of the biome',
    VfxEffect: 'triggered as a transient visual effect on a host object',
    SurfaceDecal: 'projected onto an existing surface as a readable marking',
  }[profileType];
  const categoryText = view.categoryType.length > 0 ? ` (${view.categoryType}/${view.subCategory})` : '';
  return `${profileNoun}${categoryText} measuring ${dimensionText} m, ${purpose} on ${view.placementSurfaceType.toLowerCase()} placement.${companionText}`;
}

/** @param {object} view @param {string} profileType */
function buildPlacementAdvice(view, profileType) {
  const surface = view.placementSurfaceType;
  if (profileType === 'LightRig') {
    return `Mount on a ${surface.toLowerCase()} anchor with the emitter socket on the asset axis; keep the light out of solid geometry and let the attenuation radius overlap the neighbouring fixture by roughly one third.`;
  }
  if (profileType === 'SurfaceMaterial') {
    return `Assign to ${view.categoryType === 'Materials' ? 'any mesh slot' : 'the matching mesh slot'}; tile at the recorded real-world size instead of stretching UVs, and keep the roughness band inside the recorded range.`;
  }
  if (profileType === 'Foliage') {
    return `Scatter on ${surface.toLowerCase()} substrate with the recorded clustering rule; never place a canopy piece inside a wall or on a hard walkable surface.`;
  }
  if (profileType === 'VfxEffect') {
    return `Attach to a host that provides the required affordance and trigger it on the beat described by the lifecycle; never place it as free-standing geometry.`;
  }
  if (profileType === 'SurfaceDecal') {
    return `Project onto ${surface.toLowerCase()} geometry with the recorded normal policy, keep the projection depth shallow, and keep the marking readable from the player's approach axis.`;
  }
  return `Stand on ${surface.toLowerCase()} with the base flush to the surface, align the front axis to the approach direction and keep the recorded wall clearance.`;
}

/** @param {object} view @param {string} profileType */
function buildAvoidMistakes(view, profileType) {
  const common = [
    'Do not scale the asset non-uniformly to force a fit; pick a different asset instead.',
    'Do not sink the pivot below the supporting surface.',
  ];
  if (profileType === 'LightRig') {
    return [
      'Do not describe or place this fixture below the recorded lumen minimum: a 30 lumen practical cannot light a level.',
      'Do not mount a ceiling fixture on a wall, or a wall sconce floating in mid air.',
      'Do not disable shadows on a fixture whose castShadowRecommended flag is true.',
    ];
  }
  if (profileType === 'SurfaceMaterial') {
    return [
      'Do not apply a floor material to a vertical wall without re-projecting the tiles.',
      'Do not stretch the texture past its recorded real-world tile size.',
      ...common.slice(0, 1),
    ];
  }
  if (profileType === 'Foliage') {
    return [
      'Do not place vegetation on a hard walkable path where the permeability type is Passable.',
      'Do not mix biomes that the affinity list excludes.',
      ...common.slice(0, 1),
    ];
  }
  if (profileType === 'VfxEffect') {
    return [
      'Do not spawn the effect without its required host affordance.',
      'Do not keep a one-shot effect looping forever.',
    ];
  }
  if (profileType === 'SurfaceDecal') {
    return [
      'Do not project a wall marking onto a floor without switching the projection normal policy.',
      'Do not let a readable marking end up rotated upside down or mirrored.',
      'Do not overlap more decals than the recorded per-square-metre budget.',
    ];
  }
  const mistakes = [...common];
  if (view.heightMeters > 1.2) {
    mistakes.push('Do not place a piece this tall where the player needs a clear sight line.');
  }
  mistakes.push('Do not rotate past the recorded yaw jitter without re-running the wall-snap check.');
  return mistakes;
}

/**
 * Build a fully valid, zero-LLM baseline card for one asset.
 *
 * The baseline is not a placeholder: every field is derived from measured geometry, the asset's
 * closed-vocabulary taxonomy and (when supplied) the real co-occurrence distilled from the source
 * scene, so an asset library with no model at all is still usable by a scene agent.
 *
 * @param {{
 *   catalogAsset?: object | null,
 *   passport?: object | null,
 *   coOccurrenceHints?: Array<object>,
 * }} input
 * @returns {object}
 */
export function buildBaselineSemanticCard(input = {}) {
  const view = resolveAssetView(input);
  if (view.assetId.length === 0) {
    throw new TypeError('buildBaselineSemanticCard requires an asset with a non-empty assetId');
  }
  const profileType = inferSemanticProfileType(view);
  const hints = normalizeCoOccurrenceHints(input.coOccurrenceHints ?? [], 6);
  const hintAssetIds = hints.map((hint) => `${hint.assetId} (${hint.coCount}x)`);
  const card = {
    $type: SEMANTIC_CARD_SCHEMA,
    $version: SEMANTIC_CARD_VERSION,
    assetId: view.assetId,
    assetName: view.assetName,
    categoryType: view.categoryType,
    subCategory: view.subCategory,
    semanticProfileType: profileType,
    usageSummary: buildUsageSummary(view, profileType, hintAssetIds),
    moodAndStyleTags: inferMoodTags(view),
    sceneContextTypes: inferSceneContextTypes(view),
    placementAdvice: buildPlacementAdvice(view, profileType),
    avoidMistakes: buildAvoidMistakes(view, profileType),
    coOccurrenceHints: hints,
    annotationSourceType: 'Heuristic',
    boothPreviewPath: view.boothPreviewPath,
    sourceProject: view.sourceProject,
    sizeMeters: view.sizeMeters.map((value) => roundTo(value, 3)),
  };
  const profileField = SEMANTIC_PROFILE_FIELD_BY_TYPE[profileType];
  card[profileField] = buildProfileBaseline(view, profileType);
  validateSemanticCard(card);
  return card;
}

/**
 * @param {object} view
 * @param {string} profileType
 * @returns {object}
 */
function buildProfileBaseline(view, profileType) {
  switch (profileType) {
    case 'StaticProp':
      return buildStaticPropProfileBaseline(view);
    case 'SurfaceMaterial':
      return buildMaterialProfileBaseline(view);
    case 'LightRig':
      return buildLightProfileBaseline(view);
    case 'Foliage':
      return buildFoliageProfileBaseline(view);
    case 'VfxEffect':
      return buildVfxProfileBaseline(view);
    case 'SurfaceDecal':
      return buildDecalProfileBaseline(view);
    default:
      throw new TypeError(`unsupported semantic profile type "${profileType}"`);
  }
}

/** @param {object} view */
function buildStaticPropProfileBaseline(view) {
  const wallFacing = view.placementSurfaceType === 'Wall';
  const depthMeters = view.sizeMeters[2];
  const backFlatForWallSnap = wallFacing || depthMeters <= 0.35;
  const wallClearanceMeters = wallFacing ? roundTo(clamp(depthMeters * 0.5 + 0.02, 0.02, 0.4), 3) : 0.1;
  const yawSnapPolicyType = wallFacing ? 'SnapTo90' : 'SnapTo45';
  const sockets = [
    {
      socketName: 'PrimaryMount',
      socketType: 'Mount',
      localPosition: [0, roundTo(view.heightMeters * 0.5, 3), 0],
      localDirection: [0, 1, 0],
      purpose: 'Primary attachment point for scene composition and prop-to-prop links.',
    },
  ];
  if (view.hasEmissive) {
    sockets.push({
      socketName: 'Emitter',
      socketType: 'LightAttach',
      localPosition: [0, roundTo(view.heightMeters, 3), 0],
      localDirection: [0, 1, 0],
      purpose: 'Anchor for the practical light rig that this emissive prop implies.',
    });
  }
  return {
    orientation: {
      frontAxisType: FRONT_AXIS_TYPE_VALUES.includes(view.frontAxisType) ? view.frontAxisType : 'NegZ',
      backFlatForWallSnap,
      wallClearanceMeters,
      yawSnapPolicyType,
      allowedYawJitterDegrees: wallFacing ? 5 : 15,
    },
    sockets,
    linkages: [],
    acousticMaterialType: inferAcousticMaterialType(view),
  };
}

/** @param {object} view */
function buildMaterialProfileBaseline(view) {
  const physicalSurfaceType = inferPhysicalSurfaceType(view);
  const roughnessFactor = view.materials.length > 0
    ? Number(view.materials[0]?.roughnessFactor)
    : Number.NaN;
  const roughnessCenter = Number.isFinite(roughnessFactor) ? clamp(roughnessFactor, 0, 1) : 0.55;
  const suitableBySurface = {
    Metal: ['LargeProp', 'Machine', 'Pipe', 'Trim', 'Vehicle', 'Floor'],
    Concrete: ['Floor', 'Wall', 'Ceiling', 'LargeProp', 'ExteriorFacade'],
    Wood: ['Floor', 'Wall', 'LargeProp', 'SmallProp', 'Trim'],
    Glass: ['Wall', 'LargeProp', 'ExteriorFacade', 'Vehicle'],
    Fabric: ['LargeProp', 'SmallProp', 'Wall'],
    Rubber: ['Floor', 'Machine', 'Vehicle'],
    Plastic: ['SmallProp', 'Machine', 'Trim'],
    Ceramic: ['Wall', 'Floor'],
    Paint: ['Wall', 'Trim', 'LargeProp'],
    Composite: ['LargeProp', 'Machine', 'Vehicle'],
    Liquid: ['Floor'],
    Soil: ['Ground', 'Floor'],
  };
  return {
    physicalSurfaceType,
    weatheringLevelType: inferWeatheringLevelType(view),
    realWorldTileMeters: inferRealWorldTileMeters(view),
    dominantColorRoleType: inferColorRoleType(view),
    perceivedRoughnessRange: {
      min: roundTo(clamp(roughnessCenter - 0.15, 0.02, 0.98), 3),
      max: roundTo(clamp(roughnessCenter + 0.15, 0.04, 1), 3),
    },
    suitableReceiverRoles: suitableBySurface[physicalSurfaceType] ?? ['LargeProp', 'SmallProp'],
    forbiddenReceiverRoles: physicalSurfaceType === 'Liquid' ? ['Wall', 'Ceiling'] : [],
    blendingAdvice: `Blend the dominant colour with neighbouring ${physicalSurfaceType.toLowerCase()} surfaces and let decals provide contrast instead of changing the base colour.`,
    pairedDecalTypes: physicalSurfaceType === 'Concrete'
      ? ['HazardWarning', 'Stain']
      : physicalSurfaceType === 'Metal'
        ? ['Label', 'SafetyMarking']
        : ['Signage'],
  };
}

/** @param {object} view */
function buildLightProfileBaseline(view) {
  const lightCategoryType = inferLightCategoryType(view);
  const isSky = lightCategoryType === 'SunLight' || lightCategoryType === 'MoonLight';
  const envelope = lightCategoryType === 'SunLight'
    ? { unitType: 'Lux', ...SUN_LIGHT_LUX }
    : lightCategoryType === 'MoonLight'
      ? { unitType: 'Lux', ...MOON_LIGHT_LUX }
      : { unitType: 'Lumens', ...LOCAL_LIGHT_LUMENS };
  const mountPolicyType = inferMountPolicyType(view, lightCategoryType);
  const spacingRuleMeters = isSky
    ? 60
    : roundTo(clamp(Math.max(view.footprintMeters * 3, 3), 3, 40), 3);
  return {
    lightCategoryType,
    fixtureAssetId: view.assetId,
    emitSocketLocalPos: [0, roundTo(view.heightMeters * 0.9, 3), 0],
    emitDirectionLocal: mountPolicyType === 'Wall'
      ? [0, 0, -1]
      : mountPolicyType === 'Pole'
        ? [0, 0, -1]
        : [0, -1, 0],
    mountPolicyType,
    colorTemperatureKelvin: inferColorTemperatureKelvin(view, lightCategoryType),
    recommendedIntensity: {
      unitType: envelope.unitType,
      min: envelope.minimum,
      default: envelope.default,
      max: envelope.maximum,
    },
    recommendedAttenuationMeters: isSky
      ? 250
      : roundTo(clamp(Math.max(view.footprintMeters * 4, 4), 4, 60), 3),
    castShadowRecommended: true,
    narrativeRoleType: inferNarrativeRoleType(view, lightCategoryType),
    spacingRuleMeters,
    mustAttachToRoles: mountPolicyType === 'Ceiling'
      ? ['Ceiling', 'Beam']
      : mountPolicyType === 'Wall'
        ? ['Wall', 'Pillar']
        : mountPolicyType === 'Pole'
          ? ['Ground', 'Floor']
          : ['Ground'],
  };
}

/** @param {object} view */
function buildFoliageProfileBaseline(view) {
  const stratumType = inferStratumType(view);
  return {
    stratumType,
    biomeAffinityTypes: stratumType === 'GroundCover'
      ? ['Temperate', 'IndustrialRuderal']
      : ['Temperate', 'Boreal', 'IndustrialRuderal'],
    substrateRequirements: stratumType === 'GroundCover' ? 'Gravel' : 'Soil',
    gameplayPermeabilityType: view.heightMeters >= 1.8 ? 'HardBlock' : view.heightMeters >= 0.8 ? 'SoftBlock' : 'Passable',
    blocksLineOfSight: view.heightMeters >= 1.8,
    clusteringRule: stratumType === 'Canopy'
      ? 'Cluster 2-5 pieces within 2.0 m and keep 4.0 m clear of walkways.'
      : stratumType === 'GroundCover'
        ? 'Scatter 6-14 pieces within 1.5 m on unwalkable ground only.'
        : 'Cluster 3-7 pieces within 1.2 m along walls and edges.',
    companionFoliageRoles: stratumType === 'Canopy' ? ['GroundCover', 'Shrub'] : ['GroundCover'],
  };
}

/** @param {object} view */
function buildVfxProfileBaseline(view) {
  const role = inferVfxRoleType(view);
  const lifecycle = ['Fire', 'Smoke', 'Steam', 'Ambient'].includes(role) ? 'Looping' : 'OneShot';
  const extent = [0, 1, 2].map((axis) => roundTo(Math.max(view.sizeMeters[axis], 0.2), 3));
  return {
    vfxLifecycleType: lifecycle,
    durationSeconds: lifecycle === 'OneShot' ? 1.5 : 0,
    vfxRoleType: role,
    spatialEnvelopeMeters: extent,
    emissionAxisType: 'Radial',
    requiredHostAffordance: role === 'Sparks' || role === 'Smoke' ? 'MachineExhaust' : 'None',
    pairAudioCueType: role === 'Fire' ? 'LoopFire' : 'None',
    pairLightFlicker: role === 'Fire' || role === 'Sparks',
    perfCostTierType: 'Medium',
    maxConcurrentPerBeat: 2,
  };
}

/** @param {object} view */
function buildDecalProfileBaseline(view) {
  const decalCategoryType = inferDecalCategoryType(view);
  const widthMeters = roundTo(Math.max(view.sizeMeters[0], 0.05), 3);
  const heightMeters = roundTo(Math.max(view.sizeMeters[1], 0.05), 3);
  const targetSurfaceTypes = inferDecalTargetSurfaceTypes(view);
  return {
    decalCategoryType,
    projectionNormalPolicyType: targetSurfaceTypes[0] === 'Floor' ? 'FloorUp' : 'WallNormal',
    readableOrientationRequired: ['Signage', 'SafetyMarking', 'Label', 'GroundMarking', 'Poster'].includes(
      decalCategoryType,
    ),
    recommendedSizeMeters: [widthMeters, heightMeters],
    projectionDepthMeters: roundTo(clamp(Math.min(widthMeters, heightMeters) * 0.25, 0.02, 0.5), 3),
    targetSurfaceTypes,
    narrativeTrigger: 'None',
    sortOrderHint: 0,
    maxOverlapPerSqm: decalCategoryType === 'Stain' ? 4 : 1,
  };
}

/**
 * Normalize whatever co-occurrence shape the caller has into the card's hint shape.
 *
 * @param {Array<object>} hints
 * @param {number} maximumCount
 * @returns {Array<{ assetId: string, assetName: string | null, coCount: number, relationType: string, medianDistanceMeters: number }>}
 */
export function normalizeCoOccurrenceHints(hints, maximumCount = 6) {
  if (!Array.isArray(hints)) {
    throw new TypeError('co-occurrence hints must be an array');
  }
  const normalized = [];
  const seen = new Set();
  for (const hint of hints) {
    if (hint === null || typeof hint !== 'object') {
      continue;
    }
    const assetId = String(hint.assetId ?? hint.neighborAssetId ?? '');
    if (assetId.length === 0 || seen.has(assetId)) {
      continue;
    }
    const coCount = Number(hint.coCount ?? 0);
    const medianDistance = Number(hint.medianDistanceMeters ?? 0);
    seen.add(assetId);
    normalized.push({
      assetId,
      assetName: typeof hint.assetName === 'string'
        ? hint.assetName
        : typeof hint.neighborName === 'string'
          ? hint.neighborName
          : null,
      coCount: Number.isInteger(coCount) && coCount >= 0 ? coCount : Math.round(Math.max(0, coCount)),
      relationType: CO_OCCURRENCE_RELATION_TYPE_VALUES.includes(hint.relationType)
        ? hint.relationType
        : 'Adjacent',
      medianDistanceMeters: roundTo(Number.isFinite(medianDistance) ? Math.max(0, medianDistance) : 0, 3),
    });
  }
  normalized.sort((left, right) => {
    if (left.coCount !== right.coCount) {
      return right.coCount - left.coCount;
    }
    return left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0;
  });
  return normalized.slice(0, maximumCount);
}

// ── VLM merge ───────────────────────────────────────────────────────────────────────────────

/** The profile fields a model may never rewrite: they are measured facts, not opinions. */
const IMMUTABLE_MERGE_KEYS = Object.freeze(['assetId', 'semanticProfileType', '$type', '$version']);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deep-merge `override` over `base`, returning a new value (neither input is mutated).
 *
 * Arrays are replaced wholesale: a model that returns three avoid-mistakes entries means those three,
 * not "append them to the heuristics".
 *
 * @param {unknown} base
 * @param {unknown} override
 * @returns {unknown}
 */
function deepMergeValue(base, override) {
  if (override === undefined || override === null) {
    return base;
  }
  if (isPlainObject(base) && isPlainObject(override)) {
    const output = { ...base };
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) {
        continue;
      }
      output[key] = deepMergeValue(base[key], value);
    }
    return output;
  }
  return override;
}

/**
 * Clamp a merged card back into the physically legal envelope it must never leave.
 *
 * This is the "the model may refine the semantics, never the physics" rule: a returned 30 lm value is
 * raised to the local minimum instead of being accepted, and a sky fixture is forced onto lux.
 *
 * @param {object} card
 * @returns {object}
 */
export function applySemanticPhysicsInvariants(card) {
  const output = JSON.parse(JSON.stringify(card));
  const lightProfile = output.lightProfile;
  if (isPlainObject(lightProfile)) {
    const isSky = SKY_LIGHT_CATEGORY_TYPES.includes(lightProfile.lightCategoryType);
    const envelope = isSky
      ? lightProfile.lightCategoryType === 'MoonLight'
        ? { unitType: 'Lux', ...MOON_LIGHT_LUX }
        : { unitType: 'Lux', ...SUN_LIGHT_LUX }
      : { unitType: 'Lumens', ...LOCAL_LIGHT_LUMENS };
    const recommended = isPlainObject(lightProfile.recommendedIntensity)
      ? lightProfile.recommendedIntensity
      : {};
    const minimum = roundTo(
      Math.max(Number(recommended.min ?? envelope.minimum), envelope.minimum),
      3,
    );
    const maximum = roundTo(
      Math.max(Number(recommended.max ?? envelope.maximum), minimum),
      3,
    );
    const requestedDefault = Number(recommended.default ?? envelope.default);
    lightProfile.recommendedIntensity = {
      unitType: envelope.unitType,
      min: minimum,
      default: roundTo(clamp(Number.isFinite(requestedDefault) ? requestedDefault : envelope.default, minimum, maximum), 3),
      max: maximum,
    };
    lightProfile.castShadowRecommended = true;
  }
  const staticPropProfile = output.staticPropProfile;
  if (isPlainObject(staticPropProfile) && isPlainObject(staticPropProfile.orientation)) {
    const orientation = staticPropProfile.orientation;
    orientation.allowedYawJitterDegrees = roundTo(
      clamp(Number(orientation.allowedYawJitterDegrees ?? 0), 0, YAW_JITTER_LIMIT_DEGREES),
      3,
    );
    orientation.wallClearanceMeters = roundTo(Math.max(0, Number(orientation.wallClearanceMeters ?? 0)), 3);
  }
  return output;
}

/**
 * Merge one multimodal override into a baseline card.
 *
 * @param {object} baselineCard a card produced by `buildBaselineSemanticCard` (or already merged)
 * @param {object} vlmOverride the model's partial card
 * @returns {object} a validated card marked `annotationSourceType: 'MultimodalVlm'`
 */
export function mergeVlmSemanticCard(baselineCard, vlmOverride) {
  validateSemanticCard(baselineCard);
  if (!isPlainObject(vlmOverride)) {
    throw new SemanticCardError('vlmOverride must be an object', { path: 'vlmOverride' });
  }
  const override = { ...vlmOverride };
  for (const key of IMMUTABLE_MERGE_KEYS) {
    delete override[key];
  }
  // The booth sheet is a measured artifact of the render pass, not a model opinion.
  if (override.boothPreviewPath === null || override.boothPreviewPath === undefined) {
    delete override.boothPreviewPath;
  }
  const merged = deepMergeValue(baselineCard, override);
  merged.$type = SEMANTIC_CARD_SCHEMA;
  merged.$version = SEMANTIC_CARD_VERSION;
  merged.assetId = baselineCard.assetId;
  merged.semanticProfileType = baselineCard.semanticProfileType;
  merged.boothPreviewPath = baselineCard.boothPreviewPath;
  merged.annotationSourceType = 'MultimodalVlm';
  // A model must not silently change which profile the physical asset is: that would drop the
  // measured geometry facts the baseline carries for the ORIGINAL profile.
  const profileField = SEMANTIC_PROFILE_FIELD_BY_TYPE[baselineCard.semanticProfileType];
  for (const [profileType, field] of Object.entries(SEMANTIC_PROFILE_FIELD_BY_TYPE)) {
    if (field === profileField) {
      continue;
    }
    if (merged[field] !== undefined) {
      throw new SemanticCardError(
        `vlmOverride may not add ${field} to a ${baselineCard.semanticProfileType} card (profile ${profileType})`,
        { path: `vlmOverride.${field}` },
      );
    }
  }
  const normalized = applySemanticPhysicsInvariants(merged);
  validateSemanticCard(normalized);
  return normalized;
}

// ── the index document ──────────────────────────────────────────────────────────────────────

/** @param {string} rootDirectory */
export function semanticCardsPath(rootDirectory) {
  return join(rootDirectory, 'Catalog', 'semantic_cards.json');
}

/**
 * Build the whole-library semantic card index from a staging or cache root.
 *
 * @param {{
 *   stagingOrCacheDir: string,
 *   coOccurrenceDocument?: object | null,
 *   vlmOverridesById?: Record<string, object> | Map<string, object> | null,
 * }} input
 * @returns {object}
 */
export function buildSemanticCardsIndex(input) {
  const rootDirectory = input.stagingOrCacheDir;
  if (typeof rootDirectory !== 'string' || rootDirectory.length === 0) {
    throw new TypeError('buildSemanticCardsIndex requires stagingOrCacheDir');
  }
  const catalog = readCatalogIndexForSemantics(rootDirectory);
  const coOccurrenceDocument = input.coOccurrenceDocument ?? readJsonIfExists(
    join(rootDirectory, 'Catalog', 'scene_cooccurrence.json'),
  );
  const hintsByAssetId = indexCoOccurrenceHints(coOccurrenceDocument);
  const overrides = input.vlmOverridesById ?? null;
  const overrideCount = overrides === null
    ? 0
    : overrides instanceof Map
      ? overrides.size
      : Object.keys(overrides).length;

  const cards = [];
  const profileTypeCounts = {};
  const unknownOverrideIds = [];
  const appliedOverrideIds = new Set();
  for (const asset of catalog.assets ?? []) {
    const assetId = String(asset.assetId ?? '');
    if (assetId.length === 0) {
      continue;
    }
    const baseline = buildBaselineSemanticCard({
      catalogAsset: asset,
      coOccurrenceHints: hintsByAssetId.get(assetId) ?? [],
    });
    const override = readOverrideForAsset(overrides, assetId);
    let card = baseline;
    if (override !== null) {
      card = mergeVlmSemanticCard(baseline, override);
      appliedOverrideIds.add(assetId);
    }
    profileTypeCounts[card.semanticProfileType] = (profileTypeCounts[card.semanticProfileType] ?? 0) + 1;
    cards.push(card);
  }
  if (overrides !== null) {
    const candidateIds = overrides instanceof Map ? [...overrides.keys()] : Object.keys(overrides);
    for (const candidateId of candidateIds) {
      if (!appliedOverrideIds.has(candidateId) && !cards.some((card) => card.assetId === candidateId)) {
        unknownOverrideIds.push(candidateId);
      }
    }
  }
  cards.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));
  const document = {
    $type: SEMANTIC_CARDS_INDEX_TYPE,
    $version: SEMANTIC_CARDS_INDEX_VERSION,
    schema: SEMANTIC_CARD_SCHEMA,
    generatedBy: 'maho-asset-library',
    sourceCatalogAssetCount: Array.isArray(catalog.assets) ? catalog.assets.length : 0,
    cardCount: cards.length,
    vlmCardCount: cards.filter((card) => card.annotationSourceType === 'MultimodalVlm').length,
    heuristicCardCount: cards.filter((card) => card.annotationSourceType === 'Heuristic').length,
    overrideCount,
    appliedOverrideCount: appliedOverrideIds.size,
    unknownOverrideAssetIds: sortStrings(unknownOverrideIds),
    coOccurrenceAssetCount: hintsByAssetId.size,
    profileTypeCounts: sortCounts(profileTypeCounts),
    profileTypeValues: [...SEMANTIC_PROFILE_TYPES],
    fieldContract: {
      commonHeader: [
        'assetId',
        'semanticProfileType',
        'usageSummary',
        'moodAndStyleTags',
        'sceneContextTypes',
        'placementAdvice',
        'avoidMistakes',
        'coOccurrenceHints',
        'annotationSourceType',
        'boothPreviewPath',
      ],
      profileFieldByType: { ...SEMANTIC_PROFILE_FIELD_BY_TYPE },
    },
    cards,
  };
  return document;
}

/** Native join, kept local so the POSIX helper stays untouched. */
/** @param {object} counts */
function sortCounts(counts) {
  const output = {};
  for (const key of sortStrings(Object.keys(counts))) {
    if (counts[key] > 0) {
      output[key] = counts[key];
    }
  }
  return output;
}

/**
 * @param {object | null | undefined} overrides
 * @param {string} assetId
 * @returns {object | null}
 */
function readOverrideForAsset(overrides, assetId) {
  if (overrides === null || overrides === undefined) {
    return null;
  }
  const candidate = overrides instanceof Map ? overrides.get(assetId) : overrides[assetId];
  return isPlainObject(candidate) ? candidate : null;
}

/**
 * Turn a scene co-occurrence document into per-asset hint lists.
 *
 * @param {object | null | undefined} document
 * @returns {Map<string, object[]>}
 */
export function indexCoOccurrenceHints(document) {
  const byAssetId = new Map();
  if (document === null || document === undefined || typeof document !== 'object') {
    return byAssetId;
  }
  for (const entry of document.assetCoOccurrence ?? []) {
    const assetId = String(entry?.assetId ?? '');
    if (assetId.length === 0) {
      continue;
    }
    const neighbors = Array.isArray(entry.neighbors) ? entry.neighbors : [];
    byAssetId.set(
      assetId,
      neighbors.map((neighbor) => ({
        assetId: String(neighbor.neighborAssetId ?? ''),
        assetName: typeof neighbor.neighborName === 'string' ? neighbor.neighborName : null,
        coCount: Number(neighbor.coCount ?? 0),
        relationType: 'Adjacent',
        medianDistanceMeters: Number(neighbor.medianDistanceMeters ?? 0),
      })),
    );
  }
  return byAssetId;
}

/**
 * Write `Catalog/semantic_cards.json` (canonical JSON, no machine path).
 *
 * @param {string} rootDirectory
 * @param {object} document
 * @returns {{ semanticCardsRelativePath: string, cardCount: number }}
 */
export function writeSemanticCardsIndex(rootDirectory, document) {
  if (typeof rootDirectory !== 'string' || rootDirectory.length === 0) {
    throw new TypeError('writeSemanticCardsIndex requires a root directory');
  }
  if (!isPlainObject(document) || !Array.isArray(document.cards)) {
    throw new TypeError('writeSemanticCardsIndex requires a document with a cards array');
  }
  for (const card of document.cards) {
    validateSemanticCard(card);
  }
  const serialized = canonicalJsonFile(document);
  assertNoMachinePath(serialized, 'Catalog/semantic_cards.json');
  const absolutePath = semanticCardsPath(rootDirectory);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, serialized, 'utf8');
  return {
    semanticCardsRelativePath: joinPosix('Catalog', 'semantic_cards.json'),
    cardCount: document.cards.length,
  };
}

/**
 * Read and re-validate `Catalog/semantic_cards.json` from a staging or cache root.
 *
 * @param {string} rootDirectory
 * @returns {object | null}
 */
export function readSemanticCardsIndex(rootDirectory) {
  const document = readJsonIfExists(semanticCardsPath(rootDirectory));
  if (document === null) {
    return null;
  }
  if (!Array.isArray(document.cards)) {
    throw new SemanticCardError('Catalog/semantic_cards.json has no cards array', {
      path: 'Catalog/semantic_cards.json',
    });
  }
  for (const card of document.cards) {
    validateSemanticCard(card);
  }
  return document;
}