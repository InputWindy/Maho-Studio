/**
 * `scene_cooccurrence` — distill the REAL co-occurrence statistics of the source scene.
 *
 * A scene agent that has never seen the level has to guess what stands next to what. This module
 * replaces that guess with measurement: it walks the source project's `world_scene_manifest.json`
 * (the factory terrain is 8,722 mesh instances, 601 lights, 1,704 decals and 154 emitters) and
 * publishes, per library asset:
 *
 *   - the Top-K neighbour assets inside a `radiusMeters` sphere, with the number of co-occurring
 *     instance pairs, the median ground distance and the median height difference;
 *   - for every `Lighting` asset, the distribution of the REAL light components placed near it
 *     (light type, intensity, unit, attenuation radius, shadow ratio, mean colour);
 *   - for every decal material, the surfaces it is actually projected onto plus its median projected
 *     size and depth.
 *
 * WHY A SPATIAL GRID AND NOT A DOUBLE LOOP
 *   A brute-force pass over 8,722 instances is 38 million distance tests per radius and grows
 *   quadratically with the level. The instances are bucketed into cubic cells of exactly the search
 *   radius, so each query only looks at the 27 neighbouring cells: the pass is O(N x local density)
 *   and finishes in well under a second while producing exactly the same pairs a brute-force scan
 *   would. Determinism is preserved because every output list is explicitly sorted.
 *
 * WHAT IS NEVER WRITTEN
 *   No absolute path, no drive letter, no manifest path outside the source root and no host name: the
 *   document only ever carries repository-relative POSIX strings, so it can be committed and synced.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import {
  assertNoMachinePath,
  canonicalJsonFile,
  joinPosix,
  roundTo,
  sortStrings,
} from './canonical_json.mjs';
import { readJsonIfExists } from '../../core/catalog_view.mjs';

export const SCENE_CO_OCCURRENCE_SCHEMA = 'maho.scene_cooccurrence/v1';
export const SCENE_CO_OCCURRENCE_TYPE = 'FMahoSceneCoOccurrence';
export const SCENE_CO_OCCURRENCE_VERSION = 1;

/** The radius a scene agent should assume when it asks "what belongs next to this". */
export const DEFAULT_RADIUS_METERS = 3.5;
export const DEFAULT_MAX_NEIGHBORS_PER_ASSET = 6;
/** Decals are projected onto a nearby surface, so their useful radius is smaller than a prop's. */
export const DEFAULT_DECAL_NEIGHBOR_RADIUS_METERS = 2.5;
/** A practical light illuminates further than a prop stands from its neighbour. */
export const DEFAULT_LIGHT_NEIGHBOR_RADIUS_METERS = 7;

/** @param {unknown} value */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {number[] | null} position */
function isVector3(position) {
  return (
    Array.isArray(position) &&
    position.length === 3 &&
    isFiniteNumber(Number(position[0])) &&
    isFiniteNumber(Number(position[1])) &&
    isFiniteNumber(Number(position[2]))
  );
}

/**
 * Turn any asset-facing name into a stable lowercase identifier fragment.
 *
 * @param {string} value
 * @returns {string}
 */
export function sceneNameSlug(value) {
  const slug = String(value ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug.length > 0 ? slug : 'unnamed';
}

/**
 * Locate the world scene manifest of a source project.
 *
 * Accepts an in-memory manifest (handy for tests and for callers that already parsed it), an
 * explicit path, or nothing at all — in which case the standard MahoUEBridge layout
 * (`<source>/Content/Worlds/<World>/world_scene_manifest.json`) is scanned in code-point order.
 *
 * @param {{ sourceDirectory?: string | null, manifest?: object | string | null }} input
 * @returns {{ manifest: object, manifestRelativePath: string, manifestAbsolutePath: string | null }}
 */
export function resolveSceneManifest(input = {}) {
  if (input.manifest !== null && input.manifest !== undefined && typeof input.manifest === 'object') {
    return {
      manifest: input.manifest,
      manifestRelativePath: 'world_scene_manifest.json',
      manifestAbsolutePath: null,
    };
  }
  const sourceDirectory =
    typeof input.sourceDirectory === 'string' && input.sourceDirectory.length > 0
      ? resolve(input.sourceDirectory)
      : null;
  const readManifest = (absolutePath) => {
    const manifest = JSON.parse(readFileSync(absolutePath, 'utf8'));
    if (manifest === null || typeof manifest !== 'object') {
      throw new Error('the world scene manifest is not a JSON object');
    }
    const relativePath = sourceDirectory === null
      ? 'world_scene_manifest.json'
      : portableRelative(sourceDirectory, absolutePath);
    return { manifest, manifestRelativePath: relativePath, manifestAbsolutePath: absolutePath };
  };
  if (typeof input.manifest === 'string' && input.manifest.length > 0) {
    const candidates = [
      resolve(input.manifest),
      sourceDirectory === null ? null : join(sourceDirectory, ...input.manifest.split(/[\\/]+/)),
    ].filter((candidate) => typeof candidate === 'string');
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return readManifest(candidate);
      }
    }
    throw new Error('the explicit scene manifest does not exist');
  }
  if (sourceDirectory === null) {
    throw new Error('extractSceneCoOccurrence requires a sourceDirectory or an in-memory manifest');
  }
  const worldsDirectory = join(sourceDirectory, 'Content', 'Worlds');
  if (existsSync(worldsDirectory)) {
    for (const worldName of sortStrings(readdirSync(worldsDirectory))) {
      const candidate = join(worldsDirectory, worldName, 'world_scene_manifest.json');
      if (existsSync(candidate)) {
        return readManifest(candidate);
      }
    }
  }
  const recursive = findManifestRecursively(sourceDirectory);
  if (recursive !== null) {
    return readManifest(recursive);
  }
  throw new Error('no world_scene_manifest.json was found under the source directory');
}

/** @param {string} root @param {string} absolutePath */
function portableRelative(root, absolutePath) {
  const normalizedRoot = resolve(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedTarget = resolve(absolutePath).replace(/\\/g, '/');
  if (normalizedTarget.startsWith(`${normalizedRoot}/`)) {
    return normalizedTarget.slice(normalizedRoot.length + 1);
  }
  return 'world_scene_manifest.json';
}

/**
 * Depth-first search for a manifest, bounded to four levels so a stray source tree cannot walk the
 * whole disk.
 *
 * @param {string} directory
 * @returns {string | null}
 */
function findManifestRecursively(directory) {
  const queue = [{ path: directory, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current.depth > 4) {
      continue;
    }
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of sortEntries(entries)) {
      const absolute = join(current.path, entry.name);
      if (entry.isFile() && entry.name === 'world_scene_manifest.json') {
        return absolute;
      }
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
        queue.push({ path: absolute, depth: current.depth + 1 });
      }
    }
  }
  return null;
}

/** @param {import('node:fs').Dirent[]} entries */
function sortEntries(entries) {
  return [...entries].sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) {
      return left.isDirectory() ? 1 : -1;
    }
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
}

// ── spatial grid ────────────────────────────────────────────────────────────────────────────

/**
 * A cubic-cell spatial hash. Cells are exactly one search radius wide, so a query touches at most
 * 27 cells and the whole pass stays linear in the number of points.
 */
export class SpatialGrid {
  /**
   * @param {{ cellSizeMeters: number }} input
   */
  constructor(input) {
    const cellSize = Number(input?.cellSizeMeters);
    if (!isFiniteNumber(cellSize) || cellSize <= 0) {
      throw new RangeError('SpatialGrid requires a positive cellSizeMeters');
    }
    this.cellSizeMeters = cellSize;
    this.cells = new Map();
    this.pointCount = 0;
  }

  /** @param {number} axis */
  #cellIndex(axis) {
    return Math.floor(axis / this.cellSizeMeters);
  }

  /** @param {number} x @param {number} y @param {number} z */
  #key(x, y, z) {
    return `${x},${y},${z}`;
  }

  /**
   * @param {number[]} position
   * @param {*} payload
   */
  insert(position, payload) {
    const key = this.#key(
      this.#cellIndex(position[0]),
      this.#cellIndex(position[1]),
      this.#cellIndex(position[2]),
    );
    let bucket = this.cells.get(key);
    if (bucket === undefined) {
      bucket = [];
      this.cells.set(key, bucket);
    }
    bucket.push({ position, payload });
    this.pointCount += 1;
  }

  /**
   * Every payload within `radiusMeters` of `position` (including the cell the point sits in).
   *
   * The scan range is derived from the radius and the cell size, so a query is exact even when the
   * caller asks for a radius wider than the cell it built the grid with.
   *
   * @param {number[]} position
   * @param {number} radiusMeters
   * @returns {Array<{ position: number[], payload: *, distanceMeters: number, deltaYMeters: number }>}
   */
  queryRadius(position, radiusMeters) {
    const centerX = this.#cellIndex(position[0]);
    const centerY = this.#cellIndex(position[1]);
    const centerZ = this.#cellIndex(position[2]);
    const radiusSquared = radiusMeters * radiusMeters;
    const range = Math.max(1, Math.ceil(radiusMeters / this.cellSizeMeters - 1e-9));
    const matches = [];
    for (let offsetX = -range; offsetX <= range; offsetX += 1) {
      for (let offsetY = -range; offsetY <= range; offsetY += 1) {
        for (let offsetZ = -range; offsetZ <= range; offsetZ += 1) {
          const bucket = this.cells.get(
            this.#key(centerX + offsetX, centerY + offsetY, centerZ + offsetZ),
          );
          if (bucket === undefined) {
            continue;
          }
          for (const point of bucket) {
            const deltaX = point.position[0] - position[0];
            const deltaY = point.position[1] - position[1];
            const deltaZ = point.position[2] - position[2];
            const squared = deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ;
            if (squared > radiusSquared) {
              continue;
            }
            matches.push({
              position: point.position,
              payload: point.payload,
              distanceMeters: Math.sqrt(squared),
              deltaYMeters: deltaY,
            });
          }
        }
      }
    }
    return matches;
  }

  /**
   * Distance to the closest payload, or `Infinity` when the grid is empty.
   *
   * @param {number[]} position
   * @param {number} maximumRadiusMeters
   * @returns {{ payload: *, distanceMeters: number } | null}
   */
  queryNearest(position, maximumRadiusMeters) {
    const matches = this.queryRadius(position, maximumRadiusMeters);
    let best = null;
    for (const match of matches) {
      if (best === null || match.distanceMeters < best.distanceMeters) {
        best = match;
      }
    }
    return best === null ? null : { payload: best.payload, distanceMeters: best.distanceMeters };
  }
}

// ── statistics helpers ──────────────────────────────────────────────────────────────────────

/**
 * Median of a numeric array. Copies into a `Float64Array` so the caller's array is untouched and the
 * sort is numeric rather than lexicographic.
 *
 * @param {number[]} values
 * @returns {number}
 */
export function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  const sorted = Float64Array.from(values).sort();
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) {
    return sorted[middle];
  }
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Median of an array of 3-component vectors, per component.
 *
 * @param {number[][]} vectors
 * @returns {number[]}
 */
export function medianVector3(vectors) {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    return [0, 0, 0];
  }
  return [0, 1, 2].map((axis) => medianOf(vectors.map((vector) => Number(vector[axis]))));
}

/** @param {Record<string, number>} counts */
function sortedCounts(counts) {
  const output = {};
  for (const key of sortStrings(Object.keys(counts))) {
    if (counts[key] > 0) {
      output[key] = counts[key];
    }
  }
  return output;
}

/**
 * The most frequent key of a count table, ties broken by code-point order.
 *
 * @param {Record<string, number>} counts
 * @returns {string | null}
 */
function dominantKey(counts) {
  let best = null;
  for (const key of sortStrings(Object.keys(counts))) {
    if (counts[key] <= 0) {
      continue;
    }
    if (best === null || counts[key] > counts[best]) {
      best = key;
    }
  }
  return best;
}

/** @param {string} key @param {Record<string, number>} counts */
function bump(counts, key) {
  const normalized = key.length > 0 ? key : 'Unknown';
  counts[normalized] = (counts[normalized] ?? 0) + 1;
}

// ── catalog resolution ──────────────────────────────────────────────────────────────────────

/**
 * Resolve manifest names to library asset ids.
 *
 * @param {object | null} catalogIndex
 * @returns {{
 *   byName: Map<string, { assetId: string, assetName: string, categoryType: string, subCategory: string }>,
 *   byCategoryAndName: Map<string, object>,
 *   assetCount: number,
 *   categoryTypeById: Map<string, string>,
 * }}
 */
export function buildCatalogAssetResolver(catalogIndex) {
  const byName = new Map();
  const byCategoryAndName = new Map();
  const categoryTypeById = new Map();
  const assets = Array.isArray(catalogIndex?.assets) ? catalogIndex.assets : [];
  for (const asset of assets) {
    const assetId = String(asset?.assetId ?? '');
    if (assetId.length === 0) {
      continue;
    }
    const record = {
      assetId,
      assetName: String(asset.assetName ?? ''),
      categoryType: String(asset.categoryType ?? ''),
      subCategory: String(asset.subCategory ?? ''),
    };
    categoryTypeById.set(assetId, record.categoryType);
    const nameKey = record.assetName;
    if (nameKey.length === 0) {
      continue;
    }
    // A name that appears in two categories is ambiguous; the code-point-smallest asset id wins so
    // two runs always agree.
    const existing = byName.get(nameKey);
    if (existing === undefined || assetId < existing.assetId) {
      byName.set(nameKey, record);
    }
    byCategoryAndName.set(`${record.categoryType}|${nameKey}`, record);
  }
  return { byName, byCategoryAndName, assetCount: assets.length, categoryTypeById };
}

// ── the extractor ───────────────────────────────────────────────────────────────────────────

/**
 * Distill the co-occurrence structure of one source scene.
 *
 * @param {{
 *   sourceDirectory?: string | null,
 *   manifest?: object | string | null,
 *   catalogIndex?: object | null,
 *   radiusMeters?: number,
 *   maxNeighborsPerAsset?: number,
 *   decalNeighborRadiusMeters?: number,
 *   lightNeighborRadiusMeters?: number,
 *   stagingDirectory?: string | null,
 *   outputPath?: string | null,
 * }} options
 * @returns {object} a deterministic, path-free co-occurrence document
 */
export function extractSceneCoOccurrence(options = {}) {
  const radiusMeters = normalizePositiveNumber(options.radiusMeters, DEFAULT_RADIUS_METERS);
  const maxNeighborsPerAsset = normalizePositiveInteger(
    options.maxNeighborsPerAsset,
    DEFAULT_MAX_NEIGHBORS_PER_ASSET,
  );
  const decalNeighborRadiusMeters = normalizePositiveNumber(
    options.decalNeighborRadiusMeters,
    DEFAULT_DECAL_NEIGHBOR_RADIUS_METERS,
  );
  const lightNeighborRadiusMeters = normalizePositiveNumber(
    options.lightNeighborRadiusMeters,
    DEFAULT_LIGHT_NEIGHBOR_RADIUS_METERS,
  );
  const located = resolveSceneManifest({
    sourceDirectory: options.sourceDirectory ?? null,
    manifest: options.manifest ?? null,
  });
  const manifest = located.manifest;
  const warnings = [];
  const catalogIndex = options.catalogIndex ?? null;
  const resolver = buildCatalogAssetResolver(catalogIndex);

  // ── Meshes: manifest meshId -> name -> library assetId ──────────────────────────────────
  const meshNameByMeshId = new Map();
  for (const mesh of manifest.meshes ?? []) {
    const meshId = String(mesh?.meshId ?? '');
    const meshName = String(mesh?.meshName ?? '');
    if (meshId.length > 0 && meshName.length > 0) {
      meshNameByMeshId.set(meshId, meshName);
    }
  }

  /**
   * @param {string} meshId
   * @returns {{ assetId: string, assetName: string, categoryType: string, subCategory: string, resolved: boolean } | null}
   */
  const identityForMeshId = (meshId) => {
    const meshName = meshNameByMeshId.get(meshId) ?? null;
    if (meshName === null) {
      return null;
    }
    const matched = resolver.byName.get(meshName);
    if (matched !== undefined) {
      return { ...matched, resolved: true };
    }
    return {
      assetId: `scene_mesh_${sceneNameSlug(meshName)}`,
      assetName: meshName,
      categoryType: 'Unknown',
      subCategory: 'Unknown',
      resolved: false,
    };
  };

  // ── Instances → grid + per-asset index ───────────────────────────────────────────────────
  //
  // Two instance grids: one sized for the pairwise radius and one sized for the (smaller) decal
  // neighbour radius. Keeping each grid's cell size equal to the radius it is queried with means an
  // exact answer with a single ring of 27 cells — no duplicated work, no missed pairs.
  const pairGrid = new SpatialGrid({ cellSizeMeters: radiusMeters });
  const surfaceGrid = new SpatialGrid({ cellSizeMeters: decalNeighborRadiusMeters });
  const lightGrid = new SpatialGrid({ cellSizeMeters: lightNeighborRadiusMeters });
  /** @type {Array<{ assetId: string, assetName: string, categoryType: string, subCategory: string, position: number[], resolved: boolean }>} */
  const points = [];
  let unresolvedInstanceCount = 0;
  let resolvedInstanceCount = 0;
  for (const instance of manifest.instances ?? []) {
    const position = instance?.position;
    if (!isVector3(position)) {
      unresolvedInstanceCount += 1;
      continue;
    }
    const identity = identityForMeshId(String(instance?.meshId ?? ''));
    if (identity === null) {
      unresolvedInstanceCount += 1;
      continue;
    }
    if (identity.resolved) {
      resolvedInstanceCount += 1;
    }
    const point = {
      assetId: identity.assetId,
      assetName: identity.assetName,
      categoryType: identity.categoryType,
      subCategory: identity.subCategory,
      position: [Number(position[0]), Number(position[1]), Number(position[2])],
      resolved: identity.resolved,
    };
    points.push(point);
    pairGrid.insert(point.position, point);
    surfaceGrid.insert(point.position, point);
  }

  // ── Pairwise co-occurrence inside `radiusMeters` ─────────────────────────────────────────
  /** @type {Map<string, Map<string, { coCount: number, distances: number[], deltaYs: number[] }>>} */
  const pairAccumulators = new Map();
  /** @type {Map<string, { assetId: string, assetName: string, categoryType: string, subCategory: string, instanceCount: number }>} */
  const assetRecords = new Map();
  for (const point of points) {
    let record = assetRecords.get(point.assetId);
    if (record === undefined) {
      record = {
        assetId: point.assetId,
        assetName: point.assetName,
        categoryType: point.categoryType,
        subCategory: point.subCategory,
        instanceCount: 0,
      };
      assetRecords.set(point.assetId, record);
    }
    record.instanceCount += 1;
  }
  for (const point of points) {
    let neighbours = pairAccumulators.get(point.assetId);
    if (neighbours === undefined) {
      neighbours = new Map();
      pairAccumulators.set(point.assetId, neighbours);
    }
    for (const match of pairGrid.queryRadius(point.position, radiusMeters)) {
      const neighbour = match.payload;
      if (neighbour.assetId === point.assetId) {
        continue;
      }
      let accumulator = neighbours.get(neighbour.assetId);
      if (accumulator === undefined) {
        accumulator = { coCount: 0, distances: [], deltaYs: [] };
        neighbours.set(neighbour.assetId, accumulator);
      }
      accumulator.coCount += 1;
      accumulator.distances.push(match.distanceMeters);
      accumulator.deltaYs.push(match.deltaYMeters);
    }
  }
  const assetCoOccurrence = [...assetRecords.values()]
    .map((record) => {
      const neighbours = pairAccumulators.get(record.assetId) ?? new Map();
      const neighbourList = [...neighbours.entries()]
        .map(([neighbourAssetId, accumulator]) => {
          const neighbourRecord = assetRecords.get(neighbourAssetId);
          return {
            neighborAssetId: neighbourAssetId,
            neighborName: neighbourRecord?.assetName ?? neighbourAssetId,
            neighborCategoryType: neighbourRecord?.categoryType ?? 'Unknown',
            neighborSubCategory: neighbourRecord?.subCategory ?? 'Unknown',
            coCount: accumulator.coCount,
            medianDistanceMeters: roundTo(medianOf(accumulator.distances), 3),
            medianDeltaYMeters: roundTo(medianOf(accumulator.deltaYs), 3),
          };
        })
        .sort(compareNeighbours)
        .slice(0, maxNeighborsPerAsset);
      return {
        assetId: record.assetId,
        assetName: record.assetName,
        categoryType: record.categoryType,
        subCategory: record.subCategory,
        instanceCount: record.instanceCount,
        neighbors: neighbourList,
      };
    })
    .sort(compareByAssetId);

  // ── Lights: the real fixtures placed near a Lighting asset's instances ───────────────────
  const lightComponents = [];
  const sceneLightTypeCounts = {};
  const sceneLightUnitCounts = {};
  const sceneLightIntensities = [];
  const sceneLightAttenuation = [];
  const sceneLightColors = [];
  let castShadowLightCount = 0;
  for (const light of manifest.lights ?? []) {
    if (!isVector3(light?.position)) {
      continue;
    }
    const position = [Number(light.position[0]), Number(light.position[1]), Number(light.position[2])];
    const intensity = Number(light.intensity);
    const attenuation = Number(light.attenuationRadius);
    const color = isVector3(light.color)
      ? [Number(light.color[0]), Number(light.color[1]), Number(light.color[2])]
      : [1, 1, 1];
    const component = {
      lightType: String(light.lightType ?? 'Unknown'),
      intensityUnitType: String(light.intensityUnit ?? 'Unknown'),
      intensity: Number.isFinite(intensity) ? intensity : 0,
      attenuationRadiusMeters: Number.isFinite(attenuation) ? attenuation : 0,
      castShadow: light.castShadow === true,
      color,
      position,
    };
    lightComponents.push(component);
    lightGrid.insert(position, component);
    bump(sceneLightTypeCounts, component.lightType);
    bump(sceneLightUnitCounts, component.intensityUnitType);
    if (component.intensity > 0) {
      sceneLightIntensities.push(component.intensity);
    }
    if (component.attenuationRadiusMeters > 0) {
      sceneLightAttenuation.push(component.attenuationRadiusMeters);
    }
    sceneLightColors.push(component.color);
    if (component.castShadow) {
      castShadowLightCount += 1;
    }
  }

  const instanceGridByAsset = new Map();
  for (const point of points) {
    let list = instanceGridByAsset.get(point.assetId);
    if (list === undefined) {
      list = [];
      instanceGridByAsset.set(point.assetId, list);
    }
    list.push(point.position);
  }

  const lightingAssetIds = sortStrings(
    [...assetRecords.values()]
      .filter((record) => record.categoryType === 'Lighting')
      .map((record) => record.assetId),
  );
  const lightCompanions = [];
  for (const assetId of lightingAssetIds) {
    const positions = instanceGridByAsset.get(assetId) ?? [];
    const record = assetRecords.get(assetId);
    const lightTypeCounts = {};
    const unitCounts = {};
    const intensitiesByUnit = new Map();
    const attenuations = [];
    const colors = [];
    let shadowCount = 0;
    let sampleCount = 0;
    const seenLights = new Set();
    for (const position of positions) {
      for (const match of lightGrid.queryRadius(position, lightNeighborRadiusMeters)) {
        const light = match.payload;
        if (seenLights.has(light)) {
          continue;
        }
        seenLights.add(light);
        sampleCount += 1;
        bump(lightTypeCounts, light.lightType);
        bump(unitCounts, light.intensityUnitType);
        if (!intensitiesByUnit.has(light.intensityUnitType)) {
          intensitiesByUnit.set(light.intensityUnitType, []);
        }
        intensitiesByUnit.get(light.intensityUnitType).push(light.intensity);
        attenuations.push(light.attenuationRadiusMeters);
        colors.push(light.color);
        if (light.castShadow) {
          shadowCount += 1;
        }
      }
    }
    const dominantUnit = dominantKey(unitCounts);
    const dominantIntensities = dominantUnit === null
      ? []
      : intensitiesByUnit.get(dominantUnit) ?? [];
    lightCompanions.push({
      assetId,
      assetName: record?.assetName ?? assetId,
      instanceCount: positions.length,
      coLightCount: sampleCount,
      lightTypeCounts: sortedCounts(lightTypeCounts),
      dominantLightType: dominantKey(lightTypeCounts),
      intensityUnitTypeCounts: sortedCounts(unitCounts),
      dominantIntensityUnitType: dominantUnit,
      medianIntensity: roundTo(medianOf(dominantIntensities), 3),
      medianAttenuationRadiusMeters: roundTo(medianOf(attenuations), 3),
      castShadowRatio: sampleCount === 0 ? 0 : roundTo(shadowCount / sampleCount, 4),
      avgColorRgb: medianVector3(colors).map((value) => roundTo(value, 4)),
    });
  }
  lightCompanions.sort(compareByAssetId);
  if (lightingAssetIds.length === 0 && lightComponents.length > 0) {
    warnings.push(
      'the catalog index contains no Lighting asset, so per-asset light companions were skipped; the scene-wide light summary is still reported',
    );
  }

  // ── Decals: which surfaces they land on, and how big they really are ─────────────────────
  const materialNameById = new Map();
  for (const material of manifest.materials ?? []) {
    const materialId = String(material?.materialId ?? '');
    const materialName = String(material?.materialName ?? '');
    if (materialId.length > 0 && materialName.length > 0) {
      materialNameById.set(materialId, materialName);
    }
  }
  /** @type {Map<string, { assetId: string, assetName: string, decalCount: number, materialIds: Set<string>, sizes: number[][], depths: number[], surfaceCategoryCounts: Record<string, number>, surfaceSubCategoryCounts: Record<string, number>, axisCounts: Record<string, number>, resolved: boolean }>} */
  const decalAccumulators = new Map();
  for (const decal of manifest.decals ?? []) {
    if (!isVector3(decal?.position)) {
      continue;
    }
    const materialId = String(decal?.materialId ?? '');
    const materialName = materialNameById.get(materialId) ?? materialId;
    const matched = materialName.length > 0 ? resolver.byName.get(materialName) : undefined;
    const key = matched?.assetId ?? `scene_decal_${sceneNameSlug(materialId.length > 0 ? materialId : materialName)}`;
    let accumulator = decalAccumulators.get(key);
    if (accumulator === undefined) {
      accumulator = {
        assetId: key,
        assetName: matched?.assetName ?? materialName,
        decalCount: 0,
        materialIds: new Set(),
        sizes: [],
        depths: [],
        surfaceCategoryCounts: {},
        surfaceSubCategoryCounts: {},
        axisCounts: {},
        resolved: matched !== undefined,
      };
      decalAccumulators.set(key, accumulator);
    }
    accumulator.decalCount += 1;
    if (materialId.length > 0) {
      accumulator.materialIds.add(materialId);
    }
    const size = Array.isArray(decal.sizeMeters) && decal.sizeMeters.length === 3
      ? decal.sizeMeters.map((value) => Number(value))
      : Array.isArray(decal.halfExtentMeters) && decal.halfExtentMeters.length === 3
        ? decal.halfExtentMeters.map((value) => Number(value) * 2)
        : null;
    if (size !== null && size.every((value) => isFiniteNumber(value) && value > 0)) {
      accumulator.sizes.push(size);
      const smallest = Math.min(size[0], size[1], size[2]);
      accumulator.depths.push(smallest);
      const axisIndex = size.indexOf(smallest);
      bump(accumulator.axisCounts, ['X', 'Y', 'Z'][axisIndex]);
    }
    const position = [Number(decal.position[0]), Number(decal.position[1]), Number(decal.position[2])];
    for (const match of surfaceGrid.queryRadius(position, decalNeighborRadiusMeters)) {
      const neighbour = match.payload;
      bump(accumulator.surfaceCategoryCounts, neighbour.categoryType);
      bump(accumulator.surfaceSubCategoryCounts, neighbour.subCategory);
    }
  }
  const decalAttachments = [...decalAccumulators.values()]
    .map((accumulator) => ({
      assetId: accumulator.assetId,
      assetName: accumulator.assetName,
      decalCount: accumulator.decalCount,
      materialIdCount: accumulator.materialIds.size,
      medianSizeMeters: medianVector3(accumulator.sizes).map((value) => roundTo(value, 3)),
      medianProjectionDepthMeters: roundTo(medianOf(accumulator.depths), 3),
      dominantProjectionAxisType: dominantKey(accumulator.axisCounts),
      surfaceCategoryTypeCounts: sortedCounts(accumulator.surfaceCategoryCounts),
      surfaceSubCategoryTypeCounts: sortedCounts(accumulator.surfaceSubCategoryCounts),
      dominantSurfaceCategoryType: dominantKey(accumulator.surfaceCategoryCounts),
      resolvedAgainstCatalog: accumulator.resolved,
    }))
    .sort(compareByAssetId);

  // ── Emitters: the VFX systems the scene actually spawns ──────────────────────────────────
  const emitterTemplateCounts = {};
  const emitterSystemCounts = {};
  let emitterWithHostCount = 0;
  for (const emitter of manifest.emitters ?? []) {
    bump(emitterTemplateCounts, String(emitter?.templateName ?? emitter?.emitterName ?? 'Unknown'));
    bump(emitterSystemCounts, String(emitter?.emitterSystemType ?? 'Unknown'));
    if (isVector3(emitter?.position)) {
      emitterWithHostCount += 1;
    }
  }

  const document = {
    $type: SCENE_CO_OCCURRENCE_TYPE,
    $version: SCENE_CO_OCCURRENCE_VERSION,
    schema: SCENE_CO_OCCURRENCE_SCHEMA,
    generatedBy: 'maho-asset-library',
    identitySourceType: catalogIndex === null ? 'SceneManifest' : 'CatalogIndex',
    manifestRelativePath: located.manifestRelativePath,
    radiusMeters,
    maxNeighborsPerAsset,
    decalNeighborRadiusMeters,
    lightNeighborRadiusMeters,
    instanceCount: Array.isArray(manifest.instances) ? manifest.instances.length : 0,
    simulatedInstanceCount: points.length,
    resolvedInstanceCount,
    unresolvedInstanceCount,
    meshCount: meshNameByMeshId.size,
    meshAssetCount: assetRecords.size,
    catalogAssetCount: resolver.assetCount,
    lightCount: lightComponents.length,
    decalCount: Array.isArray(manifest.decals) ? manifest.decals.length : 0,
    emitterCount: Array.isArray(manifest.emitters) ? manifest.emitters.length : 0,
    sceneLightSummary: {
      lightTypeCounts: sortedCounts(sceneLightTypeCounts),
      intensityUnitTypeCounts: sortedCounts(sceneLightUnitCounts),
      dominantIntensityUnitType: dominantKey(sceneLightUnitCounts),
      medianIntensity: roundTo(medianOf(sceneLightIntensities), 3),
      medianAttenuationRadiusMeters: roundTo(medianOf(sceneLightAttenuation), 3),
      castShadowRatio: lightComponents.length === 0
        ? 0
        : roundTo(castShadowLightCount / lightComponents.length, 4),
      avgColorRgb: medianVector3(sceneLightColors).map((value) => roundTo(value, 4)),
    },
    emitterSummary: {
      emitterCount: Array.isArray(manifest.emitters) ? manifest.emitters.length : 0,
      positionedEmitterCount: emitterWithHostCount,
      templateNameCounts: sortedCounts(emitterTemplateCounts),
      emitterSystemTypeCounts: sortedCounts(emitterSystemCounts),
    },
    assetCoOccurrence,
    lightCompanions,
    decalAttachments,
    warnings: sortStrings(warnings),
  };

  const outputPath = resolveCoOccurrenceOutput(options);
  if (outputPath !== null) {
    writeSceneCoOccurrenceFile(outputPath, document);
  }
  return document;
}

/** @param {object} left @param {object} right */
function compareByAssetId(left, right) {
  return left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0;
}

/** @param {object} left @param {object} right */
function compareNeighbours(left, right) {
  if (left.coCount !== right.coCount) {
    return right.coCount - left.coCount;
  }
  return left.neighborAssetId < right.neighborAssetId
    ? -1
    : left.neighborAssetId > right.neighborAssetId
      ? 1
      : 0;
}

/** @param {unknown} value @param {number} fallback */
function normalizePositiveNumber(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/** @param {unknown} value @param {number} fallback */
function normalizePositiveInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/** @param {object} options */
function resolveCoOccurrenceOutput(options) {
  if (typeof options.outputPath === 'string' && options.outputPath.length > 0) {
    return resolve(options.outputPath);
  }
  if (typeof options.stagingDirectory === 'string' && options.stagingDirectory.length > 0) {
    return sceneCoOccurrencePath(options.stagingDirectory);
  }
  return null;
}

/** @param {string} rootDirectory */
export function sceneCoOccurrencePath(rootDirectory) {
  return join(rootDirectory, 'Catalog', 'scene_cooccurrence.json');
}

/**
 * Serialize a co-occurrence document to one path (canonical JSON, machine-path guarded).
 *
 * @param {string} absolutePath
 * @param {object} document
 * @returns {{ byteLength: number }}
 */
function writeSceneCoOccurrenceFile(absolutePath, document) {
  const serialized = canonicalJsonFile(document);
  assertNoMachinePath(serialized, 'Catalog/scene_cooccurrence.json');
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, serialized, 'utf8');
  return { byteLength: Buffer.byteLength(serialized, 'utf8') };
}

/**
 * Write `Catalog/scene_cooccurrence.json` under a staging or cache root.
 *
 * @param {string} rootDirectory
 * @param {object} document
 * @returns {{ sceneCoOccurrenceRelativePath: string, byteLength: number, assetCount: number }}
 */
export function writeSceneCoOccurrence(rootDirectory, document) {
  if (typeof rootDirectory !== 'string' || rootDirectory.length === 0) {
    throw new TypeError('writeSceneCoOccurrence requires a root directory');
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new TypeError('writeSceneCoOccurrence requires a co-occurrence document');
  }
  const written = writeSceneCoOccurrenceFile(sceneCoOccurrencePath(rootDirectory), document);
  return {
    sceneCoOccurrenceRelativePath: joinPosix('Catalog', 'scene_cooccurrence.json'),
    byteLength: written.byteLength,
    assetCount: Array.isArray(document.assetCoOccurrence) ? document.assetCoOccurrence.length : 0,
  };
}

/**
 * Read `Catalog/scene_cooccurrence.json` (returns null when the library has not distilled yet).
 *
 * @param {string} rootDirectory
 * @returns {object | null}
 */
export function readSceneCoOccurrence(rootDirectory) {
  return readJsonIfExists(sceneCoOccurrencePath(rootDirectory));
}

/**
 * A small, path-free human summary — the CLI's non-`--json` output.
 *
 * @param {object} document
 * @returns {string[]}
 */
export function describeSceneCoOccurrence(document) {
  const topPairs = [];
  for (const entry of document.assetCoOccurrence ?? []) {
    if ((entry.neighbors ?? []).length === 0) {
      continue;
    }
    const neighbour = entry.neighbors[0];
    topPairs.push(
      `${entry.assetId} -> ${neighbour.neighborAssetId} x${neighbour.coCount} @ ${neighbour.medianDistanceMeters}m`,
    );
  }
  return [
    `scene co-occurrence (${document.identitySourceType}, radius ${document.radiusMeters}m)`,
    `  instances     ${document.instanceCount} (${document.resolvedInstanceCount} resolved to catalog assets)`,
    `  lights        ${document.lightCount}  decals ${document.decalCount}  emitters ${document.emitterCount}`,
    `  mesh assets   ${document.meshAssetCount} with neighbours, light companions ${(document.lightCompanions ?? []).length}`,
    ...topPairs.slice(0, 8).map((line) => `  ${line}`),
  ];
}