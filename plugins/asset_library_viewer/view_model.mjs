/**
 * Maho Studio - asset library viewer: request assembly.
 *
 * The viewer presents a library; it does not re-derive one. Everything here reads the three documents
 * the publisher already wrote (catalog, passports, semantic cards) plus the co-occurrence distillate,
 * and shapes them for a browser. No GLB is opened to answer a list request, and no thumbnail is read,
 * because there are none: previews are rendered by the browser from the real mesh.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { PgpError } from '../../src/core/canonical.mjs';

/** Fields of a catalog entry the browser actually uses. */
const ENTRY_FIELDS = Object.freeze([
  'assetId',
  'assetName',
  'categoryType',
  'subCategory',
  'placementSurfaceType',
  'scaleClassType',
  'frontAxisType',
  'sizeMeters',
  'bottomCenterOffset',
  'triangleCount',
  'slotSurfaceTypes',
  'textureCount',
  'keywords',
  'relativePath',
]);

/** Raised when a library cannot be presented. */
export class LibraryViewError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'LibraryViewError',
      code: options.code ?? 'LIBRARY_VIEW_ERROR',
      details: options.details ?? {},
    });
    this.name = 'LibraryViewError';
  }
}

function readJson(filePath, fallback = null) {
  if (!existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Load the documents a library is made of, once per request.
 *
 * The catalog is the index; the semantic cards are keyed by asset id so a detail request never scans
 * the card array; co-occurrence is keyed the same way.
 *
 * @param {string} rootDirectory
 * @returns {{
 *   rootDirectory: string,
 *   index: object,
 *   cardsByAssetId: Map<string, object>,
 *   hintsByAssetId: Map<string, object[]>,
 * }}
 */
export function loadLibrary(rootDirectory) {
  const catalogPath = path.join(rootDirectory, 'Catalog', 'catalog_index.json');
  const index = readJson(catalogPath);
  if (index === null) {
    throw new LibraryViewError(`no catalog index at ${'Catalog/catalog_index.json'}`, {
      code: 'CATALOG_MISSING',
    });
  }
  const entries = Array.isArray(index.entries) ? index.entries : [];
  if (entries.length === 0) {
    throw new LibraryViewError('the catalog index lists no assets', { code: 'CATALOG_EMPTY' });
  }

  const cardsByAssetId = new Map();
  const cardsDocument = readJson(path.join(rootDirectory, 'Catalog', 'semantic_cards.json'));
  for (const card of cardsDocument?.cards ?? []) {
    if (typeof card.assetId === 'string') {
      cardsByAssetId.set(card.assetId, card);
    }
  }

  const hintsByAssetId = new Map();
  const occurrence = readJson(path.join(rootDirectory, 'Catalog', 'scene_cooccurrence.json'));
  for (const record of occurrence?.assetCoOccurrence ?? []) {
    if (typeof record.assetId === 'string' && Array.isArray(record.neighbors)) {
      hintsByAssetId.set(record.assetId, record.neighbors);
    }
  }

  return { rootDirectory, index, cardsByAssetId, hintsByAssetId, referenceTexturesByAssetId: new Map() };
}

/**
 * Present one catalog entry the way the grid consumes it.
 *
 * `slotAlbedoUrls` carries the REFERENCE albedo the import brought with it, one entry per slot, or
 * null where the slot has none. It is deliberately named "reference": these are the constraints the
 * look-dev stage starts from, not the asset's final appearance, and the tile that shows them says so.
 */
function presentEntry(entry, cardsByAssetId, referenceTextures) {
  const presented = {};
  for (const field of ENTRY_FIELDS) {
    presented[field] = entry[field];
  }
  const card = cardsByAssetId.get(entry.assetId) ?? null;
  presented.semanticProfileType = card?.semanticProfileType ?? null;
  presented.usageSummary = card?.usageSummary ?? null;
  presented.slots = referenceTextures?.slots ?? [];
  presented.slotCount = presented.slots.length;
  return presented;
}

/**
 * Read the reference textures a passport records.
 *
 * Memoised on the library object because a list request presents up to a page of entries and each
 * passport is a few kilobytes: reading it once per asset per request is cheap, reading it on every
 * keystroke for the whole catalog would not be.
 *
 * @param {object} library
 * @param {object} entry a catalog entry
 * @returns {{ slots: object[] }}
 */
function referenceTexturesFor(library, entry) {
  if (library.referenceTexturesByAssetId.has(entry.assetId)) {
    return library.referenceTexturesByAssetId.get(entry.assetId);
  }
  const passportPath = path.join(library.rootDirectory, ...entry.relativePath.split('/'), 'asset.mspec.json');
  const passport = readJson(passportPath);
  const slots = Array.isArray(passport?.slots) ? passport.slots : [];
  const fileUrl = (relativePath) => (typeof relativePath === 'string' ? `/files/${relativePath}` : null);
  const value = {
    slots: slots
      .slice()
      .sort((left, right) => (left.slotIndex ?? 0) - (right.slotIndex ?? 0))
      .map((slot) => ({
        slotIndex: slot.slotIndex ?? 0,
        slotName: slot.slotName ?? '',
        semanticSurfaceType: slot.semanticSurfaceType ?? null,
        // The three maps a metallic-roughness material needs. Absent roles stay null so the shader
        // falls back to the scalar factors rather than to a guess.
        albedoUrl: fileUrl(slot.textures?.albedo),
        normalUrl: fileUrl(slot.textures?.normal),
        ormUrl: fileUrl(slot.textures?.orm),
        metallicFactor: typeof slot.metallicFactor === 'number' ? slot.metallicFactor : 0,
        roughnessFactor: typeof slot.roughnessFactor === 'number' ? slot.roughnessFactor : 1,
        emissiveIntensity: typeof slot.emissiveIntensity === 'number' ? slot.emissiveIntensity : 0,
        shadingModelType: slot.shadingModelType ?? 'DefaultLit',
        blendModeType: slot.blendModeType ?? 'Opaque',
      })),
  };
  library.referenceTexturesByAssetId.set(entry.assetId, value);
  return value;
}

/**
 * Answer a list request.
 *
 * Filtering is done over the index rather than over the filesystem, so a keystroke never touches the
 * disk beyond the documents loaded above.
 *
 * @param {object} library a value from `loadLibrary`
 * @param {{ q?: string, categoryType?: string, semanticProfileType?: string, limit?: number, offset?: number }} query
 * @returns {{ total: number, offset: number, limit: number, assets: object[] }}
 */
export function listAssets(library, query = {}) {
  const needle = String(query.q ?? '').trim().toLowerCase();
  const categoryType = String(query.categoryType ?? '').trim();
  const profileType = String(query.semanticProfileType ?? '').trim();
  const limit = Number.isInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 200) : 60;
  const offset = Number.isInteger(query.offset) && query.offset > 0 ? query.offset : 0;

  const matched = [];
  for (const entry of library.index.entries) {
    if (categoryType.length > 0 && entry.categoryType !== categoryType) {
      continue;
    }
    if (profileType.length > 0) {
      const card = library.cardsByAssetId.get(entry.assetId);
      if (card?.semanticProfileType !== profileType) {
        continue;
      }
    }
    if (needle.length > 0) {
      const haystack = `${entry.assetName} ${entry.assetId} ${(entry.keywords ?? []).join(' ')}`.toLowerCase();
      if (haystack.includes(needle) === false) {
        continue;
      }
    }
    matched.push(entry);
  }
  matched.sort((left, right) => (left.assetId < right.assetId ? -1 : 1));
  return {
    total: matched.length,
    offset,
    limit,
    assets: matched
      .slice(offset, offset + limit)
      .map((entry) =>
        presentEntry(entry, library.cardsByAssetId, referenceTexturesFor(library, entry)),
      ),
  };
}

/**
 * Answer a detail request: passport from disk, card and neighbours from memory.
 *
 * @param {object} library a value from `loadLibrary`
 * @param {string} assetId
 * @returns {object}
 */
export function readAssetDetail(library, assetId) {
  const entry = library.index.entries.find((candidate) => candidate.assetId === assetId);
  if (!entry) {
    throw new LibraryViewError(`no asset "${assetId}" in this library`, {
      code: 'ASSET_NOT_FOUND',
      details: { assetId },
    });
  }
  const passportPath = path.join(library.rootDirectory, ...entry.relativePath.split('/'), 'asset.mspec.json');
  const passport = readJson(passportPath);
  if (passport === null) {
    throw new LibraryViewError(`asset "${assetId}" has no passport on disk`, {
      code: 'PASSPORT_MISSING',
      details: { assetId },
    });
  }
  const card = library.cardsByAssetId.get(assetId) ?? null;
  const hints = library.hintsByAssetId.get(assetId) ?? [];
  const neighbourNames = new Map(
    library.index.entries.map((candidate) => [candidate.assetId, candidate.assetName]),
  );
  return {
    entry: presentEntry(entry, library.cardsByAssetId, referenceTexturesFor(library, entry)),
    passport,
    semanticCard: card,
    neighbours: hints.slice(0, 12).map((hint) => ({
      assetId: hint.neighborAssetId,
      assetName: neighbourNames.get(hint.neighborAssetId) ?? hint.neighborName ?? hint.neighborAssetId,
      categoryType: hint.neighborCategoryType ?? null,
      coCount: hint.coCount,
      medianDistanceMeters: hint.medianDistanceMeters,
      medianDeltaYMeters: hint.medianDeltaYMeters ?? null,
    })),
    meshUrl: `/files/${entry.relativePath}/mesh.glb`,
    slotTextures: (passport.slots ?? []).map((slot) => ({
      slotIndex: slot.slotIndex,
      slotName: slot.slotName,
      semanticSurfaceType: slot.semanticSurfaceType,
      uvLayoutType: slot.uvLayoutType,
      textures: Object.fromEntries(
        Object.entries(slot.textures ?? {}).map(([role, relativePath]) => [role, `/files/${relativePath}`]),
      ),
    })),
  };
}

/** Counts and provenance for the header strip. */
export function describeLibrary(library) {
  const categoryCounts = {};
  for (const entry of library.index.entries) {
    categoryCounts[entry.categoryType] = (categoryCounts[entry.categoryType] ?? 0) + 1;
  }
  const profileCounts = {};
  for (const card of library.cardsByAssetId.values()) {
    profileCounts[card.semanticProfileType] = (profileCounts[card.semanticProfileType] ?? 0) + 1;
  }
  return {
    assetCount: library.index.entries.length,
    categoryCounts,
    semanticProfileCounts: profileCounts,
    semanticCardCount: library.cardsByAssetId.size,
    coOccurrenceAssetCount: library.hintsByAssetId.size,
    catalogContentHash: library.index.contentHash ?? null,
  };
}

/**
 * Resolve a browser-supplied file path inside the library.
 *
 * Every file request goes through here. A path that leaves the library root is refused rather than
 * normalised into something inside it: serving `../../` would turn a viewer into a filesystem read.
 *
 * @param {string} rootDirectory
 * @param {string} relativePath
 * @returns {string | null} absolute path, or null when the request must be refused
 */
export function resolveLibraryFile(rootDirectory, relativePath) {
  const decoded = decodeURIComponent(relativePath);
  if (decoded.includes('\0')) {
    return null;
  }
  const rootAbsolute = path.resolve(rootDirectory);
  const candidate = path.resolve(rootAbsolute, decoded);
  if (candidate !== rootAbsolute && !candidate.startsWith(`${rootAbsolute}${path.sep}`)) {
    return null;
  }
  if (existsSync(candidate) === false) {
    return null;
  }
  const stats = statSync(candidate);
  if (stats.isFile() === false) {
    return null;
  }
  return candidate;
}