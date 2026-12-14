// Pure triangle geometry kernel for merged-geometry inspection (work order C15).
//
// This module is deliberately dependency free: it imports nothing but the language, so the
// same predicates can be mirrored inside Blender's Python and the two answers compared.
// It computes in metres, always. Unit presentation happens on the way out, through a
// presenter supplied by the caller (`schema.mjs:createPresenter`), so no distance ever
// leaves this module without its unit.
//
// The published techniques this kernel is built from:
//
//   * Möller & Trumbore, "Fast, Minimum Storage Ray-Triangle Intersection", Journal of
//     Graphics Tools 2(1), 1997 - `rayTriangleDistance`.
//   * Tomas Akenine-Möller, "Fast 3D Triangle-Box Overlap Testing", Journal of Graphics
//     Tools 6(1), 2001 - `localTriangleIntersectsBox`, the 13-axis separating axis test.
//   * A binary bounding volume hierarchy with a median centroid split for the broad phase
//     (Wald, "On fast Construction of SAH-based Bounding Volume Hierarchies", 2007), used
//     for the ray queries and for the swept-volume candidate search.
//
// The inspection has two tiers that answer different questions and must not be confused:
//
//   centerlineSampling       a single ray up and a single ray down on the route centreline.
//                            It answers "is the middle of the path clear" and it is exactly
//                            the check that misses a coping stone hanging over the inside of
//                            a bend;
//   fullVolumeIntersection   the walkable volume is swept as a chain of oriented boxes, one
//                            per sample span, and every `SolidObstacle` triangle is tested
//                            against each box with the exact SAT predicate. A stone that
//                            only crosses the inner edge of the volume is found here.
//
// Reporting both, with separate counters, is the mechanism: a scene whose centreline is
// clean still fails when the full volume is blocked, and the report says which tier saw it.

export const INSPECTION_CORE_VERSION = '1.0.0';

/** Overlap must exceed this many metres on every separating axis to count as a contact. */
const OVERLAP_EPSILON = 1e-9;
/** A ray may not report a hit closer than this (metres) to its own origin. */
const RAY_START_EPSILON = 1e-7;
/** Below this squared length an axis is degenerate and its separating test is skipped. */
const DEGENERATE_AXIS_SQUARED = 1e-24;
const BARYCENTRIC_EPSILON = 1e-9;
/**
 * Tolerance on a dimensionless span count. A length that is an exact multiple of the spacing
 * must produce the same number of pieces no matter which unit it was measured in.
 */
const SPACING_EPSILON = 1e-9;
const LEAF_TRIANGLE_COUNT = 4;
const MAX_REFINEMENT_PASSES = 64;

export class InspectionError extends Error {
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = 'InspectionError';
    this.code = code;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------------------------
// Vector helpers. Plain arrays, plain arithmetic: no `hypot`, whose rounding is not specified
// and would differ between the Node run and the Blender run.
// ---------------------------------------------------------------------------------------------

export function add(left, right) {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
}

export function subtract(left, right) {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

export function scale(vector, factor) {
  return [vector[0] * factor, vector[1] * factor, vector[2] * factor];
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

export function lengthOf(vector) {
  return Math.sqrt(vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2]);
}

export function normalize(vector) {
  const magnitude = lengthOf(vector);
  if (!(magnitude > 0)) return [0, 0, 0];
  return [vector[0] / magnitude, vector[1] / magnitude, vector[2] / magnitude];
}

export function negate(vector) {
  return [-vector[0], -vector[1], -vector[2]];
}

export function lerp(start, end, factor) {
  return [
    start[0] + (end[0] - start[0]) * factor,
    start[1] + (end[1] - start[1]) * factor,
    start[2] + (end[2] - start[2]) * factor,
  ];
}

export function distanceBetween(left, right) {
  return lengthOf(subtract(left, right));
}

function clampUnit(value) {
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

/** Unsigned angle between two unit vectors, radians. */
export function angleBetween(left, right) {
  return Math.acos(clampUnit(dot(left, right)));
}

function sortedUnique(values, epsilon) {
  const sorted = [...values].sort((left, right) => left - right);
  const unique = [];
  for (const value of sorted) {
    if (unique.length === 0 || Math.abs(value - unique[unique.length - 1]) > epsilon) unique.push(value);
  }
  return unique;
}

// ---------------------------------------------------------------------------------------------
// Bounding volume hierarchy
// ---------------------------------------------------------------------------------------------

function triangleBounds(triangle) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const vertex of triangle) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (vertex[axis] < min[axis]) min[axis] = vertex[axis];
      if (vertex[axis] > max[axis]) max[axis] = vertex[axis];
    }
  }
  return { min, max };
}

/**
 * Build a BVH over `triangles` (an array of `[v0, v1, v2]` in metres).
 *
 * `order` is the permutation into the caller's triangle array, so a hit reports the original
 * triangle index and the caller can recover which object owns it.
 */
export function buildBvh(triangles) {
  const count = triangles.length;
  const order = new Uint32Array(count);
  const bounds = new Array(count);
  const centroids = new Array(count);
  for (let index = 0; index < count; index += 1) {
    order[index] = index;
    bounds[index] = triangleBounds(triangles[index]);
    centroids[index] = [
      (bounds[index].min[0] + bounds[index].max[0]) * 0.5,
      (bounds[index].min[1] + bounds[index].max[1]) * 0.5,
      (bounds[index].min[2] + bounds[index].max[2]) * 0.5,
    ];
  }
  const nodes = [];
  const build = (start, end) => {
    const nodeIndex = nodes.length;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let cursor = start; cursor < end; cursor += 1) {
      const box = bounds[order[cursor]];
      for (let axis = 0; axis < 3; axis += 1) {
        if (box.min[axis] < min[axis]) min[axis] = box.min[axis];
        if (box.max[axis] > max[axis]) max[axis] = box.max[axis];
      }
    }
    const node = { min, max, start, end, left: -1, right: -1 };
    nodes.push(node);
    const span = end - start;
    if (span <= LEAF_TRIANGLE_COUNT) return nodeIndex;
    const centroidMin = [Infinity, Infinity, Infinity];
    const centroidMax = [-Infinity, -Infinity, -Infinity];
    for (let cursor = start; cursor < end; cursor += 1) {
      const centroid = centroids[order[cursor]];
      for (let axis = 0; axis < 3; axis += 1) {
        if (centroid[axis] < centroidMin[axis]) centroidMin[axis] = centroid[axis];
        if (centroid[axis] > centroidMax[axis]) centroidMax[axis] = centroid[axis];
      }
    }
    let splitAxis = 0;
    let splitExtent = centroidMax[0] - centroidMin[0];
    for (let axis = 1; axis < 3; axis += 1) {
      const extent = centroidMax[axis] - centroidMin[axis];
      if (extent > splitExtent) {
        splitExtent = extent;
        splitAxis = axis;
      }
    }
    if (!(splitExtent > 0)) return nodeIndex;
    const slice = Array.from(order.subarray(start, end));
    slice.sort((left, right) => {
      const difference = centroids[left][splitAxis] - centroids[right][splitAxis];
      if (difference !== 0) return difference;
      return left - right;
    });
    for (let offset = 0; offset < slice.length; offset += 1) order[start + offset] = slice[offset];
    const middle = start + (span >> 1);
    node.left = build(start, middle);
    node.right = build(middle, end);
    return nodeIndex;
  };
  if (count > 0) build(0, count);
  return { triangles, order, nodes, count };
}

function slabOverlapsBox(node, min, max) {
  return (
    node.min[0] <= max[0] &&
    node.max[0] >= min[0] &&
    node.min[1] <= max[1] &&
    node.max[1] >= min[1] &&
    node.min[2] <= max[2] &&
    node.max[2] >= min[2]
  );
}

/** Every triangle index whose bounding box overlaps the given axis aligned box. */
export function collectTrianglesInBox(bvh, min, max) {
  const found = [];
  if (bvh.count === 0) return found;
  const stack = [0];
  while (stack.length > 0) {
    const node = bvh.nodes[stack.pop()];
    if (!slabOverlapsBox(node, min, max)) continue;
    if (node.left < 0) {
      for (let cursor = node.start; cursor < node.end; cursor += 1) found.push(bvh.order[cursor]);
      continue;
    }
    stack.push(node.left, node.right);
  }
  found.sort((left, right) => left - right);
  return found;
}

function invertDirection(direction) {
  const inverted = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    const component = direction[axis];
    if (Math.abs(component) < 1e-12) inverted[axis] = component >= 0 ? 1e12 : -1e12;
    else inverted[axis] = 1 / component;
  }
  return inverted;
}

function rayReachesBox(node, origin, inverted, maximumDistance) {
  let near = 0;
  let far = maximumDistance;
  for (let axis = 0; axis < 3; axis += 1) {
    let first = (node.min[axis] - origin[axis]) * inverted[axis];
    let second = (node.max[axis] - origin[axis]) * inverted[axis];
    if (inverted[axis] < 0) {
      const swap = first;
      first = second;
      second = swap;
    }
    if (first > near) near = first;
    if (second < far) far = second;
    if (near > far) return false;
  }
  return true;
}

/**
 * Möller-Trumbore ray/triangle intersection, double sided.
 *
 * Returns the ray parameter (metres, because `direction` is unit length) or `null`.
 */
export function rayTriangleDistance(origin, direction, triangle) {
  const [v0, v1, v2] = triangle;
  const edge1 = subtract(v1, v0);
  const edge2 = subtract(v2, v0);
  const perpendicular = cross(direction, edge2);
  const determinant = dot(edge1, perpendicular);
  if (Math.abs(determinant) < 1e-14) return null;
  const inverseDeterminant = 1 / determinant;
  const offset = subtract(origin, v0);
  const u = dot(offset, perpendicular) * inverseDeterminant;
  if (u < -BARYCENTRIC_EPSILON || u > 1 + BARYCENTRIC_EPSILON) return null;
  const secondPerpendicular = cross(offset, edge1);
  const v = dot(direction, secondPerpendicular) * inverseDeterminant;
  if (v < -BARYCENTRIC_EPSILON || u + v > 1 + BARYCENTRIC_EPSILON) return null;
  const parameter = dot(edge2, secondPerpendicular) * inverseDeterminant;
  if (parameter <= RAY_START_EPSILON) return null;
  return parameter;
}

/**
 * Nearest hit along a ray.
 *
 * Returns `{ distance, triangleIndex, point }` or `null`. Both faces are hit: an obstacle
 * above the path and a support below it are found by the same predicate.
 */
export function rayCast(bvh, origin, direction, maximumDistance) {
  if (bvh.count === 0) return null;
  const unitDirection = normalize(direction);
  const inverted = invertDirection(unitDirection);
  let bestDistance = maximumDistance;
  let bestTriangle = -1;
  const stack = [0];
  while (stack.length > 0) {
    const node = bvh.nodes[stack.pop()];
    if (!rayReachesBox(node, origin, inverted, bestDistance)) continue;
    if (node.left < 0) {
      for (let cursor = node.start; cursor < node.end; cursor += 1) {
        const triangleIndex = bvh.order[cursor];
        const parameter = rayTriangleDistance(origin, unitDirection, bvh.triangles[triangleIndex]);
        if (parameter !== null && parameter <= bestDistance) {
          bestDistance = parameter;
          bestTriangle = triangleIndex;
        }
      }
      continue;
    }
    stack.push(node.left, node.right);
  }
  if (bestTriangle < 0) return null;
  return {
    distance: bestDistance,
    triangleIndex: bestTriangle,
    point: add(origin, scale(unitDirection, bestDistance)),
  };
}

// ---------------------------------------------------------------------------------------------
// Oriented box / triangle exact test (Akenine-Möller 2001) and the penetration depth
// ---------------------------------------------------------------------------------------------

/** A box is `{ center, axes: [three unit vectors], halfExtents: [three positive numbers] }`. */
export function boxCorners(box) {
  const corners = [];
  for (const signX of [-1, 1]) {
    for (const signY of [-1, 1]) {
      for (const signZ of [-1, 1]) {
        const corner = [...box.center];
        for (let axis = 0; axis < 3; axis += 1) {
          const offset = [signX, signY, signZ][axis] * box.halfExtents[axis];
          corner[0] += box.axes[axis][0] * offset;
          corner[1] += box.axes[axis][1] * offset;
          corner[2] += box.axes[axis][2] * offset;
        }
        corners.push(corner);
      }
    }
  }
  return corners;
}

export function boxAabb(box) {
  const corners = boxCorners(box);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const corner of corners) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (corner[axis] < min[axis]) min[axis] = corner[axis];
      if (corner[axis] > max[axis]) max[axis] = corner[axis];
    }
  }
  return { min, max };
}

function toBoxLocal(box, point) {
  const offset = subtract(point, box.center);
  return [dot(offset, box.axes[0]), dot(offset, box.axes[1]), dot(offset, box.axes[2])];
}

function fromBoxLocal(box, local) {
  let world = [...box.center];
  for (let axis = 0; axis < 3; axis += 1) {
    world = add(world, scale(box.axes[axis], local[axis]));
  }
  return world;
}

/**
 * The 13 axis separating test of Akenine-Möller, on a triangle already expressed in box
 * local coordinates. Every axis is normalised first so `OVERLAP_EPSILON` means metres.
 */
export function localTriangleIntersectsBox(localTriangle, halfExtents) {
  const [v0, v1, v2] = localTriangle;
  const [hx, hy, hz] = halfExtents;
  const edges = [subtract(v1, v0), subtract(v2, v1), subtract(v0, v2)];
  const unitAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (const edge of edges) {
    for (const unit of unitAxes) {
      const raw = cross(edge, unit);
      if (dot(raw, raw) < DEGENERATE_AXIS_SQUARED) continue;
      const axis = normalize(raw);
      const projections = [dot(v0, axis), dot(v1, axis), dot(v2, axis)];
      const radius = hx * Math.abs(axis[0]) + hy * Math.abs(axis[1]) + hz * Math.abs(axis[2]);
      const lowest = Math.min(projections[0], projections[1], projections[2]);
      const highest = Math.max(projections[0], projections[1], projections[2]);
      if (lowest > radius - OVERLAP_EPSILON) return false;
      if (highest < -radius + OVERLAP_EPSILON) return false;
    }
  }
  for (let axis = 0; axis < 3; axis += 1) {
    const half = halfExtents[axis];
    const lowest = Math.min(v0[axis], v1[axis], v2[axis]);
    const highest = Math.max(v0[axis], v1[axis], v2[axis]);
    if (lowest > half - OVERLAP_EPSILON) return false;
    if (highest < -half + OVERLAP_EPSILON) return false;
  }
  const rawNormal = cross(edges[0], subtract(v2, v0));
  if (dot(rawNormal, rawNormal) >= DEGENERATE_AXIS_SQUARED) {
    const normal = normalize(rawNormal);
    const planeDistance = dot(v0, normal);
    const radius = hx * Math.abs(normal[0]) + hy * Math.abs(normal[1]) + hz * Math.abs(normal[2]);
    if (planeDistance > radius - OVERLAP_EPSILON) return false;
    if (planeDistance < -radius + OVERLAP_EPSILON) return false;
  }
  return true;
}

export function boxIntersectsTriangle(box, triangle) {
  const local = triangle.map((vertex) => toBoxLocal(box, vertex));
  return localTriangleIntersectsBox(local, box.halfExtents);
}

function clipPolygonByPlane(polygon, axis, limit, orientation) {
  const bound = orientation * limit;
  const result = [];
  for (let index = 0; index < polygon.length; index += 1) {
    const current = polygon[index];
    const next = polygon[(index + 1) % polygon.length];
    const currentValue = orientation * current[axis];
    const nextValue = orientation * next[axis];
    const currentInside = currentValue <= bound;
    const nextInside = nextValue <= bound;
    if (currentInside) result.push(current);
    if (currentInside !== nextInside) {
      const denominator = nextValue - currentValue;
      if (Math.abs(denominator) > 1e-18) {
        const factor = (bound - currentValue) / denominator;
        result.push(lerp(current, next, factor));
      }
    }
  }
  return result;
}

/**
 * Clip a triangle to a box.
 *
 * Returns the exact part of the triangle inside the box as a convex polygon in box local
 * coordinates, together with the triangle's own local vertices (needed to tell which box
 * faces the triangle crosses), or `null` when there is no overlap.
 */
export function triangleBoxClip(box, triangle) {
  const localVertices = triangle.map((vertex) => toBoxLocal(box, vertex));
  let polygon = localVertices;
  for (let axis = 0; axis < 3; axis += 1) {
    polygon = clipPolygonByPlane(polygon, axis, box.halfExtents[axis], 1);
    if (polygon.length === 0) return null;
    polygon = clipPolygonByPlane(polygon, axis, -box.halfExtents[axis], -1);
    if (polygon.length === 0) return null;
  }
  return { polygon, localVertices };
}

/**
 * The four *physical* faces of a swept span, in box local coordinates.
 *
 * Face 0 is the negative lateral wall, face 1 the positive lateral wall, face 2 the walkable
 * surface, face 3 the clearance ceiling. The two faces of the swept axis are not physical:
 * the walkable volume continues into the neighbouring span, so a body touching them is not
 * intruding through them.
 */
const PHYSICAL_FACES = Object.freeze([0, 1, 2, 3]);

function inwardDistance(local, face, halfExtents) {
  if (face === 0) return local[1] + halfExtents[1];
  if (face === 1) return halfExtents[1] - local[1];
  if (face === 2) return local[2] + halfExtents[2];
  return halfExtents[2] - local[2];
}

/**
 * Accumulate the penetration of one body into one swept span.
 *
 * The depth of a body is measured from the volume boundary it crosses: the largest distance
 * it reaches inwards from that face. A body that crosses several faces is reported by its
 * shallowest crossing, because that is the face through which it actually enters the free
 * space (a lintel embedded in both walls and hanging in from above enters through the
 * clearance ceiling, not through a wall). A body that crosses no face at all lies entirely
 * inside the walkable volume and is reported by how far it sits from the nearest boundary.
 *
 * This is the measurement the work order asks for: a coping stone that overhangs the inside
 * edge of a bend is `0.45 m` deep from the inner wall, not merely "blocked".
 */
export function createPenetrationAccumulator(box) {
  return {
    box,
    any: false,
    extended: [false, false, false, false],
    faceDepth: PHYSICAL_FACES.map(() => ({ maximum: 0, local: null })),
    interiorDepth: 0,
    interiorLocal: null,
    lateralReach: 0,
    verticalReach: 0,
  };
}

export function accumulateTrianglePenetration(accumulator, triangle) {
  const clip = triangleBoxClip(accumulator.box, triangle);
  if (clip === null) return false;
  const half = accumulator.box.halfExtents;
  for (const local of clip.localVertices) {
    if (local[1] < -half[1] - OVERLAP_EPSILON) accumulator.extended[0] = true;
    if (local[1] > half[1] + OVERLAP_EPSILON) accumulator.extended[1] = true;
    if (local[2] < -half[2] - OVERLAP_EPSILON) accumulator.extended[2] = true;
    if (local[2] > half[2] + OVERLAP_EPSILON) accumulator.extended[3] = true;
  }
  for (const local of clip.polygon) {
    for (const face of PHYSICAL_FACES) {
      const distance = inwardDistance(local, face, half);
      updateBest(accumulator.faceDepth[face], distance, local);
    }
    const lateral = half[1] - Math.abs(local[1]);
    const vertical = half[2] - Math.abs(local[2]);
    updateBest(accumulator, Math.min(lateral, vertical), local, 'interiorDepth', 'interiorLocal');
    if (lateral > accumulator.lateralReach) accumulator.lateralReach = lateral;
    if (vertical > accumulator.verticalReach) accumulator.verticalReach = vertical;
  }
  accumulator.any = true;
  return true;
}

/**
 * Keep the deepest measurement, and break ties in a way that does not depend on where the
 * scene sits.
 *
 * A flat face has many vertices at exactly the same inward distance - every vertex along the
 * inner face of a coping stone, for instance. Picking whichever vertex arrived first would
 * make the reported "worst point" jump from the top of the face to the bottom of it when the
 * scene is rotated, so ties are broken on the box local coordinates: the higher point wins,
 * then the one further towards the negative lateral wall. Local coordinates rotate with the
 * scene, so a rigid transform cannot change the answer.
 */
function updateBest(holder, distance, local, maximumKey = 'maximum', localKey = 'local') {
  const previous = holder[maximumKey];
  const previousLocal = holder[localKey];
  if (previousLocal === null || previousLocal === undefined) {
    holder[maximumKey] = distance;
    holder[localKey] = local;
    return;
  }
  if (distance > previous + 1e-9) {
    holder[maximumKey] = distance;
    holder[localKey] = local;
    return;
  }
  if (distance < previous - 1e-9) return;
  holder[maximumKey] = Math.max(previous, distance);
  if (local[2] > previousLocal[2] + 1e-12) {
    holder[localKey] = local;
    return;
  }
  if (local[2] < previousLocal[2] - 1e-12) return;
  if (local[1] < previousLocal[1] - 1e-12) holder[localKey] = local;
}

export function summarizePenetration(accumulator) {
  if (!accumulator.any) return null;
  const crossed = PHYSICAL_FACES.filter((face) => accumulator.extended[face]);
  let depth;
  let local;
  if (crossed.length > 0) {
    depth = Infinity;
    local = null;
    for (const face of crossed) {
      const candidate = accumulator.faceDepth[face];
      if (candidate.maximum < depth) {
        depth = candidate.maximum;
        local = candidate.local;
      }
    }
    if (local === null) {
      local = accumulator.interiorLocal ?? [0, 0, 0];
      depth = 0;
    }
  } else {
    depth = accumulator.interiorDepth;
    local = accumulator.interiorLocal ?? [0, 0, 0];
  }
  return {
    depth: Math.max(0, depth),
    point: fromBoxLocal(accumulator.box, local),
    local,
    lateralReach: Math.max(0, accumulator.lateralReach),
    verticalReach: Math.max(0, accumulator.verticalReach),
    boundaryCrossed: crossed.length > 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Route densification
// ---------------------------------------------------------------------------------------------

/**
 * Sample a route polyline.
 *
 * The base grid is `maxSpacing`; on top of it the two derivative densities are applied
 * where the polyline actually changes: `maxTurnAngle` (curvature) and `maxSlopeChange`
 * (gradient), plus one extra density pass wherever the route comes within one walkable
 * width of a declared interface. Refinement stops at `minimumSpacing`, and every inserted
 * sample records which rule inserted it, so the coverage report can name the regions that
 * were sampled more densely than the base grid.
 */
export function buildRouteSamples(route, upAxis, interfacePositions) {
  const { points, sampling } = route;
  let nodes = [];
  let totalLength = 0;
  for (let segment = 0; segment < points.length - 1; segment += 1) {
    const start = points[segment];
    const end = points[segment + 1];
    const segmentLength = distanceBetween(start, end);
    totalLength += segmentLength;
    if (!(segmentLength > 1e-12)) continue;
    // The `- SPACING_EPSILON` makes the subdivision count immune to the last bit of a length:
    // a segment of exactly twelve spacings must stay twelve pieces whether the scene was
    // measured in metres or in centimetres, or rotated into another frame. Without it, a
    // rounding of 1e-16 turns a clean 12 into 13 and the sample count changes with it.
    const pieces = Math.max(1, Math.ceil(segmentLength / sampling.maxSpacing - SPACING_EPSILON));
    for (let piece = 0; piece < pieces; piece += 1) {
      nodes.push({ point: piece === 0 ? [...start] : lerp(start, end, piece / pieces) });
    }
  }
  nodes.push({ point: [...points[points.length - 1]] });
  if (!(totalLength > 0)) {
    throw new InspectionError('RouteDegenerate', `route ${route.routeId} has no length`, { routeId: route.routeId });
  }

  let gapReasons = [];
  for (let index = 0; index < nodes.length - 1; index += 1) gapReasons.push(new Set(['BaseSpacing']));
  let refinementPasses = 0;
  let refinementLimitReached = false;

  for (let pass = 0; pass < MAX_REFINEMENT_PASSES; pass += 1) {
    refinementPasses = pass + 1;
    const gaps = [];
    for (let index = 0; index < nodes.length - 1; index += 1) {
      const vector = subtract(nodes[index + 1].point, nodes[index].point);
      const gapLength = lengthOf(vector);
      gaps.push({ length: gapLength, direction: gapLength > 0 ? scale(vector, 1 / gapLength) : null });
    }
    const marks = gaps.map(() => new Set());
    for (let index = 1; index < nodes.length - 1; index += 1) {
      const before = gaps[index - 1].direction;
      const after = gaps[index].direction;
      if (before === null || after === null) continue;
      const turn = angleBetween(before, after);
      // The gradient is measured against the declared up axis, not against world Z: the same
      // scene rotated in space has the same slope, and a sample density that depended on the
      // world axes would make a rotated copy of a scene sample differently.
      const slopeChange =
        Math.abs(Math.asin(clampUnit(dot(after, upAxis))) - Math.asin(clampUnit(dot(before, upAxis))));
      const reasons = [];
      if (turn > sampling.maxTurnAngle) reasons.push('Curvature');
      if (slopeChange > sampling.maxSlopeChange) reasons.push('Slope');
      if (reasons.length === 0) continue;
      for (const gapIndex of [index - 1, index]) {
        if (gaps[gapIndex].length > sampling.minimumSpacing) {
          for (const reason of reasons) marks[gapIndex].add(reason);
        }
      }
    }
    if (interfacePositions.length > 0) {
      for (let index = 0; index < nodes.length; index += 1) {
        const nearInterface = interfacePositions.some(
          (position) => distanceBetween(nodes[index].point, position) <= route.width,
        );
        if (!nearInterface) continue;
        for (const gapIndex of [index - 1, index]) {
          if (gapIndex < 0 || gapIndex >= gaps.length) continue;
          if (gaps[gapIndex].length > sampling.minimumSpacing) marks[gapIndex].add('Interface');
        }
      }
    }
    if (marks.every((mark) => mark.size === 0)) break;
    if (pass === MAX_REFINEMENT_PASSES - 1) refinementLimitReached = true;
    const refinedNodes = [nodes[0]];
    const refinedReasons = [];
    for (let index = 0; index < gaps.length; index += 1) {
      const parent = gapReasons[index];
      if (marks[index].size > 0 && gaps[index].length > sampling.minimumSpacing) {
        const merged = new Set([...parent, ...marks[index]]);
        refinedNodes.push({ point: lerp(nodes[index].point, nodes[index + 1].point, 0.5) });
        refinedReasons.push(new Set(merged));
        refinedNodes.push(nodes[index + 1]);
        refinedReasons.push(new Set(merged));
      } else {
        refinedNodes.push(nodes[index + 1]);
        refinedReasons.push(new Set(parent));
      }
    }
    nodes = refinedNodes;
    gapReasons = refinedReasons;
  }

  const samples = [];
  let arcLength = 0;
  for (let index = 0; index < nodes.length; index += 1) {
    const incomingVector = index > 0 ? subtract(nodes[index].point, nodes[index - 1].point) : null;
    const outgoingVector = index < nodes.length - 1 ? subtract(nodes[index + 1].point, nodes[index].point) : null;
    const incomingDirection = incomingVector === null ? null : normalize(incomingVector);
    const outgoingDirection = outgoingVector === null ? null : normalize(outgoingVector);
    const direction = normalize(
      add(incomingDirection ?? outgoingDirection, outgoingDirection ?? incomingDirection),
    );
    const lateralRaw = cross(upAxis, direction);
    if (!(lengthOf(lateralRaw) > 1e-9)) {
      throw new InspectionError(
        'RouteLateralUndefined',
        `route ${route.routeId} turns parallel to the declared up axis at sample ${index}`,
        { routeId: route.routeId, sampleIndex: index },
      );
    }
    const lateral = normalize(lateralRaw);
    const up = normalize(cross(direction, lateral));
    const turnAngle =
      incomingDirection === null || outgoingDirection === null
        ? 0
        : angleBetween(incomingDirection, outgoingDirection);
    const slopeChange =
      incomingDirection === null || outgoingDirection === null
        ? 0
        : Math.abs(
            Math.asin(clampUnit(dot(outgoingDirection, upAxis))) -
              Math.asin(clampUnit(dot(incomingDirection, upAxis))),
          );
    const reasons = new Set();
    for (const gapIndex of [index - 1, index]) {
      if (gapIndex < 0 || gapIndex >= gapReasons.length) continue;
      for (const reason of gapReasons[gapIndex]) reasons.add(reason);
    }
    samples.push({
      index,
      center: nodes[index].point,
      arcLength,
      direction,
      lateral,
      up,
      turnAngle,
      slopeChange,
      densificationReasonTypes: [...reasons].sort(),
    });
    if (index < nodes.length - 1) {
      arcLength += distanceBetween(nodes[index].point, nodes[index + 1].point);
    }
  }

  const densifiedRegions = [];
  const reasonOrder = ['Curvature', 'Slope', 'Interface'];
  for (const reason of reasonOrder) {
    let regionStart = null;
    let regionSamples = 0;
    for (let index = 0; index < samples.length; index += 1) {
      const has = samples[index].densificationReasonTypes.includes(reason);
      if (has) {
        if (regionStart === null) regionStart = samples[index].arcLength;
        regionSamples += 1;
      } else if (regionStart !== null) {
        densifiedRegions.push({
          reasonType: reason,
          arcStart: regionStart,
          arcEnd: samples[index - 1].arcLength,
          sampleCount: regionSamples,
        });
        regionStart = null;
        regionSamples = 0;
      }
    }
    if (regionStart !== null) {
      densifiedRegions.push({
        reasonType: reason,
        arcStart: regionStart,
        arcEnd: samples[samples.length - 1].arcLength,
        sampleCount: regionSamples,
      });
    }
  }

  return {
    samples,
    totalLength,
    coveredLength: samples.length === 0 ? 0 : samples[samples.length - 1].arcLength,
    densifiedRegions,
    refinementPasses,
    refinementLimitReached,
  };
}

// ---------------------------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------------------------

function classifyObjects(document) {
  const classificationById = new Map();
  for (const entry of document.classifications) classificationById.set(entry.objectId, entry);
  const groups = {
    WalkableSupport: [],
    SolidObstacle: [],
    VisualOnlyVolume: [],
    PassThroughTrigger: [],
  };
  const unclassified = [];
  const objects = document.objects ?? [];
  for (const object of objects) {
    const classification = classificationById.get(object.objectId);
    if (classification === undefined) {
      unclassified.push(object);
      continue;
    }
    groups[classification.collisionClassType].push(object);
  }
  const presentIds = new Set(objects.map((object) => object.objectId));
  const missingClassificationTargets = document.classifications
    .filter((entry) => !presentIds.has(entry.objectId))
    .map((entry) => entry.objectId)
    .sort();
  return { groups, unclassified, missingClassificationTargets };
}

function flattenTriangles(objects) {
  const triangles = [];
  const owners = [];
  for (const object of objects) {
    for (const triangle of object.triangles) {
      triangles.push(triangle);
      owners.push(object.objectId);
    }
  }
  return { triangles, owners };
}

function objectAabb(object) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const triangle of object.triangles) {
    for (const vertex of triangle) {
      for (let axis = 0; axis < 3; axis += 1) {
        if (vertex[axis] < min[axis]) min[axis] = vertex[axis];
        if (vertex[axis] > max[axis]) max[axis] = vertex[axis];
      }
    }
  }
  return { min, max };
}

function aabbOverlapsBox(min, max, box) {
  const boxBounds = boxAabb(box);
  return (
    min[0] <= boxBounds.max[0] &&
    max[0] >= boxBounds.min[0] &&
    min[1] <= boxBounds.max[1] &&
    max[1] >= boxBounds.min[1] &&
    min[2] <= boxBounds.max[2] &&
    max[2] >= boxBounds.min[2]
  );
}

function lateralColumnOffsets(halfWidth, maxLateralSpacing) {
  const offsets = [];
  const count = Math.max(2, Math.ceil((2 * halfWidth) / maxLateralSpacing - SPACING_EPSILON) + 1);
  for (let index = 0; index < count; index += 1) {
    offsets.push(-halfWidth + (2 * halfWidth * index) / (count - 1));
  }
  offsets.push(0);
  return sortedUnique(offsets, 1e-9).filter((offset) => Math.abs(offset) <= halfWidth + 1e-9);
}

function aggregateBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [item]);
    else bucket.push(item);
  }
  return groups;
}

function mergeRanges(entries, keyOf, startOf, endOf) {
  const sorted = [...entries].sort((left, right) => startOf(left) - startOf(right));
  const merged = [];
  for (const entry of sorted) {
    const key = keyOf(entry);
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous.key === key && startOf(entry) <= previous.end + 1e-9) {
      previous.end = Math.max(previous.end, endOf(entry));
      previous.count += 1;
      continue;
    }
    merged.push({ key, start: startOf(entry), end: endOf(entry), count: 1 });
  }
  return merged;
}

/**
 * Run the whole inspection over a validated document. Returns metres internally, presented
 * through `presenter` on the way out.
 */
export function inspectDocument(document, presenter) {
  const metersPerUnit = document.unit.metersPerUnit;
  const toMetersPoint = (point) => point.map((value) => value * metersPerUnit);
  const toMeters = (value) => value * metersPerUnit;
  const length = (value) => presenter.length(value);
  const point = (value) => presenter.point(value);

  const objects = (document.objects ?? []).map((object) => ({
    objectId: object.objectId,
    stableId: object.stableId ?? null,
    triangles: object.triangles.map((triangle) => triangle.map(toMetersPoint)),
  }));
  const classified = classifyObjects({ ...document, objects });
  const solid = flattenTriangles(classified.groups.SolidObstacle);
  const support = flattenTriangles(classified.groups.WalkableSupport);
  const solidBvh = buildBvh(solid.triangles);
  const supportBvh = buildBvh(support.triangles);
  const ownerOfSolid = (triangleIndex) => solid.owners[triangleIndex];

  const unclassifiedBounds = classified.unclassified.map((object) => ({
    objectId: object.objectId,
    triangleCount: object.triangles.length,
    bounds: objectAabb(object),
  }));

  const interfacePositions = document.interfaces.map((entry) => toMetersPoint(entry.position));
  const routeReports = [];
  const centerlineSamples = [];
  const centerlineHits = [];
  const volumeHits = [];
  const supportGaps = [];
  const uncoveredRegions = [];
  let rayCount = 0;

  for (const route of document.routes) {
    const width = toMeters(route.width);
    const clearanceHeight = toMeters(route.clearanceHeight);
    const sampling = {
      maxSpacing: toMeters(route.sampling.maxSpacing),
      minimumSpacing: toMeters(route.sampling.minimumSpacing),
      maxLateralSpacing: toMeters(route.sampling.maxLateralSpacing),
      maxTurnAngle: route.sampling.maxTurnAngle,
      maxSlopeChange: route.sampling.maxSlopeChange,
    };
    const tolerances = {
      supportSearchDepth: toMeters(route.tolerances.supportSearchDepth),
      supportHeightTolerance: toMeters(route.tolerances.supportHeightTolerance),
    };
    const points = route.points.map(toMetersPoint);
    const built = buildRouteSamples(
      { routeId: route.routeId, points, width, sampling },
      document.upAxis,
      interfacePositions,
    );
    const halfWidth = width / 2;
    const columns = lateralColumnOffsets(halfWidth, sampling.maxLateralSpacing);
    const supportSearch = tolerances.supportSearchDepth;

    for (const sample of built.samples) {
      // The support probe starts one search depth above the declared surface and looks down.
      // Starting above the surface is what makes a deck that rose as well as one that fell
      // measurable: a probe started just above the surface would begin *inside* a raised
      // deck and read its underside as a perfectly level floor.
      const supportColumns = [];
      for (const offset of columns) {
        const columnPoint = add(sample.center, scale(sample.lateral, offset));
        const downward = rayCast(
          supportBvh,
          add(columnPoint, scale(sample.up, supportSearch)),
          negate(sample.up),
          2 * supportSearch,
        );
        rayCount += 1;
        if (downward === null) {
          supportColumns.push({
            lateralOffset: offset,
            statusType: 'MissingSupport',
            drop: null,
            objectId: null,
            point: null,
          });
          continue;
        }
        const drop = downward.distance - supportSearch;
        const statusType = Math.abs(drop) > tolerances.supportHeightTolerance ? 'LevelJump' : 'Supported';
        supportColumns.push({
          lateralOffset: offset,
          statusType,
          drop,
          objectId: support.owners[downward.triangleIndex],
          point: downward.point,
        });
      }
      const middle = supportColumns.find((column) => Math.abs(column.lateralOffset) <= 1e-9) ?? supportColumns[0];

      const clearanceHit = rayCast(solidBvh, sample.center, sample.up, clearanceHeight);
      rayCount += 1;
      const centerlineEntry = {
        routeId: route.routeId,
        sampleIndex: sample.index,
        arcLength: sample.arcLength,
        center: sample.center,
        support: middle,
        clearance: null,
      };
      if (clearanceHit !== null && clearanceHit.distance < clearanceHeight - OVERLAP_EPSILON) {
        const entry = {
          routeId: route.routeId,
          sampleIndex: sample.index,
          objectId: ownerOfSolid(clearanceHit.triangleIndex),
          arcLength: sample.arcLength,
          lateralOffset: 0,
          headroom: clearanceHit.distance,
          deficit: clearanceHeight - clearanceHit.distance,
          point: clearanceHit.point,
        };
        centerlineHits.push(entry);
        centerlineEntry.clearance = entry;
      }
      centerlineSamples.push(centerlineEntry);

      for (const column of supportColumns) {
        if (column.statusType === 'Supported') continue;
        supportGaps.push({
          routeId: route.routeId,
          arcLength: sample.arcLength,
          lateralOffset: column.lateralOffset,
          detailType: column.statusType === 'MissingSupport' ? 'MissingSupport' : 'LevelJump',
          drop: column.drop,
          objectId: column.objectId,
        });
      }
    }

    const slabs = [];
    for (let index = 0; index < built.samples.length - 1; index += 1) {
      const start = built.samples[index];
      const end = built.samples[index + 1];
      const alongVector = subtract(end.center, start.center);
      const alongLength = lengthOf(alongVector);
      if (!(alongLength > 1e-12)) continue;
      const along = scale(alongVector, 1 / alongLength);
      let lateral = normalize(add(start.lateral, end.lateral));
      lateral = normalize(subtract(lateral, scale(along, dot(lateral, along))));
      if (!(lengthOf(lateral) > 0.5)) {
        throw new InspectionError('RouteLateralUndefined', `route ${route.routeId} lost its lateral axis at span ${index}`, {
          routeId: route.routeId,
          spanIndex: index,
        });
      }
      const up = normalize(cross(along, lateral));
      const halfAlong = alongLength / 2;
      const center = add(
        add(start.center, scale(alongVector, 0.5)),
        scale(up, clearanceHeight / 2),
      );
      const box = {
        center,
        axes: [along, lateral, up],
        halfExtents: [halfAlong, halfWidth, clearanceHeight / 2],
      };
      const bounds = boxAabb(box);
      const candidates = collectTrianglesInBox(solidBvh, bounds.min, bounds.max);
      const accumulators = new Map();
      for (const triangleIndex of candidates) {
        const triangle = solid.triangles[triangleIndex];
        if (!boxIntersectsTriangle(box, triangle)) continue;
        const objectId = ownerOfSolid(triangleIndex);
        let accumulator = accumulators.get(objectId);
        if (accumulator === undefined) {
          accumulator = createPenetrationAccumulator(box);
          accumulators.set(objectId, accumulator);
        }
        accumulateTrianglePenetration(accumulator, triangle);
      }
      const arcLength = (start.arcLength + end.arcLength) / 2;
      for (const [objectId, accumulator] of accumulators) {
        const penetration = summarizePenetration(accumulator);
        if (penetration === null) continue;
        volumeHits.push({
          routeId: route.routeId,
          spanIndex: index,
          objectId,
          arcLength,
          lateralOffset: dot(subtract(penetration.point, start.center), lateral),
          height: dot(subtract(penetration.point, start.center), up),
          penetrationDepth: penetration.depth,
          lateralReach: penetration.lateralReach,
          verticalReach: penetration.verticalReach,
          boundaryCrossed: penetration.boundaryCrossed,
          point: penetration.point,
        });
      }
      slabs.push({ index, arcLength, arcStart: start.arcLength, arcEnd: end.arcLength, center, box });
    }

    for (const object of unclassifiedBounds) {
      const overlapping = slabs.filter((slab) => aabbOverlapsBox(object.bounds.min, object.bounds.max, slab.box));
      if (overlapping.length === 0) continue;
      for (const region of mergeRanges(
        overlapping,
        () => object.objectId,
        (slab) => slab.arcStart,
        (slab) => slab.arcEnd,
      )) {
        uncoveredRegions.push({
          routeId: route.routeId,
          objectId: region.key,
          reasonType: 'UnclassifiedObjectOverlap',
          arcStart: region.start,
          arcEnd: region.end,
        });
      }
    }

    routeReports.push({
      routeId: route.routeId,
      description: route.description,
      width: length(width),
      clearanceHeight: length(clearanceHeight),
      totalLength: length(built.totalLength),
      coveredLength: length(built.coveredLength),
      sampleCount: built.samples.length,
      slabCount: slabs.length,
      lateralColumnCount: columns.length,
      refinementPasses: built.refinementPasses,
      densifiedRegions: built.densifiedRegions.map((region) => ({
        reasonType: region.reasonType,
        arcStart: length(region.arcStart),
        arcEnd: length(region.arcEnd),
        sampleCount: region.sampleCount,
      })),
    });
    if (built.refinementLimitReached) {
      uncoveredRegions.push({
        routeId: route.routeId,
        reasonType: 'RefinementLimitReached',
        arcStart: 0,
        arcEnd: built.totalLength,
      });
    }
  }

  // ---- interfaces (seams) ---------------------------------------------------------------
  const seamReports = [];
  const seamDefects = [];
  let interfaceSampleCount = 0;
  for (const entry of document.interfaces) {
    const position = toMetersPoint(entry.position);
    const normal = entry.normal;
    const spanDirection = entry.spanDirection;
    const profileDirection = normalize(cross(normal, spanDirection));
    const span = toMeters(entry.span);
    const probeDepth = toMeters(entry.probeDepth);
    const tolerances = {
      gap: toMeters(entry.tolerances.gap),
      step: toMeters(entry.tolerances.step),
      interpenetration: toMeters(entry.tolerances.interpenetration),
    };
    const sampling = {
      maxSpacing: toMeters(entry.sampling.maxSpacing),
      minimumSpacing: toMeters(entry.sampling.minimumSpacing),
    };
    const count = Math.max(2, Math.ceil(span / sampling.maxSpacing - SPACING_EPSILON) + 1);
    const coordinates = [];
    for (let index = 0; index < count; index += 1) coordinates.push(-span / 2 + (span * index) / (count - 1));
    if (span > 4 * sampling.minimumSpacing) {
      coordinates.push(-span / 2 + sampling.minimumSpacing, span / 2 - sampling.minimumSpacing);
    }
    const orderedCoordinates = sortedUnique(coordinates, 1e-9);
    const probeEpsilon = Math.max(
      1e-9,
      Math.min(tolerances.gap, tolerances.step, tolerances.interpenetration) / 4,
    );

    // A joint has two members and they are declared. Probing each side against the whole
    // scene would let a protruding member's own face be read as the other side's surface,
    // which turns an interpenetration into a gap; probing each side against its own member
    // keeps the two measurements independent.
    const physicalIds = new Set([
      ...classified.groups.WalkableSupport.map((object) => object.objectId),
      ...classified.groups.SolidObstacle.map((object) => object.objectId),
    ]);
    const objectsById = new Map(objects.map((object) => [object.objectId, object]));
    const missingSideObjectIds = [];
    const sideIndex = { a: null, b: null };
    for (const side of ['a', 'b']) {
      const sideObjects = [];
      for (const objectId of entry.sideObjectIds[side]) {
        const object = objectsById.get(objectId);
        if (object === undefined || !physicalIds.has(objectId)) {
          missingSideObjectIds.push(objectId);
          continue;
        }
        sideObjects.push(object);
      }
      sideIndex[side] = flattenTriangles(sideObjects);
      sideIndex[side].bvh = buildBvh(sideIndex[side].triangles);
    }
    for (const objectId of missingSideObjectIds) {
      uncoveredRegions.push({
        interfaceId: entry.interfaceId,
        objectId,
        reasonType: 'SeamSideObjectMissing',
      });
    }

    const sampleReports = [];
    for (const coordinate of orderedCoordinates) {
      interfaceSampleCount += 1;
      const seamPoint = add(position, scale(spanDirection, coordinate));
      const probeA = rayCast(
        sideIndex.a.bvh,
        subtract(seamPoint, scale(normal, probeDepth)),
        normal,
        2 * probeDepth,
      );
      rayCount += 1;
      const probeB = rayCast(
        sideIndex.b.bvh,
        add(seamPoint, scale(normal, probeDepth)),
        negate(normal),
        2 * probeDepth,
      );
      rayCount += 1;
      const protrusionA = probeA === null ? null : probeA.distance - probeDepth;
      const protrusionB = probeB === null ? null : probeB.distance - probeDepth;
      // The profile probes are always taken: when one part's surface has dropped away from
      // the seam line, the normal probe on that side finds nothing, and only the profile
      // probe can tell a step apart from an open joint.
      const offsetA = profileOffset(
        sideIndex.a.bvh,
        subtract(seamPoint, scale(normal, probeEpsilon)),
        profileDirection,
        probeDepth,
      );
      const offsetB = profileOffset(
        sideIndex.b.bvh,
        add(seamPoint, scale(normal, probeEpsilon)),
        profileDirection,
        probeDepth,
      );
      rayCount += offsetA === null ? 0 : 2;
      rayCount += offsetB === null ? 0 : 2;
      const offset = offsetA === null || offsetB === null ? null : Math.abs(offsetA - offsetB);
      const sample = {
        coordinate,
        point: seamPoint,
        protrusionA,
        protrusionB,
        objectIds: [
          probeA === null ? null : sideIndex.a.owners[probeA.triangleIndex],
          probeB === null ? null : sideIndex.b.owners[probeB.triangleIndex],
        ],
        defectType: null,
        detailType: null,
        magnitude: null,
        stepProbe: { offsetA, offsetB },
      };
      if (protrusionA !== null && protrusionB !== null) {
        const overlap = protrusionA + protrusionB;
        if (overlap < -tolerances.gap) {
          sample.defectType = 'SeamGap';
          sample.detailType = 'VoidBetweenParts';
          sample.magnitude = -overlap;
        } else if (overlap > tolerances.interpenetration) {
          sample.defectType = 'SeamInterpenetration';
          sample.detailType = 'PartsOverlap';
          sample.magnitude = overlap;
        } else if (offset !== null && offset > tolerances.step) {
          sample.defectType = 'SeamStep';
          sample.detailType = 'SurfaceOffset';
          sample.magnitude = offset;
        }
      } else if (offset !== null && offset > tolerances.step) {
        // Material is present on both sides of the seam within the search window, but one
        // surface sits away from the seam line: that is a step, not a void.
        sample.defectType = 'SeamStep';
        sample.detailType = 'SurfaceOffset';
        sample.magnitude = offset;
      } else {
        sample.defectType = 'SeamGap';
        sample.detailType = 'SurfaceMissing';
        sample.magnitude = probeDepth;
        sample.missingSideType = protrusionA === null ? 'A' : 'B';
      }
      sampleReports.push(sample);
    }

    for (const defect of aggregateBy(
      sampleReports.filter((sample) => sample.defectType !== null),
      (sample) => sample.defectType,
    )) {
      const [codeType, samples] = defect;
      let worst = samples[0];
      for (const sample of samples) if (sample.magnitude > worst.magnitude) worst = sample;
      seamDefects.push({
        interfaceId: entry.interfaceId,
        codeType,
        detailType: worst.detailType,
        sampleCount: samples.length,
        maximumMagnitude: worst.magnitude,
        worstPoint: worst.point,
        spanStart: Math.min(...samples.map((sample) => sample.coordinate)),
        spanEnd: Math.max(...samples.map((sample) => sample.coordinate)),
        objectIds: [...new Set(samples.flatMap((sample) => sample.objectIds).filter((id) => id !== null))].sort(),
      });
    }

    const unmeasured = sampleReports.filter(
      (sample) =>
        sample.defectType === null && (sample.stepProbe === null || sample.stepProbe.offsetA === null || sample.stepProbe.offsetB === null),
    );
    for (const region of mergeRanges(unmeasured, () => entry.interfaceId, (sample) => sample.coordinate, (sample) => sample.coordinate)) {
      uncoveredRegions.push({
        interfaceId: entry.interfaceId,
        reasonType: 'SeamStepUnmeasured',
        spanStart: region.start,
        spanEnd: region.end,
      });
    }

    seamReports.push({
      interfaceId: entry.interfaceId,
      description: entry.description,
      sideObjectIds: { a: [...entry.sideObjectIds.a], b: [...entry.sideObjectIds.b] },
      missingSideObjectIds: [...new Set(missingSideObjectIds)].sort(),
      span: length(span),
      probeDepth: length(probeDepth),
      sampleCount: sampleReports.length,
      defectSampleCount: sampleReports.filter((sample) => sample.defectType !== null).length,
      stepUnmeasuredSampleCount: unmeasured.length,
      samples: sampleReports.map((sample) => ({
        coordinate: length(sample.coordinate),
        point: point(sample.point),
        protrusionA: sample.protrusionA === null ? null : length(sample.protrusionA),
        protrusionB: sample.protrusionB === null ? null : length(sample.protrusionB),
        objectIds: sample.objectIds,
        defectType: sample.defectType,
        detailType: sample.detailType,
        magnitude: sample.magnitude === null ? null : length(sample.magnitude),
        stepOffsetA: sample.stepProbe === null || sample.stepProbe.offsetA === null ? null : length(sample.stepProbe.offsetA),
        stepOffsetB: sample.stepProbe === null || sample.stepProbe.offsetB === null ? null : length(sample.stepProbe.offsetB),
      })),
    });
  }

  // ---- findings ---------------------------------------------------------------------------
  const findings = [];
  for (const group of aggregateBy(volumeHits, (hit) => `${hit.routeId}\u0000${hit.objectId}`)) {
    const hits = group[1];
    let worst = hits[0];
    for (const hit of hits) if (hit.penetrationDepth > worst.penetrationDepth) worst = hit;
    findings.push({
      codeType: 'ClearanceIntrusion',
      detailType: 'Volume',
      severityType: 'Error',
      routeId: worst.routeId,
      objectId: worst.objectId,
      hitCount: hits.length,
      penetrationDepth: length(worst.penetrationDepth),
      lateralReach: length(worst.lateralReach),
      verticalReach: length(worst.verticalReach),
      worstPoint: point(worst.point),
      worstArcLength: length(worst.arcLength),
      worstLateralOffset: length(worst.lateralOffset),
      arcStart: length(Math.min(...hits.map((hit) => hit.arcLength))),
      arcEnd: length(Math.max(...hits.map((hit) => hit.arcLength))),
    });
  }
  for (const group of aggregateBy(centerlineHits, (hit) => `${hit.routeId}\u0000${hit.objectId}`)) {
    const hits = group[1];
    let worst = hits[0];
    for (const hit of hits) if (hit.deficit > worst.deficit) worst = hit;
    findings.push({
      codeType: 'ClearanceIntrusion',
      detailType: 'Centerline',
      severityType: 'Error',
      routeId: worst.routeId,
      objectId: worst.objectId,
      hitCount: hits.length,
      headroom: length(worst.headroom),
      deficit: length(worst.deficit),
      worstPoint: point(worst.point),
      worstArcLength: length(worst.arcLength),
      worstLateralOffset: length(0),
      arcStart: length(Math.min(...hits.map((hit) => hit.arcLength))),
      arcEnd: length(Math.max(...hits.map((hit) => hit.arcLength))),
    });
  }
  for (const group of aggregateBy(supportGaps, (gap) => `${gap.routeId}\u0000${gap.detailType}`)) {
    const gaps = group[1];
    const worst = gaps.reduce((current, gap) => ((gap.drop ?? Infinity) > (current.drop ?? Infinity) ? gap : current), gaps[0]);
    findings.push({
      codeType: 'SupportGap',
      detailType: worst.detailType,
      severityType: 'Error',
      routeId: worst.routeId,
      objectId: worst.objectId,
      hitCount: gaps.length,
      maximumDrop: worst.drop === null ? null : length(worst.drop),
      worstArcLength: length(worst.arcLength),
      worstLateralOffset: length(worst.lateralOffset),
      arcStart: length(Math.min(...gaps.map((gap) => gap.arcLength))),
      arcEnd: length(Math.max(...gaps.map((gap) => gap.arcLength))),
    });
  }
  for (const defect of seamDefects) {
    findings.push({
      codeType: defect.codeType,
      detailType: defect.detailType,
      severityType: 'Error',
      interfaceId: defect.interfaceId,
      objectId: defect.objectIds.length > 0 ? defect.objectIds[0] : null,
      hitCount: defect.sampleCount,
      magnitude: length(defect.maximumMagnitude),
      worstPoint: point(defect.worstPoint),
      spanStart: length(defect.spanStart),
      spanEnd: length(defect.spanEnd),
    });
  }
  for (const object of classified.unclassified) {
    findings.push({
      codeType: 'UnclassifiedObject',
      detailType: 'Unclassified',
      severityType: 'Warning',
      objectId: object.objectId,
      hitCount: 1,
    });
  }
  for (const objectId of classified.missingClassificationTargets) {
    findings.push({
      codeType: 'ClassificationTargetMissing',
      detailType: 'DeclaredObjectAbsent',
      severityType: 'Warning',
      objectId,
      hitCount: 1,
    });
  }
  findings.sort((left, right) => {
    const leftKey = `${left.codeType}\u0000${left.detailType}\u0000${left.routeId ?? ''}\u0000${left.interfaceId ?? ''}\u0000${left.objectId ?? ''}`;
    const rightKey = `${right.codeType}\u0000${right.detailType}\u0000${right.routeId ?? ''}\u0000${right.interfaceId ?? ''}\u0000${right.objectId ?? ''}`;
    if (leftKey === rightKey) return 0;
    return leftKey < rightKey ? -1 : 1;
  });

  const totalSampleCount = routeReports.reduce((total, report) => total + report.sampleCount, 0);
  const slabCount = routeReports.reduce((total, report) => total + report.slabCount, 0);
  const lateralColumnCount = routeReports.reduce(
    (total, report) => total + report.lateralColumnCount * report.sampleCount,
    0,
  );
  const totalLength = routeReports.reduce((total, report) => total + report.totalLength.meters, 0);
  const coveredLength = routeReports.reduce((total, report) => total + report.coveredLength.meters, 0);
  const unclassifiedReport = classified.unclassified.map((object) => ({
    objectId: object.objectId,
    triangleCount: object.triangles.length,
    reasonType: 'UnclassifiedObject',
  }));
  const visualOnlyExcluded = classified.groups.VisualOnlyVolume.map((object) => ({
    objectId: object.objectId,
    triangleCount: object.triangles.length,
    reasonType: 'VisualOnlyExcluded',
  }));
  const passThroughExcluded = classified.groups.PassThroughTrigger.map((object) => ({
    objectId: object.objectId,
    triangleCount: object.triangles.length,
    reasonType: 'PassThroughTriggerExcluded',
  }));

  const errorFindings = findings.filter((finding) => finding.severityType === 'Error');
  const warningFindings = findings.filter((finding) => finding.severityType === 'Warning');
  const completeCoverage =
    unclassifiedReport.length === 0 &&
    uncoveredRegions.length === 0 &&
    classified.missingClassificationTargets.length === 0;
  const verdictType = errorFindings.length > 0 ? 'Fail' : completeCoverage ? 'Pass' : 'Indeterminate';

  const counts = {
    routeCount: routeReports.length,
    interfaceCount: seamReports.length,
    objectCount: objects.length,
    classifiedObjectCount: objects.length - classified.unclassified.length,
    sampleCount: totalSampleCount,
    slabCount,
    lateralColumnCount,
    interfaceSampleCount,
    rayCount,
    centerlineSampleCount: centerlineSamples.length,
    centerlineHits: centerlineHits.length,
    volumeIntrusionHits: volumeHits.length,
    supportGapHits: supportGaps.length,
    seamDefectHits: seamDefects.reduce((total, defect) => total + defect.sampleCount, 0),
    unclassifiedObjectCount: unclassifiedReport.length,
    visualOnlyExcludedCount: visualOnlyExcluded.length,
    passThroughExcludedCount: passThroughExcluded.length,
    findingCount: findings.length,
    errorFindingCount: errorFindings.length,
    warningFindingCount: warningFindings.length,
  };

  const coverageReport = {
    unitType: document.unit.lengthUnitType,
    completeCoverage,
    coveredRouteLength: length(coveredLength),
    declaredRouteLength: length(totalLength),
    densifiedRegions: routeReports.flatMap((report) =>
      report.densifiedRegions.map((region) => ({ routeId: report.routeId, ...region })),
    ),
    unclassifiedObjects: unclassifiedReport,
    visualOnlyExcluded,
    passThroughExcluded,
    missingClassificationTargets: classified.missingClassificationTargets,
    uncoveredRegions: uncoveredRegions
      .map((region) => ({
        reasonType: region.reasonType,
        routeId: region.routeId ?? null,
        interfaceId: region.interfaceId ?? null,
        objectId: region.objectId ?? null,
        arcStart: region.arcStart === undefined ? null : length(region.arcStart),
        arcEnd: region.arcEnd === undefined ? null : length(region.arcEnd),
        spanStart: region.spanStart === undefined ? null : length(region.spanStart),
        spanEnd: region.spanEnd === undefined ? null : length(region.spanEnd),
      })),
    scopeNotes: [
      'The walkable volume above the declared clearance height is not inspected.',
      'The walkable volume outside the declared route width is not inspected.',
      'A support surface deeper than the declared supportSearchDepth is reported as MissingSupport, not measured.',
      'VisualOnlyVolume and PassThroughTrigger objects are never treated as collision geometry; they are listed as excluded.',
      'Objects without triangles carry no collision geometry and are listed separately as non-geometric.',
    ],
  };

  return {
    inspectionVersion: INSPECTION_CORE_VERSION,
    inspectionId: document.inspectionId,
    statusType: 'Inspected',
    verdictType,
    unit: {
      unitSystem: document.unit.unitSystem,
      lengthUnitType: document.unit.lengthUnitType,
      scaleLength: document.unit.scaleLength,
      metersPerUnit: document.unit.metersPerUnit,
    },
    upAxis: document.upAxis,
    counts,
    routes: routeReports,
    centerlineSampling: {
      sampleCount: centerlineSamples.length,
      hitCount: centerlineHits.length,
      samples: centerlineSamples.map((sample) => ({
        routeId: sample.routeId,
        sampleIndex: sample.sampleIndex,
        arcLength: length(sample.arcLength),
        center: point(sample.center),
        support: {
          statusType: sample.support.statusType,
          lateralOffset: length(sample.support.lateralOffset),
          drop: sample.support.drop === null ? null : length(sample.support.drop),
          objectId: sample.support.objectId,
        },
        clearanceHit: sample.clearance === null ? null : {
          objectId: sample.clearance.objectId,
          headroom: length(sample.clearance.headroom),
          deficit: length(sample.clearance.deficit),
          point: point(sample.clearance.point),
        },
      })),
      hits: centerlineHits.map((hit) => ({
        routeId: hit.routeId,
        objectId: hit.objectId,
        sampleIndex: hit.sampleIndex,
        arcLength: length(hit.arcLength),
        lateralOffset: length(hit.lateralOffset),
        headroom: length(hit.headroom),
        deficit: length(hit.deficit),
        point: point(hit.point),
      })),
    },
    fullVolumeIntersection: {
      slabCount,
      hitCount: volumeHits.length,
      hits: volumeHits
        .slice()
        .sort((left, right) => {
          if (left.routeId !== right.routeId) return left.routeId < right.routeId ? -1 : 1;
          if (left.arcLength !== right.arcLength) return left.arcLength - right.arcLength;
          return left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0;
        })
        .map((hit) => ({
          routeId: hit.routeId,
          spanIndex: hit.spanIndex,
          objectId: hit.objectId,
          arcLength: length(hit.arcLength),
          lateralOffset: length(hit.lateralOffset),
          height: length(hit.height),
          penetrationDepth: length(hit.penetrationDepth),
          lateralReach: length(hit.lateralReach),
          verticalReach: length(hit.verticalReach),
          boundaryCrossed: hit.boundaryCrossed,
          point: point(hit.point),
        })),
    },
    supportCoverage: {
      sampleCount: lateralColumnCount,
      gapCount: supportGaps.length,
      gaps: supportGaps
        .slice()
        .sort((left, right) => {
          if (left.routeId !== right.routeId) return left.routeId < right.routeId ? -1 : 1;
          if (left.arcLength !== right.arcLength) return left.arcLength - right.arcLength;
          return left.lateralOffset - right.lateralOffset;
        })
        .map((gap) => ({
          routeId: gap.routeId,
          arcLength: length(gap.arcLength),
          lateralOffset: length(gap.lateralOffset),
          detailType: gap.detailType,
          drop: gap.drop === null ? null : length(gap.drop),
          objectId: gap.objectId,
        })),
    },
    seams: {
      interfaceCount: seamReports.length,
      sampleCount: interfaceSampleCount,
      defectCount: seamDefects.reduce((total, defect) => total + defect.sampleCount, 0),
      interfaces: seamReports,
    },
    classifications: {
      walkableSupport: classified.groups.WalkableSupport.map((object) => object.objectId).sort(),
      solidObstacle: classified.groups.SolidObstacle.map((object) => object.objectId).sort(),
      visualOnlyVolume: classified.groups.VisualOnlyVolume.map((object) => object.objectId).sort(),
      passThroughTrigger: classified.groups.PassThroughTrigger.map((object) => object.objectId).sort(),
      unclassified: classified.unclassified.map((object) => object.objectId).sort(),
    },
    affectedObjects: [...new Set(volumeHits.map((hit) => hit.objectId))].sort().map((objectId) => {
      const hits = volumeHits.filter((hit) => hit.objectId === objectId);
      let worst = hits[0];
      for (const hit of hits) if (hit.penetrationDepth > worst.penetrationDepth) worst = hit;
      return {
        objectId,
        hitCount: hits.length,
        maximumPenetrationDepth: length(worst.penetrationDepth),
        maximumLateralReach: length(worst.lateralReach),
        worstPoint: point(worst.point),
        firstArcLength: length(Math.min(...hits.map((hit) => hit.arcLength))),
        lastArcLength: length(Math.max(...hits.map((hit) => hit.arcLength))),
      };
    }),
    findings,
    coverageReport,
  };
}

/**
 * Offset of the nearest physical surface along the profile direction, measured from a point.
 *
 * The two probes start `probeDepth` away from the point and walk towards it, so a surface
 * that passes exactly through the point is measured as zero instead of being skipped as a
 * self hit. The nearer of the two surfaces wins.
 */
export function profileOffset(bvh, origin, profileDirection, probeDepth) {
  const fromAbove = rayCast(
    bvh,
    add(origin, scale(profileDirection, probeDepth)),
    negate(profileDirection),
    2 * probeDepth,
  );
  const fromBelow = rayCast(
    bvh,
    subtract(origin, scale(profileDirection, probeDepth)),
    profileDirection,
    2 * probeDepth,
  );
  const candidates = [];
  if (fromAbove !== null) candidates.push(probeDepth - fromAbove.distance);
  if (fromBelow !== null) candidates.push(fromBelow.distance - probeDepth);
  if (candidates.length === 0) return null;
  let best = candidates[0];
  for (const candidate of candidates) if (Math.abs(candidate) < Math.abs(best)) best = candidate;
  return best;
}
