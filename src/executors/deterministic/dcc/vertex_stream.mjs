/**
 * Maho DCC Foundry — vertex-stream operators (built-in zero-dependency Node backend).
 *
 * Registers the three Shape & Vertex atomic operators:
 *   - `op.vertex.orient_and_ground`      bake the declared front axis onto -Z, pivot on the ground
 *   - `op.vertex.rebuild_normals_tangents` hard-edge split normals + MikkTSpace-style VEC4 tangents
 *   - `op.vertex.bake_semantic_masks`    curvature / AO / up-mask / ground-gradient into COLOR_0
 *
 * All three are deterministic pure functions of the incoming `DccAssetState`; no clock, no
 * random source, no scene-specific constant. Rotation matrices are exact integer basis
 * permutations (not trigonometric approximations), so a 90-degree yaw cannot drift.
 */

import {
  clamp01,
  cloneAssetState,
  computeAssetBounds,
  computePositionBounds,
  cross3,
  dot3,
  normalize3,
  refreshVertexNormals,
  round6,
  subtract3,
} from './operator_ir.mjs';

const FRONT_AXIS_TO_YAW = Object.freeze({
  NegZ: Object.freeze({ yawDegrees: 0, rows: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }),
  PosZ: Object.freeze({ yawDegrees: 180, rows: [[-1, 0, 0], [0, 1, 0], [0, 0, -1]] }),
  PosX: Object.freeze({ yawDegrees: 90, rows: [[0, 0, 1], [0, 1, 0], [-1, 0, 0]] }),
  NegX: Object.freeze({ yawDegrees: 270, rows: [[0, 0, -1], [0, 1, 0], [1, 0, 0]] }),
});

function applyBasis(vector, rows) {
  return [
    rows[0][0] * vector[0] + rows[0][1] * vector[1] + rows[0][2] * vector[2],
    rows[1][0] * vector[0] + rows[1][1] * vector[1] + rows[1][2] * vector[2],
    rows[2][0] * vector[0] + rows[2][1] * vector[1] + rows[2][2] * vector[2],
  ];
}

function smoothstep(edge0, edge1, value) {
  if (!(edge1 > edge0)) {
    return value >= edge1 ? 1 : 0;
  }
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Deterministic tangent fallback for vertices without a usable UV gradient. The reference
 * axis is the one least aligned with the normal, which keeps the basis continuous across
 * the whole mesh instead of producing an arbitrary singular direction.
 *
 * @param {number[]} normal
 * @param {number} handedness
 * @returns {number[]}
 */
function fallbackTangent(normal, handedness = 1) {
  const absX = Math.abs(normal[0]);
  const absY = Math.abs(normal[1]);
  const absZ = Math.abs(normal[2]);
  const reference = absX <= absY && absX <= absZ ? [1, 0, 0] : absY <= absZ ? [0, 1, 0] : [0, 0, 1];
  const tangent = normalize3(cross3(normal, reference), [1, 0, 0]);
  return [round6(tangent[0]), round6(tangent[1]), round6(tangent[2]), handedness];
}

/**
 * Build VEC4 tangents from the UV0 gradient of each triangle, accumulated per output vertex
 * and orthonormalized against the vertex normal. The `w` component is the handedness derived
 * from the accumulated bitangent, i.e. the MikkTSpace convention glTF/UE expect.
 *
 * @param {{
 *   positions: number[][],
 *   normals: number[][],
 *   uvs: number[][] | null,
 *   indices: number[][],
 * }} mesh
 * @returns {number[][]}
 */
function buildTangents(mesh) {
  const tangentAccumulated = mesh.positions.map(() => [0, 0, 0]);
  const bitangentAccumulated = mesh.positions.map(() => [0, 0, 0]);
  if (mesh.uvs) {
    for (const [a, b, c] of mesh.indices) {
      const positionA = mesh.positions[a];
      const positionB = mesh.positions[b];
      const positionC = mesh.positions[c];
      const uvA = mesh.uvs[a];
      const uvB = mesh.uvs[b];
      const uvC = mesh.uvs[c];
      if (!uvA || !uvB || !uvC) {
        continue;
      }
      const du1 = uvB[0] - uvA[0];
      const dv1 = uvB[1] - uvA[1];
      const du2 = uvC[0] - uvA[0];
      const dv2 = uvC[1] - uvA[1];
      const determinant = du1 * dv2 - du2 * dv1;
      if (!(Math.abs(determinant) > 1e-12)) {
        continue;
      }
      const inverse = 1 / determinant;
      const edge1 = subtract3(positionB, positionA);
      const edge2 = subtract3(positionC, positionA);
      const tangent = [
        (edge1[0] * dv2 - edge2[0] * dv1) * inverse,
        (edge1[1] * dv2 - edge2[1] * dv1) * inverse,
        (edge1[2] * dv2 - edge2[2] * dv1) * inverse,
      ];
      const bitangent = [
        (edge2[0] * du1 - edge1[0] * du2) * inverse,
        (edge2[1] * du1 - edge1[1] * du2) * inverse,
        (edge2[2] * du1 - edge1[2] * du2) * inverse,
      ];
      for (const vertex of [a, b, c]) {
        tangentAccumulated[vertex][0] += tangent[0];
        tangentAccumulated[vertex][1] += tangent[1];
        tangentAccumulated[vertex][2] += tangent[2];
        bitangentAccumulated[vertex][0] += bitangent[0];
        bitangentAccumulated[vertex][1] += bitangent[1];
        bitangentAccumulated[vertex][2] += bitangent[2];
      }
    }
  }
  return mesh.positions.map((_, vertex) => {
    const normal = mesh.normals[vertex];
    const accumulated = tangentAccumulated[vertex];
    const normalProjection = dot3(normal, accumulated);
    const projected = [
      accumulated[0] - normal[0] * normalProjection,
      accumulated[1] - normal[1] * normalProjection,
      accumulated[2] - normal[2] * normalProjection,
    ];
    if (!(Math.hypot(projected[0], projected[1], projected[2]) > 1e-9)) {
      return fallbackTangent(normal);
    }
    const tangent = normalize3(projected);
    const handedness = dot3(cross3(normal, tangent), bitangentAccumulated[vertex]) < 0 ? -1 : 1;
    return [round6(tangent[0]), round6(tangent[1]), round6(tangent[2]), handedness];
  });
}

/**
 * Rebuild only the VEC4 tangent stream for a mesh whose topology must not change (a beveled or
 * deformed mesh that already carries final normals). Returns `null` when the mesh has no UV0
 * gradient to derive tangents from.
 *
 * @param {object} mesh
 * @returns {number[][] | null}
 */
export function rebuildMeshTangents(mesh) {
  if (!mesh.uvs || mesh.uvs.length !== mesh.positions.length) {
    return null;
  }
  let normals = mesh.normals;
  if (!normals || normals.length !== mesh.positions.length) {
    normals = refreshVertexNormals(mesh).normals;
  }
  return buildTangents({ positions: mesh.positions, normals, uvs: mesh.uvs, indices: mesh.indices });
}

/**
 * Hard-edge split + area-weighted normal rebuild + tangent rebuild for one mesh.
 *
 * The smoothing cluster model matches `core/mesh_normalizer.mjs` (a face joins a vertex's
 * cluster when its normal stays within the smoothing angle of the cluster representative);
 * this implementation additionally carries `uv1s`/`tangents` through the split so a state with
 * a second UV channel survives the rebuild.
 *
 * @param {object} mesh
 * @param {number} hardEdgeAngleDegrees
 * @returns {{ mesh: object, stats: object }}
 */
export function rebuildNormalsAndTangents(mesh, hardEdgeAngleDegrees) {
  const cosineThreshold = Math.cos((Math.max(0, Math.min(180, hardEdgeAngleDegrees)) * Math.PI) / 180);
  const faceNormals = new Array(mesh.indices.length);
  const faceAreas = new Array(mesh.indices.length);
  for (let faceIndex = 0; faceIndex < mesh.indices.length; faceIndex += 1) {
    const [a, b, c] = mesh.indices[faceIndex];
    const edge1 = subtract3(mesh.positions[b], mesh.positions[a]);
    const edge2 = subtract3(mesh.positions[c], mesh.positions[a]);
    const normalVector = cross3(edge1, edge2);
    const magnitude = Math.hypot(normalVector[0], normalVector[1], normalVector[2]);
    faceNormals[faceIndex] = magnitude > 1e-12 ? [normalVector[0] / magnitude, normalVector[1] / magnitude, normalVector[2] / magnitude] : [0, 1, 0];
    faceAreas[faceIndex] = magnitude * 0.5;
  }
  const vertexClusters = mesh.positions.map(() => []);
  const faceClusters = new Array(mesh.indices.length);
  for (let faceIndex = 0; faceIndex < mesh.indices.length; faceIndex += 1) {
    const normal = faceNormals[faceIndex];
    const assignment = new Array(3);
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = mesh.indices[faceIndex][corner];
      const clusters = vertexClusters[vertex];
      let clusterIndex = -1;
      for (let index = 0; index < clusters.length; index += 1) {
        if (dot3(clusters[index].normal, normal) >= cosineThreshold - 1e-9) {
          clusterIndex = index;
          break;
        }
      }
      if (clusterIndex < 0) {
        clusterIndex = clusters.length;
        clusters.push({ normal, accumulated: [0, 0, 0], weight: 0 });
      }
      assignment[corner] = clusterIndex;
    }
    faceClusters[faceIndex] = assignment;
  }
  for (let faceIndex = 0; faceIndex < mesh.indices.length; faceIndex += 1) {
    const normal = faceNormals[faceIndex];
    const area = faceAreas[faceIndex];
    const weight = area > 1e-12 ? area : 1e-6;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = mesh.indices[faceIndex][corner];
      const cluster = vertexClusters[vertex][faceClusters[faceIndex][corner]];
      cluster.accumulated[0] += normal[0] * weight;
      cluster.accumulated[1] += normal[1] * weight;
      cluster.accumulated[2] += normal[2] * weight;
      cluster.weight += weight;
    }
  }
  const cornerMap = new Map();
  const positions = [];
  const normals = [];
  const uvs = mesh.uvs ? [] : null;
  const uv1s = mesh.uv1s ? [] : null;
  const colors = mesh.colors ? [] : null;
  const indices = [];
  for (let faceIndex = 0; faceIndex < mesh.indices.length; faceIndex += 1) {
    const triangle = mesh.indices[faceIndex];
    const outputTriangle = new Array(3);
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = triangle[corner];
      const clusterIndex = faceClusters[faceIndex][corner];
      const key = `${vertex}:${clusterIndex}`;
      let outputIndex = cornerMap.get(key);
      if (outputIndex === undefined) {
        outputIndex = positions.length;
        cornerMap.set(key, outputIndex);
        positions.push([mesh.positions[vertex][0], mesh.positions[vertex][1], mesh.positions[vertex][2]]);
        const cluster = vertexClusters[vertex][clusterIndex];
        const accumulated =
          cluster.weight > 0
            ? [cluster.accumulated[0] / cluster.weight, cluster.accumulated[1] / cluster.weight, cluster.accumulated[2] / cluster.weight]
            : cluster.normal;
        const normal = normalize3(accumulated, cluster.normal);
        normals.push([round6(normal[0]), round6(normal[1]), round6(normal[2])]);
        if (uvs) {
          const uv = mesh.uvs[vertex] ?? [0, 0];
          uvs.push([round6(uv[0]), round6(uv[1])]);
        }
        if (uv1s) {
          const uv1 = mesh.uv1s[vertex] ?? [0, 0];
          uv1s.push([round6(uv1[0]), round6(uv1[1])]);
        }
        if (colors) {
          const color = mesh.colors[vertex] ?? [1, 1, 1, 1];
          colors.push([round6(color[0]), round6(color[1]), round6(color[2]), round6(color[3])]);
        }
      }
      outputTriangle[corner] = outputIndex;
    }
    indices.push(outputTriangle);
  }
  const rebuilt = {
    ...mesh,
    positions,
    normals,
    uvs,
    uv1s,
    colors,
    indices,
  };
  rebuilt.tangents = buildTangents({ positions, normals, uvs, indices });
  return {
    mesh: rebuilt,
    stats: {
      hardEdgeAngleDegrees: round6(hardEdgeAngleDegrees),
      vertexCountBefore: mesh.positions.length,
      vertexCountAfter: positions.length,
      splitVertexCount: positions.length - mesh.positions.length,
      triangleCount: indices.length,
    },
  };
}

/**
 * Register one built-in handler at the highest built-in priority.
 *
 * @param {object} router
 * @param {string} operatorId
 * @param {(context: object) => object} execute
 */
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
 * `op.vertex.orient_and_ground`
 *
 * Rotate every mesh about +Y so the declared source front axis lands on -Z, then translate so
 * the pivot is either the bottom-center (`BottomCenter`) or the bounding-box center (`Center`).
 * Normals and tangents are rotated with the exact same basis.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function orientAndGround({ state, params }) {
  const { yawDegrees, rows } = FRONT_AXIS_TO_YAW[params.sourceFrontAxisType];
  if (!rows) {
    throw new Error(`Unsupported sourceFrontAxisType ${params.sourceFrontAxisType}`);
  }
  const next = cloneAssetState(state);
  next.meshes = next.meshes.map((mesh) => {
    const positions = mesh.positions.map((position) => applyBasis(position, rows).map(round6));
    const normals = mesh.normals
      ? mesh.normals.map((normal) => normalize3(applyBasis(normal, rows)).map(round6))
      : null;
    const tangents = mesh.tangents
      ? mesh.tangents.map((tangent) => {
          const rotated = normalize3(applyBasis(tangent, rows));
          return [round6(rotated[0]), round6(rotated[1]), round6(rotated[2]), tangent[3] < 0 ? -1 : 1];
        })
      : null;
    return { ...mesh, positions, normals, tangents };
  });
  const bounds = computeAssetBounds(next);
  const offset =
    params.pivotType === 'Center'
      ? [-bounds.center[0], -bounds.center[1], -bounds.center[2]]
      : [-bounds.center[0], -bounds.min[1], -bounds.center[2]];
  next.meshes = next.meshes.map((mesh) => ({
    ...mesh,
    positions: mesh.positions.map((position) => [
      round6(position[0] + offset[0]),
      round6(position[1] + offset[1]),
      round6(position[2] + offset[2]),
    ]),
  }));
  const finalBounds = computeAssetBounds(next);
  return {
    state: next,
    stats: {
      sourceFrontAxisType: params.sourceFrontAxisType,
      pivotType: params.pivotType,
      yawDegrees,
      translationMeters: offset.map(round6),
      boundsAfterMeters: finalBounds,
      groundPlaneOffsetMeters: round6(finalBounds.min[1]),
    },
  };
}

/**
 * `op.vertex.rebuild_normals_tangents`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function rebuildNormalsTangents({ state, params }) {
  const next = cloneAssetState(state);
  const meshStats = [];
  next.meshes = next.meshes.map((mesh) => {
    const rebuilt = rebuildNormalsAndTangents(mesh, params.hardEdgeAngleDegrees);
    meshStats.push({ name: mesh.name, ...rebuilt.stats });
    return rebuilt.mesh;
  });
  return {
    state: next,
    stats: {
      hardEdgeAngleDegrees: params.hardEdgeAngleDegrees,
      meshes: meshStats,
      vertexCountAfter: meshStats.reduce((total, entry) => total + entry.vertexCountAfter, 0),
      splitVertexCount: meshStats.reduce((total, entry) => total + entry.splitVertexCount, 0),
    },
  };
}

/**
 * `op.vertex.bake_semantic_masks`
 *
 * COLOR_0 = [Curvature, VertexAO, UpMask, GroundGradient], all in [0, 1]:
 *   - Curvature: one-ring normal divergence + concave bend, scaled by `curvatureGain`.
 *   - VertexAO: local hemisphere occlusion over the one-ring neighbourhood inside
 *     `aoRadiusMeters`, inverse-square weighted (a bounded local ambient-occlusion kernel,
 *     not a screen-space approximation).
 *   - UpMask: clamped +Y component of the vertex normal.
 *   - GroundGradient: `1 - smoothstep(0, groundHeightMeters, height above the bottom plane)`.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function bakeSemanticMasks({ state, params }) {
  const next = cloneAssetState(state);
  const aoRadius = params.aoRadiusMeters;
  const groundHeight = params.groundHeightMeters;
  const curvatureScale = params.curvatureGain / 2.4;
  const meshStats = [];
  next.meshes = next.meshes.map((mesh) => {
    let working = mesh;
    if (!working.normals || working.normals.length !== working.positions.length) {
      working = rebuildNormalsAndTangents(working, 60).mesh;
    }
    const adjacency = working.positions.map(() => new Set());
    for (const [a, b, c] of working.indices) {
      adjacency[a].add(b);
      adjacency[a].add(c);
      adjacency[b].add(a);
      adjacency[b].add(c);
      adjacency[c].add(a);
      adjacency[c].add(b);
    }
    const neighbourList = adjacency.map((neighbours) => [...neighbours].sort((left, right) => left - right));
    const bounds = computePositionBounds(working.positions);
    let curvatureSum = 0;
    let aoSum = 0;
    const colors = working.positions.map((position, vertex) => {
      const normal = normalize3(working.normals[vertex]);
      const neighbours = neighbourList[vertex];
      let divergence = 0;
      let concavity = 0;
      let occlusionWeight = 0;
      let occlusionAccumulated = 0;
      for (const neighbour of neighbours) {
        const neighbourNormal = working.normals[neighbour];
        divergence += 1 - Math.max(-1, Math.min(1, dot3(normal, neighbourNormal)));
        const delta = subtract3(working.positions[neighbour], position);
        const distance = Math.hypot(delta[0], delta[1], delta[2]);
        if (!(distance > 1e-9)) {
          continue;
        }
        const direction = [delta[0] / distance, delta[1] / distance, delta[2] / distance];
        concavity += Math.max(0, dot3(direction, normal));
        if (distance <= aoRadius) {
          const weight = 1 / (1 + (distance / aoRadius) * (distance / aoRadius));
          occlusionWeight += weight;
          occlusionAccumulated += weight * Math.max(0, dot3(normal, direction));
        }
      }
      const count = Math.max(1, neighbours.length);
      const curvatureRaw = (divergence / count) * 2.4 + (concavity / count) * 0.8;
      const curvature = clamp01(curvatureRaw * curvatureScale);
      const occlusion = occlusionWeight > 0 ? occlusionAccumulated / occlusionWeight : 0;
      const ambientOcclusion = clamp01(1 - occlusion);
      const upMask = clamp01(normal[1]);
      const heightAboveBottom = position[1] - bounds.min[1];
      const groundGradient = 1 - smoothstep(0, groundHeight, heightAboveBottom);
      curvatureSum += curvature;
      aoSum += ambientOcclusion;
      return [round6(curvature), round6(ambientOcclusion), round6(upMask), round6(groundGradient)];
    });
    meshStats.push({
      name: mesh.name,
      vertexCount: mesh.positions.length,
      meanCurvature: round6(curvatureSum / Math.max(1, colors.length)),
      meanAmbientOcclusion: round6(aoSum / Math.max(1, colors.length)),
    });
    return { ...working, colors };
  });
  return {
    state: next,
    stats: {
      aoRadiusMeters: aoRadius,
      groundHeightMeters: groundHeight,
      curvatureGain: params.curvatureGain,
      meshes: meshStats,
    },
  };
}

/**
 * Register the three vertex-stream operators against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerVertexStreamOperators(router) {
  registerBuiltin(router, 'op.vertex.orient_and_ground', orientAndGround);
  registerBuiltin(router, 'op.vertex.rebuild_normals_tangents', rebuildNormalsTangents);
  registerBuiltin(router, 'op.vertex.bake_semantic_masks', bakeSemanticMasks);
  return router;
}

export const VERTEX_STREAM_OPERATOR_IDS = Object.freeze([
  'op.vertex.orient_and_ground',
  'op.vertex.rebuild_normals_tangents',
  'op.vertex.bake_semantic_masks',
]);