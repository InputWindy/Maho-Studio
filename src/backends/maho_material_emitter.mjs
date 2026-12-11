/**
 * Maho Studio - Maho Engine `.mmat` / `.mmatinst` document emitter.
 *
 * THE CONTRACT THIS MODULE KEEPS
 *   MahoEngine2 no longer guesses what a converted project meant: its `ProjectImporter` reads both
 *   material documents with `MaterialAssetJson.h`, which consumes EXACTLY the fields
 *   `IMaterialService::RegisterMaterial` / `CreateInstance` need (and ignores everything else on
 *   purpose). This module produces those two documents out of what the DCC pipeline actually knows -
 *   a semantic surface type, a style type, and the texture roles the bake published - so an exported
 *   world ships native engine data instead of a UE translation.
 *
 * WHY THERE IS NO `SurfaceCode`
 *   A generated GLSL block would freeze one authoring opinion into a file the engine cannot validate
 *   before `shaderc` sees it. Leaving `SurfaceCode` empty makes `MaterialCompiler` use
 *   `MahoBuildDefaultSurface` (`MaterialGlslEmitter.cpp:537-573`), the surface every engine build
 *   already compiles, samples and hashes. The parameter schema below is therefore NOT decorative:
 *   `PARAM_*` macros are what that default surface reads, the schema is frozen at registration, and
 *   an instance can only change a name its master declared.
 *
 * WHY MOST DEFAULT VALUES ARE THE MULTIPLICATIVE IDENTITY
 *   `MahoBuildDefaultSurface` MULTIPLIES four parameters by the mapped textures:
 *
 *       Surf.BaseColor = BaseColor  * AlbedoTexture.rgb
 *       Surf.Metallic  = Metallic   * OrmTexture.b
 *       Surf.Roughness = Roughness  * OrmTexture.g
 *       Surf.AO        = AO         * OrmTexture.r      (`MaterialGlslEmitter.cpp:548-552`)
 *
 *   They are MODULATORS, so a master declaring `BaseColor = 0.5` would silently halve every
 *   artist's albedo map and `Metallic = 0` would crush the ORM blue channel to zero. The emitted
 *   defaults are `1.0`, and the per-surface character lives in the parameters that are NOT textured
 *   (clear coat, fuzz, transmission, subsurface, emissive) plus in the baked Albedo/ORM maps
 *   themselves. The same identity rule is why `emitMahoMaterialInstance` writes `Roughness = 1.0` /
 *   `Metallic = 1.0` when an ORM map is bound and the declaration did not override them.
 *
 * WHAT IS DELIBERATELY ABSENT
 *   `MaterialAssetJson.h` reads neither `$type`, nor `Outline`, nor `Layers`, nor
 *   `ParentMaterialHandle`, nor `DefaultTextureGuid` - so writing them would be data no engine build
 *   consumes. `Guid` is the identity: a deterministic 32-hex (128-bit) digest of the canonical
 *   document with the `Guid` field removed, so the same descriptor always produces the same asset
 *   and two documents that differ always produce different assets.
 *
 * SINGLE PLACE TO CHANGE
 *   `SURFACE_PROFILES` is the ONE table that maps a semantic surface onto Maho's domain / blend mode
 *   / shading model / usage flags. The surface and style vocabularies themselves come from
 *   `ir_schemas.mjs`; this module invents no surface or style name of its own, and it fails at import
 *   time if the engine's 13 surface types and this table ever disagree.
 *
 * COHERENCE WITH THE INSTANCE EMITTER
 *   A `.mmatinst` override for a name the parent never declared is silently inert (the schema is
 *   frozen at registration). The four published texture roles are therefore declared by EVERY
 *   master; `RampTexture` is declared only when the declaration asks for a `StylizedRamp`. A caller
 *   that binds a ramp must emit its master from the same declaration - which is exactly how the
 *   world exporter drives both emitters.
 */

import {
  PgpInvariantError,
  PgpSchemaError,
  assertNoMachinePath,
  canonicalStringify,
  compareText,
  isPlainObject,
  sha256Hex,
} from '../core/canonical.mjs';
import {
  SEMANTIC_SURFACE_TYPES,
  STYLE_TYPES,
  TEXTURE_INPUT_TYPES,
  TEXTURE_ROLE_BY_INPUT_TYPE,
  TEXTURE_SLOT_TYPES,
  sortTextureInputTypes,
} from '../core/ir_schemas.mjs';

/* ------------------------------------------------------------------------- */
/* The engine vocabulary this module is allowed to write                      */
/* ------------------------------------------------------------------------- */

/** `.mmat` schema version this emitter targets (`KMaterialAssetVersion`). */
export const MAHO_MATERIAL_ASSET_VERSION = 1;

/** `EMaterialDomainType` spellings `MaterialAssetJson.h::ParseDomain` accepts. */
export const MAHO_DOMAIN_TYPES = Object.freeze(['Surface', 'PostProcess', 'DeferredDecal', 'UserInterface']);

/** `EMaterialBlendModeType` spellings `ParseBlendMode` accepts. */
export const MAHO_BLEND_MODE_TYPES = Object.freeze([
  'Opaque',
  'Masked',
  'Translucent',
  'Additive',
  'PremultipliedAlpha',
]);

/** `EShadingModelType` spellings `ParseShadingModel` accepts. */
export const MAHO_SHADING_MODEL_TYPES = Object.freeze([
  'DefaultLit',
  'StylizedToon',
  'SubsurfaceFoliage',
  'WaterOptical',
  'TranslucentGlass',
  'Unlit',
  'CustomLighting',
]);

/** `EMaterialParamType` spellings `ParseParamType` accepts. */
export const MAHO_PARAM_TYPE_TYPES = Object.freeze([
  'Float',
  'Float2',
  'Float3',
  'Float4',
  'Int',
  'Bool',
  'Mat4',
  'Texture2D',
  'TextureCube',
  'Texture2DArray',
  'VirtualTexture',
]);

/** `EMaterialParamSpaceType` spellings `ParseParamSpace` accepts. */
export const MAHO_PARAM_SPACE_TYPES = Object.freeze(['Uniform', 'StaticSwitch', 'CustomData']);

/** `EMaterialUsageFlags` bit values (`MaterialTypes.h:150-164`). */
export const MAHO_USAGE_FLAG_BITS = Object.freeze({
  None: 0,
  LocalMesh: 1 << 0,
  GpuDrivenCluster: 1 << 1,
  Terrain: 1 << 2,
  Foliage: 1 << 3,
  Water: 1 << 4,
  SurfaceCache: 1 << 5,
  RvtBake: 1 << 6,
  SkinnedMesh: 1 << 7,
  DefaultAllStatic: (1 << 0) | (1 << 1) | (1 << 5),
});

/**
 * Top-level keys `MaterialAssetJson.h::ReadMaterialAsset` reads, in the order it reads them.
 *
 * Transcribed from the header on purpose and asserted by the unit tests: the documents this module
 * emits must never grow a key the importer would ignore, because "ignored by the reader" and
 * "honoured by the engine" look identical from the outside - the difference only shows up as a
 * material that renders wrong.
 */
export const MAHO_MATERIAL_ASSET_KEYS = Object.freeze([
  'Name',
  'Guid',
  'Version',
  'Domain',
  'BlendMode',
  'ShadingModel',
  'CullMode',
  'bTwoSided',
  'bDepthTest',
  'bDepthWrite',
  'AlphaClipValue',
  'bCastShadow',
  'bReceiveShadow',
  'bEnableRvtTerrainBlend',
  'UsageFlags',
  'SurfaceCode',
  'VertexOffsetCode',
  'CustomLightingCode',
  'Params',
]);

/**
 * Keys `MaterialAssetJson.h::ReadParam` reads, in the order it reads them.
 *
 * `Space` is NOT one of them: the reader calls `Node.GetString("SpaceType", EnumName)`. The
 * serializer on the engine side writes `SpaceType` too (`MaterialCodec.cpp:200-224`), so a document
 * spelled `Space` would register every parameter as `Uniform` and lose every static switch.
 */
export const MAHO_MATERIAL_PARAM_KEYS = Object.freeze([
  'Name',
  'Type',
  'SpaceType',
  'DefaultFloat4',
  'DefaultInt',
  'DefaultBool',
  'MinValue',
  'MaxValue',
  'UiGroup',
  'bDeprecated',
]);

/** Top-level keys `MaterialAssetJson.h::ReadInstanceAsset` reads, in the order it reads them. */
export const MAHO_MATERIAL_INSTANCE_KEYS = Object.freeze([
  'Name',
  'Guid',
  'ParentGuid',
  'ScalarOverrides',
  'VectorOverrides',
  'IntOverrides',
  'BoolOverrides',
  'TextureOverrides',
  'StaticSwitchOverrides',
  'CustomData',
]);

/* ------------------------------------------------------------------------- */
/* Studio runtime material vocabulary -> Maho parameter names                 */
/* ------------------------------------------------------------------------- */

/**
 * Scalar declaration names that are RUNTIME material parameters, and the Maho parameter each drives.
 *
 * This table is the COMPLETE Studio material scalar vocabulary (`roughnessFactor` /
 * `metallicFactor` from the asset package, `emissiveIntensity` from the material declaration).
 * Everything else that appears in a declaration - `constraintStrengthRank`, `rampBandCount`,
 * `uvLayoutType`, `constraintStrengthType`, ... - is DCC/pipeline metadata: it describes how the
 * bake was driven, not what the surface should look like, so it must never become an override. A new
 * Studio parameter reaches the engine by being added HERE, which keeps the translation honest and in
 * one place.
 */
export const STUDIO_SCALAR_PARAMETER_TARGET_NAMES = Object.freeze({
  metallicFactor: 'Metallic',
  roughnessFactor: 'Roughness',
});

/** Vector declaration names that are RUNTIME material parameters, and the Maho parameter each drives. */
export const STUDIO_VECTOR_PARAMETER_TARGET_NAMES = Object.freeze({
  baseColorTint: 'BaseColor',
});

/**
 * The one Studio scalar with no Maho scalar counterpart: it SCALES the master's emissive tint.
 *
 * Maho's surface block has a single `Emissive` colour (`MaterialShadersCommon.h:644-647`: `Unlit`
 * returns `Surf.Emissive * Opacity`), so inventing a separate `EmissiveIntensity` parameter would
 * add a name the default surface never reads. Scaling the declared tint keeps the artist's intent
 * expressible with the parameters that really exist.
 */
export const STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME = 'emissiveIntensity';

/**
 * Texture parameter each PUBLISHED texture role binds, keyed by Studio texture input type.
 *
 * Only inputs that `TEXTURE_ROLE_BY_INPUT_TYPE` says produce a file can be bound, so this table is
 * checked against that map at import time: `Height` / `CurvatureMask` / `AoMask` are consumed inside
 * the bake and have no artifact to bind, and pretending otherwise would let a caller wait for a
 * texture nobody writes.
 */
export const MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE = Object.freeze({
  Albedo: 'BaseColorTexture',
  Normal: 'NormalTexture',
  Orm: 'OrmTexture',
  Emissive: 'EmissiveTexture',
  StylizedRamp: 'RampTexture',
});

/* ------------------------------------------------------------------------- */
/* Style profiles                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Styles whose lit surfaces are shaded by `StylizedToon` instead of the physical model.
 *
 * `SemiStylized` deliberately stays physical: it stylises proportion and palette, not the lighting
 * response, and its material style profile in Op.3B already says `outlineEnabled: false`.
 */
const STYLIZED_STYLE_TYPES = Object.freeze(['Stylized', 'Painterly']);

/**
 * Stylised dark-side tint per style (`ShadowTint`), anchored on the engine's shipped
 * `FVec3{ 0.32f, 0.36f, 0.46f }` (`StandardComponents.h:211`).
 *
 * The realistic styles keep the shipped neutral value - the physical model ignores it, but the
 * parameter still exists so an instance override has a declared target. The stylised styles are
 * cooler and deeper because that IS the look the style asks for, and `Painterly` leans violet
 * instead of blue so a painterly set does not read as the same picture under a different filter.
 */
const STYLE_SHADOW_TINT = Object.freeze({
  Realistic: Object.freeze([0.32, 0.36, 0.46]),
  SemiStylized: Object.freeze([0.32, 0.36, 0.46]),
  Stylized: Object.freeze([0.26, 0.31, 0.5]),
  Painterly: Object.freeze([0.33, 0.27, 0.42]),
});

/** The vertex factories a plain opaque static surface may be permuted for (`DefaultAllStatic`). */
const BASE_STATIC_USAGE_FLAG_TYPES = Object.freeze(['LocalMesh', 'GpuDrivenCluster', 'SurfaceCache']);

/** `AlphaClipValue` for a `Masked` material: the engine's historic cutout threshold (`0.333`). */
const MASKED_ALPHA_CLIP_VALUE = 0.333;

/** `AlphaClipValue` for a material whose blend mode never clips (the field's documented default). */
const NEUTRAL_ALPHA_CLIP_VALUE = 0.5;

/**
 * How each of the 13 semantic surface types becomes a Maho material.
 *
 * `shadingModelType` is the physical model; `stylizedShadingModelType` is what a stylised style
 * replaces it with (`null` = "the style does not restyle this surface", with the reason below).
 * `paramDefaults` holds ONLY the parameters that carry surface character without being multiplied by
 * a map; every other value is either the multiplicative identity or a blend-mode rule.
 */
const SURFACE_PROFILES = Object.freeze({
  Concrete: Object.freeze({
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({}),
  }),
  PaintedMetal: Object.freeze({
    // Painted metal is a dielectric coat over metal: the coat is what the eye reads as "paint".
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({ ClearCoat: 1.0, ClearCoatRoughness: 0.1 }),
  }),
  BareMetal: Object.freeze({
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({}),
  }),
  Wood: Object.freeze({
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({}),
  }),
  Stone: Object.freeze({
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({}),
  }),
  Fabric: Object.freeze({
    // Cloth is a thin sheet seen from both faces, and its look is sheen, not a glossy lobe.
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: true,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({ FuzzAmount: 1.0, FuzzColor: Object.freeze([0.5, 0.5, 0.5]) }),
  }),
  Plastic: Object.freeze({
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({ ClearCoat: 0.5, ClearCoatRoughness: 0.25 }),
  }),
  Terrain: Object.freeze({
    // Terrain is the one family that is also rasterised by the CDLOD vertex factory.
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: Object.freeze([...BASE_STATIC_USAGE_FLAG_TYPES, 'Terrain']),
    paramDefaults: Object.freeze({}),
  }),
  Foliage: Object.freeze({
    // Leaves are cut-out alpha, lit from both sides, with transmitted light through the blade.
    domainType: 'Surface',
    blendModeType: 'Masked',
    bTwoSided: true,
    shadingModelType: 'SubsurfaceFoliage',
    stylizedShadingModelType: 'StylizedToon',
    usageFlagTypes: Object.freeze([...BASE_STATIC_USAGE_FLAG_TYPES, 'Foliage']),
    paramDefaults: Object.freeze({
      FuzzAmount: 0.5,
      FuzzColor: Object.freeze([0.22, 0.36, 0.12]),
      SubsurfaceColor: Object.freeze([0.12, 0.28, 0.08]),
    }),
  }),
  Water: Object.freeze({
    // Stays optical under every style: a toon ramp on a refracting surface would delete the
    // refraction, in-scatter and shoreline fade that make it read as water at all.
    domainType: 'Surface',
    blendModeType: 'Translucent',
    bTwoSided: true,
    shadingModelType: 'WaterOptical',
    stylizedShadingModelType: null,
    usageFlagTypes: Object.freeze([...BASE_STATIC_USAGE_FLAG_TYPES, 'Water']),
    paramDefaults: Object.freeze({ TransmissionColor: Object.freeze([0.8, 0.92, 1.0]) }),
  }),
  Glass: Object.freeze({
    // Stays optical under every style: Fresnel refraction plus interior absorption is the surface.
    domainType: 'Surface',
    blendModeType: 'Translucent',
    bTwoSided: false,
    shadingModelType: 'TranslucentGlass',
    stylizedShadingModelType: null,
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({ TransmissionColor: Object.freeze([1.0, 1.0, 1.0]) }),
  }),
  Emissive: Object.freeze({
    // `Unlit` returns `Surf.Emissive * Opacity` and nothing else: an emissive sign has no lighting
    // response to stylise, so the style never touches it.
    domainType: 'Surface',
    blendModeType: 'Opaque',
    bTwoSided: false,
    shadingModelType: 'Unlit',
    stylizedShadingModelType: null,
    usageFlagTypes: BASE_STATIC_USAGE_FLAG_TYPES,
    paramDefaults: Object.freeze({ Emissive: Object.freeze([1.0, 0.85, 0.6]) }),
  }),
  Decal: Object.freeze({
    // A decal composites into the deferred GBuffer rather than being shaded by its own lighting
    // model, so it keeps `DefaultLit` (the model the surface it lands on is shaded with) under every
    // style. `DeferredDecal` compiles no geometry permutation at all
    // (`MaterialShaderABI.h:404-408`), so `LocalMesh` is the only claim worth making.
    domainType: 'DeferredDecal',
    blendModeType: 'Translucent',
    bTwoSided: false,
    shadingModelType: 'DefaultLit',
    stylizedShadingModelType: null,
    usageFlagTypes: Object.freeze(['LocalMesh']),
    paramDefaults: Object.freeze({}),
  }),
});

/* ------------------------------------------------------------------------- */
/* Import-time contract checks                                                */
/* ------------------------------------------------------------------------- */

/**
 * Fail loudly the moment the engine's enumerations and this module's tables disagree.
 *
 * A missing profile would otherwise surface as one `undefined.blendModeType` deep inside an export,
 * and a missing texture param as an override the engine quietly drops.
 */
function assertEmitterTablesAreComplete() {
  const missingSurfaceTypes = SEMANTIC_SURFACE_TYPES.filter((entry) => SURFACE_PROFILES[entry] === undefined);
  if (missingSurfaceTypes.length > 0) {
    throw new PgpInvariantError(
      `the Maho material emitter has no surface profile for ${missingSurfaceTypes.join(', ')}`,
      { code: 'MATERIAL_EMITTER_TABLE_GAP', details: { missingSurfaceTypes } },
    );
  }
  const profileKeys = [...SEMANTIC_SURFACE_TYPES].sort(compareText);
  const tableKeys = Object.keys(SURFACE_PROFILES).sort(compareText);
  if (profileKeys.join('|') !== tableKeys.join('|')) {
    throw new PgpInvariantError('the Maho material emitter has a surface profile no schema declares', {
      code: 'MATERIAL_EMITTER_TABLE_GAP',
      details: { profileKeys, tableKeys },
    });
  }
  for (const styleType of STYLE_TYPES) {
    if (STYLE_SHADOW_TINT[styleType] === undefined) {
      throw new PgpInvariantError(`the Maho material emitter has no shadow tint for style "${styleType}"`, {
        code: 'MATERIAL_EMITTER_TABLE_GAP',
        details: { styleType },
      });
    }
  }
  const publishedRoleInputTypes = Object.keys(TEXTURE_ROLE_BY_INPUT_TYPE).sort(compareText);
  const emittableInputTypes = Object.keys(MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE).sort(compareText);
  if (publishedRoleInputTypes.join('|') !== emittableInputTypes.join('|')) {
    throw new PgpInvariantError(
      'MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE must cover exactly the texture roles the bake publishes',
      {
        code: 'MATERIAL_EMITTER_TABLE_GAP',
        details: { publishedRoleInputTypes, emittableInputTypes },
      },
    );
  }
}

assertEmitterTablesAreComplete();

/* ------------------------------------------------------------------------- */
/* Input validation                                                           */
/* ------------------------------------------------------------------------- */

const GUID_PATTERN = /^[0-9a-f]{32}$/;
const MASTER_GUID_NAMESPACE = 'MahoMasterMaterial';
const INSTANCE_GUID_NAMESPACE = 'MahoMaterialInstance';

function requireNonEmptyText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PgpSchemaError(`${label} must be a non-empty string`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { label, value },
    });
  }
  return value;
}

function requireEnumValue(value, allowedValues, label) {
  if (typeof value !== 'string' || !allowedValues.includes(value)) {
    throw new PgpSchemaError(`${label} must be one of ${allowedValues.join(' / ')}`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { label, value },
    });
  }
  return value;
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PgpSchemaError(`${label} must be a finite number`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { label, value },
    });
  }
  return Object.is(value, -0) ? 0 : value;
}

function requireGuid(value, label) {
  if (typeof value !== 'string' || !GUID_PATTERN.test(value)) {
    throw new PgpSchemaError(`${label} must be a 32-character lowercase hex guid`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { label, value },
    });
  }
  return value;
}

function requireVector(value, label, { minLength = 2, maxLength = 4 } = {}) {
  if (!Array.isArray(value) || value.length < minLength || value.length > maxLength) {
    throw new PgpSchemaError(`${label} must be an array of ${minLength}..${maxLength} numbers`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { label, value },
    });
  }
  return value.map((component, index) => requireFiniteNumber(component, `${label}[${index}]`));
}

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* ------------------------------------------------------------------------- */

function isStylizedStyleType(styleType) {
  return STYLIZED_STYLE_TYPES.includes(styleType);
}

function isTranslucentBlendModeType(blendModeType) {
  return (
    blendModeType === 'Translucent' ||
    blendModeType === 'Additive' ||
    blendModeType === 'PremultipliedAlpha'
  );
}

function compareOverrideNames(left, right) {
  return compareText(left.Name, right.Name);
}

/**
 * The deterministic 128-bit guid of one document.
 *
 * `FAssetGuid` is two 64-bit halves parsed from 32 hex characters
 * (`MaterialAssetJson.h::ReadGuid`), so the first 32 hex characters of the SHA-256 of the canonical
 * document ARE a 128-bit guid. Hashing the document with `Guid` removed makes identity a property of
 * content: the same descriptor always lands on the same asset, and two descriptors that differ never
 * share one. The namespace keeps a master and an instance with identical bodies apart.
 */
function deriveDocumentGuid(namespaceType, document) {
  const payload = { ...document };
  delete payload.Guid;
  const digest = sha256Hex(canonicalStringify({ assetNamespaceType: namespaceType, document: payload }));
  return digest.slice(0, 32);
}

function buildUsageFlags(usageFlagTypes) {
  let mask = 0;
  for (const flagType of usageFlagTypes) {
    const bit = MAHO_USAGE_FLAG_BITS[flagType];
    if (bit === undefined) {
      throw new PgpInvariantError(`unknown Maho usage flag "${flagType}"`, {
        code: 'MATERIAL_EMITTER_TABLE_GAP',
        details: { flagType },
      });
    }
    mask |= bit;
  }
  return mask >>> 0;
}

/* ------------------------------------------------------------------------- */
/* Semantic surface -> Maho shading                                           */
/* ------------------------------------------------------------------------- */

/**
 * Map one semantic surface type (plus the project style) onto Maho's pipeline state.
 *
 * @param {string} semanticSurfaceType one of `SEMANTIC_SURFACE_TYPES`.
 * @param {string} styleType one of `STYLE_TYPES`.
 * @returns {{ domainType: string, shadingModelType: string, blendModeType: string, bTwoSided: boolean }}
 */
export function mapSemanticSurfaceToMahoShading(semanticSurfaceType, styleType) {
  requireEnumValue(semanticSurfaceType, SEMANTIC_SURFACE_TYPES, 'semanticSurfaceType');
  requireEnumValue(styleType, STYLE_TYPES, 'styleType');
  const profile = SURFACE_PROFILES[semanticSurfaceType];
  const shadingModelType =
    isStylizedStyleType(styleType) && profile.stylizedShadingModelType !== null
      ? profile.stylizedShadingModelType
      : profile.shadingModelType;
  return {
    domainType: profile.domainType,
    shadingModelType,
    blendModeType: profile.blendModeType,
    bTwoSided: profile.bTwoSided,
  };
}

/* ------------------------------------------------------------------------- */
/* Master material parameters                                                 */
/* ------------------------------------------------------------------------- */

function makeScalarParam(name, value, minValue, maxValue, uiGroup) {
  return {
    Name: name,
    Type: 'Float',
    SpaceType: 'Uniform',
    DefaultFloat4: [requireFiniteNumber(value, `${name} default`), 0, 0, 1],
    MinValue: minValue,
    MaxValue: maxValue,
    UiGroup: uiGroup,
  };
}

function makeVectorParam(name, type, components, uiGroup, { minValue = 0, maxValue = 1 } = {}) {
  // `FVec4` is the storage for every numeric parameter, so the components land in `.xyzw` order and
  // an unused tail keeps the documented `(0, 0, 0, 1)` shape (`MaterialAssetJson.h::ReadVec4`).
  const padded = [0, 0, 0, 1];
  for (let index = 0; index < components.length; index += 1) {
    padded[index] = requireFiniteNumber(components[index], `${name} default[${index}]`);
  }
  return {
    Name: name,
    Type: type,
    SpaceType: 'Uniform',
    DefaultFloat4: padded,
    MinValue: minValue,
    MaxValue: maxValue,
    UiGroup: uiGroup,
  };
}

function makeTextureParam(name, uiGroup) {
  // No `DefaultTextureGuid`: an unbound texture parameter keeps the engine's reserved White / flat
  // normal / default-ORM slots (`MaterialTypes.h:328-331`), which is exactly the fallback the default
  // surface documents. The importer does not read a per-parameter default guid either.
  return {
    Name: name,
    Type: 'Texture2D',
    SpaceType: 'Uniform',
    UiGroup: uiGroup,
  };
}

/**
 * Build the complete `Params` schema of one master.
 *
 * All eighteen parameters `MahoBuildDefaultSurface` reads are declared (`MaterialGlslEmitter.cpp:542-562`
 * for the reads, `:372-391` for the well-known-slot defaults), plus the four the style and importer
 * vocabulary addresses (`EmissiveTexture`, `AlphaCutoff`, `UvTiling`, `ShadowTint`). Nothing here is a
 * name the engine cannot resolve.
 */
function buildMasterParams({ profile, shadingModelType, shadowTint, blendModeType, bRampTexture }) {
  const surfaceValue = (name, fallback) => {
    const declared = profile.paramDefaults[name];
    return declared === undefined ? fallback : declared;
  };
  const alphaClipValue =
    blendModeType === 'Masked' ? MASKED_ALPHA_CLIP_VALUE : NEUTRAL_ALPHA_CLIP_VALUE;
  // `MahoEvaluateStylizedToon` takes the dark side from `Surf.SubsurfaceColor`
  // (`MaterialShadersCommon.h:551`), so a stylised master must put the style tint THERE. The built-in
  // surface copies `SubsurfaceColor` straight through, which is what makes the tint work with no
  // author code at all.
  const subsurfaceColor =
    shadingModelType === 'StylizedToon' ? shadowTint : surfaceValue('SubsurfaceColor', [0, 0, 0]);

  const params = [
    // The four MODULATORS: identity, so a bound map is reproduced instead of tinted (`:548-552`).
    makeVectorParam('BaseColor', 'Float4', [1, 1, 1, 1], 'Appearance'),
    makeScalarParam('Metallic', 1, 0, 1, 'Appearance'),
    makeScalarParam('Roughness', 1, 0, 1, 'Appearance'),
    makeScalarParam('AO', 1, 0, 1, 'Appearance'),
    // Sampled by the default surface; IMaterialService caps one master schema at 4 texture
    // parameters (the Desktop track samples four slots). When StylizedRamp is requested on a
    // non-emissive surface, RampTexture takes the 4th slot instead of EmissiveTexture so the
    // master always stays within the 4-texture engine ceiling.
    makeTextureParam('BaseColorTexture', 'Textures'),
    makeTextureParam('NormalTexture', 'Textures'),
    makeTextureParam('OrmTexture', 'Textures'),
    bRampTexture
      ? makeTextureParam('RampTexture', 'Stylized')
      : makeTextureParam('EmissiveTexture', 'Textures'),
    // The remaining default-surface parameters.
    makeScalarParam('Specular', 0.5, 0, 1, 'Appearance'),
    // Emissive is linear HDR (`MaterialShadersCommon.h:644-647`), so its inspector range is not 0..1.
    makeVectorParam('Emissive', 'Float3', surfaceValue('Emissive', [0, 0, 0]), 'Appearance', {
      minValue: 0,
      maxValue: 16,
    }),
    makeScalarParam('Opacity', 1, 0, 1, 'Appearance'),
    makeScalarParam('ClearCoat', surfaceValue('ClearCoat', 0), 0, 1, 'Surface'),
    makeScalarParam('ClearCoatRoughness', surfaceValue('ClearCoatRoughness', 0.1), 0, 1, 'Surface'),
    makeVectorParam('FuzzColor', 'Float3', surfaceValue('FuzzColor', [0, 0, 0]), 'Surface'),
    makeScalarParam('FuzzAmount', surfaceValue('FuzzAmount', 0), 0, 1, 'Surface'),
    makeVectorParam('SubsurfaceColor', 'Float3', subsurfaceColor, 'Surface'),
    makeVectorParam('TransmissionColor', 'Float3', surfaceValue('TransmissionColor', [1, 1, 1]), 'Surface'),
    makeScalarParam('Anisotropy', 0, -1, 1, 'Surface'),
    makeScalarParam('WorldHeight', 0, -1, 1, 'Surface'),
    // Style / importer vocabulary.
    makeScalarParam('AlphaCutoff', alphaClipValue, 0, 1, 'Surface'),
    // `MinValue` / `MaxValue` are INSPECTOR drag clamps, never shader-enforced
    // (`MaterialIR.h:72-73`), so tiling is allowed well past 1 without changing the render.
    makeVectorParam('UvTiling', 'Float2', [1, 1], 'Surface', { minValue: 0.01, maxValue: 16 }),
    makeVectorParam('ShadowTint', 'Float3', shadowTint, 'Stylized'),
  ];
  // `MaterialIR.h:52-57` documents the order as irrelevant because the analyzer sorts by
  // `(SpaceType, Name)`; emitting that order anyway keeps two exports byte-comparable.
  return params.sort(compareOverrideNames);
}

/* ------------------------------------------------------------------------- */
/* Master material emission                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Emit one `.mmat.json` document for a semantic surface archetype.
 *
 * @param {{
 *   materialArchetypeId: string,
 *   semanticSurfaceType: string,
 *   styleType: string,
 *   requiredTextureInputTypes?: string[],
 * }} request
 * @returns {object} a JSON-serialisable document `MaterialAssetJson.h::ReadMaterialAsset` accepts.
 */
export function emitMahoMasterMaterial(request) {
  if (!isPlainObject(request)) {
    throw new PgpSchemaError('emitMahoMasterMaterial requires a request object', {
      code: 'INVALID_EMITTER_INPUT',
    });
  }
  const materialArchetypeId = requireNonEmptyText(request.materialArchetypeId, 'materialArchetypeId');
  const semanticSurfaceType = requireEnumValue(
    request.semanticSurfaceType,
    SEMANTIC_SURFACE_TYPES,
    'semanticSurfaceType',
  );
  const styleType = requireEnumValue(request.styleType, STYLE_TYPES, 'styleType');
  const requiredTextureInputTypes = normalizeRequiredTextureInputTypes(request.requiredTextureInputTypes);

  const profile = SURFACE_PROFILES[semanticSurfaceType];
  const shading = mapSemanticSurfaceToMahoShading(semanticSurfaceType, styleType);
  const shadowTint = STYLE_SHADOW_TINT[styleType];
  const bTranslucent = isTranslucentBlendModeType(shading.blendModeType);
  const alphaClipValue =
    shading.blendModeType === 'Masked' ? MASKED_ALPHA_CLIP_VALUE : NEUTRAL_ALPHA_CLIP_VALUE;

  const document = {
    Name: materialArchetypeId,
    Guid: '',
    Version: MAHO_MATERIAL_ASSET_VERSION,
    Domain: shading.domainType,
    BlendMode: shading.blendModeType,
    ShadingModel: shading.shadingModelType,
    // `0` = none / `1` = back / `2` = front; a two-sided material must not cull either face.
    CullMode: shading.bTwoSided ? 0 : 1,
    bTwoSided: shading.bTwoSided,
    bDepthTest: true,
    // A translucent surface has no depth prepass (`MaterialShaderABI.h:429-433`), so writing depth
    // would punch holes in the opaque geometry behind it.
    bDepthWrite: !bTranslucent,
    AlphaClipValue: alphaClipValue,
    // Same gate: a translucent material is not a shadow caster in this pipeline.
    bCastShadow: !bTranslucent,
    bReceiveShadow: true,
    // RVT terrain blending needs a bake Studio never runs (`TEXTURE_ROLE_BY_INPUT_TYPE` publishes no
    // RVT page), so claiming it would compile a pass no artifact feeds.
    bEnableRvtTerrainBlend: false,
    UsageFlags: buildUsageFlags(profile.usageFlagTypes),
    // Empty on purpose: the engine then compiles `MahoBuildDefaultSurface` (see the file header).
    SurfaceCode: '',
    VertexOffsetCode: '',
    CustomLightingCode: '',
    Params: buildMasterParams({
      profile,
      shadingModelType: shading.shadingModelType,
      shadowTint,
      blendModeType: shading.blendModeType,
      bRampTexture: requiredTextureInputTypes.includes('StylizedRamp'),
    }),
  };
  document.Guid = deriveDocumentGuid(MASTER_GUID_NAMESPACE, document);
  assertNoMachinePath(document, 'Maho master material document');
  return document;
}

function normalizeRequiredTextureInputTypes(value) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new PgpSchemaError('requiredTextureInputTypes must be an array', {
      code: 'INVALID_EMITTER_INPUT',
      details: { value },
    });
  }
  for (const entry of value) {
    requireEnumValue(entry, TEXTURE_INPUT_TYPES, 'requiredTextureInputTypes entry');
  }
  return sortTextureInputTypes(value);
}

/* ------------------------------------------------------------------------- */
/* Studio -> Maho parameter translation                                       */
/* ------------------------------------------------------------------------- */

function readParameterGroup(materialParameters, groupName) {
  const group = materialParameters[groupName];
  if (group === undefined || group === null) {
    return {};
  }
  if (!isPlainObject(group)) {
    throw new PgpSchemaError(`materialParameters.${groupName} must be an object`, {
      code: 'INVALID_EMITTER_INPUT',
      details: { groupName },
    });
  }
  return group;
}

/**
 * Translate a Studio material declaration into Maho override lists.
 *
 * Anything that is not in `STUDIO_SCALAR_PARAMETER_TARGET_NAMES` /
 * `STUDIO_VECTOR_PARAMETER_TARGET_NAMES` is reported as dropped instead of being written: a
 * declaration carries pipeline metadata (`constraintStrengthRank`, `rampBandCount`, ...) that must
 * never become a runtime material override, and an override the parent never declared would be inert
 * anyway. `droppedParameterNames` is what lets an exporter report the difference instead of
 * discovering it as a material that renders wrong.
 *
 * @param {{ scalars?: object, vectors?: object }} materialParameters
 * @param {string} semanticSurfaceType one of `SEMANTIC_SURFACE_TYPES` (drives the emissive tint).
 * @returns {{
 *   scalarOverrides: Array<{ Name: string, Value: number }>,
 *   vectorOverrides: Array<{ Name: string, Value: number[] }>,
 *   droppedParameterNames: string[],
 * }}
 */
export function translateStudioMaterialParameters(materialParameters, semanticSurfaceType) {
  requireEnumValue(semanticSurfaceType, SEMANTIC_SURFACE_TYPES, 'semanticSurfaceType');
  const parameters =
    materialParameters === undefined || materialParameters === null ? {} : materialParameters;
  if (!isPlainObject(parameters)) {
    throw new PgpSchemaError('materialParameters must be an object', {
      code: 'INVALID_EMITTER_INPUT',
      details: { value: parameters },
    });
  }
  const scalars = readParameterGroup(parameters, 'scalars');
  const vectors = readParameterGroup(parameters, 'vectors');
  const scalarOverrides = [];
  const vectorOverrides = [];
  const droppedParameterNames = [];
  let emissiveIntensity = null;

  for (const name of Object.keys(scalars).sort(compareText)) {
    const targetName = STUDIO_SCALAR_PARAMETER_TARGET_NAMES[name];
    if (name === STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME) {
      emissiveIntensity = requireFiniteNumber(scalars[name], `materialParameters.scalars.${name}`);
      continue;
    }
    if (targetName === undefined) {
      // A value nobody is going to emit is not worth validating: only the parameters that reach the
      // engine have to be numbers.
      droppedParameterNames.push(name);
      continue;
    }
    const value = requireFiniteNumber(scalars[name], `materialParameters.scalars.${name}`);
    scalarOverrides.push({ Name: targetName, Value: value });
  }

  for (const name of Object.keys(vectors).sort(compareText)) {
    const targetName = STUDIO_VECTOR_PARAMETER_TARGET_NAMES[name];
    if (targetName === undefined) {
      droppedParameterNames.push(name);
      continue;
    }
    const components = requireVector(vectors[name], `materialParameters.vectors.${name}`, {
      minLength: 3,
      maxLength: 4,
    });
    const alpha = components.length === 4 ? components[3] : 1;
    vectorOverrides.push({ Name: targetName, Value: [components[0], components[1], components[2], alpha] });
  }

  if (emissiveIntensity !== null) {
    // The surface block exposes ONE emissive colour, so the declared intensity scales the master's
    // tint. A surface whose master carries no emissive tint has nothing to scale, and writing zeros
    // would only add a diff line that changes nothing.
    const tint = SURFACE_PROFILES[semanticSurfaceType].paramDefaults.Emissive;
    if (tint !== undefined) {
      vectorOverrides.push({
        Name: 'Emissive',
        Value: [tint[0] * emissiveIntensity, tint[1] * emissiveIntensity, tint[2] * emissiveIntensity, 1],
      });
    } else {
      droppedParameterNames.push(STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME);
    }
  }

  scalarOverrides.sort(compareOverrideNames);
  vectorOverrides.sort(compareOverrideNames);
  return { scalarOverrides, vectorOverrides, droppedParameterNames: droppedParameterNames.sort(compareText) };
}

/* ------------------------------------------------------------------------- */
/* Instance emission                                                          */
/* ------------------------------------------------------------------------- */

const TEXTURE_INPUT_TYPE_BY_ROLE_NAME = new Map(
  Object.keys(TEXTURE_ROLE_BY_INPUT_TYPE).map((inputType) => [
    TEXTURE_ROLE_BY_INPUT_TYPE[inputType],
    inputType,
  ]),
);

/**
 * Slot spellings a caller may plausibly pass that can never bind: the channels the bake consumes while
 * composing another one (`Height`, `CurvatureMask`, `AoMask` and their Studio slot spellings).
 */
const UNBINDABLE_TEXTURE_SLOT_KEYS = new Set([
  ...TEXTURE_INPUT_TYPES.filter((inputType) => !Object.hasOwn(TEXTURE_ROLE_BY_INPUT_TYPE, inputType)),
  ...TEXTURE_SLOT_TYPES.filter((slotType) => !TEXTURE_INPUT_TYPE_BY_ROLE_NAME.has(slotType)),
]);

function resolveTextureInputType(slotKey) {
  if (Object.hasOwn(TEXTURE_ROLE_BY_INPUT_TYPE, slotKey)) {
    return slotKey;
  }
  const byRoleName = TEXTURE_INPUT_TYPE_BY_ROLE_NAME.get(slotKey);
  if (byRoleName !== undefined) {
    return byRoleName;
  }
  if (UNBINDABLE_TEXTURE_SLOT_KEYS.has(slotKey)) {
    throw new PgpSchemaError(
      `texture input "${slotKey}" is consumed inside the bake and publishes no file, so it has no material texture parameter`,
      { code: 'TEXTURE_INPUT_WITHOUT_ROLE', details: { slotKey } },
    );
  }
  throw new PgpSchemaError(`unknown texture slot key "${slotKey}"`, {
    code: 'UNKNOWN_TEXTURE_SLOT_KEY',
    details: {
      slotKey,
      knownKeys: [
        ...Object.keys(TEXTURE_ROLE_BY_INPUT_TYPE),
        ...TEXTURE_INPUT_TYPE_BY_ROLE_NAME.keys(),
      ].sort(compareText),
    },
  });
}

function buildTextureOverrides(textureGuids) {
  if (textureGuids === undefined || textureGuids === null) {
    return [];
  }
  if (!isPlainObject(textureGuids)) {
    throw new PgpSchemaError('textureGuids must be an object keyed by texture slot', {
      code: 'INVALID_EMITTER_INPUT',
      details: { value: textureGuids },
    });
  }
  const overrides = [];
  const claimedParameterNames = new Map();
  for (const slotKey of Object.keys(textureGuids).sort(compareText)) {
    const inputType = resolveTextureInputType(slotKey);
    const parameterName = MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE[inputType];
    const alreadyClaimedBy = claimedParameterNames.get(parameterName);
    if (alreadyClaimedBy !== undefined) {
      throw new PgpSchemaError(
        `texture slots "${alreadyClaimedBy}" and "${slotKey}" name the same parameter "${parameterName}"`,
        { code: 'DUPLICATE_TEXTURE_SLOT', details: { parameterName, slotKeys: [alreadyClaimedBy, slotKey] } },
      );
    }
    claimedParameterNames.set(parameterName, slotKey);
    overrides.push({
      Name: parameterName,
      TextureGuid: requireGuid(textureGuids[slotKey], `textureGuids.${slotKey}`),
    });
  }
  return overrides.sort(compareOverrideNames);
}

/**
 * Emit one `.mmatinst.json` document: values only, no recompile.
 *
 * `styleType` is validated but changes nothing in the document: the style is a property of the PARENT
 * (it is what selected `StylizedToon` and the shadow tint), and an instance that re-stated it as an
 * override would be restating what it already inherits. It stays a required argument so a caller that
 * wires an instance to the wrong styled material set fails at the call, not three frames later.
 *
 * `masterMaterialId` is not a document field either - `ReadInstanceAsset` resolves the parent by
 * `ParentGuid` alone - so it is carried as the caller's statement of intent: the emitter refuses an
 * instance whose id equals its master's, which is the collision that would otherwise produce a file
 * pointing at itself and an engine that registers one asset twice.
 *
 * @param {{
 *   materialInstanceId: string,
 *   masterMaterialGuid: string,
 *   masterMaterialId: string,
 *   semanticSurfaceType: string,
 *   styleType: string,
 *   materialParameters?: { scalars?: object, vectors?: object },
 *   textureGuids?: Record<string, string>,
 * }} request
 * @returns {object} a JSON-serialisable document `MaterialAssetJson.h::ReadInstanceAsset` accepts.
 */
export function emitMahoMaterialInstance(request) {
  if (!isPlainObject(request)) {
    throw new PgpSchemaError('emitMahoMaterialInstance requires a request object', {
      code: 'INVALID_EMITTER_INPUT',
    });
  }
  const materialInstanceId = requireNonEmptyText(request.materialInstanceId, 'materialInstanceId');
  const masterMaterialId = requireNonEmptyText(request.masterMaterialId, 'masterMaterialId');
  const masterMaterialGuid = requireGuid(request.masterMaterialGuid, 'masterMaterialGuid');
  const semanticSurfaceType = requireEnumValue(
    request.semanticSurfaceType,
    SEMANTIC_SURFACE_TYPES,
    'semanticSurfaceType',
  );
  requireEnumValue(request.styleType, STYLE_TYPES, 'styleType');
  if (materialInstanceId === masterMaterialId) {
    throw new PgpSchemaError('a material instance cannot carry its master\'s identity', {
      code: 'INSTANCE_MASTER_ID_COLLISION',
      details: { materialInstanceId, masterMaterialId },
    });
  }

  const textureOverrides = buildTextureOverrides(request.textureGuids);
  const { scalarOverrides, vectorOverrides } = translateStudioMaterialParameters(
    request.materialParameters,
    semanticSurfaceType,
  );

  // THE ORM IDENTITY RULE. With an ORM map bound, `Metallic` and `Roughness` are MODULATORS of
  // `OrmTexture.b` / `OrmTexture.g` (`MaterialGlslEmitter.cpp:549-550`). The ORM map is what carries
  // the artist's roughness and metallic variation, so an undeclared scalar must be 1.0 or the map is
  // crushed: a metallic surface multiplied by the master's physical default would read as painted.
  // `AO` needs no such override - its master default is already 1.0.
  const ormTextureParameterName = MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE.Orm;
  const bOrmBound = textureOverrides.some((override) => override.Name === ormTextureParameterName);
  if (bOrmBound) {
    for (const targetName of ['Metallic', 'Roughness']) {
      if (!scalarOverrides.some((override) => override.Name === targetName)) {
        scalarOverrides.push({ Name: targetName, Value: 1.0 });
      }
    }
    scalarOverrides.sort(compareOverrideNames);
  }

  const document = {
    Name: materialInstanceId,
    Guid: '',
    ParentGuid: masterMaterialGuid,
    ScalarOverrides: scalarOverrides,
    VectorOverrides: vectorOverrides,
    IntOverrides: [],
    BoolOverrides: [],
    TextureOverrides: textureOverrides,
    StaticSwitchOverrides: [],
    CustomData: [],
  };
  document.Guid = deriveDocumentGuid(INSTANCE_GUID_NAMESPACE, document);
  assertNoMachinePath(document, 'Maho material instance document');
  return document;
}
