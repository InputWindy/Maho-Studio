// Input contract for merged geometry inspection (work order C15).
//
// The inspection answers one question: does the merged scene still leave a physically
// passable corridor, and do the declared part interfaces still join? It answers it from
// triangles, tolerances and classifications only, so the same document drives the pure
// Node kernel and the independent Blender process.
//
// Everything here is a *contract*, not a heuristic:
//
//   unitSystem, lengthUnitType, scaleLength   one coherent unit statement; a document that
//                                             disagrees with itself is refused, never rescaled;
//   upAxis                                    the declared world up direction, so a rotated
//                                             scene is inspected in its own frame instead of
//                                             silently assuming +Z;
//   objects[]                                 triangles in local units, exactly as stored;
//   objectClassifications[]                   one explicit `collisionClassType` per object;
//   routes[]                                  the passable polylines with width, clearance,
//                                             densification rules and support tolerances;
//   interfaces[]                              the declared part joints with their tolerances.
//
// An object that the classification list does not cover is never assumed solid and never
// silently ignored: it is reported as `UnclassifiedObject` and the coverage report loses its
// claim of completeness.

export const INSPECTION_SCHEMA_VERSION = '1.0.0';

/**
 * The physical meaning of an object. There is no fifth, implicit category: a scene object
 * that is not declared here is unknown, and unknown is reported.
 */
export const COLLISION_CLASS_TYPES = Object.freeze([
  'WalkableSupport',
  'SolidObstacle',
  'VisualOnlyVolume',
  'PassThroughTrigger',
]);

export const LENGTH_UNIT_TYPES = Object.freeze(['meter', 'centimeter', 'millimeter', 'foot', 'inch']);

/** Metres per one unit of the named length unit. */
export const METERS_PER_LENGTH_UNIT = Object.freeze({
  meter: 1,
  centimeter: 0.01,
  millimeter: 0.001,
  foot: 0.3048,
  inch: 0.0254,
});

export const UNIT_SYSTEM_OF_LENGTH_UNIT = Object.freeze({
  meter: 'METRIC',
  centimeter: 'METRIC',
  millimeter: 'METRIC',
  foot: 'IMPERIAL',
  inch: 'IMPERIAL',
});

export const FINDING_SEVERITY_TYPES = Object.freeze(['Error', 'Warning']);

/**
 * Every finding the kernel can raise. The centreline tier and the full volume tier share
 * `ClearanceIntrusion` and are told apart by `detailType`, because they are two measurement
 * layers over one physical defect.
 */
export const FINDING_CODE_TYPES = Object.freeze([
  'ClearanceIntrusion',
  'SupportGap',
  'SeamGap',
  'SeamStep',
  'SeamInterpenetration',
  'UnclassifiedObject',
  'ClassificationTargetMissing',
]);

export const INSPECTION_VERDICT_TYPES = Object.freeze(['Pass', 'Indeterminate', 'Fail']);

/** Where a density increase came from. Recorded so coverage can be audited. */
export const DENSIFICATION_REASON_TYPES = Object.freeze(['BaseSpacing', 'Curvature', 'Slope', 'Interface']);

export class InspectionValidationError extends Error {
  constructor(code, path, message) {
    super(`${code} at ${path}: ${message}`);
    this.name = 'InspectionValidationError';
    this.code = code;
    this.path = path;
    this.diagnostics = [{ code, path, message }];
  }
}

function fail(code, path, message) {
  throw new InspectionValidationError(code, path, message);
}

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalObject(value, allowed, path) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) fail('InspectionSchema', path, 'must be an object');
  exactFields(value, allowed, [], path);
  return value;
}

function exactFields(value, allowed, required, path) {
  if (!isPlainObject(value)) fail('InspectionSchema', path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('InspectionSchema', `${path}.${key}`, 'is not a field of this contract');
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail('InspectionSchema', `${path}.${key}`, 'is required');
  }
}

function text(value, path, options = {}) {
  if (typeof value !== 'string') fail('InspectionSchema', path, 'must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) fail('InspectionSchema', path, 'must not be empty');
  if (trimmed.length !== value.length) fail('InspectionSchema', path, 'must not have surrounding whitespace');
  const maximum = options.maximum ?? 256;
  if (value.length > maximum) fail('InspectionSchema', path, `must be at most ${maximum} characters`);
  return value;
}

function finiteNumber(value, path, options = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('InspectionSchema', path, 'must be a finite number');
  }
  if (options.positive === true && !(value > 0)) fail('InspectionSchema', path, 'must be greater than zero');
  if (options.nonNegative === true && value < 0) fail('InspectionSchema', path, 'must not be negative');
  if (options.exclusiveMinimum !== undefined && !(value > options.exclusiveMinimum)) {
    fail('InspectionSchema', path, `must be greater than ${options.exclusiveMinimum}`);
  }
  if (options.maximum !== undefined && value > options.maximum) {
    fail('InspectionSchema', path, `must be at most ${options.maximum}`);
  }
  return value;
}

function vector3(value, path) {
  if (!Array.isArray(value) || value.length !== 3) fail('InspectionSchema', path, 'must be an array of three numbers');
  return value.map((entry, index) => finiteNumber(entry, `${path}[${index}]`));
}

function unitVector3(value, path) {
  const vector = vector3(value, path);
  const magnitude = Math.hypot(vector[0], vector[1], vector[2]);
  if (!(magnitude > 0)) fail('InspectionSchema', path, 'must not be the zero vector');
  if (Math.abs(magnitude - 1) > 1e-6) fail('InspectionSchema', path, `must be a unit vector (length ${magnitude})`);
  return vector;
}

function listOf(value, path) {
  if (!Array.isArray(value)) fail('InspectionSchema', path, 'must be an array');
  return value;
}

function uniqueBy(entries, keyOf, path) {
  const seen = new Set();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (seen.has(key)) fail('InspectionSchema', path, `declares "${key}" more than once`);
    seen.add(key);
  }
  return entries;
}

function trianglesOf(value, path) {
  const triangles = listOf(value, path);
  if (triangles.length === 0) fail('InspectionSchema', path, 'must declare at least one triangle');
  return triangles.map((triangle, index) => {
    const where = `${path}[${index}]`;
    if (!Array.isArray(triangle) || triangle.length !== 3) fail('InspectionSchema', where, 'must be three vertices');
    return triangle.map((vertex, vertexIndex) => vector3(vertex, `${where}[${vertexIndex}]`));
  });
}

function normalizeUnit(document) {
  const unitSystem = document.unitSystem;
  if (unitSystem !== 'METRIC' && unitSystem !== 'IMPERIAL') {
    fail('InspectionSchema', 'unitSystem', 'must be "METRIC" or "IMPERIAL"; a unitless scene has no physical clearance');
  }
  const lengthUnitType = document.lengthUnitType;
  if (!LENGTH_UNIT_TYPES.includes(lengthUnitType)) {
    fail('InspectionSchema', 'lengthUnitType', `must be one of ${LENGTH_UNIT_TYPES.join(', ')}`);
  }
  const scaleLength = finiteNumber(document.scaleLength, 'scaleLength', { positive: true, maximum: 1e6 });
  const metersPerUnit = METERS_PER_LENGTH_UNIT[lengthUnitType];
  const expectedSystem = UNIT_SYSTEM_OF_LENGTH_UNIT[lengthUnitType];
  // The three unit statements must agree. A document that says "METRIC" and also says
  // "inch" is not resolved in favour of either one: it is refused, because every tolerance
  // in the document is relative to that scale.
  if (expectedSystem !== unitSystem) {
    fail('UnitContractMismatch', 'unitSystem', `"${unitSystem}" cannot carry the length unit "${lengthUnitType}"`);
  }
  if (Math.abs(metersPerUnit - scaleLength) > 1e-9 * Math.max(metersPerUnit, scaleLength)) {
    fail(
      'UnitContractMismatch',
      'scaleLength',
      `"${lengthUnitType}" means ${metersPerUnit} metres per unit, but scaleLength is ${scaleLength}`,
    );
  }
  return { unitSystem, lengthUnitType, scaleLength, metersPerUnit };
}

function normalizeSampling(value, path) {
  const sampling = optionalObject(value, ['maxSpacing', 'minimumSpacing', 'maxLateralSpacing', 'maxTurnAngle', 'maxSlopeChange'], path);
  const normalized = {
    maxSpacing: finiteNumber(sampling.maxSpacing, `${path}.maxSpacing`, { positive: true }),
    minimumSpacing: finiteNumber(sampling.minimumSpacing, `${path}.minimumSpacing`, { positive: true }),
    maxLateralSpacing: finiteNumber(sampling.maxLateralSpacing, `${path}.maxLateralSpacing`, { positive: true }),
    maxTurnAngle: finiteNumber(sampling.maxTurnAngle, `${path}.maxTurnAngle`, { positive: true, maximum: Math.PI }),
    maxSlopeChange: finiteNumber(sampling.maxSlopeChange, `${path}.maxSlopeChange`, { positive: true, maximum: Math.PI }),
  };
  if (normalized.minimumSpacing > normalized.maxSpacing) {
    fail('InspectionSchema', `${path}.minimumSpacing`, 'must not exceed maxSpacing');
  }
  return normalized;
}

function normalizeRoutes(value) {
  const routes = listOf(value, 'routes');
  return uniqueBy(
    routes.map((entry, index) => {
      const where = `routes[${index}]`;
      exactFields(entry, ['routeId', 'description', 'points', 'width', 'clearanceHeight', 'sampling', 'tolerances'], ['routeId', 'points', 'width', 'clearanceHeight', 'sampling', 'tolerances'], where);
      const points = listOf(entry.points, `${where}.points`);
      if (points.length < 2) fail('InspectionSchema', `${where}.points`, 'must declare at least two points');
      const tolerances = optionalObject(entry.tolerances, ['supportSearchDepth', 'supportHeightTolerance'], `${where}.tolerances`);
      return {
        routeId: text(entry.routeId, `${where}.routeId`),
        description: entry.description === undefined ? null : text(entry.description, `${where}.description`),
        points: points.map((point, pointIndex) => vector3(point, `${where}.points[${pointIndex}]`)),
        width: finiteNumber(entry.width, `${where}.width`, { positive: true }),
        clearanceHeight: finiteNumber(entry.clearanceHeight, `${where}.clearanceHeight`, { positive: true }),
        sampling: normalizeSampling(entry.sampling, `${where}.sampling`),
        tolerances: {
          supportSearchDepth: finiteNumber(tolerances.supportSearchDepth, `${where}.tolerances.supportSearchDepth`, { positive: true }),
          supportHeightTolerance: finiteNumber(tolerances.supportHeightTolerance, `${where}.tolerances.supportHeightTolerance`, { nonNegative: true }),
        },
      };
    }),
    (route) => route.routeId,
    'routes',
  );
}

function normalizeSideObjectIds(value, path) {
  const sides = optionalObject(value, ['a', 'b'], path);
  const normalizeSide = (list, label) => {
    const entries = listOf(list, `${path}.${label}`);
    if (entries.length === 0) fail('InspectionSchema', `${path}.${label}`, 'must name at least one object');
    return uniqueBy(
      entries.map((entry, index) => text(entry, `${path}.${label}[${index}]`)),
      (entry) => entry,
      `${path}.${label}`,
    );
  };
  return { a: normalizeSide(sides.a, 'a'), b: normalizeSide(sides.b, 'b') };
}

function normalizeInterfaces(value) {
  const interfaces = listOf(value, 'interfaces');
  return uniqueBy(
    interfaces.map((entry, index) => {
      const where = `interfaces[${index}]`;
      exactFields(
        entry,
        ['interfaceId', 'description', 'position', 'normal', 'spanDirection', 'span', 'probeDepth', 'sideObjectIds', 'sampling', 'tolerances'],
        ['interfaceId', 'position', 'normal', 'spanDirection', 'span', 'probeDepth', 'sideObjectIds', 'sampling', 'tolerances'],
        where,
      );
      const normal = unitVector3(entry.normal, `${where}.normal`);
      const spanDirection = unitVector3(entry.spanDirection, `${where}.spanDirection`);
      const dot = normal[0] * spanDirection[0] + normal[1] * spanDirection[1] + normal[2] * spanDirection[2];
      // The two axes of the seam frame must be orthogonal, because the gap and the step are
      // measured on them separately. A skewed frame would mix the two measurements.
      if (Math.abs(dot) > 1e-6) {
        fail('InterfaceAxes', `${where}.spanDirection`, `must be perpendicular to normal (dot ${dot})`);
      }
      const sampling = optionalObject(entry.sampling, ['maxSpacing', 'minimumSpacing'], `${where}.sampling`);
      const tolerances = optionalObject(entry.tolerances, ['gap', 'step', 'interpenetration'], `${where}.tolerances`);
      const sideObjectIds = normalizeSideObjectIds(entry.sideObjectIds, `${where}.sideObjectIds`);
      const overlap = sideObjectIds.a.filter((objectId) => sideObjectIds.b.includes(objectId));
      // A joint is between two members. Naming the same member on both sides is a contract
      // error, not a joint that is "very well connected".
      if (overlap.length > 0) {
        fail('InspectionSchema', `${where}.sideObjectIds`, `names "${overlap[0]}" on both sides`);
      }
      return {
        interfaceId: text(entry.interfaceId, `${where}.interfaceId`),
        description: entry.description === undefined ? null : text(entry.description, `${where}.description`),
        position: vector3(entry.position, `${where}.position`),
        normal,
        spanDirection,
        span: finiteNumber(entry.span, `${where}.span`, { positive: true }),
        probeDepth: finiteNumber(entry.probeDepth, `${where}.probeDepth`, { positive: true }),
        sideObjectIds,
        sampling: {
          maxSpacing: finiteNumber(sampling.maxSpacing, `${where}.sampling.maxSpacing`, { positive: true }),
          minimumSpacing: finiteNumber(sampling.minimumSpacing, `${where}.sampling.minimumSpacing`, { positive: true }),
        },
        tolerances: {
          gap: finiteNumber(tolerances.gap, `${where}.tolerances.gap`, { nonNegative: true }),
          step: finiteNumber(tolerances.step, `${where}.tolerances.step`, { nonNegative: true }),
          interpenetration: finiteNumber(tolerances.interpenetration, `${where}.tolerances.interpenetration`, { nonNegative: true }),
        },
      };
    }),
    (entry) => entry.interfaceId,
    'interfaces',
  );
}

function normalizeClassifications(value) {
  const classifications = listOf(value, 'objectClassifications');
  return uniqueBy(
    classifications.map((entry, index) => {
      const where = `objectClassifications[${index}]`;
      exactFields(entry, ['objectId', 'collisionClassType', 'reason'], ['objectId', 'collisionClassType'], where);
      if (!COLLISION_CLASS_TYPES.includes(entry.collisionClassType)) {
        fail('InspectionSchema', `${where}.collisionClassType`, `must be one of ${COLLISION_CLASS_TYPES.join(', ')}`);
      }
      return {
        objectId: text(entry.objectId, `${where}.objectId`),
        collisionClassType: entry.collisionClassType,
        reason: entry.reason === undefined ? null : text(entry.reason, `${where}.reason`),
      };
    }),
    (entry) => entry.objectId,
    'objectClassifications',
  );
}

function normalizeObjects(value) {
  if (value === undefined || value === null) return null;
  const objects = listOf(value, 'objects');
  return uniqueBy(
    objects.map((entry, index) => {
      const where = `objects[${index}]`;
      exactFields(entry, ['objectId', 'triangles', 'stableId'], ['objectId', 'triangles'], where);
      return {
        objectId: text(entry.objectId, `${where}.objectId`),
        stableId: entry.stableId === undefined || entry.stableId === null ? null : text(entry.stableId, `${where}.stableId`),
        triangles: trianglesOf(entry.triangles, `${where}.triangles`),
      };
    }),
    (entry) => entry.objectId,
    'objects',
  );
}

/**
 * Validate and normalise an inspection document.
 *
 * `options.requireObjects` is true for the pure triangle entry point and false for the
 * Blender entry point, where the triangles are extracted from the project instead. The
 * rest of the contract is identical, which is what lets the two sides be compared.
 */
export function validateInspectionDocument(document, options = {}) {
  if (!isPlainObject(document)) fail('InspectionSchema', 'inspection', 'must be an object');
  exactFields(
    document,
    ['inspectionVersion', 'inspectionId', 'unitSystem', 'lengthUnitType', 'scaleLength', 'upAxis', 'objects', 'objectClassifications', 'routes', 'interfaces'],
    ['inspectionVersion', 'inspectionId', 'unitSystem', 'lengthUnitType', 'scaleLength', 'upAxis', 'objectClassifications', 'routes'],
    'inspection',
  );
  if (document.inspectionVersion !== INSPECTION_SCHEMA_VERSION) {
    fail('InspectionVersion', 'inspection.inspectionVersion', `must be "${INSPECTION_SCHEMA_VERSION}"`);
  }
  const unit = normalizeUnit(document);
  const upAxis = unitVector3(document.upAxis, 'upAxis');
  const objects = normalizeObjects(document.objects);
  const requireObjects = options.requireObjects === true;
  if (requireObjects && (objects === null || objects.length === 0)) {
    fail('InspectionSchema', 'objects', 'the pure geometry entry point needs at least one object');
  }
  const routes = normalizeRoutes(document.routes);
  const interfaces = document.interfaces === undefined ? [] : normalizeInterfaces(document.interfaces);
  const classifications = normalizeClassifications(document.objectClassifications);
  return {
    inspectionVersion: INSPECTION_SCHEMA_VERSION,
    inspectionId: text(document.inspectionId, 'inspectionId'),
    unit,
    upAxis,
    objects,
    classifications,
    routes,
    interfaces,
  };
}

/**
 * Unit aware presentation of a metre value.
 *
 * The kernel computes in metres; every number it reports leaves through this presenter, so
 * a consumer never sees a bare number whose unit is unknown.
 */
export function createPresenter(unit) {
  const length = (meters) => ({
    unitType: unit.lengthUnitType,
    value: meters / unit.metersPerUnit,
    meters,
  });
  const point = (coordinates) => ({
    unitType: unit.lengthUnitType,
    value: coordinates.map((entry) => entry / unit.metersPerUnit),
    meters: [coordinates[0], coordinates[1], coordinates[2]],
  });
  return { unit, length, point };
}
