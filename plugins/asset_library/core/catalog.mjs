/**
 * Maho Studio - asset library plugin: the light catalog index.
 *
 * WHY TWO LAYERS
 *   The single most useful idea in the library this replaces was separating a SMALL index from the
 *   HEAVY payload. The index is what a search reads: a few hundred bytes per entry, fast to sync and
 *   cheap to keep in memory. The payload (mesh, textures, slot detail) is fetched only for entries
 *   the search actually selected. Collapsing the two is how an asset library becomes unusable at ten
 *   thousand entries.
 *
 * WHAT THE INDEX IS NOT
 *   It is a derived projection, never a second truth. Every field in it comes from a passport, and
 *   the entry keeps that passport's `contentHash` so a consumer can prove the index and the passport
 *   still agree. Nothing here may invent a value the passport does not carry.
 */

import { PgpError, contentHash, isPlainObject, uniqueSorted } from '../../../src/core/canonical.mjs';
import { classifyAsset } from './taxonomy.mjs';

/** Schema identifier of the catalog index. */
export const CATALOG_INDEX_SCHEMA = 'maho.asset_library.catalog_index/v1';

/** Schema version of the catalog index. */
export const CATALOG_INDEX_SCHEMA_VERSION = 1;

/** Raised when a catalog index is missing or malformed. */
export class CatalogIndexError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'CatalogIndexError',
      code: options.code ?? 'CATALOG_INDEX_ERROR',
      details: options.details ?? {},
    });
    this.name = 'CatalogIndexError';
  }
}

/** Search fields, in the order a caller may pass them. */
export const CATALOG_QUERY_FIELDS = Object.freeze([
  'query',
  'categoryType',
  'placementSurfaceType',
  'scaleClassType',
  'licensePoolType',
  'subCategory',
  'minHeightMeters',
  'maxHeightMeters',
  'limit',
]);

/**
 * Build the search keywords for one entry.
 *
 * Keywords are derived, not authored: the name's alphanumeric tokens plus the category, the
 * sub-category and every declared surface. That is what makes a plain-text agent query like
 * "rusted metal crate" reach the right entry without a hand-maintained synonym table.
 *
 * @param {object} passport
 * @returns {string[]}
 */
export function deriveKeywords(passport) {
  const tokens = String(passport.assetName ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    // Split a trailing index off the noun, so `Crate01` contributes `crate` and not only `crate01`.
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 1 && !/^[0-9]+$/.test(token));
  return uniqueSorted([
    ...tokens,
    String(passport.categoryType ?? '').toLowerCase(),
    String(passport.subCategory ?? '').toLowerCase(),
    ...(passport.slots ?? []).map((slot) => String(slot.semanticSurfaceType ?? '').toLowerCase()),
  ]);
}

/**
 * Project one passport into its light index record.
 *
 * @param {object} passport a clean passport
 * @param {{ relativePath?: string | null }} [options]
 * @returns {object}
 */
export function toCatalogEntry(passport, options = {}) {
  return {
    assetId: passport.assetId,
    assetName: passport.assetName,
    categoryType: passport.categoryType,
    subCategory: passport.subCategory,
    placementSurfaceType: passport.placementSurfaceType,
    scaleClassType: passport.scaleClassType,
    frontAxisType: passport.frontAxisType,
    sizeMeters: [...passport.geometry.sizeMeters],
    bottomCenterOffset: [...passport.geometry.bottomCenterOffset],
    triangleCount: passport.geometry.triangleCount,
    previewSourceType: passport.preview.previewSourceType,
    licensePoolType: passport.license.licensePoolType,
    slotSurfaceTypes: uniqueSorted((passport.slots ?? []).map((slot) => slot.semanticSurfaceType)),
    textureCount: uniqueSorted(
      (passport.slots ?? []).flatMap((slot) => Object.values(slot.textures ?? {})),
    ).length,
    keywords: deriveKeywords(passport),
    relativePath: options.relativePath ?? null,
    contentHash: passport.contentHash,
  };
}

/**
 * Build a catalog index from clean passports.
 *
 * @param {Array<{ passport: object, relativePath?: string | null }>} entries
 * @param {{ kitId?: string | null, kitName?: string | null }} [options]
 * @returns {object}
 */
export function buildCatalogIndex(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new CatalogIndexError('buildCatalogIndex requires an array of entries', { code: 'INVALID_ARGUMENT' });
  }
  const projected = entries
    .map((entry) => toCatalogEntry(entry.passport, { relativePath: entry.relativePath ?? null }))
    .sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));
  const duplicateIds = projected
    .filter((entry, index) => index > 0 && projected[index - 1].assetId === entry.assetId)
    .map((entry) => entry.assetId);
  if (duplicateIds.length > 0) {
    throw new CatalogIndexError(
      `duplicate assetId in the catalog: ${[...new Set(duplicateIds)].join(', ')}`,
      { code: 'DUPLICATE_ASSET_ID', details: { duplicateIds: [...new Set(duplicateIds)] } },
    );
  }
  const categoryCounts = {};
  const placementCounts = {};
  for (const entry of projected) {
    categoryCounts[entry.categoryType] = (categoryCounts[entry.categoryType] ?? 0) + 1;
    placementCounts[entry.placementSurfaceType] = (placementCounts[entry.placementSurfaceType] ?? 0) + 1;
  }
  const index = {
    schemaType: CATALOG_INDEX_SCHEMA,
    schemaVersion: CATALOG_INDEX_SCHEMA_VERSION,
    kitId: options.kitId ?? null,
    kitName: options.kitName ?? null,
    assetCount: projected.length,
    categoryCounts: Object.fromEntries(Object.keys(categoryCounts).sort().map((key) => [key, categoryCounts[key]])),
    placementCounts: Object.fromEntries(
      Object.keys(placementCounts).sort().map((key) => [key, placementCounts[key]]),
    ),
    entries: projected,
  };
  index.contentHash = contentHash(index, ['contentHash']);
  return index;
}

/**
 * Validate a catalog index read back from disk.
 *
 * @param {unknown} index
 * @returns {{ ok: boolean, errors: object[] }}
 */
export function validateCatalogIndex(index) {
  const errors = [];
  const fail = (path, message, code = 'INVALID_CATALOG_INDEX') => errors.push({ path, message, code });
  if (!isPlainObject(index)) {
    return { ok: false, errors: [{ path: '$', message: 'expected object', code: 'TYPE_OBJECT' }] };
  }
  if (index.schemaType !== CATALOG_INDEX_SCHEMA) {
    fail('$.schemaType', `must be "${CATALOG_INDEX_SCHEMA}"`, 'SCHEMA_MISMATCH');
  }
  if (index.schemaVersion !== CATALOG_INDEX_SCHEMA_VERSION) {
    fail('$.schemaVersion', `must be ${CATALOG_INDEX_SCHEMA_VERSION}`, 'SCHEMA_VERSION_MISMATCH');
  }
  if (!Array.isArray(index.entries)) {
    fail('$.entries', 'must be an array', 'INVALID_ARRAY');
    return { ok: false, errors };
  }
  if (index.assetCount !== index.entries.length) {
    fail('$.assetCount', 'must equal the number of entries', 'ASSET_COUNT_MISMATCH');
  }
  const seen = new Set();
  index.entries.forEach((entry, position) => {
    const path = `$.entries[${position}]`;
    if (!isPlainObject(entry)) {
      fail(path, 'expected object', 'TYPE_OBJECT');
      return;
    }
    if (typeof entry.assetId !== 'string' || entry.assetId.length === 0) {
      fail(`${path}.assetId`, 'must be a non-empty string', 'INVALID_STRING');
    } else if (seen.has(entry.assetId)) {
      fail(`${path}.assetId`, 'must be unique', 'DUPLICATE_ASSET_ID');
    } else {
      seen.add(entry.assetId);
    }
    if (typeof entry.assetName !== 'string' || entry.assetName.length === 0) {
      fail(`${path}.assetName`, 'must be a non-empty string', 'INVALID_STRING');
    }
    if (!Array.isArray(entry.sizeMeters) || entry.sizeMeters.length !== 3) {
      fail(`${path}.sizeMeters`, 'must be three numbers', 'INVALID_VECTOR');
    }
    if (!Array.isArray(entry.keywords)) {
      fail(`${path}.keywords`, 'must be an array', 'INVALID_ARRAY');
    }
    if (typeof entry.contentHash !== 'string') {
      fail(`${path}.contentHash`, 'must reference the passport content hash', 'INVALID_STRING');
    }
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Structured search over the catalog index.
 *
 * Every filter combines with boolean AND; a text query matches the name and the derived keywords.
 * The result is sorted by assetId so two runs return the same order.
 *
 * @param {object} index
 * @param {object} [query]
 * @returns {object[]}
 */
export function searchCatalog(index, query = {}) {
  const check = validateCatalogIndex(index);
  if (!check.ok) {
    throw new CatalogIndexError(
      `the catalog index is invalid: ${check.errors.map((error) => `${error.path} ${error.message}`).join('; ')}`,
      { code: 'INVALID_CATALOG_INDEX', details: { errors: check.errors.slice(0, 8) } },
    );
  }
  for (const key of Object.keys(query ?? {})) {
    if (!CATALOG_QUERY_FIELDS.includes(key)) {
      throw new CatalogIndexError(`unknown search field "${key}"`, { code: 'UNKNOWN_QUERY_FIELD', details: { key } });
    }
  }
  const text = typeof query.query === 'string' ? query.query.trim().toLowerCase() : '';
  const terms = text.length > 0 ? text.split(/\s+/).filter(Boolean) : [];
  const limit = Number.isInteger(query.limit) ? Math.max(1, Math.min(500, query.limit)) : 20;

  const matches = index.entries.filter((entry) => {
    if (query.categoryType && entry.categoryType !== query.categoryType) {
      return false;
    }
    if (query.placementSurfaceType && entry.placementSurfaceType !== query.placementSurfaceType) {
      return false;
    }
    if (query.scaleClassType && entry.scaleClassType !== query.scaleClassType) {
      return false;
    }
    if (query.licensePoolType && entry.licensePoolType !== query.licensePoolType) {
      return false;
    }
    if (query.subCategory && entry.subCategory !== query.subCategory) {
      return false;
    }
    const height = Number(entry.sizeMeters?.[1] ?? 0);
    if (Number.isFinite(query.minHeightMeters) && height < query.minHeightMeters) {
      return false;
    }
    if (Number.isFinite(query.maxHeightMeters) && height > query.maxHeightMeters) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }
    const haystack = `${entry.assetName.toLowerCase()} ${entry.keywords.join(' ')}`;
    return terms.every((term) => haystack.includes(term));
  });

  return matches.slice(0, limit);
}

/**
 * Suggest a category for an entry whose passport declares none, using the same rule table the
 * rest of the plugin uses. Kept here because it is a catalog-time concern.
 *
 * @param {string} assetName
 * @returns {{ categoryType: string, subCategory: string }}
 */
export function suggestClassification(assetName) {
  const { categoryType, subCategory } = classifyAsset({ assetName });
  return { categoryType, subCategory };
}
