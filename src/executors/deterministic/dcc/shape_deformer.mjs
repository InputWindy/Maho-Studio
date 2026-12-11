/**
 * Maho DCC Foundry — shape / topology operators (built-in zero-dependency Node backend).
 *
 * Registers four Shape & Vertex atomic operators:
 *   - `op.shape.stretch_9slice`   only the middle segment moves; both frame ends keep their
 *                                 absolute physical width (door frames and box borders stay rigid)
 *   - `op.shape.ffd_deform`       Taper / Bend / Twist / 3x3x3 quadratic Bernstein lattice
 *   - `op.shape.bevel_hard_edges` real chamfer band: hard edges are split into per-normal-island
 *                                 vertex copies, inset in-plane, bridged with a quad band and
 *                                 closed with corner fans, so the result stays a valid manifold
 *   - `op.mesh.split_or_merge`    split by material slot / by shared-position connectivity, or
 *                                 merge every primitive into one attribute-aligned stream
 *
 * All deformation is expressed in world metres derived from the asset's own bounds, never from
 * a scene-specific constant, and every operator keeps the post-geometry invariant gate green.
 */

import {
  clamp,
  clamp01,
  cloneAssetState,
  computeAssetBounds,
  cross3,
  dot3,
  normalize3,
  refreshVertexNormals,
  round6,
  subtract3,
} from './operator_ir.mjs';
import { rebuildMeshTangents } from './vertex_stream.mjs';

function axisIndex(axisType) {
  const index = 'XYZ'.indexOf(axisType);
  if (index < 0) {
    throw new Error(`Unsupported axisType ${axisType}`);
  }
  return index;
}

// ---------------------------------------------------------------------------------------
// op.shape.stretch_9slice
// ---------------------------------------------------------------------------------------

/**
 * Nine-slice stretch along one axis. The `[min + margin, max - margin]` middle band is scaled
 * so the total extent becomes `targetExtentMeters`; both border bands translate rigidly and
 * keep their physical width. Piecewise-affine, therefore no NaN, no self-intersection and an
 * exact final extent.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function stretch9Slice({ state, params }) {
  const index = axisIndex(params.axisType);
  const next = cloneAssetState(state);
  const bounds = computeAssetBounds(next);
  const currentExtent = bounds.size[index];
  const marginMeters = params.marginRatio * currentExtent;
  const middleOld = currentExtent - 2 * marginMeters;
  const middleNew = params.targetExtentMeters - 2 * marginMeters;
  if (!(middleOld > 1e-6)) {
    throw new Error(`Axis ${params.axisType} has no middle segment to stretch (extent ${currentExtent})`);
  }
  if (!(middleNew > 1e-6)) {
    throw new Error(
      `targetExtentMeters=${params.targetExtentMeters} cannot preserve two ${round6(marginMeters)} m borders`,
    );
  }
  const middleScale = middleNew / middleOld;
  const middleShift = middleNew - middleOld;
  const lowerBound = bounds.min[index] + marginMeters;
  const upperBound = bounds.max[index] - marginMeters;
  next.meshes = next.meshes.map((mesh) => {
    const positions = mesh.positions.map((position) => {
      const value = position[index];
      const mapped =
        value <= lowerBound
          ? value
          : value >= upperBound
            ? value + middleShift
            : lowerBound + (value - lowerBound) * middleScale;
      const output = [position[0], position[1], position[2]];
      output[index] = round6(mapped);
      return output;
    });
    const normalVector = (vector) => {
      const output = [vector[0], vector[1], vector[2]];
      output[index] = vector[index] / middleScale;
      const normalized = normalize3(output);
      return normalized.map(round6);
    };
    const tangentVector = (tangent) => {
      const output = [tangent[0], tangent[1], tangent[2]];
      output[index] = tangent[index] * middleScale;
      const normalized = normalize3(output);
      return [round6(normalized[0]), round6(normalized[1]), round6(normalized[2]), tangent[3] < 0 ? -1 : 1];
    };
    // Only the middle band is scaled, so only those vertices need the inverse-transpose fix.
    const inMiddle = (vertex) => {
      const value = mesh.positions[vertex][index];
      return value > lowerBound && value < upperBound;
    };
    const normals = mesh.normals
      ? mesh.normals.map((normal, vertex) => (inMiddle(vertex) ? normalVector(normal) : normal.map(round6)))
      : null;
    const tangents = mesh.tangents
      ? mesh.tangents.map((tangent, vertex) => (inMiddle(vertex) ? tangentVector(tangent) : tangent))
      : null;
    return { ...mesh, positions, normals, tangents };
  });
  const finalBounds = computeAssetBounds(next);
  return {
    state: next,
    stats: {
      axisType: params.axisType,
      marginRatio: params.marginRatio,
      marginMeters: round6(marginMeters),
      previousExtentMeters: round6(currentExtent),
      targetExtentMeters: round6(params.targetExtentMeters),
      achievedExtentMeters: round6(finalBounds.size[index]),
      middleSegmentScale: round6(middleScale),
      borderWidthMeters: round6(marginMeters),
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.shape.ffd_deform
// ---------------------------------------------------------------------------------------

const BERNSTEIN_QUADRATIC = Object.freeze([
  (t) => (1 - t) * (1 - t),
  (t) => 2 * t * (1 - t),
  (t) => t * t,
]);

function normalizedCoordinates(position, bounds) {
  return [0, 1, 2].map((axis) => {
    const extent = bounds.size[axis];
    if (!(extent > 1e-9)) {
      return 0.5;
    }
    return clamp01((position[axis] - bounds.min[axis]) / extent);
  });
}

/**
 * Trivariate quadratic Bernstein volume with 3x3x3 control displacements. The basis is the
 * standard degree-2 Bernstein polynomial per axis, so a uniform control displacement is an
 * exact translation and a zero lattice is an exact identity.
 *
 * @param {number[]} controlDisplacements 27 vectors, index = (ix * 3 + iy) * 3 + iz
 * @param {number[]} coordinates normalized [0,1]^3
 * @returns {number[]}
 */
function evaluateBernsteinLattice(controlDisplacements, coordinates) {
  const weights = coordinates.map((coordinate) =>
    BERNSTEIN_QUADRATIC.map((basis) => basis(clamp01(coordinate))),
  );
  const displacement = [0, 0, 0];
  for (let ix = 0; ix < 3; ix += 1) {
    for (let iy = 0; iy < 3; iy += 1) {
      for (let iz = 0; iz < 3; iz += 1) {
        const weight = weights[0][ix] * weights[1][iy] * weights[2][iz];
        if (weight === 0) {
          continue;
        }
        const control = controlDisplacements[(ix * 3 + iy) * 3 + iz];
        displacement[0] += control[0] * weight;
        displacement[1] += control[1] * weight;
        displacement[2] += control[2] * weight;
      }
    }
  }
  return displacement;
}

/**
 * `op.shape.ffd_deform`
 *
 * Displacements are limited by `maxDisplacementRatio`: if the largest raw displacement exceeds
 * `maxDisplacementRatio * max(asset extent)`, the whole displacement field is scaled uniformly.
 * Scaling the field (instead of clamping per vertex) keeps the deformation smooth and is the
 * only way to guarantee no self-intersection blow-up.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function ffdDeform({ state, params }) {
  const next = cloneAssetState(state);
  const bounds = computeAssetBounds(next);
  const center = bounds.center;
  const halfHeight = Math.max(bounds.size[1] * 0.5, 1e-9);
  const strength = params.strength;
  const modeType = params.modeType;
  const controlDisplacements = params.latticeDisplacements ?? [];
  if (modeType === 'Lattice3x3x3' && controlDisplacements.length !== 0 && controlDisplacements.length !== 27) {
    throw new Error('latticeDisplacements must contain exactly 27 vectors when it is provided');
  }
  const lattice = new Array(27).fill(null).map((_, index) => controlDisplacements[index] ?? [0, 0, 0]);
  const bendAngle = strength * (Math.PI / 2);
  const bendCurvature = Math.abs(bounds.size[1]) > 1e-9 ? bendAngle / bounds.size[1] : 0;
  const twistAngle = strength * Math.PI;

  const rawDisplacements = [];
  for (const mesh of next.meshes) {
    for (const position of mesh.positions) {
      const coordinates = normalizedCoordinates(position, bounds);
      if (modeType === 'Taper') {
        const taper = clamp(1 + strength * (coordinates[1] - 0.5) * 2, 0.05, 4);
        rawDisplacements.push([
          (position[0] - center[0]) * (taper - 1),
          0,
          (position[2] - center[2]) * (taper - 1),
        ]);
        continue;
      }
      if (modeType === 'Twist') {
        const angle = twistAngle * (coordinates[1] - 0.5);
        const cosine = Math.cos(angle);
        const sine = Math.sin(angle);
        const offsetX = position[0] - center[0];
        const offsetZ = position[2] - center[2];
        rawDisplacements.push([
          offsetX * cosine - offsetZ * sine - offsetX,
          0,
          offsetX * sine + offsetZ * cosine - offsetZ,
        ]);
        continue;
      }
      if (modeType === 'Bend') {
        if (Math.abs(bendCurvature) <= 1e-9) {
          rawDisplacements.push([0, 0, 0]);
          continue;
        }
        const arcLength = position[1] - bounds.min[1];
        const radius = 1 / bendCurvature;
        const angle = bendCurvature * arcLength;
        const cosine = Math.cos(angle);
        const sine = Math.sin(angle);
        const offsetX = position[0] - center[0];
        const centerX = radius * (1 - cosine);
        const centerY = radius * sine;
        const newX = center[0] + centerX + cosine * offsetX;
        const newY = bounds.min[1] + centerY - sine * offsetX;
        rawDisplacements.push([newX - position[0], newY - position[1], 0]);
        continue;
      }
      if (modeType === 'Lattice3x3x3') {
        rawDisplacements.push(evaluateBernsteinLattice(lattice, coordinates));
        continue;
      }
      throw new Error(`Unsupported ffd modeType ${modeType}`);
    }
  }
  let maxRaw = 0;
  for (const displacement of rawDisplacements) {
    maxRaw = Math.max(maxRaw, Math.hypot(displacement[0], displacement[1], displacement[2]));
  }
  const displacementLimit = params.maxDisplacementRatio * Math.max(...bounds.size);
  const clampScale = maxRaw > displacementLimit && maxRaw > 0 ? displacementLimit / maxRaw : 1;
  let cursor = 0;
  next.meshes = next.meshes.map((mesh) => {
    const positions = new Array(mesh.positions.length);
    for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
      const position = mesh.positions[vertex];
      const displacement = rawDisplacements[cursor];
      cursor += 1;
      positions[vertex] = [
        round6(position[0] + displacement[0] * clampScale),
        round6(position[1] + displacement[1] * clampScale),
        round6(position[2] + displacement[2] * clampScale),
      ];
    }
    return { ...mesh, positions };
  });
  // Normals are re-derived from the deformed geometry; the vertex split is preserved, so hard
  // edges baked into the split stay hard while welded surfaces stay smooth. Tangents are derived
  // again from UV0 because the deformation invalidates the previous UV gradient.
  next.meshes = next.meshes.map((mesh) => {
    const rebuilt = refreshVertexNormals(mesh);
    const tangents = rebuildMeshTangents(rebuilt);
    return { ...rebuilt, tangents: tangents ?? null };
  });
  return {
    state: next,
    stats: {
      modeType,
      strength,
      maxDisplacementRatio: params.maxDisplacementRatio,
      displacementLimitMeters: round6(displacementLimit),
      maxRawDisplacementMeters: round6(maxRaw),
      clampScale: round6(clampScale),
      clamped: clampScale < 1,
      latticeControlCount: controlDisplacements.length,
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.shape.bevel_hard_edges
// ---------------------------------------------------------------------------------------

class UnionFind {
  constructor(size) {
    this.parent = new Int32Array(size);
    for (let index = 0; index < size; index += 1) {
      this.parent[index] = index;
    }
  }

  find(index) {
    let root = index;
    while (this.parent[root] !== root) {
      root = this.parent[root];
    }
    while (this.parent[index] !== root) {
      const next = this.parent[index];
      this.parent[index] = root;
      index = next;
    }
    return root;
  }

  union(left, right) {
    const leftRoot = this.find(left);
    const rightRoot = this.find(right);
    if (leftRoot !== rightRoot) {
      this.parent[rightRoot] = leftRoot;
    }
  }
}

function weldedTopology(mesh) {
  const weldByKey = new Map();
  const weldIndexOf = new Array(mesh.positions.length);
  const weldedPositions = [];
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const position = mesh.positions[vertex];
    const key = `${round6(position[0])}|${round6(position[1])}|${round6(position[2])}`;
    let weldIndex = weldByKey.get(key);
    if (weldIndex === undefined) {
      weldIndex = weldedPositions.length;
      weldByKey.set(key, weldIndex);
      weldedPositions.push([position[0], position[1], position[2]]);
    }
    weldIndexOf[vertex] = weldIndex;
  }
  const triangles = [];
  const sourceTriangles = [];
  let droppedDegenerate = 0;
  for (const triangle of mesh.indices) {
    const welded = [weldIndexOf[triangle[0]], weldIndexOf[triangle[1]], weldIndexOf[triangle[2]]];
    if (welded[0] === welded[1] || welded[1] === welded[2] || welded[2] === welded[0]) {
      droppedDegenerate += 1;
      continue;
    }
    triangles.push(welded);
    sourceTriangles.push(triangle);
  }
  return { weldedPositions, triangles, sourceTriangles, droppedDegenerate };
}

function buildEdgeTable(triangles) {
  const edges = new Map();
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const triangle = triangles[triangleIndex];
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangle[corner];
      const to = triangle[(corner + 1) % 3];
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      const key = `${low}:${high}`;
      const cornerOfLow = triangle[corner] === low ? corner : (corner + 1) % 3;
      const cornerOfHigh = triangle[corner] === low ? (corner + 1) % 3 : corner;
      let entry = edges.get(key);
      if (!entry) {
        entry = { low, high, faces: [] };
        edges.set(key, entry);
      }
      entry.faces.push({ triangleIndex, cornerLow: cornerOfLow, cornerHigh: cornerOfHigh });
    }
  }
  return edges;
}

function triangleNormal(positionA, positionB, positionC) {
  const normalVector = cross3(subtract3(positionB, positionA), subtract3(positionC, positionA));
  const magnitude = Math.hypot(normalVector[0], normalVector[1], normalVector[2]);
  return magnitude > 1e-12
    ? [normalVector[0] / magnitude, normalVector[1] / magnitude, normalVector[2] / magnitude]
    : [0, 1, 0];
}

/**
 * Chamfer one mesh. Returns the new mesh plus honest topology statistics.
 *
 * Steps: weld positions -> face normals -> smoothing islands -> hard interior edges ->
 * per-(island, weld vertex) in-plane inset -> band quads -> corner fans -> normal rebuild.
 *
 * The inset distance is clamped per vertex by `0.35 * minIncidentEdgeLength` (the "clamp
 * overlap" rule every DCC bevel tool exposes), which is what guarantees no inverted or
 * degenerate face even on thin geometry.
 *
 * @param {object} mesh
 * @param {number} angleThresholdDegrees
 * @param {number} bevelWidthMeters
 * @returns {{ mesh: object, stats: object }}
 */
function bevelMesh(mesh, angleThresholdDegrees, bevelWidthMeters) {
  const { weldedPositions, triangles, sourceTriangles, droppedDegenerate } = weldedTopology(mesh);
  const faceNormals = triangles.map((triangle) =>
    triangleNormal(weldedPositions[triangle[0]], weldedPositions[triangle[1]], weldedPositions[triangle[2]]),
  );
  const edges = buildEdgeTable(triangles);
  const cosineThreshold = Math.cos(clamp(angleThresholdDegrees, 1, 180) * (Math.PI / 180));
  const unionFind = new UnionFind(triangles.length);
  for (const entry of edges.values()) {
    if (entry.faces.length !== 2) {
      continue;
    }
    const [first, second] = entry.faces;
    if (dot3(faceNormals[first.triangleIndex], faceNormals[second.triangleIndex]) >= cosineThreshold) {
      unionFind.union(first.triangleIndex, second.triangleIndex);
    }
  }
  const islandByTriangle = new Int32Array(triangles.length);
  const islandIds = new Map();
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const root = unionFind.find(triangleIndex);
    let islandId = islandIds.get(root);
    if (islandId === undefined) {
      islandId = islandIds.size;
      islandIds.set(root, islandId);
    }
    islandByTriangle[triangleIndex] = islandId;
  }
  let boundaryEdgeCountBefore = 0;
  let nonManifoldEdgeCountBefore = 0;
  const hardEdges = [];
  for (const entry of edges.values()) {
    if (entry.faces.length === 1) {
      boundaryEdgeCountBefore += 1;
      continue;
    }
    if (entry.faces.length > 2) {
      nonManifoldEdgeCountBefore += 1;
      continue;
    }
    const [first, second] = entry.faces;
    if (islandByTriangle[first.triangleIndex] === islandByTriangle[second.triangleIndex]) {
      continue;
    }
    hardEdges.push(entry);
  }
  if (hardEdges.length === 0) {
    const rebuilt = refreshVertexNormals(mesh);
    const tangents = rebuildMeshTangents(rebuilt);
    return {
      mesh: { ...rebuilt, tangents: tangents ?? null },
      stats: {
        hardEdgeCount: 0,
        bandQuadCount: 0,
        cornerFaceCount: 0,
        clampedVertexCount: 0,
        boundaryEdgeCountBefore,
        boundaryEdgeCountAfter: boundaryEdgeCountBefore,
        nonManifoldEdgeCountBefore,
        nonManifoldEdgeCountAfter: nonManifoldEdgeCountBefore,
        droppedDegenerateTriangleCount: droppedDegenerate,
        changed: false,
      },
    };
  }

  // In-plane inward direction per (island, weld vertex), plus the Clamp-Overlap budget.
  const insetByIslandVertex = new Map();
  const insetKey = (islandId, weldVertex) => `${islandId}:${weldVertex}`;
  const edgeLengthByIslandVertex = new Map();
  for (const entry of hardEdges) {
    const [first, second] = entry.faces;
    const low = weldedPositions[entry.low];
    const high = weldedPositions[entry.high];
    const edgeDirection = normalize3(subtract3(high, low));
    for (const face of [first, second]) {
      const triangle = triangles[face.triangleIndex];
      const islandId = islandByTriangle[face.triangleIndex];
      const centroid = [
        (weldedPositions[triangle[0]][0] + weldedPositions[triangle[1]][0] + weldedPositions[triangle[2]][0]) / 3,
        (weldedPositions[triangle[0]][1] + weldedPositions[triangle[1]][1] + weldedPositions[triangle[2]][1]) / 3,
        (weldedPositions[triangle[0]][2] + weldedPositions[triangle[1]][2] + weldedPositions[triangle[2]][2]) / 3,
      ];
      let inward = cross3(faceNormals[face.triangleIndex], edgeDirection);
      if (dot3(inward, subtract3(centroid, low)) < 0) {
        inward = [-inward[0], -inward[1], -inward[2]];
      }
      inward = normalize3(inward);
      for (const weldVertex of [entry.low, entry.high]) {
        const key = insetKey(islandId, weldVertex);
        const accumulated = insetByIslandVertex.get(key) ?? [0, 0, 0];
        insetByIslandVertex.set(key, [
          accumulated[0] + inward[0],
          accumulated[1] + inward[1],
          accumulated[2] + inward[2],
        ]);
        const vertexPosition = weldedPositions[weldVertex];
        const other = weldVertex === entry.low ? high : low;
        const edgeLength = Math.hypot(
          other[0] - vertexPosition[0],
          other[1] - vertexPosition[1],
          other[2] - vertexPosition[2],
        );
        const current = edgeLengthByIslandVertex.get(key);
        edgeLengthByIslandVertex.set(key, current === undefined ? edgeLength : Math.min(current, edgeLength));
      }
    }
  }
  let clampedVertexCount = 0;
  const offsetByKey = new Map();
  for (const [key, accumulated] of insetByIslandVertex) {
    const direction = normalize3(accumulated, [0, 0, 0]);
    const minEdgeLength = edgeLengthByIslandVertex.get(key) ?? 0;
    const budget = 0.35 * minEdgeLength;
    const distance = Math.min(bevelWidthMeters, budget);
    if (distance < bevelWidthMeters) {
      clampedVertexCount += 1;
    }
    offsetByKey.set(key, [
      round6(direction[0] * distance),
      round6(direction[1] * distance),
      round6(direction[2] * distance),
    ]);
  }

  const positionKey = (uv) => (uv ? `${round6(uv[0])}|${round6(uv[1])}` : 'none');
  const colorKey = (color) => (color ? `${round6(color[0])}|${round6(color[1])}|${round6(color[2])}|${round6(color[3])}` : 'none');
  const outputByKey = new Map();
  const positions = [];
  const uvs = mesh.uvs ? [] : null;
  const uv1s = mesh.uv1s ? [] : null;
  const colors = mesh.colors ? [] : null;
  const outputTriangles = [];

  const ensureVertex = (weldVertex, islandId, originalVertex) => {
    const uv = mesh.uvs ? mesh.uvs[originalVertex] : null;
    const uv1 = mesh.uv1s ? mesh.uv1s[originalVertex] : null;
    const color = mesh.colors ? mesh.colors[originalVertex] : null;
    const key = `${weldVertex}:${islandId}:${positionKey(uv)}:${positionKey(uv1)}:${colorKey(color)}`;
    let index = outputByKey.get(key);
    if (index !== undefined) {
      return index;
    }
    const offset = offsetByKey.get(insetKey(islandId, weldVertex)) ?? [0, 0, 0];
    const base = weldedPositions[weldVertex];
    index = positions.length;
    positions.push([round6(base[0] + offset[0]), round6(base[1] + offset[1]), round6(base[2] + offset[2])]);
    if (uvs) {
      uvs.push([round6(uv[0]), round6(uv[1])]);
    }
    if (uv1s) {
      uv1s.push([round6(uv1[0]), round6(uv1[1])]);
    }
    if (colors) {
      colors.push([round6(color[0]), round6(color[1]), round6(color[2]), round6(color[3])]);
    }
    outputByKey.set(key, index);
    return index;
  };

  const cornerOutput = [];
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const islandId = islandByTriangle[triangleIndex];
    const originalTriangle = sourceTriangles[triangleIndex];
    const outputTriangle = new Array(3);
    for (let corner = 0; corner < 3; corner += 1) {
      outputTriangle[corner] = ensureVertex(
        triangles[triangleIndex][corner],
        islandId,
        originalTriangle[corner],
      );
    }
    cornerOutput.push(outputTriangle);
    outputTriangles.push([outputTriangle[0], outputTriangle[1], outputTriangle[2]]);
  }

  const emittedBandKeys = new Set();
  let bandQuadCount = 0;
  const appendTriangleOriented = (triangle, referenceNormal) => {
    const normal = triangleNormal(positions[triangle[0]], positions[triangle[1]], positions[triangle[2]]);
    if (dot3(normal, referenceNormal) < 0) {
      outputTriangles.push([triangle[0], triangle[2], triangle[1]]);
    } else {
      outputTriangles.push([triangle[0], triangle[1], triangle[2]]);
    }
  };
  for (const entry of hardEdges) {
    if (entry.faces.length !== 2) {
      continue;
    }
    const [first, second] = entry.faces;
    const aFirst = cornerOutput[first.triangleIndex][first.cornerLow];
    const bFirst = cornerOutput[first.triangleIndex][first.cornerHigh];
    const aSecond = cornerOutput[second.triangleIndex][second.cornerLow];
    const bSecond = cornerOutput[second.triangleIndex][second.cornerHigh];
    if (aFirst === aSecond && bFirst === bSecond) {
      continue;
    }
    const dedupeKey = `${Math.min(aFirst, aSecond)}:${Math.min(bFirst, bSecond)}`;
    if (emittedBandKeys.has(dedupeKey)) {
      continue;
    }
    emittedBandKeys.add(dedupeKey);
    const referenceNormal = normalize3(
      addVectors(faceNormals[first.triangleIndex], faceNormals[second.triangleIndex]),
      faceNormals[first.triangleIndex],
    );
    appendTriangleOriented([aFirst, bFirst, bSecond], referenceNormal);
    appendTriangleOriented([aFirst, bSecond, aSecond], referenceNormal);
    bandQuadCount += 1;
  }

  // Corner fans: a vertex fully surrounded by >= 3 islands needs one closing face, otherwise the
  // band edges around it would stay open.
  const islandsByWeldVertex = new Map();
  const vertexBoundary = new Set();
  for (const entry of edges.values()) {
    if (entry.faces.length !== 2) {
      vertexBoundary.add(entry.low);
      vertexBoundary.add(entry.high);
    }
  }
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const islandId = islandByTriangle[triangleIndex];
    for (let corner = 0; corner < 3; corner += 1) {
      const weldVertex = triangles[triangleIndex][corner];
      let islands = islandsByWeldVertex.get(weldVertex);
      if (!islands) {
        islands = new Map();
        islandsByWeldVertex.set(weldVertex, islands);
      }
      if (!islands.has(islandId)) {
        islands.set(islandId, {
          outputIndex: cornerOutput[triangleIndex][corner],
          normal: faceNormals[triangleIndex],
        });
      }
    }
  }
  let cornerFaceCount = 0;
  for (const [weldVertex, islands] of islandsByWeldVertex) {
    if (islands.size < 3 || vertexBoundary.has(weldVertex)) {
      continue;
    }
    const averageNormal = normalize3(
      [...islands.values()].reduce((accumulated, entry) => addVectors(accumulated, entry.normal), [0, 0, 0]),
      [0, 1, 0],
    );
    const reference =
      Math.abs(averageNormal[0]) <= Math.abs(averageNormal[1]) && Math.abs(averageNormal[0]) <= Math.abs(averageNormal[2])
        ? [1, 0, 0]
        : Math.abs(averageNormal[1]) <= Math.abs(averageNormal[2])
          ? [0, 1, 0]
          : [0, 0, 1];
    const basisX = normalize3(cross3(averageNormal, reference), [1, 0, 0]);
    const basisY = normalize3(cross3(averageNormal, basisX), [0, 1, 0]);
    const ordered = [...islands.values()]
      .map((entry) => {
        const angle = Math.atan2(dot3(entry.normal, basisY), dot3(entry.normal, basisX));
        return { ...entry, angle };
      })
      .sort((left, right) => left.angle - right.angle || left.outputIndex - right.outputIndex);
    for (let index = 1; index + 1 < ordered.length; index += 1) {
      appendTriangleOriented(
        [ordered[0].outputIndex, ordered[index].outputIndex, ordered[index + 1].outputIndex],
        averageNormal,
      );
      cornerFaceCount += 1;
    }
  }

  const beveledMesh = refreshVertexNormals({
    ...mesh,
    positions,
    uvs,
    uv1s,
    colors,
    indices: outputTriangles,
    // The old tangent stream indexed the pre-bevel topology; drop it before the rebuild.
    tangents: null,
  });
  const tangents = rebuildMeshTangents(beveledMesh);
  const result = tangents ? { ...beveledMesh, tangents } : beveledMesh;
  // Boundary/manifold health must be measured on the *welded* topology, the same view
  // `boundaryEdgeCountBefore` uses. Counting index edges would report every pre-existing UV
  // seam as a new boundary and compare two different rulers.
  const afterTopology = weldedTopology(result);
  const afterEdges = buildEdgeTable(afterTopology.triangles);
  let boundaryEdgeCountAfter = 0;
  let nonManifoldEdgeCountAfter = 0;
  for (const entry of afterEdges.values()) {
    if (entry.faces.length === 1) {
      boundaryEdgeCountAfter += 1;
    } else if (entry.faces.length > 2) {
      nonManifoldEdgeCountAfter += 1;
    }
  }
  return {
    mesh: result,
    stats: {
      hardEdgeCount: hardEdges.length,
      bandQuadCount,
      cornerFaceCount,
      clampedVertexCount,
      boundaryEdgeCountBefore,
      boundaryEdgeCountAfter,
      nonManifoldEdgeCountBefore,
      nonManifoldEdgeCountAfter,
      droppedDegenerateTriangleCount: droppedDegenerate,
      changed: true,
    },
  };
}

function addVectors(left, right) {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
}

/**
 * `op.shape.bevel_hard_edges`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function bevelHardEdges({ state, params }) {
  const next = cloneAssetState(state);
  const meshStats = [];
  next.meshes = next.meshes.map((mesh) => {
    const result = bevelMesh(mesh, params.angleThresholdDegrees, params.bevelWidthMeters);
    meshStats.push({ name: mesh.name, ...result.stats });
    return result.mesh;
  });
  const sum = (field) => meshStats.reduce((total, entry) => total + (entry[field] ?? 0), 0);
  return {
    state: next,
    stats: {
      angleThresholdDegrees: params.angleThresholdDegrees,
      bevelWidthMeters: params.bevelWidthMeters,
      meshes: meshStats,
      hardEdgeCount: sum('hardEdgeCount'),
      bandQuadCount: sum('bandQuadCount'),
      cornerFaceCount: sum('cornerFaceCount'),
      clampedVertexCount: sum('clampedVertexCount'),
      boundaryEdgeCountBefore: sum('boundaryEdgeCountBefore'),
      boundaryEdgeCountAfter: sum('boundaryEdgeCountAfter'),
      nonManifoldEdgeCountAfter: sum('nonManifoldEdgeCountAfter'),
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.mesh.split_or_merge
// ---------------------------------------------------------------------------------------

/**
 * Merge meshes into one stream. Streams present on every input survive; a stream missing from
 * at least one input is dropped and reported, and missing normals are rebuilt from geometry so
 * the merged result is still a valid, gate-passing mesh.
 *
 * @param {object[]} meshes
 * @param {string} name
 * @returns {{ mesh: object, droppedAttributes: string[] }}
 */
function mergeMeshStreams(meshes, name) {
  if (meshes.length === 1) {
    return { mesh: { ...meshes[0], name }, droppedAttributes: [] };
  }
  const droppedAttributes = [];
  const hasNormals = meshes.every((mesh) => Array.isArray(mesh.normals));
  const hasUvs = meshes.every((mesh) => Array.isArray(mesh.uvs));
  const hasUv1s = meshes.every((mesh) => Array.isArray(mesh.uv1s));
  const hasColors = meshes.every((mesh) => Array.isArray(mesh.colors));
  const hasTangents = meshes.every((mesh) => Array.isArray(mesh.tangents));
  if (!hasNormals) {
    droppedAttributes.push('normals');
  }
  if (!hasUvs) {
    droppedAttributes.push('uvs');
  }
  if (!hasUv1s) {
    droppedAttributes.push('uv1s');
  }
  if (!hasColors) {
    droppedAttributes.push('colors');
  }
  if (!hasTangents) {
    droppedAttributes.push('tangents');
  }
  const positions = [];
  const normals = hasNormals ? [] : null;
  const uvs = hasUvs ? [] : null;
  const uv1s = hasUv1s ? [] : null;
  const colors = hasColors ? [] : null;
  const tangents = hasTangents ? [] : null;
  const indices = [];
  for (const mesh of meshes) {
    const base = positions.length;
    for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
      positions.push([...mesh.positions[vertex]]);
      if (normals) {
        normals.push([...mesh.normals[vertex]]);
      }
      if (uvs) {
        uvs.push([...mesh.uvs[vertex]]);
      }
      if (uv1s) {
        uv1s.push([...mesh.uv1s[vertex]]);
      }
      if (colors) {
        colors.push([...mesh.colors[vertex]]);
      }
      if (tangents) {
        tangents.push([...mesh.tangents[vertex]]);
      }
    }
    for (const triangle of mesh.indices) {
      indices.push([triangle[0] + base, triangle[1] + base, triangle[2] + base]);
    }
  }
  let merged = { name, positions, normals, uvs, uv1s, colors, tangents, indices, materialIndex: null };
  if (!normals) {
    merged = refreshVertexNormals(merged);
  }
  return { mesh: merged, droppedAttributes };
}

function connectedComponents(mesh) {
  const weld = new Map();
  const weldIndexOf = new Array(mesh.positions.length);
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const position = mesh.positions[vertex];
    const key = `${round6(position[0])}|${round6(position[1])}|${round6(position[2])}`;
    let weldIndex = weld.get(key);
    if (weldIndex === undefined) {
      weldIndex = weld.size;
      weld.set(key, weldIndex);
    }
    weldIndexOf[vertex] = weldIndex;
  }
  const parent = new Int32Array(weld.size);
  for (let index = 0; index < weld.size; index += 1) {
    parent[index] = index;
  }
  const find = (index) => {
    let root = index;
    while (parent[root] !== root) {
      root = parent[root];
    }
    while (parent[index] !== root) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  for (const triangle of mesh.indices) {
    const welded = triangle.map((vertex) => weldIndexOf[vertex]);
    const rootA = find(welded[0]);
    const rootB = find(welded[1]);
    const rootC = find(welded[2]);
    parent[rootB] = rootA;
    parent[find(rootC)] = find(rootA);
  }
  const componentByRoot = new Map();
  const triangleGroups = [];
  for (let triangleIndex = 0; triangleIndex < mesh.indices.length; triangleIndex += 1) {
    const root = find(weldIndexOf[mesh.indices[triangleIndex][0]]);
    let group = componentByRoot.get(root);
    if (!group) {
      group = [];
      componentByRoot.set(root, group);
      triangleGroups.push(group);
    }
    group.push(triangleIndex);
  }
  return triangleGroups.map((triangleIndexes) => extractSubMesh(mesh, triangleIndexes));
}

function extractSubMesh(mesh, triangleIndexes) {
  const remap = new Map();
  const positions = [];
  const normals = mesh.normals ? [] : null;
  const uvs = mesh.uvs ? [] : null;
  const uv1s = mesh.uv1s ? [] : null;
  const colors = mesh.colors ? [] : null;
  const tangents = mesh.tangents ? [] : null;
  const indices = [];
  for (const triangleIndex of triangleIndexes) {
    const triangle = mesh.indices[triangleIndex];
    const outputTriangle = new Array(3);
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = triangle[corner];
      let outputIndex = remap.get(vertex);
      if (outputIndex === undefined) {
        outputIndex = positions.length;
        remap.set(vertex, outputIndex);
        positions.push([...mesh.positions[vertex]]);
        if (normals) {
          normals.push([...mesh.normals[vertex]]);
        }
        if (uvs) {
          uvs.push([...mesh.uvs[vertex]]);
        }
        if (uv1s) {
          uv1s.push([...mesh.uv1s[vertex]]);
        }
        if (colors) {
          colors.push([...mesh.colors[vertex]]);
        }
        if (tangents) {
          tangents.push([...mesh.tangents[vertex]]);
        }
      }
      outputTriangle[corner] = outputIndex;
    }
    indices.push(outputTriangle);
  }
  return {
    ...mesh,
    positions,
    normals,
    uvs,
    uv1s,
    colors,
    tangents,
    indices,
  };
}

/**
 * `op.mesh.split_or_merge`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function splitOrMerge({ state, params }) {
  const actionType = params.actionType;
  const next = cloneAssetState(state);
  const inputMeshCount = next.meshes.length;
  const droppedAttributes = new Set();
  if (actionType === 'MergeAll') {
    const merged = mergeMeshStreams(next.meshes, state.assetName);
    merged.droppedAttributes.forEach((attribute) => droppedAttributes.add(attribute));
    merged.mesh.materialIndex = null;
    next.meshes = [merged.mesh];
  } else if (actionType === 'SplitByMaterial') {
    const groups = new Map();
    const order = [];
    for (const mesh of next.meshes) {
      const key = mesh.materialIndex === null || mesh.materialIndex === undefined ? 'none' : String(mesh.materialIndex);
      let group = groups.get(key);
      if (!group) {
        group = { materialIndex: mesh.materialIndex ?? null, meshes: [] };
        groups.set(key, group);
        order.push(key);
      }
      group.meshes.push(mesh);
    }
    const output = [];
    for (const key of order) {
      const group = groups.get(key);
      const merged = mergeMeshStreams(group.meshes, `Material_${key}_Merged`);
      merged.droppedAttributes.forEach((attribute) => droppedAttributes.add(attribute));
      output.push({ ...merged.mesh, materialIndex: group.materialIndex });
    }
    next.meshes = output;
  } else if (actionType === 'SplitConnected') {
    const output = [];
    for (const mesh of next.meshes) {
      const components = connectedComponents(mesh);
      components.forEach((component, componentIndex) => {
        output.push({
          ...component,
          name: components.length === 1 ? mesh.name : `${mesh.name}_Part_${componentIndex}`,
        });
      });
    }
    next.meshes = output;
  } else {
    throw new Error(`Unsupported split_or_merge actionType ${actionType}`);
  }
  let vertexCount = 0;
  let triangleCount = 0;
  for (const mesh of next.meshes) {
    vertexCount += mesh.positions.length;
    triangleCount += mesh.indices.length;
  }
  return {
    state: next,
    stats: {
      actionType,
      inputMeshCount,
      outputMeshCount: next.meshes.length,
      vertexCount,
      triangleCount,
      droppedAttributes: [...droppedAttributes],
    },
  };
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
 * Register the four shape / topology operators against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerShapeDeformerOperators(router) {
  registerBuiltin(router, 'op.shape.stretch_9slice', stretch9Slice);
  registerBuiltin(router, 'op.shape.ffd_deform', ffdDeform);
  registerBuiltin(router, 'op.shape.bevel_hard_edges', bevelHardEdges);
  registerBuiltin(router, 'op.mesh.split_or_merge', splitOrMerge);
  return router;
}

export const SHAPE_DEFORMER_OPERATOR_IDS = Object.freeze([
  'op.shape.stretch_9slice',
  'op.shape.ffd_deform',
  'op.shape.bevel_hard_edges',
  'op.mesh.split_or_merge',
]);