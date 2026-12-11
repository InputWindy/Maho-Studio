/**
 * Maho DCC Foundry — UV unwrap / packing / texel-density operators (built-in Node backend).
 *
 * `op.uv.smart_unwrap`
 *   1. cluster triangles into normal islands: a neighbour joins the island while its face normal
 *      stays within `angleThresholdDegrees` of the area-weighted island normal (the classic
 *      angle-threshold chart growth every DCC box/planar unwrapper uses);
 *   2. project every island onto its own tangent plane (deterministic basis: the world axis least
 *      aligned with the island normal, so the frame is stable on any orientation);
 *   3. pack the islands with a deterministic skyline/shelf packer that binary-searches the largest
 *      uniform scale which still fits into the unit square with `paddingPixels` of gutter, which
 *      keeps the texel density identical across islands while maximising atlas coverage.
 *
 * `op.uv.normalize_texel_density`
 *   measures the real `texelsPerMeter` from 3D triangle area vs UV triangle area, rescales the UV
 *   islands towards `targetTexelsPerMeter` and repacks them, reporting the achieved density,
 *   variance and the honest drift when the atlas cannot hold the requested density.
 */

import {
  clamp,
  clamp01,
  cloneAssetState,
  buildPositionWeld,
  cross3,
  dot3,
  normalize3,
  round6,
  subtract3,
  uvKey,
} from './operator_ir.mjs';
import { rebuildMeshTangents } from './vertex_stream.mjs';

// ---------------------------------------------------------------------------------------
// Angle-based island clustering
// ---------------------------------------------------------------------------------------

function buildTriangleAdjacency(triangles) {
  const edgeFaces = new Map();
  for (let triangleIndex = 0; triangleIndex < triangles.length; triangleIndex += 1) {
    const triangle = triangles[triangleIndex];
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangle[corner];
      const to = triangle[(corner + 1) % 3];
      const key = from < to ? `${from}:${to}` : `${to}:${from}`;
      const entry = edgeFaces.get(key) ?? [];
      entry.push({ triangleIndex, from, to });
      edgeFaces.set(key, entry);
    }
  }
  return edgeFaces;
}

/**
 * Angle-threshold island clustering over welded topology.
 *
 * @param {object} mesh
 * @param {number} angleThresholdDegrees
 * @returns {{ islands: object[], islandByTriangle: Int32Array, weldedTriangles: number[][], faceNormals: number[][], faceAreas: number[] }}
 */
function clusterIslandsByAngle(mesh, angleThresholdDegrees) {
  const weld = buildPositionWeld(mesh);
  const weldedTriangles = mesh.indices.map((triangle) => triangle.map((vertex) => weld.weldIndexOf[vertex]));
  const faceInfo = weldedTriangles.map((triangle) => {
    const edge1 = subtract3(weld.weldedPositions[triangle[1]], weld.weldedPositions[triangle[0]]);
    const edge2 = subtract3(weld.weldedPositions[triangle[2]], weld.weldedPositions[triangle[0]]);
    const normalVector = cross3(edge1, edge2);
    const magnitude = Math.hypot(normalVector[0], normalVector[1], normalVector[2]);
    return {
      normal:
        magnitude > 1e-12
          ? [normalVector[0] / magnitude, normalVector[1] / magnitude, normalVector[2] / magnitude]
          : [0, 1, 0],
      area: magnitude * 0.5,
    };
  });
  const faceNormals = faceInfo.map((entry) => entry.normal);
  const faceAreas = faceInfo.map((entry) => entry.area);
  const edgeFaces = buildTriangleAdjacency(weldedTriangles);
  const neighbours = weldedTriangles.map(() => []);
  for (const faces of edgeFaces.values()) {
    if (faces.length !== 2) {
      continue;
    }
    const [first, second] = faces;
    neighbours[first.triangleIndex].push(second.triangleIndex);
    neighbours[second.triangleIndex].push(first.triangleIndex);
  }
  const neighboursSorted = neighbours.map((list) => [...new Set(list)].sort((left, right) => left - right));
  const cosineThreshold = Math.cos(clamp(angleThresholdDegrees, 1, 179) * (Math.PI / 180));
  const islandByTriangle = new Int32Array(weldedTriangles.length).fill(-1);
  const islands = [];
  for (let seed = 0; seed < weldedTriangles.length; seed += 1) {
    if (islandByTriangle[seed] >= 0) {
      continue;
    }
    const islandId = islands.length;
    const island = { islandId, triangleIndexes: [], accumulatedNormal: [0, 0, 0], area: 0 };
    const queue = [seed];
    islandByTriangle[seed] = islandId;
    while (queue.length > 0) {
      const triangleIndex = queue.shift();
      island.triangleIndexes.push(triangleIndex);
      const area = faceAreas[triangleIndex] > 1e-12 ? faceAreas[triangleIndex] : 1e-12;
      island.accumulatedNormal[0] += faceNormals[triangleIndex][0] * area;
      island.accumulatedNormal[1] += faceNormals[triangleIndex][1] * area;
      island.accumulatedNormal[2] += faceNormals[triangleIndex][2] * area;
      island.area += faceAreas[triangleIndex];
      const islandNormal = normalize3(island.accumulatedNormal, faceNormals[triangleIndex]);
      for (const neighbour of neighboursSorted[triangleIndex]) {
        if (islandByTriangle[neighbour] >= 0) {
          continue;
        }
        if (dot3(faceNormals[neighbour], islandNormal) >= cosineThreshold) {
          islandByTriangle[neighbour] = islandId;
          queue.push(neighbour);
        }
      }
    }
    island.triangleIndexes.sort((left, right) => left - right);
    islands.push(island);
  }
  return { islands, islandByTriangle, weldedTriangles, faceNormals, faceAreas };
}

// ---------------------------------------------------------------------------------------
// Deterministic skyline packing
// ---------------------------------------------------------------------------------------

function skylineTopAt(skyline, x, width) {
  const end = x + width;
  let top = 0;
  for (const segment of skyline) {
    const segmentEnd = segment.x + segment.width;
    if (segmentEnd <= x + 1e-12 || segment.x >= end - 1e-12) {
      continue;
    }
    if (segment.y > top) {
      top = segment.y;
    }
  }
  return top;
}

/**
 * Bottom-left skyline packer into the unit square. Items are sorted by height/width/index so the
 * result only depends on the input rectangles, never on hash-map iteration order.
 *
 * @param {{ index: number, width: number, height: number }[]} items
 * @returns {{ fits: boolean, placements: { index: number, x: number, y: number }[], usedHeight: number }}
 */
function skylinePack(items) {
  const skyline = [{ x: 0, y: 0, width: 1 }];
  const placements = [];
  let usedHeight = 0;
  for (const item of items) {
    if (!(item.height <= 1 + 1e-12) || !(item.width <= 1 + 1e-12)) {
      return { fits: false, placements: [], usedHeight: Infinity };
    }
    let bestX = Infinity;
    let bestY = Infinity;
    for (const segment of skyline) {
      if (segment.x + item.width > 1 + 1e-12) {
        continue;
      }
      const top = skylineTopAt(skyline, segment.x, item.width);
      if (top < bestY - 1e-12 || (Math.abs(top - bestY) <= 1e-12 && segment.x < bestX)) {
        bestY = top;
        bestX = segment.x;
      }
    }
    if (!Number.isFinite(bestY)) {
      return { fits: false, placements: [], usedHeight: Infinity };
    }
    const placedY = bestY + item.height;
    if (placedY > 1 + 1e-12) {
      return { fits: false, placements: [], usedHeight: Infinity };
    }
    placements.push({ index: item.index, x: bestX, y: bestY });
    usedHeight = Math.max(usedHeight, placedY);
    const end = bestX + item.width;
    const nextSkyline = [];
    let inserted = false;
    for (const segment of skyline) {
      const segmentStart = segment.x;
      const segmentEnd = segment.x + segment.width;
      if (segmentEnd <= bestX + 1e-12 || segmentStart >= end - 1e-12) {
        nextSkyline.push(segment);
        continue;
      }
      if (segmentStart < bestX - 1e-12) {
        nextSkyline.push({ x: segmentStart, y: segment.y, width: bestX - segmentStart });
      }
      if (!inserted) {
        nextSkyline.push({ x: bestX, y: placedY, width: item.width });
        inserted = true;
      }
      if (segmentEnd > end + 1e-12) {
        nextSkyline.push({ x: end, y: segment.y, width: segmentEnd - end });
      }
    }
    const merged = [];
    for (const segment of nextSkyline) {
      const previous = merged[merged.length - 1];
      if (previous && previous.y === segment.y && Math.abs(previous.x + previous.width - segment.x) <= 1e-12) {
        previous.width += segment.width;
      } else {
        merged.push({ ...segment });
      }
    }
    skyline.length = 0;
    skyline.push(...merged);
  }
  return { fits: true, placements, usedHeight };
}

function tryPack(rectangles, padding, scale) {
  const items = rectangles.map((rectangle, index) => ({
    index,
    width: rectangle.width * scale + 2 * padding,
    height: rectangle.height * scale + 2 * padding,
  }));
  for (const item of items) {
    if (!(item.width <= 1 + 1e-12) || !(item.height <= 1 + 1e-12)) {
      return { fits: false, placements: [], usedHeight: Infinity, scale };
    }
  }
  items.sort((left, right) => right.height - left.height || right.width - left.width || left.index - right.index);
  const packed = skylinePack(items);
  return { ...packed, scale };
}

/**
 * Find the largest uniform scale that packs every rectangle into the unit square.
 *
 * @param {{ width: number, height: number }[]} rectangles
 * @param {number} padding normalized gutter on every side
 * @param {number} [maxScale]
 * @returns {{ fits: boolean, scale: number, placements: { index: number, x: number, y: number }[], usedHeight: number, paddingReduced: boolean }}
 */
function packRectangles(rectangles, padding, maxScale = Infinity) {
  const totalArea = rectangles.reduce((total, rectangle) => total + rectangle.width * rectangle.height, 0);
  if (Number.isFinite(maxScale)) {
    const atMaximum = tryPack(rectangles, padding, maxScale);
    if (atMaximum.fits) {
      return { ...atMaximum, paddingReduced: false };
    }
  }
  let low = 0;
  let high;
  if (Number.isFinite(maxScale)) {
    high = maxScale;
  } else {
    high = Math.max(1e-6, Math.sqrt(1 / Math.max(totalArea, 1e-12)) * 2);
    let attempts = 0;
    while (tryPack(rectangles, padding, high).fits && attempts < 48) {
      high *= 1.7;
      attempts += 1;
    }
  }
  for (let iteration = 0; iteration < 32; iteration += 1) {
    const mid = (low + high) / 2;
    if (tryPack(rectangles, padding, mid).fits) {
      low = mid;
    } else {
      high = mid;
    }
  }
  if (low > 0) {
    return { ...tryPack(rectangles, padding, low), paddingReduced: false };
  }
  // The gutter alone does not fit: drop the gutter rather than emit an unusable atlas.
  const withoutPadding = packRectangles(rectangles, 0, maxScale);
  return { ...withoutPadding, paddingReduced: true };
}

// ---------------------------------------------------------------------------------------
// op.uv.smart_unwrap
// ---------------------------------------------------------------------------------------

function islandFrame(normal) {
  const absX = Math.abs(normal[0]);
  const absY = Math.abs(normal[1]);
  const absZ = Math.abs(normal[2]);
  const reference = absX <= absY && absX <= absZ ? [1, 0, 0] : absY <= absZ ? [0, 1, 0] : [0, 0, 1];
  const axisU = normalize3(cross3(normal, reference), [1, 0, 0]);
  const axisV = normalize3(cross3(normal, axisU), [0, 1, 0]);
  return { axisU, axisV };
}

function uvAreaOf(mesh, uvStream) {
  let area = 0;
  for (const triangle of mesh.indices) {
    const a = uvStream[triangle[0]];
    const b = uvStream[triangle[1]];
    const c = uvStream[triangle[2]];
    if (!a || !b || !c) {
      continue;
    }
    area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5;
  }
  return area;
}

/**
 * Unwrap one mesh: cluster, project, pack, and rebuild the vertex streams so every island owns
 * its own vertices (a UV unwrap legitimately splits vertices along island borders).
 *
 * @param {object} mesh
 * @param {{ angleThresholdDegrees: number, padding: number, targetChannel: number }} options
 * @returns {{ mesh: object, stats: object }}
 */
/**
 * Cluster and project one mesh into island records (no packing yet, so a multi-primitive asset
 * can be packed into a single shared atlas — every glTF primitive samples the same texture).
 *
 * @param {object} mesh
 * @param {number} angleThresholdDegrees
 * @returns {object[]}
 */
function planMeshIslands(mesh, angleThresholdDegrees) {
  const { islands, weldedTriangles, faceNormals, faceAreas } = clusterIslandsByAngle(
    mesh,
    angleThresholdDegrees,
  );
  const weld = buildPositionWeld(mesh);
  return islands.map((island) => {
    let accumulated = [0, 0, 0];
    for (const triangleIndex of island.triangleIndexes) {
      const area = faceAreas[triangleIndex] > 1e-12 ? faceAreas[triangleIndex] : 1e-12;
      accumulated = [
        accumulated[0] + faceNormals[triangleIndex][0] * area,
        accumulated[1] + faceNormals[triangleIndex][1] * area,
        accumulated[2] + faceNormals[triangleIndex][2] * area,
      ];
    }
    const normal = normalize3(accumulated, [0, 1, 0]);
    const { axisU, axisV } = islandFrame(normal);
    const corners = new Map();
    const min = [Infinity, Infinity];
    const max = [-Infinity, -Infinity];
    for (const triangleIndex of island.triangleIndexes) {
      const triangle = weldedTriangles[triangleIndex];
      const cornerUvs = new Array(3);
      for (let corner = 0; corner < 3; corner += 1) {
        const position = weld.weldedPositions[triangle[corner]];
        const u = dot3(position, axisU);
        const v = dot3(position, axisV);
        cornerUvs[corner] = [u, v];
        min[0] = Math.min(min[0], u);
        min[1] = Math.min(min[1], v);
        max[0] = Math.max(max[0], u);
        max[1] = Math.max(max[1], v);
      }
      corners.set(triangleIndex, cornerUvs);
    }
    if (!Number.isFinite(min[0])) {
      min[0] = 0;
      min[1] = 0;
      max[0] = 0;
      max[1] = 0;
    }
    return {
      triangleIndexes: island.triangleIndexes,
      corners,
      min,
      width: max[0] - min[0],
      height: max[1] - min[1],
    };
  });
}

/**
 * Rebuild one mesh's streams from its island plan and the atlas placements. Every island owns
 * its own vertices, which is what a UV unwrap is allowed to do along island borders.
 *
 * @param {object} mesh
 * @param {object[]} plan
 * @param {number[]} globalIds atlas rectangle id per island
 * @param {Map<number, {x: number, y: number}>} placementByGlobalId
 * @param {{ padding: number, atlasScale: number, targetChannel: number }} options
 * @returns {{ mesh: object, stats: object }}
 */
function buildUnwrappedMesh(mesh, plan, globalIds, placementByGlobalId, options) {
  const outputByKey = new Map();
  const positions = [];
  const normals = mesh.normals ? [] : null;
  const uvs = options.targetChannel === 0 || mesh.uvs ? [] : null;
  const uv1s = options.targetChannel === 1 || mesh.uv1s ? [] : null;
  const colors = mesh.colors ? [] : null;
  const sourceTangents = options.targetChannel === 1 && mesh.tangents ? mesh.tangents : null;
  const tangents = sourceTangents ? [] : null;
  const indices = [];
  for (let islandId = 0; islandId < plan.length; islandId += 1) {
    const projection = plan[islandId];
    const placement = placementByGlobalId.get(globalIds[islandId]) ?? { x: 0, y: 0 };
    for (const triangleIndex of projection.triangleIndexes) {
      const originalTriangle = mesh.indices[triangleIndex];
      const cornerUvs = projection.corners.get(triangleIndex);
      const outputTriangle = new Array(3);
      for (let corner = 0; corner < 3; corner += 1) {
        const originalVertex = originalTriangle[corner];
        const key = `${originalVertex}:${islandId}`;
        let outputIndex = outputByKey.get(key);
        if (outputIndex === undefined) {
          outputIndex = positions.length;
          outputByKey.set(key, outputIndex);
          const position = mesh.positions[originalVertex];
          positions.push([round6(position[0]), round6(position[1]), round6(position[2])]);
          if (normals) {
            const normal = mesh.normals[originalVertex] ?? [0, 1, 0];
            normals.push([round6(normal[0]), round6(normal[1]), round6(normal[2])]);
          }
          const rawU = cornerUvs[corner][0] - projection.min[0];
          const rawV = cornerUvs[corner][1] - projection.min[1];
          const finalU = clamp01(placement.x + options.padding + rawU * options.atlasScale);
          const finalV = clamp01(placement.y + options.padding + rawV * options.atlasScale);
          if (options.targetChannel === 0) {
            uvs.push([round6(finalU), round6(finalV)]);
          } else if (uvs) {
            const uv = mesh.uvs[originalVertex] ?? [0, 0];
            uvs.push([round6(uv[0]), round6(uv[1])]);
          }
          if (options.targetChannel === 1) {
            uv1s.push([round6(finalU), round6(finalV)]);
          } else if (uv1s) {
            const uv1 = mesh.uv1s[originalVertex] ?? [0, 0];
            uv1s.push([round6(uv1[0]), round6(uv1[1])]);
          }
          if (colors) {
            const color = mesh.colors[originalVertex] ?? [1, 1, 1, 1];
            colors.push([round6(color[0]), round6(color[1]), round6(color[2]), round6(color[3])]);
          }
          if (tangents) {
            const tangent = sourceTangents[originalVertex] ?? [1, 0, 0, 1];
            tangents.push([round6(tangent[0]), round6(tangent[1]), round6(tangent[2]), tangent[3] < 0 ? -1 : 1]);
          }
        }
        outputTriangle[corner] = outputIndex;
      }
      indices.push(outputTriangle);
    }
  }
  const rebuilt = {
    ...mesh,
    positions,
    normals,
    uvs,
    uv1s,
    colors,
    tangents: tangents ?? null,
    indices,
  };
  const rebuiltTangents = options.targetChannel === 0 ? rebuildMeshTangents(rebuilt) : null;
  const finalMesh = rebuiltTangents ? { ...rebuilt, tangents: rebuiltTangents } : rebuilt;
  // Coverage must describe the channel this operator actually wrote; reporting UV0 while the
  // atlas landed in UV1 would silently lie to the D3 report and to the invariant gate.
  const targetStream = options.targetChannel === 0 ? finalMesh.uvs : finalMesh.uv1s;
  const coverage = targetStream ? uvAreaOf(finalMesh, targetStream) : 0;
  let outOfBoundsCount = 0;
  for (const stream of [finalMesh.uvs, finalMesh.uv1s]) {
    if (!stream) {
      continue;
    }
    for (const uv of stream) {
      if (uv[0] < -1e-6 || uv[0] > 1 + 1e-6 || uv[1] < -1e-6 || uv[1] > 1 + 1e-6) {
        outOfBoundsCount += 1;
      }
    }
  }
  return {
    mesh: finalMesh,
    stats: {
      islandCount: plan.length,
      uvCoverageRatio: round6(coverage),
      outOfBoundsCount,
      vertexCountBefore: mesh.positions.length,
      vertexCountAfter: positions.length,
    },
  };
}

/**
 * `op.uv.smart_unwrap`
 *
 * All primitives of the asset are packed into one shared atlas because every glTF primitive
 * samples the same texture; per-mesh atlases would overlap and bleed into each other.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function smartUnwrap({ state, params }) {
  const next = cloneAssetState(state);
  const padding = params.paddingPixels / params.resolution;
  const plans = next.meshes.map((mesh) => planMeshIslands(mesh, params.angleThresholdDegrees));
  const rectangles = [];
  const globalIds = plans.map((plan) =>
    plan.map((island) => {
      const id = rectangles.length;
      rectangles.push({ width: island.width, height: island.height });
      return id;
    }),
  );
  const packed = packRectangles(rectangles, padding, Infinity);
  const placementByGlobalId = new Map(packed.placements.map((placement) => [placement.index, placement]));
  const meshStats = [];
  next.meshes = next.meshes.map((mesh, meshIndex) => {
    const result = buildUnwrappedMesh(mesh, plans[meshIndex], globalIds[meshIndex], placementByGlobalId, {
      padding,
      atlasScale: packed.scale,
      targetChannel: params.targetChannel,
    });
    meshStats.push({ name: mesh.name, ...result.stats, atlasScale: round6(packed.scale) });
    return result.mesh;
  });
  return {
    state: next,
    stats: {
      targetChannel: params.targetChannel,
      angleThresholdDegrees: params.angleThresholdDegrees,
      paddingPixels: params.paddingPixels,
      resolution: params.resolution,
      islandCount: meshStats.reduce((total, entry) => total + entry.islandCount, 0),
      uvCoverageRatio: round6(meshStats.reduce((total, entry) => total + entry.uvCoverageRatio, 0)),
      outOfBoundsCount: meshStats.reduce((total, entry) => total + entry.outOfBoundsCount, 0),
      atlasScale: round6(packed.scale),
      paddingFraction: round6(padding),
      paddingReduced: packed.paddingReduced,
      meshes: meshStats,
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.uv.normalize_texel_density
// ---------------------------------------------------------------------------------------

function triangleWorldArea(mesh, triangle) {
  const a = mesh.positions[triangle[0]];
  const b = mesh.positions[triangle[1]];
  const c = mesh.positions[triangle[2]];
  const normalVector = cross3(subtract3(b, a), subtract3(c, a));
  return Math.hypot(normalVector[0], normalVector[1], normalVector[2]) * 0.5;
}

/**
 * Real texel density of one mesh: total UV area (in texels) over total 3D surface area (in m^2),
 * square-rooted to `texelsPerMeter`.
 *
 * @param {object} mesh
 * @param {number[][] | null} uvStream
 * @param {number} textureSize
 * @returns {{ worldArea: number, uvArea: number, texelsPerMeter: number }}
 */
export function measureMeshTexelDensity(mesh, uvStream, textureSize) {
  let worldArea = 0;
  let uvArea = 0;
  for (const triangle of mesh.indices) {
    worldArea += triangleWorldArea(mesh, triangle);
    const a = uvStream?.[triangle[0]];
    const b = uvStream?.[triangle[1]];
    const c = uvStream?.[triangle[2]];
    if (!a || !b || !c) {
      continue;
    }
    uvArea += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5;
  }
  const texelsPerMeter = worldArea > 1e-12 ? Math.sqrt((uvArea * textureSize * textureSize) / worldArea) : 0;
  return { worldArea, uvArea, texelsPerMeter };
}

/**
 * @param {object} state
 * @param {{ targetChannel?: number, textureSize?: number }} [options]
 * @returns {{ worldArea: number, uvArea: number, texelsPerMeter: number, variance: number, meshes: object[] }}
 */
export function measureAssetTexelDensity(state, options = {}) {
  const targetChannel = options.targetChannel ?? 0;
  const textureSize = options.textureSize ?? 512;
  const meshes = state.meshes.map((mesh) => {
    const stream = targetChannel === 0 ? mesh.uvs : mesh.uv1s;
    const measured = measureMeshTexelDensity(mesh, stream, textureSize);
    return { name: mesh.name, ...measured };
  });
  const worldArea = meshes.reduce((total, entry) => total + entry.worldArea, 0);
  const uvArea = meshes.reduce((total, entry) => total + entry.uvArea, 0);
  const texelsPerMeter = worldArea > 1e-12 ? Math.sqrt((uvArea * textureSize * textureSize) / worldArea) : 0;
  const variance =
    meshes.length === 0
      ? 0
      : meshes.reduce((total, entry) => total + (entry.texelsPerMeter - texelsPerMeter) ** 2, 0) / meshes.length;
  return { worldArea, uvArea, texelsPerMeter, variance, meshes };
}

/**
 * Split a mesh's triangles into islands that are continuous in *UV space*: two neighbours share
 * an island only when the UV of both shared welded vertices matches.
 *
 * @param {object} mesh
 * @param {number[][] | null} uvStream
 * @returns {number[][]} triangle index groups
 */
function splitUvIslands(mesh, uvStream) {
  const weld = buildPositionWeld(mesh);
  const weldedTriangles = mesh.indices.map((triangle) => triangle.map((vertex) => weld.weldIndexOf[vertex]));
  const edgeFaces = buildTriangleAdjacency(weldedTriangles);
  const parent = new Int32Array(mesh.indices.length);
  for (let index = 0; index < parent.length; index += 1) {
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
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) {
      parent[rightRoot] = leftRoot;
    }
  };
  for (const faces of edgeFaces.values()) {
    if (faces.length !== 2) {
      continue;
    }
    const [first, second] = faces;
    const firstWelded = weldedTriangles[first.triangleIndex];
    const secondWelded = weldedTriangles[second.triangleIndex];
    // Both triangles are indexed by the *same* welded endpoints: the shared edge is stored in
    // opposite winding per face, so `second.from`/`second.to` are `first.to`/`first.from`. Using
    // the second face's own record would compare UV(u) against UV(v) and shatter every triangle
    // into its own island.
    const firstCornerFrom = firstWelded.indexOf(first.from);
    const firstCornerTo = firstWelded.indexOf(first.to);
    const secondCornerFrom = secondWelded.indexOf(first.from);
    const secondCornerTo = secondWelded.indexOf(first.to);
    if (firstCornerFrom < 0 || firstCornerTo < 0 || secondCornerFrom < 0 || secondCornerTo < 0) {
      continue;
    }
    const firstUvFrom = uvStream[mesh.indices[first.triangleIndex][firstCornerFrom]];
    const firstUvTo = uvStream[mesh.indices[first.triangleIndex][firstCornerTo]];
    const secondUvFrom = uvStream[mesh.indices[second.triangleIndex][secondCornerFrom]];
    const secondUvTo = uvStream[mesh.indices[second.triangleIndex][secondCornerTo]];
    if (
      uvKey(firstUvFrom) === uvKey(secondUvFrom) &&
      uvKey(firstUvTo) === uvKey(secondUvTo)
    ) {
      union(first.triangleIndex, second.triangleIndex);
    }
  }
  const groups = new Map();
  for (let triangleIndex = 0; triangleIndex < mesh.indices.length; triangleIndex += 1) {
    const root = find(triangleIndex);
    const group = groups.get(root) ?? [];
    group.push(triangleIndex);
    groups.set(root, group);
  }
  return [...groups.values()];
}

function planUvIslands(mesh, stream, desiredScale) {
  const groups = splitUvIslands(mesh, stream);
  return groups.map((triangleIndexes) => {
    const coords = new Map();
    const min = [Infinity, Infinity];
    const max = [-Infinity, -Infinity];
    for (const triangleIndex of triangleIndexes) {
      const triangle = mesh.indices[triangleIndex];
      const cornerUvs = triangle.map((vertex) => stream[vertex]);
      coords.set(triangleIndex, cornerUvs);
      for (const uv of cornerUvs) {
        min[0] = Math.min(min[0], uv[0]);
        min[1] = Math.min(min[1], uv[1]);
        max[0] = Math.max(max[0], uv[0]);
        max[1] = Math.max(max[1], uv[1]);
      }
    }
    if (!Number.isFinite(min[0])) {
      min[0] = 0;
      min[1] = 0;
      max[0] = 0;
      max[1] = 0;
    }
    return {
      triangleIndexes,
      coords,
      min,
      width: (max[0] - min[0]) * desiredScale,
      height: (max[1] - min[1]) * desiredScale,
    };
  });
}

function applyUvNormalization(mesh, plan, globalIds, placementByGlobalId, options) {
  const channel = options.targetChannel;
  const stream = channel === 0 ? mesh.uvs : mesh.uv1s;
  const nextStream = stream.map((uv) => [uv[0], uv[1]]);
  let pinchedVertexCount = 0;
  const assigned = new Set();
  for (let islandIndex = 0; islandIndex < plan.length; islandIndex += 1) {
    const island = plan[islandIndex];
    const placement = placementByGlobalId.get(globalIds[islandIndex]) ?? { x: 0, y: 0 };
    for (const [triangleIndex, cornerUvs] of island.coords) {
      const triangle = mesh.indices[triangleIndex];
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = triangle[corner];
        const uv = cornerUvs[corner];
        const mapped = [
          round6(
            clamp01(placement.x + options.padding + (uv[0] - island.min[0]) * options.desiredScale * options.atlasScale),
          ),
          round6(
            clamp01(placement.y + options.padding + (uv[1] - island.min[1]) * options.desiredScale * options.atlasScale),
          ),
        ];
        if (assigned.has(vertex) && uvKey(nextStream[vertex]) !== uvKey(mapped)) {
          pinchedVertexCount += 1;
        }
        nextStream[vertex] = mapped;
        assigned.add(vertex);
      }
    }
  }
  const after = measureMeshTexelDensity(mesh, nextStream, options.textureSize);
  let outOfBoundsCount = 0;
  for (const uv of nextStream) {
    if (uv[0] < -1e-6 || uv[0] > 1 + 1e-6 || uv[1] < -1e-6 || uv[1] > 1 + 1e-6) {
      outOfBoundsCount += 1;
    }
  }
  const nextMesh = channel === 0 ? { ...mesh, uvs: nextStream } : { ...mesh, uv1s: nextStream };
  const tangents = channel === 0 ? rebuildMeshTangents(nextMesh) : null;
  const finalMesh = tangents ? { ...nextMesh, tangents } : nextMesh;
  return {
    mesh: finalMesh,
    stats: {
      islandCount: plan.length,
      texelsPerMeterAfter: round6(after.texelsPerMeter),
      outOfBoundsCount,
      pinchedVertexCount,
      vertexCount: finalMesh.positions.length,
    },
  };
}

/**
 * `op.uv.normalize_texel_density`
 *
 * Every primitive shares one atlas: the islands of all meshes are packed together, so a
 * multi-material asset keeps a single coherent texel density instead of overlapping atlases.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function normalizeTexelDensity({ state, params }) {
  const next = cloneAssetState(state);
  const channel = params.targetChannel;
  const padding = params.paddingPixels / params.textureSize;
  const before = measureAssetTexelDensity(next, {
    targetChannel: channel,
    textureSize: params.textureSize,
  });
  if (!(before.texelsPerMeter > 1e-9)) {
    throw new Error(
      `The TEXCOORD_${channel} layout has zero UV area; run op.uv.smart_unwrap for that channel first`,
    );
  }
  const desiredScale = params.targetTexelsPerMeter / before.texelsPerMeter;
  const plans = next.meshes.map((mesh) => {
    const stream = channel === 0 ? mesh.uvs : mesh.uv1s;
    if (!stream) {
      throw new Error(
        `Mesh "${mesh.name}" has no TEXCOORD_${channel}; run op.uv.smart_unwrap for that channel first`,
      );
    }
    return planUvIslands(mesh, stream, desiredScale);
  });
  const rectangles = [];
  const globalIds = plans.map((plan) =>
    plan.map((island) => {
      const id = rectangles.length;
      rectangles.push({ width: island.width, height: island.height });
      return id;
    }),
  );
  const packed = packRectangles(rectangles, padding, 1);
  const placementByGlobalId = new Map(packed.placements.map((placement) => [placement.index, placement]));
  const meshStats = [];
  next.meshes = next.meshes.map((mesh, meshIndex) => {
    const result = applyUvNormalization(mesh, plans[meshIndex], globalIds[meshIndex], placementByGlobalId, {
      targetChannel: channel,
      padding,
      desiredScale,
      atlasScale: packed.scale,
      textureSize: params.textureSize,
    });
    meshStats.push({ name: mesh.name, ...result.stats });
    return result.mesh;
  });
  const after = measureAssetTexelDensity(next, {
    targetChannel: channel,
    textureSize: params.textureSize,
  });
  const achieved = after.texelsPerMeter;
  const target = params.targetTexelsPerMeter;
  return {
    state: next,
    stats: {
      targetChannel: channel,
      textureSize: params.textureSize,
      targetTexelsPerMeter: round6(target),
      texelsPerMeterBefore: round6(before.texelsPerMeter),
      texelsPerMeterAfter: round6(achieved),
      densityDriftRatio: round6(target > 0 ? achieved / target : 0),
      achievedTarget: Math.abs(achieved - target) <= Math.max(0.01 * target, 1e-6),
      desiredScale: round6(desiredScale),
      appliedScale: round6(desiredScale * packed.scale),
      atlasScale: round6(packed.scale),
      varianceBefore: round6(before.variance),
      varianceAfter: round6(after.variance),
      outOfBoundsCount: meshStats.reduce((total, entry) => total + entry.outOfBoundsCount, 0),
      pinchedVertexCount: meshStats.reduce((total, entry) => total + entry.pinchedVertexCount, 0),
      islandCount: meshStats.reduce((total, entry) => total + entry.islandCount, 0),
      paddingReduced: packed.paddingReduced,
      meshes: meshStats,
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
 * Register the UV operators against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerUvUnwrapperOperators(router) {
  registerBuiltin(router, 'op.uv.smart_unwrap', smartUnwrap);
  registerBuiltin(router, 'op.uv.normalize_texel_density', normalizeTexelDensity);
  return router;
}

export const UV_UNWRAPPER_OPERATOR_IDS = Object.freeze([
  'op.uv.smart_unwrap',
  'op.uv.normalize_texel_density',
]);