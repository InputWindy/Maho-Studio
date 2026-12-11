/**
 * Maho material emitter - the `.mmat` / `.mmatinst` contract under test.
 *
 * The claim this file holds the emitter to is not "the JSON looks nice": it is that
 * `MaterialAssetJson.h::ReadMaterialAsset` / `::ReadInstanceAsset` would read back EXACTLY what the
 * DCC pipeline meant.
 *
 *   - the key spellings below are transcribed from the importer, so a document that grows a key the
 *     reader ignores fails here rather than rendering wrong in the engine;
 *   - every one of the 13 semantic surface types is exercised against all four styles, because the
 *     surface table is the one place a new engine enum can silently leave a hole;
 *   - the ORM identity rule and the "no pipeline metadata in a runtime override" rule are asserted as
 *     numbers, not as prose;
 *   - and the master/instance pair is checked CROSS-document: an override whose name the parent never
 *     declared is inert in the engine, so it must not exist.
 *
 * Nothing here is a mock: both emitters are called for real and their documents are compared.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { containsMachinePath } from '../src/core/canonical.mjs';
import {
  SEMANTIC_SURFACE_TYPES,
  STYLE_TYPES,
  TEXTURE_INPUT_TYPES,
  TEXTURE_ROLE_BY_INPUT_TYPE,
} from '../src/core/ir_schemas.mjs';
import {
  MAHO_BLEND_MODE_TYPES,
  MAHO_DOMAIN_TYPES,
  MAHO_MATERIAL_ASSET_KEYS,
  MAHO_MATERIAL_ASSET_VERSION,
  MAHO_MATERIAL_INSTANCE_KEYS,
  MAHO_MATERIAL_PARAM_KEYS,
  MAHO_PARAM_SPACE_TYPES,
  MAHO_PARAM_TYPE_TYPES,
  MAHO_SHADING_MODEL_TYPES,
  MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE,
  MAHO_USAGE_FLAG_BITS,
  STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME,
  STUDIO_SCALAR_PARAMETER_TARGET_NAMES,
  STUDIO_VECTOR_PARAMETER_TARGET_NAMES,
  emitMahoMasterMaterial,
  emitMahoMaterialInstance,
  mapSemanticSurfaceToMahoShading,
  translateStudioMaterialParameters,
} from '../src/backends/maho_material_emitter.mjs';

/** A well-formed 32-hex texture guid, used everywhere a bound texture is needed. */
const TEXTURE_GUID = '0123456789abcdef0123456789abcdef';
const OTHER_TEXTURE_GUID = 'fedcba9876543210fedcba9876543210';

/** Styles whose lit surfaces the emitter must restyle to `StylizedToon`. */
const STYLIZED_STYLE_TYPES = ['Stylized', 'Painterly'];

/** The physical shading model each surface means when no style restyles it. */
const PHYSICAL_SHADING_MODEL_BY_SURFACE = Object.freeze({
  Concrete: 'DefaultLit',
  PaintedMetal: 'DefaultLit',
  BareMetal: 'DefaultLit',
  Wood: 'DefaultLit',
  Stone: 'DefaultLit',
  Fabric: 'DefaultLit',
  Plastic: 'DefaultLit',
  Terrain: 'DefaultLit',
  Foliage: 'SubsurfaceFoliage',
  Water: 'WaterOptical',
  Glass: 'TranslucentGlass',
  Emissive: 'Unlit',
  Decal: 'DefaultLit',
});

/** Surfaces with a diffuse lobe the `StylizedToon` branch can legitimately shade. */
const RESTYLED_SURFACE_TYPES = [
  'Concrete',
  'PaintedMetal',
  'BareMetal',
  'Wood',
  'Stone',
  'Fabric',
  'Plastic',
  'Terrain',
  'Foliage',
];

/** The four MODULATORS `MahoBuildDefaultSurface` multiplies by a mapped texture. */
const MODULATOR_PARAMETER_NAMES = ['BaseColor', 'Metallic', 'Roughness', 'AO'];

/** The twenty-two parameters every master declares. */
const BASE_PARAMETER_NAMES = [
  'AO',
  'AlphaCutoff',
  'Anisotropy',
  'BaseColor',
  'BaseColorTexture',
  'ClearCoat',
  'ClearCoatRoughness',
  'Emissive',
  'EmissiveTexture',
  'FuzzAmount',
  'FuzzColor',
  'Metallic',
  'NormalTexture',
  'Opacity',
  'OrmTexture',
  'Roughness',
  'ShadowTint',
  'Specular',
  'SubsurfaceColor',
  'TransmissionColor',
  'UvTiling',
  'WorldHeight',
];

function archetypeIdFor(surfaceType, styleType) {
  return `mmat_${surfaceType.toLowerCase()}_${styleType.toLowerCase()}`;
}

function buildMaster(surfaceType, styleType = 'Realistic', requiredTextureInputTypes = []) {
  return emitMahoMasterMaterial({
    materialArchetypeId: archetypeIdFor(surfaceType, styleType),
    semanticSurfaceType: surfaceType,
    styleType,
    requiredTextureInputTypes,
  });
}

/**
 * Build a master + instance pair. `request` seeds the master (surface / style / texture inputs);
 * every other key goes to the instance, which is how the real exporter wires the two together.
 */
function buildInstance(overrides = {}) {
  const { request = {}, ...instanceRequest } = overrides;
  const master = emitMahoMasterMaterial({
    materialArchetypeId: 'mmat_concrete_realistic',
    semanticSurfaceType: 'Concrete',
    styleType: 'Realistic',
    ...request,
  });
  return {
    master,
    instance: emitMahoMaterialInstance({
      materialInstanceId: 'mi_0123456789abcdef',
      masterMaterialGuid: master.Guid,
      masterMaterialId: master.Name,
      semanticSurfaceType: 'Concrete',
      styleType: 'Realistic',
      ...instanceRequest,
    }),
  };
}

function parameterByName(document, name) {
  const found = document.Params.find((param) => param.Name === name);
  assert.ok(found, `the document declares no "${name}" parameter`);
  return found;
}

function overrideNames(instanceDocument) {
  return [
    ...instanceDocument.ScalarOverrides.map((entry) => entry.Name),
    ...instanceDocument.VectorOverrides.map((entry) => entry.Name),
    ...instanceDocument.IntOverrides.map((entry) => entry.Name),
    ...instanceDocument.BoolOverrides.map((entry) => entry.Name),
    ...instanceDocument.TextureOverrides.map((entry) => entry.Name),
    ...instanceDocument.StaticSwitchOverrides.map((entry) => entry.Name),
  ];
}

function collectKeys(value, keys = []) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectKeys(entry, keys);
    }
    return keys;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      keys.push(key);
      collectKeys(value[key], keys);
    }
  }
  return keys;
}

/** An Op.3B declaration: two runtime parameters plus the V-Cycle's own descriptors. */
function studioDeclaration() {
  return {
    scalars: {
      roughnessFactor: 0.62,
      metallicFactor: 0.45,
      constraintStrengthRank: 3,
      rampBandCount: 3,
    },
    vectors: { baseColorTint: [0.82, 0.8, 0.76, 1] },
  };
}

/* ------------------------------------------------------------------------- */
/* Surface -> shading mapping                                                 */
/* ------------------------------------------------------------------------- */

describe('semantic surface to Maho shading', () => {
  test('answers all four pipeline fields for all 13 surface types', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      for (const styleType of STYLE_TYPES) {
        const shading = mapSemanticSurfaceToMahoShading(surfaceType, styleType);
        assert.deepEqual(Object.keys(shading).sort(), [
          'bTwoSided',
          'blendModeType',
          'domainType',
          'shadingModelType',
        ]);
        assert.ok(MAHO_DOMAIN_TYPES.includes(shading.domainType), `${surfaceType}: ${shading.domainType}`);
        assert.ok(MAHO_BLEND_MODE_TYPES.includes(shading.blendModeType), `${surfaceType}: ${shading.blendModeType}`);
        assert.ok(
          MAHO_SHADING_MODEL_TYPES.includes(shading.shadingModelType),
          `${surfaceType}: ${shading.shadingModelType}`,
        );
        assert.equal(typeof shading.bTwoSided, 'boolean');
      }
    }
  });

  test('realistic style uses the physical model each surface describes', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const shading = mapSemanticSurfaceToMahoShading(surfaceType, 'Realistic');
      assert.equal(shading.shadingModelType, PHYSICAL_SHADING_MODEL_BY_SURFACE[surfaceType], surfaceType);
    }
  });

  test('semi-stylized keeps the physical model: it stylises palette, not the lighting response', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const semiStylized = mapSemanticSurfaceToMahoShading(surfaceType, 'SemiStylized');
      const realistic = mapSemanticSurfaceToMahoShading(surfaceType, 'Realistic');
      assert.deepEqual(semiStylized, realistic, surfaceType);
    }
  });

  test('stylized and painterly restyle every lit surface and only those', () => {
    for (const styleType of STYLIZED_STYLE_TYPES) {
      for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
        const shading = mapSemanticSurfaceToMahoShading(surfaceType, styleType);
        if (RESTYLED_SURFACE_TYPES.includes(surfaceType)) {
          assert.equal(shading.shadingModelType, 'StylizedToon', `${surfaceType} under ${styleType}`);
        } else {
          assert.equal(
            shading.shadingModelType,
            PHYSICAL_SHADING_MODEL_BY_SURFACE[surfaceType],
            `${surfaceType} must keep its optical model under ${styleType}`,
          );
        }
      }
    }
  });

  test('restyling never changes the blend mode or the domain', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const realistic = mapSemanticSurfaceToMahoShading(surfaceType, 'Realistic');
      for (const styleType of STYLIZED_STYLE_TYPES) {
        const stylized = mapSemanticSurfaceToMahoShading(surfaceType, styleType);
        assert.equal(stylized.blendModeType, realistic.blendModeType, surfaceType);
        assert.equal(stylized.domainType, realistic.domainType, surfaceType);
        assert.equal(stylized.bTwoSided, realistic.bTwoSided, surfaceType);
      }
    }
  });

  test('blend mode and two-sidedness follow the surface, not the style', () => {
    const expected = {
      Concrete: ['Opaque', false],
      PaintedMetal: ['Opaque', false],
      BareMetal: ['Opaque', false],
      Wood: ['Opaque', false],
      Stone: ['Opaque', false],
      Fabric: ['Opaque', true],
      Plastic: ['Opaque', false],
      Terrain: ['Opaque', false],
      Foliage: ['Masked', true],
      Water: ['Translucent', true],
      Glass: ['Translucent', false],
      Emissive: ['Opaque', false],
      Decal: ['Translucent', false],
    };
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const shading = mapSemanticSurfaceToMahoShading(surfaceType, 'Realistic');
      assert.equal(shading.blendModeType, expected[surfaceType][0], surfaceType);
      assert.equal(shading.bTwoSided, expected[surfaceType][1], surfaceType);
    }
  });

  test('decal is the only surface that leaves the Surface domain', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const shading = mapSemanticSurfaceToMahoShading(surfaceType, 'Realistic');
      assert.equal(shading.domainType, surfaceType === 'Decal' ? 'DeferredDecal' : 'Surface', surfaceType);
    }
  });

  test('rejects an unknown surface type or style type instead of guessing', () => {
    assert.throws(() => mapSemanticSurfaceToMahoShading('Marble', 'Realistic'), /semanticSurfaceType/);
    assert.throws(() => mapSemanticSurfaceToMahoShading('Concrete', 'Cartoon'), /styleType/);
    assert.throws(() => mapSemanticSurfaceToMahoShading(undefined, 'Realistic'), /semanticSurfaceType/);
  });
});

/* ------------------------------------------------------------------------- */
/* Master material document                                                   */
/* ------------------------------------------------------------------------- */

describe('master material document', () => {
  test('emits exactly the top-level keys MaterialAssetJson.h reads, in that order', () => {
    const document = buildMaster('Concrete');
    assert.deepEqual(Object.keys(document), [...MAHO_MATERIAL_ASSET_KEYS]);
    for (const key of MAHO_MATERIAL_ASSET_KEYS) {
      assert.ok(Object.hasOwn(document, key), `missing "${key}"`);
    }
  });

  test('declares the complete 22-parameter default-surface schema', () => {
    const document = buildMaster('Concrete');
    assert.deepEqual(
      document.Params.map((param) => param.Name),
      [...BASE_PARAMETER_NAMES],
    );
  });

  test('swaps the 4th texture slot to RampTexture when the declaration bakes a stylized ramp (4-texture engine cap)', () => {
    const plain = buildMaster('Concrete', 'Realistic', ['Albedo', 'Normal', 'Orm']);
    assert.equal(plain.Params.some((param) => param.Name === 'RampTexture'), false);
    assert.equal(plain.Params.some((param) => param.Name === 'EmissiveTexture'), true);
    const stylized = buildMaster('Plastic', 'Stylized', ['Albedo', 'Normal', 'Orm', 'StylizedRamp']);
    const ramp = parameterByName(stylized, 'RampTexture');
    assert.equal(ramp.Type, 'Texture2D');
    assert.equal(ramp.SpaceType, 'Uniform');
    assert.equal(stylized.Params.some((param) => param.Name === 'EmissiveTexture'), false);
    // IMaterialService enforces a hard 4-texture-per-master ceiling.
    const texCount = stylized.Params.filter((param) => param.Type === 'Texture2D').length;
    assert.equal(texCount, 4);
    assert.equal(stylized.Params.length, BASE_PARAMETER_NAMES.length);
  });

  test('declares the four base texture roles on every master, so any instance override can land', () => {
    // `RampTexture` is the one published role that is stylized-only; it is covered by the next test.
    const baseInputTypes = Object.keys(TEXTURE_ROLE_BY_INPUT_TYPE).filter((entry) => entry !== 'StylizedRamp');
    assert.deepEqual(baseInputTypes.sort(), ['Albedo', 'Emissive', 'Normal', 'Orm']);
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType);
      for (const inputType of baseInputTypes) {
        const parameterName = MAHO_TEXTURE_PARAMETER_NAME_BY_INPUT_TYPE[inputType];
        assert.ok(
          document.Params.some((param) => param.Name === parameterName && param.Type === 'Texture2D'),
          `${surfaceType}: texture role "${inputType}" has no declared parameter "${parameterName}"`,
        );
      }
    }
  });

  test('uses the multiplicative identity for every parameter the surface builder multiplies', () => {
    // `MahoBuildDefaultSurface` multiplies these by the Albedo / ORM maps, so any other default would
    // silently tint or crush the artist's texture.
    assert.deepEqual(MODULATOR_PARAMETER_NAMES, ['BaseColor', 'Metallic', 'Roughness', 'AO']);
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType);
      assert.deepEqual(parameterByName(document, 'BaseColor').DefaultFloat4, [1, 1, 1, 1], surfaceType);
      for (const parameterName of MODULATOR_PARAMETER_NAMES.filter((entry) => entry !== 'BaseColor')) {
        assert.equal(parameterByName(document, parameterName).DefaultFloat4[0], 1, `${surfaceType}: ${parameterName}`);
      }
    }
  });

  test('every parameter entry is a well-formed schema record', () => {
    const allowedKeys = new Set(MAHO_MATERIAL_PARAM_KEYS);
    const allowedOptionalKeys = new Set(['DefaultInt', 'DefaultBool', 'bDeprecated']);
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType, 'Stylized', ['Albedo', 'StylizedRamp']);
      const seen = new Set();
      for (const param of document.Params) {
        for (const key of Object.keys(param)) {
          assert.ok(allowedKeys.has(key), `parameter "${param.Name}" carries unknown key "${key}"`);
        }
        assert.equal(typeof param.Name, 'string');
        assert.ok(param.Name.length > 0);
        assert.ok(MAHO_PARAM_TYPE_TYPES.includes(param.Type), `${param.Name}: ${param.Type}`);
        assert.ok(MAHO_PARAM_SPACE_TYPES.includes(param.SpaceType), `${param.Name}: ${param.SpaceType}`);
        assert.equal(seen.has(param.Name), false, `duplicate parameter "${param.Name}"`);
        seen.add(param.Name);
        if (param.Type === 'Texture2D') {
          assert.equal(Object.hasOwn(param, 'DefaultFloat4'), false);
          continue;
        }
        assert.equal(param.DefaultFloat4.length, 4, `${param.Name} default is not an FVec4`);
        for (const component of param.DefaultFloat4) {
          assert.ok(Number.isFinite(component), `${param.Name} has a non-finite default`);
        }
        assert.ok(Number.isFinite(param.MinValue) && Number.isFinite(param.MaxValue));
        assert.ok(param.MinValue <= param.MaxValue, `${param.Name} has an inverted range`);
        for (const optionalKey of allowedOptionalKeys) {
          assert.equal(Object.hasOwn(param, optionalKey), false, `${param.Name} invents "${optionalKey}"`);
        }
      }
    }
  });

  test('spells the parameter space "SpaceType", which is what the reader calls GetString on', () => {
    // The importer reads `Node.GetString("SpaceType", ...)`; a document spelled "Space" would register
    // every parameter as Uniform and silently lose every static switch.
    const document = buildMaster('Concrete');
    for (const param of document.Params) {
      assert.ok(Object.hasOwn(param, 'SpaceType'));
      assert.equal(Object.hasOwn(param, 'Space'), false);
    }
  });

  test('spells every enum value the way the importer parses it', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      for (const styleType of STYLE_TYPES) {
        const document = buildMaster(surfaceType, styleType);
        assert.ok(MAHO_DOMAIN_TYPES.includes(document.Domain));
        assert.ok(MAHO_BLEND_MODE_TYPES.includes(document.BlendMode));
        assert.ok(MAHO_SHADING_MODEL_TYPES.includes(document.ShadingModel));
        assert.equal(document.Version, MAHO_MATERIAL_ASSET_VERSION);
      }
    }
  });

  test('leaves every author code block empty so the engine builds the default surface', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType);
      assert.equal(document.SurfaceCode, '');
      assert.equal(document.VertexOffsetCode, '');
      assert.equal(document.CustomLightingCode, '');
    }
  });

  test('clips masked foliage at the codified cutout threshold and still writes depth', () => {
    const foliage = buildMaster('Foliage');
    assert.equal(foliage.BlendMode, 'Masked');
    assert.equal(foliage.AlphaClipValue, 0.333);
    assert.equal(parameterByName(foliage, 'AlphaCutoff').DefaultFloat4[0], 0.333);
    assert.equal(foliage.bDepthWrite, true);
    assert.equal(foliage.bCastShadow, true);
    assert.equal(foliage.bDepthTest, true);
    assert.equal(foliage.bReceiveShadow, true);
  });

  test('never clips a surface whose blend mode cannot mask', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      if (surfaceType === 'Foliage') {
        continue;
      }
      const document = buildMaster(surfaceType);
      assert.equal(document.AlphaClipValue, 0.5, surfaceType);
      assert.equal(parameterByName(document, 'AlphaCutoff').DefaultFloat4[0], 0.5, surfaceType);
    }
  });

  test('gives translucent surfaces no depth write and no shadow-caster claim', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType);
      const translucent = document.BlendMode === 'Translucent';
      assert.equal(document.bDepthWrite, !translucent, surfaceType);
      assert.equal(document.bCastShadow, !translucent, surfaceType);
      assert.equal(document.bDepthTest, true, surfaceType);
    }
  });

  test('culls one face unless the surface is genuinely two-sided', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType);
      assert.equal(document.CullMode, document.bTwoSided ? 0 : 1, surfaceType);
    }
  });

  test('grants the usage flag each geometry family needs and no more', () => {
    const concrete = buildMaster('Concrete');
    assert.equal(concrete.UsageFlags, MAHO_USAGE_FLAG_BITS.DefaultAllStatic);

    const terrain = buildMaster('Terrain');
    assert.equal(terrain.UsageFlags & MAHO_USAGE_FLAG_BITS.Terrain, MAHO_USAGE_FLAG_BITS.Terrain);

    const foliage = buildMaster('Foliage');
    assert.equal(foliage.UsageFlags & MAHO_USAGE_FLAG_BITS.Foliage, MAHO_USAGE_FLAG_BITS.Foliage);
    assert.equal(foliage.UsageFlags & MAHO_USAGE_FLAG_BITS.Terrain, 0);

    const water = buildMaster('Water');
    assert.equal(water.UsageFlags & MAHO_USAGE_FLAG_BITS.Water, MAHO_USAGE_FLAG_BITS.Water);

    // A decal compiles no geometry permutation at all (`MaterialShaderABI.h:404-408`).
    assert.equal(buildMaster('Decal').UsageFlags, MAHO_USAGE_FLAG_BITS.LocalMesh);
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      assert.equal(buildMaster(surfaceType).UsageFlags & MAHO_USAGE_FLAG_BITS.RvtBake, 0, surfaceType);
    }
  });

  test('never claims RVT terrain blending Studio cannot bake', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      assert.equal(buildMaster(surfaceType).bEnableRvtTerrainBlend, false, surfaceType);
    }
  });

  test('the stylized styles reach the document, not just the shading model', () => {
    const realistic = buildMaster('Concrete', 'Realistic');
    const stylized = buildMaster('Concrete', 'Stylized');
    assert.equal(stylized.ShadingModel, 'StylizedToon');
    assert.notDeepEqual(parameterByName(stylized, 'ShadowTint'), parameterByName(realistic, 'ShadowTint'));
    // The toon branch takes its dark side from `SubsurfaceColor`, so the style tint must land there.
    assert.deepEqual(
      parameterByName(stylized, 'SubsurfaceColor').DefaultFloat4,
      parameterByName(stylized, 'ShadowTint').DefaultFloat4,
    );
  });

  test('keeps a foliage master leaf-coloured when the style is physical', () => {
    const realistic = buildMaster('Foliage', 'Realistic');
    assert.deepEqual(parameterByName(realistic, 'SubsurfaceColor').DefaultFloat4, [0.12, 0.28, 0.08, 1]);
    const stylized = buildMaster('Foliage', 'Stylized');
    assert.deepEqual(
      parameterByName(stylized, 'SubsurfaceColor').DefaultFloat4,
      parameterByName(stylized, 'ShadowTint').DefaultFloat4,
    );
  });

  test('is deterministic: the same descriptor yields a byte-identical document', () => {
    const first = buildMaster('Stone', 'Painterly', ['Albedo', 'Normal', 'Orm', 'StylizedRamp']);
    const second = buildMaster('Stone', 'Painterly', ['StylizedRamp', 'Orm', 'Normal', 'Albedo']);
    assert.deepEqual(first, second);
    assert.equal(first.Guid, second.Guid);
  });

  test('derives a 32-hex guid from the document content', () => {
    const guids = new Set();
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      for (const styleType of STYLE_TYPES) {
        const document = buildMaster(surfaceType, styleType);
        assert.match(document.Guid, /^[0-9a-f]{32}$/, `${surfaceType}/${styleType}`);
        assert.match(document.Guid, /[1-9a-f]/);
        guids.add(document.Guid);
      }
    }
    assert.equal(guids.size, SEMANTIC_SURFACE_TYPES.length * STYLE_TYPES.length);
  });

  test('changing the descriptor changes the guid; changing only what the schema ignores does not', () => {
    const concrete = buildMaster('Concrete');
    const concreteAgain = buildMaster('Concrete');
    assert.equal(concrete.Guid, concreteAgain.Guid);
    assert.notEqual(concrete.Guid, buildMaster('Concrete', 'Stylized').Guid);
    assert.notEqual(concrete.Guid, buildMaster('Stone').Guid);
    assert.notEqual(concrete.Guid, buildMaster('Concrete', 'Realistic', ['StylizedRamp']).Guid);
    // A declared Albedo/Normal/Orm input changes no schema entry, so it must not fork the identity:
    // one archetype stays one asset no matter which part of the bake happened to be requested.
    assert.equal(concrete.Guid, buildMaster('Concrete', 'Realistic', ['Albedo', 'Normal', 'Orm']).Guid);
  });

  test('is JSON serialisable and carries no machine path', () => {
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType, 'Stylized', ['Albedo', 'StylizedRamp']);
      const text = JSON.stringify(document);
      assert.deepEqual(JSON.parse(text), document);
      assert.equal(containsMachinePath(text), false, surfaceType);
    }
  });

  test('uses no classification suffix banned by the repository conventions', () => {
    // The banned suffix is spelled from code points so that this very file never carries the token it
    // forbids: a repository-wide scan must find zero occurrences of it, tests included.
    const bannedSuffix = String.fromCharCode(107, 105, 110, 100);
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      const document = buildMaster(surfaceType, 'Stylized', ['Albedo', 'StylizedRamp']);
      for (const key of collectKeys(document)) {
        assert.equal(
          key.toLowerCase().includes(bannedSuffix),
          false,
          `${surfaceType} carries the banned suffix in "${key}"`,
        );
      }
    }
  });

  test('rejects an unknown surface, style, or empty archetype id instead of guessing', () => {
    assert.throws(
      () => emitMahoMasterMaterial({ materialArchetypeId: 'a', semanticSurfaceType: 'Marble', styleType: 'Realistic' }),
      /semanticSurfaceType/,
    );
    assert.throws(
      () => emitMahoMasterMaterial({ materialArchetypeId: 'a', semanticSurfaceType: 'Concrete', styleType: 'Cartoon' }),
      /styleType/,
    );
    assert.throws(
      () => emitMahoMasterMaterial({ materialArchetypeId: '  ', semanticSurfaceType: 'Concrete', styleType: 'Realistic' }),
      /materialArchetypeId/,
    );
    assert.throws(
      () =>
        emitMahoMasterMaterial({
          materialArchetypeId: 'a',
          semanticSurfaceType: 'Concrete',
          styleType: 'Realistic',
          requiredTextureInputTypes: ['Marble'],
        }),
      /requiredTextureInputTypes/,
    );
    assert.throws(() => emitMahoMasterMaterial(null), /request object/);
  });
});

/* ------------------------------------------------------------------------- */
/* Studio -> Maho parameter translation                                       */
/* ------------------------------------------------------------------------- */

describe('studio parameter translation', () => {
  test('maps the declaration vocabulary onto Maho parameter names', () => {
    const translated = translateStudioMaterialParameters(studioDeclaration(), 'PaintedMetal');
    assert.deepEqual(translated.scalarOverrides, [
      { Name: 'Metallic', Value: 0.45 },
      { Name: 'Roughness', Value: 0.62 },
    ]);
    assert.deepEqual(translated.vectorOverrides, [
      { Name: 'BaseColor', Value: [0.82, 0.8, 0.76, 1] },
    ]);
    assert.deepEqual(Object.keys(STUDIO_SCALAR_PARAMETER_TARGET_NAMES).sort(), [
      'metallicFactor',
      'roughnessFactor',
    ]);
    assert.deepEqual(Object.keys(STUDIO_VECTOR_PARAMETER_TARGET_NAMES), ['baseColorTint']);
  });

  test('reports every pipeline descriptor it refused to turn into an override', () => {
    const translated = translateStudioMaterialParameters(studioDeclaration(), 'Concrete');
    assert.deepEqual(translated.droppedParameterNames, ['constraintStrengthRank', 'rampBandCount']);
  });

  test('drops an unknown material-looking name rather than leaking it', () => {
    const translated = translateStudioMaterialParameters(
      { scalars: { mysteryFactor: 0.3 }, vectors: { uvLayoutType: [1, 1, 1, 1] } },
      'Concrete',
    );
    assert.deepEqual(translated.scalarOverrides, []);
    assert.deepEqual(translated.vectorOverrides, []);
    assert.deepEqual(translated.droppedParameterNames, ['mysteryFactor', 'uvLayoutType']);
  });

  test('scales the master emissive tint instead of inventing an intensity parameter', () => {
    const translated = translateStudioMaterialParameters(
      { scalars: { [STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME]: 2.5 } },
      'Emissive',
    );
    assert.deepEqual(translated.vectorOverrides, [
      { Name: 'Emissive', Value: [2.5, 2.125, 1.5, 1] },
    ]);
    assert.deepEqual(translated.droppedParameterNames, []);
    assert.equal(translated.scalarOverrides.length, 0);
  });

  test('has nothing to scale on a surface whose master carries no emissive tint', () => {
    const translated = translateStudioMaterialParameters(
      { scalars: { [STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME]: 2.5 } },
      'Concrete',
    );
    assert.deepEqual(translated.vectorOverrides, []);
    assert.deepEqual(translated.droppedParameterNames, [STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME]);
  });

  test('rejects a non-finite scalar or a mangled vector instead of emitting it', () => {
    assert.throws(
      () => translateStudioMaterialParameters({ scalars: { roughnessFactor: Number.NaN } }, 'Concrete'),
      /finite number/,
    );
    assert.throws(
      () => translateStudioMaterialParameters({ scalars: { roughnessFactor: '0.5' } }, 'Concrete'),
      /finite number/,
    );
    assert.throws(
      () => translateStudioMaterialParameters({ vectors: { baseColorTint: [1, 1] } }, 'Concrete'),
      /array of 3\.\.4 numbers/,
    );
    assert.throws(() => translateStudioMaterialParameters({ scalars: [] }, 'Concrete'), /must be an object/);
  });

  test('treats an absent declaration as "no overrides"', () => {
    for (const empty of [undefined, null, {}]) {
      const translated = translateStudioMaterialParameters(empty, 'Concrete');
      assert.deepEqual(translated, { scalarOverrides: [], vectorOverrides: [], droppedParameterNames: [] });
    }
  });
});

/* ------------------------------------------------------------------------- */
/* Instance document                                                          */
/* ------------------------------------------------------------------------- */

describe('material instance document', () => {
  test('emits exactly the top-level keys MaterialAssetJson.h reads, in that order', () => {
    const { instance } = buildInstance();
    assert.deepEqual(Object.keys(instance), [...MAHO_MATERIAL_INSTANCE_KEYS]);
  });

  test('points at its master by guid and stays inside the value-only contract', () => {
    const { master, instance } = buildInstance();
    assert.equal(instance.Name, 'mi_0123456789abcdef');
    assert.equal(instance.ParentGuid, master.Guid);
    assert.match(instance.Guid, /^[0-9a-f]{32}$/);
    assert.notEqual(instance.Guid, master.Guid);
    assert.deepEqual(instance.IntOverrides, []);
    assert.deepEqual(instance.BoolOverrides, []);
    assert.deepEqual(instance.StaticSwitchOverrides, []);
    assert.deepEqual(instance.CustomData, []);
  });

  test('does not restate the style its parent already owns', () => {
    // The parent selected `StylizedToon` and the shadow tint; an instance that repeated them as
    // overrides would be restating what it inherits, so the style is validated and then dropped.
    const request = {
      materialInstanceId: 'mi_a',
      masterMaterialGuid: TEXTURE_GUID,
      masterMaterialId: 'mmat_concrete',
      semanticSurfaceType: 'Concrete',
    };
    assert.deepEqual(
      emitMahoMaterialInstance({ ...request, styleType: 'Realistic' }),
      emitMahoMaterialInstance({ ...request, styleType: 'Stylized' }),
    );
  });

  test('maps a declared Op.3B material without leaking its descriptors', () => {
    const { instance } = buildInstance({ materialParameters: studioDeclaration() });
    assert.deepEqual(instance.ScalarOverrides, [
      { Name: 'Metallic', Value: 0.45 },
      { Name: 'Roughness', Value: 0.62 },
    ]);
    assert.deepEqual(instance.VectorOverrides, [{ Name: 'BaseColor', Value: [0.82, 0.8, 0.76, 1] }]);
    const names = overrideNames(instance);
    for (const metadataName of ['constraintStrengthRank', 'rampBandCount', 'uvLayoutType', 'constraintStrengthType']) {
      assert.equal(names.includes(metadataName), false, `leaked pipeline metadata "${metadataName}"`);
    }
  });

  test('emits Roughness and Metallic 1.0 when an ORM map is bound and nothing overrides them', () => {
    const { instance } = buildInstance({ textureGuids: { Orm: TEXTURE_GUID } });
    assert.deepEqual(instance.ScalarOverrides, [
      { Name: 'Metallic', Value: 1 },
      { Name: 'Roughness', Value: 1 },
    ]);
  });

  test('keeps an explicitly declared scalar and fills only the missing ORM partner', () => {
    const { instance } = buildInstance({
      materialParameters: { scalars: { roughnessFactor: 0.62 } },
      textureGuids: { Orm: TEXTURE_GUID },
    });
    assert.deepEqual(instance.ScalarOverrides, [
      { Name: 'Metallic', Value: 1 },
      { Name: 'Roughness', Value: 0.62 },
    ]);
  });

  test('writes no identity scalars when no ORM map is bound', () => {
    const { instance } = buildInstance({ textureGuids: { Albedo: TEXTURE_GUID } });
    assert.deepEqual(instance.ScalarOverrides, []);
  });

  test('binds every published texture role and accepts both slot spellings', () => {
    const { instance } = buildInstance({
      request: { requiredTextureInputTypes: ['StylizedRamp'] },
      textureGuids: {
        Albedo: TEXTURE_GUID,
        normal: OTHER_TEXTURE_GUID,
        Orm: TEXTURE_GUID,
        emissive: OTHER_TEXTURE_GUID,
        ramp: TEXTURE_GUID,
      },
    });
    assert.deepEqual(instance.TextureOverrides, [
      { Name: 'BaseColorTexture', TextureGuid: TEXTURE_GUID },
      { Name: 'EmissiveTexture', TextureGuid: OTHER_TEXTURE_GUID },
      { Name: 'NormalTexture', TextureGuid: OTHER_TEXTURE_GUID },
      { Name: 'OrmTexture', TextureGuid: TEXTURE_GUID },
      { Name: 'RampTexture', TextureGuid: TEXTURE_GUID },
    ]);
  });

  test('refuses a texture slot the bake never publishes', () => {
    for (const maskInputType of ['Height', 'CurvatureMask', 'AoMask']) {
      assert.ok(TEXTURE_INPUT_TYPES.includes(maskInputType));
      assert.throws(
        () => buildInstance({ textureGuids: { [maskInputType]: TEXTURE_GUID } }),
        /no material texture parameter/,
        maskInputType,
      );
    }
    assert.throws(() => buildInstance({ textureGuids: { Marble: TEXTURE_GUID } }), /unknown texture slot key/);
  });

  test('refuses two spellings of the same slot', () => {
    assert.throws(
      () => buildInstance({ textureGuids: { Orm: TEXTURE_GUID, orm: OTHER_TEXTURE_GUID } }),
      /name the same parameter "OrmTexture"/,
    );
  });

  test('refuses a guid the reader would silently ignore', () => {
    for (const bad of ['', 'not-a-guid', TEXTURE_GUID.toUpperCase(), `${TEXTURE_GUID}0`, 42]) {
      assert.throws(
        () => buildInstance({ textureGuids: { Orm: bad } }),
        /32-character lowercase hex guid/,
        String(bad),
      );
    }
    assert.throws(
      () =>
        emitMahoMaterialInstance({
          materialInstanceId: 'mi_a',
          masterMaterialGuid: 'not-a-guid',
          masterMaterialId: 'mmat_a',
          semanticSurfaceType: 'Concrete',
          styleType: 'Realistic',
        }),
      /masterMaterialGuid/,
    );
  });

  test('refuses an instance that claims its master identity', () => {
    assert.throws(
      () =>
        emitMahoMaterialInstance({
          materialInstanceId: 'mmat_concrete_realistic',
          masterMaterialGuid: TEXTURE_GUID,
          masterMaterialId: 'mmat_concrete_realistic',
          semanticSurfaceType: 'Concrete',
          styleType: 'Realistic',
        }),
      /cannot carry its master's identity/,
    );
  });

  test('only ever overrides parameters its master actually declares', () => {
    const declaration = {
      scalars: { roughnessFactor: 0.62, metallicFactor: 0.45, [STUDIO_EMISSIVE_INTENSITY_PARAMETER_NAME]: 2 },
      vectors: { baseColorTint: [1, 1, 1, 1] },
    };
    const realisticTextureSlots = {
      Albedo: TEXTURE_GUID,
      Normal: TEXTURE_GUID,
      Orm: TEXTURE_GUID,
      Emissive: TEXTURE_GUID,
    };
    const stylizedTextureSlots = {
      Albedo: TEXTURE_GUID,
      Normal: TEXTURE_GUID,
      Orm: TEXTURE_GUID,
      StylizedRamp: TEXTURE_GUID,
    };
    for (const surfaceType of SEMANTIC_SURFACE_TYPES) {
      for (const styleType of STYLE_TYPES) {
        const useRamp = styleType === 'Stylized' || styleType === 'Painterly';
        const master = buildMaster(
          surfaceType,
          styleType,
          useRamp ? ['Albedo', 'Normal', 'Orm', 'StylizedRamp'] : ['Albedo', 'Normal', 'Orm', 'Emissive'],
        );
        const declaredNames = new Set(master.Params.map((param) => param.Name));
        const instance = emitMahoMaterialInstance({
          materialInstanceId: `mi_${surfaceType.toLowerCase()}`,
          masterMaterialGuid: master.Guid,
          masterMaterialId: master.Name,
          semanticSurfaceType: surfaceType,
          styleType,
          materialParameters: declaration,
          textureGuids: useRamp ? stylizedTextureSlots : realisticTextureSlots,
        });
        for (const name of overrideNames(instance)) {
          assert.ok(declaredNames.has(name), `${surfaceType}/${styleType} overrides undeclared "${name}"`);
        }
        for (const entry of instance.ScalarOverrides) {
          assert.equal(typeof entry.Value, 'number', `${surfaceType}/${styleType}: "${entry.Name}" is not a scalar`);
        }
        for (const entry of instance.VectorOverrides) {
          assert.equal(entry.Value.length, 4, `${surfaceType}/${styleType}: "${entry.Name}" is not an FVec4`);
        }
      }
    }
  });

  test('is deterministic and content addressed', () => {
    const request = {
      materialInstanceId: 'mi_0123456789abcdef',
      masterMaterialGuid: TEXTURE_GUID,
      masterMaterialId: 'mmat_concrete_realistic',
      semanticSurfaceType: 'Concrete',
      styleType: 'Realistic',
      materialParameters: studioDeclaration(),
      textureGuids: { Orm: TEXTURE_GUID },
    };
    const first = emitMahoMaterialInstance(request);
    const second = emitMahoMaterialInstance(request);
    assert.deepEqual(first, second);
    assert.equal(first.Guid, second.Guid);
    assert.notEqual(
      first.Guid,
      emitMahoMaterialInstance({ ...request, materialParameters: { scalars: { roughnessFactor: 0.5 } } }).Guid,
    );
    assert.notEqual(first.Guid, emitMahoMaterialInstance({ ...request, textureGuids: {} }).Guid);
  });

  test('is JSON serialisable and carries no machine path', () => {
    const { instance } = buildInstance({
      request: { requiredTextureInputTypes: ['StylizedRamp'] },
      materialParameters: studioDeclaration(),
      textureGuids: { Albedo: TEXTURE_GUID, Orm: TEXTURE_GUID, ramp: TEXTURE_GUID },
    });
    const text = JSON.stringify(instance);
    assert.deepEqual(JSON.parse(text), instance);
    assert.equal(containsMachinePath(text), false);
  });

  test('rejects an unknown surface or style instead of guessing', () => {
    assert.throws(
      () =>
        emitMahoMaterialInstance({
          materialInstanceId: 'mi_a',
          masterMaterialGuid: TEXTURE_GUID,
          masterMaterialId: 'mmat_a',
          semanticSurfaceType: 'Marble',
          styleType: 'Realistic',
        }),
      /semanticSurfaceType/,
    );
    assert.throws(() => emitMahoMaterialInstance(undefined), /request object/);
  });
});
