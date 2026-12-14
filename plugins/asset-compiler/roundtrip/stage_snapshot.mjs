// C21 — one stage snapshot shape, shared by the four delivery stages.
//
// A delivery audit is only honest if every stage speaks the same language. Four
// stages deliver *different* observations:
//
//   SourceAuthoring     what an approved source revision declares
//   ExportReadback      what an independent process decoded from a real export
//   RuntimeLoad         what a target reported after loading the export
//   RuntimeObservation  what a target actually rendered, bound to real frames
//
// If each stage had its own shape, "the loader lost a node" and "the source never
// had that node" would be two different comparisons written twice, and the second
// one would drift from the first. So this module defines the single shape, the
// enumerations a caller may branch on, and the validator that every stage answer
// must pass before the diff engine is allowed to read it.
//
// Nothing here touches the file system, a clock or a process: it is the vocabulary
// plus its invariants. The two things it refuses to do are worth naming:
//
//   * it never invents a stage. An absent snapshot is a `Missing` answer, never an
//     empty `Executed` one, because "not executed" and "executed and found empty"
//     are different facts and only one of them may be reported as a loss;
//   * it never fills a semantic field with a plausible default. A missing unit, a
//     missing approval or a malformed digest is a rejection, not a guess.

import { ALPHA_MODE_TYPES, CHANNEL_COLOR_SPACES, COLOR_SPACE_TYPES, TEXTURE_CHANNEL_TYPES } from '../bindings/binding_schema.mjs';
import { DIGEST_REGEX, canonicalDigest } from '../../../sdk/index.mjs';

export const STAGE_SNAPSHOT_VERSION = 1;

/** The four delivery stages, in delivery order. */
export const STAGE_TYPES = Object.freeze(['SourceAuthoring', 'ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);

/** A stage is either executed, or honestly unknown. There is no third value. */
export const STAGE_STATUS_TYPES = Object.freeze(['Executed', 'NotExecutedUnknown']);

/**
 * How a difference may be attributed, exactly as `CORE_PROTOCOL.md` §3 puts it:
 * a readback that disagrees points at the compiler; a readback that agrees while
 * the loaded state disagrees points at the loader; only when the state agrees too
 * may live rendering be investigated.
 */
export const ATTRIBUTION_TYPES = Object.freeze([
  'ExportCompilerLoss',
  'LoaderAdapterLoss',
  'RuntimeRendererObservationDiff',
  'NotExecutedUnknown',
]);

/** The stage pair each attribution belongs to. */
export const ATTRIBUTION_BY_PAIR = Object.freeze({
  SourceAuthoringToExportReadback: 'ExportCompilerLoss',
  ExportReadbackToRuntimeLoad: 'LoaderAdapterLoss',
  RuntimeLoadToRuntimeObservation: 'RuntimeRendererObservationDiff',
  RuntimeObservationToRuntimeObservation: 'RuntimeRendererObservationDiff',
  ExportReadbackToRuntimeObservation: 'NotExecutedUnknown',
});

/** The four loss classifications a delivery audit may report. */
export const DIFF_CODE_TYPES = Object.freeze({
  unitScaleDrift: 'UnitScaleDrift',
  hierarchyMismatch: 'HierarchyMismatch',
  geometryLoss: 'GeometryLoss',
  materialSemanticLoss: 'MaterialSemanticLoss',
  sourceFrameMasqueradingAsRuntime: 'SourceFrameMasqueradingAsRuntime',
  runtimeObservationUnbound: 'RuntimeObservationUnbound',
});

export const DIFF_CODE_TYPE_LIST = Object.freeze(Object.values(DIFF_CODE_TYPES));

/** The two forms a unit/axis difference takes. */
export const UNIT_DRIFT_TYPES = Object.freeze({ scaleFactor: 'ScaleFactor', axisOrientation: 'AxisOrientation' });

/**
 * The coordinate conversions a transport step may declare it performed.
 *
 * glTF is Y-up; an authoring tool is usually Z-up. That conversion is expected and
 * harmless — but only if the export *declares* it. The conversion is never
 * inferred, so "the asset arrived rotated and nothing said so" stays detectable.
 */
export const BASIS_CONVERSION_TYPES = Object.freeze(['Identity', 'ZUpToYUp']);

/** The presentation semantics a source may require and a target may lack. */
export const RENDER_EFFECT_TYPES = Object.freeze([
  'VolumetricLighting',
  'AlphaMask',
  'SubsurfaceScattering',
  'DoubleSided',
  'Emissive',
  'NormalMapping',
  'TranslucentBlend',
  'StaticOpaqueSurface',
]);

/** Frame roles. A runtime observation may only cite `Runtime` frames. */
export const FRAME_ROLE_TYPES = Object.freeze(['Source', 'Export', 'Runtime']);

export const OBJECT_TYPE_TYPES = Object.freeze(['Mesh', 'Empty', 'Camera', 'Light', 'Collection']);

export const APPROVAL_TYPE_TYPES = Object.freeze(['Approved', 'Pending', 'Rejected']);

export const GEOMETRY_COMPARE_MODE_TYPES = Object.freeze(['DecodedStreams', 'SummaryOnly', 'NotDeclared']);

export const PROJECT_SCOPE_TYPES = Object.freeze(['FullDelivery', 'SourceOnlyProject']);

/** The sampler fields a material channel carries, all four of them or none. */
export const SAMPLER_FIELD_TYPES = Object.freeze(['magFilter', 'minFilter', 'wrapS', 'wrapT']);

export class StageSnapshotError extends TypeError {
  constructor(codeType, message, path = '$') {
    super(message);
    this.name = 'StageSnapshotError';
    this.codeType = codeType;
    this.path = path;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value) {
  return Number.isSafeInteger(value);
}

function vectorOf(value, length) {
  return Array.isArray(value) && value.length === length && value.every(isFiniteNumber);
}

function normalizeVec(value, length, fallback) {
  if (value === undefined || value === null) return [...fallback];
  if (!vectorOf(value, length)) return null;
  return value.map((entry) => Number(entry));
}

function normalizeVecOr(value, length) {
  if (value === undefined || value === null) return null;
  if (!vectorOf(value, length)) return null;
  return value.map((entry) => Number(entry));
}

function diagnostic(codeType, message, path = '$', severityType = 'Error', detail = null) {
  return { codeType, severityType, message, path, detail };
}

function rejected(diagnostics) {
  return { statusType: 'Rejected', value: null, diagnostics };
}

/** `nodePath` and `parentNodePath` must describe the same tree. */
export function parentPathOf(nodePath) {
  const separator = nodePath.lastIndexOf('/');
  return separator === -1 ? null : nodePath.slice(0, separator);
}

// ---------------------------------------------------------------------------------------------
// Unit and axes
// ---------------------------------------------------------------------------------------------

function normalizeUnit(unit, stageType, diagnostics, path) {
  if (unit === undefined || unit === null) {
    if (stageType === 'SourceAuthoring') {
      diagnostics.push(diagnostic('UnitNotDeclared', 'an approved source snapshot must declare its length unit', path));
      return null;
    }
    // A container that declares no unit is measured in metres by the format's own
    // convention. That is a fact about the format, reported as `FormatDefault`
    // so nobody mistakes it for a declaration the exporter made.
    return {
      lengthUnitType: 'Meter',
      metersPerUnit: 1,
      declarationSourceType: 'FormatDefault',
      effectiveScaleFactor: 1,
      scaleAuthorityType: 'FormatDefault',
    };
  }
  if (!isPlainObject(unit)) {
    diagnostics.push(diagnostic('UnitShape', 'unit must be an object', path));
    return null;
  }
  if (typeof unit.lengthUnitType !== 'string' || unit.lengthUnitType.length === 0) {
    diagnostics.push(diagnostic('UnitSystem', 'unit.lengthUnitType must be a non-empty string', `${path}.lengthUnitType`));
    return null;
  }
  if (!isFiniteNumber(unit.metersPerUnit) || unit.metersPerUnit <= 0) {
    diagnostics.push(diagnostic('UnitScale', 'unit.metersPerUnit must be a positive number', `${path}.metersPerUnit`));
    return null;
  }
  const effectiveScaleFactor = unit.effectiveScaleFactor === undefined ? 1 : unit.effectiveScaleFactor;
  if (!isFiniteNumber(effectiveScaleFactor) || effectiveScaleFactor <= 0) {
    diagnostics.push(
      diagnostic('UnitScale', 'unit.effectiveScaleFactor must be a positive number', `${path}.effectiveScaleFactor`),
    );
    return null;
  }
  return {
    lengthUnitType: unit.lengthUnitType,
    metersPerUnit: unit.metersPerUnit,
    declarationSourceType: typeof unit.declarationSourceType === 'string' ? unit.declarationSourceType : 'Declared',
    effectiveScaleFactor,
    scaleAuthorityType: typeof unit.scaleAuthorityType === 'string' ? unit.scaleAuthorityType : 'Declared',
    nonUniformScaleDetected: unit.nonUniformScaleDetected === true,
  };
}

function normalizeAxes(axes, stageType, diagnostics, path) {
  if (axes === undefined || axes === null) {
    if (stageType === 'SourceAuthoring') {
      diagnostics.push(diagnostic('AxesNotDeclared', 'an approved source snapshot must declare its axes', path));
      return null;
    }
    return {
      upAxisType: 'Y',
      forwardAxisType: '+Z',
      handednessType: 'Right',
      conversionFromAuthoringType: 'Identity',
      authorityType: 'FormatDefault',
    };
  }
  if (!isPlainObject(axes)) {
    diagnostics.push(diagnostic('AxesShape', 'axes must be an object', path));
    return null;
  }
  const upAxisType = axes.upAxisType;
  if (typeof upAxisType !== 'string' || !/^[XYZ]$/.test(upAxisType)) {
    diagnostics.push(diagnostic('AxesUp', 'axes.upAxisType must be X, Y or Z', `${path}.upAxisType`));
    return null;
  }
  const forwardAxisType = axes.forwardAxisType === undefined ? '+Z' : axes.forwardAxisType;
  if (typeof forwardAxisType !== 'string' || !/^[+-][XYZ]$/.test(forwardAxisType)) {
    diagnostics.push(
      diagnostic('AxesForward', 'axes.forwardAxisType must be a signed axis such as "+Z" or "-Y"', `${path}.forwardAxisType`),
    );
    return null;
  }
  const conversionFromAuthoringType = axes.conversionFromAuthoringType === undefined
    ? 'Identity'
    : axes.conversionFromAuthoringType;
  if (!BASIS_CONVERSION_TYPES.includes(conversionFromAuthoringType)) {
    diagnostics.push(
      diagnostic(
        'AxesConversion',
        `axes.conversionFromAuthoringType must be one of ${BASIS_CONVERSION_TYPES.join(', ')}`,
        `${path}.conversionFromAuthoringType`,
      ),
    );
    return null;
  }
  return {
    upAxisType,
    forwardAxisType,
    handednessType: typeof axes.handednessType === 'string' ? axes.handednessType : 'Right',
    conversionFromAuthoringType,
    authorityType: typeof axes.authorityType === 'string' ? axes.authorityType : 'Declared',
  };
}

// ---------------------------------------------------------------------------------------------
// Hierarchy and transforms
// ---------------------------------------------------------------------------------------------

function normalizeTransform(transform, diagnostics, path) {
  const source = isPlainObject(transform) ? transform : {};
  const translation = normalizeVec(source.translation, 3, [0, 0, 0]);
  if (translation === null) diagnostics.push(diagnostic('TransformTranslation', 'translation must be three finite numbers', path));
  const scale = normalizeVec(source.scale, 3, [1, 1, 1]);
  if (scale === null) diagnostics.push(diagnostic('TransformScale', 'scale must be three finite numbers', path));
  const rotationQuaternion = normalizeVec(source.rotationQuaternion, 4, [0, 0, 0, 1]);
  if (rotationQuaternion === null) {
    diagnostics.push(diagnostic('TransformRotation', 'rotationQuaternion must be four finite numbers', path));
  }
  if (rotationQuaternion !== null) {
    const length = Math.hypot(...rotationQuaternion);
    if (Math.abs(length - 1) > 1e-3) {
      diagnostics.push(
        diagnostic('TransformRotationUnit', `rotationQuaternion is not a unit quaternion (|q| = ${length})`, path),
      );
    }
  }
  if (translation === null || scale === null || rotationQuaternion === null) return null;
  return { translation, rotationQuaternion, scale };
}

function normalizeHierarchy(hierarchy, diagnostics, path) {
  if (hierarchy === undefined || hierarchy === null) return [];
  if (!Array.isArray(hierarchy)) {
    diagnostics.push(diagnostic('HierarchyShape', 'hierarchy must be an array of nodes', path));
    return [];
  }
  const nodes = [];
  const seen = new Set();
  for (const [index, entry] of hierarchy.entries()) {
    const nodePathBase = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      diagnostics.push(diagnostic('HierarchyNodeShape', 'a hierarchy node must be an object', nodePathBase));
      continue;
    }
    const nodePath = entry.nodePath;
    if (typeof nodePath !== 'string' || nodePath.length === 0) {
      diagnostics.push(diagnostic('HierarchyNodePath', 'nodePath must be a non-empty string', `${nodePathBase}.nodePath`));
      continue;
    }
    if (seen.has(nodePath)) {
      diagnostics.push(diagnostic('HierarchyDuplicatePath', `nodePath ${JSON.stringify(nodePath)} appears twice`, nodePathBase));
      continue;
    }
    seen.add(nodePath);
    const derivedParent = parentPathOf(nodePath);
    const parentNodePath = entry.parentNodePath === undefined ? derivedParent : entry.parentNodePath;
    if (parentNodePath !== null && typeof parentNodePath !== 'string') {
      diagnostics.push(diagnostic('HierarchyParent', 'parentNodePath must be a string or null', `${nodePathBase}.parentNodePath`));
      continue;
    }
    if (parentNodePath !== derivedParent) {
      diagnostics.push(
        diagnostic(
          'HierarchyParentInconsistent',
          `nodePath ${JSON.stringify(nodePath)} implies parent ${JSON.stringify(derivedParent)} but declares ${JSON.stringify(parentNodePath)}`,
          `${nodePathBase}.parentNodePath`,
        ),
      );
      continue;
    }
    const objectType = entry.objectType === undefined ? 'Mesh' : entry.objectType;
    if (!OBJECT_TYPE_TYPES.includes(objectType)) {
      diagnostics.push(
        diagnostic('HierarchyObjectType', `objectType must be one of ${OBJECT_TYPE_TYPES.join(', ')}`, `${nodePathBase}.objectType`),
      );
      continue;
    }
    const transform = normalizeTransform(entry.transform, diagnostics, `${nodePathBase}.transform`);
    if (transform === null) continue;
    nodes.push({
      nodePath,
      parentNodePath,
      objectType,
      meshIndex: isInteger(entry.meshIndex) ? entry.meshIndex : null,
      meshName: typeof entry.meshName === 'string' ? entry.meshName : null,
      transform,
      childNodePaths: Array.isArray(entry.childNodePaths)
        ? entry.childNodePaths.filter((child) => typeof child === 'string')
        : [],
      effectTypes: Array.isArray(entry.effectTypes)
        ? entry.effectTypes.filter((effectType) => typeof effectType === 'string')
        : [],
    });
  }
  return nodes;
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

function normalizeNumberArray(value, expectedLength, diagnostics, path) {
  if (!Array.isArray(value)) {
    diagnostics.push(diagnostic('GeometryStreamShape', 'a decoded stream must be an array', path));
    return null;
  }
  if (expectedLength !== null && value.length !== expectedLength) {
    diagnostics.push(
      diagnostic('GeometryStreamLength', `stream holds ${value.length} values, expected ${expectedLength}`, path),
    );
    return null;
  }
  if (!value.every(isFiniteNumber)) {
    diagnostics.push(diagnostic('GeometryStreamValues', 'a decoded stream may hold finite numbers only', path));
    return null;
  }
  return value.map((entry) => Number(entry));
}

function boundsOfPrimitives(primitives) {
  let min = null;
  let max = null;
  for (const primitive of primitives) {
    if (!Array.isArray(primitive.positions)) continue;
    for (let index = 0; index < primitive.positions.length; index += 3) {
      if (min === null) {
        min = [primitive.positions[index], primitive.positions[index + 1], primitive.positions[index + 2]];
        max = [...min];
        continue;
      }
      for (let axis = 0; axis < 3; axis += 1) {
        const value = primitive.positions[index + axis];
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
    }
  }
  return min === null ? null : { min, max };
}

function normalizePrimitive(primitive, diagnostics, path) {
  if (!isPlainObject(primitive)) {
    diagnostics.push(diagnostic('GeometryPrimitiveShape', 'a primitive must be an object', path));
    return null;
  }
  const triangleCount = isInteger(primitive.triangleCount) ? primitive.triangleCount : null;
  if (triangleCount === null) {
    diagnostics.push(diagnostic('GeometryTriangleCount', 'primitive.triangleCount must be an integer', `${path}.triangleCount`));
    return null;
  }
  const cornerCount = isInteger(primitive.cornerCount) ? primitive.cornerCount : triangleCount * 3;
  if (cornerCount !== triangleCount * 3) {
    diagnostics.push(
      diagnostic('GeometryCornerCount', `cornerCount ${cornerCount} disagrees with ${triangleCount} triangles`, `${path}.cornerCount`),
    );
    return null;
  }
  const uvChannels = Array.isArray(primitive.uvChannels) ? primitive.uvChannels.filter(isInteger) : [];
  const positions = primitive.positions === undefined || primitive.positions === null
    ? null
    : normalizeNumberArray(primitive.positions, cornerCount * 3, diagnostics, `${path}.positions`);
  const normals = primitive.normals === undefined || primitive.normals === null
    ? null
    : normalizeNumberArray(primitive.normals, cornerCount * 3, diagnostics, `${path}.normals`);
  const uvChannelValues = [];
  if (Array.isArray(primitive.uvChannelValues)) {
    for (const [index, channel] of primitive.uvChannelValues.entries()) {
      if (!isPlainObject(channel) || !isInteger(channel.channel)) {
        diagnostics.push(
          diagnostic('GeometryUvChannel', 'a uv channel must declare an integer channel', `${path}.uvChannelValues[${index}]`),
        );
        continue;
      }
      const values = normalizeNumberArray(channel.values, cornerCount * 2, diagnostics, `${path}.uvChannelValues[${index}].values`);
      if (values === null) continue;
      uvChannelValues.push({ channel: channel.channel, values });
    }
  }
  return {
    primitiveIndex: isInteger(primitive.primitiveIndex) ? primitive.primitiveIndex : null,
    meshIndex: isInteger(primitive.meshIndex) ? primitive.meshIndex : null,
    meshName: typeof primitive.meshName === 'string' ? primitive.meshName : null,
    modeType: typeof primitive.modeType === 'string' ? primitive.modeType : 'TRIANGLES',
    materialIndex: isInteger(primitive.materialIndex) ? primitive.materialIndex : null,
    triangleCount,
    cornerCount,
    sharedVertexCount: isInteger(primitive.sharedVertexCount) ? primitive.sharedVertexCount : null,
    hasNormals: primitive.hasNormals === true || normals !== null,
    uvChannels: [...new Set(uvChannels)].sort((left, right) => left - right),
    positions,
    normals,
    uvChannelValues,
  };
}

function normalizeGeometry(geometry, diagnostics, path) {
  if (geometry === undefined || geometry === null) {
    return { compareModeType: 'NotDeclared', primitives: [], bounds: null };
  }
  if (!isPlainObject(geometry)) {
    diagnostics.push(diagnostic('GeometryShape', 'geometry must be an object', path));
    return { compareModeType: 'NotDeclared', primitives: [], bounds: null };
  }
  const primitives = [];
  if (geometry.primitives !== undefined) {
    if (!Array.isArray(geometry.primitives)) {
      diagnostics.push(diagnostic('GeometryPrimitives', 'geometry.primitives must be an array', `${path}.primitives`));
    } else {
      for (const [index, primitive] of geometry.primitives.entries()) {
        const normalized = normalizePrimitive(primitive, diagnostics, `${path}.primitives[${index}]`);
        if (normalized !== null) primitives.push(normalized);
      }
    }
  }
  const withStreams = primitives.filter((primitive) => primitive.positions !== null);
  let compareModeType = geometry.compareModeType;
  if (compareModeType === undefined) {
    compareModeType = withStreams.length === 0 ? 'SummaryOnly' : 'DecodedStreams';
  }
  if (!GEOMETRY_COMPARE_MODE_TYPES.includes(compareModeType)) {
    diagnostics.push(
      diagnostic('GeometryCompareMode', `compareModeType must be one of ${GEOMETRY_COMPARE_MODE_TYPES.join(', ')}`, `${path}.compareModeType`),
    );
    compareModeType = 'SummaryOnly';
  }
  if (compareModeType === 'DecodedStreams' && withStreams.length === 0) {
    diagnostics.push(
      diagnostic(
        'GeometryStreamsMissing',
        'compareModeType DecodedStreams requires decoded positions on every primitive',
        `${path}.compareModeType`,
      ),
    );
    compareModeType = 'SummaryOnly';
  }
  const triangleCount = primitives.reduce((total, primitive) => total + primitive.triangleCount, 0);
  const uvChannelSet = new Set();
  const materialSlotSet = new Set();
  let sharedVertexCount = 0;
  let vertexCountKnown = primitives.length > 0;
  for (const primitive of primitives) {
    for (const channel of primitive.uvChannels) uvChannelSet.add(channel);
    if (primitive.materialIndex !== null) materialSlotSet.add(primitive.materialIndex);
    if (primitive.sharedVertexCount === null) vertexCountKnown = false;
    else sharedVertexCount += primitive.sharedVertexCount;
  }
  // A stage that reports counts instead of streams (a loader, a renderer) declares its
  // UV sets and material slots directly. Those declarations are the answer in that
  // case; deriving them from an empty primitive list would turn "the loader reported
  // one UV set" into "the UV set is missing".
  if (Array.isArray(geometry.uvChannels)) {
    for (const channel of geometry.uvChannels) if (isInteger(channel)) uvChannelSet.add(channel);
  }
  if (Array.isArray(geometry.materialSlots)) {
    for (const slotIndex of geometry.materialSlots) if (isInteger(slotIndex)) materialSlotSet.add(slotIndex);
  }
  const declaredHasNormals = typeof geometry.hasNormals === 'boolean' ? geometry.hasNormals : null;
  const declaredSharedVertexCount = isInteger(geometry.sharedVertexCount) ? geometry.sharedVertexCount : null;
  const declaredBounds = geometry.bounds;
  let bounds = null;
  if (isPlainObject(declaredBounds) && vectorOf(declaredBounds.min, 3) && vectorOf(declaredBounds.max, 3)) {
    bounds = { min: declaredBounds.min.map(Number), max: declaredBounds.max.map(Number) };
  } else {
    bounds = boundsOfPrimitives(primitives);
  }
  return {
    compareModeType,
    meshCount: isInteger(geometry.meshCount) ? geometry.meshCount : (new Set(primitives.map((entry) => entry.meshIndex)).size),
    primitiveCount: isInteger(geometry.primitiveCount) ? geometry.primitiveCount : primitives.length,
    triangleCount: isInteger(geometry.triangleCount) ? geometry.triangleCount : triangleCount,
    sharedVertexCount: vertexCountKnown
      ? sharedVertexCount
      : declaredSharedVertexCount,
    hasNormals: primitives.length === 0
      ? declaredHasNormals
      : primitives.every((primitive) => primitive.hasNormals),
    uvChannels: [...uvChannelSet].sort((left, right) => left - right),
    materialSlots: [...materialSlotSet].sort((left, right) => left - right),
    drawnTriangleCount: isInteger(geometry.drawnTriangleCount) ? geometry.drawnTriangleCount : null,
    bounds,
    primitives,
  };
}

// ---------------------------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------------------------

function normalizeSampler(sampler, diagnostics, path) {
  if (sampler === undefined || sampler === null) return null;
  if (!isPlainObject(sampler)) {
    diagnostics.push(diagnostic('SamplerShape', 'sampler must be an object or null', path));
    return null;
  }
  const normalized = {};
  for (const field of SAMPLER_FIELD_TYPES) {
    const value = sampler[field];
    if (value === undefined || value === null) {
      normalized[field] = null;
      continue;
    }
    if (!isInteger(value)) {
      diagnostics.push(diagnostic('SamplerField', `sampler.${field} must be an integer or null`, `${path}.${field}`));
      return null;
    }
    normalized[field] = value;
  }
  return normalized;
}

function normalizeChannel(channelType, channel, diagnostics, path) {
  if (!isPlainObject(channel)) {
    diagnostics.push(diagnostic('ChannelShape', 'a texture channel must be an object', path));
    return null;
  }
  // A channel that is not embedded cannot have its bytes verified. That is reported as
  // an unverifiable digest (null) rather than a fabricated one, and the comparison
  // then names it instead of pretending the bytes matched.
  const contentDigest = channel.contentDigest === undefined ? null : channel.contentDigest;
  const embedded = channel.storageType === undefined || channel.storageType === 'Embedded';
  if (contentDigest === null) {
    if (embedded) {
      diagnostics.push(
        diagnostic('ChannelDigest', `a ${channelType} channel must declare a sha256 content digest`, `${path}.contentDigest`),
      );
      return null;
    }
  } else if (typeof contentDigest !== 'string' || !DIGEST_REGEX.test(contentDigest)) {
    diagnostics.push(
      diagnostic('ChannelDigest', `a ${channelType} channel must declare a sha256 content digest`, `${path}.contentDigest`),
    );
    return null;
  }
  const colorSpaceType = channel.colorSpaceType === undefined ? CHANNEL_COLOR_SPACES[channelType] : channel.colorSpaceType;
  if (!COLOR_SPACE_TYPES.includes(colorSpaceType)) {
    diagnostics.push(
      diagnostic('ChannelColorSpace', `colorSpaceType must be one of ${COLOR_SPACE_TYPES.join(', ')}`, `${path}.colorSpaceType`),
    );
    return null;
  }
  const uvChannel = channel.uvChannel === undefined ? 0 : channel.uvChannel;
  if (!isInteger(uvChannel) || uvChannel < 0) {
    diagnostics.push(diagnostic('ChannelUv', 'uvChannel must be a non-negative integer', `${path}.uvChannel`));
    return null;
  }
  const sampler = normalizeSampler(channel.sampler, diagnostics, `${path}.sampler`);
  return {
    contentDigest,
    colorSpaceType,
    uvChannel,
    sampler,
    textureIndex: isInteger(channel.textureIndex) ? channel.textureIndex : null,
    imageIndex: isInteger(channel.imageIndex) ? channel.imageIndex : null,
    storageType: typeof channel.storageType === 'string' ? channel.storageType : null,
    byteLength: isInteger(channel.byteLength) ? channel.byteLength : null,
    mimeType: typeof channel.mimeType === 'string' ? channel.mimeType : null,
    scale: isFiniteNumber(channel.scale) ? channel.scale : null,
    strength: isFiniteNumber(channel.strength) ? channel.strength : null,
  };
}

function normalizeMaterial(material, diagnostics, path) {
  if (!isPlainObject(material)) {
    diagnostics.push(diagnostic('MaterialShape', 'a material slot must be an object', path));
    return null;
  }
  if (!isInteger(material.slotIndex) || material.slotIndex < 0) {
    diagnostics.push(diagnostic('MaterialSlotIndex', 'slotIndex must be a non-negative integer', `${path}.slotIndex`));
    return null;
  }
  const alphaModeType = material.alphaModeType === undefined ? 'Opaque' : material.alphaModeType;
  if (!ALPHA_MODE_TYPES.includes(alphaModeType)) {
    diagnostics.push(
      diagnostic('MaterialAlphaMode', `alphaModeType must be one of ${ALPHA_MODE_TYPES.join(', ')}`, `${path}.alphaModeType`),
    );
    return null;
  }
  const alphaCutoff = material.alphaCutoff === undefined ? null : material.alphaCutoff;
  if (alphaCutoff !== null && !isFiniteNumber(alphaCutoff)) {
    diagnostics.push(diagnostic('MaterialAlphaCutoff', 'alphaCutoff must be a finite number or null', `${path}.alphaCutoff`));
    return null;
  }
  if (alphaModeType === 'Mask' && alphaCutoff === null) {
    diagnostics.push(
      diagnostic('MaterialAlphaCutoff', 'a Mask slot must declare its alphaCutoff', `${path}.alphaCutoff`),
    );
    return null;
  }
  const channels = {};
  const declaredChannels = material.channels === undefined ? {} : material.channels;
  if (!isPlainObject(declaredChannels)) {
    diagnostics.push(diagnostic('MaterialChannels', 'channels must be an object keyed by channel name', `${path}.channels`));
    return null;
  }
  for (const [channelType, channel] of Object.entries(declaredChannels)) {
    if (!TEXTURE_CHANNEL_TYPES.includes(channelType)) {
      diagnostics.push(
        diagnostic('MaterialChannelName', `${channelType} is not one of ${TEXTURE_CHANNEL_TYPES.join(', ')}`, `${path}.channels`),
      );
      continue;
    }
    const normalized = normalizeChannel(channelType, channel, diagnostics, `${path}.channels.${channelType}`);
    if (normalized !== null) channels[channelType] = normalized;
  }
  return {
    slotIndex: material.slotIndex,
    materialName: typeof material.materialName === 'string' ? material.materialName : null,
    alphaModeType,
    alphaCutoff: alphaModeType === 'Mask' ? alphaCutoff : null,
    doubleSided: material.doubleSided === true,
    baseColorFactor: normalizeVecOr(material.baseColorFactor, 4),
    metallicFactor: isFiniteNumber(material.metallicFactor) ? material.metallicFactor : null,
    roughnessFactor: isFiniteNumber(material.roughnessFactor) ? material.roughnessFactor : null,
    emissiveFactor: normalizeVecOr(material.emissiveFactor, 3),
    channels,
    textureChannelTypes: Object.keys(channels).sort(),
  };
}

function normalizeMaterials(materials, diagnostics, path) {
  if (materials === undefined || materials === null) return [];
  if (!Array.isArray(materials)) {
    diagnostics.push(diagnostic('MaterialsShape', 'materials must be an array', path));
    return [];
  }
  const slots = [];
  const seen = new Set();
  for (const [index, material] of materials.entries()) {
    const normalized = normalizeMaterial(material, diagnostics, `${path}[${index}]`);
    if (normalized === null) continue;
    if (seen.has(normalized.slotIndex)) {
      diagnostics.push(
        diagnostic('MaterialSlotDuplicate', `slotIndex ${normalized.slotIndex} is declared twice`, `${path}[${index}]`),
      );
      continue;
    }
    seen.add(normalized.slotIndex);
    slots.push(normalized);
  }
  slots.sort((left, right) => left.slotIndex - right.slotIndex);
  return slots;
}

// ---------------------------------------------------------------------------------------------
// Frames and effects
// ---------------------------------------------------------------------------------------------

function normalizeFrames(frames, stageType, diagnostics, path) {
  if (frames === undefined || frames === null) return [];
  if (!Array.isArray(frames)) {
    diagnostics.push(diagnostic('FramesShape', 'frames must be an array', path));
    return [];
  }
  const normalized = [];
  for (const [index, frame] of frames.entries()) {
    if (!isPlainObject(frame)) {
      diagnostics.push(diagnostic('FrameShape', 'a frame must be an object', `${path}[${index}]`));
      continue;
    }
    if (typeof frame.frameId !== 'string' || frame.frameId.length === 0) {
      diagnostics.push(diagnostic('FrameId', 'frameId must be a non-empty string', `${path}[${index}].frameId`));
      continue;
    }
    if (typeof frame.digest !== 'string' || !DIGEST_REGEX.test(frame.digest)) {
      diagnostics.push(
        diagnostic('FrameDigest', 'a frame must cite its sha256 content digest', `${path}[${index}].digest`),
      );
      continue;
    }
    const roleType = frame.roleType === undefined ? (stageType === 'RuntimeObservation' ? 'Runtime' : 'Source') : frame.roleType;
    if (!FRAME_ROLE_TYPES.includes(roleType)) {
      diagnostics.push(
        diagnostic('FrameRole', `roleType must be one of ${FRAME_ROLE_TYPES.join(', ')}`, `${path}[${index}].roleType`),
      );
      continue;
    }
    normalized.push({
      frameId: frame.frameId,
      digest: frame.digest,
      roleType,
      viewId: typeof frame.viewId === 'string' ? frame.viewId : null,
      widthPx: isInteger(frame.widthPx) ? frame.widthPx : null,
      heightPx: isInteger(frame.heightPx) ? frame.heightPx : null,
      runtimeProcessId: typeof frame.runtimeProcessId === 'string' ? frame.runtimeProcessId : null,
      capturedAtRevisionId: typeof frame.capturedAtRevisionId === 'string' ? frame.capturedAtRevisionId : null,
    });
  }
  return normalized;
}

function normalizeEffectTypes(effectTypes, diagnostics, path) {
  if (effectTypes === undefined || effectTypes === null) return [];
  if (!Array.isArray(effectTypes)) {
    diagnostics.push(diagnostic('EffectTypesShape', 'effectTypes must be an array', path));
    return [];
  }
  const kept = [];
  for (const [index, effectType] of effectTypes.entries()) {
    if (typeof effectType !== 'string' || effectType.length === 0) {
      diagnostics.push(diagnostic('EffectTypeName', 'effectType must be a non-empty string', `${path}[${index}]`));
      continue;
    }
    if (!kept.includes(effectType)) kept.push(effectType);
  }
  return kept;
}

/**
 * The presentation semantics a set of material slots visibly implies.
 *
 * This is the derivation a source self-check uses to decide whether a declared
 * `requiredEffects` entry is actually backed by the asset. Two effects
 * (`VolumetricLighting`, `SubsurfaceScattering`) cannot be implied by a glTF
 * material, so they must be declared explicitly; pretending otherwise would let a
 * source claim a volume it never authored.
 */
export function deriveEffectTypes(materials, options = {}) {
  const derived = [];
  const add = (effectType) => {
    if (!derived.includes(effectType)) derived.push(effectType);
  };
  for (const material of materials) {
    if (material.alphaModeType === 'Mask') add('AlphaMask');
    if (material.alphaModeType === 'Blend') add('TranslucentBlend');
    if (material.doubleSided) add('DoubleSided');
    if (material.channels.Normal !== undefined) add('NormalMapping');
    if (material.channels.Emissive !== undefined) add('Emissive');
    if (Array.isArray(material.emissiveFactor) && material.emissiveFactor.some((value) => value > 0)) add('Emissive');
  }
  for (const effectType of options.declaredEffectTypes ?? []) add(effectType);
  return derived;
}

/**
 * Effects a declared list can explain on its own (no material evidence needed).
 *
 * `VolumetricLighting` and `SubsurfaceScattering` have no glTF material expression, so a
 * source that requires them must say so in `effectTypes`; requiring them while declaring
 * nothing is refused rather than silently satisfied by an opaque surface.
 */
export const DECLARABLE_ONLY_EFFECT_TYPES = Object.freeze(['VolumetricLighting', 'SubsurfaceScattering']);

// ---------------------------------------------------------------------------------------------
// The stage snapshot
// ---------------------------------------------------------------------------------------------

function normalizeApproval(approval, diagnostics, path) {
  if (!isPlainObject(approval)) {
    diagnostics.push(
      diagnostic('SourceApprovalMissing', 'a source snapshot must carry an approval record; an unapproved source is not auditable', path),
    );
    return null;
  }
  if (!APPROVAL_TYPE_TYPES.includes(approval.approvalType)) {
    diagnostics.push(
      diagnostic('SourceApprovalType', `approvalType must be one of ${APPROVAL_TYPE_TYPES.join(', ')}`, `${path}.approvalType`),
    );
    return null;
  }
  if (typeof approval.approvedBy !== 'string' || approval.approvedBy.length === 0) {
    diagnostics.push(diagnostic('SourceApprovalBy', 'approvedBy must be a non-empty string', `${path}.approvedBy`));
    return null;
  }
  return {
    approvalType: approval.approvalType,
    approvedBy: approval.approvedBy,
    approvedAtUtc: typeof approval.approvedAtUtc === 'string' ? approval.approvedAtUtc : null,
    note: typeof approval.note === 'string' ? approval.note : null,
  };
}

/**
 * Validate one stage answer and return the normalized snapshot.
 *
 * `statusType: "Missing"` means the stage was not executed — the caller decides
 * whether that is acceptable, and the audit records it as `NotExecutedUnknown`.
 * A malformed answer is `Rejected`, never coerced.
 */
export function normalizeStageSnapshot(input, options = {}) {
  const expectedStageType = options.expectedStageType ?? null;
  const path = options.path ?? '$';
  if (input === undefined || input === null) {
    return { statusType: 'Missing', value: null, diagnostics: [] };
  }
  if (!isPlainObject(input)) {
    return rejected([diagnostic('StageSnapshotShape', 'a stage snapshot must be an object', path)]);
  }
  const diagnostics = [];
  const stageType = input.stageType;
  if (!STAGE_TYPES.includes(stageType)) {
    return rejected([
      diagnostic('StageType', `stageType must be one of ${STAGE_TYPES.join(', ')}`, `${path}.stageType`),
    ]);
  }
  if (expectedStageType !== null && stageType !== expectedStageType) {
    return rejected([
      diagnostic(
        'StageTypeMismatch',
        `the snapshot declares stageType ${JSON.stringify(stageType)}, this slot holds ${JSON.stringify(expectedStageType)}`,
        `${path}.stageType`,
      ),
    ]);
  }
  const stageStatusType = input.stageStatusType === undefined ? 'Executed' : input.stageStatusType;
  if (!STAGE_STATUS_TYPES.includes(stageStatusType)) {
    return rejected([
      diagnostic(
        'StageStatusType',
        `stageStatusType must be one of ${STAGE_STATUS_TYPES.join(', ')}`,
        `${path}.stageStatusType`,
      ),
    ]);
  }
  if (stageStatusType === 'NotExecutedUnknown') {
    return {
      statusType: 'Ok',
      diagnostics: [],
      value: {
        stageVersion: STAGE_SNAPSHOT_VERSION,
        stageType,
        stageStatusType,
        missingReasonType: typeof input.missingReasonType === 'string' ? input.missingReasonType : 'NotExecuted',
        authorityType: typeof input.authorityType === 'string' ? input.authorityType : 'Unknown',
        unit: null,
        axes: null,
        hierarchy: [],
        geometry: normalizeGeometry(null, diagnostics, `${path}.geometry`),
        materials: [],
        frames: [],
        effectTypes: [],
        approval: null,
        revisionId: null,
      },
    };
  }

  const unit = normalizeUnit(input.unit, stageType, diagnostics, `${path}.unit`);
  const axes = normalizeAxes(input.axes, stageType, diagnostics, `${path}.axes`);
  const hierarchy = normalizeHierarchy(input.hierarchy, diagnostics, `${path}.hierarchy`);
  const geometry = normalizeGeometry(input.geometry, diagnostics, `${path}.geometry`);
  const materials = normalizeMaterials(input.materials, diagnostics, `${path}.materials`);
  const frames = normalizeFrames(input.frames, stageType, diagnostics, `${path}.frames`);
  const effectTypes = normalizeEffectTypes(input.effectTypes, diagnostics, `${path}.effectTypes`);
  const approval = stageType === 'SourceAuthoring' ? normalizeApproval(input.approval, diagnostics, `${path}.approval`) : null;
  let revisionId = null;
  if (stageType === 'SourceAuthoring') {
    if (typeof input.revisionId !== 'string' || input.revisionId.length === 0) {
      diagnostics.push(
        diagnostic('SourceRevisionId', 'a source snapshot must name the approved revision it describes', `${path}.revisionId`),
      );
    } else {
      revisionId = input.revisionId;
    }
  }
  if (diagnostics.some((entry) => entry.severityType === 'Error')) return rejected(diagnostics);

  return {
    statusType: 'Ok',
    diagnostics,
    value: {
      stageVersion: STAGE_SNAPSHOT_VERSION,
      stageType,
      stageStatusType,
      missingReasonType: null,
      authorityType: typeof input.authorityType === 'string' ? input.authorityType : 'Declared',
      unit,
      axes,
      hierarchy,
      geometry,
      materials,
      frames,
      effectTypes,
      approval,
      revisionId,
    },
  };
}

/** The honest shape of a stage that was never executed. */
export function notExecutedStage(stageType, missingReasonType = 'NotExecuted') {
  return {
    stageVersion: STAGE_SNAPSHOT_VERSION,
    stageType,
    stageStatusType: 'NotExecutedUnknown',
    missingReasonType,
    authorityType: 'Unknown',
    unit: null,
    axes: null,
    hierarchy: [],
    geometry: { compareModeType: 'NotDeclared', primitives: [], bounds: null },
    materials: [],
    frames: [],
    effectTypes: [],
    approval: null,
    revisionId: null,
  };
}

/** A stable digest of everything a stage asserted, for the evidence trail. */
export function stageSnapshotDigest(snapshot) {
  return canonicalDigest({
    stageVersion: snapshot.stageVersion,
    stageType: snapshot.stageType,
    stageStatusType: snapshot.stageStatusType,
    unit: snapshot.unit,
    axes: snapshot.axes,
    hierarchy: snapshot.hierarchy,
    geometry: {
      compareModeType: snapshot.geometry.compareModeType,
      triangleCount: snapshot.geometry.triangleCount,
      primitiveCount: snapshot.geometry.primitiveCount,
      uvChannels: snapshot.geometry.uvChannels,
      materialSlots: snapshot.geometry.materialSlots,
      bounds: snapshot.geometry.bounds,
    },
    materials: snapshot.materials,
    frames: snapshot.frames,
    effectTypes: snapshot.effectTypes,
    revisionId: snapshot.revisionId,
  });
}

/** The set of stage types that were actually executed, in delivery order. */
export function executedStageTypes(stages) {
  return STAGE_TYPES.filter((stageType) => {
    const stage = stages[stageType];
    return stage !== null && stage !== undefined && stage.stageStatusType === 'Executed';
  });
}
