/**
 * Maho Studio - generic V-Cycle two-way hierarchical orchestrator.
 *
 * The runner is intentionally ignorant of terrain, materials or any engine. It
 * owns exactly one reusable scheduling contract:
 *
 *   Top-Down  (depth 0 .. maxDepth)
 *     - regions of a layer run concurrently with a controlled concurrency limit
 *     - results are applied in canonical regionId order, so a concurrent run is
 *       byte-for-byte identical to a sequential one
 *     - organic non-rigid partitions are supported: an optional regionExpander
 *       grows any leaf into an arbitrary number of children (2, 3, 5, ... -
 *       nothing assumes a quad tree or a fanout of four)
 *
 *   Bottom-Up (deepest depth .. 1)
 *     - all unordered adjacent region pairs of a layer are derived from declared
 *       neighbour links plus a spatial blend-buffer intersection probe
 *     - pairs are de-duplicated into (minRegionId, maxRegionId) and fused
 *       concurrently, writing only inside the shared blend band
 *     - seam records are attached to both regions and rolled up to the parent
 *
 * Every number that reaches the scene is deterministic; no clock, no random.
 */

import { PgpInvariantError, compareText, isPlainObject, roundMetric, uniqueSorted } from './canonical.mjs';

/* ------------------------------------------------------------------------- */
/* Concurrency primitive                                                      */
/* ------------------------------------------------------------------------- */

/**
 * Run `worker` over `items` with a hard concurrency ceiling. Result order always
 * matches input order, which is what makes concurrent V-Cycle layers
 * deterministic.
 */
export async function mapWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items)) {
    throw new PgpInvariantError('mapWithConcurrency expects an array', { code: 'INVALID_ARGUMENT' });
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new PgpInvariantError('concurrencyLimit must be a positive integer', {
      code: 'INVALID_CONCURRENCY_LIMIT',
      details: { limit },
    });
  }
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = [];
  for (let index = 0; index < workerCount; index += 1) {
    runners.push(
      (async () => {
        for (;;) {
          const current = cursor;
          cursor += 1;
          if (current >= items.length) {
            return;
          }
          results[current] = await worker(items[current], current);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------------------- */
/* Footprint geometry helpers                                                 */
/* ------------------------------------------------------------------------- */

/** Axis-aligned XZ bounding box of any frozen footprint shape. */
export function footprintBounds(footprint) {
  if (!isPlainObject(footprint)) {
    throw new PgpInvariantError('footprint must be a plain object', { code: 'INVALID_FOOTPRINT' });
  }
  const [centerX, centerZ] = footprint.centerXZ;
  if (footprint.shapeType === 'Circle2D') {
    const radius = footprint.radiusMeters;
    return { minX: centerX - radius, maxX: centerX + radius, minZ: centerZ - radius, maxZ: centerZ + radius };
  }
  if (footprint.shapeType === 'Box2D') {
    const [halfX, halfZ] = footprint.boxHalfExtentsXZ;
    return { minX: centerX - halfX, maxX: centerX + halfX, minZ: centerZ - halfZ, maxZ: centerZ + halfZ };
  }
  if (footprint.shapeType === 'Polygon2D') {
    const xs = footprint.polygonXZ.map((point) => point[0]);
    const zs = footprint.polygonXZ.map((point) => point[1]);
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  }
  throw new PgpInvariantError(`unsupported footprint shapeType "${footprint.shapeType}"`, {
    code: 'INVALID_FOOTPRINT',
  });
}

/** Conservative bounding radius, used when growing children inside a parent. */
export function footprintBoundingRadius(footprint) {
  const bounds = footprintBounds(footprint);
  const [centerX, centerZ] = footprint.centerXZ;
  return Math.max(
    Math.hypot(bounds.minX - centerX, bounds.minZ - centerZ),
    Math.hypot(bounds.maxX - centerX, bounds.maxZ - centerZ),
  );
}

/**
 * Conservative AABB overlap probe with a shared blend gap: two regions count as
 * spatially adjacent as soon as their bounding boxes come within `gapMeters`.
 */
export function footprintsIntersect(footprintA, footprintB, gapMeters = 0) {
  const a = footprintBounds(footprintA);
  const b = footprintBounds(footprintB);
  return (
    a.minX - gapMeters <= b.maxX &&
    b.minX - gapMeters <= a.maxX &&
    a.minZ - gapMeters <= b.maxZ &&
    b.minZ - gapMeters <= a.maxZ
  );
}

/* ------------------------------------------------------------------------- */
/* Region index helpers                                                       */
/* ------------------------------------------------------------------------- */

function buildRegionIndex(sceneIR) {
  const index = new Map();
  for (const region of sceneIR.regions) {
    if (!isPlainObject(region) || typeof region.regionId !== 'string') {
      throw new PgpInvariantError('every scene region must be a plain object with a regionId', {
        code: 'INVALID_SCENE_REGION',
      });
    }
    if (index.has(region.regionId)) {
      throw new PgpInvariantError(`duplicate regionId "${region.regionId}"`, {
        code: 'DUPLICATE_REGION_ID',
        details: { regionId: region.regionId },
      });
    }
    index.set(region.regionId, region);
  }
  if (!index.has(sceneIR.rootRegionId)) {
    throw new PgpInvariantError(`rootRegionId "${sceneIR.rootRegionId}" is missing from the scene`, {
      code: 'ROOT_REGION_MISSING',
    });
  }
  return index;
}

function normalizeDepths(sceneIR, index) {
  const root = index.get(sceneIR.rootRegionId);
  root.parentRegionId = null;
  root.depth = 0;
  const queue = [root];
  const visited = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current.regionId)) {
      throw new PgpInvariantError('region graph contains a cycle', {
        code: 'REGION_GRAPH_CYCLE',
        details: { regionId: current.regionId },
      });
    }
    visited.add(current.regionId);
    const children = Array.isArray(current.childRegionIds) ? [...current.childRegionIds].sort(compareText) : [];
    current.childRegionIds = children;
    for (const childId of children) {
      const child = index.get(childId);
      if (!child) {
        throw new PgpInvariantError(`region "${current.regionId}" references missing child "${childId}"`, {
          code: 'CHILD_REGION_MISSING',
          details: { regionId: current.regionId, childId },
        });
      }
      child.parentRegionId = current.regionId;
      child.depth = current.depth + 1;
      queue.push(child);
    }
  }
  if (visited.size !== index.size) {
    const unreachable = [...index.keys()].filter((regionId) => !visited.has(regionId)).sort(compareText);
    throw new PgpInvariantError(`regions are unreachable from the root: ${unreachable.join(', ')}`, {
      code: 'UNREACHABLE_REGION',
      details: { unreachable },
    });
  }
}

function regionsAtDepth(index, depth) {
  return [...index.values()].filter((region) => region.depth === depth).sort((left, right) => compareText(left.regionId, right.regionId));
}

/**
 * A V-Cycle requested to stop at `maxDepth` must not silently keep deeper
 * authored regions: they are outside the pass and would stay unelaborated.
 * Prune them together with every dangling child/neighbour reference.
 */
function pruneRegionsBeyondDepth({ sceneIR, index, maxDepth }) {
  const removed = new Set();
  for (const region of [...index.values()]) {
    if (region.depth > maxDepth) {
      removed.add(region.regionId);
      index.delete(region.regionId);
    }
  }
  if (removed.size === 0) {
    return 0;
  }
  sceneIR.regions = sceneIR.regions.filter((region) => !removed.has(region.regionId));
  for (const region of index.values()) {
    region.childRegionIds = (region.childRegionIds ?? []).filter((childId) => !removed.has(childId));
    region.neighborRegionIds = (region.neighborRegionIds ?? []).filter((neighbourId) => !removed.has(neighbourId));
  }
  return removed.size;
}

function enforceNeighborSymmetry(index) {
  for (const region of index.values()) {
    const neighbours = Array.isArray(region.neighborRegionIds) ? region.neighborRegionIds : [];
    const normalized = uniqueSorted(neighbours);
    region.neighborRegionIds = normalized;
    for (const neighbourId of normalized) {
      const neighbour = index.get(neighbourId);
      if (!neighbour) {
        throw new PgpInvariantError(`region "${region.regionId}" references missing neighbour "${neighbourId}"`, {
          code: 'NEIGHBOUR_REGION_MISSING',
          details: { regionId: region.regionId, neighbourId },
        });
      }
      if (neighbourId === region.regionId) {
        throw new PgpInvariantError(`region "${region.regionId}" lists itself as a neighbour`, {
          code: 'SELF_NEIGHBOUR',
        });
      }
      if (!Array.isArray(neighbour.neighborRegionIds)) {
        neighbour.neighborRegionIds = [];
      }
      if (!neighbour.neighborRegionIds.includes(region.regionId)) {
        neighbour.neighborRegionIds.push(region.regionId);
        neighbour.neighborRegionIds = uniqueSorted(neighbour.neighborRegionIds);
      }
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Adjacency extraction                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Derive every unordered adjacent pair of one layer, merging declared neighbour
 * links with the spatial blend-buffer probe. Pairs are returned sorted by
 * `minRegionId|maxRegionId` and carry the detection routes that produced them.
 */
export function collectAdjacentRegionPairs(layerRegions, pairFilter = null) {
  const ordered = [...layerRegions].sort((left, right) => compareText(left.regionId, right.regionId));
  const byKey = new Map();
  const addPair = (left, right, detectionType) => {
    if (!left || !right || left.regionId === right.regionId) {
      return;
    }
    const [lower, upper] = compareText(left.regionId, right.regionId) < 0 ? [left, right] : [right, left];
    const key = `${lower.regionId}|${upper.regionId}`;
    const blendBufferMeters = roundMetric(Math.min(lower.spatialFootprint.blendBufferMeters, upper.spatialFootprint.blendBufferMeters));
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.detectionTypes.includes(detectionType)) {
        existing.detectionTypes.push(detectionType);
        existing.detectionTypes = uniqueSorted(existing.detectionTypes);
      }
      return;
    }
    byKey.set(key, {
      seamPairKey: key,
      lowerRegionId: lower.regionId,
      upperRegionId: upper.regionId,
      layerDepth: lower.depth,
      blendBufferMeters,
      detectionTypes: [detectionType],
    });
  };

  const byId = new Map(ordered.map((region) => [region.regionId, region]));
  for (const region of ordered) {
    for (const neighbourId of uniqueSorted(region.neighborRegionIds ?? [])) {
      const neighbour = byId.get(neighbourId);
      if (neighbour) {
        addPair(region, neighbour, 'DeclaredNeighbour');
      }
    }
  }
  for (let leftIndex = 0; leftIndex < ordered.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < ordered.length; rightIndex += 1) {
      const left = ordered[leftIndex];
      const right = ordered[rightIndex];
      const gap = Math.min(
        left.spatialFootprint.blendBufferMeters,
        right.spatialFootprint.blendBufferMeters,
      );
      if (footprintsIntersect(left.spatialFootprint, right.spatialFootprint, gap)) {
        addPair(left, right, 'SpatialBufferProbe');
      }
    }
  }

  const pairs = [...byKey.values()].sort((left, right) => compareText(left.seamPairKey, right.seamPairKey));
  const filtered = typeof pairFilter === 'function' ? pairs.filter((pair) => pairFilter(pair) !== false) : pairs;
  return filtered.map((pair) => ({
    ...pair,
    detectionTypes: uniqueSorted(pair.detectionTypes),
  }));
}

/* ------------------------------------------------------------------------- */
/* Region expansion                                                           */
/* ------------------------------------------------------------------------- */

const EXPANDED_REGION_REQUIRED_KEYS = [
  'regionId',
  'regionRoleType',
  'biomeType',
  'regionName',
  'spatialFootprint',
  'topDownStatusType',
  'bottomUpFusionStatusType',
  'rough3cFlowIntent',
  'environmentPayload',
];

function registerExpandedChildren({ parent, children, index, sceneIR, depth }) {
  if (!Array.isArray(children)) {
    throw new PgpInvariantError('regionExpander must return an array of child regions', {
      code: 'INVALID_REGION_EXPANSION',
    });
  }
  if (children.length === 0) {
    return [];
  }
  const normalized = [];
  for (const child of children) {
    if (!isPlainObject(child)) {
      throw new PgpInvariantError('expanded child region must be a plain object', {
        code: 'INVALID_REGION_EXPANSION',
      });
    }
    for (const key of EXPANDED_REGION_REQUIRED_KEYS) {
      if (!(key in child)) {
        throw new PgpInvariantError(`expanded child region is missing "${key}"`, {
          code: 'INVALID_REGION_EXPANSION',
          details: { parentRegionId: parent.regionId, key },
        });
      }
    }
    if (typeof child.regionId !== 'string' || !/^[a-z0-9][a-z0-9_]*$/.test(child.regionId)) {
      throw new PgpInvariantError(`expanded child regionId "${child.regionId}" is invalid`, {
        code: 'INVALID_REGION_EXPANSION',
      });
    }
    if (index.has(child.regionId) || normalized.some((entry) => entry.regionId === child.regionId)) {
      throw new PgpInvariantError(`expanded child regionId "${child.regionId}" already exists`, {
        code: 'DUPLICATE_REGION_ID',
        details: { regionId: child.regionId },
      });
    }
    normalized.push({
      regionId: child.regionId,
      parentRegionId: parent.regionId,
      depth,
      regionRoleType: child.regionRoleType,
      biomeType: child.biomeType,
      regionName: child.regionName,
      spatialFootprint: child.spatialFootprint,
      neighborRegionIds: uniqueSorted(child.neighborRegionIds ?? []),
      childRegionIds: [],
      topDownStatusType: child.topDownStatusType ?? 'Pending',
      bottomUpFusionStatusType: child.bottomUpFusionStatusType ?? 'Pending',
      rough3cFlowIntent: child.rough3cFlowIntent ?? null,
      environmentPayload: child.environmentPayload ?? {},
      geometryEntities: Array.isArray(child.geometryEntities) ? child.geometryEntities : [],
      materialDeclarations: Array.isArray(child.materialDeclarations) ? child.materialDeclarations : [],
      compiledLookDevRefs: Array.isArray(child.compiledLookDevRefs) ? child.compiledLookDevRefs : [],
      seamFusions: Array.isArray(child.seamFusions) ? child.seamFusions : [],
    });
  }
  const orderedIds = normalized.map((child) => child.regionId).sort(compareText);
  parent.childRegionIds = orderedIds;
  for (const child of normalized) {
    index.set(child.regionId, child);
    sceneIR.regions.push(child);
  }
  enforceNeighborSymmetry(index);
  return normalized;
}

/* ------------------------------------------------------------------------- */
/* Seam fusion normalization                                                  */
/* ------------------------------------------------------------------------- */

const DOMAIN_TAGS = Object.freeze({ GeometrySeam: 'geom', MaterialSeam: 'mat' });

function normalizeFusionOutcome({ pair, outcome, domainType, layerDepth }) {
  const payload = isPlainObject(outcome) ? outcome : {};
  const writtenRegionIds = payload.writtenRegionIds ?? [pair.lowerRegionId, pair.upperRegionId];
  if (!Array.isArray(writtenRegionIds)) {
    throw new PgpInvariantError('fusion outcome writtenRegionIds must be an array', {
      code: 'INVALID_FUSION_OUTCOME',
    });
  }
  for (const regionId of writtenRegionIds) {
    if (regionId !== pair.lowerRegionId && regionId !== pair.upperRegionId) {
      throw new PgpInvariantError(
        `fusion for (${pair.lowerRegionId}, ${pair.upperRegionId}) attempted to write outside the seam band: "${regionId}"`,
        {
          code: 'SEAM_WRITE_OUT_OF_SCOPE',
          details: { pair: pair.seamPairKey, writtenRegionIds },
        },
      );
    }
  }

  const blendBufferMeters = pair.blendBufferMeters;
  const requestedBlendWidth = payload.blendWidthMeters ?? roundMetric(blendBufferMeters * 0.5);
  if (!Number.isFinite(requestedBlendWidth) || requestedBlendWidth <= 0) {
    throw new PgpInvariantError('fusion blendWidthMeters must be a positive finite number', {
      code: 'INVALID_FUSION_OUTCOME',
      details: { pair: pair.seamPairKey },
    });
  }
  if (requestedBlendWidth > blendBufferMeters + 1e-9) {
    throw new PgpInvariantError(
      `fusion blend width ${requestedBlendWidth} exceeds the shared blend buffer ${blendBufferMeters}`,
      {
        code: 'SEAM_WRITE_OUT_OF_SCOPE',
        details: { pair: pair.seamPairKey, requestedBlendWidth, blendBufferMeters },
      },
    );
  }

  const metrics = isPlainObject(payload.metrics) ? payload.metrics : {};
  for (const [key, value] of Object.entries(metrics)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new PgpInvariantError(`fusion metric "${key}" must be a finite number`, {
        code: 'INVALID_FUSION_OUTCOME',
        details: { pair: pair.seamPairKey, key },
      });
    }
  }

  const boundarySampleCount = payload.boundarySampleCount ?? Math.max(8, Math.round(requestedBlendWidth * 4));
  if (!Number.isInteger(boundarySampleCount) || boundarySampleCount < 1) {
    throw new PgpInvariantError('fusion boundarySampleCount must be a positive integer', {
      code: 'INVALID_FUSION_OUTCOME',
    });
  }

  const sharedArchetypeIds = uniqueSorted(
    Array.isArray(payload.sharedArchetypeIds) ? payload.sharedArchetypeIds : [],
  );

  const normalizedMetrics = {};
  for (const key of Object.keys(metrics).sort(compareText)) {
    normalizedMetrics[key] = roundMetric(metrics[key]);
  }

  return {
    seamId: `seam_${DOMAIN_TAGS[domainType]}_${pair.lowerRegionId}__${pair.upperRegionId}`,
    seamDomainType: domainType,
    layerDepth,
    regionIds: [pair.lowerRegionId, pair.upperRegionId],
    blendBufferMeters: roundMetric(blendBufferMeters),
    blendWidthMeters: roundMetric(requestedBlendWidth),
    boundarySampleCount,
    sharedArchetypeIds,
    metrics: normalizedMetrics,
  };
}

function attachSeamFusion(region, fusion) {
  if (!Array.isArray(region.seamFusions)) {
    region.seamFusions = [];
  }
  region.seamFusions = region.seamFusions
    .filter((entry) => entry.seamId !== fusion.seamId)
    .concat([fusion])
    .sort((left, right) => compareText(left.seamId, right.seamId));
  region.bottomUpFusionStatusType = 'Completed';
}

/* ------------------------------------------------------------------------- */
/* Main entry point                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Run a complete Top-Down / Bottom-Up V-Cycle over a scene hierarchy.
 *
 * @param {object} options
 * @param {object} options.sceneIR               scene hierarchy to evolve (not mutated)
 * @param {number} [options.maxDepth=3]
 * @param {number} [options.concurrencyLimit=4]
 * @param {'GeometrySeam'|'MaterialSeam'} [options.seamDomainType='GeometrySeam']
 * @param {Function} options.topDownHandler       ({ region, depth, regionIndex, sceneIR }) => patch
 * @param {Function} options.bottomUpFusionHandler({ leftRegion, rightRegion, seamId, ... }) => fusion outcome
 * @param {Function} [options.regionExpander]     grow a leaf into arbitrary children
 * @param {Function} [options.seamPairFilter]     drop pairs before fusion
 */
export async function runVCycleHierarchy(options = {}) {
  const {
    sceneIR,
    maxDepth = 3,
    concurrencyLimit = 4,
    seamDomainType = 'GeometrySeam',
    topDownHandler,
    bottomUpFusionHandler,
    regionExpander = null,
    seamPairFilter = null,
  } = options;

  if (!isPlainObject(sceneIR) || !Array.isArray(sceneIR.regions) || typeof sceneIR.rootRegionId !== 'string') {
    throw new PgpInvariantError('runVCycleHierarchy requires a scene with rootRegionId and regions', {
      code: 'INVALID_SCENE_INPUT',
    });
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 8) {
    throw new PgpInvariantError('maxDepth must be an integer in [0, 8]', {
      code: 'INVALID_MAX_DEPTH',
      details: { maxDepth },
    });
  }
  if (!Number.isInteger(concurrencyLimit) || concurrencyLimit < 1) {
    throw new PgpInvariantError('concurrencyLimit must be a positive integer', {
      code: 'INVALID_CONCURRENCY_LIMIT',
      details: { concurrencyLimit },
    });
  }
  if (!['GeometrySeam', 'MaterialSeam'].includes(seamDomainType)) {
    throw new PgpInvariantError(`unsupported seamDomainType "${seamDomainType}"`, {
      code: 'INVALID_SEAM_DOMAIN',
    });
  }
  if (typeof topDownHandler !== 'function' || typeof bottomUpFusionHandler !== 'function') {
    throw new PgpInvariantError('topDownHandler and bottomUpFusionHandler must be functions', {
      code: 'INVALID_HANDLER',
    });
  }

  const scene = structuredClone(sceneIR);
  const index = buildRegionIndex(scene);
  normalizeDepths(scene, index);
  const prunedRegionCount = pruneRegionsBeyondDepth({ sceneIR: scene, index, maxDepth });
  enforceNeighborSymmetry(index);

  const topDownPasses = [];
  const bottomUpPasses = [];
  let expandedRegionCount = 0;
  let topDownInvocations = 0;
  let bottomUpInvocations = 0;

  /* ----------------------------- Top-Down ------------------------------- */

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const layer = regionsAtDepth(index, depth);
    if (layer.length === 0 && depth > 0) {
      break;
    }
    if (layer.length > 0) {
      const layerIds = layer.map((region) => region.regionId);
      const outcomes = await mapWithConcurrency(layer, concurrencyLimit, async (region) => {
        topDownInvocations += 1;
        const outcome = await topDownHandler({
          region,
          depth,
          regionIndex: index,
          sceneIR: scene,
          maxDepth,
        });
        return { regionId: region.regionId, outcome: isPlainObject(outcome) ? outcome : {} };
      });
      for (const { regionId, outcome } of outcomes) {
        const region = index.get(regionId);
        if (isPlainObject(outcome.regionPatch)) {
          Object.assign(region, outcome.regionPatch);
          region.regionId = regionId;
        }
        if (region.topDownStatusType !== 'Failed') {
          region.topDownStatusType = 'Completed';
        }
      }
      topDownPasses.push({
        depth,
        regionIds: layerIds,
        invocationCount: outcomes.length,
        patchedRegionIds: outcomes.filter((entry) => isPlainObject(entry.outcome.regionPatch)).map((entry) => entry.regionId),
      });
    }

    if (depth < maxDepth && typeof regionExpander === 'function') {
      const leaves = regionsAtDepth(index, depth).filter((region) => region.childRegionIds.length === 0);
      for (const leaf of leaves) {
        const children = await regionExpander({
          region: leaf,
          depth,
          regionIndex: index,
          sceneIR: scene,
          maxDepth,
        });
        const registered = registerExpandedChildren({
          parent: leaf,
          children,
          index,
          sceneIR: scene,
          depth: depth + 1,
        });
        expandedRegionCount += registered.length;
      }
    }
  }

  /* ----------------------------- Bottom-Up ------------------------------ */

  let deepestDepth = 0;
  for (const region of index.values()) {
    deepestDepth = Math.max(deepestDepth, region.depth);
  }

  for (let depth = deepestDepth; depth >= 1; depth -= 1) {
    const layer = regionsAtDepth(index, depth);
    if (layer.length === 0) {
      continue;
    }
    const pairs = collectAdjacentRegionPairs(layer, seamPairFilter);
    const fusionResults = await mapWithConcurrency(pairs, concurrencyLimit, async (pair) => {
      bottomUpInvocations += 1;
      const leftRegion = index.get(pair.lowerRegionId);
      const rightRegion = index.get(pair.upperRegionId);
      const seamId = `seam_${DOMAIN_TAGS[seamDomainType]}_${pair.lowerRegionId}__${pair.upperRegionId}`;
      const outcome = await bottomUpFusionHandler({
        leftRegion,
        rightRegion,
        seamId,
        domainType: seamDomainType,
        blendBufferMeters: pair.blendBufferMeters,
        detectionTypes: pair.detectionTypes,
        layerDepth: depth,
        sceneIR: scene,
        regionIndex: index,
      });
      return normalizeFusionOutcome({ pair, outcome, domainType: seamDomainType, layerDepth: depth });
    });

    fusionResults.sort((left, right) => compareText(left.seamId, right.seamId));
    for (const fusion of fusionResults) {
      attachSeamFusion(index.get(fusion.regionIds[0]), fusion);
      attachSeamFusion(index.get(fusion.regionIds[1]), fusion);
    }

    // Roll the layer result up to the parent regions deterministically.
    const parentRollup = new Map();
    for (const region of layer) {
      const parent = index.get(region.parentRegionId);
      if (!parent) {
        continue;
      }
      if (!parentRollup.has(parent.regionId)) {
        parentRollup.set(parent.regionId, { childSeamCount: 0, seamDomainTypes: new Set(), deepestSeamDepth: 0 });
      }
      const rollup = parentRollup.get(parent.regionId);
      rollup.childSeamCount += region.seamFusions.length;
      for (const fusion of region.seamFusions) {
        rollup.seamDomainTypes.add(fusion.seamDomainType);
        rollup.deepestSeamDepth = Math.max(rollup.deepestSeamDepth, fusion.layerDepth);
      }
    }
    for (const [parentRegionId, rollup] of [...parentRollup.entries()].sort((left, right) => compareText(left[0], right[0]))) {
      const parent = index.get(parentRegionId);
      if (!isPlainObject(parent.environmentPayload)) {
        parent.environmentPayload = {};
      }
      parent.environmentPayload.seamRollup = {
        childSeamCount: rollup.childSeamCount,
        seamDomainTypes: uniqueSorted([...rollup.seamDomainTypes]),
        deepestSeamDepth: rollup.deepestSeamDepth,
      };
      parent.bottomUpFusionStatusType = 'Completed';
    }

    bottomUpPasses.push({
      depth,
      regionIds: layer.map((region) => region.regionId),
      seamPairKeys: pairs.map((pair) => pair.seamPairKey),
      seamIds: fusionResults.map((fusion) => fusion.seamId),
      parentRegionIds: uniqueSorted([...parentRollup.keys()]),
    });
  }

  // Every region is complete once both passes have converged.
  for (const region of index.values()) {
    if (region.topDownStatusType !== 'Failed') {
      region.topDownStatusType = 'Completed';
    }
    if (region.bottomUpFusionStatusType !== 'Failed') {
      region.bottomUpFusionStatusType = 'Completed';
    }
    region.neighborRegionIds = uniqueSorted(region.neighborRegionIds ?? []);
    region.childRegionIds = [...(region.childRegionIds ?? [])].sort(compareText);
    region.seamFusions = [...(region.seamFusions ?? [])].sort((left, right) => compareText(left.seamId, right.seamId));
  }
  scene.regions.sort(
    (left, right) => left.depth - right.depth || compareText(left.regionId, right.regionId),
  );

  const seamFusions = scene.regions
    .flatMap((region) => region.seamFusions)
    .filter((fusion, position, all) => all.findIndex((entry) => entry.seamId === fusion.seamId) === position)
    .sort((left, right) => compareText(left.seamId, right.seamId));

  return {
    sceneIR: scene,
    topDownPasses,
    bottomUpPasses,
    seamFusions,
    stats: {
      concurrencyLimit,
      maxDepthReached: deepestDepth,
      regionCount: index.size,
      expandedRegionCount,
      prunedRegionCount,
      topDownInvocations,
      bottomUpInvocations,
      seamPairCount: bottomUpPasses.reduce((sum, pass) => sum + pass.seamPairKeys.length, 0),
      seamFusionCount: seamFusions.length,
    },
  };
}