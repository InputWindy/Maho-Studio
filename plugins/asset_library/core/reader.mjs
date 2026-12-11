/**
 * Maho Studio - asset library plugin: catalog reader.
 *
 * WHAT THIS TURNS INTO WHAT
 *   A library directory on disk becomes the frozen `maho.pgp.asset_source_package/v1` that `Op.0`
 *   already consumes. That is the whole job: this plugin adds an INPUT, it does not extend the
 *   pipeline. Nothing downstream learns that the assets came from a library rather than from an
 *   engine export.
 *
 * WHAT IT READS
 *     <root>/Catalog/catalog_index.json      optional; ordering and the published entry list
 *     <root>/Library/**\/asset.mspec.json    one passport per entry
 *     <root>/<geometry.meshPath>             the shipped mesh
 *
 *   The catalog index is a convenience, not a requirement: a library without one is read by walking
 *   `Library/` directly. A library WITH one is checked against it, so a stale index is reported
 *   instead of silently changing what the caller sees.
 *
 * WHAT IT REFUSES TO DO
 *   - **Never trusts a stored count over the bytes.** The passport's `triangleCount` is compared to
 *     the real GLB; a disagreement is reported and the measured value wins, because the mesh is what
 *     ships.
 *   - **Never ships a dangling path.** An entry whose mesh is not on disk, or whose GLB has no
 *     triangle, is dropped with a structured diagnostic.
 *   - **Never claims an origin the library does not track.** The frozen package needs a
 *     `sourceType`, and a clean passport does not record where an asset originally came from, so the
 *     plugin takes it as a caller-supplied default and says so in the diagnostics.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { PgpError, contentHash } from '../../../src/core/canonical.mjs';
import { ASSET_SOURCE_PACKAGE_SCHEMA, PGP_SCHEMA_VERSION, ASSET_SOURCE_TYPES } from '../../../src/core/ir_schemas.mjs';
import { probeGlbGeometry } from '../../../src/support/glb_probe.mjs';
import { normalizePassport, validatePassport } from './passport.mjs';
import { buildCatalogIndex, validateCatalogIndex } from './catalog.mjs';

/** File name of the per-entry passport inside the library tree. */
export const PASSPORT_FILE_NAME = 'asset.mspec.json';

/** Relative path of the light index inside a library. */
export const CATALOG_INDEX_RELATIVE_PATH = 'Catalog/catalog_index.json';

/**
 * Directories never descended into while discovering passports.
 *
 * Every dot-directory is skipped rather than named individually: a checked-out library may carry
 * any version-control working copy at its root, and walking into one would index the same passport
 * twice through its metadata store. Skipping the whole dot-namespace is both shorter and stricter
 * than an enumerated list, and it cannot go stale when a new tool adds another metadata directory.
 */
const SKIPPED_DIRECTORY_NAMES = Object.freeze(['node_modules']);

function isSkippedDirectory(name) {
  return name.startsWith('.') || SKIPPED_DIRECTORY_NAMES.includes(name);
}

/** Raised when a library directory cannot be read. */
export class AssetLibraryReadError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'AssetLibraryReadError',
      code: options.code ?? 'ASSET_LIBRARY_READ_ERROR',
      details: options.details ?? {},
    });
    this.name = 'AssetLibraryReadError';
  }
}

function toPosixPath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

function identifierToken(value, fallback) {
  const token = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
  return token.length > 0 ? token : fallback;
}

/**
 * Recursively collect every passport file below `root/Library`.
 *
 * Exported because the publisher must rebuild the catalog from what is on disk without going
 * through the reader's index validation: a stale or invalid index is precisely the situation a
 * rebuild is there to repair.
 *
 * @param {string} rootDirectory
 * @returns {string[]} absolute paths, sorted
 */
export function listPassportFiles(rootDirectory) {
  const libraryRoot = path.join(rootDirectory, 'Library');
  if (!existsSync(libraryRoot) || !statSync(libraryRoot).isDirectory()) {
    return [];
  }
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && isSkippedDirectory(entry.name)) {
        continue;
      }
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (entry.name === PASSPORT_FILE_NAME) {
        found.push(absolutePath);
      }
    }
  };
  walk(libraryRoot);
  return found.sort();
}

/**
 * Read a library directory into a frozen `asset_source_package`.
 *
 * @param {{
 *   rootDirectory: string,
 *   assetIds?: string[] | null,
 *   packageId?: string | null,
 *   sourceType?: string | null,
 *   kitName?: string | null,
 * }} input
 * @returns {{ assetSourcePackage: object, diagnostics: object }}
 */
export function readAssetLibrary(input) {
  if (!input || typeof input.rootDirectory !== 'string' || input.rootDirectory.length === 0) {
    throw new AssetLibraryReadError('readAssetLibrary requires a rootDirectory', { code: 'INVALID_ROOT' });
  }
  const rootDirectory = path.resolve(input.rootDirectory);
  if (!existsSync(rootDirectory) || !statSync(rootDirectory).isDirectory()) {
    throw new AssetLibraryReadError('the library root is not a directory', { code: 'INVALID_ROOT' });
  }

  const requestedSourceType = input.sourceType ?? 'ExternalDccImported';
  if (!ASSET_SOURCE_TYPES.includes(requestedSourceType)) {
    throw new AssetLibraryReadError(
      `sourceType must be one of ${ASSET_SOURCE_TYPES.join('|')}, received "${String(requestedSourceType)}"`,
      { code: 'INVALID_SOURCE_TYPE' },
    );
  }

  const diagnostics = {
    rootDirectoryRelativeToCaller: null,
    indexDiagnostics: [],
    droppedEntries: [],
    warnings: [],
    triangleCountCorrections: [],
    nonRepresentableSlotParameters: [],
    indexEntryCount: 0,
    discoveredPassportCount: 0,
  };

  // ── 1. The published index, when present, is checked rather than trusted. ────────────────────
  const indexPath = path.join(rootDirectory, ...CATALOG_INDEX_RELATIVE_PATH.split('/'));
  let catalogIndex = null;
  if (existsSync(indexPath)) {
    try {
      catalogIndex = JSON.parse(readFileSync(indexPath, 'utf8'));
    } catch (error) {
      throw new AssetLibraryReadError(`the catalog index is not readable JSON: ${error?.message ?? String(error)}`, {
        code: 'INDEX_UNREADABLE',
      });
    }
    const indexCheck = validateCatalogIndex(catalogIndex);
    if (!indexCheck.ok) {
      throw new AssetLibraryReadError(
        `the catalog index is invalid: ${indexCheck.errors
          .slice(0, 6)
          .map((error) => `${error.path} ${error.message}`)
          .join('; ')}`,
        { code: 'INVALID_INDEX', details: { errors: indexCheck.errors.slice(0, 8) } },
      );
    }
    diagnostics.indexEntryCount = catalogIndex.entries.length;
  }

  // ── 2. Discover passports. ──────────────────────────────────────────────────────────────────
  const passportFiles = listPassportFiles(rootDirectory);
  diagnostics.discoveredPassportCount = passportFiles.length;
  if (passportFiles.length === 0) {
    throw new AssetLibraryReadError(
      'the library contains no Library/**/asset.mspec.json; nothing to ingest',
      { code: 'NO_PASSPORT_FOUND' },
    );
  }

  const requestedIds =
    Array.isArray(input.assetIds) && input.assetIds.length > 0 ? new Set(input.assetIds) : null;
  const acceptedEntries = [];
  const acceptedPassports = [];

  for (const passportPath of passportFiles) {
    const relativePath = toPosixPath(path.relative(rootDirectory, passportPath));
    let rawDocument;
    try {
      rawDocument = JSON.parse(readFileSync(passportPath, 'utf8'));
    } catch (error) {
      diagnostics.droppedEntries.push({
        diagnosticType: 'PassportUnreadable',
        relativePath,
        message: `the passport is not readable JSON: ${error?.message ?? String(error)}`,
      });
      continue;
    }

    let normalized;
    try {
      normalized = normalizePassport(rawDocument, {
        sourceLabel: typeof rawDocument?.assetId === 'string' ? rawDocument.assetId : relativePath,
      });
    } catch (error) {
      diagnostics.droppedEntries.push({
        diagnosticType: error?.code ?? 'PassportNormalisationFailed',
        relativePath,
        message: error?.message ?? String(error),
      });
      continue;
    }
    const { passport } = normalized;
    if (requestedIds !== null && !requestedIds.has(passport.assetId)) {
      continue;
    }
    const passportCheck = validatePassport(passport);
    if (!passportCheck.ok) {
      diagnostics.droppedEntries.push({
        diagnosticType: 'PassportInvalid',
        relativePath,
        message: passportCheck.errors
          .slice(0, 4)
          .map((error) => `${error.path} ${error.message}`)
          .join('; '),
      });
      continue;
    }

    // ── 3. The shipped bytes decide the geometry facts. ──────────────────────────────────────
    const meshAbsolutePath = path.join(rootDirectory, ...passport.geometry.meshPath.split('/'));
    if (!existsSync(meshAbsolutePath)) {
      diagnostics.droppedEntries.push({
        diagnosticType: 'MeshFileMissing',
        relativePath,
        assetId: passport.assetId,
        message: 'the passport declares a mesh that is not on disk',
      });
      continue;
    }
    const geometry = probeGlbGeometry(meshAbsolutePath);
    if (geometry.triangleCount < 1 || !geometry.presentStreamTypes.includes('Position')) {
      diagnostics.droppedEntries.push({
        diagnosticType: 'GeometryUnusable',
        relativePath,
        assetId: passport.assetId,
        message: geometry.diagnostics.map((entry) => entry.message).join('; ') || 'the mesh has no triangle',
      });
      continue;
    }
    if (passport.geometry.triangleCount !== geometry.triangleCount) {
      diagnostics.triangleCountCorrections.push({
        assetId: passport.assetId,
        declared: passport.geometry.triangleCount,
        measured: geometry.triangleCount,
      });
    }

    for (const slot of passport.slots) {
      const authored = {
        ...(Number.isFinite(slot.roughnessFactor) ? { roughnessFactor: slot.roughnessFactor } : {}),
        ...(Number.isFinite(slot.metallicFactor) ? { metallicFactor: slot.metallicFactor } : {}),
        ...(slot.emissiveIntensity > 0 ? { emissiveIntensity: slot.emissiveIntensity } : {}),
      };
      if (Object.keys(authored).length > 0) {
        diagnostics.nonRepresentableSlotParameters.push({
          assetId: passport.assetId,
          slotName: slot.slotName,
          parameters: authored,
          reasonType: 'NoPerSlotParameterChannelInSchemaV1',
        });
      }
    }

    acceptedPassports.push({ passport, relativePath });
    acceptedEntries.push({
      assetId: passport.assetId,
      assetName: passport.assetName,
      categoryType: passport.categoryType,
      meshPath: passport.geometry.meshPath,
      boundsMin: [...passport.geometry.boundsMin],
      boundsMax: [...passport.geometry.boundsMax],
      triangleCount: geometry.triangleCount,
      lodPaths: [...passport.geometry.lodPaths],
      frontAxisType: passport.frontAxisType,
      pivotType: passport.pivotType,
      presentStreamTypes: geometry.presentStreamTypes,
      materialSlotInputs: passport.slots
        .slice()
        .sort((left, right) => left.slotIndex - right.slotIndex)
        .map((slot) => ({
          slotIndex: slot.slotIndex,
          slotName: slot.slotName,
          semanticSurfaceType: slot.semanticSurfaceType,
          uvLayoutType: slot.uvLayoutType,
          textures: { ...slot.textures },
        })),
      initialScalars: {},
      initialVectors: {},
      constraintStrengthOverrideType: null,
    });
  }

  if (acceptedEntries.length === 0) {
    throw new AssetLibraryReadError(
      'the library yielded no entry that satisfies the frozen package contract; see the diagnostics for every dropped entry',
      { code: 'NO_INGESTIBLE_ASSET', details: { droppedEntryCount: diagnostics.droppedEntries.length } },
    );
  }

  acceptedEntries.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));

  // ── 4. Cross-check against the published index order and membership. ───────────────────────
  if (catalogIndex !== null) {
    const publishedIds = new Set(catalogIndex.entries.map((entry) => entry.assetId));
    const ingestedIds = new Set(acceptedEntries.map((entry) => entry.assetId));
    const publishedButMissing = [...publishedIds].filter((assetId) => !ingestedIds.has(assetId)).sort();
    if (publishedButMissing.length > 0) {
      diagnostics.indexDiagnostics.push({
        diagnosticType: 'IndexEntriesNotIngested',
        message: 'the catalog index lists entries whose passports are absent, invalid or not selected',
        assetIds: publishedButMissing.slice(0, 24),
        totalCount: publishedButMissing.length,
      });
    }
    const ingestedButUnpublished = [...ingestedIds].filter((assetId) => !publishedIds.has(assetId)).sort();
    if (ingestedButUnpublished.length > 0) {
      diagnostics.indexDiagnostics.push({
        diagnosticType: 'PassportsNotInIndex',
        message: 'the library holds passports the catalog index does not publish; re-publish the index',
        assetIds: ingestedButUnpublished.slice(0, 24),
        totalCount: ingestedButUnpublished.length,
      });
    }
  }

  const kitToken = identifierToken(input.kitName ?? catalogIndex?.kitName ?? 'catalog', 'catalog');
  const assetSourcePackage = {
    schemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    packageId:
      typeof input.packageId === 'string' && input.packageId.length > 0
        ? input.packageId
        : `pkg_assetlib_${kitToken}`,
    sourceType: requestedSourceType,
    assetEntries: acceptedEntries,
  };

  diagnostics.warnings.push(
    'a clean passport does not record each asset\u2019s original origin, so sourceType is the caller-supplied default rather than a per-asset fact',
  );

  return {
    assetSourcePackage,
    diagnostics: {
      ...diagnostics,
      acceptedEntryCount: acceptedEntries.length,
      schemaHash: contentHash(assetSourcePackage),
      catalogIndexHash: catalogIndex?.contentHash ?? null,
      derivedCatalogIndex:
        acceptedPassports.length > 0
          ? buildCatalogIndex(acceptedPassports, {
              kitId: catalogIndex?.kitId ?? null,
              kitName: catalogIndex?.kitName ?? input.kitName ?? null,
            })
          : null,
    },
  };
}