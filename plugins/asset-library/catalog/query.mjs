// C16 — asset-library catalog: deterministic explicit filtering.
//
// The query layer is deliberately dumb: every filter names a field the catalog
// already recorded, and a field the catalog did not record can never match. No
// ranking, no similarity and no style judgement happen here; two callers that
// pass the same filter and the same index always receive the same list in the
// same assetId order.

import { AVAILABILITY_TYPES } from '../../../sdk/index.mjs';
import { ASSET_ID_PATTERN } from './scanner.mjs';
import { CatalogError, compareText, ok, rejected } from './repository_port.mjs';

export const USABILITY_TYPES = AVAILABILITY_TYPES;
export const LICENSE_STATUS_TYPES = Object.freeze(['Declared', 'Unknown', 'Conflicting']);
export const DEPENDENCY_STATUS_TYPES = Object.freeze(['Complete', 'Incomplete']);

export const FILTER_FIELDS = Object.freeze([
  'assetId',
  'bounds',
  'byteRange',
  'contentDigest',
  'dependencyStatusType',
  'endpointId',
  'formats',
  'licenseStatusType',
  'tags',
  'triangleRange',
  'usabilityType',
]);

const FILTER_FIELD_SET = new Set(FILTER_FIELDS);
const CONTENT_DIGEST_FIELD = /^sha256:[0-9a-f]{64}$/;

function invalid(message) {
  return new CatalogError('InvalidQueryFilter', message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readStringList(value, field) {
  const items = Array.isArray(value) ? value : [value];
  if (items.length === 0) throw invalid(`${field} must not be an empty list`);
  const result = [];
  for (const item of items) {
    if (typeof item !== 'string' || item.length === 0) throw invalid(`${field} must contain non-empty strings`);
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function readEnumList(value, field, allowed) {
  const items = readStringList(value, field);
  for (const item of items) {
    if (!allowed.includes(item)) throw invalid(`${field} must be one of ${allowed.join(', ')}`);
  }
  return items;
}

function readDigestList(value, field, pattern) {
  const items = readStringList(value, field);
  for (const item of items) {
    if (!pattern.test(item)) throw invalid(`${field} must contain content digests`);
  }
  return items;
}

function readRange(value, field, minimumKey, maximumKey) {
  if (!isPlainObject(value)) throw invalid(`${field} must be an object`);
  const allowed = new Set([minimumKey, maximumKey]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${field} has an unknown field "${key}"`);
  }
  if (Object.keys(value).length === 0) throw invalid(`${field} must declare at least one bound`);
  const range = {};
  for (const key of [minimumKey, maximumKey]) {
    if (value[key] === undefined) continue;
    const item = value[key];
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw invalid(`${field}.${key} must be a non-negative integer`);
    }
    range[key] = item;
  }
  if (range[minimumKey] !== undefined && range[maximumKey] !== undefined && range[minimumKey] > range[maximumKey]) {
    throw invalid(`${field}.${minimumKey} must not exceed ${field}.${maximumKey}`);
  }
  return range;
}

function readBounds(value, field) {
  if (!isPlainObject(value)) throw invalid(`${field} must be an object with min and max corners`);
  for (const key of Object.keys(value)) {
    if (key !== 'min' && key !== 'max') throw invalid(`${field} has an unknown field "${key}"`);
  }
  const corners = {};
  for (const key of ['min', 'max']) {
    const corner = value[key];
    if (!Array.isArray(corner) || corner.length !== 3) throw invalid(`${field}.${key} must be three numbers`);
    for (const item of corner) {
      if (typeof item !== 'number' || !Number.isFinite(item)) throw invalid(`${field}.${key} must be finite`);
    }
    corners[key] = [corner[0], corner[1], corner[2]];
  }
  for (let axis = 0; axis < 3; axis += 1) {
    if (corners.min[axis] > corners.max[axis]) throw invalid(`${field}.min must not exceed ${field}.max`);
  }
  return corners;
}

function withinRange(item, range, minimumKey, maximumKey) {
  if (range[minimumKey] !== undefined && item < range[minimumKey]) return false;
  if (range[maximumKey] !== undefined && item > range[maximumKey]) return false;
  return true;
}

function buildPredicates(filter) {
  const predicates = [];
  for (const field of Object.keys(filter)) {
    if (!FILTER_FIELD_SET.has(field)) throw new CatalogError('UnknownQueryFilter', `unknown filter field "${field}"`);
  }

  if (filter.tags !== undefined) {
    const tags = readStringList(filter.tags, 'tags');
    predicates.push((entry) => tags.every((tag) => entry.tags.includes(tag)));
  }
  if (filter.formats !== undefined) {
    const formats = readStringList(filter.formats, 'formats').map((item) => item.toLowerCase().replace(/^\./, ''));
    predicates.push((entry) => formats.includes(entry.formatType));
  }
  if (filter.contentDigest !== undefined) {
    const digests = readDigestList(filter.contentDigest, 'contentDigest', CONTENT_DIGEST_FIELD);
    predicates.push((entry) => digests.includes(entry.contentDigest));
  }
  if (filter.assetId !== undefined) {
    const assetIds = readDigestList(filter.assetId, 'assetId', ASSET_ID_PATTERN);
    predicates.push((entry) => assetIds.includes(entry.assetId));
  }
  if (filter.byteRange !== undefined) {
    const range = readRange(filter.byteRange, 'byteRange', 'minBytes', 'maxBytes');
    predicates.push((entry) => Number.isSafeInteger(entry.byteLength) && entry.byteLength >= 0 &&
      withinRange(entry.byteLength, range, 'minBytes', 'maxBytes'));
  }
  if (filter.triangleRange !== undefined) {
    const range = readRange(filter.triangleRange, 'triangleRange', 'minTriangleCount', 'maxTriangleCount');
    predicates.push(
      (entry) =>
        Number.isSafeInteger(entry.triangleCount) && entry.triangleCount >= 0 &&
        withinRange(entry.triangleCount, range, 'minTriangleCount', 'maxTriangleCount'),
    );
  }
  if (filter.bounds !== undefined) {
    const box = readBounds(filter.bounds, 'bounds');
    predicates.push((entry) => {
      if (!isPlainObject(entry.bounds) || !Array.isArray(entry.bounds.min) || !Array.isArray(entry.bounds.max) ||
          entry.bounds.min.length !== 3 || entry.bounds.max.length !== 3) return false;
      for (let axis = 0; axis < 3; axis += 1) {
        const min = entry.bounds.min[axis];
        const max = entry.bounds.max[axis];
        if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return false;
        if (min < box.min[axis] || max > box.max[axis]) return false;
      }
      return true;
    });
  }
  if (filter.usabilityType !== undefined) {
    const values = readEnumList(filter.usabilityType, 'usabilityType', USABILITY_TYPES);
    predicates.push((entry) => values.includes(entry.usabilityType));
  }
  if (filter.licenseStatusType !== undefined) {
    const values = readEnumList(filter.licenseStatusType, 'licenseStatusType', LICENSE_STATUS_TYPES);
    predicates.push((entry) => values.includes(entry.licenseStatusType));
  }
  if (filter.dependencyStatusType !== undefined) {
    const values = readEnumList(filter.dependencyStatusType, 'dependencyStatusType', DEPENDENCY_STATUS_TYPES);
    predicates.push((entry) => values.includes(entry.dependencyStatusType));
  }
  if (filter.endpointId !== undefined) {
    const values = readStringList(filter.endpointId, 'endpointId');
    predicates.push((entry) => entry.origins.some((origin) => values.includes(origin.endpointId)));
  }
  return predicates;
}

// queryCatalog(index, filter) -> Result<entry[]>. The result is sorted by assetId
// so it never depends on endpoint traversal order, insertion order or on the
// order in which the caller happened to configure its ports.
export function queryCatalog(index, filter = {}) {
  if (!isPlainObject(index) || !Array.isArray(index.assets)) {
    return rejected('InvalidCatalog', 'the catalog must be an object with an assets array');
  }
  if (!isPlainObject(filter)) {
    return rejected('InvalidQueryFilter', 'the filter must be a plain object');
  }
  let predicates;
  try {
    predicates = buildPredicates(filter);
  } catch (error) {
    if (error instanceof CatalogError) return rejected(error.code, error.message);
    throw error;
  }

  const matches = [];
  for (const entry of index.assets) {
    if (!isPlainObject(entry)) continue;
    if (predicates.every((predicate) => predicate(entry))) matches.push(entry);
  }
  matches.sort((left, right) => compareText(left.assetId, right.assetId));
  return ok(matches);
}
