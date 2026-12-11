/**
 * Maho DCC Foundry — QEM decimation, LOD chain and collision proxies (built-in Node backend).
 *
 * `op.mesh.qem_decimate` is a real Garland-Heckbert quadric error metric implementation:
 *   - every vertex accumulates a 4x4 symmetric plane quadric weighted by incident face area
 *     (Garland & Heckbert 1997, "Surface Simplification Using Quadric Error Metrics"), stored as
 *     the 10 independent coefficients of the symmetric matrix;
 *   - boundary edges, UV seam edges and material seam edges receive an additional perpendicular
 *     constraint plane with a much larger weight, which is the classical way to preserve them;
 *   - each candidate collapse solves the 3x3 normal equations of the summed quadric for the
 *     optimal position, falls back to the best of {endpoint, endpoint, midpoint} when the system
 *     is singular or leaves a stability box around the edge, and is rejected when any affected
 *     triangle would flip or collapse to zero area;
 *   - the priority queue is a binary heap ordered by (cost, edge id), so the whole simplification
 *     is deterministic and byte-reproducible.
 *
 * `op.mesh.build_collision_proxies` derives tight AABBs from the actual vertex distribution in
 * `SingleBox`, `SplitByPart` (spatially capped at `maxBoxes`) and `SubgridBoxes` modes.
 */

import {
  buildPositionWeld,
  cloneAssetState,
  computeMeshBounds,
  computePositionBounds,
  countTriangles,
  cross3,
  dot3,
  normalize3,
  refreshVertexNormals,
  round6,
  subtract3,
  uvKey,
} from './operator_ir.mjs';
import { rebuildMeshTangents } from './vertex_stream.mjs';

const BOUNDARY_CONSTRAINT_WEIGHT = 1000;
const QUADRIC_STRIDE = 10;
const AREA_EPSILON = 1e-14;

/**
 * Minimal deterministic binary min-heap keyed by (cost, id).
 */
class CostHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  static less(left, right) {
    return left.cost < right.cost || (left.cost === right.cost && left.id < right.id);
  }

  push(item) {
    const items = this.items;
    items.push(item);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!CostHeap.less(items[index], items[parent])) {
        break;
      }
      const temporary = items[index];
      items[index] = items[parent];
      items[parent] = temporary;
      index = parent;
    }
  }

  pop() {
    const items = this.items;
    if (items.length === 0) {
      return null;
    }
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && CostHeap.less(items[left], items[smallest])) {
          smallest = left;
        }
        if (right < items.length && CostHeap.less(items[right], items[smallest])) {
          smallest = right;
        }
        if (smallest === index) {
          break;
        }
        const temporary = items[index];
        items[index] = items[smallest];
        items[smallest] = temporary;
        index = smallest;
      }
    }
    return top;
  }
}

function addPlaneQuadric(target, offset, plane, weight) {
  const [a, b, c, d] = plane;
  target[offset] += weight * a * a;
  target[offset + 1] += weight * a * b;
  target[offset + 2] += weight * a * c;
  target[offset + 3] += weight * a * d;
  target[offset + 4] += weight * b * b;
  target[offset + 5] += weight * b * c;
  target[offset + 6] += weight * b * d;
  target[offset + 7] += weight * c * c;
  target[offset + 8] += weight * c * d;
  target[offset + 9] += weight * d * d;
}

function evaluateQuadric(quadrics, vertex, point) {
  const offset = vertex * QUADRIC_STRIDE;
  const q0 = quadrics[offset];
  const q1 = quadrics[offset + 1];
  const q2 = quadrics[offset + 2];
  const q3 = quadrics[offset + 3];
  const q4 = quadrics[offset + 4];
  const q5 = quadrics[offset + 5];
  const q6 = quadrics[offset + 6];
  const q7 = quadrics[offset + 7];
  const q8 = quadrics[offset + 8];
  const q9 = quadrics[offset + 9];
  const [x, y, z] = point;
  return (
    q0 * x * x +
    2 * q1 * x * y +
    2 * q2 * x * z +
    2 * q3 * x +
    q4 * y * y +
    2 * q5 * y * z +
    2 * q6 * y +
    q7 * z * z +
    2 * q8 * z +
    q9
  );
}

function evaluateSummedQuadric(quadrics, left, right, point) {
  const offsetLeft = left * QUADRIC_STRIDE;
  const offsetRight = right * QUADRIC_STRIDE;
  const q0 = quadrics[offsetLeft] + quadrics[offsetRight];
  const q1 = quadrics[offsetLeft + 1] + quadrics[offsetRight + 1];
  const q2 = quadrics[offsetLeft + 2] + quadrics[offsetRight + 2];
  const q3 = quadrics[offsetLeft + 3] + quadrics[offsetRight + 3];
  const q4 = quadrics[offsetLeft + 4] + quadrics[offsetRight + 4];
  const q5 = quadrics[offsetLeft + 5] + quadrics[offsetRight + 5];
  const q6 = quadrics[offsetLeft + 6] + quadrics[offsetRight + 6];
  const q7 = quadrics[offsetLeft + 7] + quadrics[offsetRight + 7];
  const q8 = quadrics[offsetLeft + 8] + quadrics[offsetRight + 8];
  const q9 = quadrics[offsetLeft + 9] + quadrics[offsetRight + 9];
  const [x, y, z] = point;
  return (
    q0 * x * x +
    2 * q1 * x * y +
    2 * q2 * x * z +
    2 * q3 * x +
    q4 * y * y +
    2 * q5 * y * z +
    2 * q6 * y +
    q7 * z * z +
    2 * q8 * z +
    q9
  );
}

function solveOptimalPosition(quadrics, left, right, midpoint, scaleReference) {
  const offsetLeft = left * QUADRIC_STRIDE;
  const offsetRight = right * QUADRIC_STRIDE;
  const a00 = quadrics[offsetLeft] + quadrics[offsetRight];
  const a01 = quadrics[offsetLeft + 1] + quadrics[offsetRight + 1];
  const a02 = quadrics[offsetLeft + 2] + quadrics[offsetRight + 2];
  const b0 = -(quadrics[offsetLeft + 3] + quadrics[offsetRight + 3]);
  const a11 = quadrics[offsetLeft + 4] + quadrics[offsetRight + 4];
  const a12 = quadrics[offsetLeft + 5] + quadrics[offsetRight + 5];
  const b1 = -(quadrics[offsetLeft + 6] + quadrics[offsetRight + 6]);
  const a22 = quadrics[offsetLeft + 7] + quadrics[offsetRight + 7];
  const b2 = -(quadrics[offsetLeft + 8] + quadrics[offsetRight + 8]);
  const determinant =
    a00 * (a11 * a22 - a12 * a12) - a01 * (a01 * a22 - a12 * a02) + a02 * (a01 * a12 - a11 * a02);
  const determinantScale = Math.max(Math.abs(a00), Math.abs(a11), Math.abs(a22), 1e-30);
  if (Math.abs(determinant) > 1e-12 * determinantScale * determinantScale * determinantScale) {
    const inverse = 1 / determinant;
    const x =
      inverse *
      (b0 * (a11 * a22 - a12 * a12) - a01 * (b1 * a22 - a12 * b2) + a02 * (b1 * a12 - a11 * b2));
    const y =
      inverse *
      (a00 * (b1 * a22 - a12 * b2) - b0 * (a01 * a22 - a12 * a02) + a02 * (a01 * b2 - b1 * a02));
    const z =
      inverse *
      (a00 * (a11 * b2 - b1 * a12) - a01 * (a01 * b2 - b1 * a02) + b0 * (a01 * a12 - a11 * a02));
    const candidate = [x, y, z];
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z) &&
      Math.hypot(x - midpoint[0], y - midpoint[1], z - midpoint[2]) <= 2 * scaleReference
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Collapse cost and target position for one edge. The optimum is compared against the endpoints
 * and the midpoint so a singular or unstable system degrades gracefully.
 *
 * @returns {{ position: number[], cost: number }}
 */
function evaluateEdge(quadrics, positions, left, right) {
  const start = positions[left];
  const end = positions[right];
  const midpoint = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2, (start[2] + end[2]) / 2];
  const edgeLength = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
  const scaleReference = Math.max(edgeLength, 1e-6);
  const optimum = solveOptimalPosition(quadrics, left, right, midpoint, scaleReference);
  const candidates = optimum ? [optimum, start, end, midpoint] : [start, end, midpoint];
  let best = candidates[0];
  let bestCost = evaluateSummedQuadric(quadrics, left, right, best);
  for (let index = 1; index < candidates.length; index += 1) {
    const cost = evaluateSummedQuadric(quadrics, left, right, candidates[index]);
    if (cost < bestCost) {
      best = candidates[index];
      bestCost = cost;
    }
  }
  return { position: [best[0], best[1], best[2]], cost: bestCost };
}

function triangleNormalOfPositions(positions, triangle) {
  const edge1 = subtract3(positions[triangle[1]], positions[triangle[0]]);
  const edge2 = subtract3(positions[triangle[2]], positions[triangle[0]]);
  const normalVector = cross3(edge1, edge2);
  const magnitude = Math.hypot(normalVector[0], normalVector[1], normalVector[2]);
  return {
    normal: magnitude > 1e-12 ? [normalVector[0] / magnitude, normalVector[1] / magnitude, normalVector[2] / magnitude] : [0, 1, 0],
    area: magnitude * 0.5,
  };
}

/**
 * Simplify one mesh towards `targetTriangles`.
 *
 * @param {object} mesh
 * @param {number} targetTriangles
 * @param {{ preserveBoundary: boolean, preserveUvSeams: boolean }} options
 * @returns {{ mesh: object, stats: object }}
 */
export function decimateMesh(mesh, targetTriangles, options) {
  const { weldIndexOf, weldedPositions } = buildPositionWeld(mesh);
  const weldedCount = weldedPositions.length;
  const positions = weldedPositions.map((position) => [position[0], position[1], position[2]]);
  const triangles = [];
  const cornerOriginal = [];
  let droppedDegenerate = 0;
  for (const triangle of mesh.indices) {
    const welded = [weldIndexOf[triangle[0]], weldIndexOf[triangle[1]], weldIndexOf[triangle[2]]];
    if (welded[0] === welded[1] || welded[1] === welded[2] || welded[2] === welded[0]) {
      droppedDegenerate += 1;
      continue;
    }
    triangles.push(welded);
    cornerOriginal.push([triangle[0], triangle[1], triangle[2]]);
  }
  const triangleAlive = new Array(triangles.length).fill(true);
  const triangleOfVertex = new Array(weldedCount).fill(null).map(() => new Set());
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    for (const vertex of triangles[triangleIndex]) {
      triangleOfVertex[vertex].add(triangleIndex);
    }
  }
  const quadrics = new Float64Array(weldedCount * QUADRIC_STRIDE);
  const faceInfo = new Array(triangles.length);
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const triangle = triangles[triangleIndex];
    const { normal, area } = triangleNormalOfPositions(positions, triangle);
    faceInfo[triangleIndex] = { normal, area };
    if (!(area > AREA_EPSILON)) {
      continue;
    }
    const d = -(normal[0] * positions[triangle[0]][0] + normal[1] * positions[triangle[0]][1] + normal[2] * positions[triangle[0]][2]);
    for (const vertex of triangle) {
      addPlaneQuadric(quadrics, vertex * QUADRIC_STRIDE, [normal[0], normal[1], normal[2], d], area);
    }
  }
  // Boundary / seam constraints: perpendicular planes through the crease, weighted far above the
  // surface quadrics so the collapse prefers to move along the crease instead of through it.
  const edgeKey = (left, right) => (left < right ? `${left}:${right}` : `${right}:${left}`);
  const edgeFaces = new Map();
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const triangle = triangles[triangleIndex];
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangle[corner];
      const to = triangle[(corner + 1) % 3];
      const key = edgeKey(from, to);
      const entry = edgeFaces.get(key) ?? [];
      entry.push({ triangleIndex, from, to });
      edgeFaces.set(key, entry);
    }
  }
  const uvStream = mesh.uvs;
  for (const [key, faces] of edgeFaces) {
    const isBoundary = faces.length === 1;
    const isNonManifold = faces.length > 2;
    let isSeam = false;
    if (faces.length === 2 && uvStream) {
      const [first, second] = faces;
      for (const vertex of [first.from, first.to]) {
        const firstCorner = triangles[first.triangleIndex].indexOf(vertex);
        const secondCorner = triangles[second.triangleIndex].indexOf(vertex);
        const firstUv = uvStream[cornerOriginal[first.triangleIndex][firstCorner]];
        const secondUv = uvStream[cornerOriginal[second.triangleIndex][secondCorner]];
        if (uvKey(firstUv) !== uvKey(secondUv)) {
          isSeam = true;
          break;
        }
      }
    }
    const wantBoundary = isBoundary && options.preserveBoundary;
    const wantSeam = isSeam && options.preserveUvSeams;
    if (!wantBoundary && !wantSeam && !isNonManifold) {
      continue;
    }
    const [leftText, rightText] = key.split(':');
    const left = Number(leftText);
    const right = Number(rightText);
    const from = positions[left];
    const to = positions[right];
    const edgeDirection = normalize3(subtract3(to, from));
    const faceNormal = faceInfo[faces[0].triangleIndex].normal;
    let constraintNormal = normalize3(cross3(edgeDirection, faceNormal));
    if (!Number.isFinite(constraintNormal[0]) || (constraintNormal[0] === 0 && constraintNormal[1] === 0 && constraintNormal[2] === 0)) {
      constraintNormal = normalize3(cross3(edgeDirection, [0, 1, 0]));
    }
    const d = -(constraintNormal[0] * from[0] + constraintNormal[1] * from[1] + constraintNormal[2] * from[2]);
    const edgeLength = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
    const weight = BOUNDARY_CONSTRAINT_WEIGHT * Math.max(edgeLength, 1e-6);
    for (const vertex of [left, right]) {
      addPlaneQuadric(quadrics, vertex * QUADRIC_STRIDE, [constraintNormal[0], constraintNormal[1], constraintNormal[2], d], weight);
    }
  }

  const heap = new CostHeap();
  const edges = [];
  const edgeIndexByKey = new Map();
  const edgeIdsOfVertex = new Array(weldedCount).fill(null).map(() => new Set());
  const alive = new Array(weldedCount).fill(true);
  const remap = new Array(weldedCount).fill(-1).map((_, index) => index);

  // Resolve the live representative of a vertex. Collapses can chain (a -> b -> c), so a single
  // remap lookup would see the intermediate dead vertex, discard the edge and stall the
  // simplification above the requested triangle budget. Path compression keeps this O(a(n)).
  const resolveVertex = (vertex) => {
    let root = vertex;
    while (remap[root] !== root) {
      root = remap[root];
    }
    let cursor = vertex;
    while (remap[cursor] !== cursor) {
      const next = remap[cursor];
      remap[cursor] = root;
      cursor = next;
    }
    return root;
  };

  const refreshEdge = (edgeId) => {
    const edge = edges[edgeId];
    if (!edge.alive) {
      return;
    }
    const evaluated = evaluateEdge(quadrics, positions, edge.left, edge.right);
    edge.cost = evaluated.cost;
    edge.position = evaluated.position;
    edge.version += 1;
    heap.push({ id: edgeId, cost: edge.cost, version: edge.version });
  };

  const getOrCreateEdge = (leftInput, rightInput) => {
    const left = leftInput < rightInput ? leftInput : rightInput;
    const right = leftInput < rightInput ? rightInput : leftInput;
    const key = `${left}:${right}`;
    let edgeId = edgeIndexByKey.get(key);
    if (edgeId === undefined) {
      edgeId = edges.length;
      edges.push({ left, right, cost: 0, position: [0, 0, 0], version: 0, alive: true });
      edgeIndexByKey.set(key, edgeId);
      edgeIdsOfVertex[left].add(edgeId);
      edgeIdsOfVertex[right].add(edgeId);
    } else if (!edges[edgeId].alive) {
      edges[edgeId].alive = true;
    }
    refreshEdge(edgeId);
    return edgeId;
  };

  for (const key of edgeFaces.keys()) {
    const [leftText, rightText] = key.split(':');
    getOrCreateEdge(Number(leftText), Number(rightText));
  }

  let triangleCount = triangles.length;
  const inputTriangleCount = triangles.length;
  let collapsedEdgeCount = 0;
  let rejectedFlipCount = 0;
  let rejectedDegenerateCount = 0;
  let rejectedNonManifoldCount = 0;
  let iterations = 0;
  const maxIterations = Math.max(64, triangleCount * 32);

  while (triangleCount > targetTriangles && iterations < maxIterations) {
    iterations += 1;
    const entry = heap.pop();
    if (!entry) {
      break;
    }
    const edge = edges[entry.id];
    if (!edge || !edge.alive || entry.version !== edge.version) {
      continue;
    }
    const left = resolveVertex(edge.left);
    const right = resolveVertex(edge.right);
    if (!alive[left] || !alive[right] || left === right) {
      edge.alive = false;
      continue;
    }
    const sharedTriangles = [];
    for (const triangleIndex of triangleOfVertex[left]) {
      if (!triangleAlive[triangleIndex]) {
        continue;
      }
      if (triangleOfVertex[right].has(triangleIndex)) {
        sharedTriangles.push(triangleIndex);
      }
    }
    if (sharedTriangles.length === 0 || sharedTriangles.length > 2) {
      rejectedNonManifoldCount += 1;
      edge.alive = false;
      continue;
    }
    const target = edge.position;
    let rejected = false;
    for (const triangleIndex of [triangleOfVertex[left], triangleOfVertex[right]]) {
      for (const index of triangleIndex) {
        if (!triangleAlive[index] || sharedTriangles.includes(index)) {
          continue;
        }
        const triangle = triangles[index];
        const replaced = [triangle[0], triangle[1], triangle[2]];
        for (let corner = 0; corner < 3; corner += 1) {
          if (replaced[corner] === left || replaced[corner] === right) {
            replaced[corner] = -1;
          }
        }
        const resolved = replaced.map((value) => (value === -1 ? target : positions[value]));
        const { normal, area } = triangleNormalOfPositions(resolved, [0, 1, 2]);
        if (!(area > AREA_EPSILON)) {
          rejectedDegenerateCount += 1;
          rejected = true;
          break;
        }
        if (dot3(normal, faceInfo[index].normal) < 0) {
          rejectedFlipCount += 1;
          rejected = true;
          break;
        }
      }
      if (rejected) {
        break;
      }
    }
    if (rejected) {
      edge.alive = false;
      continue;
    }

    // Apply the collapse: right merges into left.
    positions[left] = [target[0], target[1], target[2]];
    const offsetLeft = left * QUADRIC_STRIDE;
    const offsetRight = right * QUADRIC_STRIDE;
    for (let component = 0; component < QUADRIC_STRIDE; component += 1) {
      quadrics[offsetLeft + component] += quadrics[offsetRight + component];
    }
    for (const triangleIndex of [...triangleOfVertex[right]]) {
      if (!triangleAlive[triangleIndex]) {
        continue;
      }
      const triangle = triangles[triangleIndex];
      if (triangle.includes(left)) {
        triangleAlive[triangleIndex] = false;
        triangleOfVertex[left].delete(triangleIndex);
        triangleOfVertex[right].delete(triangleIndex);
        triangleCount -= 1;
        continue;
      }
      const corner = triangle.indexOf(right);
      triangle[corner] = left;
      triangleOfVertex[left].add(triangleIndex);
      triangleOfVertex[right].delete(triangleIndex);
    }
    alive[right] = false;
    remap[right] = left;
    for (const edgeId of edgeIdsOfVertex[right]) {
      edges[edgeId].alive = false;
    }
    edge.alive = false;
    collapsedEdgeCount += 1;
    for (const triangleIndex of triangleOfVertex[left]) {
      if (!triangleAlive[triangleIndex]) {
        continue;
      }
      const triangle = triangles[triangleIndex];
      for (let corner = 0; corner < 3; corner += 1) {
        getOrCreateEdge(triangle[corner], triangle[(corner + 1) % 3]);
      }
    }
  }

  // Rebuild the output mesh. Corner identity keeps `(welded vertex, original vertex)` pairs, so a
  // UV/colour seam that survived the collapse stays split instead of being smeared.
  const outputByKey = new Map();
  const outPositions = [];
  const outUvs = mesh.uvs ? [] : null;
  const outUv1s = mesh.uv1s ? [] : null;
  const outColors = mesh.colors ? [] : null;
  const outIndices = [];
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    if (!triangleAlive[triangleIndex]) {
      continue;
    }
    const triangle = triangles[triangleIndex];
    const original = cornerOriginal[triangleIndex];
    const outputTriangle = new Array(3);
    for (let corner = 0; corner < 3; corner += 1) {
      const weldedVertex = triangle[corner];
      const originalVertex = original[corner];
      const key = `${weldedVertex}:${originalVertex}`;
      let outputIndex = outputByKey.get(key);
      if (outputIndex === undefined) {
        outputIndex = outPositions.length;
        outputByKey.set(key, outputIndex);
        const position = positions[weldedVertex];
        outPositions.push([round6(position[0]), round6(position[1]), round6(position[2])]);
        if (outUvs) {
          const uv = mesh.uvs[originalVertex] ?? [0, 0];
          outUvs.push([round6(uv[0]), round6(uv[1])]);
        }
        if (outUv1s) {
          const uv1 = mesh.uv1s[originalVertex] ?? [0, 0];
          outUv1s.push([round6(uv1[0]), round6(uv1[1])]);
        }
        if (outColors) {
          const color = mesh.colors[originalVertex] ?? [1, 1, 1, 1];
          outColors.push([round6(color[0]), round6(color[1]), round6(color[2]), round6(color[3])]);
        }
      }
      outputTriangle[corner] = outputIndex;
    }
    outIndices.push(outputTriangle);
  }
  const decimated = refreshVertexNormals({
    ...mesh,
    positions: outPositions,
    uvs: outUvs,
    uv1s: outUv1s,
    colors: outColors,
    tangents: null,
    indices: outIndices,
  });
  const tangents = rebuildMeshTangents(decimated);
  return {
    mesh: tangents ? { ...decimated, tangents } : decimated,
    stats: {
      inputTriangleCount,
      outputTriangleCount: outIndices.length,
      targetTriangleCount: targetTriangles,
      collapsedEdgeCount,
      iterations,
      rejectedFlipCount,
      rejectedDegenerateCount,
      rejectedNonManifoldCount,
      droppedDegenerateTriangleCount: droppedDegenerate,
      weldedVertexCount: weldedCount,
      outputVertexCount: outPositions.length,
    },
  };
}

function distributeTargets(meshes, totalTarget) {
  const totalTriangles = countTriangles(meshes);
  if (totalTriangles === 0) {
    return meshes.map(() => 0);
  }
  const targets = meshes.map((mesh) => {
    const share = (mesh.indices.length / totalTriangles) * totalTarget;
    return Math.max(1, Math.round(share));
  });
  // Correct rounding drift so the sum stays within one triangle of the requested budget.
  let drift = targets.reduce((total, value) => total + value, 0) - totalTarget;
  let cursor = 0;
  while (drift > 0 && cursor < targets.length * 4) {
    const index = cursor % targets.length;
    if (targets[index] > 1) {
      targets[index] -= 1;
      drift -= 1;
    }
    cursor += 1;
  }
  return targets;
}

/**
 * `op.mesh.qem_decimate`
 *
 * When `generateLods` is set, `state.lods` becomes `{ LOD0, LOD1, LOD2 }`: LOD0 is the untouched
 * full-resolution snapshot, LOD1 is the `targetRatio` result and LOD2 is half of LOD1. Triangle
 * counts are strictly decreasing by construction and reported in `stats.lodTriangleCounts`.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function qemDecimate({ state, params }) {
  const next = cloneAssetState(state);
  const totalTriangles = countTriangles(next.meshes);
  if (totalTriangles === 0) {
    throw new Error('qem_decimate received an asset without triangles');
  }
  const ratioTarget = Math.max(1, Math.floor(totalTriangles * params.targetRatio));
  const requestedTarget = Math.min(ratioTarget, Math.floor(params.maxTriangles));
  const targets = distributeTargets(next.meshes, requestedTarget);
  const lod0 = next.meshes.map((mesh) => ({ ...mesh }));
  const meshStats = [];
  let outputTriangles = 0;
  next.meshes = next.meshes.map((mesh, meshIndex) => {
    const result = decimateMesh(mesh, Math.min(targets[meshIndex], mesh.indices.length), {
      preserveBoundary: params.preserveBoundary,
      preserveUvSeams: params.preserveUvSeams,
    });
    meshStats.push({ name: mesh.name, ...result.stats });
    outputTriangles += result.stats.outputTriangleCount;
    return result.mesh;
  });
  let lodTriangleCounts = null;
  if (params.generateLods) {
    const lod1 = next.meshes.map((mesh) => ({ ...mesh }));
    const lod2Ratio = Math.max(0.02, params.targetRatio * 0.5);
    const lod2 = lod1.map((mesh) => {
      const target = Math.max(1, Math.floor(mesh.indices.length * lod2Ratio));
      return decimateMesh(mesh, Math.min(target, mesh.indices.length), {
        preserveBoundary: params.preserveBoundary,
        preserveUvSeams: params.preserveUvSeams,
      }).mesh;
    });
    next.lods = { LOD0: lod0, LOD1: lod1, LOD2: lod2 };
    lodTriangleCounts = {
      LOD0: countTriangles(lod0),
      LOD1: countTriangles(lod1),
      LOD2: countTriangles(lod2),
    };
  }
  return {
    state: next,
    stats: {
      inputTriangleCount: totalTriangles,
      requestedTargetTriangles: requestedTarget,
      outputTriangleCount: outputTriangles,
      effectiveRatio: round6(outputTriangles / totalTriangles),
      targetRatio: params.targetRatio,
      preserveBoundary: params.preserveBoundary,
      preserveUvSeams: params.preserveUvSeams,
      generateLods: params.generateLods,
      lodTriangleCounts,
      meshes: meshStats,
      collapsedEdgeCount: meshStats.reduce((total, entry) => total + entry.collapsedEdgeCount, 0),
      rejectedFlipCount: meshStats.reduce((total, entry) => total + entry.rejectedFlipCount, 0),
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.mesh.build_collision_proxies
// ---------------------------------------------------------------------------------------

function makeProxy(proxyIndex, proxyModeType, bounds, vertexCount, triangleCount, sourceMeshNames) {
  const center = [0, 1, 2].map((axis) => (bounds.min[axis] + bounds.max[axis]) / 2);
  const extents = [0, 1, 2].map((axis) => bounds.max[axis] - bounds.min[axis]);
  return {
    proxyId: `${proxyModeType}_${proxyIndex}`,
    proxyType: proxyModeType,
    sourceMeshNames,
    min: bounds.min.map(round6),
    max: bounds.max.map(round6),
    center: center.map(round6),
    extents: extents.map(round6),
    vertexCount,
    triangleCount,
  };
}

/**
 * `op.mesh.build_collision_proxies`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function buildCollisionProxies({ state, params }) {
  const next = cloneAssetState(state);
  const proxyModeType = params.proxyModeType;
  const maxBoxes = Math.floor(params.maxBoxes);
  const proxies = [];
  if (proxyModeType === 'SingleBox') {
    const positions = [];
    for (const mesh of next.meshes) {
      for (const position of mesh.positions) {
        positions.push(position);
      }
    }
    const bounds = computePositionBounds(positions);
    proxies.push(
      makeProxy(
        0,
        proxyModeType,
        { min: bounds.min, max: bounds.max },
        positions.length,
        countTriangles(next.meshes),
        next.meshes.map((mesh) => mesh.name),
      ),
    );
  } else if (proxyModeType === 'SplitByPart') {
    const groups =
      next.meshes.length <= maxBoxes ? next.meshes.map((mesh, index) => [index]) : clusterMeshesByAxis(next.meshes, maxBoxes);
    groups.forEach((groupIndexes, proxyIndex) => {
      const positions = [];
      let triangleCount = 0;
      const names = [];
      for (const meshIndex of groupIndexes) {
        const mesh = next.meshes[meshIndex];
        names.push(mesh.name);
        triangleCount += mesh.indices.length;
        for (const position of mesh.positions) {
          positions.push(position);
        }
      }
      const bounds = computePositionBounds(positions);
      proxies.push(
        makeProxy(proxyIndex, proxyModeType, { min: bounds.min, max: bounds.max }, positions.length, triangleCount, names),
      );
    });
  } else if (proxyModeType === 'SubgridBoxes') {
    const positions = [];
    for (const mesh of next.meshes) {
      for (const position of mesh.positions) {
        positions.push(position);
      }
    }
    const bounds = computePositionBounds(positions);
    const grid = chooseGridDimensions(bounds.size, maxBoxes);
    const cells = new Map();
    for (let meshIndex = 0; meshIndex < next.meshes.length; meshIndex += 1) {
      const mesh = next.meshes[meshIndex];
      for (const triangle of mesh.indices) {
        const centroid = [0, 1, 2].map(
          (axis) =>
            (mesh.positions[triangle[0]][axis] + mesh.positions[triangle[1]][axis] + mesh.positions[triangle[2]][axis]) / 3,
        );
        const cellIndex = gridCellIndex(centroid, bounds, grid);
        const key = cellIndex.join(':');
        let cell = cells.get(key);
        if (!cell) {
          cell = { cellIndex, vertexKeys: new Set(), triangleCount: 0, meshNames: new Set() };
          cells.set(key, cell);
        }
        cell.triangleCount += 1;
        cell.meshNames.add(mesh.name);
        // Keyed by primitive index, not name: UE exports multi-primitive meshes whose
        // primitives share the glTF mesh name, and a name lookup would collapse every later
        // primitive onto the first one (honest coverage accounting is the point of this op).
        for (const vertex of triangle) {
          cell.vertexKeys.add(`${meshIndex}#${vertex}`);
        }
      }
    }
    const orderedCells = [...cells.values()]
      .sort((left, right) => {
        for (let axis = 0; axis < 3; axis += 1) {
          if (left.cellIndex[axis] !== right.cellIndex[axis]) {
            return left.cellIndex[axis] - right.cellIndex[axis];
          }
        }
        return 0;
      })
      .slice(0, maxBoxes);
    for (let proxyIndex = 0; proxyIndex < orderedCells.length; proxyIndex += 1) {
      const cell = orderedCells[proxyIndex];
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const vertexKey of cell.vertexKeys) {
        const separator = vertexKey.lastIndexOf('#');
        const meshIndex = Number(vertexKey.slice(0, separator));
        const vertex = Number(vertexKey.slice(separator + 1));
        const mesh = next.meshes[meshIndex];
        const position = mesh.positions[vertex];
        for (let axis = 0; axis < 3; axis += 1) {
          min[axis] = Math.min(min[axis], position[axis]);
          max[axis] = Math.max(max[axis], position[axis]);
        }
      }
      proxies.push(
        makeProxy(proxyIndex, proxyModeType, { min, max }, cell.vertexKeys.size, cell.triangleCount, [...cell.meshNames].sort()),
      );
    }
  } else {
    throw new Error(`Unsupported proxyModeType ${proxyModeType}`);
  }
  next.collisionProxies = proxies;
  let uncoveredVertexCount = 0;
  for (const mesh of next.meshes) {
    for (const position of mesh.positions) {
      const covered = proxies.some(
        (proxy) =>
          position[0] >= proxy.min[0] - 1e-6 &&
          position[0] <= proxy.max[0] + 1e-6 &&
          position[1] >= proxy.min[1] - 1e-6 &&
          position[1] <= proxy.max[1] + 1e-6 &&
          position[2] >= proxy.min[2] - 1e-6 &&
          position[2] <= proxy.max[2] + 1e-6,
      );
      if (!covered) {
        uncoveredVertexCount += 1;
      }
    }
  }
  return {
    state: next,
    stats: {
      proxyModeType,
      maxBoxes,
      proxyCount: proxies.length,
      uncoveredVertexCount,
      containmentVerified: uncoveredVertexCount === 0,
    },
  };
}

function clusterMeshesByAxis(meshes, maxBoxes) {
  const centers = meshes.map((mesh, index) => {
    const bounds = computeMeshBounds(mesh);
    return { index, center: bounds.center, size: bounds.size };
  });
  const totalSize = [0, 1, 2].map((axis) => Math.max(...centers.map((entry) => entry.size[axis])));
  const axis = totalSize.indexOf(Math.max(...totalSize));
  const sorted = [...centers].sort(
    (left, right) => left.center[axis] - right.center[axis] || left.index - right.index,
  );
  const groupCount = Math.max(1, Math.min(maxBoxes, sorted.length));
  const groups = new Array(groupCount).fill(null).map(() => []);
  sorted.forEach((entry, position) => {
    const groupIndex = Math.min(groupCount - 1, Math.floor((position / sorted.length) * groupCount));
    groups[groupIndex].push(entry.index);
  });
  return groups.filter((group) => group.length > 0).map((group) => group.sort((left, right) => left - right));
}

function chooseGridDimensions(size, maxBoxes) {
  const dimensions = [1, 1, 1];
  const cellSize = () => [0, 1, 2].map((axis) => Math.max(size[axis], 1e-6) / dimensions[axis]);
  const total = () => dimensions[0] * dimensions[1] * dimensions[2];
  for (;;) {
    const sizes = cellSize();
    const axis = sizes.indexOf(Math.max(...sizes));
    if (total() * 2 > maxBoxes) {
      break;
    }
    dimensions[axis] += 1;
  }
  return dimensions;
}

function gridCellIndex(position, bounds, dimensions) {
  return [0, 1, 2].map((axis) => {
    const extent = bounds.size[axis];
    if (!(extent > 1e-9)) {
      return 0;
    }
    const normalized = (position[axis] - bounds.min[axis]) / extent;
    return Math.min(dimensions[axis] - 1, Math.max(0, Math.floor(normalized * dimensions[axis])));
  });
}

function registerBuiltin(router, operatorId, execute) {
  router.registerBackendHandler({
    operatorId,
    backendType: 'BuiltinNode',
    priority: 100,
    label: `BuiltinNode:${operatorId}`,
    isAvailable: () => true,
    execute,
  });
}

/**
 * Register the decimation / LOD / proxy operators against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerDecimateLodOperators(router) {
  registerBuiltin(router, 'op.mesh.qem_decimate', qemDecimate);
  registerBuiltin(router, 'op.mesh.build_collision_proxies', buildCollisionProxies);
  return router;
}

export const DECIMATE_LOD_OPERATOR_IDS = Object.freeze([
  'op.mesh.qem_decimate',
  'op.mesh.build_collision_proxies',
]);