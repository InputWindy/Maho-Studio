// C26 — deterministic candidate identity and independent random streams.
//
// The planner is pure JavaScript. It never touches a file, a process or the
// clock: the candidate table it produces is a pure function of (spec) alone.
//
// Two rules make the table stable under a local edit:
//
//   1. A candidate is identified by its slot inside its region
//      (`cell-u####-v####`), never by its position in a list or by a display
//      name. Deleting a candidate because its support disappeared therefore
//      cannot renumber the survivors.
//   2. Every attribute (`posU`, `posV`, `yaw`, `pitch`, `roll`, `scale`,
//      `assetChoice`) is derived through its own C19 identity with its own
//      `attributeId`. There is no shared cursor, so a range change or a failed
//      candidate in one region consumes nothing that another region or another
//      attribute could observe.

import {
  deriveRange,
  deriveUnitFloat,
  assertStableId,
} from '../../../sdk/random/index.mjs';
import { canonicalDigest } from '../../../sdk/index.mjs';

import {
  SCATTER_ATTRIBUTE_IDS,
  SCATTER_SCHEMA_ID,
  ScatterValidationError,
  scatterIdentityOf,
  scatterSpecDigestOf,
  validateScatterSpec,
} from './scatter_schema.mjs';

export const PLANNER_VERSION = '1.0.0';
export const CANDIDATE_ID_PATTERN = /^cell-u\d{4,}-v\d{4,}$/;

function pad(value, width) {
  return String(value).padStart(width, '0');
}

/**
 * Stable candidate identity from the slot inside its region.
 *
 * The region is part of the C19 identity, so the slot identifier itself carries
 * only the slot. Four digits cover 10,000 cells per axis and the padding grows
 * automatically past that, keeping the identifier's lexical order the same as
 * its numeric order.
 */
export function candidateInstanceId(uIndex, vIndex) {
  if (!Number.isSafeInteger(uIndex) || uIndex < 0) {
    throw new ScatterValidationError('scatter.slot-index', 'uIndex must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(vIndex) || vIndex < 0) {
    throw new ScatterValidationError('scatter.slot-index', 'vIndex must be a non-negative safe integer');
  }
  const width = Math.max(4, String(Math.max(uIndex, vIndex)).length);
  const instanceId = `cell-u${pad(uIndex, width)}-v${pad(vIndex, width)}`;
  assertStableId(instanceId, 'instanceId');
  return instanceId;
}

export function candidateObjectName(regionId, instanceId) {
  return `${regionId}.${instanceId}`;
}

function rangeValue(identity, range) {
  if (range.max === range.min) return range.min;
  return deriveRange(identity, range.min, range.max);
}

// Weighted choice over a canonically sorted weight list. The single uniform
// draw is scaled onto the total weight, so the choice depends only on this
// instance's `assetChoice` stream.
function chooseAsset(weights, unitValue) {
  let total = 0;
  for (const entry of weights) total += entry.weight;
  const target = unitValue * total;
  let cumulative = 0;
  for (const entry of weights) {
    cumulative += entry.weight;
    if (target < cumulative) return entry;
  }
  return weights[weights.length - 1];
}

// Candidate position in the region's XY area. `posU` and `posV` jitter the
// candidate inside its own cell by `jitterFraction` of the cell, which is the
// stable stratified sampling the native and CPU kernels both consume.
function positionOf(region, uIndex, vIndex, posU, posV) {
  const [originX, originY] = region.area.origin;
  const [sizeX, sizeY] = region.area.size;
  const [cellCountU, cellCountV] = region.candidateRule.cellCount;
  const cellWidth = sizeX / cellCountU;
  const cellDepth = sizeY / cellCountV;
  const jitter = region.candidateRule.jitterFraction;
  const x = originX + (uIndex + jitter * posU) * cellWidth;
  const y = originY + (vIndex + jitter * posV) * cellDepth;
  return [x === 0 ? 0 : x, y === 0 ? 0 : y];
}

function planCandidate(spec, region, assetById, uIndex, vIndex) {
  const instanceId = candidateInstanceId(uIndex, vIndex);
  const identityFor = (attributeId) => scatterIdentityOf(spec, region.regionId, instanceId, attributeId);
  const range = region.attributeRanges;

  const posU = deriveUnitFloat(identityFor(SCATTER_ATTRIBUTE_IDS.posU), 0);
  const posV = deriveUnitFloat(identityFor(SCATTER_ATTRIBUTE_IDS.posV), 0);
  const yawDeg = rangeValue(identityFor(SCATTER_ATTRIBUTE_IDS.yawDeg), range.yawDeg);
  const pitchDeg = rangeValue(identityFor(SCATTER_ATTRIBUTE_IDS.pitchDeg), range.pitchDeg);
  const rollDeg = rangeValue(identityFor(SCATTER_ATTRIBUTE_IDS.rollDeg), range.rollDeg);
  const scale = rangeValue(identityFor(SCATTER_ATTRIBUTE_IDS.scale), range.scale);
  const assetUnit = deriveUnitFloat(identityFor(SCATTER_ATTRIBUTE_IDS.assetChoice), 0);
  const chosen = chooseAsset(range.assetWeights, assetUnit);
  const asset = assetById.get(chosen.assetId);
  const [x, z] = positionOf(region, uIndex, vIndex, posU, posV);

  return Object.freeze({
    regionId: region.regionId,
    instanceId,
    objectName: candidateObjectName(region.regionId, instanceId),
    slot: Object.freeze({ uIndex, vIndex }),
    assetId: asset.assetId,
    footprintRadius: asset.footprintRadius,
    prototypeHeight: asset.prototypeHeight,
    position: Object.freeze([x, z]),
    attributes: Object.freeze({
      posU,
      posV,
      yawDeg,
      pitchDeg,
      rollDeg,
      scale,
      assetChoice: assetUnit,
    }),
  });
}

/**
 * Build the candidate table of one normalized region.
 *
 * Candidates are emitted in slot order and then sorted by instance id, so a
 * consumer that iterates the array cannot inherit the caller's write order.
 */
export function planRegion(spec, region) {
  const assetById = new Map(spec.approvedAssets.map((asset) => [asset.assetId, asset]));
  const [cellCountU, cellCountV] = region.candidateRule.cellCount;
  const candidates = [];
  for (let vIndex = 0; vIndex < cellCountV; vIndex += 1) {
    for (let uIndex = 0; uIndex < cellCountU; uIndex += 1) {
      candidates.push(planCandidate(spec, region, assetById, uIndex, vIndex));
    }
  }
  candidates.sort((left, right) => (left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0));
  return Object.freeze({
    regionId: region.regionId,
    cellCount: region.candidateRule.cellCount,
    ruleType: region.candidateRule.ruleType,
    candidateCount: candidates.length,
    candidates: Object.freeze(candidates),
  });
}

/**
 * Plan every region of a specification.
 *
 * The result is the only input the native and CPU kernels consume for attribute
 * values; neither of them re-derives a random number, which is what makes the
 * two agree bit for bit.
 */
export function planScatter(input) {
  const spec = isNormalizedSpec(input) ? input : validateScatterSpec(input);
  const regions = spec.regions.map((region) => planRegion(spec, region));
  const candidateCount = regions.reduce((total, region) => total + region.candidateCount, 0);
  return Object.freeze({
    planVersion: PLANNER_VERSION,
    schemaId: SCATTER_SCHEMA_ID,
    specDigest: scatterSpecDigestOf(spec),
    projectSeed: spec.projectSeed,
    algoVersion: spec.algoVersion,
    regionIds: spec.regionIds,
    regions: Object.freeze(regions),
    candidateCount,
  });
}

export function planDigestOf(plan) {
  return canonicalDigest(plan);
}

function isNormalizedSpec(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.schemaId === 'string'
    && Array.isArray(value.regionIds)
    && Array.isArray(value.assetIds);
}

/** Rebuild the region lookup of a specification without re-validating it. */
export function regionById(spec, regionId) {
  const region = spec.regions.find((entry) => entry.regionId === regionId);
  return region === undefined ? null : region;
}
