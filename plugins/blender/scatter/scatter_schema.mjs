// C26 — the generic instance-scatter specification.
//
// The specification describes *placement constraints*, never a biome, a style or
// a production scene. A region names support surfaces, exclusion volumes, a
// candidate rule, density targets, a slope limit, a footprint clearance and the
// ranges of the per-instance attributes; an approved asset names the bytes it is
// allowed to reference and the footprint radius those bytes occupy. Nothing here
// knows whether an instance is a plant, a rock or a prop, which is what lets the
// same rule drive any category without a hidden aesthetic guess.
//
// Two properties are deliberately structural rather than advisory:
//
//   1. An asset reference that is missing, unreadable, not approved, not `Ready`
//      or not licence-declared is rejected before any process starts. There is
//      no fallback asset and no substitution path in this module or below it.
//   2. Every candidate identity is derived from a stable slot inside a stable
//      region — never from traversal order, a display name or a world position —
//      so editing one region's support surface cannot shift another region's
//      random streams.

import { DIGEST_REGEX, canonicalDigest } from '../../../sdk/index.mjs';
import {
  RANDOM_ALGO_VERSION,
  RandomError,
  assertStableId,
} from '../../../sdk/random/index.mjs';

export const SCATTER_SPEC_VERSION = '1.0.0';
export const SCATTER_SCHEMA_ID = 'studio.scatter.spec/1';
export const SCATTER_ENVIRONMENT_SCHEMA_ID = 'studio.scatter.environment/1';
export const SCATTER_ALGO_VERSION = RANDOM_ALGO_VERSION;
export const SUPPORTED_SCATTER_ALGO_VERSIONS = Object.freeze([RANDOM_ALGO_VERSION]);

// World convention: Z is up and -Y is forward, the same convention the native
// Blender session plugin declares. A region area, a candidate position and an
// exclusion footprint therefore live in the XY plane and a support probe is a
// downward ray along -Z.
export const SCATTER_UP_AXIS = 'Z';
export const SCATTER_FORWARD_AXIS = '-Y';

// The four rejection categories the spatial kernels report. Every rejection an
// execution records is exactly one of these; a finer cause lives in
// `detailType`, never in a fifth top-level category.
export const REJECTION_CODES = Object.freeze({
  noSupport: 'NoSupport',
  slopeExceeded: 'SlopeExceeded',
  exclusionVolumeHit: 'ExclusionVolumeHit',
  spacingOrOverlapConflict: 'SpacingOrOverlapConflict',
});
export const REJECTION_CODE_LIST = Object.freeze([
  REJECTION_CODES.noSupport,
  REJECTION_CODES.slopeExceeded,
  REJECTION_CODES.exclusionVolumeHit,
  REJECTION_CODES.spacingOrOverlapConflict,
]);

// Rejection details inside the four categories. `NoSupport` covers every way a
// footprint can miss or lose contact with the support surface; the sub-cause is
// reported so a caller can tell "no surface" from "footprint straddles a cliff".
export const REJECTION_DETAIL_TYPES = Object.freeze([
  'NoSurfaceUnderFootprint',
  'FootprintSampleMissed',
  'SupportSpreadExceeded',
  'NormalSlopeExceeded',
  'InsideExclusionVolume',
  'FootprintIntersectsExclusion',
  'CandidateThinning',
  'PlacedInstanceConflict',
]);

export const CANDIDATE_RULE_TYPES = Object.freeze(['Grid', 'PoissonDisk']);
export const EXCLUSION_VOLUME_TYPES = Object.freeze([
  'AxisAlignedBox',
  'Cylinder',
  'Sphere',
  'SceneMesh',
]);
export const GEOMETRY_TYPES = Object.freeze(['Prototype', 'BlendFile']);
export const PROTOTYPE_TYPES = Object.freeze(['Cube', 'Cylinder', 'Cone', 'Icosphere']);
export const ASSET_USABILITY_TYPES = Object.freeze(['Ready', 'Unavailable']);
export const ASSET_LICENSE_STATUS_TYPES = Object.freeze(['Declared', 'Unknown', 'Conflicting']);

// One independent attribute stream per instance attribute. Each id is derived
// through its own C19 identity, so a change to one attribute's range can never
// move another attribute's values.
export const SCATTER_ATTRIBUTE_IDS = Object.freeze({
  posU: 'scatter.pos.u',
  posV: 'scatter.pos.v',
  yawDeg: 'scatter.yaw',
  pitchDeg: 'scatter.pitch',
  rollDeg: 'scatter.roll',
  scale: 'scatter.scale',
  assetChoice: 'scatter.asset',
});
export const SCATTER_ATTRIBUTE_LIST = Object.freeze(Object.values(SCATTER_ATTRIBUTE_IDS));

export const FOOTPRINT_SAMPLE_MIN = 4;
export const FOOTPRINT_SAMPLE_MAX = 64;
export const MAX_CANDIDATES_PER_REGION = 1000000;

export class ScatterValidationError extends Error {
  constructor(code, message, path = null, details = undefined) {
    super(message);
    this.name = 'ScatterValidationError';
    this.code = code;
    this.path = path;
    if (details !== undefined) this.details = details;
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

function fail(code, message, path = null, details = undefined) {
  throw new ScatterValidationError(code, message, path, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value, path) {
  if (!isPlainObject(value)) fail('scatter.spec-shape', `${path} must be a plain object`, path);
  return value;
}

function requireKeys(object, allowed, required, path) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail('scatter.unknown-field', `${path}.${key} is not part of a scatter specification`, `${path}.${key}`);
    }
  }
  for (const key of required) {
    if (!hasOwn.call(object, key)) fail('scatter.missing-field', `${path}.${key} is required`, `${path}.${key}`);
  }
}

function requireText(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    fail('scatter.field-type', `${path} must be a non-empty string`, path);
  }
  if (value.trim() !== value) fail('scatter.field-type', `${path} must not start or end with whitespace`, path);
  return value;
}

function requireFiniteNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('scatter.field-type', `${path} must be a finite number`, path);
  }
  return value === 0 ? 0 : value;
}

function requirePositiveNumber(value, path) {
  const number = requireFiniteNumber(value, path);
  if (!(number > 0)) fail('scatter.field-range', `${path} must be greater than zero`, path);
  return number;
}

function requireInteger(value, path, minimum, maximum) {
  if (!Number.isSafeInteger(value)) fail('scatter.field-type', `${path} must be a safe integer`, path);
  if (value < minimum || value > maximum) {
    fail('scatter.field-range', `${path} must be within [${minimum}, ${maximum}]`, path);
  }
  return value;
}

function requireStableId(value, path) {
  try {
    return assertStableId(requireText(value, path), path);
  } catch (error) {
    if (error instanceof RandomError) fail('scatter.stable-id', error.message, path);
    throw error;
  }
}

function requireVector3(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    fail('scatter.field-type', `${path} must be a three element array`, path);
  }
  return value.map((component, index) => requireFiniteNumber(component, `${path}[${index}]`));
}

function requireVector2(value, path) {
  if (!Array.isArray(value) || value.length !== 2) {
    fail('scatter.field-type', `${path} must be a two element array`, path);
  }
  return value.map((component, index) => requireFiniteNumber(component, `${path}[${index}]`));
}

function requireRange(value, path, minimum, maximum) {
  requireObject(value, path);
  requireKeys(value, ['min', 'max'], ['min', 'max'], path);
  const min = requireFiniteNumber(value.min, `${path}.min`);
  const max = requireFiniteNumber(value.max, `${path}.max`);
  if (!(max >= min)) fail('scatter.field-range', `${path}.max must not be below ${path}.min`, path);
  if (min < minimum - 1e-12 || max > maximum + 1e-12) {
    fail('scatter.field-range', `${path} must lie within [${minimum}, ${maximum}]`, path);
  }
  return Object.freeze({ min, max });
}

// ---------------------------------------------------------------------------------------------
// Approved assets
// ---------------------------------------------------------------------------------------------

function normalizePrototypeGeometry(geometry, path) {
  requireKeys(
    geometry,
    ['geometryType', 'prototypeType', 'prototypeParameters', 'sourceBlendPath', 'objectName', 'prototypeHeight'],
    ['geometryType'],
    path,
  );
  if (!GEOMETRY_TYPES.includes(geometry.geometryType)) {
    fail('scatter.geometry-type', `${path}.geometryType must be one of ${GEOMETRY_TYPES.join(', ')}`, path);
  }
  if (geometry.geometryType === 'Prototype') {
    requireKeys(
      geometry,
      ['geometryType', 'prototypeType', 'prototypeParameters'],
      ['geometryType', 'prototypeType', 'prototypeParameters'],
      path,
    );
    if (!PROTOTYPE_TYPES.includes(geometry.prototypeType)) {
      fail('scatter.geometry-type', `${path}.prototypeType must be one of ${PROTOTYPE_TYPES.join(', ')}`, path);
    }
    const parameters = requireObject(geometry.prototypeParameters, `${path}.prototypeParameters`);
    const normalized = normalizePrototypeParameters(geometry.prototypeType, parameters, `${path}.prototypeParameters`);
    return Object.freeze({
      geometryType: 'Prototype',
      prototypeType: geometry.prototypeType,
      prototypeParameters: normalized,
      prototypeHeight: prototypeHeightOfParameters(geometry.prototypeType, normalized),
    });
  }
  requireKeys(
    geometry,
    ['geometryType', 'sourceBlendPath', 'objectName', 'prototypeHeight'],
    ['geometryType', 'sourceBlendPath', 'objectName', 'prototypeHeight'],
    path,
  );
  const sourceBlendPath = requireText(geometry.sourceBlendPath, `${path}.sourceBlendPath`);
  if (!sourceBlendPath.toLowerCase().endsWith('.blend')) {
    fail('scatter.geometry-type', `${path}.sourceBlendPath must name a Blender project`, path);
  }
  return Object.freeze({
    geometryType: 'BlendFile',
    sourceBlendPath,
    objectName: requireText(geometry.objectName, `${path}.objectName`),
    prototypeHeight: requirePositiveNumber(geometry.prototypeHeight, `${path}.prototypeHeight`),
  });
}

function normalizePrototypeParameters(prototypeType, parameters, path) {
  if (prototypeType === 'Cube') {
    requireKeys(parameters, ['size'], ['size'], path);
    return Object.freeze({ size: requirePositiveNumber(parameters.size, `${path}.size`) });
  }
  if (prototypeType === 'Cylinder') {
    requireKeys(parameters, ['radius', 'depth', 'vertices'], ['radius', 'depth', 'vertices'], path);
    return Object.freeze({
      radius: requirePositiveNumber(parameters.radius, `${path}.radius`),
      depth: requirePositiveNumber(parameters.depth, `${path}.depth`),
      vertices: requireInteger(parameters.vertices, `${path}.vertices`, 3, 256),
    });
  }
  if (prototypeType === 'Cone') {
    requireKeys(parameters, ['radius', 'depth', 'vertices'], ['radius', 'depth', 'vertices'], path);
    return Object.freeze({
      radius: requirePositiveNumber(parameters.radius, `${path}.radius`),
      depth: requirePositiveNumber(parameters.depth, `${path}.depth`),
      vertices: requireInteger(parameters.vertices, `${path}.vertices`, 3, 256),
    });
  }
  requireKeys(parameters, ['radius', 'subdivisions'], ['radius', 'subdivisions'], path);
  return Object.freeze({
    radius: requirePositiveNumber(parameters.radius, `${path}.radius`),
    subdivisions: requireInteger(parameters.subdivisions, `${path}.subdivisions`, 1, 6),
  });
}

// The height of a prototype, in metres, measured from its own base. A prototype
// mesh is rebased so its lowest vertex sits at z = 0; the executor verifies that
// a Blender-library prototype really has the height declared here.
export function prototypeHeightOfParameters(prototypeType, parameters) {
  if (prototypeType === 'Cube') return parameters.size;
  if (prototypeType === 'Cylinder' || prototypeType === 'Cone') return parameters.depth;
  if (prototypeType === 'Icosphere') return parameters.radius * 2;
  fail('scatter.geometry-type', `unknown prototype type ${String(prototypeType)}`);
}

export function assetPrototypeHeight(asset) {
  return asset.geometry.prototypeHeight;
}

function normalizeApprovedAsset(asset, index) {
  const path = `spec.approvedAssets[${index}]`;
  requireObject(asset, path);
  requireKeys(
    asset,
    [
      'assetId',
      'contentDigest',
      'usabilityType',
      'licenseStatusType',
      'footprintRadius',
      'geometry',
      'sourceLabel',
    ],
    [],
    path,
  );
  // A reference that was never approved, or whose approval no longer holds, is
  // refused here. Substituting a different model is not a recovery path, so every
  // one of these answers is `UnapprovedOrMissingAsset` with the concrete reason.
  if (!hasOwn.call(asset, 'assetId') || typeof asset.assetId !== 'string' || asset.assetId.length === 0) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path} carries no asset identity; an asset reference without its catalog identity cannot be approved`,
      path,
      { reasonType: 'AssetIdMissing' },
    );
  }
  if (!hasOwn.call(asset, 'contentDigest') || typeof asset.contentDigest !== 'string' || asset.contentDigest.length === 0) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path} carries no content digest; an asset reference without its bytes cannot be approved`,
      path,
      { reasonType: 'ContentDigestMissing' },
    );
  }
  if (!hasOwn.call(asset, 'usabilityType')) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path} does not state its usability; an entry whose usability is unknown is not approved`,
      path,
      { reasonType: 'UsabilityMissing' },
    );
  }
  if (!hasOwn.call(asset, 'licenseStatusType')) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path} does not state its licence status; an entry without a licence record may not be placed`,
      path,
      { reasonType: 'LicenseMissing' },
    );
  }
  if (!hasOwn.call(asset, 'geometry')) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path} carries no geometry descriptor; a missing model is never substituted`,
      path,
      { reasonType: 'GeometryMissing' },
    );
  }
  const assetId = requireText(asset.assetId, `${path}.assetId`);
  const contentDigest = requireText(asset.contentDigest, `${path}.contentDigest`);
  if (!/^asset:sha256:[0-9a-f]{64}$/.test(assetId)) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path}.assetId ${JSON.stringify(assetId)} is not a catalogued asset identity; a scatter may only reference an approved catalog entry`,
      path,
      { reasonType: 'AssetIdMissing' },
    );
  }
  if (!DIGEST_REGEX.test(contentDigest)) {
    fail(
      'UnapprovedOrMissingAsset',
      `${path}.contentDigest is not a content digest; an asset reference without its bytes cannot be approved`,
      path,
      { reasonType: 'ContentDigestMissing' },
    );
  }
  if (asset.usabilityType !== 'Ready') {
    fail(
      'UnapprovedOrMissingAsset',
      `${path}.usabilityType is ${JSON.stringify(asset.usabilityType)}; only a Ready asset may be scattered and no other model is substituted`,
      path,
      { reasonType: 'AssetNotReady' },
    );
  }
  if (asset.licenseStatusType !== 'Declared') {
    fail(
      'UnapprovedOrMissingAsset',
      `${path}.licenseStatusType is ${JSON.stringify(asset.licenseStatusType)}; an asset without a declared licence may not be placed`,
      path,
      { reasonType: 'LicenseNotDeclared' },
    );
  }
  const footprintRadius = requirePositiveNumber(asset.footprintRadius, `${path}.footprintRadius`);
  const geometry = normalizePrototypeGeometry(requireObject(asset.geometry, `${path}.geometry`), `${path}.geometry`);
  return Object.freeze({
    assetId,
    contentDigest,
    usabilityType: 'Ready',
    licenseStatusType: 'Declared',
    footprintRadius,
    prototypeHeight: geometry.prototypeHeight,
    geometry,
    sourceLabel: asset.sourceLabel === undefined ? null : requireText(asset.sourceLabel, `${path}.sourceLabel`),
  });
}

// ---------------------------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------------------------

function normalizeExclusionVolume(volume, index, path) {
  const where = `${path}[${index}]`;
  requireObject(volume, where);
  if (!EXCLUSION_VOLUME_TYPES.includes(volume.exclusionType)) {
    fail('scatter.exclusion-type', `${where}.exclusionType must be one of ${EXCLUSION_VOLUME_TYPES.join(', ')}`, where);
  }
  if (volume.exclusionType === 'AxisAlignedBox') {
    requireKeys(volume, ['exclusionType', 'min', 'max'], ['exclusionType', 'min', 'max'], where);
    const min = requireVector3(volume.min, `${where}.min`);
    const max = requireVector3(volume.max, `${where}.max`);
    for (let axis = 0; axis < 3; axis += 1) {
      if (!(max[axis] >= min[axis])) {
        fail('scatter.field-range', `${where}.max[${axis}] must not be below min[${axis}]`, where);
      }
    }
    return Object.freeze({ exclusionType: 'AxisAlignedBox', min: Object.freeze(min), max: Object.freeze(max) });
  }
  if (volume.exclusionType === 'Cylinder') {
    requireKeys(volume, ['exclusionType', 'base', 'radius', 'height'], ['exclusionType', 'base', 'radius', 'height'], where);
    return Object.freeze({
      exclusionType: 'Cylinder',
      base: Object.freeze(requireVector3(volume.base, `${where}.base`)),
      radius: requirePositiveNumber(volume.radius, `${where}.radius`),
      height: requirePositiveNumber(volume.height, `${where}.height`),
    });
  }
  if (volume.exclusionType === 'Sphere') {
    requireKeys(volume, ['exclusionType', 'center', 'radius'], ['exclusionType', 'center', 'radius'], where);
    return Object.freeze({
      exclusionType: 'Sphere',
      center: Object.freeze(requireVector3(volume.center, `${where}.center`)),
      radius: requirePositiveNumber(volume.radius, `${where}.radius`),
    });
  }
  requireKeys(volume, ['exclusionType', 'objectName'], ['exclusionType', 'objectName'], where);
  return Object.freeze({
    exclusionType: 'SceneMesh',
    objectName: requireText(volume.objectName, `${where}.objectName`),
  });
}

function normalizeCandidateRule(rule, path) {
  requireObject(rule, path);
  requireKeys(rule, ['ruleType', 'cellCount', 'jitterFraction'], ['ruleType', 'cellCount', 'jitterFraction'], path);
  if (!CANDIDATE_RULE_TYPES.includes(rule.ruleType)) {
    fail('scatter.candidate-rule', `${path}.ruleType must be one of ${CANDIDATE_RULE_TYPES.join(', ')}`, path);
  }
  const cellCount = requireVector2(rule.cellCount, `${path}.cellCount`).map((value, index) => {
    if (!Number.isSafeInteger(value)) {
      fail('scatter.field-type', `${path}.cellCount[${index}] must be a safe integer`, path);
    }
    if (value < 1 || value * 1 > MAX_CANDIDATES_PER_REGION) {
      fail('scatter.field-range', `${path}.cellCount[${index}] must be within [1, ${MAX_CANDIDATES_PER_REGION}]`, path);
    }
    return value;
  });
  const total = cellCount[0] * cellCount[1];
  if (total > MAX_CANDIDATES_PER_REGION) {
    fail('scatter.field-range', `${path}.cellCount resolves to ${total} candidates, above ${MAX_CANDIDATES_PER_REGION}`, path);
  }
  const jitterFraction = requireFiniteNumber(rule.jitterFraction, `${path}.jitterFraction`);
  if (jitterFraction < 0 || jitterFraction > 1) {
    fail('scatter.field-range', `${path}.jitterFraction must lie within [0, 1]`, path);
  }
  return Object.freeze({ ruleType: rule.ruleType, cellCount: Object.freeze(cellCount), jitterFraction });
}

function normalizeDensity(density, path) {
  requireObject(density, path);
  requireKeys(density, ['minimumCount', 'targetCount', 'minimumDensity', 'maximumCount', 'maximumDensity'], [], path);
  const normalized = {};
  if (density.minimumCount !== undefined) {
    normalized.minimumCount = requireInteger(density.minimumCount, `${path}.minimumCount`, 0, MAX_CANDIDATES_PER_REGION);
  }
  if (density.targetCount !== undefined) {
    normalized.targetCount = requireInteger(density.targetCount, `${path}.targetCount`, 0, MAX_CANDIDATES_PER_REGION);
  }
  if (density.minimumDensity !== undefined) {
    normalized.minimumDensity = requirePositiveNumber(density.minimumDensity, `${path}.minimumDensity`);
  }
  if (density.maximumCount !== undefined) {
    normalized.maximumCount = requireInteger(density.maximumCount, `${path}.maximumCount`, 0, MAX_CANDIDATES_PER_REGION);
  }
  if (density.maximumDensity !== undefined) {
    normalized.maximumDensity = requirePositiveNumber(density.maximumDensity, `${path}.maximumDensity`);
  }
  if (Object.keys(normalized).length === 0) {
    fail(
      'scatter.density',
      `${path} must declare at least one of minimumCount, targetCount, minimumDensity, maximumCount or maximumDensity; an unstated density cannot be reported as met`,
      path,
    );
  }
  const lowerBound = Math.max(normalized.minimumCount ?? 0, normalized.targetCount ?? 0);
  if (normalized.maximumCount !== undefined && lowerBound > normalized.maximumCount) {
    fail(
      'scatter.density',
      `${path}.maximumCount ${normalized.maximumCount} is below the declared minimum/target ${lowerBound}; the target could never be met by construction`,
      path,
    );
  }
  return Object.freeze(normalized);
}

function normalizeAttributeRanges(ranges, path, approvedAssetIds) {
  requireObject(ranges, path);
  requireKeys(
    ranges,
    ['yawDeg', 'pitchDeg', 'rollDeg', 'scale', 'assetWeights'],
    ['yawDeg', 'pitchDeg', 'rollDeg', 'scale', 'assetWeights'],
    path,
  );
  const assetWeights = ranges.assetWeights;
  if (!Array.isArray(assetWeights) || assetWeights.length === 0) {
    fail('scatter.asset-weights', `${path}.assetWeights must be a non-empty array`, `${path}.assetWeights`);
  }
  const seen = new Set();
  const weights = assetWeights.map((entry, index) => {
    const where = `${path}.assetWeights[${index}]`;
    requireObject(entry, where);
    requireKeys(entry, ['assetId', 'weight'], ['assetId', 'weight'], where);
    const assetId = requireText(entry.assetId, `${where}.assetId`);
    if (!approvedAssetIds.has(assetId)) {
      fail(
        'UnapprovedOrMissingAsset',
        `${where}.assetId ${JSON.stringify(assetId)} is not in spec.approvedAssets; a region may not weight an asset that was never approved`,
        where,
        { reasonType: 'AssetNotApproved' },
      );
    }
    if (seen.has(assetId)) fail('scatter.asset-weights', `${where}.assetId appears twice`, where);
    seen.add(assetId);
    return Object.freeze({ assetId, weight: requirePositiveNumber(entry.weight, `${where}.weight`) });
  });
  weights.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));
  return Object.freeze({
    yawDeg: requireRange(ranges.yawDeg, `${path}.yawDeg`, -360, 360),
    pitchDeg: requireRange(ranges.pitchDeg, `${path}.pitchDeg`, -90, 90),
    rollDeg: requireRange(ranges.rollDeg, `${path}.rollDeg`, -90, 90),
    scale: requireRange(ranges.scale, `${path}.scale`, 1e-6, 1e6),
    assetWeights: Object.freeze(weights),
  });
}

function normalizeRegion(region, index, approvedAssetIds, environmentSurfaceNames) {
  const path = `spec.regions[${index}]`;
  requireObject(region, path);
  requireKeys(
    region,
    [
      'regionId',
      'targetSurfaces',
      'exclusionVolumes',
      'candidateRule',
      'density',
      'maxSlopeDeg',
      'minSpacing',
      'supportTolerance',
      'supportProbe',
      'footprintSampleCount',
      'area',
      'attributeRanges',
    ],
    [
      'regionId',
      'targetSurfaces',
      'exclusionVolumes',
      'candidateRule',
      'density',
      'maxSlopeDeg',
      'minSpacing',
      'supportTolerance',
      'supportProbe',
      'footprintSampleCount',
      'area',
      'attributeRanges',
    ],
    path,
  );
  const regionId = requireStableId(region.regionId, `${path}.regionId`);
  if (!Array.isArray(region.targetSurfaces) || region.targetSurfaces.length === 0) {
    fail('scatter.target-surfaces', `${path}.targetSurfaces must name at least one support object`, `${path}.targetSurfaces`);
  }
  const targetSurfaces = [...new Set(region.targetSurfaces.map((name, position) => {
    const text = requireText(name, `${path}.targetSurfaces[${position}]`);
    if (!environmentSurfaceNames.has(text)) {
      fail(
        'TargetSurfaceMissing',
        `${path}.targetSurfaces names ${JSON.stringify(text)}, which the scene environment does not provide; a missing support surface is never substituted`,
        `${path}.targetSurfaces[${position}]`,
      );
    }
    return text;
  }))].sort();

  const exclusionVolumes = Array.isArray(region.exclusionVolumes)
    ? region.exclusionVolumes.map((volume, position) => normalizeExclusionVolume(volume, position, `${path}.exclusionVolumes`))
    : fail('scatter.exclusion-type', `${path}.exclusionVolumes must be an array`, `${path}.exclusionVolumes`);
  // Canonical order keeps the digest independent of how the caller listed the
  // volumes while every volume keeps its declared geometry.
  const sortedVolumes = [...exclusionVolumes].sort((left, right) => {
    const leftDigest = canonicalDigest(left);
    const rightDigest = canonicalDigest(right);
    return leftDigest < rightDigest ? -1 : leftDigest > rightDigest ? 1 : 0;
  });

  const area = requireObject(region.area, `${path}.area`);
  requireKeys(area, ['origin', 'size'], ['origin', 'size'], `${path}.area`);
  const origin = requireVector2(area.origin, `${path}.area.origin`);
  const size = requireVector2(area.size, `${path}.area.size`);
  if (!(size[0] > 0) || !(size[1] > 0)) {
    fail('scatter.field-range', `${path}.area.size must be positive on both axes`, `${path}.area.size`);
  }

  const probe = requireObject(region.supportProbe, `${path}.supportProbe`);
  requireKeys(probe, ['startZ', 'maxDistance'], ['startZ', 'maxDistance'], `${path}.supportProbe`);
  const startZ = requireFiniteNumber(probe.startZ, `${path}.supportProbe.startZ`);
  const maxDistance = requirePositiveNumber(probe.maxDistance, `${path}.supportProbe.maxDistance`);

  const maxSlopeDeg = requireFiniteNumber(region.maxSlopeDeg, `${path}.maxSlopeDeg`);
  if (maxSlopeDeg < 0 || maxSlopeDeg > 90) {
    fail('scatter.field-range', `${path}.maxSlopeDeg must lie within [0, 90]`, `${path}.maxSlopeDeg`);
  }

  const candidateRule = normalizeCandidateRule(region.candidateRule, `${path}.candidateRule`);
  const candidateCount = candidateRule.cellCount[0] * candidateRule.cellCount[1];

  return Object.freeze({
    regionId,
    targetSurfaces: Object.freeze(targetSurfaces),
    exclusionVolumes: Object.freeze(sortedVolumes),
    candidateRule,
    candidateCount,
    density: normalizeDensity(region.density, `${path}.density`),
    maxSlopeDeg,
    minSpacing: requirePositiveNumber(region.minSpacing, `${path}.minSpacing`),
    supportTolerance: requirePositiveNumber(region.supportTolerance, `${path}.supportTolerance`),
    supportProbe: Object.freeze({ startZ, maxDistance }),
    footprintSampleCount: requireInteger(region.footprintSampleCount, `${path}.footprintSampleCount`, FOOTPRINT_SAMPLE_MIN, FOOTPRINT_SAMPLE_MAX),
    area: Object.freeze({ origin: Object.freeze(origin), size: Object.freeze(size) }),
    attributeRanges: normalizeAttributeRanges(region.attributeRanges, `${path}.attributeRanges`, approvedAssetIds),
  });
}

function normalizeEnvironmentSurface(surface, index, path, roleType) {
  const where = `${path}[${index}]`;
  requireObject(surface, where);
  requireKeys(surface, ['objectName', 'vertices', 'faces'], ['objectName', 'vertices', 'faces'], where);
  const objectName = requireText(surface.objectName, `${where}.objectName`);
  if (!Array.isArray(surface.vertices) || surface.vertices.length < 3) {
    fail('scatter.mesh-shape', `${where}.vertices must contain at least three vertices`, `${where}.vertices`);
  }
  const vertices = surface.vertices.map((vertex, position) => requireVector3(vertex, `${where}.vertices[${position}]`));
  if (!Array.isArray(surface.faces) || surface.faces.length === 0) {
    fail('scatter.mesh-shape', `${where}.faces must contain at least one face`, `${where}.faces`);
  }
  const faces = surface.faces.map((face, position) => {
    const facePath = `${where}.faces[${position}]`;
    if (!Array.isArray(face) || (face.length !== 3 && face.length !== 4)) {
      fail('scatter.mesh-shape', `${facePath} must be a triangle or a quad`, facePath);
    }
    return Object.freeze(face.map((vertexIndex, corner) => {
      if (!Number.isSafeInteger(vertexIndex)) {
        fail('scatter.mesh-shape', `${facePath}[${corner}] must be a vertex index`, facePath);
      }
      if (vertexIndex < 0 || vertexIndex >= vertices.length) {
        fail('scatter.mesh-shape', `${facePath}[${corner}] points outside the vertex array`, facePath);
      }
      return vertexIndex;
    }));
  });
  return Object.freeze({
    objectName,
    roleType,
    vertices: Object.freeze(vertices.map((vertex) => Object.freeze(vertex))),
    faces: Object.freeze(faces),
  });
}

/**
 * Validate and normalize a scene environment: the support surfaces and exclusion
 * meshes the spatial kernel is allowed to query.
 *
 * The environment is plain triangle data on purpose. A CPU evaluation and a
 * Blender BVH query therefore consume the same geometry, and no plugin has to
 * learn a project's asset format to test a placement.
 */
export function validateSceneEnvironment(environment) {
  requireObject(environment, 'environment');
  requireKeys(environment, ['surfaces', 'exclusionMeshes'], ['surfaces'], 'environment');
  const surfaces = Array.isArray(environment.surfaces)
    ? environment.surfaces.map((surface, index) => normalizeEnvironmentSurface(surface, index, 'environment.surfaces', 'Support'))
    : fail('scatter.mesh-shape', 'environment.surfaces must be an array', 'environment.surfaces');
  const exclusionMeshes = environment.exclusionMeshes === undefined
    ? []
    : environment.exclusionMeshes.map((surface, index) => normalizeEnvironmentSurface(surface, index, 'environment.exclusionMeshes', 'Exclusion'));
  const names = new Set();
  for (const surface of [...surfaces, ...exclusionMeshes]) {
    if (names.has(surface.objectName)) {
      fail('scatter.mesh-duplicate', `environment declares ${JSON.stringify(surface.objectName)} twice`, 'environment');
    }
    names.add(surface.objectName);
  }
  if (surfaces.length === 0) {
    fail('scatter.mesh-shape', 'environment.surfaces must not be empty', 'environment.surfaces');
  }
  return Object.freeze({
    schemaId: SCATTER_ENVIRONMENT_SCHEMA_ID,
    surfaces: Object.freeze(surfaces),
    exclusionMeshes: Object.freeze(exclusionMeshes),
    surfaceNames: Object.freeze([...names].sort()),
  });
}

/**
 * Validate a scatter specification against a scene environment.
 *
 * Returns a frozen, canonically ordered document. Every later stage (planner,
 * CPU kernel, Blender request) consumes only this normalized form, so the
 * identity of a candidate and the digest of the spec cannot depend on the order
 * in which a caller happened to write arrays.
 */
export function validateScatterSpec(spec, options = {}) {
  const environment = options.environment === undefined || options.environment === null
    ? null
    : (options.environment.surfaceNames === undefined ? validateSceneEnvironment(options.environment) : options.environment);
  requireObject(spec, 'spec');
  requireKeys(
    spec,
    ['specVersion', 'projectSeed', 'algoVersion', 'approvedAssets', 'regions'],
    ['specVersion', 'projectSeed', 'algoVersion', 'approvedAssets', 'regions'],
    'spec',
  );
  if (spec.specVersion !== SCATTER_SPEC_VERSION) {
    fail('scatter.spec-version', `spec.specVersion must be ${SCATTER_SPEC_VERSION}`, 'spec.specVersion');
  }
  if (spec.algoVersion !== RANDOM_ALGO_VERSION) {
    fail(
      'scatter.algo-version',
      `spec.algoVersion must be ${RANDOM_ALGO_VERSION}; a different random algorithm would produce uncontrollable drift`,
      'spec.algoVersion',
    );
  }
  const projectSeed = requireText(spec.projectSeed, 'spec.projectSeed');
  if (!Array.isArray(spec.approvedAssets) || spec.approvedAssets.length === 0) {
    fail('UnapprovedOrMissingAsset', 'spec.approvedAssets must declare at least one approved asset', 'spec.approvedAssets');
  }
  const assets = spec.approvedAssets.map((asset, index) => normalizeApprovedAsset(asset, index));
  const byId = new Map();
  for (const asset of assets) {
    if (byId.has(asset.assetId)) {
      fail('scatter.asset-duplicate', `asset ${asset.assetId} is approved twice`, 'spec.approvedAssets');
    }
    byId.set(asset.assetId, asset);
  }

  if (!Array.isArray(spec.regions) || spec.regions.length === 0) {
    fail('scatter.region-missing', 'spec.regions must declare at least one region', 'spec.regions');
  }
  const surfaceNames = environment === null ? null : new Set(environment.surfaceNames);
  const regions = spec.regions.map((region, index) => {
    if (surfaceNames === null) {
      // Without an environment the target-surface names can only be checked for
      // shape; the executor re-validates against the real environment before it
      // starts a process.
      const regionPath = `spec.regions[${index}]`;
      requireObject(region, regionPath);
      if (!Array.isArray(region.targetSurfaces) || region.targetSurfaces.length === 0) {
        fail('scatter.target-surfaces', `${regionPath}.targetSurfaces must name at least one support object`, regionPath);
      }
      const names = new Set(region.targetSurfaces.map((name) => requireText(name, `${regionPath}.targetSurfaces`)));
      return normalizeRegion(region, index, new Set(byId.keys()), names);
    }
    return normalizeRegion(region, index, new Set(byId.keys()), surfaceNames);
  });
  const regionIds = new Set();
  for (const region of regions) {
    if (regionIds.has(region.regionId)) {
      fail('scatter.region-duplicate', `region ${region.regionId} is declared twice`, 'spec.regions');
    }
    regionIds.add(region.regionId);
  }
  regions.sort((left, right) => (left.regionId < right.regionId ? -1 : left.regionId > right.regionId ? 1 : 0));
  assets.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));

  return Object.freeze({
    specVersion: SCATTER_SPEC_VERSION,
    schemaId: SCATTER_SCHEMA_ID,
    projectSeed,
    algoVersion: RANDOM_ALGO_VERSION,
    approvedAssets: Object.freeze(assets),
    assetIds: Object.freeze(assets.map((asset) => asset.assetId)),
    regions: Object.freeze(regions),
    regionIds: Object.freeze(regions.map((region) => region.regionId)),
  });
}

export function scatterSpecDigestOf(spec) {
  return canonicalDigest(spec);
}

export function environmentDigestOf(environment) {
  return canonicalDigest(environment);
}

/** Build an identity input for one attribute of one candidate (C19 shape). */
export function scatterIdentityOf(spec, regionId, instanceId, attributeId) {
  return {
    algoVersion: RANDOM_ALGO_VERSION,
    projectSeed: spec.projectSeed,
    regionId,
    instanceId,
    attributeId,
  };
}
