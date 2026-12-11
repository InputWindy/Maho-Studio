/**
 * The end-to-end orchestration engine.
 *
 *   Validate Bundle -> Licence audit -> Convert meshes (.glb) -> Convert textures (DX -> GL) ->
 *   Translate materials (L1/L2/L3) -> Map WorldFX & terrain -> Emit the Maho project
 *   (.mscene + Wave A .mworld family) -> Deterministic manifest & report.
 *
 * The output is a pure function of the Bundle: no clock, no random source and no environment value
 * reaches the artifacts, so re-running the pipeline over the same Bundle produces byte-identical
 * files (the `verify-determinism` subcommand proves it on every run).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { canonicalJsonFile, contentHash, deterministicGuid32, safeFileStem, sha256 } from './canonical_json.mjs';
import { validateBundleDirectory } from './bundle_validator.mjs';
import { convertUnrealGLB, collectCollisionMetadata } from './glb_converter.mjs';
import {
  bakeDecalColourAlbedo,
  bakeMaskIntoAlphaChannel,
  bakeThreeColorMaskAlbedo,
  convertNormalMap,
  decodePNG,
  encodePNG,
  imageAlphaStats,
  imageChannelStats,
} from './png_flip.mjs';
import { auditLicenses } from './license_guard.mjs';
import { buildCompletenessAudit, formatCompletenessTable } from './completeness_audit.mjs';
import { translateMaterials } from './material_translator.mjs';
import { mapWorldFx } from './worldfx_mapper.mjs';
import {
  baseColorTexturePriority,
  buildBenchmarkCameras,
  collectMaterialParameters,
  compactMaterialName,
  emitLegacyScene,
  emitSceneBindingPlan,
  emitWaveAWorld,
  emitWorldSceneManifest,
  isAlbedoTextureRecord,
  makeDerivedAlphaTextureId,
  makeDerivedDecalTextureId,
  makeDerivedTintTextureId,
  normalizeBlendMode,
  resolveDecalColourBinding,
  resolveMaterialSurface,
  sceneFile,
  THREE_COLOR_VECTOR_PARAMETER_KEYS,
  worldFxFile,
} from './world_emitter.mjs';

// The texture-role predicate is part of this module's public surface (the Bundle contract owners and
// the tests import it from here), so it is re-exported rather than only consumed internally.
export {
  ALBEDO_TEXTURE_ROLES,
  isAlbedoTextureName,
  isAlbedoTextureRecord,
  THREE_COLOR_VECTOR_PARAMETER_KEYS,
} from './world_emitter.mjs';
// The completeness audit is consumed by `scripts/audit_export_completeness.mjs` and by the tests; it is
// re-exported here so a caller only ever has to know about the pipeline module.
export { buildCompletenessAudit, formatCompletenessTable, COMPLETENESS_CLASS_NAMES } from './completeness_audit.mjs';

/** Version stamped into the manifest. */
export const BRIDGE_VERSION = '1.0.0';

/** Supported output modes. */
export const OUTPUT_MODE_TYPES = Object.freeze(['Legacy', 'WaveA', 'LegacyAndWaveA']);

/** Raised for any pipeline-level refusal (invalid bundle, blocked licence, missing input). */
export class BridgePipelineError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, details?: object }} [context]
   */
  constructor(message, context = {}) {
    super(message);
    this.name = 'BridgePipelineError';
    this.code = context.code ?? 'BridgePipelineError';
    this.details = context.details ?? {};
  }
}

/**
 * Recursively list every regular file of a directory (absolute paths, sorted).
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function listFilesRecursive(rootDir) {
  const absoluteRoot = resolve(rootDir);
  const output = [];
  const walk = (directory) => {
    if (!existsSync(directory)) {
      return;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        output.push(absolute);
      }
    }
  };
  walk(absoluteRoot);
  output.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return output;
}

function toRelative(rootDir, absolutePath) {
  return relative(resolve(rootDir), absolutePath).split(sep).join('/');
}

function ensureDirectory(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
}

/**
 * Write one JSON artifact with the canonical (sorted, `$type`/`$version` first) layout.
 *
 * @param {string} outDir
 * @param {string} relativePath
 * @param {object} document
 * @returns {{ relativePath: string, absolutePath: string, sha256: string, byteLength: number }}
 */
export function writeJsonArtifact(outDir, relativePath, document) {
  const absolutePath = join(resolve(outDir), relativePath);
  ensureDirectory(absolutePath);
  const text = canonicalJsonFile(document, { indent: 2 });
  writeFileSync(absolutePath, text, 'utf8');
  const buffer = Buffer.from(text, 'utf8');
  return { relativePath, absolutePath, sha256: sha256(buffer), byteLength: buffer.length };
}

/**
 * Write one binary artifact.
 *
 * @param {string} outDir
 * @param {string} relativePath
 * @param {Buffer} buffer
 * @returns {{ relativePath: string, absolutePath: string, sha256: string, byteLength: number }}
 */
export function writeBinaryArtifact(outDir, relativePath, buffer) {
  const absolutePath = join(resolve(outDir), relativePath);
  ensureDirectory(absolutePath);
  writeFileSync(absolutePath, buffer);
  return { relativePath, absolutePath, sha256: sha256(buffer), byteLength: buffer.length };
}

function uniqueName(baseName, usedNames) {
  let candidate = baseName;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${baseName}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Convert a Bundle directory into a Maho project directory.
 *
 * @param {object} request
 * @param {string} request.bundleDir
 * @param {string} request.outDir
 * @param {'Legacy'|'WaveA'|'LegacyAndWaveA'} [request.outputModeType]
 * @param {boolean} [request.strictCommercial]
 * @param {boolean} [request.skipValidation]
 * @param {boolean} [request.strict]
 * @returns {Promise<object>}
 */
export async function convertBundle(request) {
  const bundleDir = resolve(request.bundleDir ?? '');
  const outDir = resolve(request.outDir ?? '');
  const outputModeType = request.outputModeType ?? 'LegacyAndWaveA';
  if (!OUTPUT_MODE_TYPES.includes(outputModeType)) {
    throw new BridgePipelineError(`unknown outputModeType "${outputModeType}"`, { code: 'BadOutputMode' });
  }
  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    throw new BridgePipelineError(`bundle directory not found: "${request.bundleDir}"`, {
      code: 'BundleNotFound',
    });
  }

  const validation = validateBundleDirectory(bundleDir, { checkFiles: true });
  if (!validation.ok && request.skipValidation !== true) {
    throw new BridgePipelineError(
      `the Bundle failed validation with ${validation.errors.length} error(s); first: ${validation.errors[0].path}: ${validation.errors[0].message}`,
      { code: 'InvalidBundle', details: { errors: validation.errors.slice(0, 20) } },
    );
  }
  const bundle = validation.bundle;
  const manifest = bundle.manifest;
  const world = bundle.world;
  const materialsDocument = bundle.materials;
  const meshIndexDocument = bundle.meshIndex ?? { meshes: [] };

  // ------ 1. Licence audit ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  const licenses = auditLicenses({
    manifest,
    materials: materialsDocument,
    meshIndexDocument,
    world,
    strictCommercial: request.strictCommercial === true,
  });
  if (licenses.blocked) {
    throw new BridgePipelineError(
      'strict-commercial conversion refused: the Bundle contains restricted engine-exclusive assets',
      { code: 'LicenseBlocked', details: { findings: licenses.findings } },
    );
  }

  mkdirSync(outDir, { recursive: true });
  const artifacts = [];
  const usedMeshNames = new Set();
  const usedTextureNames = new Set();

  // ------ 2. Textures: PNG pass-through, DirectX -> OpenGL normal flip ---------------------------------------------------------------------------------
  //
  // Textures are converted BEFORE meshes because a mesh's `.glb` embeds its per-slot albedo image:
  // the DCC importer on the host side builds the material (and the texture dependency the prefab
  // streaming closure pins) from that document, so the albedo has to be known up front.
  const textureGuidById = new Map();
  const textureRelativeById = new Map();
  const textureRelativeByGuid = new Map();
  const textureStats = [];
  for (const texture of [...(materialsDocument.textures ?? [])].sort((left, right) =>
    left.textureId < right.textureId ? -1 : left.textureId > right.textureId ? 1 : 0,
  )) {
    const sourcePath = join(bundleDir, texture.file);
    if (!existsSync(sourcePath)) {
      throw new BridgePipelineError(`texture file "${texture.file}" is missing from the Bundle`, {
        code: 'MissingTextureFile',
        details: { textureId: texture.textureId },
      });
    }
    const name = uniqueName(safeFileStem(texture.textureName ?? texture.textureId, 'Texture'), usedTextureNames);
    const converted = convertNormalMap(readFileSync(sourcePath), texture);
    const relativePath = `Content/Textures/${name}.png`;
    artifacts.push(writeBinaryArtifact(outDir, relativePath, converted.buffer));
    textureGuidById.set(texture.textureId, deterministicGuid32('texture', texture.textureId));
    textureRelativeById.set(texture.textureId, relativePath);
    textureRelativeByGuid.set(deterministicGuid32('texture', texture.textureId), relativePath);
    textureStats.push({
      textureId: texture.textureId,
      textureName: name,
      textureGuid: deterministicGuid32('texture', texture.textureId),
      relativePath,
      width: converted.width,
      height: converted.height,
      isNormalMap: texture.isNormalMap === true,
      sourceNormalConventionType: texture.normalConventionType ?? null,
      flippedGreenChannel: converted.flipped,
      srgb: texture.srgb !== false,
      // The exporter's role classification travels with the texture so no later stage has to guess
      // whether an image is a colour map or channel-packed data.
      role: typeof texture.role === 'string' ? texture.role : null,
    });
  }

  // ------ 2b. Masked / Translucent independent `Mask` -> derived RGBA albedo ---------------------------------
  //
  // UE Masked art routinely keeps its cutout in a SEPARATE image (`Mask: t_metalgrid01_msk`,
  // `t_chainlinkfence_msk`, `t_showerdecals01_id1`) while the `..._BC` colour map's alpha is uniformly
  // 255. The runtime samples exactly ONE albedo texture, so the alpha has to live IN that texture.
  // A deterministic derived RGBA PNG (`<albedo>__alpha_<mask>.png`) is minted for those materials only;
  // the shared `..._BC` PNG is never rewritten, so opaque materials reusing it stay opaque.
  const textureStatById = new Map(textureStats.map((entry) => [entry.textureId, entry]));
  // A 4096x4096 RGBA bake input is ~67 MB in memory, and this factory's Bundle carries hundreds of
  // them: caching every decoded image would need several gigabytes. A tiny LRU keeps the repeated
  // `(albedo, mask)` pairs of one material hot while letting the rest be re-decoded on demand.
  const DECODED_TEXTURE_CACHE_LIMIT = 8;
  const decodedTextureById = new Map();
  const decodeTextureById = (textureId) => {
    if (decodedTextureById.has(textureId)) {
      const cached = decodedTextureById.get(textureId);
      decodedTextureById.delete(textureId);
      decodedTextureById.set(textureId, cached);
      return cached;
    }
    const relativePath = textureRelativeById.get(textureId);
    let image = null;
    if (relativePath !== undefined) {
      try {
        image = decodePNG(readFileSync(join(outDir, relativePath)));
      } catch {
        image = null;
      }
    }
    decodedTextureById.set(textureId, image);
    while (decodedTextureById.size > DECODED_TEXTURE_CACHE_LIMIT) {
      decodedTextureById.delete(decodedTextureById.keys().next().value);
    }
    return image;
  };

  const materialIdsNewestFirst = [
    ...(materialsDocument.masterMaterials ?? []).map((record) => record.materialId),
    ...(materialsDocument.materialInstances ?? []).map((record) => record.materialInstanceId),
  ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  // Every Masked / Translucent / Modulate material: the exact set the derived-alpha bake below may
  // touch. Whether the surface is transparent is decided by the material's own `Opacity` pin in
  // `resolveMaterialOpacity`, not by an alpha-hole census of the colour maps.
  const nonOpaqueMaterialIds = [];
  for (const materialId of materialIdsNewestFirst) {
    const blendModeType = resolvedBlendMode(materialsDocument, materialId);
    if (blendModeType === 'Masked' || blendModeType === 'Translucent' || blendModeType === 'Modulate') {
      nonOpaqueMaterialIds.push(materialId);
    }
  }

  const derivedAlphaTextureIdByMaterial = new Map();
  const derivedAlphaTextureGuidByMaterial = new Map();
  const derivedAlphaTextures = [];
  const derivedAlphaTextureByKey = new Map();
  for (const materialId of nonOpaqueMaterialIds) {
    const albedoTextureId = resolveAlbedoTextureId(materialsDocument, materialId);
    if (albedoTextureId === null) {
      continue;
    }
    const maskTextureId = resolveOpacityMaskTextureId(materialsDocument, materialId, albedoTextureId);
    if (maskTextureId === null) {
      continue;
    }
    const albedoImage = decodeTextureById(albedoTextureId);
    // A colour map that is not FULLY opaque (no 4th channel, or every alpha == 255) already carries its
    // own alpha; baking over it would replace authored data with the mask's channel.
    if (albedoImage === null || imageAlphaStats(albedoImage).opaque === false) {
      continue;
    }
    const maskImage = decodeTextureById(maskTextureId);
    if (maskImage === null) {
      continue;
    }
    const maskStats = imageChannelStats(maskImage, 0);
    // A uniformly white / grey mask proves nothing about opacity; baking it would copy an opaque alpha.
    if (!(maskStats.min < OPACITY_MASK_CONTRAST_MIDPOINT && maskStats.max > OPACITY_MASK_CONTRAST_MIDPOINT)) {
      continue;
    }
    const derivedTextureId = makeDerivedAlphaTextureId(albedoTextureId, maskTextureId);
    let derived = derivedAlphaTextureByKey.get(derivedTextureId) ?? null;
    if (derived === null) {
      const albedoStem = textureStatById.get(albedoTextureId)?.textureName ?? safeFileStem(albedoTextureId, 'Albedo');
      const maskStem = textureStatById.get(maskTextureId)?.textureName ?? safeFileStem(maskTextureId, 'Mask');
      const derivedName = uniqueName(`${albedoStem}__alpha_${maskStem}`, usedTextureNames);
      const baked = bakeMaskIntoAlphaChannel(albedoImage, maskImage);
      // A 2048x2048 RGBA bake is the one hot path of this stage: a fixed filter with a level-3 deflate
      // keeps the conversion fast while staying fully deterministic (no adaptive search, no clock).
      const buffer = encodePNG(baked, { compressionLevel: 3, filterStrategy: 'fixed' });
      const relativePath = `Content/Textures/${derivedName}.png`;
      artifacts.push(writeBinaryArtifact(outDir, relativePath, buffer));
      const derivedGuid = deterministicGuid32('texture', derivedTextureId);
      textureGuidById.set(derivedTextureId, derivedGuid);
      textureRelativeById.set(derivedTextureId, relativePath);
      textureRelativeByGuid.set(derivedGuid, relativePath);
      const albedoSrgb = textureStatById.get(albedoTextureId)?.srgb !== false;
      const stat = {
        textureId: derivedTextureId,
        textureName: derivedName,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        isNormalMap: false,
        sourceNormalConventionType: null,
        flippedGreenChannel: false,
        srgb: albedoSrgb,
        role: 'Albedo',
        // The derived image is an artifact of this conversion, not of the Bundle; recording both
        // source ids keeps the audit trail (and the runtime's albedo audit) addressable.
        derivedFromAlbedoTextureId: albedoTextureId,
        derivedFromMaskTextureId: maskTextureId,
        derivedFromMaskChannel: 0,
      };
      textureStats.push(stat);
      textureStatById.set(derivedTextureId, stat);
      derived = {
        textureId: derivedTextureId,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        albedoTextureId,
        maskTextureId,
        maskAlphaRange: [maskStats.min, maskStats.max],
        materialIds: [],
      };
      derivedAlphaTextureByKey.set(derivedTextureId, derived);
      derivedAlphaTextures.push(derived);
    }
    derived.materialIds.push(materialId);
    derivedAlphaTextureIdByMaterial.set(materialId, derived.textureId);
    derivedAlphaTextureGuidByMaterial.set(materialId, derived.textureGuid);
  }

  // ------ 2c. `M_3ColorsMaskBase` R/G/B mask + ColorA/B/C -> derived colour albedo -----------------------
  //
  // The factory's 1,640 instanced props draw through materials whose `..._BC` map is GREY (measured
  // saturation 0.02-0.05): the colour lives in the material graph, which blends `ColorA` / `ColorB` /
  // `ColorC` through the R / G / B channels of an independent selector `Mask` image and multiplies the
  // colour map by the result. The runtime samples ONE albedo texture and ONE `baseColorFactor`, so the
  // blend is resolved into a derived colour map HERE. The shared `..._BC` PNG is never rewritten; the
  // material's `baseColorFactor` RGB is reset to white downstream so the tint lands exactly once.
  const derivedTintTextureIdByMaterial = new Map();
  const derivedTintTextureGuidByMaterial = new Map();
  const derivedTintTextures = [];
  const derivedTintTextureByKey = new Map();
  const tintedAlbedoMaterialIds = new Set();
  for (const materialId of materialIdsNewestFirst) {
    const binding = resolveThreeColorTintBinding(materialsDocument, materialId);
    if (binding === null) {
      continue;
    }
    // A Masked material's baked cutout already lives in a derived RGBA albedo; tinting THAT image keeps
    // both facts in the one texture the runtime samples (RGB = tinted colour, A = the authored cutout).
    const sourceAlbedoTextureId = derivedAlphaTextureIdByMaterial.get(materialId) ?? binding.albedoTextureId;
    const albedoImage = decodeTextureById(sourceAlbedoTextureId);
    const maskImage = decodeTextureById(binding.maskTextureId);
    if (albedoImage === null || maskImage === null) {
      continue;
    }
    const colorsDigest = contentHash([
      'three-color-tint-v1',
      binding.colorA,
      binding.colorB,
      binding.colorC,
    ]).slice(0, 12);
    const derivedTextureId = makeDerivedTintTextureId(
      sourceAlbedoTextureId,
      binding.maskTextureId,
      colorsDigest,
    );
    let derived = derivedTintTextureByKey.get(derivedTextureId) ?? null;
    if (derived === null) {
      const albedoStem =
        textureStatById.get(sourceAlbedoTextureId)?.textureName ?? safeFileStem(sourceAlbedoTextureId, 'Albedo');
      const derivedName = uniqueName(`${albedoStem}__tint_${safeFileStem(materialId, 'Material')}`, usedTextureNames);
      const baked = bakeThreeColorMaskAlbedo(albedoImage, maskImage, {
        colorA: binding.colorA,
        colorB: binding.colorB,
        colorC: binding.colorC,
      });
      // Same deterministic encoder contract as the alpha bake: fixed filter, no adaptive search.
      const buffer = encodePNG(baked, { compressionLevel: 3, filterStrategy: 'fixed' });
      const relativePath = `Content/Textures/${derivedName}.png`;
      artifacts.push(writeBinaryArtifact(outDir, relativePath, buffer));
      const derivedGuid = deterministicGuid32('texture', derivedTextureId);
      textureGuidById.set(derivedTextureId, derivedGuid);
      textureRelativeById.set(derivedTextureId, relativePath);
      textureRelativeByGuid.set(derivedGuid, relativePath);
      const stat = {
        textureId: derivedTextureId,
        textureName: derivedName,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        isNormalMap: false,
        sourceNormalConventionType: null,
        flippedGreenChannel: false,
        // The baked colours are ALBEDO, so the image is sampled as sRGB exactly like the map it derives.
        srgb: true,
        role: 'Albedo',
        // The audit trail: both source ids plus the three linear colours, so a reviewer can recompute
        // any pixel of this file from the Bundle.
        derivedTextureType: 'ThreeColorMask',
        derivedFromAlbedoTextureId: sourceAlbedoTextureId,
        derivedFromMaskTextureId: binding.maskTextureId,
        derivedFromColors: {
          colorA: binding.colorA,
          colorB: binding.colorB,
          colorC: binding.colorC,
        },
        derivedFromMaterialId: materialId,
      };
      textureStats.push(stat);
      textureStatById.set(derivedTextureId, stat);
      derived = {
        textureId: derivedTextureId,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        albedoTextureId: sourceAlbedoTextureId,
        maskTextureId: binding.maskTextureId,
        colorsDigest,
        colorA: binding.colorA,
        colorB: binding.colorB,
        colorC: binding.colorC,
        materialIds: [],
      };
      derivedTintTextureByKey.set(derivedTextureId, derived);
      derivedTintTextures.push(derived);
    }
    derived.materialIds.push(materialId);
    derivedTintTextureIdByMaterial.set(materialId, derived.textureId);
    derivedTintTextureGuidByMaterial.set(materialId, derived.textureGuid);
    tintedAlbedoMaterialIds.add(materialId);
  }

  // ------ 2d. `MD_DeferredDecal` colour vector + mask -> derived RGBA albedo -------------------------------
  //
  // 39 of the factory's 76 decal materials reached the manifest with `albedoTextureId: null`: a decal has
  // NO colour map at all. `M_DecalMapMaster` feeds BaseColor from a `Color` VECTOR parameter and takes
  // Opacity from a separate `Mask` / `Opacity` / `Alpha` / `ID mask` image, and `M_TrainDecals01` blends
  // `Color A/B/C` through an `ID mask`. The runtime samples ONE albedo whose alpha is the coverage, so
  // the pair is baked into `<mask>__decal_<digest>` HERE (RGB = the authored linear colour encoded to
  // sRGB, A = the mask's RGB coverage). The shared mask PNG is never rewritten.
  //
  // A material that owns a real colour map is skipped: the map wins, and baking over it would throw
  // authored detail away. A decal with no colour vector at all (`MI_MetalDents01/02`: a normal map plus
  // an alpha mask only) is skipped too — there is no authored colour to bake.
  const derivedDecalAlbedoIdByMaterial = new Map();
  const derivedDecalAlbedoGuidByMaterial = new Map();
  const decalMaskTextureIdByMaterial = new Map();
  const derivedDecalTextures = [];
  const derivedDecalTextureByKey = new Map();
  for (const materialId of materialIdsNewestFirst) {
    if (resolveAlbedoTextureId(materialsDocument, materialId) !== null) {
      continue;
    }
    const binding = resolveDecalColourBinding(materialsDocument, materialId);
    if (binding === null) {
      continue;
    }
    const maskImage = decodeTextureById(binding.maskTextureId);
    if (maskImage === null) {
      continue;
    }
    const derivedTextureId = makeDerivedDecalTextureId(binding.maskTextureId, binding.coloursDigest);
    let derived = derivedDecalTextureByKey.get(derivedTextureId) ?? null;
    if (derived === null) {
      const maskStem = textureStatById.get(binding.maskTextureId)?.textureName
        ?? safeFileStem(binding.maskTextureId, 'Mask');
      const derivedName = uniqueName(`${maskStem}__decal_${safeFileStem(materialId, 'Decal')}`, usedTextureNames);
      const baked = bakeDecalColourAlbedo(maskImage, {
        modeType: binding.modeType,
        color: binding.color ?? undefined,
        colorA: binding.colorA ?? undefined,
        colorB: binding.colorB ?? undefined,
        colorC: binding.colorC ?? undefined,
      });
      // Same deterministic encoder contract as every other bake: fixed filter, no adaptive search.
      const buffer = encodePNG(baked, { compressionLevel: 3, filterStrategy: 'fixed' });
      const relativePath = `Content/Textures/${derivedName}.png`;
      artifacts.push(writeBinaryArtifact(outDir, relativePath, buffer));
      const derivedGuid = deterministicGuid32('texture', derivedTextureId);
      textureGuidById.set(derivedTextureId, derivedGuid);
      textureRelativeById.set(derivedTextureId, relativePath);
      textureRelativeByGuid.set(derivedGuid, relativePath);
      const stat = {
        textureId: derivedTextureId,
        textureName: derivedName,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        isNormalMap: false,
        sourceNormalConventionType: null,
        flippedGreenChannel: false,
        // The baked RGB is ALBEDO, so it is sampled as sRGB exactly like a `..._BC` map.
        srgb: true,
        role: 'Albedo',
        // The audit trail: the colour bake names its source mask, the colour mode and the linear colour.
        derivedTextureType: 'DecalColourMask',
        derivedFromMaskTextureId: binding.maskTextureId,
        derivedFromColors: {
          colorModeType: binding.modeType,
          color: binding.color,
          colorA: binding.colorA,
          colorB: binding.colorB,
          colorC: binding.colorC,
        },
        derivedFromMaterialId: materialId,
      };
      textureStats.push(stat);
      textureStatById.set(derivedTextureId, stat);
      derived = {
        textureId: derivedTextureId,
        textureGuid: derivedGuid,
        relativePath,
        width: baked.width,
        height: baked.height,
        maskTextureId: binding.maskTextureId,
        colourModeType: binding.modeType,
        color: binding.color,
        colorA: binding.colorA,
        colorB: binding.colorB,
        colorC: binding.colorC,
        coloursDigest: binding.coloursDigest,
        materialIds: [],
      };
      derivedDecalTextureByKey.set(derivedTextureId, derived);
      derivedDecalTextures.push(derived);
    }
    derived.materialIds.push(materialId);
    derivedDecalAlbedoIdByMaterial.set(materialId, derived.textureId);
    derivedDecalAlbedoGuidByMaterial.set(materialId, derived.textureGuid);
    decalMaskTextureIdByMaterial.set(materialId, binding.maskTextureId);
  }
  // The union of "the albedo image already carries the colour" bakes: both reset `baseColorFactor` RGB to
  // white downstream so the authored colour lands exactly once.
  const albedoCarriesColourMaterialIds = new Set([...tintedAlbedoMaterialIds, ...decalMaskTextureIdByMaterial.keys()]);

  // ------ 3. Meshes: UE GLB -> Maho GLB (units, handedness, winding, bounds, embedded albedo) ------------
  const meshGuidById = new Map();
  const meshRelativeById = new Map();
  const meshStats = [];
  const materialSlotNames = (materialsDocument.masterMaterials ?? []).map((master) => ({
    materialId: master.materialId,
    materialName: safeFileStem(master.materialName ?? master.materialId, 'M_Imported'),
    guid: deterministicGuid32('material', master.materialId),
  }));
  const materialGuidById = new Map([
    ...materialSlotNames.map((entry) => [entry.materialId, entry.guid]),
    ...((materialsDocument.materialInstances ?? []).map((instance) => [
      instance.materialInstanceId,
      deterministicGuid32('material-instance', instance.materialInstanceId),
    ])),
  ]);

  for (const mesh of [...(meshIndexDocument.meshes ?? [])].sort((left, right) =>
    left.meshId < right.meshId ? -1 : left.meshId > right.meshId ? 1 : 0,
  )) {
    const sourcePath = join(bundleDir, mesh.file);
    if (!existsSync(sourcePath)) {
      throw new BridgePipelineError(`mesh file "${mesh.file}" is missing from the Bundle`, {
        code: 'MissingMeshFile',
        details: { meshId: mesh.meshId },
      });
    }
    const name = uniqueName(safeFileStem(mesh.meshName ?? mesh.meshId, 'Mesh'), usedMeshNames);
    const images = [];
    const imageUris = [];
    const slotAlbedo = (mesh.materialSlots ?? []).map((slot, slotIndex) => {
      // A Masked slot whose cutout lives in a separate `Mask` image binds its DERIVED RGBA albedo, and a
      // three-colour median slot binds its DERIVED tinted albedo, so the image the mesh embeds (and the
      // prefab closure pins) really carries the baked alpha / colour.
      const albedoGuid =
        derivedTintTextureGuidByMaterial.get(slot.materialId ?? '') ??
        derivedAlphaTextureGuidByMaterial.get(slot.materialId ?? '') ??
        resolveAlbedoTextureGuid(materialsDocument, slot.materialId ?? '', textureGuidById);
      const relativePath = textureRelativeByGuid.get(albedoGuid) ?? null;
      const absolutePath = relativePath === null ? null : join(outDir, relativePath);
      if (absolutePath === null || !existsSync(absolutePath)) {
        return { imageIndex: null, albedoGuid: null, relativePath: null };
      }
      // The albedo travels NEXT TO the `.glb` as a referenced PNG rather than as an embedded buffer:
      // that is the form every DCC importer understands, so the imported material really carries an
      // `AlbedoTextureGuid` and the host's prefab streaming closure pins the texture it needs.
      const imageName = `${name}_slot${slotIndex}.png`;
      const textureRelativePath = `Content/Meshes/Textures/${imageName}`;
      artifacts.push(writeBinaryArtifact(outDir, textureRelativePath, readFileSync(absolutePath)));
      const imageIndex = imageUris.length;
      imageUris.push(`Textures/${imageName}`);
      return { imageIndex, albedoGuid, relativePath, textureRelativePath };
    });
    const gltfMaterials = (mesh.materialSlots ?? []).map((slot, slotIndex) => {
      const material = {
        name: safeFileStem(
          materialsDocument.masterMaterials?.find((master) => master.materialId === slot.materialId)?.materialName ??
            slot.materialId ??
            `Slot_${slotIndex}`,
          `Slot_${slotIndex}`,
        ),
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.5 },
        doubleSided: false,
        extras: {
          mahoMaterialGuid: materialGuidById.get(slot.materialId) ?? '0'.repeat(32),
          materialSlotType: 'Master',
        },
      };
      if (slotAlbedo[slotIndex]?.imageIndex !== null && slotAlbedo[slotIndex]?.imageIndex !== undefined) {
        material.baseColorImageIndex = slotAlbedo[slotIndex].imageIndex;
      }
      return material;
    });
    const converted = convertUnrealGLB(readFileSync(sourcePath), {
      meshName: name,
      axisConventionType: mesh.axisConventionType ?? 'UE_ZUp_LeftHanded',
      unitType: mesh.unitType ?? 'Centimeter',
      materials: gltfMaterials.length > 0 ? gltfMaterials : undefined,
      imageUris: imageUris.length > 0 ? imageUris : undefined,
      images: images.length > 0 ? images : undefined,
      extras: {
        meshGuid: deterministicGuid32('mesh', mesh.meshId),
        sourceAssetPath: mesh.sourceAssetPath ?? '',
        unitType: 'Meter',
      },
      meshMeta: mesh,
    });
    const relativePath = `Content/Meshes/${name}.glb`;
    artifacts.push(writeBinaryArtifact(outDir, relativePath, converted.buffer));
    meshGuidById.set(mesh.meshId, deterministicGuid32('mesh', mesh.meshId));
    meshRelativeById.set(mesh.meshId, relativePath);
    meshStats.push({
      meshId: mesh.meshId,
      meshName: name,
      // `SkeletalMesh` for a `.glb` the exporter produced from a `USkeletalMesh`, `StaticMesh`
      // otherwise (and for every Bundle written before skeletal export existed).
      meshType: mesh.meshType === 'SkeletalMesh' ? 'SkeletalMesh' : 'StaticMesh',
      meshGuid: deterministicGuid32('mesh', mesh.meshId),
      relativePath,
      unitType: converted.stats.unitType,
      unitScaleToMeters: converted.stats.unitScale,
      unitCalibration: mesh.unitCalibration ?? null,
      vertexCount: converted.stats.vertexCount,
      triangleCount: converted.stats.triangleCount,
      embeddedAlbedoCount: imageUris.length,
      materialSlots: (mesh.materialSlots ?? []).map((slot, slotIndex) => ({
        slotIndex: slot.slotIndex,
        materialId: slot.materialId ?? '',
        bakedBaseColorTextureId: slot.bakedBaseColorTextureId ?? null,
        embeddedAlbedoPng: slotAlbedo[slotIndex]?.textureRelativePath ?? null,
        embeddedAlbedoTextureGuid: slotAlbedo[slotIndex]?.albedoGuid ?? null,
      })),
      boundsMeters: {
        min: converted.stats.bounds.min.map((value) => Number(value.toFixed(6))),
        max: converted.stats.bounds.max.map((value) => Number(value.toFixed(6))),
      },
      collision: collectCollisionMetadata(mesh),
    });
  }

  // ------ 4. Materials: L1 slot map / L2 baked fallback / L3 IR transpile ---------------------------------------------------------------
  const materialResult = translateMaterials({
    materialsDocument,
    options: {
      textureGuidById,
      textureNameById: new Map(
        (materialsDocument.textures ?? []).map((texture) => [
          texture.textureId,
          safeFileStem(texture.textureName ?? texture.textureId, 'Texture'),
        ]),
      ),
    },
  });
  for (const file of materialResult.files) {
    artifacts.push(writeJsonArtifact(outDir, file.relativePath, file.document));
  }

  const materialIndex = new Map(
    materialResult.index.masterMaterials.map((entry) => [
      entry.materialId,
      {
        guid: entry.guid,
        materialInstanceGuid: entry.materialInstanceGuid,
        materialInstanceName: entry.materialInstanceName,
        albedoTextureGuid:
          derivedTintTextureGuidByMaterial.get(entry.materialId) ??
          derivedDecalAlbedoGuidByMaterial.get(entry.materialId) ??
          derivedAlphaTextureGuidByMaterial.get(entry.materialId) ??
          resolveAlbedoTextureGuid(materialsDocument, entry.materialId, textureGuidById),
      },
    ]),
  );
  for (const entry of materialResult.index.materialInstances) {
    materialIndex.set(entry.materialInstanceId, {
      guid: entry.guid,
      materialInstanceGuid: entry.guid,
      materialInstanceName: entry.materialInstanceName,
      // An instance owns its own albedo (its overrides), so resolve from its own id, not the parent's.
      albedoTextureGuid:
        derivedTintTextureGuidByMaterial.get(entry.materialInstanceId) ??
        derivedDecalAlbedoGuidByMaterial.get(entry.materialInstanceId) ??
        derivedAlphaTextureGuidByMaterial.get(entry.materialInstanceId) ??
        resolveAlbedoTextureGuid(materialsDocument, entry.materialInstanceId, textureGuidById),
    });
  }
  const meshIndex = new Map(
    meshStats.map((entry) => [
      entry.meshId,
      { guid: entry.meshGuid, relativePath: entry.relativePath, meshName: entry.meshName },
    ]),
  );

  artifacts.push(
    writeJsonArtifact(outDir, 'Content/Materials/Materials.index.json', {
      $type: 'FMaterialIndexDocument',
      $version: 1,
      worldName: world.worldName ?? 'World',
      masterMaterials: materialResult.index.masterMaterials.map((entry) => ({
        ...entry,
        albedoTextureGuid: materialIndex.get(entry.materialId)?.albedoTextureGuid ?? '0'.repeat(32),
      })),
      materialInstances: materialResult.index.materialInstances.map((entry) => ({
        ...entry,
        albedoTextureGuid: materialIndex.get(entry.materialInstanceId)?.albedoTextureGuid ?? '0'.repeat(32),
      })),
      textureBindings: textureStats.map((entry) => ({
        textureId: entry.textureId,
        textureGuid: entry.textureGuid,
        relativePath: entry.relativePath,
        isNormalMap: entry.isNormalMap,
        flippedGreenChannel: entry.flippedGreenChannel,
        role: entry.role ?? null,
      })),
    }),
  );

  // ------ 5. WorldFX (6 blocks + lights) ------------------------------------------------------------------------------------------------------------------------------------------------------------------
  const worldFx = mapWorldFx(world, {
    textureNameById: new Map(
      (materialsDocument.textures ?? []).map((texture) => [
        texture.textureId,
        safeFileStem(texture.textureName ?? texture.textureId, 'Texture'),
      ]),
    ),
  });
  const worldName = safeFileStem(world.worldName ?? manifest.mapName ?? 'World', 'World');
  const worldFxRecord = worldFxFile(worldName, worldFx.document);
  artifacts.push(writeJsonArtifact(outDir, worldFxRecord.relativePath, worldFxRecord.document));

  // ------ 6. Legacy `.mscene` + Wave A world family ---------------------------------------------------------------------------------------------------------------------------------
  let sceneStats = null;
  if (outputModeType !== 'WaveA') {
    const scene = emitLegacyScene({
      world,
      meshIndex,
      materialIndex,
      sceneName: manifest.mapName ?? world.worldName ?? 'Scene',
    });
    const file = sceneFile(manifest.mapName ?? world.worldName ?? 'Scene', scene.document);
    artifacts.push(writeJsonArtifact(outDir, file.relativePath, file.document));
    sceneStats = scene.stats;
  }
  let worldStats = null;
  if (outputModeType !== 'Legacy') {
    const waveA = emitWaveAWorld({
      world,
      meshIndex,
      materialIndex,
      worldName,
      licensePoolType: licenses.stats.licensePoolType,
    });
    for (const file of waveA.files) {
      artifacts.push(writeJsonArtifact(outDir, file.relativePath, file.document));
    }
    worldStats = waveA.stats;
  }

  // A host-side binding plan: which `.glb` to import, which albedo PNG to bind, and where every
  // entity goes in Maho space. `load-into-maho` consumes exactly this file, so the live scene is not
  // a re-derivation of the Bundle but the same data the `.mscene` was emitted from.
  const benchmarkCameras = buildBenchmarkCameras(world).document.cameras;
  const worldBounds = worldStats?.worldBounds ?? null;
  const bindingPlan = emitSceneBindingPlan({
    world,
    meshStats,
    materialIndex,
    textureStats,
    sceneName: manifest.mapName ?? world.worldName ?? 'Scene',
    benchmarkCameras,
    worldBounds,
  });
  artifacts.push(
    writeJsonArtifact(
      outDir,
      `Content/Scenes/${safeFileStem(manifest.mapName ?? world.worldName ?? 'Scene', 'Scene')}.binding.json`,
      bindingPlan.document,
    ),
  );

  // ── 6b. UE ground-truth reference shots + the engine-facing scene manifest ───────────────
  //
  // `--capture-shots` writes `<bundle>/ue_reference_shots/<cameraId>.png`. Those images are the only
  // honest baseline for the Maho-vs-UE comparison, so they are imported into the project and wired
  // into `world_scene_manifest.json` per camera (a shot nobody can address is worthless).
  const referenceShots = new Map();
  const shotsSourceDir = join(bundleDir, 'ue_reference_shots');
  if (existsSync(shotsSourceDir)) {
    const shotNames = readdirSync(shotsSourceDir)
      .filter((entry) => String(entry).toLowerCase().endsWith('.png'))
      .sort();
    for (const shotName of shotNames) {
      const relativePath = `Content/Worlds/${worldName}/UE_Reference_Shots/${shotName}`;
      artifacts.push(writeBinaryArtifact(outDir, relativePath, readFileSync(join(shotsSourceDir, shotName))));
      referenceShots.set(shotName.slice(0, -'.png'.length), relativePath);
    }
  }

  const albedoTextureIdByMaterial = new Map();
  for (const identifier of [
    ...(materialsDocument.masterMaterials ?? []).map((entry) => entry.materialId),
    ...(materialsDocument.materialInstances ?? []).map((entry) => entry.materialInstanceId),
  ]) {
    albedoTextureIdByMaterial.set(
      identifier,
      // A Masked / Translucent material with a baked cutout binds its derived RGBA albedo, a
      // three-colour material binds its derived tinted albedo, a decal binds its baked colour+coverage
      // albedo, and every other material keeps the plain colour map so a shared `..._BC` PNG stays
      // byte-identical for them.
      derivedTintTextureIdByMaterial.get(identifier) ??
        derivedDecalAlbedoIdByMaterial.get(identifier) ??
        derivedAlphaTextureIdByMaterial.get(identifier) ??
        resolveAlbedoTextureId(materialsDocument, identifier),
    );
  }
  const sceneManifest = emitWorldSceneManifest({
    world,
    meshStats,
    textureStats,
    materialsDocument,
    materialAudits: materialResult.audits,
    materialIndex: [
      ...materialResult.index.masterMaterials,
      ...materialResult.index.materialInstances,
    ],
    worldFxDocument: worldFx.document,
    benchmarkCameras,
    worldBounds,
    albedoTextureIdByMaterial,
    opacityMaskTextureIdByMaterial: decalMaskTextureIdByMaterial,
    albedoCarriesColourMaterialIds,
    referenceShots,
  });
  artifacts.push(
    writeJsonArtifact(
      outDir,
      `Content/Worlds/${worldName}/world_scene_manifest.json`,
      sceneManifest.document,
    ),
  );

  // ------ 7. Licence ledger, conversion report, manifest ---------------------------------------------------------------------------------------------------------------
  artifacts.push(writeJsonArtifact(outDir, 'license_ledger.json', licenses.document));

  // ── The UE -> Bundle -> Maho conservation audit ────────────────────────────────────────────
  //
  // Everything the completion upgrade added (decals / skeletal meshes / probes / emitters / audio /
  // mirrors) is only worth anything if it can be PROVEN to have survived the conversion. The audit
  // reconciles the exporter's own per-class denominators with what the Bundle and the Maho manifest
  // really carry, and fails the conversion when a class silently loses a record.
  const missingPngTextureIds = textureStats
    .filter((entry) => !existsSync(join(outDir, entry.relativePath)))
    .map((entry) => entry.textureId)
    .sort();
  const completenessAudit = buildCompletenessAudit({
    world,
    materialsDocument,
    meshIndexDocument,
    exportCompletenessReport: bundle.exportCompletenessReport ?? null,
    sceneManifestDocument: sceneManifest.document,
    bundleDir,
    fileSystem: {
      join: (root, relative) => join(root, relative),
      sizeOf: (absolute) => {
        try {
          return statSync(absolute).size;
        } catch {
          return 0;
        }
      },
    },
    missingPngTextureIds,
  });

  const reportDocument = {
    $type: 'FConversionReport',
    $version: 1,
    bridgeVersion: BRIDGE_VERSION,
    sourceEngine: manifest.sourceEngine,
    projectName: manifest.projectName,
    mapName: manifest.mapName,
    worldName,
    outputModeType,
    licensePoolType: licenses.stats.licensePoolType,
    strictCommercial: request.strictCommercial === true,
    validation: {
      ok: validation.ok,
      errorCount: validation.errors.length,
      warningCount: validation.warnings.length,
      errors: validation.errors,
      warnings: validation.warnings,
    },
    materialAudits: materialResult.audits,
    materialStats: materialResult.stats,
    worldFxAudits: worldFx.audits,
    worldFxStats: worldFx.stats,
    meshStats,
    textureStats,
    sceneStats,
    worldStats,
    sceneManifestStats: sceneManifest.stats,
    // The three-way reconciliation. `completenessAudit.ok` is the single field a CI gate can assert.
    completenessAudit,
    completenessAuditOk: completenessAudit.ok,
    // Every derived RGBA albedo this conversion minted, with both source ids, so a verification pass
    // can prove the real cutout / translucency of Masked and Translucent art without re-deriving it.
    alphaBake: {
      nonOpaqueMaterialCount: nonOpaqueMaterialIds.length,
      bakedMaterialCount: derivedAlphaTextureIdByMaterial.size,
      derivedTextureCount: derivedAlphaTextures.length,
      derivedTextures: derivedAlphaTextures,
    },
    // Every three-colour mask albedo this conversion minted, with both source ids AND the three linear
    // colours, so a verification pass can recompute the blend without re-deriving it from the graph.
    tintBake: {
      bakedMaterialCount: derivedTintTextureIdByMaterial.size,
      derivedTextureCount: derivedTintTextures.length,
      tintedMaterialIds: [...tintedAlbedoMaterialIds].sort(),
      derivedTextures: derivedTintTextures,
    },
    // Every decal colour+coverage albedo this conversion minted. 39 of the factory's 76 decal materials
    // used to reach the manifest with `albedoTextureId: null`; this block is the proof of the repair and
    // names the source mask so any baked pixel can be recomputed from the Bundle.
    decalBake: {
      bakedMaterialCount: derivedDecalAlbedoIdByMaterial.size,
      derivedTextureCount: derivedDecalTextures.length,
      bakedMaterialIds: [...derivedDecalAlbedoIdByMaterial.keys()].sort(),
      derivedTextures: derivedDecalTextures,
    },
    referenceShotCount: referenceShots.size,
    bindingStats: bindingPlan.stats,
    licenseStats: licenses.stats,
    determinism: {
      serializationType: 'canonical-json-sorted-keys',
      guidStrategyType: 'sha256-truncated-32hex',
      clockUsed: false,
      randomUsed: false,
    },
  };
  artifacts.push(writeJsonArtifact(outDir, 'conversion_report.json', reportDocument));

  const sortedArtifacts = [...artifacts].sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
  // One path per artifact is a hard invariant: a repeated path means two emitters claimed the same
  // file, the earlier one was overwritten on disk, and the manifest would describe a file that no
  // longer exists. Fail loudly instead of shipping a corrupt project.
  const duplicateArtifactPaths = [];
  const seenArtifactPaths = new Set();
  for (const artifact of sortedArtifacts) {
    if (seenArtifactPaths.has(artifact.relativePath)) {
      duplicateArtifactPaths.push(artifact.relativePath);
    } else {
      seenArtifactPaths.add(artifact.relativePath);
    }
  }
  if (duplicateArtifactPaths.length > 0) {
    throw new BridgePipelineError(
      `two conversion stages wrote the same artifact path "${duplicateArtifactPaths[0]}"`,
      { code: 'DuplicateArtifact', details: { paths: [...new Set(duplicateArtifactPaths)] } },
    );
  }
  const manifestDocument = {
    $type: 'FConversionManifest',
    $version: 1,
    bridgeVersion: BRIDGE_VERSION,
    sourceEngine: manifest.sourceEngine,
    projectName: manifest.projectName,
    mapName: manifest.mapName,
    worldName,
    outputModeType,
    licensePoolType: licenses.stats.licensePoolType,
    artifactCount: sortedArtifacts.length + 1,
    artifacts: sortedArtifacts.map((artifact) => ({
      relativePath: artifact.relativePath,
      sha256: artifact.sha256,
      byteLength: artifact.byteLength,
      artifactType: artifactTypeOf(artifact.relativePath),
    })),
    contentHash: contentHash(sortedArtifacts.map((artifact) => `${artifact.relativePath}:${artifact.sha256}`)),
  };
  const manifestArtifact = writeJsonArtifact(outDir, 'manifest.json', manifestDocument);

  return {
    ok: true,
    bundleDir,
    outDir,
    outputModeType,
    manifest: manifestDocument,
    report: reportDocument,
    artifacts: [...sortedArtifacts, manifestArtifact].map((artifact) => ({
      relativePath: artifact.relativePath,
      sha256: artifact.sha256,
      byteLength: artifact.byteLength,
    })),
    contentHash: manifestDocument.contentHash,
    stats: {
      artifactCount: sortedArtifacts.length + 1,
      meshCount: meshStats.length,
      textureCount: textureStats.length,
      masterMaterialCount: materialResult.stats.masterMaterialCount,
      materialInstanceCount: materialResult.stats.materialInstanceCount,
      entityCount: worldStats?.entityCount ?? sceneStats?.entityCount ?? 0,
      clusterCount: worldStats?.clusterCount ?? 0,
      layerCount: worldStats?.layerCount ?? 0,
      cameraCount: worldStats?.cameraCount ?? 0,
      sceneManifestInstanceCount: sceneManifest.stats.instanceCount,
      sceneManifestMaterialCount: sceneManifest.stats.materialCount,
      derivedAlphaTextureCount: derivedAlphaTextures.length,
      derivedTintTextureCount: derivedTintTextures.length,
      derivedDecalTextureCount: derivedDecalTextures.length,
      tintedMaterialCount: derivedTintTextureIdByMaterial.size,
      referenceShotCount: referenceShots.size,
      licensePoolType: licenses.stats.licensePoolType,
      decalCount: sceneManifest.stats.decalCount ?? 0,
      skeletalInstanceCount: sceneManifest.stats.skeletalInstanceCount ?? 0,
      reflectionCaptureCount: sceneManifest.stats.reflectionCaptureCount ?? 0,
      emitterCount: sceneManifest.stats.emitterCount ?? 0,
      audioSourceCount: sceneManifest.stats.audioSourceCount ?? 0,
      mirroredInstanceCount: sceneManifest.stats.mirroredInstanceCount ?? 0,
      completenessAuditOk: completenessAudit.ok,
      completenessFailureCount: completenessAudit.failureCount,
    },
  };
}

function artifactTypeOf(relativePath) {
  if (relativePath.includes('UE_Reference_Shots/')) {
    return 'ReferenceShot';
  }
  if (relativePath.endsWith('world_scene_manifest.json')) {
    return 'WorldSceneManifest';
  }
  if (relativePath.endsWith('.glb')) {
    return 'Mesh';
  }
  if (relativePath.endsWith('.png')) {
    return 'Texture';
  }
  if (relativePath.endsWith('.mscene')) {
    return 'LegacyScene';
  }
  if (relativePath.endsWith('.mworld')) {
    return 'WorldDocument';
  }
  if (relativePath.endsWith('.mentity')) {
    return 'Entity';
  }
  if (relativePath.endsWith('.mcluster')) {
    return 'Cluster';
  }
  if (relativePath.endsWith('.mlayer')) {
    return 'DataLayer';
  }
  if (relativePath.endsWith('.mmat.json')) {
    return 'Material';
  }
  if (relativePath.endsWith('.mmatinst.json')) {
    return 'MaterialInstance';
  }
  if (relativePath.endsWith('.mworldfx.json')) {
    return 'WorldFx';
  }
  if (relativePath.endsWith('benchmark_cameras.json')) {
    return 'BenchmarkCameras';
  }
  if (relativePath.endsWith('.binding.json')) {
    return 'SceneBindingPlan';
  }
  if (relativePath.endsWith('license_ledger.json')) {
    return 'LicenseLedger';
  }
  if (relativePath.endsWith('conversion_report.json')) {
    return 'Report';
  }
  return 'Document';
}

// `ALBEDO_TEXTURE_ROLES`, `isAlbedoTextureName` and `isAlbedoTextureRecord` are defined next to
// `baseColorTexturePriority` in `world_emitter.mjs` and re-exported at the top of this file, so the
// Bundle contract and this resolver share exactly ONE albedo-role rule.

function findMaterialRecord(materialsDocument, materialId) {
  const master = (materialsDocument.masterMaterials ?? []).find((entry) => entry.materialId === materialId);
  if (master !== undefined) {
    return { record: master, isInstance: false };
  }
  const instance = (materialsDocument.materialInstances ?? []).find(
    (entry) => entry.materialInstanceId === materialId,
  );
  if (instance !== undefined) {
    return { record: instance, isInstance: true };
  }
  return { record: null, isInstance: false };
}

/**
 * The best base-colour texture the record ITSELF declares (its overrides, then its parameters).
 *
 * `baseColorTexturePriority` is the same score the exporter's own parameter classification uses:
 * `BaseColor` / `Albedo` / `BC` (94-100) are absolute primaries, `GridTexture` (20) is a documented
 * fallback, and a `Mask` / `Normal` / `ORM` name never scores above `0`. A parameter the exporter
 * explicitly bound to the `baseColor` slot is accepted even when its name carries no colour word.
 *
 * @param {object} record
 * @param {(textureId: unknown) => string | null} accept
 * @returns {string | null}
 */
function ownBaseColorTexture(record, accept) {
  const candidates = [...(record.textureOverrides ?? []), ...(record.textureParameters ?? [])];
  let best = null;
  let bestPriority = 0;
  for (const entry of candidates) {
    const textureId = accept(entry?.textureId);
    if (textureId === null) {
      continue;
    }
    let priority = baseColorTexturePriority(entry?.name);
    if (priority <= 0 && Array.isArray(entry?.slotTypes) && entry.slotTypes.includes('baseColor')) {
      priority = 1;
    }
    if (priority > bestPriority) {
      bestPriority = priority;
      best = textureId;
    }
  }
  return best;
}

/**
 * Whether the record itself binds one texture id anywhere (an override, a parameter or the slot map).
 *
 * @param {object} record
 * @param {string} textureId
 * @returns {boolean}
 */
function recordDeclaresTexture(record, textureId) {
  if (typeof textureId !== 'string' || textureId.length === 0) {
    return false;
  }
  for (const entry of [...(record.textureOverrides ?? []), ...(record.textureParameters ?? [])]) {
    if (entry?.textureId === textureId) {
      return true;
    }
  }
  return record.slotMap?.BaseColor?.textureId === textureId;
}

/**
 * Resolve the visible albedo TEXTURE ID of one material (or instance).
 *
 * Order of evidence — a child's OWN binding always outranks anything it merely inherits:
 *   1. the `albedoTextureId` the exporter recorded, but only when it really is this record's own
 *      binding. An exporter walks the parent chain while writing an instance record, so that field
 *      legitimately carries the PARENT's default texture (Bug 3B: 24 industrial instances came out
 *      painted with `t_lampset_01_bc`, the preview map of their master material);
 *   2. the texture bound by this record's own `textureOverrides` / `textureParameters`, chosen with
 *      `baseColorTexturePriority` (a `BC` / `BaseColor` shorthand scores 94-100, a secondary
 *      `GridTexture` 20, a `Mask` / `Normal` name never);
 *   3. this record's own L1 `slotMap.BaseColor` binding (parameter name first, then the raw id);
 *   4. only when all three are empty, the value inherited through `parentMaterialId`.
 *
 * Every candidate is validated against `isAlbedoTextureRecord`, so a mask/normal/ORM texture can never
 * slip through any path — while an unambiguous `..._BC` colour map is accepted even when the Bundle
 * mis-labelled it `role: "Mask"` / `srgb: false` (Bug 3C).
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {number} [depth]
 * @returns {string | null}
 */
export function resolveAlbedoTextureId(materialsDocument, materialId, depth = 0) {
  if (depth > 8) {
    return null;
  }
  const { record, isInstance } = findMaterialRecord(materialsDocument, materialId);
  if (record === null) {
    return null;
  }
  const textureById = new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, texture]));
  const accept = (textureId) => {
    if (typeof textureId !== 'string' || textureId.length === 0) {
      return null;
    }
    if (!isAlbedoTextureRecord(textureById.get(textureId))) {
      return null;
    }
    return textureId;
  };

  const own = ownBaseColorTexture(record, accept);
  const explicit = accept(record.albedoTextureId);
  if (explicit !== null) {
    // A master's recorded albedo is its own; an instance's is only trustworthy when the instance
    // itself binds that texture — otherwise it is the inherited preview map of a parent material.
    if (!isInstance || own === null || own === explicit || recordDeclaresTexture(record, explicit)) {
      return explicit;
    }
    return own;
  }
  if (own !== null) {
    return own;
  }
  const baseColorSlot = record.slotMap?.BaseColor ?? null;
  if (baseColorSlot !== null && baseColorSlot !== undefined) {
    const parameter = baseColorSlot.parameterName
      ? (record.textureParameters ?? []).find((texture) => texture.name === baseColorSlot.parameterName)
      : null;
    const fromSlot = accept(parameter?.textureId ?? baseColorSlot.textureId);
    if (fromSlot !== null) {
      return fromSlot;
    }
  }
  if (isInstance) {
    const inherited = resolveAlbedoTextureId(materialsDocument, record.parentMaterialId, depth + 1);
    if (inherited !== null) {
      return inherited;
    }
  }
  return null;
}

/**
 * Resolve the visible albedo texture of one material as a 32-hex guid (32 zeros when it has none).
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {Map<string, string>} textureGuidById
 * @param {number} [depth]
 * @returns {string} a 32-hex guid, or 32 zeros when the material has no visible albedo
 */
export function resolveAlbedoTextureGuid(materialsDocument, materialId, textureGuidById, depth = 0) {
  const empty = '0'.repeat(32);
  const textureId = resolveAlbedoTextureId(materialsDocument, materialId, depth);
  if (textureId === null) {
    return empty;
  }
  return textureGuidById.get(textureId) ?? deterministicGuid32('texture', textureId);
}

/**
 * Texture-parameter name fragments that name an INDEPENDENT opacity / cutout map.
 *
 * UE Masked and Translucent art very often keeps the real cutout in a separate `Mask` /
 * `Opacity` / `Alpha` image while the colour map's own alpha is uniformly 255 (chain-link fence, metal
 * grating, shower decal). Those images are the ones this module bakes into a derived RGBA albedo.
 */
const OPACITY_MASK_PARAMETER_TOKENS = Object.freeze(['mask', 'opacity', 'alpha']);

/** …and the parameter fragments that only LOOK like one (clip thresholds, id / tint masks). */
const OPACITY_MASK_PARAMETER_EXCLUDED_TOKENS = Object.freeze([
  'opacitymaskclip', 'opacityclip', 'clipvalue', 'alphacutoff', 'idmask',
]);

/** Texture-name fragments that prove an image is a multi-channel tint / id map, never a cutout. */
const OPACITY_MASK_TEXTURE_EXCLUDED_TOKENS = Object.freeze(['rgbamask', 'colormask']);

/**
 * The R-channel spread a mask image must actually contain (`min < 128 && max > 128`).
 *
 * A mask that is uniformly white (`t_showercarpet01_id1` is 255 everywhere) proves nothing about
 * opacity: baking it would just copy the colour map's opaque alpha and change nothing, so it is skipped.
 */
const OPACITY_MASK_CONTRAST_MIDPOINT = 128;

/**
 * Resolve the independent opacity / mask TEXTURE of one material through its parent chain.
 *
 * Only a parameter that (a) is named like a mask / opacity map, (b) is neither the material's own
 * colour map nor a clip-threshold scalar, and (c) does not point at a normal map or a multi-channel
 * tint mask (`..._rgbamask`, the `ID Mask` of a three-colour blend) is a candidate. The caller still
 * verifies the image's R channel before anything is baked.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {string | null} [albedoTextureId]
 * @param {number} [depth]
 * @returns {string | null}
 */
export function resolveOpacityMaskTextureId(materialsDocument, materialId, albedoTextureId = null, depth = 0) {
  if (depth > 8) {
    return null;
  }
  const { record, isInstance } = findMaterialRecord(materialsDocument, materialId);
  if (record === null) {
    return null;
  }
  const textureById = new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, texture]));
  // The authored order of the parameter lists is stable, so the first accepted hit is deterministic.
  const candidates = [...(record.textureParameters ?? []), ...(record.textureOverrides ?? [])];
  for (const entry of candidates) {
    const compact = compactMaterialName(entry?.name);
    if (compact.length === 0 || !OPACITY_MASK_PARAMETER_TOKENS.some((token) => compact.includes(token))) {
      continue;
    }
    if (OPACITY_MASK_PARAMETER_EXCLUDED_TOKENS.some((token) => compact.includes(token))) {
      continue;
    }
    // A BASE-COLOUR parameter is never a mask, whatever its name spells: `BaseColor with Alpha` (the
    // colour map + its own alpha of a lamp / curtain master) contains the word "alpha" and was
    // otherwise mistaken for an independent cutout map.
    if (baseColorTexturePriority(entry?.name) > 0) {
      continue;
    }
    const textureId = entry?.textureId;
    if (typeof textureId !== 'string' || textureId.length === 0 || textureId === albedoTextureId) {
      continue;
    }
    const texture = textureById.get(textureId);
    if (texture === undefined || texture.isNormalMap === true) {
      continue;
    }
    // …and neither is an unambiguous colour map, even when a parent material binds it under an
    // alpha-flavoured name: baking it would overwrite a real colour channel with cutout data.
    if (isAlbedoTextureRecord(texture)) {
      continue;
    }
    const probe = `${texture.textureId ?? ''} ${texture.textureName ?? ''}`.toLowerCase();
    if (OPACITY_MASK_TEXTURE_EXCLUDED_TOKENS.some((token) => probe.includes(token))) {
      continue;
    }
    return textureId;
  }
  if (isInstance) {
    return resolveOpacityMaskTextureId(materialsDocument, record.parentMaterialId, albedoTextureId, depth + 1);
  }
  return null;
}

/** The blend mode the manifest will emit for one material, resolved through the parent chain. */
function resolvedBlendMode(materialsDocument, materialId) {
  const surface = resolveMaterialSurface(materialsDocument, materialId);
  return normalizeBlendMode(surface.blendModeType) ?? 'Opaque';
}

/**
 * Texture-parameter name fragments that can name the RGB selector mask of a three-colour blend.
 *
 * Only an INDEPENDENT selector qualifies: `Mask` / `ID Mask` / `ID mask` are the UE names a
 * `M_3ColorsMaskBase` instance binds. Everything that names a different *class* of mask is excluded,
 * because baking an emissive / opacity / height-blend mask into the albedo would paint the wrong data
 * into a colour map.
 */
const TINT_MASK_PARAMETER_EXCLUDED_TOKENS = Object.freeze([
  'emissive', 'opacity', 'alpha', 'height', 'blend', 'depth', 'cavity', 'clip', 'distance',
  'shadow', 'normal', 'orm', 'roughness', 'metallic', 'specular', 'ao', 'detail', 'dissolve',
]);

/** Texture ids / names / roles that prove an image is channel-packed data rather than an RGB selector. */
const TINT_MASK_TEXTURE_EXCLUDED_TOKENS = Object.freeze(['orm', 'normal', 'opacity', 'alpha', 'emissive']);

/** A colour vector this close to white contributes nothing: baking it would only rewrite pixels. */
const TINT_NEUTRAL_EPSILON = 1e-3;

/**
 * Resolve the independent RGB selector mask texture of one material through its parent chain.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @param {string | null} albedoTextureId the material's own colour map (never the selector)
 * @param {number} [depth]
 * @returns {string | null}
 */
export function resolveTintMaskTextureId(materialsDocument, materialId, albedoTextureId = null, depth = 0) {
  if (depth > 8) {
    return null;
  }
  const { record, isInstance } = findMaterialRecord(materialsDocument, materialId);
  if (record === null) {
    return null;
  }
  const textureById = new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, texture]));
  for (const entry of [...(record.textureParameters ?? []), ...(record.textureOverrides ?? [])]) {
    const compact = compactMaterialName(entry?.name);
    if (!compact.includes('mask')) {
      continue;
    }
    if (TINT_MASK_PARAMETER_EXCLUDED_TOKENS.some((token) => compact.includes(token))) {
      continue;
    }
    // A base-colour binding is the albedo, whatever its author called it.
    if (baseColorTexturePriority(entry?.name) > 0) {
      continue;
    }
    const textureId = entry?.textureId;
    if (typeof textureId !== 'string' || textureId.length === 0 || textureId === albedoTextureId) {
      continue;
    }
    const texture = textureById.get(textureId);
    if (texture === undefined || texture.isNormalMap === true) {
      continue;
    }
    // A colour map is never a channel selector; the role field is authoritative when present.
    if (isAlbedoTextureRecord(texture)) {
      continue;
    }
    const role = String(texture.role ?? '').toLowerCase();
    if (['normal', 'orm', 'albedo', 'basecolor', 'roughness', 'metallic'].includes(role)) {
      continue;
    }
    const probe = `${texture.textureId ?? ''} ${texture.textureName ?? ''}`.toLowerCase();
    if (TINT_MASK_TEXTURE_EXCLUDED_TOKENS.some((token) => probe.includes(token))) {
      continue;
    }
    return textureId;
  }
  if (isInstance) {
    return resolveTintMaskTextureId(materialsDocument, record.parentMaterialId, albedoTextureId, depth + 1);
  }
  return null;
}

/**
 * Resolve everything a `M_3ColorsMaskBase` albedo bake needs for one material, or `null`.
 *
 * The three conditions are the contract (any missing one means the material keeps its plain colour
 * map): an albedo texture, at least two of `ColorA` / `ColorB` / `ColorC`, and an independent RGB
 * selector `Mask` that is neither an ORM / normal map nor a Masked cutout mask. A missing colour
 * channel defaults to white, so its mask channel simply leaves the albedo untouched.
 *
 * @param {object} materialsDocument
 * @param {string} materialId
 * @returns {{ albedoTextureId: string, maskTextureId: string, colorA: number[], colorB: number[],
 *   colorC: number[], presentColorKeys: string[] } | null}
 */
export function resolveThreeColorTintBinding(materialsDocument, materialId) {
  const albedoTextureId = resolveAlbedoTextureId(materialsDocument, materialId);
  if (albedoTextureId === null) {
    return null;
  }
  const { vectors } = collectMaterialParameters(materialsDocument, materialId);
  const presentColorKeys = THREE_COLOR_VECTOR_PARAMETER_KEYS.filter((key) => vectors.has(key));
  if (presentColorKeys.length < 2) {
    return null;
  }
  const readVector = (key) => {
    const value = vectors.get(key);
    if (!Array.isArray(value) || value.length < 3 || !value.slice(0, 3).every((c) => Number.isFinite(c))) {
      return null;
    }
    return [Math.max(0, value[0]), Math.max(0, value[1]), Math.max(0, value[2])];
  };
  const colorA = readVector('colora') ?? [1, 1, 1];
  const colorB = readVector('colorb') ?? [1, 1, 1];
  const colorC = readVector('colorc') ?? [1, 1, 1];
  // Three neutral vectors are the identity tint: no derived texture, no extra megabytes.
  const nonNeutral = presentColorKeys.some((key) => {
    const color = { colora: colorA, colorb: colorB, colorc: colorC }[key];
    return color.some((component) => Math.abs(component - 1) > TINT_NEUTRAL_EPSILON);
  });
  if (!nonNeutral) {
    return null;
  }
  const maskTextureId = resolveTintMaskTextureId(materialsDocument, materialId, albedoTextureId);
  if (maskTextureId === null) {
    return null;
  }
  return { albedoTextureId, maskTextureId, colorA, colorB, colorC, presentColorKeys };
}

/**
 * Hash every artifact of an output directory.
 *
 * @param {string} outDir
 * @returns {Map<string, string>} relative path -> sha256
 */
export function hashOutputDirectory(outDir) {
  const absoluteRoot = resolve(outDir);
  const hashes = new Map();
  for (const absolutePath of listFilesRecursive(absoluteRoot)) {
    const relativePath = toRelative(absoluteRoot, absolutePath);
    if (relativePath === 'manifest.json') {
      continue;
    }
    hashes.set(relativePath, sha256(readFileSync(absolutePath)));
  }
  return hashes;
}

/**
 * Convert the same Bundle twice into scratch directories and prove byte equality.
 *
 * The scratch directories are removed afterwards, so the caller's output directory is left clean.
 *
 * @param {object} request
 * @param {string} request.bundleDir
 * @param {string} request.outDir scratch root for the two runs
 * @param {'Legacy'|'WaveA'|'LegacyAndWaveA'} [request.outputModeType]
 * @param {boolean} [request.strictCommercial]
 * @param {boolean} [request.keepRuns]
 * @returns {Promise<object>}
 */
export async function verifyDeterminism(request) {
  const outDir = resolve(request.outDir);
  const runADir = join(outDir, 'determinism_run_a');
  const runBDir = join(outDir, 'determinism_run_b');
  mkdirSync(outDir, { recursive: true });
  for (const directory of [runADir, runBDir]) {
    rmSync(directory, { recursive: true, force: true });
  }
  try {
    const runA = await convertBundle({
      bundleDir: request.bundleDir,
      outDir: runADir,
      outputModeType: request.outputModeType ?? 'LegacyAndWaveA',
      strictCommercial: request.strictCommercial,
    });
    const runB = await convertBundle({
      bundleDir: request.bundleDir,
      outDir: runBDir,
      outputModeType: request.outputModeType ?? 'LegacyAndWaveA',
      strictCommercial: request.strictCommercial,
    });
    const hashesA = hashOutputDirectory(runADir);
    const hashesB = hashOutputDirectory(runBDir);
    const allPaths = [...new Set([...hashesA.keys(), ...hashesB.keys()])].sort();
    const differingFiles = [];
    for (const relativePath of allPaths) {
      const hashA = hashesA.get(relativePath) ?? null;
      const hashB = hashesB.get(relativePath) ?? null;
      if (hashA !== hashB) {
        differingFiles.push({ relativePath, runASha256: hashA, runBSha256: hashB });
      }
    }
    return {
      ok: differingFiles.length === 0 && runA.contentHash === runB.contentHash,
      artifactCount: allPaths.length,
      contentHashRunA: runA.contentHash,
      contentHashRunB: runB.contentHash,
      differingFiles,
      files: allPaths.map((relativePath) => ({
        relativePath,
        sha256: hashesA.get(relativePath) ?? null,
      })),
      stats: runA.stats,
    };
  } finally {
    if (request.keepRuns !== true) {
      for (const directory of [runADir, runBDir]) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
}
