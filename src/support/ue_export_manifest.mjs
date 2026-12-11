/**
 * Maho Studio - shared bridge export manifest reader.
 *
 * WHAT IT READS
 *   An export directory written by the upstream bridge step:
 *
 *     <root>/Content/Worlds/<World>/world_scene_manifest.json   <- the index
 *     <root>/<glbPath>                                          <- one .glb per mesh
 *     <root>/<pngPath>                                          <- one .png per texture
 *
 *   The manifest shape consumed here is the one the bridge already writes (`textures[]`,
 *   `materials[]`, `meshes[]`, `instances[]`); this reader does not invent fields, and it does not
 *   require a field the bridge does not emit.
 *
 * WHAT IT REFUSES TO DO
 *   - It never fabricates geometry facts. A mesh whose `.glb` cannot be decoded, whose bounds are
 *     not finite, or whose triangle count is zero is DROPPED with a structured diagnostic. Writing
 *     a plausible zero would make a later stage believe an asset is valid.
 *   - It never silently restyles. A slot carrying authored textures is declared `UniqueBaked`, which
 *     resolves to the `LockDetail` constraint downstream. Only a texture-less slot may be declared
 *     `Tileable`, because nothing authored is lost by synthesising it.
 *   - It never converts a per-slot material parameter. The frozen `asset_source_package/v1` has no
 *     per-slot parameter channel, so per-slot roughness / metallic / emissive values are reported in
 *     the diagnostics as not representable instead of being folded into a field the schema does
 *     not define.
 *
 * DETERMINISM
 *   Entries are sorted by `assetId`, every heuristic decision is recorded with the rule that
 *   produced it, and nothing depends on clock, locale collation or filesystem order.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { PgpError, contentHash } from '../core/canonical.mjs';
import { PGP_SCHEMA_VERSION, ASSET_SOURCE_PACKAGE_SCHEMA, ASSET_SOURCE_TYPES } from '../core/ir_schemas.mjs';
import {
  categoryIdCode,
  classifyMaterialSurface,
  classifyMeshCategory,
  decideUvLayout,
} from './ue_name_taxonomy.mjs';
import { probeGlbGeometry } from './glb_probe.mjs';

/** The manifest file name the bridge writes inside each world directory. */
export const EXPORT_MANIFEST_FILE_NAME = 'world_scene_manifest.json';

/** Maximum accept/extent a single mesh may declare, in metres. */
const MAX_MESH_EXTENT_METERS = 2000;

/** Below this, an extent means a degenerate or wrongly-scaled export. */
const MIN_MESH_EXTENT_METERS = 0.001;

/** Closed texture slot vocabulary of the frozen package. */
const TEXTURE_SLOT_BY_MATERIAL_FIELD = Object.freeze({
  albedoTextureId: 'albedo',
  normalTextureId: 'normal',
  ormTextureId: 'orm',
  emissiveTextureId: 'emissive',
});

/** A source-package value that cannot be produced from this export. */
export class UeExportManifestError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, { name: 'UeExportManifestError', code: options.code ?? 'UE_BRIDGE_INGEST_ERROR', details: options.details ?? {} });
    this.name = 'UeExportManifestError';
  }
}

/** POSIX form of a manifest-relative path, so the package never carries a Windows separator. */
function toPosixPath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Alphanumeric-lowercase token used inside generated identifiers. */
function identifierToken(value, fallback) {
  const token = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
  return token.length > 0 ? token : fallback;
}

/** `true` for a finite, positive, non-degenerate extent triple. */
function isValidExtent(sizeMeters) {
  if (!Array.isArray(sizeMeters) || sizeMeters.length !== 3) {
    return false;
  }
  if (!sizeMeters.every((value) => Number.isFinite(value))) {
    return false;
  }
  const smallest = Math.min(...sizeMeters);
  const largest = Math.max(...sizeMeters);
  return smallest > MIN_MESH_EXTENT_METERS && largest <= MAX_MESH_EXTENT_METERS;
}

/**
 * Locate the world manifest.
 *
 * An explicit path wins. Otherwise the first world directory in code-point order is taken, which
 * matches the bridge's own ordering and keeps two runs on the same export identical.
 *
 * @param {{ rootDirectory: string, manifestPath?: string | null }} input
 * @returns {{ absolutePath: string, relativePath: string, worldName: string | null }}
 */
export function locateExportManifest(input) {
  const root = path.resolve(input.rootDirectory);
  if (typeof input.manifestPath === 'string' && input.manifestPath.length > 0) {
    const absolutePath = path.resolve(root, ...input.manifestPath.split('/'));
    if (!absolutePath.startsWith(root)) {
      throw new UeExportManifestError('the explicit manifest path escapes the export directory', {
        code: 'MANIFEST_PATH_ESCAPE',
      });
    }
    if (!existsSync(absolutePath)) {
      throw new UeExportManifestError('the explicit manifest does not exist', { code: 'MANIFEST_NOT_FOUND' });
    }
    const relative = path.relative(root, absolutePath).replace(/\\/g, '/');
    const match = /Content\/Worlds\/([^/]+)\//.exec(relative);
    return { absolutePath, relativePath: relative, worldName: match ? match[1] : null };
  }
  const worldsDirectory = path.join(root, 'Content', 'Worlds');
  if (!existsSync(worldsDirectory) || !statSync(worldsDirectory).isDirectory()) {
    throw new UeExportManifestError(
      'the export has no Content/Worlds directory; pass manifestPath explicitly',
      { code: 'WORLDS_DIRECTORY_MISSING' },
    );
  }
  const candidates = readdirSync(worldsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const worldName of candidates) {
    const candidate = path.join(worldsDirectory, worldName, EXPORT_MANIFEST_FILE_NAME);
    if (existsSync(candidate)) {
      return {
        absolutePath: candidate,
        relativePath: `Content/Worlds/${worldName}/${EXPORT_MANIFEST_FILE_NAME}`,
        worldName,
      };
    }
  }
  throw new UeExportManifestError(
    `no Content/Worlds/*/${EXPORT_MANIFEST_FILE_NAME} was found under the export directory`,
    { code: 'MANIFEST_NOT_FOUND' },
  );
}

/**
 * Read one export directory into a frozen `asset_source_package`.
 *
 * @param {{
 *   rootDirectory: string,
 *   manifestPath?: string | null,
 *   packageId?: string | null,
 *   frontAxisTypeOverride?: string | null,
 *   pivotTypeOverride?: string | null,
 *   categoryTypeOverrides?: Record<string, string> | null,
 *   treatColor0AsSemanticMasks?: boolean,
 * }} input
 * @returns {{
 *   assetSourcePackage: object,
 *   diagnostics: {
 *     manifestRelativePath: string,
 *     worldName: string | null,
 *     examinedMeshCount: number,
 *     acceptedEntryCount: number,
 *     droppedEntries: object[],
 *     textureDiagnostics: object[],
 *     classificationDecisions: object[],
 *     nonRepresentableMaterialParameters: object[],
 *     schemaHash: string,
 *   },
 * }}
 */
export function readUeExportManifest(input) {
  const rootDirectory = path.resolve(input.rootDirectory);
  const manifestLocation = locateExportManifest({ ...input, rootDirectory });
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestLocation.absolutePath, 'utf8'));
  } catch (error) {
    throw new UeExportManifestError(`the world manifest is not readable JSON: ${error?.message ?? String(error)}`, {
      code: 'MANIFEST_UNREADABLE',
    });
  }

  const textureDiagnostics = [];
  const textures = new Map();
  for (const texture of Array.isArray(manifest.textures) ? manifest.textures : []) {
    if (typeof texture?.textureId !== 'string' || typeof texture?.pngPath !== 'string') {
      textureDiagnostics.push({
        diagnosticType: 'TextureRecordIncomplete',
        message: 'a texture record lacks textureId or pngPath and was ignored',
      });
      continue;
    }
    const absolutePath = path.join(rootDirectory, ...toPosixPath(texture.pngPath).split('/'));
    if (!existsSync(absolutePath)) {
      textureDiagnostics.push({
        diagnosticType: 'TextureFileMissing',
        textureId: texture.textureId,
        message: 'the texture is indexed by the manifest but its file is not on disk',
      });
      continue;
    }
    textures.set(texture.textureId, {
      textureId: texture.textureId,
      relativePath: toPosixPath(texture.pngPath),
      isNormalMap: texture.isNormalMap === true,
      srgb: texture.srgb !== false,
    });
  }

  const materials = new Map();
  for (const material of Array.isArray(manifest.materials) ? manifest.materials : []) {
    if (typeof material?.materialId !== 'string') {
      continue;
    }
    materials.set(material.materialId, material);
  }

  const droppedEntries = [];
  const textureDiagnosticsFromSlots = [];
  const classificationDecisions = [];
  const nonRepresentableMaterialParameters = [];
  const entries = [];
  const glbMeshes = Array.isArray(manifest.meshes) ? manifest.meshes : [];

  for (const mesh of glbMeshes) {
    if (typeof mesh?.meshId !== 'string' || typeof mesh?.meshName !== 'string') {
      droppedEntries.push({
        diagnosticType: 'MeshRecordIncomplete',
        message: 'a mesh record lacks meshId or meshName and was dropped',
      });
      continue;
    }
    const slots = (Array.isArray(mesh.materialSlots) ? mesh.materialSlots : [])
      .slice()
      .sort((left, right) => (left?.slotIndex ?? 0) - (right?.slotIndex ?? 0));

    const resolvedSlots = [];
    let skippedForBlockout = false;
    for (const slot of slots) {
      const material = materials.get(slot?.materialId);
      if (!material) {
        droppedEntries.push({
          diagnosticType: 'MaterialSlotUnresolved',
          meshName: mesh.meshName,
          message: `slot ${String(slot?.slotIndex ?? '?')} references a material the manifest does not declare`,
        });
        continue;
      }
      if (material.isBlockoutMaterial === true) {
        skippedForBlockout = true;
        continue;
      }
      resolvedSlots.push({ slot, material });
    }
    if (skippedForBlockout) {
      droppedEntries.push({
        diagnosticType: 'BlockoutMaterialSkipped',
        meshName: mesh.meshName,
        message: 'the mesh uses a blockout placeholder material and is not an authored asset',
      });
      continue;
    }
    if (resolvedSlots.length === 0) {
      droppedEntries.push({
        diagnosticType: 'NoResolvableMaterialSlot',
        meshName: mesh.meshName,
        message: 'the mesh has no material slot that resolves to an authored material',
      });
      continue;
    }

    const boundsMin = Array.isArray(mesh.boundsMin) ? mesh.boundsMin.map(Number) : null;
    const boundsMax = Array.isArray(mesh.boundsMax) ? mesh.boundsMax.map(Number) : null;
    if (
      boundsMin === null ||
      boundsMax === null ||
      boundsMin.length !== 3 ||
      boundsMax.length !== 3 ||
      ![...boundsMin, ...boundsMax].every((value) => Number.isFinite(value))
    ) {
      droppedEntries.push({
        diagnosticType: 'BoundsUnusable',
        meshName: mesh.meshName,
        message: 'the manifest bounds are missing or not three finite numbers',
      });
      continue;
    }
    const sizeMeters = [boundsMax[0] - boundsMin[0], boundsMax[1] - boundsMin[1], boundsMax[2] - boundsMin[2]];
    if (!isValidExtent(sizeMeters)) {
      droppedEntries.push({
        diagnosticType: 'ExtentOutOfRange',
        meshName: mesh.meshName,
        message: `the declared extent ${JSON.stringify(sizeMeters)} is degenerate or implausible`,
      });
      continue;
    }

    if (typeof mesh.glbPath !== 'string' || mesh.glbPath.length === 0) {
      droppedEntries.push({
        diagnosticType: 'MeshFileMissing',
        meshName: mesh.meshName,
        message: 'the mesh record carries no glbPath',
      });
      continue;
    }
    const meshRelativePath = toPosixPath(mesh.glbPath);
    const meshAbsolutePath = path.join(rootDirectory, ...meshRelativePath.split('/'));
    if (!existsSync(meshAbsolutePath)) {
      droppedEntries.push({
        diagnosticType: 'MeshFileMissing',
        meshName: mesh.meshName,
        message: 'the mesh file indexed by the manifest is not on disk',
      });
      continue;
    }

    const geometry = probeGlbGeometry(meshAbsolutePath, {
      treatColor0AsSemanticMasks: input.treatColor0AsSemanticMasks === true,
    });
    if (geometry.triangleCount < 1) {
      droppedEntries.push({
        diagnosticType: 'GeometryUnusable',
        meshName: mesh.meshName,
        message: `the exported mesh yielded no triangle: ${geometry.diagnostics
          .map((entry) => entry.message)
          .join('; ')}`,
      });
      continue;
    }
    if (!geometry.presentStreamTypes.includes('Position')) {
      droppedEntries.push({
        diagnosticType: 'PositionStreamMissing',
        meshName: mesh.meshName,
        message: 'the exported mesh has no POSITION stream',
      });
      continue;
    }

    const categoryOverride = input.categoryTypeOverrides?.[mesh.meshName];
    const classification =
      typeof categoryOverride === 'string'
        ? { categoryType: categoryOverride, matchedPatternType: null }
        : classifyMeshCategory({ assetName: mesh.meshName });
    classificationDecisions.push({
      meshName: mesh.meshName,
      categoryType: classification.categoryType,
      decidedByType: typeof categoryOverride === 'string' ? 'CallerOverride' : 'Name',
      matchedPatternType: classification.matchedPatternType,
    });

    const materialSlotInputs = [];
    for (const { slot, material } of resolvedSlots) {
      const slotName =
        typeof material.materialName === 'string' && material.materialName.length > 0
          ? material.materialName
          : `MI_Slot${slot.slotIndex ?? materialSlotInputs.length}`;
      const slotTextures = {};
      for (const [materialField, textureSlot] of Object.entries(TEXTURE_SLOT_BY_MATERIAL_FIELD)) {
        const textureId = material[materialField];
        if (typeof textureId !== 'string') {
          continue;
        }
        const texture = textures.get(textureId);
        if (!texture) {
          textureDiagnosticsFromSlots.push({
            diagnosticType: 'TextureReferenceDangling',
            meshName: mesh.meshName,
            slotName,
            textureSlot,
            message: 'the material references a texture that is not indexed or not on disk',
          });
          continue;
        }
        slotTextures[textureSlot] = texture.relativePath;
      }
      const hasAnyTexture = Object.keys(slotTextures).length > 0;
      const surface = classifyMaterialSurface({
        slotName,
        blendModeType: String(material.blendModeType ?? 'Opaque'),
        shadingModelType: String(material.shadingModelType ?? 'DefaultLit'),
        emissiveIntensity: Number(material.emissiveIntensity ?? 0),
      });
      const uvLayout = decideUvLayout({ hasAnyTexture });
      classificationDecisions.push({
        meshName: mesh.meshName,
        slotName,
        semanticSurfaceType: surface.semanticSurfaceType,
        decidedByType: surface.decidedByType,
        uvLayoutType: uvLayout.uvLayoutType,
        uvLayoutDecidedByType: uvLayout.decidedByType,
      });

      const unrepresented = {};
      for (const parameterName of ['roughnessFactor', 'metallicFactor', 'emissiveIntensity']) {
        const value = Number(material[parameterName]);
        if (Number.isFinite(value)) {
          unrepresented[parameterName] = value;
        }
      }
      if (Object.keys(unrepresented).length > 0) {
        nonRepresentableMaterialParameters.push({
          meshName: mesh.meshName,
          slotName,
          parameters: unrepresented,
          reasonType: 'NoPerSlotParameterChannelInSchemaV1',
        });
      }

      materialSlotInputs.push({
        slotIndex: Number.isInteger(slot.slotIndex) ? slot.slotIndex : materialSlotInputs.length,
        slotName: slotName.slice(0, 120),
        semanticSurfaceType: surface.semanticSurfaceType,
        uvLayoutType: uvLayout.uvLayoutType,
        textures: slotTextures,
      });
    }

    const assetName = mesh.meshName.slice(0, 160);
    entries.push({
      assetId: `${categoryIdCode(classification.categoryType)}_${identifierToken(assetName, 'mesh')}`.slice(0, 120),
      assetName,
      categoryType: classification.categoryType,
      meshPath: meshRelativePath,
      boundsMin,
      boundsMax,
      triangleCount: geometry.triangleCount,
      lodPaths: [],
      frontAxisType: input.frontAxisTypeOverride ?? 'NegZ',
      pivotType: input.pivotTypeOverride ?? 'BottomCenter',
      presentStreamTypes: geometry.presentStreamTypes,
      materialSlotInputs,
      initialScalars: {},
      initialVectors: {},
      constraintStrengthOverrideType: null,
    });
  }

  entries.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));
  const duplicateIds = entries
    .filter((entry, index) => index > 0 && entries[index - 1].assetId === entry.assetId)
    .map((entry) => entry.assetId);
  if (duplicateIds.length > 0) {
    throw new UeExportManifestError(
      `the export contains meshes that collapse onto the same generated asset id: ${[
        ...new Set(duplicateIds),
      ].join(', ')}`,
      { code: 'DUPLICATE_ASSET_ID', details: { duplicateIds: [...new Set(duplicateIds)] } },
    );
  }
  if (entries.length === 0) {
    throw new UeExportManifestError(
      'the export yielded no asset that satisfies the frozen package contract; see the diagnostics for every dropped mesh',
      { code: 'NO_INGESTIBLE_ASSET' },
    );
  }

  // The package's source type is a closed enumeration, and which member applies is a property of the
  // export's origin rather than of this reader: an editor export, a converted bundle and a
  // third-party DCC drop can all land here. It is therefore caller-supplied with the editor default,
  // and validated rather than passed through.
  const resolvedSourceType = input.sourceType ?? 'UeImported';
  if (!ASSET_SOURCE_TYPES.includes(resolvedSourceType)) {
    throw new UeExportManifestError(
      `sourceType must be one of ${ASSET_SOURCE_TYPES.join('|')}, received "${String(resolvedSourceType)}"`,
      { code: 'INVALID_SOURCE_TYPE' },
    );
  }
  const worldToken = identifierToken(manifestLocation.worldName ?? 'world', 'world');
  const assetSourcePackage = {
    schemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    packageId: typeof input.packageId === 'string' && input.packageId.length > 0
      ? input.packageId
      : `pkg_ue_${worldToken}`,
    sourceType: resolvedSourceType,
    assetEntries: entries,
  };

  return {
    assetSourcePackage,
    diagnostics: {
      manifestRelativePath: manifestLocation.relativePath,
      worldName: manifestLocation.worldName,
      examinedMeshCount: glbMeshes.length,
      acceptedEntryCount: entries.length,
      droppedEntries,
      textureDiagnostics: [...textureDiagnostics, ...textureDiagnosticsFromSlots],
      classificationDecisions,
      nonRepresentableMaterialParameters,
      schemaHash: contentHash(assetSourcePackage),
    },
  };
}