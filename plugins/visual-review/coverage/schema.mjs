// Coverage request schema for the visual-review plugin.
//
// A coverage request is the whole declarative description of one observation
// question: which scene revision is being judged, which targets have to be
// observed, how many independent views are required, how far apart those views
// have to be, how much of each target has to be visible, and which direction
// sectors (front / side / back / high) have to be covered. It also carries the
// observations that were already taken, each bound to the scene revision it was
// rendered from.
//
// Two properties drive the whole design and are therefore enforced here rather
// than in the measurement code:
//
//   * an observation is evidence only for the exact revision it was rendered
//     from. The frame digest and the scene digest are both required, and a frame
//     recorded against another revision is stale by construction;
//   * one image never proves coverage. `forbidSingleImageCoverage` is not a
//     toggle that a caller may switch off, and `minimumObservationCount` may
//     never drop below two. A policy that could be relaxed into "one picture is
//     enough" would make every downstream verdict meaningless.
//
// The module is pure: it validates, normalises and digests. It reads no file, no
// environment variable and no clock, so the same document always produces the
// same normalised form and the same digests.
//
// Nothing here names a scene, an object, a camera or a coordinate. Those arrive
// in the request.

import { DIGEST_REGEX, ID_REGEX, canonicalDigest } from '../../../sdk/index.mjs';

export const COVERAGE_SCHEMA_VERSION = '1.0.0';

/** The viewpoint sectors a target may require. `High` / `Low` are elevation. */
export const DIRECTION_TYPES = Object.freeze(['Front', 'Side', 'Back', 'High', 'Low']);

/** Per-target verdict. There is deliberately no "ProbablyCovered". */
export const COVERAGE_STATUS_TYPES = Object.freeze([
  'Covered',
  'PartiallyCovered',
  'Occluded',
  'Uncovered',
  'StaleObservationsOnly',
]);

/** Per-observation state after the revision gate. */
export const OBSERVATION_STATUS_TYPES = Object.freeze(['Valid', 'StaleSceneRevision', 'FrameInvalid', 'Unmeasured']);

/** Per-sample result of one camera ray. */
export const SAMPLE_STATUS_TYPES = Object.freeze(['Visible', 'SelfOccluded', 'Occluded', 'OutsideFrustum', 'TargetNotHit']);

/** Named coverage gaps, so a report never says only "not covered". */
export const UNCOVERED_REGION_TYPES = Object.freeze([
  'InsufficientViewCount',
  'BackHemisphereUncovered',
  'FrontHemisphereUncovered',
  'SideCoverageMissing',
  'HighAngleUncovered',
  'LowAngleUncovered',
  'VisibleRatioBelowRequired',
  'OccludedRegion',
  'StaleSceneRevision',
  'TargetNotVisible',
]);

/** Why a supplementary viewpoint is proposed. */
export const PROPOSAL_REASON_TYPES = Object.freeze([
  'EntryShift',
  'CurvatureTurn',
  'Approach',
  'Arrival',
  'OcclusionAvoidance',
  'BacksideCoverage',
  'ScaleDetail',
  'UncoveredDirection',
]);

export const ROUTE_CONTROL_POINT_TYPES = Object.freeze(['Entry', 'Turn', 'Approach', 'Arrival']);

/** Proposals are suggestions; only a host may authorise a render. */
export const AUTHORIZATION_STATUS_TYPES = Object.freeze(['RequiresHostApproval', 'Approved']);

export const SENSOR_FIT_TYPES = Object.freeze(['AUTO', 'HORIZONTAL', 'VERTICAL']);

export const USABLE_VIEW_TYPES = Object.freeze(['Usable', 'InsufficientVisibility', 'MostlyOccluded']);

export const MEASUREMENT_MODE_TYPES = Object.freeze(['GeometryKernel', 'BlenderProcess']);

export const MEASUREMENT_STATUS_TYPES = Object.freeze(['Measured', 'Failed', 'Unavailable']);

export const FRAME_EVIDENCE_STATUS_TYPES = Object.freeze(['Verified', 'NotVerified', 'Mismatch']);

export const FAILURE_CODES = Object.freeze({
  requestInvalid: 'RequestInvalid',
  sceneRevisionMismatch: 'SceneRevisionMismatch',
  staleSceneRevision: 'StaleSceneRevision',
  frameEvidenceMismatch: 'FrameEvidenceMismatch',
  frameEvidenceMissing: 'FrameEvidenceMissing',
  targetMissing: 'TargetMissing',
  cameraMissing: 'CameraMissing',
  observationPoseMissing: 'ObservationPoseMissing',
  observationPoseDrift: 'ObservationPoseDrift',
  geometryMissing: 'SceneGeometryMissing',
  toolMissing: 'ToolMissing',
  processFailed: 'CoverageProcessFailed',
  measurementInvalid: 'CoverageMeasurementInvalid',
  coverageGap: 'CoverageGap',
});

export const LIMITS = Object.freeze({
  targets: 64,
  observations: 256,
  routeControlPoints: 32,
  surfaceSamples: 4096,
  proposedObservations: 64,
});

const DEFAULT_FRONT_AXIS = Object.freeze([0, -1, 0]);
const DEFAULT_UP_AXIS = Object.freeze([0, 0, 1]);

export class CoverageSchemaError extends TypeError {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'CoverageSchemaError';
    this.code = code;
    this.path = path;
    this.reason = message;
  }

  /** Protocol shaped diagnostics for the plugin's outcome document. */
  diagnostics() {
    return [{ code: this.code, severityType: 'Error', message: this.message }];
  }
}

function fail(code, path, message) {
  throw new CoverageSchemaError(code, path, message);
}

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value, path, allowed, required) {
  if (!isPlainObject(value)) fail('coverage.type', path, 'must be a plain object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('coverage.unknown-field', `${path}.${key}`, 'is not a declared field');
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail('coverage.missing-field', `${path}.${key}`, 'is required');
  }
  return value;
}

function requireArray(value, path, minimum, maximum) {
  if (!Array.isArray(value)) fail('coverage.type', path, 'must be an array');
  if (value.length < minimum) fail('coverage.length', path, `must contain at least ${minimum} entries`);
  if (value.length > maximum) fail('coverage.length', path, `must contain at most ${maximum} entries`);
  return value;
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') fail('coverage.type', path, 'must be a boolean');
  return value;
}

function requireIdentifier(value, path) {
  if (typeof value !== 'string' || !ID_REGEX.test(value)) {
    fail('coverage.identifier', path, 'must be an identifier ([A-Za-z0-9][A-Za-z0-9._-]*)');
  }
  return value;
}

function requireName(value, path) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.includes('\u0000')) {
    fail('coverage.name', path, 'must be a non-empty string of at most 200 characters without NUL');
  }
  return value;
}

function requireDigest(value, path) {
  if (typeof value !== 'string' || !DIGEST_REGEX.test(value)) fail('coverage.digest', path, 'must be a sha256:<64 hex> digest');
  return value;
}

function requireNumber(value, path, options = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('coverage.type', path, 'must be a finite number');
  if (options.exclusiveMin !== undefined && !(value > options.exclusiveMin)) {
    fail('coverage.range', path, `must be greater than ${options.exclusiveMin}`);
  }
  if (options.min !== undefined && value < options.min) fail('coverage.range', path, `must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) fail('coverage.range', path, `must be at most ${options.max}`);
  return value;
}

function requireInteger(value, path, options = {}) {
  if (!Number.isSafeInteger(value)) fail('coverage.type', path, 'must be a safe integer');
  if (options.min !== undefined && value < options.min) fail('coverage.range', path, `must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) fail('coverage.range', path, `must be at most ${options.max}`);
  return value;
}

function requireVector3(value, path, options = {}) {
  if (!Array.isArray(value) || value.length !== 3) fail('coverage.type', path, 'must be an array of three numbers');
  const vector = [];
  for (let index = 0; index < 3; index += 1) {
    vector.push(requireNumber(value[index], `${path}[${index}]`, { min: -1e9, max: 1e9 }));
  }
  if (options.nonZero === true && vectorLength(vector) <= 0) fail('coverage.range', path, 'must not be the zero vector');
  return vector;
}

function vectorLength(vector) {
  return Math.sqrt(vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2]);
}

function normalizeAxis(vector, path) {
  const length = vectorLength(vector);
  if (!(length > 1e-9)) fail('coverage.range', path, 'must not be the zero vector');
  return vector.map((component) => component / length);
}

function dot(left, right) {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function cross(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function normalizeDirectionList(value, path, options = {}) {
  const list = requireArray(value, path, options.minimum ?? 1, options.maximum ?? DIRECTION_TYPES.length);
  const normalized = [];
  for (const [index, entry] of list.entries()) {
    if (typeof entry !== 'string' || !DIRECTION_TYPES.includes(entry)) {
      fail('coverage.enum', `${path}[${index}]`, `must be one of ${DIRECTION_TYPES.join(', ')}`);
    }
    if (normalized.includes(entry)) fail('coverage.duplicate', `${path}[${index}]`, `repeats ${entry}`);
    normalized.push(entry);
  }
  return normalized;
}

// ---------------------------------------------------------------------------------------------
// Orientation: how "front / side / back / high" are measured on a target
// ---------------------------------------------------------------------------------------------

/**
 * A target's orientation defines the frame in which a viewpoint direction is
 * classified. `frontAxis` points out of the target's front face; `upAxis` is the
 * world up used for the elevation. The right axis is derived, never declared, so
 * there is exactly one right-handed frame per declaration.
 */
function normalizeOrientation(value, path) {
  if (value === undefined || value === null) {
    const frontAxis = normalizeAxis([...DEFAULT_FRONT_AXIS], `${path}.frontAxis`);
    const upAxis = normalizeAxis([...DEFAULT_UP_AXIS], `${path}.upAxis`);
    return Object.freeze({ frontAxis, upAxis, rightAxis: normalizeAxis(cross(upAxis, frontAxis), `${path}.rightAxis`) });
  }
  requireObject(value, path, ['frontAxis', 'upAxis'], []);
  const frontAxis = normalizeAxis(requireVector3(value.frontAxis, `${path}.frontAxis`, { nonZero: true }), `${path}.frontAxis`);
  const upAxis = normalizeAxis(requireVector3(value.upAxis, `${path}.upAxis`, { nonZero: true }), `${path}.upAxis`);
  if (Math.abs(dot(frontAxis, upAxis)) > 0.999) fail('coverage.range', path, 'frontAxis and upAxis are nearly parallel');
  const rightAxis = normalizeAxis(cross(upAxis, frontAxis), `${path}.rightAxis`);
  return Object.freeze({ frontAxis, upAxis, rightAxis });
}

// ---------------------------------------------------------------------------------------------
// Target declarations
// ---------------------------------------------------------------------------------------------

function normalizeSurfaceSample(value, path, index) {
  requireObject(value, path, ['point', 'normal'], ['point']);
  const point = requireVector3(value.point, `${path}.point`);
  const normal = value.normal === undefined ? null : normalizeAxis(requireVector3(value.normal, `${path}.normal`, { nonZero: true }), `${path}.normal`);
  return Object.freeze({ sampleIndex: index, point, normal });
}

function normalizeBoundingBox(value, path) {
  requireObject(value, path, ['min', 'max'], ['min', 'max']);
  const minimum = requireVector3(value.min, `${path}.min`);
  const maximum = requireVector3(value.max, `${path}.max`);
  for (let axis = 0; axis < 3; axis += 1) {
    if (!(minimum[axis] < maximum[axis])) fail('coverage.range', `${path}`, 'min must be strictly below max on every axis');
  }
  return Object.freeze({ min: minimum, max: maximum });
}

function normalizeTarget(value, path) {
  requireObject(
    value,
    path,
    ['targetId', 'objectName', 'orientation', 'sampleCount', 'requiredVisibleRatio', 'requiredViewDirectionTypes', 'surfaceSamples', 'boundingBox'],
    ['targetId', 'objectName', 'sampleCount', 'requiredVisibleRatio', 'requiredViewDirectionTypes'],
  );
  const targetId = requireIdentifier(value.targetId, `${path}.targetId`);
  const objectName = requireName(value.objectName, `${path}.objectName`);
  const orientation = normalizeOrientation(value.orientation, `${path}.orientation`);
  const sampleCount = requireInteger(value.sampleCount, `${path}.sampleCount`, { min: 8, max: LIMITS.surfaceSamples });
  const requiredVisibleRatio = requireNumber(value.requiredVisibleRatio, `${path}.requiredVisibleRatio`, {
    exclusiveMin: 0,
    max: 1,
  });
  const requiredViewDirectionTypes = normalizeDirectionList(value.requiredViewDirectionTypes, `${path}.requiredViewDirectionTypes`);
  let surfaceSamples = null;
  if (value.surfaceSamples !== undefined && value.surfaceSamples !== null) {
    const list = requireArray(value.surfaceSamples, `${path}.surfaceSamples`, 1, LIMITS.surfaceSamples);
    surfaceSamples = list.map((entry, index) => normalizeSurfaceSample(entry, `${path}.surfaceSamples[${index}]`, index));
    if (surfaceSamples.length !== sampleCount) {
      fail('coverage.sample-count', `${path}.surfaceSamples`, `declares ${surfaceSamples.length} points but sampleCount is ${sampleCount}`);
    }
  }
  const boundingBox = value.boundingBox === undefined ? null : normalizeBoundingBox(value.boundingBox, `${path}.boundingBox`);
  return Object.freeze({ targetId, objectName, orientation, sampleCount, requiredVisibleRatio, requiredViewDirectionTypes, surfaceSamples, boundingBox });
}

// ---------------------------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------------------------

function normalizeControlPoint(value, path, index) {
  requireObject(value, path, ['controlPointType', 'point'], ['controlPointType', 'point']);
  if (typeof value.controlPointType !== 'string' || !ROUTE_CONTROL_POINT_TYPES.includes(value.controlPointType)) {
    fail('coverage.enum', `${path}.controlPointType`, `must be one of ${ROUTE_CONTROL_POINT_TYPES.join(', ')}`);
  }
  const point = requireVector3(value.point, `${path}.point`);
  return Object.freeze({ index, controlPointType: value.controlPointType, point });
}

/**
 * A route is an ordered polyline with semantic control points. The first control
 * point is the entry, the last is the arrival; interior points are turns or
 * approach anchors. Curvature is measured from the polyline itself by the
 * candidate proposer, never declared, so "a turn" is a geometric fact.
 */
function normalizeRoute(value, path) {
  if (value === undefined || value === null) return null;
  requireObject(value, path, ['routeId', 'controlPoints'], ['routeId', 'controlPoints']);
  const routeId = requireIdentifier(value.routeId, `${path}.routeId`);
  const list = requireArray(value.controlPoints, `${path}.controlPoints`, 2, LIMITS.routeControlPoints);
  const controlPoints = list.map((entry, index) => normalizeControlPoint(entry, `${path}.controlPoints[${index}]`, index));
  if (controlPoints[0].controlPointType !== 'Entry') fail('coverage.route-shape', `${path}.controlPoints[0]`, 'must be the Entry control point');
  if (controlPoints[controlPoints.length - 1].controlPointType !== 'Arrival') {
    fail('coverage.route-shape', `${path}.controlPoints[${controlPoints.length - 1}]`, 'must be the Arrival control point');
  }
  for (const point of controlPoints.slice(1, -1)) {
    if (point.controlPointType !== 'Turn' && point.controlPointType !== 'Approach') {
      fail('coverage.route-shape', `${path}.controlPoints[${point.index}]`, 'an interior control point must be Turn or Approach');
    }
  }
  return Object.freeze({ routeId, controlPoints });
}

// ---------------------------------------------------------------------------------------------
// Observation records and camera poses
// ---------------------------------------------------------------------------------------------

function normalizeOptics(value, path) {
  const focalLengthMm = requireNumber(value.focalLengthMm, `${path}.focalLengthMm`, { exclusiveMin: 0, max: 10000 });
  const sensorWidthMm = requireNumber(value.sensorWidthMm, `${path}.sensorWidthMm`, { exclusiveMin: 0, max: 1000 });
  const sensorHeightMm =
    value.sensorHeightMm === undefined
      ? 24
      : requireNumber(value.sensorHeightMm, `${path}.sensorHeightMm`, { exclusiveMin: 0, max: 1000 });
  if (typeof value.sensorFitType !== 'string' || !SENSOR_FIT_TYPES.includes(value.sensorFitType)) {
    fail('coverage.enum', `${path}.sensorFitType`, `must be one of ${SENSOR_FIT_TYPES.join(', ')}`);
  }
  const clipStart = requireNumber(value.clipStart, `${path}.clipStart`, { exclusiveMin: 0, max: 1e7 });
  const clipEnd = requireNumber(value.clipEnd, `${path}.clipEnd`, { exclusiveMin: 0, max: 1e9 });
  if (!(clipEnd > clipStart)) fail('coverage.range', `${path}.clipEnd`, 'must be greater than clipStart');
  return { focalLengthMm, sensorWidthMm, sensorHeightMm, sensorFitType: value.sensorFitType, clipStart, clipEnd };
}

function normalizeCameraPose(value, path) {
  requireObject(
    value,
    path,
    ['location', 'lookAtPoint', 'upVector', 'focalLengthMm', 'sensorWidthMm', 'sensorHeightMm', 'sensorFitType', 'clipStart', 'clipEnd'],
    ['location', 'lookAtPoint', 'focalLengthMm', 'sensorWidthMm', 'sensorFitType', 'clipStart', 'clipEnd'],
  );
  const location = requireVector3(value.location, `${path}.location`);
  const lookAtPoint = requireVector3(value.lookAtPoint, `${path}.lookAtPoint`);
  const forward = [lookAtPoint[0] - location[0], lookAtPoint[1] - location[1], lookAtPoint[2] - location[2]];
  if (vectorLength(forward) < 1e-6) fail('coverage.range', `${path}.lookAtPoint`, 'must differ from location');
  const upVector = normalizeAxis(
    value.upVector === undefined ? [...DEFAULT_UP_AXIS] : requireVector3(value.upVector, `${path}.upVector`, { nonZero: true }),
    `${path}.upVector`,
  );
  const forwardUnit = normalizeAxis(forward, `${path}.lookAtPoint`);
  if (Math.abs(dot(forwardUnit, upVector)) > 0.999) fail('coverage.range', `${path}.upVector`, 'is nearly parallel to the view direction');
  return Object.freeze({ location, lookAtPoint, upVector, ...normalizeOptics(value, path) });
}

/**
 * The optics a supplementary viewpoint is posed with. A proposal has to name a
 * real focal length, sensor and clip range; inventing "a sensible default"
 * inside the proposer would make the proposal impossible to reproduce, so the
 * request either declares this block or the proposer borrows the optics of an
 * existing observation.
 */
function normalizeCandidateCamera(value, path) {
  requireObject(
    value,
    path,
    ['focalLengthMm', 'sensorWidthMm', 'sensorHeightMm', 'sensorFitType', 'clipStart', 'clipEnd', 'resolution'],
    ['focalLengthMm', 'sensorWidthMm', 'sensorFitType', 'clipStart', 'clipEnd', 'resolution'],
  );
  return Object.freeze({ ...normalizeOptics(value, path), resolution: normalizeResolution(value.resolution, `${path}.resolution`) });
}

function normalizeResolution(value, path) {
  requireObject(value, path, ['width', 'height'], ['width', 'height']);
  const width = requireInteger(value.width, `${path}.width`, { min: 1, max: 16384 });
  const height = requireInteger(value.height, `${path}.height`, { min: 1, max: 16384 });
  return Object.freeze({ width, height });
}

function normalizeRouteProgress(value, path, route) {
  requireObject(value, path, ['controlPointIndex', 'controlPointType'], ['controlPointIndex', 'controlPointType']);
  if (route === null) fail('coverage.route-progress', path, 'requires the request to declare a route');
  const controlPointIndex = requireInteger(value.controlPointIndex, `${path}.controlPointIndex`, {
    min: 0,
    max: route.controlPoints.length - 1,
  });
  const controlPoint = route.controlPoints[controlPointIndex];
  if (value.controlPointType !== controlPoint.controlPointType) {
    fail(
      'coverage.route-progress',
      `${path}.controlPointType`,
      `does not match the route control point (${controlPoint.controlPointType})`,
    );
  }
  return Object.freeze({ controlPointIndex, controlPointType: controlPoint.controlPointType });
}

function normalizeObservation(value, path, route) {
  requireObject(
    value,
    path,
    [
      'observationId',
      'cameraName',
      'cameraPose',
      'frameSceneRevisionDigest',
      'arrivalEventSucceeded',
      'resolution',
      'framePath',
      'renderedFrameSha256',
      'routeProgress',
    ],
    ['observationId', 'frameSceneRevisionDigest', 'arrivalEventSucceeded', 'resolution'],
  );
  const observationId = requireIdentifier(value.observationId, `${path}.observationId`);
  const cameraName = value.cameraName === undefined || value.cameraName === null ? null : requireName(value.cameraName, `${path}.cameraName`);
  const cameraPose = value.cameraPose === undefined || value.cameraPose === null ? null : normalizeCameraPose(value.cameraPose, `${path}.cameraPose`);
  if (cameraName === null && cameraPose === null) {
    fail('coverage.observation-source', path, 'needs a cameraName (measured in the project) or a cameraPose (declared)');
  }
  const frameSceneRevisionDigest = requireDigest(value.frameSceneRevisionDigest, `${path}.frameSceneRevisionDigest`);
  const arrivalEventSucceeded = requireBoolean(value.arrivalEventSucceeded, `${path}.arrivalEventSucceeded`);
  const resolution = normalizeResolution(value.resolution, `${path}.resolution`);
  const framePath = value.framePath === undefined || value.framePath === null ? null : requireName(value.framePath, `${path}.framePath`);
  const renderedFrameSha256 =
    value.renderedFrameSha256 === undefined || value.renderedFrameSha256 === null
      ? null
      : requireDigest(value.renderedFrameSha256, `${path}.renderedFrameSha256`);
  const routeProgress =
    value.routeProgress === undefined || value.routeProgress === null
      ? null
      : normalizeRouteProgress(value.routeProgress, `${path}.routeProgress`, route);
  return Object.freeze({
    observationId,
    cameraName,
    cameraPose,
    frameSceneRevisionDigest,
    arrivalEventSucceeded,
    resolution,
    framePath,
    renderedFrameSha256,
    routeProgress,
  });
}

// ---------------------------------------------------------------------------------------------
// Coverage policy
// ---------------------------------------------------------------------------------------------

function normalizePolicy(value, path) {
  requireObject(
    value,
    path,
    [
      'minimumObservationCount',
      'minimumAngularSeparationDegrees',
      'minimumVisibleRatio',
      'minimumUsableViewVisibleRatio',
      'maximumUsableViewOccludedRatio',
      'forbidSingleImageCoverage',
      'minimumScreenFraction',
      'candidateFillFraction',
      'maximumProposalCount',
    ],
    [
      'minimumObservationCount',
      'minimumAngularSeparationDegrees',
      'minimumVisibleRatio',
      'minimumUsableViewVisibleRatio',
      'maximumUsableViewOccludedRatio',
      'forbidSingleImageCoverage',
      'minimumScreenFraction',
      'candidateFillFraction',
      'maximumProposalCount',
    ],
  );
  const minimumObservationCount = requireInteger(value.minimumObservationCount, `${path}.minimumObservationCount`, {
    min: 2,
    max: LIMITS.proposedObservations,
  });
  const minimumAngularSeparationDegrees = requireNumber(value.minimumAngularSeparationDegrees, `${path}.minimumAngularSeparationDegrees`, {
    exclusiveMin: 0,
    max: 180,
  });
  const minimumVisibleRatio = requireNumber(value.minimumVisibleRatio, `${path}.minimumVisibleRatio`, { exclusiveMin: 0, max: 1 });
  const minimumUsableViewVisibleRatio = requireNumber(value.minimumUsableViewVisibleRatio, `${path}.minimumUsableViewVisibleRatio`, {
    exclusiveMin: 0,
    max: 1,
  });
  const maximumUsableViewOccludedRatio = requireNumber(value.maximumUsableViewOccludedRatio, `${path}.maximumUsableViewOccludedRatio`, {
    min: 0,
    max: 1,
  });
  if (value.forbidSingleImageCoverage !== true) {
    fail(
      'coverage.single-image',
      `${path}.forbidSingleImageCoverage`,
      'must be true: a single frame is never accepted as coverage, so this cannot be switched off',
    );
  }
  const minimumScreenFraction = requireNumber(value.minimumScreenFraction, `${path}.minimumScreenFraction`, {
    exclusiveMin: 0,
    max: 1,
  });
  const candidateFillFraction = requireNumber(value.candidateFillFraction, `${path}.candidateFillFraction`, {
    exclusiveMin: 0.01,
    max: 1,
  });
  const maximumProposalCount = requireInteger(value.maximumProposalCount, `${path}.maximumProposalCount`, {
    min: 1,
    max: LIMITS.proposedObservations,
  });
  return Object.freeze({
    minimumObservationCount,
    minimumAngularSeparationDegrees,
    minimumVisibleRatio,
    minimumUsableViewVisibleRatio,
    maximumUsableViewOccludedRatio,
    forbidSingleImageCoverage: true,
    minimumScreenFraction,
    candidateFillFraction,
    maximumProposalCount,
  });
}

// ---------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------

/**
 * Validate and normalise a coverage request.
 *
 * `options.allowMeasuredSceneRevision` lets the Blender entry point accept a
 * `sceneRevisionDigest` of `null`: the measurement process hashes the real scene
 * first, and only then can any observation be judged. The pure geometry kernel
 * never allows it, because it has no scene to hash.
 */
export function normalizeCoverageRequest(value, options = {}) {
  const path = options.path ?? '$';
  requireObject(
    value,
    path,
    ['requestVersion', 'requestName', 'sceneRevisionDigest', 'targets', 'route', 'observations', 'coveragePolicy', 'candidateCamera'],
    ['requestVersion', 'sceneRevisionDigest', 'targets', 'observations', 'coveragePolicy'],
  );
  if (value.requestVersion !== COVERAGE_SCHEMA_VERSION) {
    fail('coverage.version', `${path}.requestVersion`, `must be ${COVERAGE_SCHEMA_VERSION}`);
  }
  let requestName = null;
  if (value.requestName !== undefined && value.requestName !== null) {
    requestName = requireName(value.requestName, `${path}.requestName`);
  }
  let sceneRevisionDigest;
  if (value.sceneRevisionDigest === null && options.allowMeasuredSceneRevision === true) {
    sceneRevisionDigest = null;
  } else {
    sceneRevisionDigest = requireDigest(value.sceneRevisionDigest, `${path}.sceneRevisionDigest`);
  }
  const targetList = requireArray(value.targets, `${path}.targets`, 1, LIMITS.targets);
  const targets = targetList.map((entry, index) => normalizeTarget(entry, `${path}.targets[${index}]`));
  const targetIds = new Set();
  for (const target of targets) {
    if (targetIds.has(target.targetId)) fail('coverage.duplicate', `${path}.targets`, `repeats targetId ${target.targetId}`);
    targetIds.add(target.targetId);
  }
  const route = normalizeRoute(value.route, `${path}.route`);
  const observationList = requireArray(value.observations, `${path}.observations`, 0, LIMITS.observations);
  const observations = observationList.map((entry, index) => normalizeObservation(entry, `${path}.observations[${index}]`, route));
  const observationIds = new Set();
  for (const observation of observations) {
    if (observationIds.has(observation.observationId)) {
      fail('coverage.duplicate', `${path}.observations`, `repeats observationId ${observation.observationId}`);
    }
    observationIds.add(observation.observationId);
  }
  const coveragePolicy = normalizePolicy(value.coveragePolicy, `${path}.coveragePolicy`);
  const candidateCamera =
    value.candidateCamera === undefined || value.candidateCamera === null
      ? null
      : normalizeCandidateCamera(value.candidateCamera, `${path}.candidateCamera`);

  return Object.freeze({
    requestVersion: COVERAGE_SCHEMA_VERSION,
    requestName,
    sceneRevisionDigest,
    targets: Object.freeze(targets),
    route,
    observations: Object.freeze(observations),
    coveragePolicy,
    candidateCamera,
  });
}

/** The visible-ratio a target actually has to reach: the stricter of the two declarations. */
export function effectiveRequiredVisibleRatio(target, policy) {
  return Math.max(target.requiredVisibleRatio, policy.minimumVisibleRatio);
}

// ---------------------------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------------------------

export function computeCoveragePolicyDigest(policy) {
  return canonicalDigest(policy);
}

export function computeCameraPoseDigest(pose) {
  if (pose === null || pose === undefined) return null;
  return canonicalDigest(pose);
}

export function computeObservationDigest(observation) {
  return canonicalDigest(observation);
}

export function computeCoverageRequestDigest(request) {
  return canonicalDigest(request);
}

export function computeSamplesDigest(samples) {
  return canonicalDigest(samples.map((sample) => ({ point: sample.point, normal: sample.normal })));
}
