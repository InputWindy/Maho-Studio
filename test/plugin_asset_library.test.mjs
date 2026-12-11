/**
 * Asset library plugin - contract and end-to-end tests.
 *
 * These pin the four claims the rebuilt library makes, in order of increasing strength:
 *
 *   1. the clean passport is ONE shape, and legacy documents are normalised at the door rather than
 *      rejected or silently reinterpreted;
 *   2. what the library is not allowed to be (a home for bare materials) is refused, not coerced;
 *   3. a semantic card cannot claim physically impossible light, whatever wrote it;
 *   4. a real library directory becomes a valid package that `Op.0` accepts, with the geometry count
 *      taken from the shipped bytes rather than from the stored claim.
 *
 * Every fixture is generated in process, including the GLB and the PNG, so nothing is skipped and
 * nothing depends on an external renderer.
 */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AssetPassportError,
  ASSET_PASSPORT_SCHEMA,
  normalizePassport,
  validatePassport,
} from '../plugins/asset_library/core/passport.mjs';
import {
  CATALOG_INDEX_SCHEMA,
  buildCatalogIndex,
  deriveKeywords,
  searchCatalog,
  validateCatalogIndex,
} from '../plugins/asset_library/core/catalog.mjs';
import {
  LOCAL_LIGHT_MIN_LUMENS,
  buildBaselineSemanticCard,
  validateSemanticCard,
} from '../plugins/asset_library/core/semantic_card.mjs';
import { readAssetLibrary } from '../plugins/asset_library/core/reader.mjs';
import {
  ASSET_CATEGORY_TYPES,
  PREVIEW_SOURCE_TYPES,
  classifyAsset,
  classifySlotSurface,
  inferPlacementSurfaceType,
  inferScaleClassType,
} from '../plugins/asset_library/core/taxonomy.mjs';
import { loadPluginsFromDirectory } from '../src/core/plugin_contract.mjs';
import { ASSET_SOURCE_PACKAGE_SCHEMA, validateAssetSourcePackage } from '../src/core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { createStudioRuntime } from '../src/operators/index.mjs';
import { createAssetState, exportAssetStateToGlb } from '../src/executors/deterministic/index.mjs';
import { encodePNG } from '../src/executors/deterministic/support/png_codec.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const PLUGIN_ROOT = join(REPOSITORY_ROOT, 'plugins');
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoAssetLibTest');
const LIBRARY_ROOT = join(TEMP_PARENT, 'library');

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

/** A real two-triangle quad, so the GLB probe measures a real triangle count. */
function createQuadGlb(absolutePath) {
  const positions = [
    [-0.5, 0, -0.5],
    [0.5, 0, -0.5],
    [0.5, 0, 0.5],
    [-0.5, 0, 0.5],
  ];
  const state = createAssetState({
    assetId: 'quad',
    assetName: 'Quad',
    meshes: [
      {
        name: 'Quad',
        groupName: 'Quad',
        materialIndex: 0,
        positions,
        normals: positions.map(() => [0, 1, 0]),
        tangents: positions.map(() => [1, 0, 0, 1]),
        uvs: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
        colors: null,
        indices: [
          [0, 1, 2],
          [0, 2, 3],
        ],
      },
    ],
    materials: [{ slotIndex: 0, materialName: 'MI_Quad', shadingModelType: 'DefaultLit' }],
  });
  mkdirSync(dirname(absolutePath), { recursive: true });
  exportAssetStateToGlb(state, absolutePath);
}

/** A legacy-shaped passport, exactly as an older library would have written it. */
function legacyPassport({ assetId, assetName, categoryType, meshPath, triangleCount, materialName = 'MI_Crate_Wood' }) {
  return {
    $type: 'FMahoLibraryAssetSpec',
    $version: 1,
    assetId,
    assetGuid: 'a'.repeat(32),
    assetName,
    assetType: 'Mesh',
    categoryType,
    subCategory: 'Container',
    placementSurfaceType: 'Floor',
    scaleClassType: 'LargeProp',
    frontAxisType: 'NegZ',
    geometry: {
      meshPath,
      vertexCount: 4,
      triangleCount,
      boundsMin: [-0.5, 0, -0.5],
      boundsMax: [0.5, 1, 0.5],
      sizeMeters: [1, 1, 1],
      bottomCenterOffset: [0, 0, 0],
      pivotType: 'BottomCenter',
      lodPaths: [],
    },
    materials: [
      {
        slotIndex: 0,
        materialName,
        shadingModelType: 'DefaultLit',
        blendModeType: 'Opaque',
        roughnessFactor: 0.72,
        metallicFactor: 0.05,
        emissiveIntensity: 0,
        albedoTextureRef: 'Library/Shared/Textures/abc_crate_d.png',
        ormTextureRef: 'Library/Shared/Textures/def_crate_orm.png',
        normalTextureRef: null,
        emissiveTextureRef: null,
      },
    ],
    visual: {
      dominantColorsRgb: [[120, 90, 60]],
      hasEmissive: false,
      hasTransparency: false,
      thumbnailPath: 'Catalog/thumbnails/abc.png',
      thumbnailSourceType: 'MahoEngineBooth',
    },
    license: { licensePoolType: 'CommercialSafe', commercialSafe: true },
    dependencies: { masterMaterials: [], textures: ['Library/Shared/Textures/abc_crate_d.png'] },
  };
}

function writePassport(relativeDirectory, document) {
  const directory = join(LIBRARY_ROOT, ...relativeDirectory.split('/'));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'asset.mspec.json'), `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return directory;
}

function buildLibraryFixture() {
  rmSync(TEMP_PARENT, { recursive: true, force: true });

  // 1) A healthy entry whose stored triangle count is WRONG on purpose.
  const crateGlb = 'Library/Props/lib_prop_smcrate01/mesh.glb';
  createQuadGlb(join(LIBRARY_ROOT, ...crateGlb.split('/')));
  writePassport(
    'Library/Props/lib_prop_smcrate01',
    legacyPassport({
      assetId: 'lib_prop_smcrate01',
      assetName: 'SM_Crate01',
      categoryType: 'Props',
      meshPath: crateGlb,
      triangleCount: 999,
    }),
  );

  // 2) A healthy entry that exercises the architecture classification path.
  const wallGlb = 'Library/Architecture/lib_arch_smconcretewall02/mesh.glb';
  createQuadGlb(join(LIBRARY_ROOT, ...wallGlb.split('/')));
  writePassport(
    'Library/Architecture/lib_arch_smconcretewall02',
    legacyPassport({
      assetId: 'lib_arch_smconcretewall02',
      assetName: 'SM_ConcreteWall02',
      categoryType: 'Architecture',
      meshPath: wallGlb,
      triangleCount: 2,
      materialName: 'MI_ConcreteWall',
    }),
  );

  // 3) A passport whose mesh is absent: it must be dropped with a diagnostic.
  writePassport(
    'Library/Props/lib_prop_missing03',
    legacyPassport({
      assetId: 'lib_prop_missing03',
      assetName: 'SM_Missing03',
      categoryType: 'Props',
      meshPath: 'Library/Props/lib_prop_missing03/mesh.glb',
      triangleCount: 2,
    }),
  );

  // 4) A bare material pretending to be an entry: refused, not coerced.
  writePassport(
    'Library/Materials/lib_mat_steel04',
    {
      ...legacyPassport({
        assetId: 'lib_mat_steel04',
        assetName: 'MI_Steel',
        categoryType: 'Materials',
        meshPath: 'Library/Materials/lib_mat_steel04/mesh.glb',
        triangleCount: 2,
      }),
      assetType: 'Material',
    },
  );

  // 5) A published index that also lists an entry with no passport at all.
  const index = {
    schemaType: CATALOG_INDEX_SCHEMA,
    schemaVersion: 1,
    kitId: 'fixture-kit',
    kitName: 'Fixture Kit',
    assetCount: 3,
    categoryCounts: { Architecture: 1, Props: 2 },
    placementCounts: { Floor: 3 },
    entries: [
      {
        assetId: 'lib_arch_smconcretewall02',
        assetName: 'SM_ConcreteWall02',
        categoryType: 'Architecture',
        subCategory: 'Structure',
        placementSurfaceType: 'Floor',
        scaleClassType: 'LargeProp',
        frontAxisType: 'NegZ',
        sizeMeters: [1, 1, 1],
        bottomCenterOffset: [0, 0, 0],
        triangleCount: 2,
        previewSourceType: 'BrowserRendered',
        licensePoolType: 'CommercialSafe',
        slotSurfaceTypes: ['Concrete'],
        textureCount: 2,
        keywords: ['sm', 'wall', 'architecture'],
        relativePath: 'Library/Architecture/lib_arch_smconcretewall02',
        contentHash: 'b'.repeat(64),
      },
      {
        assetId: 'lib_prop_smcrate01',
        assetName: 'SM_Crate01',
        categoryType: 'Props',
        subCategory: 'Container',
        placementSurfaceType: 'Floor',
        scaleClassType: 'LargeProp',
        frontAxisType: 'NegZ',
        sizeMeters: [1, 1, 1],
        bottomCenterOffset: [0, 0, 0],
        triangleCount: 999,
        previewSourceType: 'BrowserRendered',
        licensePoolType: 'CommercialSafe',
        slotSurfaceTypes: ['Wood'],
        textureCount: 2,
        keywords: ['sm', 'crate', 'props'],
        relativePath: 'Library/Props/lib_prop_smcrate01',
        contentHash: 'c'.repeat(64),
      },
      {
        assetId: 'lib_prop_ghost05',
        assetName: 'SM_Ghost05',
        categoryType: 'Props',
        subCategory: 'Container',
        placementSurfaceType: 'Floor',
        scaleClassType: 'LargeProp',
        frontAxisType: 'NegZ',
        sizeMeters: [1, 1, 1],
        bottomCenterOffset: [0, 0, 0],
        triangleCount: 2,
        previewSourceType: 'BrowserRendered',
        licensePoolType: 'CommercialSafe',
        slotSurfaceTypes: ['Plastic'],
        textureCount: 0,
        keywords: ['sm', 'ghost'],
        relativePath: 'Library/Props/lib_prop_ghost05',
        contentHash: 'd'.repeat(64),
      },
    ],
  };
  const catalogDirectory = join(LIBRARY_ROOT, 'Catalog');
  mkdirSync(catalogDirectory, { recursive: true });
  writeFileSync(join(catalogDirectory, 'catalog_index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
}

before(() => {
  mkdirSync(TEMP_PARENT, { recursive: true });
  buildLibraryFixture();
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. Vocabulary and classification                                          */
/* ------------------------------------------------------------------------- */

describe('vocabulary', () => {
  test('the closed vocabularies lost the engine and the material category', () => {
    assert.equal(ASSET_CATEGORY_TYPES.includes('Materials'), false, 'a material is not an asset category');
    assert.deepEqual([...PREVIEW_SOURCE_TYPES], ['BrowserRendered', 'Missing']);
    assert.equal(PREVIEW_SOURCE_TYPES.some((value) => /Engine|Booth|Swatch/i.test(value)), false);
  });

  test('classification is deterministic and records the rule that fired', () => {
    assert.deepEqual(classifyAsset({ assetName: 'SM_ConcreteWall02' }), {
      categoryType: 'Architecture',
      subCategory: 'Structure',
      matchedPatternType: 'wall',
    });
    assert.equal(classifyAsset({ assetName: 'SM_Crate01' }).categoryType, 'Props');
    assert.equal(classifyAsset({ assetName: 'SM_PineTree03' }).categoryType, 'Foliage');
    assert.equal(classifyAsset({ assetName: 'SM_CeilingLamp04' }).categoryType, 'Lighting');
    assert.equal(classifyAsset({ assetName: 'SM_UnmatchedThing' }).matchedPatternType, null);
  });

  test('authored facts beat the name when describing a slot surface', () => {
    assert.equal(
      classifySlotSurface({ slotName: 'MI_Steel', blendModeType: 'Translucent', shadingModelType: 'DefaultLit', emissiveIntensity: 0 })
        .semanticSurfaceType,
      'Glass',
    );
    assert.equal(
      classifySlotSurface({ slotName: 'MI_Panel', blendModeType: 'Opaque', shadingModelType: 'Unlit', emissiveIntensity: 4 })
        .semanticSurfaceType,
      'Emissive',
    );
    assert.equal(
      classifySlotSurface({ slotName: 'MI_Oak_Plank', blendModeType: 'Opaque', shadingModelType: 'DefaultLit', emissiveIntensity: 0 })
        .semanticSurfaceType,
      'Wood',
    );
  });

  test('placement and scale follow the measured size', () => {
    assert.equal(inferPlacementSurfaceType({ categoryType: 'Decals', subCategory: 'Decal', assetName: 'X' }), 'Wall');
    assert.equal(inferPlacementSurfaceType({ categoryType: 'Props', subCategory: 'General', assetName: 'SM_Cup', sizeMeters: [0.1, 0.2, 0.1] }), 'TableTop');
    assert.equal(inferScaleClassType([30, 40, 30]), 'Landmark');
    assert.equal(inferScaleClassType([0.2, 0.2, 0.2]), 'SmallClutter');
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Passport normalisation                                                 */
/* ------------------------------------------------------------------------- */

describe('passport', () => {
  test('a legacy document becomes the clean shape with every rename recorded', () => {
    const legacy = legacyPassport({
      assetId: 'lib_prop_smcrate01',
      assetName: 'SM_Crate01',
      categoryType: 'Props',
      meshPath: 'Library/Props/lib_prop_smcrate01/mesh.glb',
      triangleCount: 2,
    });
    const { passport, diagnostics } = normalizePassport(legacy);
    assert.equal(passport.schemaType, ASSET_PASSPORT_SCHEMA);
    assert.equal(passport.assetFormType, 'Mesh');
    assert.equal(passport.slots.length, 1);
    assert.equal(passport.slots[0].textures.albedo, 'Library/Shared/Textures/abc_crate_d.png');
    assert.equal(passport.slots[0].uvLayoutType, 'UniqueBaked');
    assert.equal(passport.preview.previewSourceType, 'BrowserRendered');
    assert.equal(validatePassport(passport).ok, true);

    assert.deepEqual(
      diagnostics.renamedFieldNames.map((entry) => entry.from).sort(),
      ['assetType=Mesh', 'materials'],
    );
    assert.equal(diagnostics.droppedFieldNames.includes('visual.thumbnailPath'), true);
    assert.equal(diagnostics.droppedFieldNames.includes('visual.thumbnailSourceType'), true);
    assert.equal(diagnostics.droppedFieldNames.includes('slots[0].albedoTextureRef'), true);
  });

  test('a passport with no geometry has no preview, and says so', () => {
    const legacy = legacyPassport({
      assetId: 'lib_prop_nogeo',
      assetName: 'SM_NoGeometry',
      categoryType: 'Props',
      meshPath: 'Library/Props/lib_prop_nogeo/mesh.glb',
      triangleCount: 0,
    });
    const { passport } = normalizePassport(legacy);
    assert.equal(passport.preview.previewSourceType, 'Missing');
  });

  test('a bare material is refused instead of being coerced into an entry', () => {
    const bare = {
      assetId: 'lib_mat_steel',
      assetName: 'MI_Steel',
      categoryType: 'Materials',
      assetType: 'Material',
      geometry: { boundsMin: [0, 0, 0], boundsMax: [1, 1, 1], bottomCenterOffset: [0, 0, 0], triangleCount: 0 },
      materials: [],
    };
    assert.throws(
      () => normalizePassport(bare),
      (error) => error instanceof AssetPassportError && error.code === 'MATERIAL_IS_NOT_AN_ASSET',
    );
  });

  test('a passport without a pivot offset is refused, because placement would silently float', () => {
    const legacy = legacyPassport({
      assetId: 'lib_prop_nopivot',
      assetName: 'SM_NoPivot',
      categoryType: 'Props',
      meshPath: 'Library/Props/lib_prop_nopivot/mesh.glb',
      triangleCount: 2,
    });
    delete legacy.geometry.bottomCenterOffset;
    assert.throws(
      () => normalizePassport(legacy),
      (error) => error.code === 'PASSPORT_PIVOT_OFFSET_MISSING',
    );
  });

  test('the validator rejects drift the normaliser would never produce', () => {
    const { passport } = normalizePassport(
      legacyPassport({
        assetId: 'lib_prop_smcrate01',
        assetName: 'SM_Crate01',
        categoryType: 'Props',
        meshPath: 'Library/Props/lib_prop_smcrate01/mesh.glb',
        triangleCount: 2,
      }),
    );
    const tampered = { ...passport, categoryType: 'Materials' };
    tampered.contentHash = passport.contentHash;
    assert.equal(
      validatePassport(tampered).errors.some((error) => error.code === 'ASSET_CATEGORY_MATERIALS_FORBIDDEN'),
      true,
    );
    const bumped = { ...passport, assetId: 'lib_prop_other' };
    assert.equal(
      validatePassport(bumped).errors.some((error) => error.code === 'CONTENT_HASH_MISMATCH'),
      true,
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Catalog index and search                                               */
/* ------------------------------------------------------------------------- */

describe('catalog', () => {
  function twoPassports() {
    const crate = normalizePassport(
      legacyPassport({
        assetId: 'lib_prop_smcrate01',
        assetName: 'SM_Crate01',
        categoryType: 'Props',
        meshPath: 'Library/Props/lib_prop_smcrate01/mesh.glb',
        triangleCount: 2,
      }),
    ).passport;
    const wall = normalizePassport(
      legacyPassport({
        assetId: 'lib_arch_smconcretewall02',
        assetName: 'SM_ConcreteWall02',
        categoryType: 'Architecture',
        meshPath: 'Library/Architecture/lib_arch_smconcretewall02/mesh.glb',
        triangleCount: 2,
        materialName: 'MI_ConcreteWall',
      }),
    ).passport;
    return [crate, wall];
  }

  test('the index is a projection of passports, never a second truth', () => {
    const passports = twoPassports();
    const index = buildCatalogIndex(passports.map((passport) => ({ passport })));
    assert.equal(index.schemaType, CATALOG_INDEX_SCHEMA);
    assert.equal(index.assetCount, 2);
    assert.equal(validateCatalogIndex(index).ok, true);
    for (const entry of index.entries) {
      const source = passports.find((passport) => passport.assetId === entry.assetId);
      assert.equal(entry.contentHash, source.contentHash, 'the index must reference the passport hash');
      assert.deepEqual(entry.sizeMeters, source.geometry.sizeMeters);
    }
  });

  test('keywords come from the name and the declared surfaces', () => {
    const [crate] = twoPassports();
    const keywords = deriveKeywords(crate);
    assert.equal(keywords.includes('crate'), true);
    assert.equal(keywords.includes('wood'), true);
  });

  test('search combines every filter with AND and is order stable', () => {
    const [crate, wall] = twoPassports();
    const index = buildCatalogIndex([{ passport: crate }, { passport: wall }]);
    assert.deepEqual(
      searchCatalog(index, { categoryType: 'Architecture' }).map((entry) => entry.assetId),
      ['lib_arch_smconcretewall02'],
    );
    assert.deepEqual(
      searchCatalog(index, { query: 'crate' }).map((entry) => entry.assetId),
      ['lib_prop_smcrate01'],
    );
    assert.deepEqual(
      searchCatalog(index, { query: 'wood' }).map((entry) => entry.assetId),
      ['lib_prop_smcrate01'],
    );
    assert.equal(searchCatalog(index, { query: 'nothing-matches' }).length, 0);
    assert.equal(searchCatalog(index, { limit: 1 }).length, 1);
    assert.throws(() => searchCatalog(index, { unknownField: 1 }), (error) => error.code === 'UNKNOWN_QUERY_FIELD');
  });
});

/* ------------------------------------------------------------------------- */
/* 4. Semantic cards                                                         */
/* ------------------------------------------------------------------------- */

describe('semantic cards', () => {
  function passportFor(name, categoryType) {
    return normalizePassport(
      legacyPassport({
        assetId: name.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
        assetName: name,
        categoryType,
        meshPath: `Library/${categoryType}/${name}/mesh.glb`,
        triangleCount: 2,
      }),
    ).passport;
  }

  test('a fixture card carries a real photometric envelope', () => {
    const passport = passportFor('SM_CeilingLamp01', 'Lighting');
    const card = buildBaselineSemanticCard(passport);
    assert.equal(card.semanticProfileType, 'LightRig');
    assert.equal(card.annotationSourceType, 'Heuristic');
    assert.equal(card.lightProfile.recommendedIntensity.unitType, 'Lumens');
    assert.ok(card.lightProfile.recommendedIntensity.min >= LOCAL_LIGHT_MIN_LUMENS);
    assert.deepEqual(validateSemanticCard(card), { ok: true, errors: [] });
  });

  test('a thirty-lumen candle cannot pass, whatever produced it', () => {
    const passport = passportFor('SM_CeilingLamp01', 'Lighting');
    const card = buildBaselineSemanticCard(passport);
    const candle = {
      ...card,
      lightProfile: {
        ...card.lightProfile,
        recommendedIntensity: { unitType: 'Lumens', min: 30, default: 30, max: 30 },
      },
    };
    candle.contentHash = undefined;
    const result = validateSemanticCard(candle);
    assert.equal(result.ok, false);
    assert.equal(result.errors.some((error) => error.code === 'LIGHT_UNDERSPECIFIED'), true);
  });

  test('a card must carry exactly its own profile', () => {
    const passport = passportFor('SM_Crate01', 'Props');
    const card = buildBaselineSemanticCard(passport);
    assert.equal(card.semanticProfileType, 'StaticProp');
    assert.equal(validateSemanticCard(card).ok, true);

    const twoProfiles = { ...card, lightProfile: buildBaselineSemanticCard(passportFor('SM_Lamp01', 'Lighting')).lightProfile };
    twoProfiles.contentHash = undefined;
    assert.equal(
      validateSemanticCard(twoProfiles).errors.some((error) => error.code === 'PROFILE_FIELD_UNEXPECTED'),
      true,
    );

    const missing = { ...card };
    delete missing.staticPropProfile;
    missing.contentHash = undefined;
    assert.equal(
      validateSemanticCard(missing).errors.some((error) => error.code === 'PROFILE_FIELD_MISSING'),
      true,
    );
  });

  test('the card inherits the passport preview honesty and never claims a stored image', () => {
    const passport = passportFor('SM_Crate01', 'Props');
    const card = buildBaselineSemanticCard(passport);
    assert.equal(card.previewSourceType, 'BrowserRendered');
    assert.equal(JSON.stringify(card).includes('thumbnail'), false);
  });
});

/* ------------------------------------------------------------------------- */
/* 5. Reading a real library directory                                       */
/* ------------------------------------------------------------------------- */

describe('library reader', () => {
  test('a real library becomes a valid package with measured geometry', () => {
    const { assetSourcePackage, diagnostics } = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
    const check = validateAssetSourcePackage(assetSourcePackage);
    assert.equal(check.ok, true, JSON.stringify(check.errors.slice(0, 5)));
    assert.equal(assetSourcePackage.schemaType, ASSET_SOURCE_PACKAGE_SCHEMA);
    assert.equal(assetSourcePackage.assetEntries.length, 2, 'only the two healthy entries may survive');

    const crate = assetSourcePackage.assetEntries.find((entry) => entry.assetId === 'lib_prop_smcrate01');
    assert.ok(crate);
    assert.equal(crate.triangleCount, 2, 'the shipped bytes win over the stored claim of 999');
    assert.equal(crate.materialSlotInputs[0].semanticSurfaceType, 'Wood');
    assert.equal(crate.materialSlotInputs[0].textures.albedo, 'Library/Shared/Textures/abc_crate_d.png');
    assert.deepEqual(diagnostics.triangleCountCorrections, [
      { assetId: 'lib_prop_smcrate01', declared: 999, measured: 2 },
    ]);

    const droppedTypes = diagnostics.droppedEntries.map((entry) => entry.diagnosticType).sort();
    assert.deepEqual(droppedTypes, ['MATERIAL_IS_NOT_AN_ASSET', 'MeshFileMissing']);
  });

  test('a stale index is reported instead of silently changing the result', () => {
    const { diagnostics } = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
    const publishedNotIngested = diagnostics.indexDiagnostics.find(
      (entry) => entry.diagnosticType === 'IndexEntriesNotIngested',
    );
    assert.ok(publishedNotIngested, 'the ghost entry in the index must be reported');
    assert.deepEqual(publishedNotIngested.assetIds, ['lib_prop_ghost05']);
  });

  test('selection by asset id narrows the package', () => {
    const { assetSourcePackage } = readAssetLibrary({
      rootDirectory: LIBRARY_ROOT,
      assetIds: ['lib_arch_smconcretewall02'],
    });
    assert.deepEqual(
      assetSourcePackage.assetEntries.map((entry) => entry.assetId),
      ['lib_arch_smconcretewall02'],
    );
  });

  test('per-slot material parameters are reported, not smuggled into the package', () => {
    const { assetSourcePackage, diagnostics } = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
    for (const entry of assetSourcePackage.assetEntries) {
      assert.deepEqual(entry.initialScalars, {});
      assert.deepEqual(entry.initialVectors, {});
      assert.equal(entry.constraintStrengthOverrideType, null);
    }
    assert.ok(diagnostics.nonRepresentableSlotParameters.length >= 2);
    for (const record of diagnostics.nonRepresentableSlotParameters) {
      assert.equal(record.reasonType, 'NoPerSlotParameterChannelInSchemaV1');
    }
  });

  test('the same library always produces the same package', () => {
    const first = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
    const second = readAssetLibrary({ rootDirectory: LIBRARY_ROOT });
    assert.equal(first.diagnostics.schemaHash, second.diagnostics.schemaHash);
    assert.deepEqual(first.assetSourcePackage, second.assetSourcePackage);
  });

  test('the plugin hook output feeds Op.0 through the kernel', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: PLUGIN_ROOT });
    assert.equal(registry.hasIngestSource('AssetLibraryCatalog'), true);
    const resolved = await registry.resolveIngestSource({
      ingestSourceType: 'AssetLibraryCatalog',
      rootDirectory: LIBRARY_ROOT,
    });
    const runtime = createStudioRuntime();
    const ingest = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.decomposeAsset, resolved.assetSourcePackage, {});
    const crate = ingest.outputIR.assets.find((asset) => asset.assetId === 'lib_prop_smcrate01');
    assert.ok(crate, 'the crate must survive Op.0');
    assert.equal(crate.categoryType, 'Props');
    assert.equal(crate.materialSlots[0].semanticSurfaceType, 'Wood');
    assert.equal(crate.materialSlots[0].constraintStrengthType, 'LockDetail');
    assert.equal(crate.geometry.triangleCount, 2);
    assert.equal(crate.initialBindings.textures.albedo, 'Library/Shared/Textures/abc_crate_d.png');
  });

  test('a library with nothing ingestible is refused rather than returned empty', () => {
    // A directory with a Library/ tree but no passport in it must be refused, not returned empty.
    const emptyRoot = join(TEMP_PARENT, 'empty_library');
    mkdirSync(join(emptyRoot, 'Library', 'Props', 'nothing_here'), { recursive: true });
    assert.throws(
      () => readAssetLibrary({ rootDirectory: emptyRoot }),
      (error) => error.code === 'NO_PASSPORT_FOUND',
    );
    assert.throws(
      () => readAssetLibrary({ rootDirectory: join(TEMP_PARENT, 'nowhere') }),
      (error) => error.code === 'INVALID_ROOT',
    );
  });
});