// The measurement kernel: perspective frustum clipping, Möller-Trumbore ray /
// triangle first-hit queries over a median-split BVH, deterministic surface
// sampling, and the coverage verdict that every caller shares.
//
// Every number in a coverage report comes from one of three places:
//
//   * the request (what has to be observed, and from how many independent views);
//   * the scene geometry (world space triangles, either handed in by a caller or
//     measured inside a real `.blend` by the Blender process);
//   * a ray cast (which sample is visible from which camera, and what blocks the
//     rest).
//
// Nothing is guessed. A target is never "probably covered": an observation that
// sees nothing contributes nothing, a single image can never satisfy a policy
// that requires two independent views, and a target whose samples are blocked by
// a foreground object is reported as `Occluded` with the blocking object and the
// measured first-hit distance.
//
// The algorithms are the standard ones and are named in the source:
//
//   * perspective frustum: half-space tests in camera space against the four side
//     planes plus the near/far clip distances;
//   * ray / triangle: Möller-Trumbore (Journal of Graphics Tools, 1997),
//     double sided, with a documented epsilon;
//   * BVH: median split on the longest centroid axis, leaves of a handful of
//     triangles, deterministic ordering; the same structure a production ray
//     tracer builds before it does anything else;
//   * surface sampling: area-weighted stratification, with the R2 low discrepancy
//     sequence (Roberts, 2018) inside each sample, so the same triangle soup and
//     the same sample count always yield the same samples on every machine.
//
// The module is pure and deterministic: no file, no environment, no clock.

import {
  COVERAGE_SCHEMA_VERSION,
  COVERAGE_STATUS_TYPES,
  DIRECTION_TYPES,
  FAILURE_CODES,
  OBSERVATION_STATUS_TYPES,
  UNCOVERED_REGION_TYPES,
  computeCameraPoseDigest,
  computeCoveragePolicyDigest,
  computeCoverageRequestDigest,
  computeSamplesDigest,
  effectiveRequiredVisibleRatio,
  normalizeCoverageRequest,
} from './schema.mjs';

/** Relative distance tolerance that separates "the sample itself" from "something in front of it". */
export const HIT_DISTANCE_TOLERANCE = 1e-4;

/** Samples reported in `uncoveredSurfacePoints`; the true count is always reported beside it. */
export const MAXIMUM_UNCOVERED_POINTS = 512;

const LEAF_TRIANGLES = 6;
const MAXIMUM_BVH_DEPTH = 64;
const TRIANGLE_EPSILON = 1e-9;
const RAY_EPSILON = 1e-12;
const R2_SEQUENCE_A = 0.7548776662466927;
const R2_SEQUENCE_B = 0.5698402909980532;
const AZIMUTH_SECTOR_DEGREES = 60;
const ELEVATION_SECTOR_DEGREES = 30;

export class CoverageGeometryError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'CoverageGeometryError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Vector helpers
// ---------------------------------------------------------------------------------------------

export function add(left, right) {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
}

export function subtract(left, right) {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

export function multiply(vector, scalar) {
  return [vector[0] * scalar, vector[1] * scalar, vector[2] * scalar];
}

export function dot(left, right) {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

export function cross(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

export function length(vector) {
  return Math.sqrt(dot(vector, vector));
}

export function normalize(vector) {
  const magnitude = length(vector);
  if (!(magnitude > 0)) throw new CoverageGeometryError('coverage.geometry-degenerate', 'cannot normalise the zero vector');
  return multiply(vector, 1 / magnitude);
}

export function distance(left, right) {
  return length(subtract(left, right));
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

function toDegrees(radians) {
  return (radians * 180) / Math.PI;
}

// ---------------------------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------------------------

/**
 * The two half-angle tangents of a camera model.
 *
 * Sensor fit follows the camera model every DCC uses: `HORIZONTAL` fits
 * `sensorWidthMm` to the image width, `VERTICAL` fits `sensorHeightMm` to the
 * image height, and `AUTO` fits the sensor width to the larger image dimension.
 * The other axis follows from the aspect ratio, which is why an observation's
 * resolution is part of the measurement rather than a presentation detail.
 */
export function sensorHalfAngles(optics, resolution) {
  const aspect = resolution.width / resolution.height;
  let tanX;
  let tanY;
  if (optics.sensorFitType === 'HORIZONTAL') {
    tanX = optics.sensorWidthMm / 2 / optics.focalLengthMm;
    tanY = tanX / aspect;
  } else if (optics.sensorFitType === 'VERTICAL') {
    tanY = optics.sensorHeightMm / 2 / optics.focalLengthMm;
    tanX = tanY * aspect;
  } else {
    const fitted = optics.sensorWidthMm / 2 / optics.focalLengthMm;
    if (resolution.width >= resolution.height) {
      tanX = fitted;
      tanY = fitted / aspect;
    } else {
      tanY = fitted;
      tanX = fitted * aspect;
    }
  }
  return { tanX, tanY, aspect };
}

/** Build the orthonormal camera frame from a declared pose. */
export function createCameraBasis(pose, resolution) {
  if (!pose || typeof pose !== 'object') throw new CoverageGeometryError('coverage.camera', 'a camera pose is required');
  const forward = normalize(subtract(pose.lookAtPoint, pose.location));
  const right = normalize(cross(forward, pose.upVector));
  const up = normalize(cross(right, forward));
  const { tanX, tanY, aspect } = sensorHalfAngles(pose, resolution);
  return {
    position: [...pose.location],
    forward,
    right,
    up,
    tanX,
    tanY,
    near: pose.clipStart,
    far: pose.clipEnd,
    aspect,
    resolution: { width: resolution.width, height: resolution.height },
    horizontalFovDegrees: toDegrees(2 * Math.atan(tanX)),
    verticalFovDegrees: toDegrees(2 * Math.atan(tanY)),
  };
}

/** The eight corners of the finite frustum, for diagnostics and tests. */
export function frustumCorners(camera) {
  const corners = [];
  for (const depth of [camera.near, camera.far]) {
    const halfX = depth * camera.tanX;
    const halfY = depth * camera.tanY;
    for (const signX of [-1, 1]) {
      for (const signY of [-1, 1]) {
        corners.push(
          add(
            add(add(camera.position, multiply(camera.forward, depth)), multiply(camera.right, signX * halfX)),
            multiply(camera.up, signY * halfY),
          ),
        );
      }
    }
  }
  return corners;
}

/**
 * Perspective frustum containment.
 *
 * `inside` is true only when the point is in front of the near plane, behind the
 * far plane and within both pairs of side planes. `frustumReasonType` says which
 * test rejected it, so an "outside the frame" sample is never confused with an
 * "occluded" one.
 */
export function pointInFrustum(camera, point) {
  const relative = subtract(point, camera.position);
  const depth = dot(relative, camera.forward);
  // A point exactly on the near or far plane is inside; the relative epsilon only
  // absorbs floating point round-off in the dot product, not a real distance.
  if (depth < camera.near - 1e-9 * Math.max(1, camera.near)) {
    return { inside: false, depth, horizontal: 0, vertical: 0, frustumReasonType: 'BehindNearPlane' };
  }
  if (depth > camera.far + 1e-9 * Math.max(1, camera.far)) {
    return { inside: false, depth, horizontal: 0, vertical: 0, frustumReasonType: 'BeyondFarPlane' };
  }
  const horizontal = dot(relative, camera.right);
  const vertical = dot(relative, camera.up);
  const halfWidth = depth * camera.tanX + 1e-9;
  const halfHeight = depth * camera.tanY + 1e-9;
  if (Math.abs(horizontal) > halfWidth) {
    return { inside: false, depth, horizontal, vertical, frustumReasonType: 'OutsideHorizontalPlane' };
  }
  if (Math.abs(vertical) > halfHeight) {
    return { inside: false, depth, horizontal, vertical, frustumReasonType: 'OutsideVerticalPlane' };
  }
  return { inside: true, depth, horizontal, vertical, frustumReasonType: 'Inside' };
}

/**
 * Project sample points to image space and report how much of the frame their
 * bounding rectangle covers. This is the measured basis of a "the target is too
 * small in the only picture we have" proposal, never an estimate.
 */
export function projectPointsToImage(camera, points, resolution) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let projectedCount = 0;
  let insideImageCount = 0;
  for (const point of points) {
    const frustum = pointInFrustum(camera, point);
    if (frustum.frustumReasonType === 'BehindNearPlane' || frustum.frustumReasonType === 'BeyondFarPlane') continue;
    const normalizedX = frustum.horizontal / (frustum.depth * camera.tanX);
    const normalizedY = frustum.vertical / (frustum.depth * camera.tanY);
    projectedCount += 1;
    minX = Math.min(minX, normalizedX);
    maxX = Math.max(maxX, normalizedX);
    minY = Math.min(minY, normalizedY);
    maxY = Math.max(maxY, normalizedY);
    if (Math.abs(normalizedX) <= 1 && Math.abs(normalizedY) <= 1) insideImageCount += 1;
  }
  if (projectedCount === 0) {
    return { screenFraction: 0, projectedCount: 0, insideImageCount: 0, bounds: null };
  }
  const pixelWidth = ((Math.min(maxX, 1) - Math.max(minX, -1)) / 2) * resolution.width;
  const pixelHeight = ((Math.min(maxY, 1) - Math.max(minY, -1)) / 2) * resolution.height;
  const screenFraction = clamp((pixelWidth * pixelHeight) / (resolution.width * resolution.height), 0, 1);
  return {
    screenFraction,
    projectedCount,
    insideImageCount,
    bounds: { minX: Math.max(minX, -1), maxX: Math.min(maxX, 1), minY: Math.max(minY, -1), maxY: Math.min(maxY, 1) },
  };
}

// ---------------------------------------------------------------------------------------------
// Direction classification
// ---------------------------------------------------------------------------------------------

/**
 * Classify a viewpoint direction relative to a target.
 *
 * The azimuth is measured in the target's own frame: zero points out of the
 * declared front face, positive towards the derived right axis. The azimuth is
 * split into three equal sectors (front, side, back) and the elevation into
 * `High` (at or above +30 degrees) and `Low` (at or below -30 degrees). A
 * direction can carry two labels at once, because a high front view really does
 * cover both requirements.
 */
export function classifyViewpointDirection(position, centroid, orientation) {
  const relative = normalize(subtract(position, centroid));
  const elevation = Math.asin(clamp(dot(relative, orientation.upAxis), -1, 1));
  const horizontalComponent = dot(relative, orientation.upAxis);
  const horizontal = subtract(relative, multiply(orientation.upAxis, horizontalComponent));
  const horizontalLength = length(horizontal);
  let azimuthDegrees = 0;
  if (horizontalLength > 1e-12) {
    const direction = multiply(horizontal, 1 / horizontalLength);
    azimuthDegrees = toDegrees(Math.atan2(dot(direction, orientation.rightAxis), dot(direction, orientation.frontAxis)));
  }
  const elevationDegrees = toDegrees(elevation);
  const absoluteAzimuth = Math.abs(azimuthDegrees);
  const directionTypes = [];
  if (absoluteAzimuth <= AZIMUTH_SECTOR_DEGREES) directionTypes.push('Front');
  else if (absoluteAzimuth <= 2 * AZIMUTH_SECTOR_DEGREES) directionTypes.push('Side');
  else directionTypes.push('Back');
  if (elevationDegrees >= ELEVATION_SECTOR_DEGREES) directionTypes.push('High');
  else if (elevationDegrees <= -ELEVATION_SECTOR_DEGREES) directionTypes.push('Low');
  return { azimuthDegrees, elevationDegrees, directionTypes };
}

/** Classify a surface normal with the same sector geometry, for uncovered-area reports. */
export function classifySurfaceDirection(normal, orientation) {
  const direction = normalize(normal);
  const elevation = Math.asin(clamp(dot(direction, orientation.upAxis), -1, 1));
  const horizontalComponent = dot(direction, orientation.upAxis);
  const horizontal = subtract(direction, multiply(orientation.upAxis, horizontalComponent));
  const horizontalLength = length(horizontal);
  let azimuthDegrees = 0;
  if (horizontalLength > 1e-12) {
    const projected = multiply(horizontal, 1 / horizontalLength);
    azimuthDegrees = toDegrees(Math.atan2(dot(projected, orientation.rightAxis), dot(projected, orientation.frontAxis)));
  }
  const elevationDegrees = toDegrees(elevation);
  const absoluteAzimuth = Math.abs(azimuthDegrees);
  const directionTypes = [];
  if (absoluteAzimuth <= AZIMUTH_SECTOR_DEGREES) directionTypes.push('Front');
  else if (absoluteAzimuth <= 2 * AZIMUTH_SECTOR_DEGREES) directionTypes.push('Side');
  else directionTypes.push('Back');
  if (elevationDegrees >= ELEVATION_SECTOR_DEGREES) directionTypes.push('High');
  else if (elevationDegrees <= -ELEVATION_SECTOR_DEGREES) directionTypes.push('Low');
  return { azimuthDegrees, elevationDegrees, directionTypes };
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

function requireVector(value, path) {
  if (!Array.isArray(value) || value.length !== 3 || value.some((component) => typeof component !== 'number' || !Number.isFinite(component))) {
    throw new CoverageGeometryError('coverage.geometry', `${path} must be an array of three finite numbers`);
  }
  return value;
}

/**
 * Accept the triangle soup every entry point uses: world-space triangles with the
 * owning object's name. The name is what turns "something is in front of the
 * sample" into "`BlockerWall` is 2.51 m in front of the sample".
 */
export function normalizeTriangles(value, path = 'triangles') {
  if (!Array.isArray(value)) throw new CoverageGeometryError('coverage.geometry', `${path} must be an array`);
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CoverageGeometryError('coverage.geometry', `${path}[${index}] must be a triangle object`);
    }
    if (typeof entry.objectName !== 'string' || entry.objectName.length === 0 || entry.objectName.length > 200) {
      throw new CoverageGeometryError('coverage.geometry', `${path}[${index}].objectName must be a non-empty object name`);
    }
    return {
      objectName: entry.objectName,
      a: [...requireVector(entry.a, `${path}[${index}].a`)],
      b: [...requireVector(entry.b, `${path}[${index}].b`)],
      c: [...requireVector(entry.c, `${path}[${index}].c`)],
    };
  });
}

export function triangleArea(triangle) {
  return 0.5 * length(cross(subtract(triangle.b, triangle.a), subtract(triangle.c, triangle.a)));
}

export function triangleNormal(triangle) {
  const normal = cross(subtract(triangle.b, triangle.a), subtract(triangle.c, triangle.a));
  const magnitude = length(normal);
  if (!(magnitude > 0)) throw new CoverageGeometryError('coverage.geometry-degenerate', 'a zero-area triangle has no normal');
  return multiply(normal, 1 / magnitude);
}

function boundsOfPoints(points) {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (const point of points) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], point[axis]);
      maximum[axis] = Math.max(maximum[axis], point[axis]);
    }
  }
  return { min: minimum, max: maximum };
}

export function boundsOfTriangles(triangles) {
  const points = [];
  for (const triangle of triangles) points.push(triangle.a, triangle.b, triangle.c);
  return boundsOfPoints(points);
}

// ---------------------------------------------------------------------------------------------
// BVH
// ---------------------------------------------------------------------------------------------

function rayAabbHit(minimum, maximum, origin, direction, maximumDistance) {
  let near = 0;
  let far = maximumDistance;
  for (let axis = 0; axis < 3; axis += 1) {
    const component = direction[axis];
    if (Math.abs(component) < RAY_EPSILON) {
      if (origin[axis] < minimum[axis] || origin[axis] > maximum[axis]) return false;
      continue;
    }
    const inverse = 1 / component;
    let first = (minimum[axis] - origin[axis]) * inverse;
    let second = (maximum[axis] - origin[axis]) * inverse;
    if (first > second) {
      const swap = first;
      first = second;
      second = swap;
    }
    near = Math.max(near, first);
    far = Math.min(far, second);
    if (near > far) return false;
  }
  return far >= 0;
}

/**
 * Build a deterministic BVH over a triangle soup.
 *
 * The tree splits at the median centroid of the longest axis (ties broken by the
 * original triangle index), which keeps the build stable for the same input in
 * any order-sensitive engine and bounds the worst case at the usual O(n log n).
 */
export function buildBvh(triangles) {
  const list = Array.isArray(triangles) ? triangles : [];
  if (list.length === 0) throw new CoverageGeometryError('coverage.geometry-empty', 'a BVH needs at least one triangle');
  const centroidMin = [Infinity, Infinity, Infinity];
  const centroidMax = [-Infinity, -Infinity, -Infinity];
  const centroids = [];
  for (const triangle of list) {
    const centroid = [
      (triangle.a[0] + triangle.b[0] + triangle.c[0]) / 3,
      (triangle.a[1] + triangle.b[1] + triangle.c[1]) / 3,
      (triangle.a[2] + triangle.b[2] + triangle.c[2]) / 3,
    ];
    centroids.push(centroid);
    for (let axis = 0; axis < 3; axis += 1) {
      centroidMin[axis] = Math.min(centroidMin[axis], centroid[axis]);
      centroidMax[axis] = Math.max(centroidMax[axis], centroid[axis]);
    }
  }
  const state = { triangles: list, order: [], centroids };
  const indices = list.map((_, index) => index);
  const root = buildBvhNode(state, indices, 0, centroidMin, centroidMax);
  return { triangles: list, order: state.order, root, count: list.length, bounds: boundsOfTriangles(list) };
}

function buildBvhNode(state, indices, depth, centroidMin, centroidMax) {
  const triangleBounds = indices.map((index) => {
    const triangle = state.triangles[index];
    return boundsOfPoints([triangle.a, triangle.b, triangle.c]);
  });
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (const bounds of triangleBounds) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], bounds.min[axis]);
      maximum[axis] = Math.max(maximum[axis], bounds.max[axis]);
    }
  }
  const node = { min: minimum, max: maximum, start: 0, end: 0, left: null, right: null };
  if (indices.length <= LEAF_TRIANGLES || depth >= MAXIMUM_BVH_DEPTH) {
    node.start = state.order.length;
    for (const index of indices) state.order.push(index);
    node.end = state.order.length;
    return node;
  }
  const extent = [centroidMax[0] - centroidMin[0], centroidMax[1] - centroidMin[1], centroidMax[2] - centroidMin[2]];
  let axis = 0;
  if (extent[1] > extent[axis]) axis = 1;
  if (extent[2] > extent[axis]) axis = 2;
  indices.sort((left, right) => {
    const difference = state.centroids[left][axis] - state.centroids[right][axis];
    if (difference !== 0) return difference;
    return left - right;
  });
  const middle = indices.length >> 1;
  node.left = buildBvhNode(state, indices.slice(0, middle), depth + 1, centroidMin, centroidMax);
  node.right = buildBvhNode(state, indices.slice(middle), depth + 1, centroidMin, centroidMax);
  return node;
}

/**
 * Möller-Trumbore ray / triangle intersection, double sided.
 *
 * Returns the parameter `t` along a unit-length direction, or `null`. Degenerate
 * (parallel) triangles are rejected by the determinant epsilon rather than by a
 * division that would produce a NaN.
 */
export function intersectTriangle(origin, direction, a, b, c) {
  const edge1 = subtract(b, a);
  const edge2 = subtract(c, a);
  const pVector = cross(direction, edge2);
  const determinant = dot(edge1, pVector);
  if (Math.abs(determinant) < TRIANGLE_EPSILON) return null;
  const inverse = 1 / determinant;
  const tVector = subtract(origin, a);
  const u = dot(tVector, pVector) * inverse;
  if (u < -TRIANGLE_EPSILON || u > 1 + TRIANGLE_EPSILON) return null;
  const qVector = cross(tVector, edge1);
  const v = dot(direction, qVector) * inverse;
  if (v < -TRIANGLE_EPSILON || u + v > 1 + TRIANGLE_EPSILON) return null;
  const t = dot(edge2, qVector) * inverse;
  if (t < -TRIANGLE_EPSILON) return null;
  return t;
}

/** Nearest hit along a ray through the BVH: the industrial acceleration path. */
export function raycastBvh(bvh, origin, direction, maximumDistance) {
  let best = null;
  const stack = [bvh.root];
  while (stack.length > 0) {
    const node = stack.pop();
    const limit = best === null ? maximumDistance : Math.min(maximumDistance, best.distance);
    if (!rayAabbHit(node.min, node.max, origin, direction, limit)) continue;
    if (node.left === null) {
      for (let cursor = node.start; cursor < node.end; cursor += 1) {
        const triangleIndex = bvh.order[cursor];
        const triangle = bvh.triangles[triangleIndex];
        const t = intersectTriangle(origin, direction, triangle.a, triangle.b, triangle.c);
        if (t === null) continue;
        const leafLimit = best === null ? limit : Math.min(limit, best.distance);
        if (t > leafLimit) continue;
        best = {
          distance: t,
          objectName: triangle.objectName,
          triangleIndex,
          point: add(origin, multiply(direction, t)),
        };
      }
      continue;
    }
    stack.push(node.right, node.left);
  }
  return best;
}

/** The same query without acceleration; used to prove the BVH returns the same answer. */
export function raycastBruteForce(triangles, origin, direction, maximumDistance) {
  let best = null;
  for (const [triangleIndex, triangle] of triangles.entries()) {
    const t = intersectTriangle(origin, direction, triangle.a, triangle.b, triangle.c);
    if (t === null || t > maximumDistance) continue;
    if (best !== null && t >= best.distance) continue;
    best = {
      distance: t,
      objectName: triangle.objectName,
      triangleIndex,
      point: add(origin, multiply(direction, t)),
    };
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Surface sampling
// ---------------------------------------------------------------------------------------------

/**
 * Deterministically sample a target surface.
 *
 * Samples are stratified by cumulative triangle area (so a large face receives
 * proportionally more points) and placed inside each triangle with the R2
 * low-discrepancy sequence. The result depends only on the triangle soup and the
 * requested count: the pure kernel and the Blender-backed measurement therefore
 * agree on which points were probed.
 */
export function sampleSurfacePoints(triangles, sampleCount) {
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 1) {
    throw new CoverageGeometryError('coverage.sampling', 'sampleCount must be a positive integer');
  }
  if (triangles.length === 0) throw new CoverageGeometryError('coverage.geometry-empty', 'cannot sample an empty triangle soup');
  const ordered = [...triangles].sort((left, right) => {
    if (left.objectName !== right.objectName) return left.objectName < right.objectName ? -1 : 1;
    return 0;
  });
  const areas = ordered.map((triangle) => triangleArea(triangle));
  const cumulative = [];
  let total = 0;
  for (const area of areas) {
    total += area;
    cumulative.push(total);
  }
  if (!(total > 0)) throw new CoverageGeometryError('coverage.geometry-empty', 'the target has no surface area');
  const samples = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const target = ((index + 0.5) / sampleCount) * total;
    let triangleIndex = cumulative.findIndex((value) => value >= target);
    if (triangleIndex === -1) triangleIndex = ordered.length - 1;
    const triangle = ordered[triangleIndex];
    const first = fract(0.5 + R2_SEQUENCE_A * (index + 1));
    const second = fract(0.5 + R2_SEQUENCE_B * (index + 1));
    const root = Math.sqrt(first);
    const weightA = 1 - root;
    const weightB = root * (1 - second);
    const weightC = root * second;
    const point = add(add(multiply(triangle.a, weightA), multiply(triangle.b, weightB)), multiply(triangle.c, weightC));
    samples.push({
      sampleIndex: index,
      point,
      normal: triangleNormal(triangle),
      triangleIndex,
      objectName: triangle.objectName,
    });
  }
  return samples;
}

function fract(value) {
  return value - Math.floor(value);
}

function hitDistanceTolerance(distanceValue) {
  return HIT_DISTANCE_TOLERANCE * Math.max(1, distanceValue);
}

// ---------------------------------------------------------------------------------------------
// Per-sample measurement
// ---------------------------------------------------------------------------------------------

/**
 * Cast one ray per sample and classify the first hit.
 *
 * `Visible` means the nearest surface along the ray is the target itself at the
 * sampled point. `SelfOccluded` means the target blocked its own sample (the back
 * of an object seen from the front). `Occluded` means something whose name is not
 * the target was nearer, and it carries that object and the measured distance.
 * `OutsideFrustum` is decided before any ray is cast, so "not in the picture"
 * never masquerades as "blocked".
 */
export function measureSamplesAgainstScene({ camera, samples, target, bvh, hitTolerance = HIT_DISTANCE_TOLERANCE }) {
  const outcomes = [];
  for (const sample of samples) {
    const frustum = pointInFrustum(camera, sample.point);
    if (!frustum.inside) {
      outcomes.push({
        sampleIndex: sample.sampleIndex,
        statusType: 'OutsideFrustum',
        firstHitObject: null,
        firstHitDistance: null,
        targetDistance: null,
        frustumReasonType: frustum.frustumReasonType,
      });
      continue;
    }
    const relative = subtract(sample.point, camera.position);
    const targetDistance = length(relative);
    const direction = multiply(relative, 1 / targetDistance);
    const tolerance = hitDistanceTolerance(targetDistance);
    const hit = raycastBvh(bvh, camera.position, direction, targetDistance + tolerance);
    if (hit === null) {
      outcomes.push({
        sampleIndex: sample.sampleIndex,
        statusType: 'TargetNotHit',
        firstHitObject: null,
        firstHitDistance: null,
        targetDistance,
        frustumReasonType: 'Inside',
      });
      continue;
    }
    if (hit.objectName !== target.objectName) {
      outcomes.push({
        sampleIndex: sample.sampleIndex,
        statusType: 'Occluded',
        firstHitObject: hit.objectName,
        firstHitDistance: hit.distance,
        targetDistance,
        frustumReasonType: 'Inside',
      });
      continue;
    }
    if (hit.distance >= targetDistance - tolerance) {
      outcomes.push({
        sampleIndex: sample.sampleIndex,
        statusType: 'Visible',
        firstHitObject: hit.objectName,
        firstHitDistance: hit.distance,
        targetDistance,
        frustumReasonType: 'Inside',
      });
    } else {
      outcomes.push({
        sampleIndex: sample.sampleIndex,
        statusType: 'SelfOccluded',
        firstHitObject: hit.objectName,
        firstHitDistance: hit.distance,
        targetDistance,
        frustumReasonType: 'Inside',
      });
    }
  }
  return outcomes;
}

// ---------------------------------------------------------------------------------------------
// Coverage evaluation (shared by the geometry kernel and the Blender process)
// ---------------------------------------------------------------------------------------------

function angleBetweenDirections(left, right) {
  return toDegrees(Math.acos(clamp(dot(left, right), -1, 1)));
}

function countDistinctViews(entries, thresholdDegrees) {
  const representatives = [];
  for (const entry of entries) {
    const separated = representatives.every((direction) => angleBetweenDirections(direction, entry.direction) >= thresholdDegrees);
    if (separated) representatives.push(entry.direction);
  }
  return representatives.length;
}

function regionTypeForDirection(directionType) {
  if (directionType === 'Front') return 'FrontHemisphereUncovered';
  if (directionType === 'Side') return 'SideCoverageMissing';
  if (directionType === 'Back') return 'BackHemisphereUncovered';
  if (directionType === 'High') return 'HighAngleUncovered';
  return 'LowAngleUncovered';
}

function aggregateOcclusions(outcomes, totalSamples) {
  const buckets = new Map();
  for (const outcome of outcomes) {
    if (outcome.statusType !== 'Occluded') continue;
    const key = outcome.firstHitObject;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        firstHitObject: key,
        firstHitDistance: outcome.firstHitDistance,
        targetDistance: outcome.targetDistance,
        occludedSampleCount: 0,
        sampleIndices: [],
        sampleDetails: [],
      };
      buckets.set(key, bucket);
    }
    bucket.occludedSampleCount += 1;
    if (bucket.sampleIndices.length < 16) bucket.sampleIndices.push(outcome.sampleIndex);
    bucket.sampleDetails.push({
      sampleIndex: outcome.sampleIndex,
      firstHitDistance: outcome.firstHitDistance,
      targetDistance: outcome.targetDistance,
    });
    if (outcome.firstHitDistance < bucket.firstHitDistance) {
      bucket.firstHitDistance = outcome.firstHitDistance;
      bucket.targetDistance = outcome.targetDistance;
    }
  }
  const occlusions = [];
  for (const bucket of [...buckets.values()].sort((left, right) => (left.firstHitObject < right.firstHitObject ? -1 : 1))) {
    bucket.sampleDetails.sort((left, right) => left.firstHitDistance - right.firstHitDistance);
    occlusions.push({
      firstHitObject: bucket.firstHitObject,
      firstHitDistance: bucket.firstHitDistance,
      targetDistance: bucket.targetDistance,
      occludedSampleCount: bucket.occludedSampleCount,
      occludedRatio: totalSamples > 0 ? bucket.occludedSampleCount / totalSamples : 0,
      sampleIndices: bucket.sampleIndices,
      nearestSamples: bucket.sampleDetails.slice(0, 8),
    });
  }
  return occlusions;
}

/**
 * A view is usable only when it actually shows the target.
 *
 * A frame in which almost every sample is blocked by a foreground object, or in
 * which the target occupies a sliver of the frame, is not evidence that a
 * direction was observed. The two floors are declared by the policy, so the
 * threshold is visible in the document and cannot be tuned in private.
 */
function classifyObservationView(summary, totalSamples, policy) {
  const visibleRatio = totalSamples > 0 ? summary.visibleSampleCount / totalSamples : 0;
  const occludedRatio = summary.inFrontSampleCount > 0 ? summary.occludedSampleCount / summary.inFrontSampleCount : 0;
  if (visibleRatio < policy.minimumUsableViewVisibleRatio) {
    return { usable: false, usableViewType: 'InsufficientVisibility', visibleRatio, occludedRatio };
  }
  if (occludedRatio > policy.maximumUsableViewOccludedRatio) {
    return { usable: false, usableViewType: 'MostlyOccluded', visibleRatio, occludedRatio };
  }
  return { usable: true, usableViewType: 'Usable', visibleRatio, occludedRatio };
}

function summarizeOutcomes(outcomes) {
  let visible = 0;
  let selfOccluded = 0;
  let occluded = 0;
  let outsideFrustum = 0;
  let targetNotHit = 0;
  for (const outcome of outcomes) {
    if (outcome.statusType === 'Visible') visible += 1;
    else if (outcome.statusType === 'SelfOccluded') selfOccluded += 1;
    else if (outcome.statusType === 'Occluded') occluded += 1;
    else if (outcome.statusType === 'OutsideFrustum') outsideFrustum += 1;
    else targetNotHit += 1;
  }
  const inFront = visible + selfOccluded + occluded + targetNotHit;
  return {
    visibleSampleCount: visible,
    selfOccludedSampleCount: selfOccluded,
    occludedSampleCount: occluded,
    outsideFrustumSampleCount: outsideFrustum,
    targetNotHitSampleCount: targetNotHit,
    inFrontSampleCount: inFront,
  };
}

/**
 * Turn raw per-sample outcomes into the per-target verdict.
 *
 * The verdict is intentionally conservative:
 *
 *   * no valid observation -> `Uncovered`, or `StaleObservationsOnly` when the
 *     only frames were recorded against another revision;
 *   * measured occlusion that leaves a required direction or the visible-ratio
 *     requirement unmet -> `Occluded`, whatever the arrival event claimed;
 *   * every requirement met AND at least two independent views -> `Covered`;
 *   * anything seen at all otherwise -> `PartiallyCovered`.
 */
export function evaluateCoverage(request, raw, options = {}) {
  const policy = request.coveragePolicy;
  const minimumViews = Math.max(2, policy.minimumObservationCount);
  const observationStatuses = raw.observations;
  const validObservations = observationStatuses.filter((entry) => entry.statusType === 'Valid');
  const staleObservations = observationStatuses.filter((entry) => entry.statusType === 'StaleSceneRevision');
  const invalidObservations = observationStatuses.filter((entry) => entry.statusType === 'FrameInvalid' || entry.statusType === 'Unmeasured');
  const failures = [];
  const checks = [];

  for (const observation of observationStatuses) {
    if (observation.statusType === 'StaleSceneRevision') {
      failures.push({
        code: FAILURE_CODES.staleSceneRevision,
        severityType: 'Warning',
        subjectType: 'Observation',
        subject: observation.observationId,
        message: `frame was rendered from ${observation.frameSceneRevisionDigest}, the measured scene is ${raw.sceneRevisionDigest}`,
      });
      checks.push({
        code: 'ObservationRejectedStaleSceneRevision',
        statusType: 'Passed',
        subjectType: 'Observation',
        subject: observation.observationId,
        message: 'a frame from another scene revision is never counted as coverage of this one',
      });
    } else if (observation.statusType === 'Valid') {
      checks.push({
        code: 'ObservationBoundToMeasuredRevision',
        statusType: 'Passed',
        subjectType: 'Observation',
        subject: observation.observationId,
        message: null,
      });
    } else {
      failures.push({
        code: observation.exclusionCode ?? FAILURE_CODES.measurementInvalid,
        severityType: 'Error',
        subjectType: 'Observation',
        subject: observation.observationId,
        message: observation.message ?? 'the observation could not be measured',
      });
    }
  }

  const targets = [];
  for (const targetInfo of raw.targets) {
    const declaration = request.targets.find((entry) => entry.targetId === targetInfo.targetId);
    if (!declaration) throw new CoverageGeometryError('coverage.target', `the measurement reported unknown target ${targetInfo.targetId}`);
    const totalSamples = targetInfo.samples.length;
    if (targetInfo.triangleCount === 0) {
      failures.push({
        code: FAILURE_CODES.targetMissing,
        severityType: 'Error',
        subjectType: 'Target',
        subject: targetInfo.targetId,
        message: `no world triangles were measured for object ${targetInfo.objectName}`,
      });
      targets.push({
        targetId: targetInfo.targetId,
        objectName: targetInfo.objectName,
        requiredVisibleRatio: effectiveRequiredVisibleRatio(declaration, policy),
        requiredViewDirectionTypes: [...declaration.requiredViewDirectionTypes],
        sampleCount: 0,
        triangleCount: 0,
        bounds: targetInfo.bounds ?? null,
        visibleSampleCount: 0,
        visibleRatio: 0,
        coveredDirectionTypes: [],
        uncoveredDirectionTypes: [...declaration.requiredViewDirectionTypes],
        uncoveredRegionTypes: ['TargetNotVisible'],
        uncoveredSurfacePoints: [],
        uncoveredSurfacePointCount: 0,
        occlusions: [],
        occludedSampleCount: 0,
        selfOccludedSampleCount: 0,
        outsideFrustumSampleCount: 0,
        distinctViewCount: 0,
        screenFraction: 0,
        observationCoverages: [],
        coverageStatusType: 'Uncovered',
      });
      continue;
    }

    const centroid = [
      (targetInfo.bounds.min[0] + targetInfo.bounds.max[0]) / 2,
      (targetInfo.bounds.min[1] + targetInfo.bounds.max[1]) / 2,
      (targetInfo.bounds.min[2] + targetInfo.bounds.max[2]) / 2,
    ];
    const visibleSamples = new Set();
    const observationCoverages = [];
    const directionEntries = [];
    const occlusions = [];
    let occludedSampleCount = 0;
    let selfOccludedSampleCount = 0;
    let outsideFrustumSampleCount = 0;
    let screenFraction = 0;

    for (const observation of validObservations) {
      const outcomes = observation.outcomesByTarget?.[targetInfo.targetId];
      if (!outcomes) continue;
      const summary = summarizeOutcomes(outcomes);
      for (const outcome of outcomes) {
        if (outcome.statusType === 'Visible') visibleSamples.add(outcome.sampleIndex);
      }
      occludedSampleCount += summary.occludedSampleCount;
      selfOccludedSampleCount += summary.selfOccludedSampleCount;
      outsideFrustumSampleCount += summary.outsideFrustumSampleCount;
      const observationOcclusions = aggregateOcclusions(outcomes, totalSamples).map((entry) => ({
        observationId: observation.observationId,
        ...entry,
      }));
      for (const entry of observationOcclusions) occlusions.push(entry);
      const direction = classifyViewpointDirection(observation.cameraBasis.position, centroid, declaration.orientation);
      const fraction = observation.screenFractionByTarget?.[targetInfo.targetId] ?? 0;
      screenFraction = Math.max(screenFraction, fraction);
      const relativeToCentroid = subtract(observation.cameraBasis.position, centroid);
      const view = classifyObservationView(summary, totalSamples, policy);
      if (view.usable && length(relativeToCentroid) > 1e-9) {
        directionEntries.push({ observationId: observation.observationId, direction: normalize(relativeToCentroid) });
      }
      observationCoverages.push({
        observationId: observation.observationId,
        cameraPoseDigest: observation.cameraPoseDigest,
        arrivalEventSucceeded: observation.arrivalEventSucceeded,
        usableView: view.usable,
        usableViewType: view.usableViewType,
        visibleSampleCount: summary.visibleSampleCount,
        visibleRatio: summary.visibleSampleCount / totalSamples,
        occludedSampleCount: summary.occludedSampleCount,
        occludedRatio: summary.inFrontSampleCount > 0 ? summary.occludedSampleCount / summary.inFrontSampleCount : 0,
        selfOccludedSampleCount: summary.selfOccludedSampleCount,
        outsideFrustumSampleCount: summary.outsideFrustumSampleCount,
        viewDirectionTypes: direction.directionTypes,
        azimuthDegrees: direction.azimuthDegrees,
        elevationDegrees: direction.elevationDegrees,
        screenFraction: fraction,
        occlusions: observationOcclusions,
      });
    }

    const requiredRatio = effectiveRequiredVisibleRatio(declaration, policy);
    const visibleRatio = visibleSamples.size / totalSamples;
    const coveredDirectionTypes = [];
    for (const directionType of DIRECTION_TYPES) {
      const covered = validObservations.some((observation) => {
        const coverage = observationCoverages.find((entry) => entry.observationId === observation.observationId);
        return coverage !== undefined && coverage.usableView === true && coverage.viewDirectionTypes.includes(directionType);
      });
      if (covered) coveredDirectionTypes.push(directionType);
    }
    const uncoveredDirectionTypes = declaration.requiredViewDirectionTypes.filter((entry) => !coveredDirectionTypes.includes(entry));
    const distinctViewCount = countDistinctViews(directionEntries, policy.minimumAngularSeparationDegrees);
    const usableObservationCount = observationCoverages.filter((entry) => entry.usableView === true).length;

    const uncoveredRegionTypes = [];
    const addRegion = (regionType) => {
      if (!uncoveredRegionTypes.includes(regionType)) uncoveredRegionTypes.push(regionType);
    };
    if (staleObservations.length > 0) addRegion('StaleSceneRevision');
    if (distinctViewCount < minimumViews || usableObservationCount < 2) addRegion('InsufficientViewCount');
    for (const directionType of uncoveredDirectionTypes) addRegion(regionTypeForDirection(directionType));
    if (visibleRatio < requiredRatio) addRegion('VisibleRatioBelowRequired');
    if (occludedSampleCount > 0) addRegion('OccludedRegion');
    if (validObservations.length > 0 && visibleSamples.size === 0) addRegion('TargetNotVisible');

    const uncoveredSurfacePoints = [];
    for (const sample of targetInfo.samples) {
      if (visibleSamples.has(sample.sampleIndex)) continue;
      if (uncoveredSurfacePoints.length >= MAXIMUM_UNCOVERED_POINTS) break;
      const surfaceDirection = classifySurfaceDirection(sample.normal, declaration.orientation);
      uncoveredSurfacePoints.push({
        sampleIndex: sample.sampleIndex,
        point: [...sample.point],
        normal: [...sample.normal],
        surfaceDirectionTypes: surfaceDirection.directionTypes,
        azimuthDegrees: surfaceDirection.azimuthDegrees,
        elevationDegrees: surfaceDirection.elevationDegrees,
      });
    }
    const uncoveredSurfacePointCount = totalSamples - visibleSamples.size;

    const full =
      visibleRatio >= requiredRatio &&
      uncoveredDirectionTypes.length === 0 &&
      distinctViewCount >= minimumViews &&
      validObservations.length >= 2;
    let coverageStatusType;
    if (validObservations.length === 0) {
      coverageStatusType = staleObservations.length > 0 ? 'StaleObservationsOnly' : 'Uncovered';
    } else if (occludedSampleCount > 0 && !full) {
      coverageStatusType = 'Occluded';
    } else if (full) {
      coverageStatusType = 'Covered';
    } else if (visibleSamples.size > 0) {
      coverageStatusType = 'PartiallyCovered';
    } else {
      coverageStatusType = 'Uncovered';
    }
    if (!COVERAGE_STATUS_TYPES.includes(coverageStatusType)) {
      throw new CoverageGeometryError('coverage.status', `unknown coverage status ${coverageStatusType}`);
    }
    if (coverageStatusType !== 'Covered') {
      failures.push({
        code: uncoveredRegionTypes[0] ?? FAILURE_CODES.coverageGap,
        severityType: 'Warning',
        subjectType: 'Target',
        subject: targetInfo.targetId,
        message: `${coverageStatusType}: ${uncoveredRegionTypes.join(', ') || 'coverage requirements not met'}`,
      });
    }
    if (uncoveredDirectionTypes.length === 0) {
      checks.push({
        code: 'RequiredDirectionsCovered',
        statusType: 'Passed',
        subjectType: 'Target',
        subject: targetInfo.targetId,
        message: declaration.requiredViewDirectionTypes.join(', '),
      });
    }
    if (distinctViewCount >= minimumViews) {
      checks.push({
        code: 'IndependentViewCountSatisfied',
        statusType: 'Passed',
        subjectType: 'Target',
        subject: targetInfo.targetId,
        message: `${distinctViewCount} independent views, ${minimumViews} required`,
      });
    }
    if (uncoveredSurfacePointCount === 0 && visibleRatio >= requiredRatio) {
      checks.push({
        code: 'VisibleRatioSatisfied',
        statusType: 'Passed',
        subjectType: 'Target',
        subject: targetInfo.targetId,
        message: `${visibleRatio.toFixed(4)} >= ${requiredRatio.toFixed(4)}`,
      });
    }

    targets.push({
      targetId: targetInfo.targetId,
      objectName: targetInfo.objectName,
      requiredVisibleRatio: requiredRatio,
      declaredVisibleRatio: declaration.requiredVisibleRatio,
      requiredViewDirectionTypes: [...declaration.requiredViewDirectionTypes],
      sampleCount: totalSamples,
      triangleCount: targetInfo.triangleCount,
      bounds: targetInfo.bounds,
      visibleSampleCount: visibleSamples.size,
      visibleRatio,
      coveredDirectionTypes,
      uncoveredDirectionTypes,
      uncoveredRegionTypes,
      uncoveredSurfacePoints,
      uncoveredSurfacePointCount,
      occlusions: occlusions.sort((left, right) => {
        if (left.observationId !== right.observationId) return left.observationId < right.observationId ? -1 : 1;
        return left.firstHitObject < right.firstHitObject ? -1 : 1;
      }),
      occludedSampleCount,
      selfOccludedSampleCount,
      outsideFrustumSampleCount,
      distinctViewCount,
      usableObservationCount,
      screenFraction,
      observationCoverages,
      coverageStatusType,
    });
  }

  const observations = observationStatuses.map((entry) => ({
    observationId: entry.observationId,
    observationStatusType: entry.statusType,
    exclusionCode: entry.exclusionCode ?? null,
    arrivalEventSucceeded: entry.arrivalEventSucceeded,
    frameSceneRevisionDigest: entry.frameSceneRevisionDigest,
    cameraName: entry.cameraName ?? null,
    cameraPose: entry.cameraPose ?? null,
    cameraPoseDigest: entry.cameraPoseDigest ?? null,
    poseSourceType: entry.poseSourceType ?? null,
    frameEvidenceStatusType: entry.frameEvidenceStatusType ?? 'NotVerified',
    azimuthDegrees: entry.azimuthDegrees ?? null,
    elevationDegrees: entry.elevationDegrees ?? null,
    viewDirectionTypes: entry.viewDirectionTypes ?? [],
    screenFraction: entry.screenFractionByTarget ?? {},
  }));
  for (const observation of observations) {
    if (!OBSERVATION_STATUS_TYPES.includes(observation.observationStatusType)) {
      throw new CoverageGeometryError('coverage.status', `unknown observation status ${observation.observationStatusType}`);
    }
  }

  const distinctViewCount = targets.reduce((maximum, target) => Math.max(maximum, target.distinctViewCount), 0);
  const uncoveredRegionTypes = [];
  for (const target of targets) {
    for (const regionType of target.uncoveredRegionTypes) {
      if (!uncoveredRegionTypes.includes(regionType)) uncoveredRegionTypes.push(regionType);
    }
  }
  for (const regionType of uncoveredRegionTypes) {
    if (!UNCOVERED_REGION_TYPES.includes(regionType)) {
      throw new CoverageGeometryError('coverage.status', `unknown uncovered region ${regionType}`);
    }
  }
  checks.push({
    code: 'RayMeasurementPerformed',
    statusType: 'Passed',
    subjectType: 'Measurement',
    subject: options.modeType ?? 'GeometryKernel',
    message: `${raw.raysCast} rays against ${raw.triangleCount} triangles`,
  });

  return {
    targets,
    observations,
    failures,
    checks,
    validObservationCount: validObservations.length,
    staleObservationCount: staleObservations.length,
    invalidObservationCount: invalidObservations.length,
    distinctViewCount,
    uncoveredRegionTypes,
  };
}

// ---------------------------------------------------------------------------------------------
// Measurement documents
// ---------------------------------------------------------------------------------------------

function buildObservationStatuses(request, raw, context) {
  const statuses = [];
  for (const observation of request.observations) {
    const measured = raw.observations.find((entry) => entry.observationId === observation.observationId) ?? null;
    if (observation.frameSceneRevisionDigest !== raw.sceneRevisionDigest) {
      statuses.push({
        observationId: observation.observationId,
        statusType: 'StaleSceneRevision',
        frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
        arrivalEventSucceeded: observation.arrivalEventSucceeded,
        cameraName: observation.cameraName,
        cameraPose: observation.cameraPose,
        cameraPoseDigest: context.poseDigests?.[observation.observationId] ?? null,
        frameEvidenceStatusType: measured?.frameEvidenceStatusType ?? 'NotVerified',
        azimuthDegrees: null,
        elevationDegrees: null,
        viewDirectionTypes: [],
      });
      continue;
    }
    if (measured === null) {
      statuses.push({
        observationId: observation.observationId,
        statusType: 'Unmeasured',
        exclusionCode: FAILURE_CODES.observationPoseMissing,
        frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
        arrivalEventSucceeded: observation.arrivalEventSucceeded,
        cameraName: observation.cameraName,
        cameraPose: observation.cameraPose,
        message: 'the observation has no camera pose that could be measured',
      });
      continue;
    }
    statuses.push({
      observationId: observation.observationId,
      statusType: measured.exclusionCode ? 'FrameInvalid' : 'Valid',
      exclusionCode: measured.exclusionCode ?? null,
      message: measured.message ?? null,
      frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
      arrivalEventSucceeded: observation.arrivalEventSucceeded,
      cameraName: observation.cameraName,
      cameraPose: measured.cameraPose,
      cameraPoseDigest: measured.cameraPoseDigest,
      poseSourceType: measured.poseSourceType,
      frameEvidenceStatusType: measured.frameEvidenceStatusType ?? 'NotVerified',
      outcomesByTarget: measured.outcomesByTarget,
      screenFractionByTarget: measured.screenFractionByTarget,
      cameraBasis: measured.cameraBasis,
      azimuthDegrees: measured.azimuthDegrees,
      elevationDegrees: measured.elevationDegrees,
      viewDirectionTypes: measured.viewDirectionTypes,
    });
  }
  return statuses;
}

/**
 * Assemble the public measurement document.
 *
 * `raw` carries the measured scene revision, the probed targets (with their
 * samples) and one entry per observation; `evaluation` is what
 * `evaluateCoverage` computed from it. The extra fields are the provenance a
 * host needs to re-run the same judgment: mode, digests, process receipts and
 * source byte stability.
 */
export function buildMeasurementDocument({ request, raw, evaluation, context = {} }) {
  const measurementModeType = context.measurementModeType ?? 'GeometryKernel';
  const targetsBySample = {};
  const sampleSetDigests = [];
  for (const targetInfo of raw.targets) {
    sampleSetDigests.push({ targetId: targetInfo.targetId, sampleSetDigest: computeSamplesDigest(targetInfo.samples) });
    targetsBySample[targetInfo.targetId] = targetInfo.sampleCount;
  }
  const requestDigest = computeCoverageRequestDigest(request);
  const document = {
    measurementVersion: COVERAGE_SCHEMA_VERSION,
    measurementModeType,
    measurementStatusType: context.measurementStatusType ?? 'Measured',
    code: context.code ?? 'CoverageMeasured',
    requestName: request.requestName,
    sceneRevisionDigest: raw.sceneRevisionDigest,
    requestDigest,
    coveragePolicyDigest: computeCoveragePolicyDigest(request.coveragePolicy),
    minimumObservationCount: request.coveragePolicy.minimumObservationCount,
    minimumAngularSeparationDegrees: request.coveragePolicy.minimumAngularSeparationDegrees,
    minimumUsableViewVisibleRatio: request.coveragePolicy.minimumUsableViewVisibleRatio,
    maximumUsableViewOccludedRatio: request.coveragePolicy.maximumUsableViewOccludedRatio,
    validObservationCount: evaluation.validObservationCount,
    staleObservationCount: evaluation.staleObservationCount,
    invalidObservationCount: evaluation.invalidObservationCount,
    distinctViewCount: evaluation.distinctViewCount,
    uncoveredRegionTypes: evaluation.uncoveredRegionTypes,
    targets: evaluation.targets,
    observations: evaluation.observations,
    sampleSetDigests,
    targetSampleCounts: targetsBySample,
    failures: evaluation.failures,
    checks: evaluation.checks,
    processResults: context.processResults ?? [],
    commands: context.commands ?? [],
    blenderVersion: context.blenderVersion ?? null,
    sourceBaseline: context.sourceBaseline ?? null,
    durationMs: context.durationMs ?? null,
    warnings: context.warnings ?? [],
  };
  document.coverageStatusType = summarizeCoverageStatus(document.targets);
  return document;
}

function summarizeCoverageStatus(targets) {
  if (targets.length === 0) return 'Uncovered';
  if (targets.every((target) => target.coverageStatusType === 'Covered')) return 'Covered';
  if (targets.some((target) => target.coverageStatusType === 'Occluded')) return 'Occluded';
  if (targets.some((target) => target.coverageStatusType === 'PartiallyCovered')) return 'PartiallyCovered';
  if (targets.every((target) => target.coverageStatusType === 'StaleObservationsOnly')) return 'StaleObservationsOnly';
  return 'Uncovered';
}

// ---------------------------------------------------------------------------------------------
// The pure geometry entry point
// ---------------------------------------------------------------------------------------------

function groupTrianglesByObject(triangles) {
  const groups = new Map();
  for (const triangle of triangles) {
    if (!groups.has(triangle.objectName)) groups.set(triangle.objectName, []);
    groups.get(triangle.objectName).push(triangle);
  }
  return groups;
}

/**
 * Measure coverage from a triangle soup.
 *
 * This is the path with no DCC in the loop: a caller supplies the world-space
 * geometry it wants judged and gets the same document the Blender process
 * produces. Every sample is probed with a real ray, so an observation whose
 * arrival event succeeded still reports `Occluded` when a foreground object is
 * in the way.
 */
export function measureObservationCoverage(requestValue, options = {}) {
  const request = normalizeCoverageRequest(requestValue);
  if (request.sceneRevisionDigest === null) {
    throw new CoverageGeometryError('coverage.scene-revision', 'the geometry kernel needs a sceneRevisionDigest; only the Blender entry point may measure it');
  }
  const triangles = normalizeTriangles(options.triangles ?? [], 'options.triangles');
  if (triangles.length === 0) throw new CoverageGeometryError('coverage.geometry-empty', 'the geometry kernel needs at least one triangle');
  const groups = groupTrianglesByObject(triangles);
  const bvh = buildBvh(triangles);
  const targets = [];
  let raysCast = 0;

  for (const target of request.targets) {
    const targetTriangles = groups.get(target.objectName) ?? [];
    let samples;
    if (target.surfaceSamples !== null) {
      samples = target.surfaceSamples.map((sample) => ({
        sampleIndex: sample.sampleIndex,
        point: [...sample.point],
        normal: sample.normal === null ? [0, 0, 1] : [...sample.normal],
        triangleIndex: null,
        objectName: target.objectName,
      }));
    } else if (targetTriangles.length > 0) {
      samples = sampleSurfacePoints(targetTriangles, target.sampleCount);
    } else {
      samples = [];
    }
    const bounds = targetTriangles.length > 0 ? boundsOfTriangles(targetTriangles) : target.boundingBox ?? null;
    targets.push({
      targetId: target.targetId,
      objectName: target.objectName,
      triangleCount: targetTriangles.length,
      sampleCount: samples.length,
      samples,
      bounds,
    });
  }

  const observations = [];
  const poseDigests = {};
  for (const observation of request.observations) {
    if (observation.frameSceneRevisionDigest !== request.sceneRevisionDigest) continue;
    if (observation.cameraPose === null) {
      observations.push({
        observationId: observation.observationId,
        exclusionCode: FAILURE_CODES.observationPoseMissing,
        message: 'the geometry kernel can only measure declared camera poses',
      });
      continue;
    }
    const camera = createCameraBasis(observation.cameraPose, observation.resolution);
    poseDigests[observation.observationId] = computeCameraPoseDigest(observation.cameraPose);
    const outcomesByTarget = {};
    const screenFractionByTarget = {};
    for (const target of targets) {
      outcomesByTarget[target.targetId] = measureSamplesAgainstScene({
        camera,
        samples: target.samples,
        target,
        bvh,
        hitTolerance: options.hitDistanceTolerance ?? HIT_DISTANCE_TOLERANCE,
      });
      raysCast += target.samples.length;
      const projection = projectPointsToImage(camera, target.samples.map((sample) => sample.point), observation.resolution);
      screenFractionByTarget[target.targetId] = projection.screenFraction;
    }
    observations.push({
      observationId: observation.observationId,
      cameraPose: observation.cameraPose,
      cameraPoseDigest: poseDigests[observation.observationId],
      poseSourceType: 'Declared',
      cameraBasis: camera,
      outcomesByTarget,
      screenFractionByTarget,
      frameEvidenceStatusType: 'NotVerified',
    });
  }

  const raw = {
    sceneRevisionDigest: request.sceneRevisionDigest,
    targets,
    observations,
    raysCast,
    triangleCount: triangles.length,
  };
  // `evaluateCoverage` wants the revision-gated status list: an observation from
  // another revision is rejected before a single ray is cast, and an observation
  // without a pose is reported as unmeasured instead of silently skipped.
  const observationStatuses = buildObservationStatuses(request, raw, { poseDigests });
  const evaluation = evaluateCoverage(request, { ...raw, observations: observationStatuses }, { modeType: 'GeometryKernel' });
  return buildMeasurementDocument({
    request,
    raw,
    evaluation,
    context: { measurementModeType: 'GeometryKernel', measurementStatusType: 'Measured', code: 'CoverageMeasured' },
  });
}
