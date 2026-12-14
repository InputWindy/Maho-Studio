// Deterministic curve-sweep geometry kernel (plan version 1.0.0).
//
// This module is the whole computation of a sweep: path evaluation, adaptive
// flattening under a chordal deviation budget, arc-length reparameterisation,
// rotation minimising frames, curvature and self-intersection diagnostics, the
// repeated member placement table, the seam/interface report and the declarative
// verification of an independent Blender readback.
//
// It is pure. It never touches the file system, never reads a clock and never
// calls a random source, so the same plan document always produces the same
// numbers, in Node and in the Blender Python script that consumes the same
// contract.
//
// Algorithms and their provenance
// -------------------------------
// * Rotation minimising frames: Wang, Juettler, Zheng & Liu (2008), "Computation
//   of Rotation Minimizing Frames", ACM Transactions on Graphics 27(1), the
//   Double Reflection Method (Algorithm 1). The Frenet frame is not used: its
//   normal is undefined at an inflection and flips by pi across a reverse bend,
//   which is exactly the failure a ramp or an S-curve produces. The Double
//   Reflection Method transports the normal with two reflections per step and has
//   no such degeneracy.
// * Optional ZUpConstrained frame: the cross-section stays horizontal (road and
//   railing convention), with an explicit vertical-tangent degeneracy test
//   instead of a silent renormalisation.
// * Adaptive subdivision: recursive chord-height (sagitta) flatness test with a
//   turning-angle limit, the classic subdivision used by AGG 2.4
//   (`curve4_div` / `curve3_div`, Maxim Shemanarev) and by every tessellator that
//   has to bound its own error. The reported `maxChordDeviation` is measured, not
//   claimed: it is the distance from the curve to the emitted chord.
// * Arc length: cumulative chord tables plus binary-search inverse lookup, the
//   same construction as Unreal's `USplineComponent` reparameterisation table and
//   OpenCASCADE's `GCPnts_AbscissaPoint`.
// * Centripetal Catmull-Rom: Yuksel, Schaefer & Keyser (2011), "Parameterization
//   and Applications of Catmull-Rom Curves", which removes the cusps and
//   self-intersections of the uniform parameterisation.
// * Curvature: discrete turning-angle estimate. A polyline corner has an infinite
//   analytic curvature (a Dirac measure), so the discrete estimate is the only one
//   that describes the geometry actually built.
// * Self-intersection: triangle/triangle overlap test after Moeller (1997), "A
//   Fast Triangle-Triangle Intersection Test", Journal of Graphics Tools 2(2),
//   applied to the swept quad strip with an AABB prune; closest distance between
//   two segments after Ericson, "Real-Time Collision Detection" (2005), 5.1.9.
//
// Every refusal is structured and names the offending segment and position. No
// control point is ever moved, clamped or dropped to make a plan succeed.

import { canonicalDigest } from '../../../sdk/index.mjs';

export const SWEEP_PLAN_VERSION = '1.0.0';
export const SWEEP_READBACK_VERSION = '1.0.0';
export const PATH_TYPES = Object.freeze(['Polyline', 'CatmullRom', 'CubicBezier']);
export const FRAME_MODE_TYPES = Object.freeze(['ParallelTransport', 'ZUpConstrained']);
export const ALIGNMENT_TYPES = Object.freeze(['CurveUp', 'WorldUp']);
export const CLOSED_TWIST_CORRECTION_TYPES = Object.freeze(['Distribute', 'None']);
export const MEMBER_TYPES = Object.freeze(['Box']);
export const UNIT_SYSTEMS = Object.freeze(['METRIC', 'IMPERIAL', 'NONE']);

export const SWEEP_ERROR_CODES = Object.freeze({
  planSchema: 'SweepPlanSchema',
  zeroLengthOrDegeneratePath: 'ZeroLengthOrDegeneratePath',
  curvatureExceedsProfileRadius: 'CurvatureExceedsProfileRadius',
  selfIntersectionDetected: 'SelfIntersectionDetected',
  verticalTangentDegeneracy: 'VerticalTangentDegeneracy',
  interfaceSeamDiscontinuity: 'InterfaceSeamDiscontinuity',
  degenerateProfile: 'DegenerateProfile',
  placementOutsidePath: 'PlacementOutsidePath',
  unsupportedPathType: 'UnsupportedPathType',
});

/** Thresholds the kernel applies when the plan does not override them. */
export const DEFAULT_TOLERANCES = Object.freeze({
  chordTolerance: 1e-3,
  angleToleranceRad: 0.15,
  seamAngleToleranceRad: 1e-4,
  seamPositionTolerance: 1e-4,
  // Blender stores mesh vertex coordinates and object matrices as single precision
  // floats, so a readback of a saved project can never be more accurate than about
  // 1e-7 relative. These budgets describe that measurement floor, not a modelling
  // tolerance: the kernel's own internal deviations are at machine precision.
  profileDeviationTolerance: 1e-5,
  frameAngleToleranceRad: 1e-4,
  placementAngleToleranceRad: 1e-3,
  placementPositionTolerance: 1e-4,
  arcLengthRelativeTolerance: 1e-3,
  memberDimensionTolerance: 1e-5,
});

const MAX_SUBDIVISION_DEPTH = 22;
const DEFAULT_SUBDIVISION_DEPTH = 16;
const DENSE_SAMPLES_PER_SEGMENT = 96;
const DEGENERATE_LENGTH = 1e-12;
const MAX_PLACEMENTS = 20000;
const CURVE_ID_MAX_BYTES = 48;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export class SweepPlanError extends TypeError {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'SweepPlanError';
    this.code = code;
    this.path = path;
    this.reason = message;
  }

  diagnostics() {
    return [{ code: this.code, severityType: 'Error', message: this.message }];
  }
}

function fail(code, path, message) {
  throw new SweepPlanError(code, path, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const hasOwn = Object.prototype.hasOwnProperty;

function exactFields(value, allowed, required, path, code = SWEEP_ERROR_CODES.planSchema) {
  if (!isPlainObject(value)) fail(code, path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code, `${path}.${key}`, `is not a member of ${path}`);
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail(code, `${path}.${key}`, 'is required');
  }
  return value;
}

function finiteNumber(value, path, options = {}) {
  const { minimum = null, maximum = null, code = SWEEP_ERROR_CODES.planSchema } = options;
  if (typeof value !== 'number' || typeof value === 'boolean') fail(code, path, 'must be a number');
  if (!Number.isFinite(value)) fail(code, path, 'must be finite');
  if (minimum !== null && value < minimum) fail(code, path, `must be at least ${minimum}`);
  if (maximum !== null && value > maximum) fail(code, path, `must be at most ${maximum}`);
  return value;
}

function positiveInteger(value, path, options = {}) {
  const { minimum = 1, maximum = 1e9, code = SWEEP_ERROR_CODES.planSchema } = options;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(code, path, 'must be an integer');
  if (value < minimum) fail(code, path, `must be at least ${minimum}`);
  if (value > maximum) fail(code, path, `must be at most ${maximum}`);
  return value;
}

function textField(value, path, options = {}) {
  const { maximumBytes = 64, code = SWEEP_ERROR_CODES.planSchema } = options;
  if (typeof value !== 'string' || value.length === 0) fail(code, path, 'must be a non-empty string');
  if (value !== value.trim()) fail(code, path, 'must not start or end with whitespace');
  if (/[\u0000-\u001f]/u.test(value)) fail(code, path, 'must not contain control characters');
  if (Buffer.byteLength(value, 'utf8') > maximumBytes) fail(code, path, `must not be longer than ${maximumBytes} UTF-8 bytes`);
  return value;
}

function vectorOf(value, path, length) {
  if (!Array.isArray(value) || value.length !== length) fail(SWEEP_ERROR_CODES.planSchema, path, `must be an array of ${length} numbers`);
  return value.map((entry, index) => finiteNumber(entry, `${path}[${index}]`));
}

function unitVector(value, path) {
  const vector = vectorOf(value, path, 3);
  const normalized = normalize(vector);
  if (normalized === null) fail(SWEEP_ERROR_CODES.planSchema, path, 'must be a non-zero vector');
  return normalized;
}

// ---------------------------------------------------------------------------------------------
// Vector arithmetic on `[x, y, z]` triples
// ---------------------------------------------------------------------------------------------

function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function subtract(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale(a, factor) {
  return [a[0] * factor, a[1] * factor, a[2] * factor];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function magnitude(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Normalise, or answer `null` when the vector is too short to carry a direction. */
function normalize(a) {
  const length = magnitude(a);
  if (!(length > 1e-12)) return null;
  return [a[0] / length, a[1] / length, a[2] / length];
}

function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

/** Angle in radians between two unit vectors, computed without `acos` cancellation. */
function angleBetween(a, b) {
  const cosine = clamp(dot(a, b), -1, 1);
  return Math.atan2(magnitude(cross(a, b)), cosine);
}

/** Rotate `vector` about the unit axis `axis` by `angle` radians (Rodrigues). */
function rotateAboutAxis(vector, axis, angle) {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const axisDotVector = dot(axis, vector);
  return add(add(scale(vector, cosine), scale(cross(axis, vector), sine)), scale(axis, axisDotVector * (1 - cosine)));
}

/** Distance from `point` to the segment `[a, b]`: the sagitta of that chord. */
export function distancePointToSegment(point, a, b) {
  const ab = subtract(b, a);
  const lengthSquared = dot(ab, ab);
  if (!(lengthSquared > 1e-24)) return distance(point, a);
  const t = clamp(dot(subtract(point, a), ab) / lengthSquared, 0, 1);
  return distance(point, add(a, scale(ab, t)));
}

/** Closest distance between two segments (Ericson, Real-Time Collision Detection, 5.1.9). */
export function segmentSegmentDistance(p1, q1, p2, q2) {
  const d1 = subtract(q1, p1);
  const d2 = subtract(q2, p2);
  const r = subtract(p1, p2);
  const a = dot(d1, d1);
  const e = dot(d2, d2);
  const f = dot(d2, r);
  let s;
  let t;
  if (a <= 1e-24 && e <= 1e-24) return distance(p1, p2);
  if (a <= 1e-24) {
    s = 0;
    t = clamp(f / e, 0, 1);
  } else {
    const c = dot(d1, r);
    if (e <= 1e-24) {
      t = 0;
      s = clamp(-c / a, 0, 1);
    } else {
      const b = dot(d1, d2);
      const denominator = a * e - b * b;
      s = denominator !== 0 ? clamp((b * f - c * e) / denominator, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = clamp((b - c) / a, 0, 1);
      }
    }
  }
  return distance(add(p1, scale(d1, s)), add(p2, scale(d2, t)));
}

/** Newell normal of a (possibly non planar) polygon ring. */
export function newellNormal(vertices) {
  let normal = [0, 0, 0];
  const count = vertices.length;
  for (let index = 0; index < count; index += 1) {
    const current = vertices[index];
    const next = vertices[(index + 1) % count];
    normal = [
      normal[0] + (current[1] - next[1]) * (current[2] + next[2]),
      normal[1] + (current[2] - next[2]) * (current[0] + next[0]),
      normal[2] + (current[0] - next[0]) * (current[1] + next[1]),
    ];
  }
  return normalize(normal);
}

function boundingBox(vertices) {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (const vertex of vertices) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (vertex[axis] < minimum[axis]) minimum[axis] = vertex[axis];
      if (vertex[axis] > maximum[axis]) maximum[axis] = vertex[axis];
    }
  }
  return { minimum, maximum };
}

function boxesOverlap(left, right) {
  for (let axis = 0; axis < 3; axis += 1) {
    if (left.minimum[axis] > right.maximum[axis] || right.minimum[axis] > left.maximum[axis]) return false;
  }
  return true;
}

function expandBox(box, margin) {
  return { minimum: box.minimum.map((value) => value - margin), maximum: box.maximum.map((value) => value + margin) };
}

// ---------------------------------------------------------------------------------------------
// Triangle / triangle overlap (Moeller 1997)
// ---------------------------------------------------------------------------------------------

function planeOf(triangle) {
  const normal = normalize(cross(subtract(triangle[1], triangle[0]), subtract(triangle[2], triangle[0])));
  if (normal === null) return null;
  return { normal, offset: -dot(normal, triangle[0]) };
}

function signedDistances(triangle, plane) {
  return triangle.map((vertex) => dot(plane.normal, vertex) + plane.offset);
}

const EDGE_INDEX_TABLE = [
  [0, 1],
  [1, 2],
  [2, 0],
];

/** Interval of one triangle's intersection with the plane/plane line (Moeller's `isect2`). */
function intervalAlongLine(triangle, distances, axis, line) {
  const result = [0, 0];
  let found = 0;
  for (let index = 0; index < 3; index += 1) {
    const left = EDGE_INDEX_TABLE[index][0];
    const right = EDGE_INDEX_TABLE[index][1];
    const dl = distances[left];
    const dr = distances[right];
    if (dl * dr < 0) {
      const t = dl / (dl - dr);
      result[found] = (triangle[left][axis] + (triangle[right][axis] - triangle[left][axis]) * t) / line[axis];
      found += 1;
    } else if (Math.abs(dl) <= 1e-14) {
      result[found] = triangle[left][axis] / line[axis];
      found += 1;
    }
    if (found === 2) break;
  }
  if (found < 2) return null;
  return result[0] <= result[1] ? [result[0], result[1]] : [result[1], result[0]];
}

function intervalsOverlap(left, right) {
  return !(left[1] < right[0] - 1e-12 || right[1] < left[0] - 1e-12);
}

function pointInTriangle2d(point, triangle) {
  const side = (a, b, c) => (a[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (a[1] - c[1]);
  const d1 = side(point, triangle[0], triangle[1]);
  const d2 = side(point, triangle[1], triangle[2]);
  const d3 = side(point, triangle[2], triangle[0]);
  const negative = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
  const positive = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
  return !(negative && positive);
}

function segmentsCross2d(a, b, c, d) {
  const orientation = (p, q, r) => {
    const value = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    return value > 1e-12 ? 1 : value < -1e-12 ? -1 : 0;
  };
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  return o1 !== o2 && o3 !== o4;
}

function coplanarTrianglesIntersect(left, right, plane) {
  // Project along the axis the normal leans on most, so the two remaining axes span
  // the plane with the largest possible area (a projection along a shallow axis would
  // squash the triangles and make the overlap test meaningless).
  const magnitudes = plane.normal.map((value) => Math.abs(value));
  let dropAxis = 0;
  if (magnitudes[1] > magnitudes[dropAxis]) dropAxis = 1;
  if (magnitudes[2] > magnitudes[dropAxis]) dropAxis = 2;
  const project = (triangle) => triangle.map((vertex) => {
    const result = [];
    for (let axis = 0; axis < 3; axis += 1) if (axis !== dropAxis) result.push(vertex[axis]);
    return result;
  });
  const left2d = project(left);
  const right2d = project(right);
  for (const point of right2d) if (pointInTriangle2d(point, left2d)) return true;
  for (const point of left2d) if (pointInTriangle2d(point, right2d)) return true;
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      if (segmentsCross2d(left2d[i], left2d[(i + 1) % 3], right2d[j], right2d[(j + 1) % 3])) return true;
    }
  }
  return false;
}

/**
 * True when two closed triangles share at least one point.
 *
 * Moeller's interval overlap test, with the coplanar special case answered by a 2D
 * polygon overlap test instead of `false`: a coplanar overlap is a real
 * intersection and must not be lost.
 */
export function trianglesIntersect(left, right) {
  const leftPlane = planeOf(left);
  const rightPlane = planeOf(right);
  if (leftPlane === null || rightPlane === null) return false;
  const leftDistances = signedDistances(left, rightPlane);
  if (leftDistances.every((value) => value > 1e-12) || leftDistances.every((value) => value < -1e-12)) return false;
  const rightDistances = signedDistances(right, leftPlane);
  if (rightDistances.every((value) => value > 1e-12) || rightDistances.every((value) => value < -1e-12)) return false;

  const line = cross(leftPlane.normal, rightPlane.normal);
  if (magnitude(line) <= 1e-12) {
    const coplanar = leftDistances.every((value) => Math.abs(value) <= 1e-9);
    if (!coplanar) return false;
    return coplanarTrianglesIntersect(left, right, leftPlane);
  }
  const axis = Math.abs(line[0]) >= Math.abs(line[1]) && Math.abs(line[0]) >= Math.abs(line[2]) ? 0 : Math.abs(line[1]) >= Math.abs(line[2]) ? 1 : 2;
  const leftInterval = intervalAlongLine(left, leftDistances, axis, line);
  const rightInterval = intervalAlongLine(right, rightDistances, axis, line);
  if (leftInterval === null || rightInterval === null) return false;
  return intervalsOverlap(leftInterval, rightInterval);
}

// ---------------------------------------------------------------------------------------------
// Plan validation
// ---------------------------------------------------------------------------------------------

/**
 * Validate and normalise a sweep plan.
 *
 * Throws `SweepPlanError` on a document that cannot be interpreted. Geometry that
 * is interpretable but impossible to sweep is *not* rejected here: it is reported
 * by `planCurveSweep` as a structured refusal, so the caller receives the
 * offending segment index and position.
 */
export function validateSweepPlan(plan) {
  exactFields(
    plan,
    [
      'planVersion', 'curveId', 'unitSystem', 'scaleLength', 'path', 'profile', 'frameModeType',
      'chordTolerance', 'angleToleranceRad', 'maxSubdivisionDepth', 'closedTwistCorrectionType',
      'seamAngleToleranceRad', 'seamPositionTolerance', 'repeatPlacements', 'startInterface', 'endInterface',
    ],
    ['curveId', 'path', 'profile', 'frameModeType'],
    'plan',
  );

  const planVersion = plan.planVersion ?? SWEEP_PLAN_VERSION;
  if (planVersion !== SWEEP_PLAN_VERSION) fail(SWEEP_ERROR_CODES.planSchema, 'plan.planVersion', `must be ${SWEEP_PLAN_VERSION}`);

  const curveId = textField(plan.curveId, 'plan.curveId', { maximumBytes: CURVE_ID_MAX_BYTES });
  if (!/^[A-Za-z0-9_.:-]+$/.test(curveId)) {
    fail(SWEEP_ERROR_CODES.planSchema, 'plan.curveId', 'must use only letters, digits, dot, colon, underscore or dash');
  }

  const unitSystem = plan.unitSystem ?? 'METRIC';
  if (!UNIT_SYSTEMS.includes(unitSystem)) fail(SWEEP_ERROR_CODES.planSchema, 'plan.unitSystem', `must be one of ${UNIT_SYSTEMS.join(', ')}`);
  const scaleLength = finiteNumber(plan.scaleLength ?? 1, 'plan.scaleLength', { minimum: 1e-9 });

  const path = validatePath(plan.path);
  const profile = validateProfile(plan.profile);

  const frameModeType = plan.frameModeType;
  if (!FRAME_MODE_TYPES.includes(frameModeType)) {
    fail(SWEEP_ERROR_CODES.planSchema, 'plan.frameModeType', `must be one of ${FRAME_MODE_TYPES.join(', ')}`);
  }

  const chordTolerance = finiteNumber(plan.chordTolerance ?? DEFAULT_TOLERANCES.chordTolerance, 'plan.chordTolerance', { minimum: 1e-9 });
  const angleToleranceRad = finiteNumber(plan.angleToleranceRad ?? DEFAULT_TOLERANCES.angleToleranceRad, 'plan.angleToleranceRad', {
    minimum: 1e-9,
    maximum: Math.PI,
  });
  const maxSubdivisionDepth = positiveInteger(plan.maxSubdivisionDepth ?? DEFAULT_SUBDIVISION_DEPTH, 'plan.maxSubdivisionDepth', {
    minimum: 1,
    maximum: MAX_SUBDIVISION_DEPTH,
  });
  const closedTwistCorrectionType = plan.closedTwistCorrectionType ?? 'Distribute';
  if (!CLOSED_TWIST_CORRECTION_TYPES.includes(closedTwistCorrectionType)) {
    fail(SWEEP_ERROR_CODES.planSchema, 'plan.closedTwistCorrectionType', `must be one of ${CLOSED_TWIST_CORRECTION_TYPES.join(', ')}`);
  }
  const seamAngleToleranceRad = finiteNumber(plan.seamAngleToleranceRad ?? DEFAULT_TOLERANCES.seamAngleToleranceRad, 'plan.seamAngleToleranceRad', {
    minimum: 1e-12,
    maximum: Math.PI,
  });
  const seamPositionTolerance = finiteNumber(plan.seamPositionTolerance ?? DEFAULT_TOLERANCES.seamPositionTolerance, 'plan.seamPositionTolerance', {
    minimum: 1e-12,
  });

  return {
    planVersion,
    curveId,
    unitSystem,
    scaleLength,
    path,
    profile,
    frameModeType,
    chordTolerance,
    angleToleranceRad,
    maxSubdivisionDepth,
    closedTwistCorrectionType,
    seamAngleToleranceRad,
    seamPositionTolerance,
    repeatPlacements: validateRepeatPlacements(plan.repeatPlacements),
    startInterface: validateInterface(plan.startInterface, 'plan.startInterface'),
    endInterface: validateInterface(plan.endInterface, 'plan.endInterface'),
  };
}

function validatePath(path) {
  exactFields(path, ['pathType', 'points', 'closed', 'tension'], ['pathType', 'points'], 'plan.path');
  const pathType = path.pathType;
  if (!PATH_TYPES.includes(pathType)) fail(SWEEP_ERROR_CODES.unsupportedPathType, 'plan.path.pathType', `must be one of ${PATH_TYPES.join(', ')}`);
  if (!Array.isArray(path.points)) fail(SWEEP_ERROR_CODES.planSchema, 'plan.path.points', 'must be an array');
  const points = path.points.map((entry, index) => vectorOf(entry, `plan.path.points[${index}]`, 3));
  const closed = path.closed === undefined ? false : path.closed;
  if (typeof closed !== 'boolean') fail(SWEEP_ERROR_CODES.planSchema, 'plan.path.closed', 'must be a boolean');
  const tension = finiteNumber(path.tension ?? 0.5, 'plan.path.tension', { minimum: 0, maximum: 1 });
  if (pathType === 'CubicBezier') {
    if (points.length < 4) fail(SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath, 'plan.path.points', 'a cubic Bezier path needs at least four control points');
    if ((points.length - 1) % 3 !== 0) {
      fail(SWEEP_ERROR_CODES.planSchema, 'plan.path.points', 'a cubic Bezier path needs 3n+1 control points (shared segment endpoints)');
    }
  } else if (closed) {
    if (points.length < 3) fail(SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath, 'plan.path.points', 'a closed path needs at least three control points');
  } else if (points.length < 2) {
    fail(SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath, 'plan.path.points', 'an open path needs at least two control points');
  }
  return { pathType, points, closed, tension };
}

function validateProfile(profile) {
  exactFields(profile, ['points', 'origin', 'closed'], ['points'], 'plan.profile');
  if (!Array.isArray(profile.points)) fail(SWEEP_ERROR_CODES.planSchema, 'plan.profile.points', 'must be an array');
  const points = profile.points.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) fail(SWEEP_ERROR_CODES.planSchema, `plan.profile.points[${index}]`, 'must be an array of two numbers');
    return [finiteNumber(entry[0], `plan.profile.points[${index}][0]`), finiteNumber(entry[1], `plan.profile.points[${index}][1]`)];
  });
  if (points.length < 3) fail(SWEEP_ERROR_CODES.degenerateProfile, 'plan.profile.points', 'a profile needs at least three points');
  const closed = profile.closed === undefined ? true : profile.closed;
  if (typeof closed !== 'boolean') fail(SWEEP_ERROR_CODES.planSchema, 'plan.profile.closed', 'must be a boolean');
  const origin = profile.origin === undefined ? [0, 0] : vectorOf2(profile.origin, 'plan.profile.origin');

  let area = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    area += current[0] * next[1] - next[0] * current[1];
  }
  area = Math.abs(area) / 2;
  if (!(area > 1e-12)) fail(SWEEP_ERROR_CODES.degenerateProfile, 'plan.profile.points', 'the profile encloses no area');

  let maxRadialExtent = 0;
  let maxSideHalfWidth = 0;
  for (const point of points) {
    const du = point[0] - origin[0];
    const dv = point[1] - origin[1];
    maxRadialExtent = Math.max(maxRadialExtent, Math.hypot(du, dv));
    maxSideHalfWidth = Math.max(maxSideHalfWidth, Math.abs(du));
  }
  const us = points.map((entry) => entry[0]);
  const vs = points.map((entry) => entry[1]);
  return {
    points,
    origin,
    closed,
    area,
    maxRadialExtent,
    maxSideHalfWidth,
    width: Math.max(...us) - Math.min(...us),
    height: Math.max(...vs) - Math.min(...vs),
    pointCount: points.length,
    edgeCount: closed ? points.length : points.length - 1,
  };
}

function vectorOf2(value, path) {
  if (!Array.isArray(value) || value.length !== 2) fail(SWEEP_ERROR_CODES.planSchema, path, 'must be an array of two numbers');
  return [finiteNumber(value[0], `${path}[0]`), finiteNumber(value[1], `${path}[1]`)];
}

function validateRepeatPlacements(repeatPlacements) {
  if (repeatPlacements === undefined || repeatPlacements === null) return null;
  exactFields(
    repeatPlacements,
    ['spacing', 'startOffset', 'endOffset', 'alignmentType', 'memberType', 'memberSize'],
    ['spacing'],
    'plan.repeatPlacements',
  );
  const spacing = finiteNumber(repeatPlacements.spacing, 'plan.repeatPlacements.spacing', { minimum: 1e-6 });
  const startOffset = finiteNumber(repeatPlacements.startOffset ?? 0, 'plan.repeatPlacements.startOffset', { minimum: 0 });
  const endOffset = finiteNumber(repeatPlacements.endOffset ?? 0, 'plan.repeatPlacements.endOffset', { minimum: 0 });
  const alignmentType = repeatPlacements.alignmentType ?? 'CurveUp';
  if (!ALIGNMENT_TYPES.includes(alignmentType)) {
    fail(SWEEP_ERROR_CODES.planSchema, 'plan.repeatPlacements.alignmentType', `must be one of ${ALIGNMENT_TYPES.join(', ')}`);
  }
  const memberType = repeatPlacements.memberType ?? 'Box';
  if (!MEMBER_TYPES.includes(memberType)) {
    fail(SWEEP_ERROR_CODES.planSchema, 'plan.repeatPlacements.memberType', `must be one of ${MEMBER_TYPES.join(', ')}`);
  }
  const memberSize = repeatPlacements.memberSize === undefined
    ? [0.1, 0.1, 0.1]
    : vectorOf(repeatPlacements.memberSize, 'plan.repeatPlacements.memberSize', 3);
  for (const [index, value] of memberSize.entries()) {
    if (!(value > 0)) fail(SWEEP_ERROR_CODES.planSchema, `plan.repeatPlacements.memberSize[${index}]`, 'must be positive');
  }
  return { spacing, startOffset, endOffset, alignmentType, memberType, memberSize };
}

function validateInterface(value, path) {
  if (value === undefined || value === null) return null;
  exactFields(
    value,
    ['point', 'normal', 'width', 'height', 'positionTolerance', 'normalAngleToleranceRad', 'widthTolerance', 'heightTolerance'],
    ['point', 'normal', 'width', 'height'],
    path,
  );
  return {
    point: vectorOf(value.point, `${path}.point`, 3),
    normal: unitVector(value.normal, `${path}.normal`),
    width: finiteNumber(value.width, `${path}.width`, { minimum: 0 }),
    height: finiteNumber(value.height, `${path}.height`, { minimum: 0 }),
    positionTolerance: finiteNumber(value.positionTolerance ?? DEFAULT_TOLERANCES.seamPositionTolerance, `${path}.positionTolerance`, { minimum: 0 }),
    normalAngleToleranceRad: finiteNumber(
      value.normalAngleToleranceRad ?? DEFAULT_TOLERANCES.frameAngleToleranceRad,
      `${path}.normalAngleToleranceRad`,
      { minimum: 0, maximum: Math.PI },
    ),
    widthTolerance: finiteNumber(value.widthTolerance ?? 1e-3, `${path}.widthTolerance`, { minimum: 0 }),
    heightTolerance: finiteNumber(value.heightTolerance ?? 1e-3, `${path}.heightTolerance`, { minimum: 0 }),
  };
}

// ---------------------------------------------------------------------------------------------
// Path evaluation
// ---------------------------------------------------------------------------------------------

/**
 * Build a piecewise evaluator for the declared path.
 *
 * The parameter is local to each segment and runs from 0 to 1, so a caller can
 * subdivide exactly one segment without leaving its domain.
 */
export function createPathEvaluator(path) {
  const { pathType, points, closed, tension } = path;
  if (pathType === 'Polyline') return createPolylineEvaluator(points, closed);
  if (pathType === 'CatmullRom') return createCatmullRomEvaluator(points, closed, tension);
  if (pathType === 'CubicBezier') return createBezierEvaluator(points, closed);
  fail(SWEEP_ERROR_CODES.unsupportedPathType, 'plan.path.pathType', `must be one of ${PATH_TYPES.join(', ')}`);
  return null;
}

function createPolylineEvaluator(points, closed) {
  const vertexCount = points.length;
  const segmentCount = closed ? vertexCount : vertexCount - 1;
  const at = (segment, u) => {
    const start = points[segment % vertexCount];
    const end = points[(segment + 1) % vertexCount];
    const s = clamp(u, 0, 1);
    return [start[0] + (end[0] - start[0]) * s, start[1] + (end[1] - start[1]) * s, start[2] + (end[2] - start[2]) * s];
  };
  return {
    pathType: 'Polyline',
    segmentCount,
    closed,
    pointAt: at,
    tangentAt: (segment) => normalize(subtract(points[(segment + 1) % vertexCount], points[segment % vertexCount])) ?? [1, 0, 0],
  };
}

function createCatmullRomEvaluator(points, closed, tension) {
  const count = points.length;
  const segmentCount = closed ? count : count - 1;
  // Centripetal parameterisation (Yuksel et al. 2011): the knot interval grows with
  // the square root of the chord length, which removes the cusps and the loops of
  // the uniform parameterisation. `tension` blends towards a uniformly spaced knot
  // vector but never below centripetal.
  const knotFor = (index) => points[closed ? ((index % count) + count) % count : clamp(index, 0, count - 1)];
  const intervalOf = (a, b) => Math.max(1e-6, Math.sqrt(distance(a, b)));
  const alpha = 0.5;
  const evaluate = (p0, p1, p2, p3, u) => {
    const d0 = intervalOf(p0, p1);
    const d1 = intervalOf(p1, p2);
    const d2 = intervalOf(p2, p3);
    const blend = 1 + (1 - tension);
    const t0 = 0;
    const t1 = t0 + Math.pow(d0, 2 * alpha) * blend;
    const t2 = t1 + Math.pow(d1, 2 * alpha) * blend;
    const t3 = t2 + Math.pow(d2, 2 * alpha) * blend;
    const t = t1 + (t2 - t1) * clamp(u, 0, 1);
    const a1 = add(scale(p0, (t1 - t) / (t1 - t0)), scale(p1, (t - t0) / (t1 - t0)));
    const a2 = add(scale(p1, (t2 - t) / (t2 - t1)), scale(p2, (t - t1) / (t2 - t1)));
    const a3 = add(scale(p2, (t3 - t) / (t3 - t2)), scale(p3, (t - t2) / (t3 - t2)));
    const b1 = add(scale(a1, (t2 - t) / (t2 - t0)), scale(a2, (t - t0) / (t2 - t0)));
    const b2 = add(scale(a2, (t3 - t) / (t3 - t1)), scale(a3, (t - t1) / (t3 - t1)));
    return add(scale(b1, (t2 - t) / (t2 - t1)), scale(b2, (t - t1) / (t2 - t1)));
  };
  const controlsFor = (segment) => [knotFor(segment - 1), knotFor(segment), knotFor(segment + 1), knotFor(segment + 2)];
  return {
    pathType: 'CatmullRom',
    segmentCount,
    closed,
    pointAt: (segment, u) => {
      const [p0, p1, p2, p3] = controlsFor(segment);
      return evaluate(p0, p1, p2, p3, u);
    },
    tangentAt: (segment, u) => {
      const h = 1e-6;
      const a = clamp(u - h, 0, 1);
      const b = clamp(u + h, 0, 1);
      const [p0, p1, p2, p3] = controlsFor(segment);
      const span = Math.max(1e-12, b - a);
      return normalize(scale(subtract(evaluate(p0, p1, p2, p3, b), evaluate(p0, p1, p2, p3, a)), 1 / span)) ?? [1, 0, 0];
    },
  };
}

function createBezierEvaluator(points, closed) {
  const segmentCount = (points.length - 1) / 3;
  const controlsFor = (segment) => points.slice(segment * 3, segment * 3 + 4);
  const evaluate = (p0, p1, p2, p3, u) => {
    const t = clamp(u, 0, 1);
    const oneMinusT = 1 - t;
    const w0 = oneMinusT * oneMinusT * oneMinusT;
    const w1 = 3 * oneMinusT * oneMinusT * t;
    const w2 = 3 * oneMinusT * t * t;
    const w3 = t * t * t;
    return [
      p0[0] * w0 + p1[0] * w1 + p2[0] * w2 + p3[0] * w3,
      p0[1] * w0 + p1[1] * w1 + p2[1] * w2 + p3[1] * w3,
      p0[2] * w0 + p1[2] * w1 + p2[2] * w2 + p3[2] * w3,
    ];
  };
  return {
    pathType: 'CubicBezier',
    segmentCount,
    closed,
    pointAt: (segment, u) => {
      const [p0, p1, p2, p3] = controlsFor(segment);
      return evaluate(p0, p1, p2, p3, u);
    },
    tangentAt: (segment, u) => {
      const [p0, p1, p2, p3] = controlsFor(segment);
      const t = clamp(u, 0, 1);
      const oneMinusT = 1 - t;
      const derivative = add(
        add(scale(subtract(p1, p0), 3 * oneMinusT * oneMinusT), scale(subtract(p2, p1), 6 * oneMinusT * t)),
        scale(subtract(p3, p2), 3 * t * t),
      );
      return normalize(derivative) ?? normalize(subtract(p3, p0)) ?? [1, 0, 0];
    },
  };
}

/** Dense cumulative arc-length table: the curve length and a binary-search lookup. */
export function buildArcLengthTable(evaluator, resolution = DENSE_SAMPLES_PER_SEGMENT) {
  const knots = [];
  let accumulated = 0;
  let previous = null;
  for (let segment = 0; segment < evaluator.segmentCount; segment += 1) {
    const steps = Math.max(2, resolution);
    for (let step = 0; step <= steps; step += 1) {
      if (segment > 0 && step === 0) continue;
      const position = evaluator.pointAt(segment, step / steps);
      if (previous !== null) accumulated += distance(previous, position);
      knots.push({ segment, u: step / steps, arcLength: accumulated });
      previous = position;
    }
  }
  const total = accumulated;
  const at = (arcLength) => {
    if (!(total > 0)) return { segment: 0, u: 0 };
    const target = clamp(arcLength, 0, total);
    let low = 0;
    let high = knots.length - 1;
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (knots[middle].arcLength <= target) low = middle;
      else high = middle;
    }
    const left = knots[low];
    const right = knots[high];
    const span = right.arcLength - left.arcLength;
    const ratio = span > 1e-15 ? (target - left.arcLength) / span : 0;
    if (left.segment !== right.segment) return { segment: left.segment, u: 1 };
    return { segment: left.segment, u: left.u + (right.u - left.u) * ratio };
  };
  return { knots, total, at, resolution };
}

// ---------------------------------------------------------------------------------------------
// Adaptive flattening
// ---------------------------------------------------------------------------------------------

// Interior fractions at which every candidate chord is tested. A single midpoint
// test is not sufficient: a symmetric S-shaped span has its largest deviation near
// the quarter points while the midpoint sits almost on the chord, which is exactly
// how a naive flattener produces a visibly wrong polyline.
const CHORD_PROBE_FRACTIONS = Object.freeze([0.25, 0.5, 0.75]);

function flattenInto(out, evaluator, segment, u0, u1, depth, options, stats) {
  const p0 = evaluator.pointAt(segment, u0);
  const p1 = evaluator.pointAt(segment, u1);
  const probes = CHORD_PROBE_FRACTIONS.map((fraction) => ({
    fraction,
    position: evaluator.pointAt(segment, u0 + (u1 - u0) * fraction),
  }));
  const chordLength = distance(p0, p1);
  let deviation = 0;
  for (const probe of probes) deviation = Math.max(deviation, distancePointToSegment(probe.position, p0, p1));

  // Turn: the endpoint tangents answer "does the curve bend over this span", and the
  // two half chords answer "does it bend while the endpoint tangents stay parallel",
  // which is the S case the tangents alone miss.
  let turn = angleBetween(evaluator.tangentAt(segment, u0), evaluator.tangentAt(segment, u1));
  const middle = probes[1].position;
  const firstHalf = normalize(subtract(middle, p0));
  const secondHalf = normalize(subtract(p1, middle));
  if (firstHalf !== null && secondHalf !== null) turn = Math.max(turn, angleBetween(firstHalf, secondHalf));

  stats.maxDepthReached = Math.max(stats.maxDepthReached, depth);
  const flat = deviation <= options.chordTolerance && turn <= options.angleToleranceRad && chordLength > DEGENERATE_LENGTH;
  if (depth >= options.maxSubdivisionDepth || flat) {
    out.push({ segment, u: u1, position: p1, deviation, turn, probes });
    return;
  }
  const um = (u0 + u1) / 2;
  flattenInto(out, evaluator, segment, u0, um, depth + 1, options, stats);
  flattenInto(out, evaluator, segment, um, u1, depth + 1, options, stats);
}

/**
 * Flatten the whole path under the chordal and angular budget.
 *
 * The emitted list starts at the first control point, ends at the last evaluated
 * parameter and contains no duplicates, so consecutive entries are exactly the
 * chords of the output polyline. For a closed path the last entry is a duplicate of
 * the first position (the seam), which the caller drops after it has measured the
 * closing chord.
 */
export function flattenPath(evaluator, options) {
  const samples = [{ segment: 0, u: 0, position: evaluator.pointAt(0, 0), deviation: 0, turn: 0 }];
  const stats = { maxDepthReached: 0 };
  for (let segment = 0; segment < evaluator.segmentCount; segment += 1) {
    flattenInto(samples, evaluator, segment, 0, 1, 0, options, stats);
  }
  return { samples, maxDepthReached: stats.maxDepthReached };
}

// ---------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------

function initialNormal(tangent) {
  // Deterministic seed axis: world up unless the tangent is nearly vertical, so a
  // planar path keeps the plane normal as its normal and gains no spurious roll.
  for (const candidate of [[0, 0, 1], [0, 1, 0], [1, 0, 0]]) {
    if (Math.abs(dot(candidate, tangent)) > 0.99) continue;
    const projected = normalize(subtract(candidate, scale(tangent, dot(candidate, tangent))));
    if (projected !== null) return projected;
  }
  return normalize(cross(tangent, [0, 1, 0])) ?? [1, 0, 0];
}

/**
 * Transport a normal one step with the Double Reflection Method (Wang et al. 2008,
 * Algorithm 1).
 *
 * Two reflections replace the integration of the frame derivative: the first
 * reflects the previous normal across the plane bisecting the two positions, the
 * second reflects that reflection across the plane bisecting the two tangents. The
 * result is the rotation minimising normal of the step, computed without dividing
 * by curvature, so an inflection (kappa = 0) is not a special case.
 */
export function doubleReflectionStep(previousNormal, previousTangent, nextPosition, previousPosition, nextTangent) {
  const v1 = subtract(nextPosition, previousPosition);
  const c1 = dot(v1, v1);
  let reflectedNormal = previousNormal;
  let reflectedTangent = previousTangent;
  if (c1 > 1e-24) {
    reflectedNormal = subtract(previousNormal, scale(v1, (2 / c1) * dot(v1, previousNormal)));
    reflectedTangent = subtract(previousTangent, scale(v1, (2 / c1) * dot(v1, previousTangent)));
  }
  const v2 = subtract(nextTangent, reflectedTangent);
  const c2 = dot(v2, v2);
  let transported = reflectedNormal;
  if (c2 > 1e-24) transported = subtract(reflectedNormal, scale(v2, (2 / c2) * dot(v2, reflectedNormal)));
  return normalize(subtract(transported, scale(nextTangent, dot(transported, nextTangent))));
}

/**
 * Build one frame per sample.
 *
 * `ParallelTransport` runs the Double Reflection Method along the sample polyline.
 * `ZUpConstrained` keeps the cross-section horizontal and reports a
 * `VerticalTangentDegeneracy` whenever the tangent is collinear with the reference
 * axis, because a horizontal cross-section does not exist there.
 */
export function computeFrames(samples, options) {
  const { frameModeType, closed, closedTwistCorrectionType } = options;
  const diagnostics = [];
  const degenerateIndices = [];
  const frames = samples.map(() => ({ normal: [0, 0, 0], binormal: [0, 0, 0], fallbackFrameUsed: false }));

  if (frameModeType === 'ZUpConstrained') {
    const up = [0, 0, 1];
    for (const [index, sample] of samples.entries()) {
      const side = normalize(cross(up, sample.tangent));
      if (side === null) {
        degenerateIndices.push(index);
        frames[index].fallbackFrameUsed = true;
        frames[index].normal = index > 0 ? frames[index - 1].normal : [1, 0, 0];
        frames[index].binormal = index > 0
          ? frames[index - 1].binormal
          : normalize(cross(sample.tangent, frames[index].normal)) ?? [0, 1, 0];
        continue;
      }
      frames[index].normal = side;
      frames[index].binormal = normalize(cross(sample.tangent, side)) ?? [0, 1, 0];
    }
  } else {
    const seed = initialNormal(samples[0].tangent);
    let normal = normalize(subtract(seed, scale(samples[0].tangent, dot(seed, samples[0].tangent)))) ?? seed;
    frames[0].normal = normal;
    frames[0].binormal = normalize(cross(samples[0].tangent, normal)) ?? [0, 1, 0];
    for (let index = 1; index < samples.length; index += 1) {
      const transported = doubleReflectionStep(
        frames[index - 1].normal,
        samples[index - 1].tangent,
        samples[index].position,
        samples[index - 1].position,
        samples[index].tangent,
      );
      if (transported === null) {
        degenerateIndices.push(index);
        frames[index].fallbackFrameUsed = true;
        frames[index].normal = frames[index - 1].normal;
        frames[index].binormal = frames[index - 1].binormal;
        continue;
      }
      frames[index].normal = transported;
      frames[index].binormal = normalize(cross(samples[index].tangent, transported)) ?? [0, 1, 0];
    }
  }

  // Closure: transport the last frame onto the seam and measure the twist defect.
  let twistDefectRad = 0;
  const closure = {
    position: samples[samples.length - 1].position,
    tangent: samples[samples.length - 1].tangent,
    normal: frames[frames.length - 1].normal,
    binormal: frames[frames.length - 1].binormal,
  };
  if (closed) {
    closure.position = samples[0].position;
    closure.tangent = samples[0].tangent;
    let transported = frames[frames.length - 1].normal;
    if (frameModeType === 'ParallelTransport') {
      transported = doubleReflectionStep(
        frames[frames.length - 1].normal,
        samples[samples.length - 1].tangent,
        closure.position,
        samples[samples.length - 1].position,
        closure.tangent,
      ) ?? transported;
    } else {
      transported = normalize(cross([0, 0, 1], closure.tangent)) ?? transported;
    }
    closure.normal = transported;
    closure.binormal = normalize(cross(closure.tangent, transported)) ?? closure.binormal;
    // The residual angle around the tangent is the closure defect: a closed loop
    // whose frame does not return to its own normal cannot be swept without a
    // visible seam twist.
    const cosine = clamp(dot(frames[0].normal, closure.normal), -1, 1);
    const sine = dot(cross(frames[0].normal, closure.normal), closure.tangent);
    twistDefectRad = Math.atan2(sine, cosine);
  }

  const twistCorrectionTotal = closed && closedTwistCorrectionType === 'Distribute' ? -twistDefectRad : 0;
  const totalLength = samples[samples.length - 1].arcLength;
  if (closed && twistCorrectionTotal !== 0 && totalLength > 0) {
    for (const [index, sample] of samples.entries()) {
      const angle = (twistCorrectionTotal * sample.arcLength) / totalLength;
      if (angle === 0) continue;
      const corrected = rotateAboutAxis(frames[index].normal, sample.tangent, angle);
      const orthonormal = normalize(subtract(corrected, scale(sample.tangent, dot(corrected, sample.tangent))));
      if (orthonormal === null) continue;
      frames[index].normal = orthonormal;
      frames[index].binormal = normalize(cross(sample.tangent, orthonormal)) ?? frames[index].binormal;
    }
  }

  if (degenerateIndices.length > 0 && frameModeType === 'ZUpConstrained') {
    diagnostics.push({
      code: SWEEP_ERROR_CODES.verticalTangentDegeneracy,
      severityType: 'Error',
      subjectType: 'Path',
      message:
        `the tangent is collinear with the ZUp reference axis at ${degenerateIndices.length} sample(s); ` +
        `a horizontal cross-section does not exist there (indices ${degenerateIndices.slice(0, 8).join(', ')}` +
        `${degenerateIndices.length > 8 ? ', ...' : ''})`,
    });
  }

  return { frames, degenerateIndices, twistDefectRad, twistCorrectionRad: twistCorrectionTotal, closure, diagnostics };
}

// ---------------------------------------------------------------------------------------------
// Curvature and self-intersection
// ---------------------------------------------------------------------------------------------

/**
 * Discrete curvature of the sample polyline.
 *
 * kappa_i = turn(chord_{i-1}, chord_i) / mean(chord lengths), the standard discrete
 * estimate. A polyline corner has an infinite analytic curvature, so this estimate
 * is the only one that describes the geometry actually built.
 */
export function computeCurvature(samples, closed) {
  const count = samples.length;
  const curvature = new Array(count).fill(0);
  const neighbour = (index) => {
    if (index >= 0 && index < count) return index;
    return closed ? ((index % count) + count) % count : null;
  };
  for (let index = 0; index < count; index += 1) {
    const leftIndex = neighbour(index - 1);
    const rightIndex = neighbour(index + 1);
    if (leftIndex === null || rightIndex === null) continue;
    const previous = samples[leftIndex].position;
    const current = samples[index].position;
    const next = samples[rightIndex].position;
    const incoming = normalize(subtract(current, previous));
    const outgoing = normalize(subtract(next, current));
    if (incoming === null || outgoing === null) continue;
    const meanLength = (distance(previous, current) + distance(current, next)) / 2;
    if (!(meanLength > 1e-12)) continue;
    curvature[index] = angleBetween(incoming, outgoing) / meanLength;
  }
  return curvature;
}

/** Triangles of the quad one profile edge sweeps between two consecutive rings. */
function bandTriangles(ringA, ringB, profileClosed) {
  const triangles = [];
  const left = ringA.vertices;
  const right = ringB.vertices;
  const count = left.length;
  const edgeCount = profileClosed ? count : count - 1;
  for (let index = 0; index < edgeCount; index += 1) {
    const next = (index + 1) % count;
    triangles.push([left[index], left[next], right[next]], [left[index], right[next], right[index]]);
  }
  return triangles;
}

function trianglesOverlapAny(leftSet, rightSet) {
  for (const left of leftSet) {
    for (const right of rightSet) {
      if (trianglesIntersect(left, right)) return true;
    }
  }
  return false;
}

/**
 * Detect where the swept profile folds back on itself and where two distant parts
 * of the sweep intersect.
 *
 * The local fold is the exact criterion of an offset curve: when a profile point
 * advances less than zero along the tangent, the inner side of the profile has
 * passed the centre of curvature and its quad is inverted. The global test then
 * looks for real triangle overlap between non adjacent bands, pruned by an AABB
 * expanded with the profile radius.
 */
export function detectSelfIntersection(rings, samples, options) {
  const { profileClosed, profileRadialExtent, closed, maxReportedHits = 24 } = options;
  const hits = [];
  const count = rings.length;
  if (count < 3) return hits;
  const bandCount = closed ? count : count - 1;
  const ringB = (index) => rings[(index + 1) % count];
  const sampleOf = (index) => samples[index % count];

  // 1. Local fold: the profile overshoots the centre of curvature.
  for (let index = 0; index < bandCount; index += 1) {
    const tangent = normalize(subtract(ringB(index).center, rings[index].center)) ?? samples[index].tangent;
    for (const [vertexIndex, vertex] of rings[index].vertices.entries()) {
      const advance = dot(subtract(ringB(index).vertices[vertexIndex], vertex), tangent);
      if (advance > 0) continue;
      hits.push({
        code: SWEEP_ERROR_CODES.selfIntersectionDetected,
        detectionType: 'LocalFold',
        index,
        vertexIndex,
        startArcLength: sampleOf(index).arcLength,
        endArcLength: sampleOf(index + 1).arcLength,
        position: sampleOf(index).position,
        message:
          `profile vertex ${vertexIndex} advances ${advance.toExponential(3)} along the tangent between samples ` +
          `${index} and ${(index + 1) % count}; the swept quad is inverted`,
      });
      break;
    }
    if (hits.length > 0) return hits;
  }

  // 2. Global proximity: bands whose expanded boxes can reach each other.
  const bands = [];
  for (let index = 0; index < bandCount; index += 1) {
    bands.push({
      index,
      box: expandBox(boundingBox([...rings[index].vertices, ...ringB(index).vertices]), profileRadialExtent * 0.5),
    });
  }
  const cyclicDistance = (left, right) => {
    const direct = Math.abs(left - right);
    return closed ? Math.min(direct, bandCount - direct) : direct;
  };
  for (let left = 0; left < bands.length; left += 1) {
    for (let right = left + 2; right < bands.length; right += 1) {
      if (closed && cyclicDistance(bands[left].index, bands[right].index) < 2) continue;
      if (!boxesOverlap(bands[left].box, bands[right].box)) continue;
      // Sound pre-filter before the triangle work: every point of a band lies within
      // `profileRadialExtent` of its own centre line, so two bands whose centre lines
      // are further apart than twice that extent cannot touch at all.
      const centreDistance = segmentSegmentDistance(
        rings[bands[left].index].center,
        ringB(bands[left].index).center,
        rings[bands[right].index].center,
        ringB(bands[right].index).center,
      );
      if (centreDistance > profileRadialExtent * 2) continue;
      const overlap = trianglesOverlapAny(
        bandTriangles(rings[bands[left].index], ringB(bands[left].index), profileClosed),
        bandTriangles(rings[bands[right].index], ringB(bands[right].index), profileClosed),
      );
      if (!overlap) continue;
      hits.push({
        code: SWEEP_ERROR_CODES.selfIntersectionDetected,
        detectionType: 'TriangleOverlap',
        index: bands[right].index,
        otherIndex: bands[left].index,
        startArcLength: sampleOf(bands[right].index).arcLength,
        endArcLength: sampleOf(bands[right].index + 1).arcLength,
        position: sampleOf(bands[right].index).position,
        message:
          `the swept quads of samples ${bands[left].index} and ${bands[right].index} overlap in space; ` +
          'the profile passes through a distant part of the sweep',
      });
      if (hits.length >= maxReportedHits) return hits;
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Rings, placements and interfaces
// ---------------------------------------------------------------------------------------------

function buildRings(samples, frames, profile) {
  return samples.map((sample, index) => ({
    sampleIndex: index,
    center: sample.position,
    vertices: profile.points.map((point) => add(
      add(sample.position, scale(frames[index].normal, point[0] - profile.origin[0])),
      scale(frames[index].binormal, point[1] - profile.origin[1]),
    )),
  }));
}

/** Max radial distortion and edge length distortion of the built rings. */
export function measureProfileDeviation(rings, profile) {
  let maxRadiusError = 0;
  let maxEdgeLengthError = 0;
  const referenceRadii = profile.points.map((point) => Math.hypot(point[0] - profile.origin[0], point[1] - profile.origin[1]));
  const edgeCount = profile.closed ? profile.pointCount : profile.pointCount - 1;
  const referenceEdges = [];
  for (let index = 0; index < edgeCount; index += 1) {
    const next = (index + 1) % profile.pointCount;
    referenceEdges.push(Math.hypot(
      profile.points[next][0] - profile.points[index][0],
      profile.points[next][1] - profile.points[index][1],
    ));
  }
  for (const ring of rings) {
    for (const [index, vertex] of ring.vertices.entries()) {
      maxRadiusError = Math.max(maxRadiusError, Math.abs(distance(vertex, ring.center) - referenceRadii[index]));
    }
    for (let index = 0; index < edgeCount; index += 1) {
      const next = (index + 1) % profile.pointCount;
      maxEdgeLengthError = Math.max(maxEdgeLengthError, Math.abs(distance(ring.vertices[index], ring.vertices[next]) - referenceEdges[index]));
    }
  }
  return { maxRadiusError, maxEdgeLengthError, maxProfileDeviation: Math.max(maxRadiusError, maxEdgeLengthError) };
}

export function placementIdOf(curveId, index) {
  return `${curveId}/placement/${String(index).padStart(4, '0')}`;
}

function orientationFor(alignmentType, tangent, frame) {
  if (alignmentType === 'WorldUp') {
    const up = normalize(subtract([0, 0, 1], scale(tangent, dot([0, 0, 1], tangent)))) ?? frame.binormal;
    return { side: normalize(cross(up, tangent)) ?? frame.normal, up, forward: tangent };
  }
  return { side: frame.normal, up: frame.binormal, forward: tangent };
}

function basisRows(orientation, position) {
  // The basis columns are side, up and forward. Blender's `matrix_world` is row
  // major, so the nine basis values are transposed into the rows below.
  return [
    [orientation.side[0], orientation.up[0], orientation.forward[0], position[0]],
    [orientation.side[1], orientation.up[1], orientation.forward[1], position[1]],
    [orientation.side[2], orientation.up[2], orientation.forward[2], position[2]],
    [0, 0, 0, 1],
  ];
}

/**
 * Build the repeated member schedule.
 *
 * Positions come from the arc-length table, never from `index * spacing` on a
 * sample index, so a non uniform flattening cannot drift the spacing. Identity is
 * `curveId/placement/NNNN`: a stable name derived from the schedule order, not
 * from a position, so a re-flattened curve keeps the same member identities.
 */
export function computePlacementSchedule(normalized, pathLength) {
  const repeat = normalized.repeatPlacements;
  if (repeat === null) return null;
  const closed = normalized.path.closed;
  const available = closed ? pathLength - 1e-9 : pathLength - repeat.endOffset;
  if (!(available > 0) || repeat.startOffset >= available) {
    fail(
      SWEEP_ERROR_CODES.placementOutsidePath,
      'plan.repeatPlacements.startOffset',
      `startOffset ${repeat.startOffset} leaves no room on the ${available.toFixed(6)} units of usable arc length`,
    );
  }
  const targets = [];
  for (let index = 0; index < MAX_PLACEMENTS; index += 1) {
    const target = repeat.startOffset + index * repeat.spacing;
    if (target > available + 1e-12) break;
    targets.push(Math.min(target, available));
  }
  if (targets.length === 0) {
    fail(SWEEP_ERROR_CODES.placementOutsidePath, 'plan.repeatPlacements.spacing', 'the spacing schedule places no member on this path');
  }
  const diagnostics = [];
  if (closed) {
    const covered = targets.length * repeat.spacing;
    if (Math.abs(covered - pathLength) > repeat.spacing * 1e-6 + 1e-9) {
      diagnostics.push({
        code: 'PlacementSpacingDoesNotTileClosure',
        severityType: 'Warning',
        subjectType: 'Placement',
        message:
          `the spacing schedule covers ${covered.toFixed(6)} of the ${pathLength.toFixed(6)} unit closed path; ` +
          'the remaining gap stays empty instead of being redistributed',
      });
    }
  }
  return { targets, diagnostics, closed };
}

/**
 * Inverse lookup on the emitted polyline table (binary search plus interpolation).
 *
 * A target that lands exactly on a sample answers that sample's own parameter, so the
 * round trip is exact. A target strictly inside a chord that straddles a segment
 * boundary has no single `(segment, u)` spelling and answers the boundary parameter;
 * the *position* of such a target stays exact in `placementFrameAt`, which
 * interpolates along the chord rather than along the parameter.
 */
export function parameterAtArcLength(samples, arcLength) {
  const point = locateOnPolyline(samples, arcLength);
  const scaleReference = Math.max(1, Math.abs(arcLength));
  for (const candidate of [point.left, point.right]) {
    if (Math.abs(candidate.arcLength - arcLength) <= 1e-12 * scaleReference) {
      return { segment: candidate.segment, u: candidate.u };
    }
  }
  if (point.left.segment !== point.right.segment) return { segment: point.left.segment, u: 1 };
  return { segment: point.left.segment, u: point.left.u + (point.right.u - point.left.u) * point.ratio };
}

/**
 * A frame at an exact arc length on the emitted polyline.
 *
 * The position is the linear interpolation along the bracketing chord, so the arc
 * length from the start of the polyline to it is exactly the requested value by
 * construction. The normal is obtained by one double reflection step from the left
 * sample, i.e. with the same transport the rest of the frame field uses, which keeps
 * a repeated member aligned with the surface it stands on instead of with a frame
 * that only exists at the samples.
 */
export function placementFrameAt(samples, frames, arcLength, options = {}) {
  const { closed = false, pathLength = null } = options;
  const located = locateOnPolyline(samples, arcLength, { closed, pathLength });
  const { left, right, ratio } = located;
  const position = add(left.position, scale(subtract(right.position, left.position), ratio));
  const chord = subtract(right.position, left.position);
  const chordLength = magnitude(chord);
  const tangent = chordLength > 1e-12 ? scale(chord, 1 / chordLength) : left.tangent;
  const leftIndex = left.index;
  const transported = doubleReflectionStep(
    frames[leftIndex].normal,
    left.tangent,
    position,
    left.position,
    tangent,
  );
  const normal = transported ?? frames[leftIndex].normal;
  const binormal = normalize(cross(tangent, normal)) ?? frames[leftIndex].binormal;
  return { position, tangent, normal, binormal, leftSampleIndex: leftIndex, ratio, achievedArcLength: located.arcLength };
}

function locateOnPolyline(samples, arcLength, options = {}) {
  const { closed = false, pathLength = null } = options;
  const count = samples.length;
  const last = samples[count - 1];
  const total = typeof pathLength === 'number' && pathLength > 0 ? pathLength : last.arcLength;
  const target = clamp(arcLength, 0, total);
  let low = 0;
  let high = count - 1;
  // The closing chord of a closed path runs from the last sample back to the first,
  // so a target past the last sample belongs to that band.
  if (closed && target > last.arcLength) {
    const closing = distance(last.position, samples[0].position);
    const ratio = closing > 1e-15 ? (target - last.arcLength) / closing : 0;
    const right = { ...samples[0], arcLength: last.arcLength + closing };
    return {
      left: samples[count - 1],
      right,
      ratio,
      index: count - 1,
      arcLength: last.arcLength + ratio * closing,
    };
  }
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (samples[middle].arcLength <= target) low = middle;
    else high = middle;
  }
  const left = samples[low];
  const right = samples[high];
  const span = right.arcLength - left.arcLength;
  const ratio = span > 1e-15 ? (target - left.arcLength) / span : 0;
  return { left: { ...left, index: low }, right: { ...right, index: high }, ratio, index: low, arcLength: left.arcLength + ratio * span };
}

/** The curve point between two adjacent samples, used to measure the chord sagitta. */

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

function safeDigest(value) {
  try {
    return canonicalDigest(value);
  } catch {
    return null;
  }
}

function emptySeamReport(plan) {
  const closed = plan?.path?.closed === true;
  return {
    statusType: closed ? 'Discontinuous' : 'Continuous',
    closed,
    positionGap: null,
    tangentAngleJumpRad: null,
    twistDefectRad: null,
    twistCorrectionType: plan?.closedTwistCorrectionType ?? null,
    twistCorrectionRad: null,
    closureVertexGap: null,
    closingChordLength: null,
    closingChordAngleRad: null,
    startInterface: null,
    endInterface: null,
    diagnostics: [],
  };
}

function rejectedResult(code, diagnostics, context) {
  return {
    statusType: 'Rejected',
    code,
    planVersion: SWEEP_PLAN_VERSION,
    planDigest: context.planDigest ?? null,
    curveId: context.curveId ?? null,
    unitSystem: context.unitSystem ?? null,
    scaleLength: context.scaleLength ?? null,
    frameModeType: context.frameModeType ?? null,
    pathType: context.pathType ?? null,
    closed: context.closed ?? null,
    tolerance: context.tolerance ?? null,
    profile: context.profile ?? null,
    controlPoints: context.controlPoints ?? [],
    samples: context.samples ?? [],
    arcLengthTable: context.arcLengthTable ?? [],
    rings: [],
    placements: context.placements ?? [],
    totals: context.totals ?? null,
    deviations: context.deviations ?? null,
    invalidSegments: context.invalidSegments ?? [],
    seamReport: context.seamReport ?? emptySeamReport(context.plan),
    diagnostics,
    lossReport: {
      entries: diagnostics.map((entry) => ({
        code: entry.code,
        severityType: entry.severityType,
        subjectType: entry.subjectType ?? 'Sweep',
        subject: entry.subject ?? context.curveId ?? 'sweep',
        message: entry.message,
      })),
    },
  };
}

/**
 * Plan a curve sweep.
 *
 * Returns `statusType: 'Planned'` with the full sample, arc-length, ring and
 * placement tables, or `statusType: 'Rejected'` with `invalidSegments` and named
 * diagnostics. The control points are echoed unchanged in both cases: a refusal
 * never edits the author's curve.
 */
export function planCurveSweep(plan) {
  const controlPoints = Array.isArray(plan?.path?.points)
    ? plan.path.points.map((entry) => (Array.isArray(entry) ? [...entry] : entry))
    : [];
  const context = { controlPoints, plan };

  let normalized;
  try {
    normalized = validateSweepPlan(plan);
  } catch (error) {
    const code = error instanceof SweepPlanError ? error.code : SWEEP_ERROR_CODES.planSchema;
    const message = error instanceof Error ? error.message : String(error);
    // A document that cannot be interpreted still names where the problem is: the
    // last control point that could be read, or nothing when none could.
    const readable = Array.isArray(plan?.path?.points)
      ? plan.path.points.filter((entry) => Array.isArray(entry) && entry.length === 3 && entry.every((value) => typeof value === 'number' && Number.isFinite(value)))
      : [];
    const invalidSegments = readable.length === 0
      ? []
      : [{
        index: readable.length - 1,
        code,
        detailType: 'UnusableControlPolygon',
        position: [...readable[readable.length - 1]],
        arcLength: 0,
        message,
      }];
    return rejectedResult(
      code,
      [{ code, severityType: 'Error', subjectType: 'Plan', message }],
      {
        ...context,
        invalidSegments,
        curveId: typeof plan?.curveId === 'string' ? plan.curveId : null,
        frameModeType: typeof plan?.frameModeType === 'string' ? plan.frameModeType : null,
        pathType: typeof plan?.path?.pathType === 'string' ? plan.path.pathType : null,
        closed: plan?.path?.closed === true,
        unitSystem: typeof plan?.unitSystem === 'string' ? plan.unitSystem : null,
        scaleLength: typeof plan?.scaleLength === 'number' ? plan.scaleLength : null,
        planDigest: safeDigest(plan),
      },
    );
  }

  const planDigest = canonicalDigest(normalized);
  context.planDigest = planDigest;
  context.curveId = normalized.curveId;
  context.unitSystem = normalized.unitSystem;
  context.scaleLength = normalized.scaleLength;
  context.frameModeType = normalized.frameModeType;
  context.pathType = normalized.path.pathType;
  context.closed = normalized.path.closed;
  context.tolerance = {
    chordTolerance: normalized.chordTolerance,
    angleToleranceRad: normalized.angleToleranceRad,
    seamAngleToleranceRad: normalized.seamAngleToleranceRad,
    seamPositionTolerance: normalized.seamPositionTolerance,
  };
  context.profile = {
    points: normalized.profile.points,
    origin: normalized.profile.origin,
    closed: normalized.profile.closed,
    pointCount: normalized.profile.pointCount,
    edgeCount: normalized.profile.edgeCount,
    maxSideHalfWidth: normalized.profile.maxSideHalfWidth,
    maxRadialExtent: normalized.profile.maxRadialExtent,
    width: normalized.profile.width,
    height: normalized.profile.height,
  };

  const diagnostics = [];
  const invalidSegments = [];

  // 1. A zero length path has no frames, and two coincident neighbouring control
  //    points leave the centripetal parameterisation undefined. Both are refused
  //    before any evaluation, with the offending index.
  const points = normalized.path.points;
  const coincident = [];
  for (let index = 0; index + 1 < points.length; index += 1) {
    if (distance(points[index], points[index + 1]) <= DEGENERATE_LENGTH) coincident.push(index);
  }
  if (coincident.length > 0) {
    for (const index of coincident) {
      invalidSegments.push({
        index,
        code: SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath,
        detailType: 'CoincidentControlPoints',
        position: points[index],
        arcLength: 0,
        message: `control points ${index} and ${index + 1} coincide within ${DEGENERATE_LENGTH}; the segment has no direction`,
      });
    }
    diagnostics.push({
      code: SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath,
      severityType: 'Error',
      subjectType: 'Path',
      message: `${coincident.length} pair(s) of neighbouring control points coincide; the plan is refused and the control points are returned unchanged`,
    });
    return rejectedResult(SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath, diagnostics, { ...context, invalidSegments });
  }

  const evaluator = createPathEvaluator(normalized.path);
  const scaleReference = Math.max(1, ...points.map((point) => magnitude(point)));

  // 2. The repeated member schedule is resolved on the emitted polyline table. The
  //    flat list is built once: a member lands at an exact arc length by
  //    interpolation along one chord, so no extra sample is inserted and the
  //    declared arc lengths cannot drift with the subdivider.
  const state = buildSampleState(evaluator, normalized);
  if (!(state.pathLength > DEGENERATE_LENGTH * scaleReference)) {
    invalidSegments.push({
      index: 0,
      code: SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath,
      detailType: 'ZeroLengthPath',
      position: points[0],
      arcLength: 0,
      message: `the whole path measures ${state.pathLength} units; a zero length path cannot be swept`,
    });
    diagnostics.push({
      code: SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath,
      severityType: 'Error',
      subjectType: 'Path',
      message: 'the path has zero length; the plan is refused and the control points are returned unchanged',
    });
    return rejectedResult(SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath, diagnostics, { ...context, invalidSegments });
  }
  let schedule = null;
  try {
    schedule = computePlacementSchedule(normalized, state.pathLength);
  } catch (error) {
    const code = error instanceof SweepPlanError ? error.code : SWEEP_ERROR_CODES.placementOutsidePath;
    diagnostics.push({
      code,
      severityType: 'Error',
      subjectType: 'Placement',
      message: error instanceof Error ? error.message : String(error),
    });
    return rejectedResult(code, diagnostics, { ...context, invalidSegments });
  }

  const samples = state.samples;
  for (const [index, sample] of samples.entries()) {
    sample.index = index;
    sample.parameter = { segment: sample.segment, u: sample.u };
  }

  // 3. Frames and rings.
  const frameResult = computeFrames(samples, {
    frameModeType: normalized.frameModeType,
    closed: normalized.path.closed,
    closedTwistCorrectionType: normalized.closedTwistCorrectionType,
  });
  diagnostics.push(...frameResult.diagnostics);
  const curvature = computeCurvature(samples, normalized.path.closed);
  for (const [index, sample] of samples.entries()) {
    sample.normal = frameResult.frames[index].normal;
    sample.binormal = frameResult.frames[index].binormal;
    sample.fallbackFrameUsed = frameResult.frames[index].fallbackFrameUsed;
    sample.curvature = curvature[index];
    sample.radius = curvature[index] > 1e-12 ? 1 / curvature[index] : Infinity;
  }
  const rings = buildRings(samples, frameResult.frames, normalized.profile);
  const profileDeviation = measureProfileDeviation(rings, normalized.profile);

  // The chord deviation is measured, not claimed: every emitted chord carries the
  // curve points at a quarter, a half and three quarters of its span, and the
  // distance from those points to the chord is what the plan reports. The readback
  // measures the same points against the mesh it actually built, so the two numbers
  // describe the same quantity.
  const chordProbes = [];
  for (let index = 0; index + 1 < samples.length; index += 1) {
    chordProbes.push({ sampleIndex: index, positions: samples[index + 1].probes.map((probe) => probe.position) });
  }
  if (normalized.path.closed) {
    chordProbes.push({ sampleIndex: samples.length - 1, positions: state.droppedSeam.probes.map((probe) => probe.position) });
  }
  let maxChordDeviation = 0;
  for (const entry of chordProbes) {
    const start = samples[entry.sampleIndex].position;
    const end = entry.sampleIndex + 1 < samples.length ? samples[entry.sampleIndex + 1].position : samples[0].position;
    for (const position of entry.positions) maxChordDeviation = Math.max(maxChordDeviation, distancePointToSegment(position, start, end));
  }

  const minCurvatureRadius = samples.reduce((minimum, sample) => Math.min(minimum, sample.radius), Infinity);

  // 4. Curvature criterion: the offset of the profile by its radial extent w_max
  //    folds exactly when the local radius of curvature reaches w_max, because the
  //    offset tangent is T * (1 - d * kappa_n) and |kappa_n| <= kappa.
  const allowedRadius = normalized.profile.maxRadialExtent;
  for (const sample of samples) {
    if (!(sample.radius <= allowedRadius * (1 + 1e-12))) continue;
    invalidSegments.push({
      index: sample.index,
      code: SWEEP_ERROR_CODES.curvatureExceedsProfileRadius,
      detailType: 'FoldAtCurvatureCentre',
      position: sample.position,
      arcLength: sample.arcLength,
      curvature: sample.curvature,
      radius: Number.isFinite(sample.radius) ? sample.radius : null,
      allowedRadius,
      message:
        `local curvature radius ${Number.isFinite(sample.radius) ? sample.radius.toFixed(6) : 'infinite'} is not larger than the ` +
        `profile radial extent ${allowedRadius.toFixed(6)}; the profile folds through the centre of curvature`,
    });
  }
  if (invalidSegments.length > 0) {
    diagnostics.push({
      code: SWEEP_ERROR_CODES.curvatureExceedsProfileRadius,
      severityType: 'Error',
      subjectType: 'Path',
      message:
        `${invalidSegments.length} sample(s) turn tighter than the profile radial extent ${allowedRadius.toFixed(6)}; ` +
        'the plan is refused, no control point is moved',
    });
  } else {
    const selfIntersections = detectSelfIntersection(rings, samples, {
      profileClosed: normalized.profile.closed,
      profileRadialExtent: normalized.profile.maxRadialExtent,
      closed: normalized.path.closed,
    });
    for (const hit of selfIntersections) {
      invalidSegments.push({
        index: hit.index,
        code: SWEEP_ERROR_CODES.selfIntersectionDetected,
        detailType: hit.detectionType,
        position: hit.position,
        arcLength: hit.startArcLength,
        otherIndex: hit.otherIndex ?? null,
        vertexIndex: hit.vertexIndex ?? null,
        message: hit.message,
      });
    }
    if (selfIntersections.length > 0) {
      diagnostics.push({
        code: SWEEP_ERROR_CODES.selfIntersectionDetected,
        severityType: 'Error',
        subjectType: 'Path',
        message: `${selfIntersections.length} sweep band(s) intersect another part of the sweep; the plan is refused, no control point is moved`,
      });
    }
  }

  // 5. Seam and interface report.
  const seamTangents = {
    start: evaluator.tangentAt(0, 0),
    end: evaluator.tangentAt(evaluator.segmentCount - 1, 1),
  };
  const seamReport = buildSeamReport({
    plan: normalized,
    samples,
    rings,
    frameResult,
    state,
    seamTangents,
    profile: normalized.profile,
  });
  if (seamReport.statusType === 'Discontinuous') {
    diagnostics.push(...seamReport.diagnostics);
    // A seam defect is a defect at a named place: the first or the last ring, or the
    // closure itself. It is reported like any other invalid segment.
    for (const [label, report] of [['StartInterface', seamReport.startInterface], ['EndInterface', seamReport.endInterface]]) {
      if (report === null || report.statusType === 'Continuous') continue;
      const atEnd = label === 'EndInterface';
      const index = atEnd ? samples.length - 1 : 0;
      invalidSegments.push({
        index,
        code: SWEEP_ERROR_CODES.interfaceSeamDiscontinuity,
        detailType: label,
        position: samples[index].position,
        arcLength: samples[index].arcLength,
        planeDistance: report.planeDistance,
        tangentAngleRad: report.tangentAngleRad,
        widthError: report.widthError,
        heightError: report.heightError,
        message:
          `the ${atEnd ? 'end' : 'start'} interface is out of tolerance: plane distance ${report.planeDistance.toExponential(3)}, ` +
          `tangent angle ${report.tangentAngleRad.toExponential(3)} rad, width error ${report.widthError.toExponential(3)}, ` +
          `height error ${report.heightError.toExponential(3)}`,
      });
    }
    if (seamReport.closed && (seamReport.positionGap > normalized.seamPositionTolerance || seamReport.tangentAngleJumpRad > normalized.seamAngleToleranceRad)) {
      invalidSegments.push({
        index: 0,
        code: SWEEP_ERROR_CODES.interfaceSeamDiscontinuity,
        detailType: 'ClosureSeam',
        position: samples[0].position,
        arcLength: 0,
        positionGap: seamReport.positionGap,
        tangentAngleJumpRad: seamReport.tangentAngleJumpRad,
        message:
          `the closed path is not continuous at its seam: position gap ${seamReport.positionGap.toExponential(3)}, ` +
          `tangent angle jump ${seamReport.tangentAngleJumpRad.toExponential(3)} rad`,
      });
    }
  }

  // 6. Placement transforms: one frame per scheduled arc length, transported from
  //    the left sample so the member follows the surface instead of an arbitrary
  //    roll. Identity is the schedule order, never a position.
  const placements = [];
  if (schedule !== null) {
    for (const [order, target] of schedule.targets.entries()) {
      const frame = placementFrameAt(samples, frameResult.frames, target, {
        closed: normalized.path.closed,
        pathLength: state.pathLength,
      });
      const orientation = orientationFor(normalized.repeatPlacements.alignmentType, frame.tangent, frame);
      placements.push({
        placementId: placementIdOf(normalized.curveId, order),
        index: order,
        leftSampleIndex: frame.leftSampleIndex,
        arcLength: frame.achievedArcLength,
        requestedArcLength: target,
        position: frame.position,
        alignmentType: normalized.repeatPlacements.alignmentType,
        memberType: normalized.repeatPlacements.memberType,
        memberSize: normalized.repeatPlacements.memberSize,
        basis: orientation,
        matrixRows: basisRows(orientation, frame.position),
      });
    }
  }
  const maxPlacementArcLengthError = placements.reduce(
    (maximum, placement) => Math.max(maximum, Math.abs(placement.arcLength - placement.requestedArcLength)),
    0,
  );

  for (const entry of schedule?.diagnostics ?? []) diagnostics.push(entry);

  const statusType = diagnostics.some((entry) => entry.severityType === 'Error') ? 'Rejected' : 'Planned';
  return {
    statusType,
    code: statusType === 'Planned' ? 'SweepPlanReady' : diagnostics.find((entry) => entry.severityType === 'Error').code,
    planVersion: SWEEP_PLAN_VERSION,
    planDigest,
    curveId: normalized.curveId,
    unitSystem: normalized.unitSystem,
    scaleLength: normalized.scaleLength,
    frameModeType: normalized.frameModeType,
    pathType: normalized.path.pathType,
    closed: normalized.path.closed,
    tolerance: context.tolerance,
    profile: context.profile,
    controlPoints,
    samples,
    chordProbes,
    arcLengthTable: samples.map((sample) => ({ index: sample.index, parameter: sample.parameter, arcLength: sample.arcLength })),
    rings,
    placements,
    totals: {
      pathLength: state.pathLength,
      curveArcLength: state.curveArcLength,
      sampleCount: samples.length,
      segmentCount: evaluator.segmentCount,
      ringVertexCount: normalized.profile.pointCount,
      profileEdgeCount: normalized.profile.edgeCount,
      placementCount: placements.length,
      minCurvatureRadius: Number.isFinite(minCurvatureRadius) ? minCurvatureRadius : null,
      maxCurvature: samples.reduce((maximum, sample) => Math.max(maximum, sample.curvature), 0),
      arcLengthTableKnots: state.arcLengthTableKnots,
      subdivisionDepthReached: state.maxDepthReached,
    },
    deviations: {
      maxChordDeviation,
      maxProfileDeviation: profileDeviation.maxProfileDeviation,
      maxProfileRadiusError: profileDeviation.maxRadiusError,
      maxProfileEdgeLengthError: profileDeviation.maxEdgeLengthError,
      maxPlacementArcLengthError,
    },
    invalidSegments,
    seamReport,
    diagnostics,
    lossReport: {
      entries: diagnostics.map((entry) => ({
        code: entry.code,
        severityType: entry.severityType,
        subjectType: entry.subjectType ?? 'Sweep',
        subject: entry.subject ?? normalized.curveId,
        message: entry.message,
      })),
    },
  };
}

/**
 * One flattening pass plus the arc-length table of its output.
 *
 * The emitted samples of a closed path repeat the first position as their last
 * element (the seam). That duplicate is dropped from `samples` after the length of
 * the closing chord has been measured, so the mesh closes on the ring it already
 * has instead of on a zero area band.
 */
function buildSampleState(evaluator, normalized) {
  const flattened = flattenPath(evaluator, {
    chordTolerance: normalized.chordTolerance,
    angleToleranceRad: normalized.angleToleranceRad,
    maxSubdivisionDepth: normalized.maxSubdivisionDepth,
  });
  const full = flattened.samples.map((entry) => ({ ...entry, arcLength: 0 }));
  let accumulated = 0;
  for (let index = 1; index < full.length; index += 1) {
    accumulated += distance(full[index - 1].position, full[index].position);
    full[index].arcLength = accumulated;
  }
  const closed = normalized.path.closed;
  const kept = closed ? full.slice(0, -1) : full;
  const count = kept.length;
  for (const [index, sample] of kept.entries()) {
    // Tangent estimate from the two neighbouring positions: symmetric inside the
    // path, cyclic at the seam of a closed path, so the seam is measured with the
    // same stencil as every other sample.
    const left = closed ? kept[((index - 1) % count + count) % count] : kept[Math.max(0, index - 1)];
    const right = closed ? kept[(index + 1) % count] : kept[Math.min(count - 1, index + 1)];
    sample.tangent = normalize(subtract(right.position, left.position)) ?? evaluator.tangentAt(sample.segment, sample.u) ?? [1, 0, 0];
    sample.segmentChordDeviation = sample.deviation;
  }
  return {
    samples: kept,
    pathLength: accumulated,
    curveArcLength: buildArcLengthTable(evaluator).total,
    arcLengthTableKnots: full.length,
    maxDepthReached: flattened.maxDepthReached,
    droppedSeam: closed ? full[full.length - 1] : null,
  };
}

function buildSeamReport(options) {
  const { plan, samples, rings, frameResult, state, seamTangents, profile } = options;
  const closed = plan.path.closed;
  const diagnostics = [];
  const first = samples[0];
  const last = samples[samples.length - 1];
  // The seam of a closed path is the one place where the parameter domain wraps:
  // both the position gap and the tangent jump are measured against the duplicate
  // sample the flattening emitted at the end of the domain.
  const positionGap = closed ? distance(state.droppedSeam.position, first.position) : distance(last.position, first.position);
  const tangentAngleJumpRad = closed ? angleBetween(seamTangents.start, seamTangents.end) : angleBetween(first.tangent, last.tangent);

  // Closure ring: the profile placed on the frame the transport reaches at the
  // seam. For a closed loop it must coincide with the first ring.
  let closureVertexGap = 0;
  if (closed) {
    const closureRing = profile.points.map((point) => add(
      add(frameResult.closure.position, scale(frameResult.closure.normal, point[0] - profile.origin[0])),
      scale(frameResult.closure.binormal, point[1] - profile.origin[1]),
    ));
    for (const [index, vertex] of closureRing.entries()) {
      closureVertexGap = Math.max(closureVertexGap, distance(vertex, rings[0].vertices[index]));
    }
  }

  // Mesh level seam measures: the chord the closing band spans and the angle it makes
  // with the first band. The independent readback can measure exactly these two from
  // the rings, so the seam claim is falsifiable on the built geometry.
  let closingChordLength = null;
  let closingChordAngleRad = null;
  if (closed && samples.length > 1) {
    const closingDirection = subtract(first.position, last.position);
    const firstDirection = subtract(samples[1].position, first.position);
    closingChordLength = magnitude(closingDirection);
    closingChordAngleRad = angleBetween(closingDirection, firstDirection);
  }

  const startInterface = plan.startInterface === null
    ? null
    : interfaceReport(plan.startInterface, rings[0].center, rings[0].vertices, first.tangent);
  const endInterface = plan.endInterface === null
    ? null
    : interfaceReport(plan.endInterface, rings[rings.length - 1].center, rings[rings.length - 1].vertices, last.tangent);

  if (closed && (tangentAngleJumpRad > plan.seamAngleToleranceRad || positionGap > plan.seamPositionTolerance)) {
    diagnostics.push({
      code: SWEEP_ERROR_CODES.interfaceSeamDiscontinuity,
      severityType: 'Error',
      subjectType: 'Closure',
      subject: plan.curveId,
      message:
        `the closed path is not continuous at its seam: position gap ${positionGap.toExponential(3)} ` +
        `(tolerance ${plan.seamPositionTolerance}), tangent angle jump ${tangentAngleJumpRad.toExponential(3)} rad ` +
        `(tolerance ${plan.seamAngleToleranceRad})`,
    });
  }
  for (const [label, report] of [['start', startInterface], ['end', endInterface]]) {
    if (report === null || report.statusType === 'Continuous') continue;
    diagnostics.push({
      code: SWEEP_ERROR_CODES.interfaceSeamDiscontinuity,
      severityType: 'Error',
      subjectType: 'Interface',
      subject: `${plan.curveId}/${label}`,
      message:
        `the ${label} interface is out of tolerance: plane distance ${report.planeDistance.toExponential(3)} ` +
        `(tolerance ${report.positionTolerance}), tangent/normal angle ${report.tangentAngleRad.toExponential(3)} rad ` +
        `(tolerance ${report.normalAngleToleranceRad}), width error ${report.widthError.toExponential(3)} ` +
        `(tolerance ${report.widthTolerance}), height error ${report.heightError.toExponential(3)} (tolerance ${report.heightTolerance})`,
    });
  }

  return {
    statusType: diagnostics.length === 0 ? 'Continuous' : 'Discontinuous',
    closed,
    positionGap,
    tangentAngleJumpRad,
    twistDefectRad: closed ? frameResult.twistDefectRad : null,
    twistCorrectionType: plan.closedTwistCorrectionType,
    twistCorrectionRad: closed ? frameResult.twistCorrectionRad : null,
    closureVertexGap: closed ? closureVertexGap : null,
    closingChordLength,
    closingChordAngleRad,
    startInterface,
    endInterface,
    diagnostics,
  };
}

function interfaceReport(declared, center, vertices, tangent) {
  const { point, normal, width, height, positionTolerance, normalAngleToleranceRad, widthTolerance, heightTolerance } = declared;
  const planeDistance = Math.abs(dot(subtract(center, point), normal));
  const tangentAngle = Math.acos(clamp(Math.abs(dot(tangent, normal)), -1, 1));
  // Interface basis: the world up projected onto the interface plane is the height
  // axis and the remaining in-plane axis is the width axis. The readback process
  // applies the same convention, so both sides measure the same extent.
  let heightAxis = normalize(subtract([0, 0, 1], scale(normal, dot([0, 0, 1], normal))));
  if (heightAxis === null) heightAxis = normalize(subtract([0, 1, 0], scale(normal, dot([0, 1, 0], normal)))) ?? [0, 1, 0];
  const widthAxis = normalize(cross(heightAxis, normal)) ?? [1, 0, 0];
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (const vertex of vertices) {
    const offset = subtract(vertex, point);
    const alongWidth = dot(offset, widthAxis);
    const alongHeight = dot(offset, heightAxis);
    minWidth = Math.min(minWidth, alongWidth);
    maxWidth = Math.max(maxWidth, alongWidth);
    minHeight = Math.min(minHeight, alongHeight);
    maxHeight = Math.max(maxHeight, alongHeight);
  }
  const measuredWidth = maxWidth - minWidth;
  const measuredHeight = maxHeight - minHeight;
  const widthError = Math.abs(measuredWidth - width);
  const heightError = Math.abs(measuredHeight - height);
  const continuous = planeDistance <= positionTolerance &&
    tangentAngle <= normalAngleToleranceRad &&
    widthError <= widthTolerance &&
    heightError <= heightTolerance;
  return {
    statusType: continuous ? 'Continuous' : 'Discontinuous',
    planeDistance,
    tangentAngleRad: tangentAngle,
    positionTolerance,
    normalAngleToleranceRad,
    widthTolerance,
    heightTolerance,
    // The declared opening travels with the report so the independent readback can
    // recompute it from the mesh with the same convention.
    point,
    normal,
    width,
    height,
    declaredWidth: width,
    declaredHeight: height,
    measuredWidth,
    measuredHeight,
    widthError,
    heightError,
  };
}

// ---------------------------------------------------------------------------------------------
// Declarative verification of an independent readback
// ---------------------------------------------------------------------------------------------

function toleranceOf(expected, key) {
  const provided = expected?.tolerances?.[key];
  if (typeof provided === 'number' && Number.isFinite(provided)) return provided;
  return DEFAULT_TOLERANCES[key];
}

function finishVerification(checks, lossReport) {
  const failed = checks.filter((entry) => entry.statusType === 'Failed').length;
  const errors = lossReport.entries.filter((entry) => entry.severityType === 'Error').length;
  return {
    statusType: failed === 0 && errors === 0 ? 'Verified' : 'Failed',
    checkCount: checks.length,
    passedCount: checks.filter((entry) => entry.statusType === 'Passed').length,
    failedCount: failed,
    warningCount: lossReport.entries.filter((entry) => entry.severityType === 'Warning').length,
    checks,
    lossReport,
  };
}

/**
 * Compare an independent readback against the plan it claims to have built.
 *
 * The readback process measures the mesh; this function decides. Every check is
 * named, and a failed check is an `Error` entry in the loss report: a readback that
 * merely opened the file proves nothing.
 */
export function verifySweepReadback(readback, expected) {
  const checks = [];
  const lossReport = { entries: [], missingPlacements: [], duplicatePlacementIds: [], unassertedDeclarationMembers: [] };
  const plan = expected?.plan ?? null;
  const tolerance = (key) => toleranceOf(expected, key);

  const push = (code, subject, message, passed) => {
    checks.push({ code, statusType: passed ? 'Passed' : 'Failed', subject, message });
    if (!passed) lossReport.entries.push({ code, severityType: 'Error', subjectType: 'Sweep', subject, message });
    return passed;
  };

  // Whatever the readback process already found is carried into the report first, so an
  // early return below cannot hide the reason the measurement section is missing.
  if (readback !== null && typeof readback === 'object' && Array.isArray(readback.lossReport?.entries)) {
    for (const entry of readback.lossReport.entries) {
      if (entry.severityType !== 'Error') continue;
      lossReport.entries.push({
        code: entry.code,
        severityType: entry.severityType,
        subjectType: entry.subjectType ?? 'Readback',
        subject: entry.subject ?? (plan?.curveId ?? 'sweep'),
        message: entry.message,
      });
    }
  }

  if (plan === null || readback === null || typeof readback !== 'object') {
    push('ReadbackDocumentMissing', 'readback', 'the readback document or the plan it is compared with is missing', false);
    return finishVerification(checks, lossReport);
  }
  if (readback.statusType !== 'Read') {
    push('ReadbackFailed', 'readback.statusType', `the readback reports ${String(readback.statusType)}`, false);
    return finishVerification(checks, lossReport);
  }
  const sweep = readback.sweep ?? null;
  if (sweep === null) {
    push('ReadbackDocumentMissing', 'readback.sweep', 'the readback carries no sweep measurement section', false);
    return finishVerification(checks, lossReport);
  }

  // A missing measurement must fail instead of comparing as zero: an absent number is
  // not a small deviation, and a comparison against `undefined` would pass every
  // "at most" check below.
  const measuredFields = [
    'measuredArcLength', 'maxChordDeviation', 'maxProfileDeviation',
    'maxRingCenterOffset', 'maxFrameAngleError', 'ringCount', 'ringVertexCount', 'vertexCount',
  ];
  const missingMeasurements = measuredFields.filter((key) => typeof sweep[key] !== 'number' || !Number.isFinite(sweep[key]));
  if (missingMeasurements.length > 0) {
    push(
      'ReadbackMeasurementMissing',
      'sweep',
      `the readback does not measure ${missingMeasurements.join(', ')}; a missing measurement cannot verify anything`,
      false,
    );
    return finishVerification(checks, lossReport);
  }

  push('SweepCurveIdentityMismatch', 'sweep.curveId', `readback curveId ${String(sweep.curveId)} against the declared ${String(plan.curveId)}`, sweep.curveId === plan.curveId);
  push(
    'SweepPlanProvenanceMismatch',
    'sweep.planDigest',
    `readback plan digest ${String(readback.planDigest)} against ${String(plan.planDigest)}`,
    readback.planDigest === plan.planDigest,
  );
  push(
    'SweepUnitMismatch',
    'unit',
    `readback units ${String(readback.unit?.unitSystem)}/${String(readback.unit?.scaleLength)} against ${plan.unitSystem}/${plan.scaleLength}`,
    readback.unit?.unitSystem === plan.unitSystem && Math.abs((readback.unit?.scaleLength ?? 0) - plan.scaleLength) <= 1e-9,
  );

  const declaredSampleCount = plan.totals.sampleCount;
  const declaredRingVertexCount = plan.totals.ringVertexCount;
  push(
    'SweepTopologyMismatch',
    'sweep.topology',
    `readback ${String(sweep.ringCount)} rings x ${String(sweep.ringVertexCount)} vertices in ${String(sweep.vertexOrderType)} order ` +
      `(vertex count ${String(sweep.vertexCount)}) against the declared ${declaredSampleCount} x ${declaredRingVertexCount} RingMajor`,
    sweep.ringCount === declaredSampleCount &&
      sweep.ringVertexCount === declaredRingVertexCount &&
      sweep.vertexOrderType === 'RingMajor' &&
      sweep.vertexCount === declaredSampleCount * declaredRingVertexCount,
  );

  // The declared length is measured on the emitted polyline, i.e. the same chain of
  // chords the mesh carries, so the two numbers have to agree tightly rather than
  // "within a visual budget".
  const arcLengthTolerance = tolerance('arcLengthRelativeTolerance') * Math.max(1, Math.abs(plan.totals.pathLength));
  const arcLengthError = Math.abs(sweep.measuredArcLength - plan.totals.pathLength);
  push(
    'SweepArcLengthMismatch',
    'sweep.measuredArcLength',
    `measured chord length ${Number(sweep.measuredArcLength).toFixed(9)} against the declared polyline length ` +
      `${plan.totals.pathLength.toFixed(9)} (error ${arcLengthError.toExponential(3)}, budget ${arcLengthTolerance.toExponential(3)})`,
    arcLengthError <= arcLengthTolerance,
  );
  push(
    'SweepChordDeviationExceeded',
    'sweep.maxChordDeviation',
    `measured chord deviation ${Number(sweep.maxChordDeviation).toExponential(3)} against the declared ` +
      `${plan.deviations.maxChordDeviation.toExponential(3)} with tolerance ${plan.tolerance.chordTolerance}`,
    Number(sweep.maxChordDeviation) <= plan.tolerance.chordTolerance * (1 + 1e-6),
  );
  push(
    'SweepProfileDeviationExceeded',
    'sweep.maxProfileDeviation',
    `measured profile rigidity deviation ${Number(sweep.maxProfileDeviation).toExponential(3)} against tolerance ${tolerance('profileDeviationTolerance')}`,
    Number(sweep.maxProfileDeviation) <= tolerance('profileDeviationTolerance'),
  );
  push(
    'SweepRingCenterOffsetExceeded',
    'sweep.maxRingCenterOffset',
    `measured ring centre offset ${Number(sweep.maxRingCenterOffset).toExponential(3)} against tolerance ` +
      `${tolerance('placementPositionTolerance') + plan.tolerance.chordTolerance}`,
    Number(sweep.maxRingCenterOffset) <= tolerance('placementPositionTolerance') + plan.tolerance.chordTolerance,
  );
  push(
    'SweepFrameOrientationMismatch',
    'sweep.maxFrameAngleError',
    `measured ring plane against the declared tangent: ${Number(sweep.maxFrameAngleError).toExponential(3)} rad against tolerance ` +
      `${tolerance('frameAngleToleranceRad') + plan.tolerance.angleToleranceRad}`,
    Number(sweep.maxFrameAngleError) <= tolerance('frameAngleToleranceRad') + plan.tolerance.angleToleranceRad,
  );

  // The author's control curve must still be there and still carry the declared
  // control points: the sweep geometry is a derived candidate, the curve is the
  // editable source.
  const controlCurve = readback.controlCurve ?? null;
  const expectedPoints = plan.controlPoints;
  push(
    'ControlCurveMismatch',
    'controlCurve',
    `the control curve carries ${String(controlCurve?.pointCount)} point(s) against the declared ${expectedPoints.length}, ` +
      'and every control point keeps its coordinates',
    controlCurve !== null &&
      controlCurve.pointCount === expectedPoints.length &&
      Array.isArray(controlCurve.points) &&
      controlCurve.points.length === expectedPoints.length &&
      expectedPoints.every((point, index) => distance(point, controlCurve.points[index]) <= tolerance('placementPositionTolerance')),
  );

  // Placements.
  const placements = Array.isArray(readback.placements) ? readback.placements : [];
  const declaredPlacements = plan.placements;
  const seen = new Set();
  let propertiesMissing = 0;
  for (const placement of placements) {
    if (typeof placement.placementId !== 'string' || placement.placementId.length === 0) {
      propertiesMissing += 1;
      lossReport.missingPlacements.push(placement.objectName ?? 'unknown');
      continue;
    }
    if (seen.has(placement.placementId)) {
      lossReport.duplicatePlacementIds.push(placement.placementId);
      continue;
    }
    seen.add(placement.placementId);
  }
  const missingIds = declaredPlacements.map((entry) => entry.placementId).filter((id) => !seen.has(id));
  for (const id of missingIds) lossReport.missingPlacements.push(id);
  push(
    'PlacementCountMismatch',
    'placements',
    `readback carries ${placements.length} identified member(s) against the declared ${declaredPlacements.length}`,
    placements.length === declaredPlacements.length,
  );
  push(
    'PlacementIdentityMismatch',
    'placements.placementId',
    `${missingIds.length} missing identity/identities${missingIds.length > 0 ? ` (${missingIds.slice(0, 4).join(', ')})` : ''}, ` +
      `${lossReport.duplicatePlacementIds.length} duplicate identity/identities, ${propertiesMissing} member(s) without the declared properties`,
    missingIds.length === 0 && lossReport.duplicatePlacementIds.length === 0 && propertiesMissing === 0,
  );

  const byId = new Map(placements.filter((entry) => typeof entry.placementId === 'string').map((entry) => [entry.placementId, entry]));
  let maxArcLengthError = 0;
  let maxPositionError = 0;
  let maxMatrixError = 0;
  let maxMemberDimensionError = 0;
  let curveIdFailures = 0;
  for (const declared of declaredPlacements) {
    const actual = byId.get(declared.placementId);
    if (actual === undefined) continue;
    if (actual.curveId !== plan.curveId) curveIdFailures += 1;
    maxArcLengthError = Math.max(maxArcLengthError, Math.abs(actual.arcLength - declared.arcLength));
    maxPositionError = Math.max(maxPositionError, distance(actual.location, declared.position));
    if (Array.isArray(actual.matrixRows) && actual.matrixRows.length === 4) {
      for (const [row, values] of declared.matrixRows.entries()) {
        for (const [column, value] of values.entries()) {
          maxMatrixError = Math.max(maxMatrixError, Math.abs(actual.matrixRows[row][column] - value));
        }
      }
    }
    for (const [axis, expectedSize] of declared.memberSize.entries()) {
      const measuredSize = actual.memberDimensions?.[axis];
      if (typeof measuredSize === 'number') maxMemberDimensionError = Math.max(maxMemberDimensionError, Math.abs(measuredSize - expectedSize));
    }
  }
  push(
    'PlacementArcLengthMismatch',
    'placements.arcLength',
    `largest placement arc length error ${maxArcLengthError.toExponential(3)} against tolerance ${tolerance('placementPositionTolerance')}`,
    maxArcLengthError <= tolerance('placementPositionTolerance'),
  );
  push(
    'PlacementTransformMismatch',
    'placements.matrixRows',
    `largest placement position error ${maxPositionError.toExponential(3)} and matrix element error ${maxMatrixError.toExponential(3)}`,
    maxPositionError <= tolerance('placementPositionTolerance') * 10 && maxMatrixError <= tolerance('placementAngleToleranceRad'),
  );
  push(
    'PlacementCustomPropertyMismatch',
    'placements.curveId',
    `every member must carry the declared maho_curve_id; ${curveIdFailures} member(s) do not`,
    curveIdFailures === 0,
  );
  push(
    'PlacementMeshShareMismatch',
    'placementSummary.sharedMeshUsers',
    `the member mesh is shared by ${String(readback.placementSummary?.sharedMeshUsers)} object(s) for ${declaredPlacements.length} placement(s)`,
    (readback.placementSummary?.sharedMeshUsers ?? 0) === declaredPlacements.length,
  );
  push(
    'PlacementMemberSizeMismatch',
    'placements.memberDimensions',
    `largest member dimension error ${maxMemberDimensionError.toExponential(3)} against tolerance ${tolerance('memberDimensionTolerance')}`,
    maxMemberDimensionError <= tolerance('memberDimensionTolerance'),
  );

  // Seam.
  const seam = readback.seam ?? null;
  const declaredSeam = plan.seamReport;
  push(
    'SeamContinuityMismatch',
    'seam.statusType',
    `readback seam reports ${String(seam?.statusType)} against the declared ${declaredSeam.statusType}`,
    seam !== null && seam.statusType === declaredSeam.statusType,
  );
  for (const label of ['startInterface', 'endInterface']) {
    const declaredInterface = declaredSeam[label];
    const measuredInterface = seam?.[label] ?? null;
    if (declaredInterface === null) {
      push('SeamContinuityMismatch', `seam.${label}`, `no ${label} was declared, and none may be asserted`, measuredInterface === null || measuredInterface === undefined);
      continue;
    }
    push(
      'SeamContinuityMismatch',
      `seam.${label}`,
      `${label}: plane distance ${Number(measuredInterface?.planeDistance).toExponential(3)}, tangent angle ` +
        `${Number(measuredInterface?.tangentAngleRad).toExponential(3)} rad, width error ${Number(measuredInterface?.widthError).toExponential(3)}, ` +
        `height error ${Number(measuredInterface?.heightError).toExponential(3)}`,
      measuredInterface !== null &&
        measuredInterface.statusType === declaredInterface.statusType &&
        measuredInterface.planeDistance <= declaredInterface.positionTolerance &&
        measuredInterface.tangentAngleRad <= declaredInterface.normalAngleToleranceRad &&
        measuredInterface.widthError <= declaredInterface.widthTolerance &&
        measuredInterface.heightError <= declaredInterface.heightTolerance,
    );
  }
  if (declaredSeam.closed) {
    // What the mesh can prove about the seam: the closing band is the chord the plan
    // says it is, and it leaves the first ring at the planned angle. The transport
    // closure defect itself was proven when the plan was computed.
    const measuredChord = seam?.closingChordLength;
    const measuredAngle = seam?.closingChordAngleRad;
    push(
      'SeamContinuityMismatch',
      'seam.closingChord',
      `closing band ${Number(measuredChord).toExponential(6)} against the declared ${Number(declaredSeam.closingChordLength).toExponential(6)}, ` +
        `angle ${Number(measuredAngle).toExponential(6)} rad against ${Number(declaredSeam.closingChordAngleRad).toExponential(6)} rad`,
      typeof measuredChord === 'number' &&
        Number.isFinite(measuredChord) &&
        Math.abs(measuredChord - declaredSeam.closingChordLength) <= plan.tolerance.seamPositionTolerance,
    );
    push(
      'SeamContinuityMismatch',
      'seam.closingChordAngle',
      `closing band angle ${Number(measuredAngle).toExponential(6)} rad against the declared ` +
        `${Number(declaredSeam.closingChordAngleRad).toExponential(6)} rad`,
      typeof measuredAngle === 'number' &&
        Number.isFinite(measuredAngle) &&
        Math.abs(measuredAngle - declaredSeam.closingChordAngleRad) <= plan.tolerance.seamAngleToleranceRad,
    );
  }


  const summary = finishVerification(checks, lossReport);
  summary.maxPlacementArcLengthError = maxArcLengthError;
  summary.maxPlacementPositionError = maxPositionError;
  summary.maxPlacementMatrixError = maxMatrixError;
  summary.maxMemberDimensionError = maxMemberDimensionError;
  summary.arcLengthError = arcLengthError;
  summary.measuredArcLength = sweep.measuredArcLength;
  summary.declaredArcLength = plan.totals.pathLength;
  return summary;
}

/** The digest of a plan document, for provenance checks on both sides. */
export function sweepPlanDigest(plan) {
  return canonicalDigest(validateSweepPlan(plan));
}
