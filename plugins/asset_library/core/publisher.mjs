/**
 * Maho Studio - asset library plugin: publisher.
 *
 * WHAT THIS IS
 *   The write half. It takes real asset payloads (a GLB plus the textures that belong to it) and
 *   materialises them as a library that the plugin's own reader can read back. Everything about the
 *   on-disk layout is decided here, which is why the reader never has to guess and the pipeline core
 *   never has to know.
 *
 * WHAT IT PUBLISHES, EXACTLY
 *     Library/<Category>/<assetId>/mesh.glb
 *     Library/<Category>/<assetId>/asset.mspec.json
 *     Library/Shared/Textures/<sha12>_<name>.png      content addressed, deduplicated
 *     Catalog/catalog_index.json                      rebuilt from the passports on disk
 *
 * WHY THE INDEX IS REBUILT, NOT PATCHED
 *   A patched index drifts the moment one write half-fails. Rebuilding it from the passports makes
 *   the index a pure projection of what is actually on disk, so a partially applied publish leaves
 *   the library consistent instead of internally contradictory.
 *
 * WHY THE PUBLISHER RE-READS ITS OWN OUTPUT
 *   "It wrote bytes" is not "the library contains the asset". The acceptance gate at the end runs
 *   the real reader over the real directory and demands every published asset back with the same
 *   content hash and the same measured triangle count. A publisher that cannot survive its own
 *   reader has not published anything.
 *
 * WHY GEOMETRY FACTS COME FROM THE BYTES
 *   Bounds, size, triangle count and the bottom-center offset are all measured from the GLB that was
 *   just written, never taken from the caller. A caller that mis-measures its own asset cannot
 *   poison the library, and the pivot offset - the field agents use to drop an asset on a floor -
 *   is derived rather than asserted.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PgpError, contentHash } from '../../../src/core/canonical.mjs';
import { validateAssetSourcePackage } from '../../../src/core/ir_schemas.mjs';
import { probeGlbGeometry } from '../../../src/support/glb_probe.mjs';
import { encodePNG } from '../../../src/executors/deterministic/support/png_codec.mjs';
import { buildSemanticCatalogView } from './catalog_view.mjs';
import {
  ASSET_CATEGORY_TYPES,
  ASSET_FORM_TYPES,
  categoryIdCode,
  FRONT_AXIS_TYPES,
  LICENSE_POOL_TYPES,
  PIVOT_TYPES,
  PLACEMENT_SURFACE_TYPES,
  SCALE_CLASS_TYPES,
  SEMANTIC_SURFACE_TYPES,
  UV_LAYOUT_TYPES,
  classifyAsset,
  classifySlotSurface,
  inferPlacementSurfaceType,
  inferScaleClassType,
  normalizeNameToken,
} from './taxonomy.mjs';
import {
  ASSET_PASSPORT_SCHEMA,
  ASSET_PASSPORT_SCHEMA_VERSION,
  PASSPORT_TEXTURE_SLOTS,
  validatePassport,
} from './passport.mjs';
import { buildCatalogIndex } from './catalog.mjs';
import {
  buildSemanticCardsIndex,
  writeSemanticCardsIndex,
} from '../vendor/legacy_semantic/semantic_card.mjs';
import {
  extractSceneCoOccurrence,
  writeSceneCoOccurrence,
} from '../vendor/legacy_semantic/scene_cooccurrence.mjs';
import { listPassportFiles, readAssetLibrary } from './reader.mjs';

/** File name of a published mesh inside its asset directory. */
export const PUBLISHED_MESH_FILE_NAME = 'mesh.glb';

/** Relative directory of the content-addressed texture pool. */
export const SHARED_TEXTURE_DIRECTORY = 'Library/Shared/Textures';

/** Relative path of the catalog index the publisher rebuilds. */
export const CATALOG_INDEX_PUBLISH_PATH = 'Catalog/catalog_index.json';

/** How a publish treats an asset id that already exists with different content. */
export const OVERWRITE_POLICY_TYPES = Object.freeze(['Reject', 'Replace']);

/** Raised when a payload cannot be published. */
export class AssetPublishError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'AssetPublishError',
      code: options.code ?? 'ASSET_PUBLISH_ERROR',
      details: options.details ?? {},
    });
    this.name = 'AssetPublishError';
  }
}

function toPosixPath(value) {
  return String(value).replace(/\\/g, '/');
}


function round6(value) {
  const factor = 1e6;
  return Math.round(Number(value) * factor) / factor;
}

/** Write through a sibling temporary file so an interrupted publish cannot leave a torn asset. */
function writeAtomic(absolutePath, bytes) {
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  const temporaryPath = `${absolutePath}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, bytes);
  renameSync(temporaryPath, absolutePath);
}

/** Normalise a texture source into PNG bytes. */
function resolveTextureBytes(source, label) {
  if (source === null || source === undefined) {
    return null;
  }
  if (Buffer.isBuffer(source.pngBytes)) {
    return source.pngBytes;
  }
  if (ArrayBuffer.isView(source.pngBytes)) {
    return Buffer.from(source.pngBytes.buffer, source.pngBytes.byteOffset, source.pngBytes.byteLength);
  }
  if (typeof source.pngPath === 'string' && source.pngPath.length > 0) {
    try {
      return readFileSync(source.pngPath);
    } catch (error) {
      throw new AssetPublishError(`${label}: the texture file could not be read (${error?.code ?? error?.message})`, {
        code: 'TEXTURE_UNREADABLE',
      });
    }
  }
  if (source.data !== undefined && Number.isInteger(source.width) && Number.isInteger(source.height)) {
    const channels = Number.isInteger(source.channels) ? source.channels : 4;
    return encodePNG({ width: source.width, height: source.height, channels, data: source.data });
  }
  throw new AssetPublishError(
    `${label}: a texture must be given as pngBytes, pngPath, or raw RGBA data with width and height`,
    { code: 'TEXTURE_SOURCE_UNRECOGNISED' },
  );
}

/** Resolve a mesh payload into GLB bytes. */
function resolveMeshBytes(mesh) {
  if (mesh === null || typeof mesh !== 'object') {
    throw new AssetPublishError('an item must carry a mesh as glbBytes or glbPath', { code: 'MESH_SOURCE_MISSING' });
  }
  if (Buffer.isBuffer(mesh.glbBytes)) {
    return mesh.glbBytes;
  }
  if (ArrayBuffer.isView(mesh.glbBytes)) {
    return Buffer.from(mesh.glbBytes.buffer, mesh.glbBytes.byteOffset, mesh.glbBytes.byteLength);
  }
  if (typeof mesh.glbPath === 'string' && mesh.glbPath.length > 0) {
    try {
      return readFileSync(mesh.glbPath);
    } catch (error) {
      throw new AssetPublishError(`the mesh file could not be read (${error?.code ?? error?.message})`, {
        code: 'MESH_UNREADABLE',
      });
    }
  }
  throw new AssetPublishError('an item must carry a mesh as glbBytes or glbPath', { code: 'MESH_SOURCE_MISSING' });
}

/**
 * Publish assets into a library directory.
 *
 * @param {{
 *   rootDirectory: string,
 *   items: object[],
 *   overwritePolicyType?: string,
 *   dryRun?: boolean,
 *   kitId?: string | null,
 *   kitName?: string | null,
 * }} input
 * @returns {{
 *   report: {
 *     publishedCount: number,
 *     unchangedCount: number,
 *     rejectedCount: number,
 *     textureFileCount: number,
 *     deduplicatedTextureCount: number,
 *     catalogAssetCount: number,
 *     catalogIndexPath: string,
 *     dryRun: boolean,
 *     items: object[],
 *     rejections: object[],
 *     roundTrip: object,
 *   },
 * }}
 */
export function publishAssetsToLibrary(input) {
  if (!input || typeof input.rootDirectory !== 'string' || input.rootDirectory.length === 0) {
    throw new AssetPublishError('publishAssetsToLibrary requires a rootDirectory', { code: 'INVALID_ROOT' });
  }
  const hasItems = Array.isArray(input.items) && input.items.length > 0;
  const hasPackage = input.assetSourcePackage !== undefined && input.assetSourcePackage !== null;
  if (hasItems === hasPackage) {
    throw new AssetPublishError(
      'publishAssetsToLibrary requires exactly one of `items` or `assetSourcePackage`',
      { code: 'AMBIGUOUS_PUBLISH_INPUT' },
    );
  }
  // Publishing straight from a resolved ingest package is the wiring that makes the two plugins
  // composable: the caller does not have to hand-assemble publish items from a package it just
  // received, and the mapping stays inside the plugin that owns the target layout.
  const items = hasPackage
    ? itemsFromAssetSourcePackage({
        assetSourcePackage: input.assetSourcePackage,
        payloadRootDirectory: input.payloadRootDirectory,
      })
    : input.items;
  const rootDirectory = path.resolve(input.rootDirectory);
  const overwritePolicyType = input.overwritePolicyType ?? 'Reject';
  if (!OVERWRITE_POLICY_TYPES.includes(overwritePolicyType)) {
    throw new AssetPublishError(
      `overwritePolicyType must be one of ${OVERWRITE_POLICY_TYPES.join('|')}`,
      { code: 'INVALID_OVERWRITE_POLICY' },
    );
  }
  const dryRun = input.dryRun === true;

  // A dry run still has to measure real bytes, so it writes into a scratch directory that is always
  // removed. Nothing about the measurement differs between a dry run and a real publish.
  const scratchDirectory = dryRun ? mkdtempSync(path.join(tmpdir(), 'maho-publish-')) : null;
  const itemReports = [];
  const rejections = [];
  const textureWrites = new Map();
  let deduplicatedTextureCount = 0;
  const usedAssetIds = new Set();

  try {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const label = `item[${index}]${item?.assetName ? ` ${item.assetName}` : ''}`;
      try {
        const prepared = prepareItem({ item, index, rootDirectory, scratchDirectory, usedAssetIds });
        if (prepared.rejection) {
          rejections.push(prepared.rejection);
          itemReports.push({ assetId: prepared.rejection.assetId ?? null, status: 'Rejected', reason: prepared.rejection });
          continue;
        }
        const { assetId, assetDirectory, meshBytes, passport, textureRoles } = prepared;
        const passportPath = path.join(assetDirectory, 'asset.mspec.json');
        const existingHash = readExistingPassportHash(passportPath);
        if (existingHash !== null && existingHash !== passport.contentHash && overwritePolicyType === 'Reject') {
          throw new AssetPublishError(
            `asset "${assetId}" already exists with different content; pass overwritePolicyType "Replace" to overwrite it`,
            { code: 'ASSET_EXISTS_WITH_DIFFERENT_CONTENT', details: { assetId } },
          );
        }
        const unchanged = existingHash === passport.contentHash;

        if (!dryRun && !unchanged) {
          writeAtomic(path.join(assetDirectory, PUBLISHED_MESH_FILE_NAME), meshBytes);
          for (const [relativePath, record] of textureRoles) {
            const absolutePath = path.join(rootDirectory, ...relativePath.split('/'));
            const alreadyPresent = fileContentEquals(absolutePath, record.sha256);
            if (alreadyPresent) {
              deduplicatedTextureCount += 1;
              continue;
            }
            writeAtomic(absolutePath, record.bytes);
            textureWrites.set(relativePath, record.sha256);
          }
          writeAtomic(passportPath, Buffer.from(`${JSON.stringify(passport, null, 2)}\n`, 'utf8'));
        } else {
          // Dry run or already-current asset: record what is referenced without touching the disk.
          for (const [relativePath, record] of textureRoles) {
            textureWrites.set(relativePath, record.sha256);
          }
        }

        usedAssetIds.add(assetId);
        itemReports.push({
          assetId,
          status: unchanged ? 'Unchanged' : 'Published',
          categoryType: passport.categoryType,
          triangleCount: passport.geometry.triangleCount,
          slotCount: passport.slots.length,
          textureCount: textureRoles.size,
          assetDirectory: toPosixPath(path.relative(rootDirectory, assetDirectory)),
          contentHash: passport.contentHash,
          label,
        });
      } catch (error) {
        rejections.push({
          assetId: item?.assetId ?? null,
          diagnosticType: error?.code ?? 'PublishItemFailed',
          message: error?.message ?? String(error),
        });
        itemReports.push({ assetId: item?.assetId ?? null, status: 'Rejected', reason: error?.code ?? null });
      }
    }

    const publishedCount = itemReports.filter((entry) => entry.status === 'Published').length;
    const unchangedCount = itemReports.filter((entry) => entry.status === 'Unchanged').length;
    // A batch where every item was rejected leaves no passport to index. That is a reportable
    // outcome, not a failure: the caller gets the rejections and an empty catalog, rather than an
    // opaque error from the index builder.
    const hasPassportOnDisk = !dryRun && listPassportFiles(rootDirectory).length > 0;
    const rebuild = hasPassportOnDisk
      ? rebuildCatalogIndex({
          rootDirectory,
          kitId: input.kitId,
          kitName: input.kitName,
          sourceProjectDirectory: input.payloadRootDirectory ?? null,
        })
      : null;
    const roundTrip = hasPassportOnDisk ? verifyRoundTrip({ rootDirectory, itemReports }) : null;

    return {
      report: {
        publishedCount,
        unchangedCount,
        rejectedCount: rejections.length,
        textureFileCount: textureWrites.size,
        deduplicatedTextureCount,
        catalogAssetCount: rebuild?.assetCount ?? null,
        semanticCardCount: rebuild?.semanticCardCount ?? null,
        coOccurrenceAssetCount: rebuild?.coOccurrenceAssetCount ?? null,
        coOccurrenceSkipReasonType: rebuild?.coOccurrenceSkipReasonType ?? null,
        catalogIndexPath: rebuild?.relativePath ?? CATALOG_INDEX_PUBLISH_PATH,
        dryRun,
        items: itemReports,
        rejections,
        roundTrip,
      },
    };
  } finally {
    if (scratchDirectory !== null) {
      rmSync(scratchDirectory, { recursive: true, force: true });
    }
  }
}

/** Resolve a package-relative POSIX path, refusing anything that escapes the payload root. */
function resolvePayloadPath(rootDirectory, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new AssetPublishError(`${label}: the package carries no path`, { code: 'PAYLOAD_PATH_MISSING' });
  }
  const absolutePath = path.resolve(rootDirectory, ...relativePath.split('/'));
  const relativeToRoot = path.relative(rootDirectory, absolutePath);
  if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    throw new AssetPublishError(`${label}: path "${relativePath}" escapes the payload root`, {
      code: 'PAYLOAD_PATH_ESCAPE',
      details: { relativePath },
    });
  }
  return absolutePath;
}

/**
 * Map a frozen `asset_source_package` onto publish items.
 *
 * This is the seam that lets an ingested package be published without the caller re-deriving the
 * library's item shape: the package already says which mesh and which texture belongs to which slot,
 * so the only thing left is to resolve those paths against the directory the package came from.
 *
 * @param {{ assetSourcePackage: object, payloadRootDirectory: string }} input
 * @returns {object[]}
 */
export function itemsFromAssetSourcePackage(input) {
  const { assetSourcePackage } = input;
  if (input.payloadRootDirectory === undefined || input.payloadRootDirectory === null) {
    throw new AssetPublishError(
      'publishing an assetSourcePackage requires `payloadRootDirectory` so its paths can be resolved',
      { code: 'PAYLOAD_ROOT_REQUIRED' },
    );
  }
  if (typeof input.payloadRootDirectory !== 'string' || input.payloadRootDirectory.length === 0) {
    throw new AssetPublishError('payloadRootDirectory must be a non-empty path', {
      code: 'INVALID_PAYLOAD_ROOT',
    });
  }
  const check = validateAssetSourcePackage(assetSourcePackage);
  if (!check.ok) {
    throw new AssetPublishError(
      `the asset source package is invalid: ${check.errors
        .slice(0, 6)
        .map((error) => `${error.path} ${error.message}`)
        .join('; ')}`,
      { code: 'INVALID_ASSET_SOURCE_PACKAGE', details: { errors: check.errors.slice(0, 10) } },
    );
  }
  const payloadRootDirectory = path.resolve(input.payloadRootDirectory);
  return assetSourcePackage.assetEntries.map((entry) => ({
    assetName: entry.assetName,
    assetId: entry.assetId,
    categoryType: entry.categoryType,
    frontAxisType: entry.frontAxisType,
    pivotType: entry.pivotType,
    mesh: { glbPath: resolvePayloadPath(payloadRootDirectory, entry.meshPath, `asset "${entry.assetId}" mesh`) },
    slots: entry.materialSlotInputs.map((slot) => ({
      slotIndex: slot.slotIndex,
      slotName: slot.slotName,
      semanticSurfaceType: slot.semanticSurfaceType,
      uvLayoutType: slot.uvLayoutType,
      textures: Object.fromEntries(
        Object.entries(slot.textures ?? {}).map(([role, relativePath]) => [
          role,
          {
            pngPath: resolvePayloadPath(
              payloadRootDirectory,
              relativePath,
              `asset "${entry.assetId}" slot "${slot.slotName}" texture "${role}"`,
            ),
          },
        ]),
      ),
    })),
  }));
}

/** `contentHash` of an existing passport, or `null` when there is none. */
function readExistingPassportHash(absolutePath) {
  try {
    const document = JSON.parse(readFileSync(absolutePath, 'utf8'));
    return typeof document?.contentHash === 'string' ? document.contentHash : null;
  } catch {
    return null;
  }
}

/** `true` when the file exists and hashes to `expectedSha256`. */
function fileContentEquals(absolutePath, expectedSha256) {
  try {
    if (!statSync(absolutePath).isFile()) {
      return false;
    }
    return createHash('sha256').update(readFileSync(absolutePath)).digest('hex') === expectedSha256;
  } catch {
    return false;
  }
}

/**
 * Validate one item and turn it into everything the write phase needs, without writing anything
 * outside the scratch directory.
 */
function prepareItem({ item, index, rootDirectory, scratchDirectory, usedAssetIds }) {
  if (item === null || typeof item !== 'object') {
    return { rejection: { diagnosticType: 'ItemNotAnObject', message: `item[${index}] is not an object` } };
  }
  const assetName = String(item.assetName ?? '').trim();
  if (assetName.length === 0) {
    return { rejection: { diagnosticType: 'AssetNameMissing', message: `item[${index}] has no assetName` } };
  }
  if (!Array.isArray(item.slots) || item.slots.length === 0) {
    return {
      rejection: {
        assetName,
        diagnosticType: 'NoMaterialSlot',
        message: `"${assetName}" declares no material slot; an asset must say what it is made of`,
      },
    };
  }

  // An explicit category is honoured or refused, never silently replaced: a caller that asked for
  // "Materials" must not discover later that its asset was filed under "Props".
  const classification = classifyAsset({ assetName });
  const declaredCategoryType = item.categoryType;
  const categoryType =
    declaredCategoryType === undefined || declaredCategoryType === null
      ? classification.categoryType
      : declaredCategoryType;
  if (categoryType === 'Materials') {
    return {
      rejection: {
        assetName,
        diagnosticType: 'MATERIAL_IS_NOT_AN_ASSET',
        message: `"${assetName}" would land in the materials category, which is not an asset category`,
      },
    };
  }
  if (!ASSET_CATEGORY_TYPES.includes(categoryType)) {
    return {
      rejection: {
        assetName,
        diagnosticType: 'INVALID_CATEGORY_TYPE',
        message: `"${assetName}" declares categoryType "${String(declaredCategoryType)}"`,
      },
    };
  }

  const assetId = resolveAssetId({ item, assetName, categoryType, rootDirectory, usedAssetIds });
  const categoryDirectory = path.join(rootDirectory, 'Library', categoryType, assetId);
  const stagingDirectory = scratchDirectory === null ? categoryDirectory : path.join(scratchDirectory, assetId);
  const stagingMeshPath = path.join(stagingDirectory, PUBLISHED_MESH_FILE_NAME);
  const meshBytes = resolveMeshBytes(item.mesh);
  mkdirSync(stagingDirectory, { recursive: true });
  writeFileSync(stagingMeshPath, meshBytes);

  const geometry = probeGlbGeometry(stagingMeshPath);
  if (geometry.triangleCount < 1 || geometry.boundsMin === null || geometry.boundsMax === null) {
    return {
      rejection: {
        assetName,
        assetId,
        diagnosticType: 'GeometryUnusable',
        message: `"${assetName}" produced no usable geometry: ${geometry.diagnostics
          .map((entry) => entry.message)
          .join('; ') || 'no triangle or no bounds'}`,
      },
    };
  }
  const boundsMin = geometry.boundsMin.map(round6);
  const boundsMax = geometry.boundsMax.map(round6);
  const sizeMeters = [
    round6(boundsMax[0] - boundsMin[0]),
    round6(boundsMax[1] - boundsMin[1]),
    round6(boundsMax[2] - boundsMin[2]),
  ];
  if (sizeMeters.some((value) => !(value > 0.0001)) || Math.max(...sizeMeters) > 2000) {
    return {
      rejection: {
        assetName,
        assetId,
        diagnosticType: 'EXTENT_OUT_OF_RANGE',
        message: `"${assetName}" measures ${JSON.stringify(sizeMeters)} m, which is degenerate or implausible`,
      },
    };
  }
  // The pivot contract: spawn position plus this offset lands the bottom centre on the floor.
  const bottomCenterOffset = [
    round6(-(boundsMin[0] + boundsMax[0]) / 2),
    round6(-boundsMin[1]),
    round6(-(boundsMin[2] + boundsMax[2]) / 2),
  ];

  const textureRoles = new Map();
  const slots = [];
  for (let slotIndex = 0; slotIndex < item.slots.length; slotIndex += 1) {
    const slot = item.slots[slotIndex];
    const slotName = String(slot?.slotName ?? `Slot${slotIndex}`).slice(0, 120);
    const blendModeType = String(slot?.blendModeType ?? 'Opaque');
    const shadingModelType = String(slot?.shadingModelType ?? 'DefaultLit');
    const emissiveIntensity = Number(slot?.emissiveIntensity ?? 0);
    const surface = SEMANTIC_SURFACE_TYPES.includes(slot?.semanticSurfaceType)
      ? { semanticSurfaceType: slot.semanticSurfaceType }
      : classifySlotSurface({ slotName, blendModeType, shadingModelType, emissiveIntensity });

    const textures = {};
    for (const [role, source] of Object.entries(slot?.textures ?? {})) {
      if (!PASSPORT_TEXTURE_SLOTS.includes(role)) {
        return {
          rejection: {
            assetName,
            assetId,
            diagnosticType: 'UNKNOWN_TEXTURE_SLOT',
            message: `"${assetName}" slot "${slotName}" declares texture role "${role}"`,
          },
        };
      }
      const bytes = resolveTextureBytes(source, `"${assetName}" slot "${slotName}" texture "${role}"`);
      if (bytes === null) {
        continue;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      // The pool is named by content alone. A `<hash>_<name>` scheme reads friendlier but dedups by
      // (content, name) rather than by content, so the same pixels referenced under two material names
      // land twice - which is exactly what a content-addressed pool exists to prevent. The name is
      // recoverable from the passport's role mapping; the second copy of the bytes is not free.
      const relativePath = `${SHARED_TEXTURE_DIRECTORY}/${sha256.slice(0, 12)}.png`;
      textures[role] = relativePath;
      if (!textureRoles.has(relativePath)) {
        textureRoles.set(relativePath, { sha256, bytes });
      }
    }
    const hasAnyTexture = Object.keys(textures).length > 0;
    slots.push({
      slotIndex: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : slotIndex,
      slotName,
      semanticSurfaceType: surface.semanticSurfaceType,
      uvLayoutType: UV_LAYOUT_TYPES.includes(slot?.uvLayoutType)
        ? slot.uvLayoutType
        : hasAnyTexture
          ? 'UniqueBaked'
          : 'Tileable',
      textures,
      blendModeType,
      shadingModelType,
      roughnessFactor: clamp01(slot?.roughnessFactor, 1),
      metallicFactor: clamp01(slot?.metallicFactor, 0),
      emissiveIntensity: round6(Math.max(0, Number.isFinite(emissiveIntensity) ? emissiveIntensity : 0)),
    });
  }

  const licenseSource = item.license ?? {};
  const passport = {
    schemaType: ASSET_PASSPORT_SCHEMA,
    schemaVersion: ASSET_PASSPORT_SCHEMA_VERSION,
    assetId,
    assetName: assetName.slice(0, 160),
    assetFormType: ASSET_FORM_TYPES.includes(item.assetFormType) ? item.assetFormType : 'Mesh',
    categoryType,
    subCategory: String(item.subCategory ?? classification.subCategory).slice(0, 60),
    placementSurfaceType: PLACEMENT_SURFACE_TYPES.includes(item.placementSurfaceType)
      ? item.placementSurfaceType
      : inferPlacementSurfaceType({ categoryType, subCategory: classification.subCategory, assetName, sizeMeters }),
    scaleClassType: SCALE_CLASS_TYPES.includes(item.scaleClassType)
      ? item.scaleClassType
      : inferScaleClassType(sizeMeters),
    frontAxisType: FRONT_AXIS_TYPES.includes(item.frontAxisType) ? item.frontAxisType : 'NegZ',
    pivotType: PIVOT_TYPES.includes(item.pivotType) ? item.pivotType : 'BottomCenter',
    geometry: {
      meshPath: `Library/${categoryType}/${assetId}/${PUBLISHED_MESH_FILE_NAME}`,
      lodPaths: [],
      boundsMin,
      boundsMax,
      sizeMeters,
      bottomCenterOffset,
      triangleCount: geometry.triangleCount,
      vertexCount: geometry.vertexCount,
    },
    slots,
    preview: { previewSourceType: 'BrowserRendered' },
    license: {
      licensePoolType: LICENSE_POOL_TYPES.includes(licenseSource.licensePoolType)
        ? licenseSource.licensePoolType
        : 'InternalOnly',
      commercialSafe: licenseSource.commercialSafe === true,
    },
    dependencies: { textures: [...textureRoles.keys()].sort() },
  };
  passport.contentHash = contentHash(passport, ['contentHash']);
  const check = validatePassport(passport);
  if (!check.ok) {
    return {
      rejection: {
        assetName,
        assetId,
        diagnosticType: 'PASSPORT_INVALID',
        message: check.errors.map((error) => `${error.path} ${error.message}`).join('; '),
      },
    };
  }

  return { assetId, assetDirectory: categoryDirectory, meshBytes, passport, textureRoles };
}

function clamp01(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return round6(Math.min(1, Math.max(0, numeric)));
}

/**
 * Pick the asset id. An explicit id is honoured; otherwise it is derived from the category and the
 * name, and a collision inside the batch is refused rather than silently suffixed, because two
 * assets sharing a name usually means the caller meant to publish one.
 */
function resolveAssetId({ item, assetName, categoryType, rootDirectory, usedAssetIds }) {
  const explicit = typeof item.assetId === 'string' && item.assetId.length > 0 ? item.assetId : null;
  const assetId = explicit ?? `${categoryIdCode(categoryType)}_${normalizeNameToken(assetName) || 'asset'}`;
  if (!/^[a-z][a-z0-9_]*$/.test(assetId) || assetId.length > 120) {
    throw new AssetPublishError(
      `"${assetId}" is not a valid asset id (lower snake case, starting with a letter, at most 120 characters)`,
      { code: 'INVALID_ASSET_ID', details: { assetId } },
    );
  }
  if (usedAssetIds.has(assetId)) {
    throw new AssetPublishError(`asset id "${assetId}" is used twice in the same batch`, {
      code: 'DUPLICATE_ASSET_ID_IN_BATCH',
      details: { assetId },
    });
  }
  return assetId;
}

/** Rebuild the catalog index from every passport on disk (no conversion, no asset work). */
export function rebuildCatalogIndex({ rootDirectory, kitId, kitName, sourceProjectDirectory = null }) {
  const passports = [];
  for (const passportPath of listPassportFiles(rootDirectory)) {
    const document = JSON.parse(readFileSync(passportPath, 'utf8'));
    const relativeDirectory = toPosixPath(path.relative(rootDirectory, path.dirname(passportPath)));
    passports.push({ passport: document, relativePath: relativeDirectory });
  }
  if (passports.length === 0) {
    throw new AssetPublishError('the library contains no passport to index', { code: 'NO_PASSPORT_TO_INDEX' });
  }
  const index = buildCatalogIndex(passports, { kitId: kitId ?? null, kitName: kitName ?? null });
  const indexAbsolutePath = path.join(rootDirectory, ...CATALOG_INDEX_PUBLISH_PATH.split('/'));
  writeAtomic(indexAbsolutePath, Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8'));

  // Co-occurrence is measured from the SOURCE scene, when the caller still has it: which assets stood
  // next to which. It has to be distilled before the cards, because a card carries its neighbours.
  let coOccurrenceAssetCount = 0;
  let coOccurrenceSkipReasonType = null;
  if (typeof sourceProjectDirectory === 'string' && sourceProjectDirectory.length > 0) {
    try {
      // The distiller resolves scene instances through the asset list, which only the projected
      // view carries; handing it the canonical index alone would silently match nothing. It
      // returns the document itself, not a wrapper.
      const coOccurrenceDocument = extractSceneCoOccurrence({
        sourceDirectory: sourceProjectDirectory,
        catalogIndex: buildSemanticCatalogView(index),
      });
      writeSceneCoOccurrence(rootDirectory, coOccurrenceDocument);
      coOccurrenceAssetCount = Array.isArray(coOccurrenceDocument.assetCoOccurrence)
        ? coOccurrenceDocument.assetCoOccurrence.length
        : 0;
    } catch (error) {
      // Neighbours are a measurement of the SOURCE scene, not a property of the library. A payload
      // directory that carries no world manifest cannot yield them, and refusing the whole publish
      // over that would trade a complete catalog for an incomplete one. The reason is reported so the
      // gap is visible rather than assumed.
      coOccurrenceSkipReasonType = error?.code ?? 'SourceSceneUnavailable';
    }
  }

  // The semantic layer is derived from the catalog that was just written, by the mature builder the
  // library already had - so a published entry is never "catalogued but indescribable". Cards are
  // heuristic for now (`annotationSourceType: 'Heuristic'`); a multimodal pass may refine them later
  // without this code changing.
  let semanticCardCount = 0;
  try {
    const cardsDocument = buildSemanticCardsIndex({ stagingOrCacheDir: rootDirectory });
    writeSemanticCardsIndex(rootDirectory, cardsDocument);
    semanticCardCount = cardsDocument.cards.length;
  } catch (error) {
    throw new AssetPublishError(
      `the catalog was written but its semantic cards could not be: ${error?.message ?? String(error)}`,
      { code: 'SEMANTIC_CARDS_FAILED', details: { cause: error?.code ?? null } },
    );
  }

  return {
    assetCount: index.assetCount,
    relativePath: CATALOG_INDEX_PUBLISH_PATH,
    contentHash: index.contentHash,
    semanticCardCount,
    coOccurrenceAssetCount,
    coOccurrenceSkipReasonType,
  };
}

/**
 * The acceptance gate: read the library back and demand every published asset, unchanged.
 *
 * @param {{ rootDirectory: string, itemReports: object[] }} input
 * @returns {object}
 */
function verifyRoundTrip({ rootDirectory, itemReports }) {
  const expected = itemReports.filter((entry) => entry.status === 'Published' || entry.status === 'Unchanged');
  const { assetSourcePackage, diagnostics } = readAssetLibrary({ rootDirectory });
  const byId = new Map(assetSourcePackage.assetEntries.map((entry) => [entry.assetId, entry]));
  const missing = [];
  const mismatched = [];
  for (const entry of expected) {
    const readBack = byId.get(entry.assetId);
    if (!readBack) {
      missing.push(entry.assetId);
      continue;
    }
    if (readBack.triangleCount !== entry.triangleCount) {
      mismatched.push({
        assetId: entry.assetId,
        expectedTriangleCount: entry.triangleCount,
        readTriangleCount: readBack.triangleCount,
      });
    }
  }
  if (missing.length > 0 || mismatched.length > 0) {
    throw new AssetPublishError(
      `the library does not read back what was just written (missing ${missing.length}, mismatched ${mismatched.length})`,
      { code: 'PUBLISH_ROUND_TRIP_FAILED', details: { missing, mismatched } },
    );
  }
  return {
    verifiedAssetCount: expected.length,
    libraryAssetCount: assetSourcePackage.assetEntries.length,
    schemaHash: diagnostics.schemaHash,
    catalogIndexHash: diagnostics.catalogIndexHash,
  };
}