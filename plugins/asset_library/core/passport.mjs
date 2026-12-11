/**
 * Maho Studio - asset library plugin: the asset passport.
 *
 * WHAT A PASSPORT IS FOR
 *   One self-contained record per library entry: what it is, how big it is, which way it faces, what
 *   it is made of, and how to place it. A scene agent holding only a passport can decide whether the
 *   asset fits without opening the mesh.
 *
 * WHY THERE IS A NORMALISER IN FRONT OF THE VALIDATOR
 *   Existing libraries on disk were written by an older schema. Refining the model is worth doing,
 *   but it must not mean "your library no longer loads". So the entry point accepts the legacy
 *   document and normalises it into the clean model, recording every field it renamed or dropped.
 *   The validator then only ever sees the clean model, which is why the rest of the plugin has
 *   exactly one shape to reason about.
 *
 * WHY SOME LEGACY ENTRIES ARE REFUSED
 *   The old schema allowed `assetType: 'Material'` and `categoryType: 'Materials'`. The pipeline
 *   forbids a `Materials` category outright, because a material is a per-slot declaration, not a
 *   library entry. Normalising those into something else would invent an asset that never existed,
 *   so they are reported as unsupported instead.
 *
 * WHAT WAS DROPPED, AND WHY IT IS NOT A LOSS
 *   `visual.thumbnailPath` / `visual.thumbnailSourceType` described a picture taken by one specific
 *   engine. The library is now engine-agnostic, so a passport declares only what it can know about
 *   itself: whether the shipped geometry is drawable at all. `previewSourceType` therefore has
 *   exactly two honest values, and neither of them claims a stored image.
 */

import { PgpError, contentHash, isPlainObject } from '../../../src/core/canonical.mjs';
import {
  ASSET_CATEGORY_TYPES,
  ASSET_FORM_TYPES,
  FRONT_AXIS_TYPES,
  LICENSE_POOL_TYPES,
  PIVOT_TYPES,
  PLACEMENT_SURFACE_TYPES,
  PREVIEW_SOURCE_TYPES,
  SCALE_CLASS_TYPES,
  SEMANTIC_SURFACE_TYPES,
  UV_LAYOUT_TYPES,
  classifySlotSurface,
} from './taxonomy.mjs';

/** Schema identifier stamped on a clean passport. */
export const ASSET_PASSPORT_SCHEMA = 'maho.asset_library.asset_passport/v1';

/** Schema version of the clean passport. */
export const ASSET_PASSPORT_SCHEMA_VERSION = 1;

/** Texture slot names a passport may reference. */
export const PASSPORT_TEXTURE_SLOTS = Object.freeze(['albedo', 'normal', 'orm', 'emissive']);

/** Raised when a document cannot be normalised into a passport. */
export class AssetPassportError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'AssetPassportError',
      code: options.code ?? 'ASSET_PASSPORT_ERROR',
      details: options.details ?? {},
    });
    this.name = 'AssetPassportError';
  }
}

const PASSPORT_KEYS = Object.freeze([
  'schemaType',
  'schemaVersion',
  'assetId',
  'assetName',
  'assetFormType',
  'categoryType',
  'subCategory',
  'placementSurfaceType',
  'scaleClassType',
  'frontAxisType',
  'pivotType',
  'geometry',
  'slots',
  'preview',
  'license',
  'dependencies',
  'contentHash',
]);

const GEOMETRY_KEYS = Object.freeze([
  'meshPath',
  'lodPaths',
  'boundsMin',
  'boundsMax',
  'sizeMeters',
  'bottomCenterOffset',
  'triangleCount',
  'vertexCount',
]);

const SLOT_KEYS = Object.freeze([
  'slotIndex',
  'slotName',
  'semanticSurfaceType',
  'uvLayoutType',
  'textures',
  'blendModeType',
  'shadingModelType',
  'roughnessFactor',
  'metallicFactor',
  'emissiveIntensity',
]);

/** Legacy texture field name to the clean slot key. */
const LEGACY_TEXTURE_FIELD_BY_SLOT = Object.freeze({
  albedoTextureRef: 'albedo',
  normalTextureRef: 'normal',
  ormTextureRef: 'orm',
  emissiveTextureRef: 'emissive',
});

function isFiniteTriple(value) {
  return Array.isArray(value) && value.length === 3 && value.every((entry) => Number.isFinite(Number(entry)));
}

function round(value, decimals = 6) {
  const factor = 10 ** decimals;
  return Math.round(Number(value) * factor) / factor;
}

function clampToOne(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return round(Math.min(1, Math.max(0, numeric)));
}

/**
 * Normalise a stored document (current or legacy) into the clean passport model.
 *
 * @param {unknown} document
 * @param {{ sourceLabel?: string }} [options]
 * @returns {{ passport: object, diagnostics: object }}
 */
export function normalizePassport(document, options = {}) {
  if (!isPlainObject(document)) {
    throw new AssetPassportError('a passport document must be a plain object', {
      code: 'INVALID_PASSPORT_DOCUMENT',
    });
  }
  const sourceLabel = options.sourceLabel ?? String(document.assetId ?? '<unknown>');
  const warnings = [];
  const renamedFieldNames = [];
  const droppedFieldNames = [];

  const legacyAssetFormType = document.assetType ?? document.assetFormType;
  if (document.categoryType === 'Materials' || legacyAssetFormType === 'Material') {
    throw new AssetPassportError(
      `entry "${sourceLabel}" is a bare material; a material is a per-slot declaration and may not be a library entry`,
      { code: 'MATERIAL_IS_NOT_AN_ASSET', details: { assetId: document.assetId ?? null } },
    );
  }
  let assetFormType = 'Mesh';
  if (ASSET_FORM_TYPES.includes(legacyAssetFormType)) {
    assetFormType = legacyAssetFormType;
  }
  if (document.assetType !== undefined) {
    // The field was renamed whether or not the value still maps cleanly, and a caller auditing an
    // old library needs to see that rename rather than a silent field substitution.
    renamedFieldNames.push({ from: `assetType=${String(document.assetType)}`, to: `assetFormType=${assetFormType}` });
  }
  if (document.assetType !== undefined && !ASSET_FORM_TYPES.includes(document.assetType)) {
    warnings.push(
      `entry "${sourceLabel}" declared assetType "${String(document.assetType)}"; normalised to "Mesh"`,
    );
  }

  const geometrySource = isPlainObject(document.geometry) ? document.geometry : {};
  const boundsMin = Array.isArray(geometrySource.boundsMin) ? geometrySource.boundsMin.map(Number) : null;
  const boundsMax = Array.isArray(geometrySource.boundsMax) ? geometrySource.boundsMax.map(Number) : null;
  if (!isFiniteTriple(boundsMin) || !isFiniteTriple(boundsMax)) {
    throw new AssetPassportError(`entry "${sourceLabel}" has no usable bounds`, {
      code: 'PASSPORT_BOUNDS_UNUSABLE',
      details: { assetId: document.assetId ?? null },
    });
  }
  const sizeMeters = isFiniteTriple(geometrySource.sizeMeters)
    ? geometrySource.sizeMeters.map(Number)
    : [boundsMax[0] - boundsMin[0], boundsMax[1] - boundsMin[1], boundsMax[2] - boundsMin[2]];
  if (!isFiniteTriple(geometrySource.bottomCenterOffset)) {
    // The pivot offset is what lets an agent drop an asset onto a floor exactly. Guessing it would
    // silently float or sink every placement, so a passport without one is refused.
    throw new AssetPassportError(`entry "${sourceLabel}" has no bottom-center offset`, {
      code: 'PASSPORT_PIVOT_OFFSET_MISSING',
      details: { assetId: document.assetId ?? null },
    });
  }

  const legacyVisual = isPlainObject(document.visual) ? document.visual : {};
  for (const legacyKey of ['thumbnailPath', 'thumbnailSourceType', 'dominantColorsRgb']) {
    if (Object.hasOwn(legacyVisual, legacyKey)) {
      droppedFieldNames.push(`visual.${legacyKey}`);
    }
  }
  const hasGeometry = Number(geometrySource.triangleCount ?? 0) > 0;

  const legacySlots = Array.isArray(document.materials)
    ? document.materials
    : Array.isArray(document.slots)
      ? document.slots
      : [];
  if (Array.isArray(document.materials)) {
    renamedFieldNames.push({ from: 'materials', to: 'slots' });
  }

  const slots = legacySlots.map((slot, index) => {
    const slotName = String(slot?.slotName ?? slot?.materialName ?? `Slot${index}`);
    const textures = {};
    if (isPlainObject(slot?.textures)) {
      for (const [key, value] of Object.entries(slot.textures)) {
        if (PASSPORT_TEXTURE_SLOTS.includes(key) && typeof value === 'string' && value.length > 0) {
          textures[key] = value;
        }
      }
    }
    for (const [legacyField, slotKey] of Object.entries(LEGACY_TEXTURE_FIELD_BY_SLOT)) {
      const value = slot?.[legacyField];
      if (typeof value === 'string' && value.length > 0) {
        if (textures[slotKey] === undefined) {
          textures[slotKey] = value;
        }
        droppedFieldNames.push(`slots[${index}].${legacyField}`);
      }
    }
    const hasAnyTexture = Object.keys(textures).length > 0;
    const blendModeType = String(slot?.blendModeType ?? 'Opaque');
    const shadingModelType = String(slot?.shadingModelType ?? 'DefaultLit');
    const emissiveIntensity = Number(slot?.emissiveIntensity ?? 0);
    const surface = SEMANTIC_SURFACE_TYPES.includes(slot?.semanticSurfaceType)
      ? { semanticSurfaceType: slot.semanticSurfaceType, decidedByType: 'Declared' }
      : classifySlotSurface({ slotName, blendModeType, shadingModelType, emissiveIntensity });
    return {
      slotIndex: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : index,
      slotName: slotName.slice(0, 120),
      semanticSurfaceType: surface.semanticSurfaceType,
      uvLayoutType: UV_LAYOUT_TYPES.includes(slot?.uvLayoutType)
        ? slot.uvLayoutType
        : hasAnyTexture
          ? 'UniqueBaked'
          : 'Tileable',
      textures,
      blendModeType,
      shadingModelType,
      roughnessFactor: clampToOne(slot?.roughnessFactor, 1),
      metallicFactor: clampToOne(slot?.metallicFactor, 0),
      emissiveIntensity: round(Number.isFinite(emissiveIntensity) ? Math.max(0, emissiveIntensity) : 0),
    };
  });

  const licenseSource = isPlainObject(document.license) ? document.license : {};
  const passport = {
    schemaType: ASSET_PASSPORT_SCHEMA,
    schemaVersion: ASSET_PASSPORT_SCHEMA_VERSION,
    assetId: String(document.assetId ?? ''),
    assetName: String(document.assetName ?? '').slice(0, 160),
    assetFormType,
    categoryType: String(document.categoryType ?? ''),
    subCategory: String(document.subCategory ?? 'General').slice(0, 60),
    placementSurfaceType: PLACEMENT_SURFACE_TYPES.includes(document.placementSurfaceType)
      ? document.placementSurfaceType
      : 'Floor',
    scaleClassType: SCALE_CLASS_TYPES.includes(document.scaleClassType) ? document.scaleClassType : 'MediumProp',
    frontAxisType: FRONT_AXIS_TYPES.includes(document.frontAxisType) ? document.frontAxisType : 'NegZ',
    pivotType: PIVOT_TYPES.includes(document.pivotType) ? document.pivotType : 'BottomCenter',
    geometry: {
      meshPath: String(geometrySource.meshPath ?? ''),
      lodPaths: Array.isArray(geometrySource.lodPaths) ? geometrySource.lodPaths.map(String) : [],
      boundsMin: boundsMin.map((value) => round(value)),
      boundsMax: boundsMax.map((value) => round(value)),
      sizeMeters: sizeMeters.map((value) => round(value)),
      bottomCenterOffset: geometrySource.bottomCenterOffset.map((value) => round(value)),
      triangleCount: Number.isInteger(geometrySource.triangleCount) ? geometrySource.triangleCount : 0,
      vertexCount: Number.isInteger(geometrySource.vertexCount) ? geometrySource.vertexCount : 0,
    },
    slots,
    preview: { previewSourceType: hasGeometry ? 'BrowserRendered' : 'Missing' },
    license: {
      licensePoolType: LICENSE_POOL_TYPES.includes(licenseSource.licensePoolType)
        ? licenseSource.licensePoolType
        : 'InternalOnly',
      commercialSafe: licenseSource.commercialSafe === true,
    },
    dependencies: {
      textures: Array.isArray(document.dependencies?.textures)
        ? [...document.dependencies.textures.map(String)].sort()
        : [],
    },
  };
  passport.contentHash = contentHash(passport, ['contentHash']);

  return {
    passport,
    diagnostics: {
      sourceLabel,
      renamedFieldNames,
      droppedFieldNames: [...new Set(droppedFieldNames)].sort(),
      warnings,
      slotSurfaceDecisions: slots.map((slot) => ({
        slotName: slot.slotName,
        semanticSurfaceType: slot.semanticSurfaceType,
        uvLayoutType: slot.uvLayoutType,
      })),
      previewSourceType: passport.preview.previewSourceType,
    },
  };
}

/**
 * Validate a clean passport. This is the only shape the rest of the plugin reasons about.
 *
 * @param {unknown} passport
 * @returns {{ ok: boolean, errors: object[], contentHash: string | null }}
 */
export function validatePassport(passport) {
  const errors = [];
  const fail = (path, message, code = 'INVALID_PASSPORT') => errors.push({ path, message, code });
  if (!isPlainObject(passport)) {
    return { ok: false, errors: [{ path: '$', message: 'expected object', code: 'TYPE_OBJECT' }], contentHash: null };
  }
  for (const key of Object.keys(passport)) {
    if (!PASSPORT_KEYS.includes(key)) {
      fail(`$.${key}`, 'unknown key rejected by the frozen passport schema', 'UNKNOWN_KEY');
    }
  }
  for (const key of PASSPORT_KEYS) {
    if (!Object.hasOwn(passport, key)) {
      fail(`$.${key}`, 'missing required key', 'MISSING_KEY');
    }
  }
  if (passport.schemaType !== ASSET_PASSPORT_SCHEMA) {
    fail('$.schemaType', `must be "${ASSET_PASSPORT_SCHEMA}"`, 'SCHEMA_MISMATCH');
  }
  if (passport.schemaVersion !== ASSET_PASSPORT_SCHEMA_VERSION) {
    fail('$.schemaVersion', `must be ${ASSET_PASSPORT_SCHEMA_VERSION}`, 'SCHEMA_VERSION_MISMATCH');
  }
  if (typeof passport.assetId !== 'string' || !/^[a-z][a-z0-9_]*$/.test(passport.assetId)) {
    fail('$.assetId', 'must be a lower snake-case identifier starting with a letter', 'INVALID_IDENTIFIER');
  }
  if (typeof passport.assetName !== 'string' || passport.assetName.length === 0) {
    fail('$.assetName', 'must be a non-empty string', 'INVALID_STRING');
  }
  if (!ASSET_FORM_TYPES.includes(passport.assetFormType)) {
    fail('$.assetFormType', `must be one of ${ASSET_FORM_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
  }
  if (passport.categoryType === 'Materials') {
    fail(
      '$.categoryType',
      'categoryType "Materials" is forbidden: a material is a per-slot declaration',
      'ASSET_CATEGORY_MATERIALS_FORBIDDEN',
    );
  } else if (!ASSET_CATEGORY_TYPES.includes(passport.categoryType)) {
    fail('$.categoryType', 'not in the frozen category enumeration', 'ENUM_OUT_OF_RANGE');
  }
  for (const [field, values] of [
    ['placementSurfaceType', PLACEMENT_SURFACE_TYPES],
    ['scaleClassType', SCALE_CLASS_TYPES],
    ['frontAxisType', FRONT_AXIS_TYPES],
    ['pivotType', PIVOT_TYPES],
  ]) {
    if (!values.includes(passport[field])) {
      fail(`$.${field}`, `must be one of ${values.join('|')}`, 'ENUM_OUT_OF_RANGE');
    }
  }
  if (!PREVIEW_SOURCE_TYPES.includes(passport.preview?.previewSourceType)) {
    fail(
      '$.preview.previewSourceType',
      `must be one of ${PREVIEW_SOURCE_TYPES.join('|')}`,
      'ENUM_OUT_OF_RANGE',
    );
  }
  if (!LICENSE_POOL_TYPES.includes(passport.license?.licensePoolType)) {
    fail('$.license.licensePoolType', `must be one of ${LICENSE_POOL_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
  }

  if (!isPlainObject(passport.geometry)) {
    fail('$.geometry', 'expected object', 'TYPE_OBJECT');
  } else {
    for (const key of Object.keys(passport.geometry)) {
      if (!GEOMETRY_KEYS.includes(key)) {
        fail(`$.geometry.${key}`, 'unknown key', 'UNKNOWN_KEY');
      }
    }
    for (const key of ['boundsMin', 'boundsMax', 'sizeMeters', 'bottomCenterOffset']) {
      if (!isFiniteTriple(passport.geometry[key])) {
        fail(`$.geometry.${key}`, 'must be three finite numbers', 'INVALID_VECTOR');
      }
    }
    if (typeof passport.geometry.meshPath !== 'string' || passport.geometry.meshPath.length === 0) {
      fail('$.geometry.meshPath', 'must be a non-empty relative path', 'INVALID_PATH');
    }
    if (!Number.isInteger(passport.geometry.triangleCount) || passport.geometry.triangleCount < 1) {
      fail('$.geometry.triangleCount', 'must be a positive integer', 'INVALID_COUNT');
    }
    if (!Array.isArray(passport.geometry.lodPaths)) {
      fail('$.geometry.lodPaths', 'must be an array of relative paths', 'INVALID_ARRAY');
    }
  }

  if (!Array.isArray(passport.slots) || passport.slots.length === 0) {
    fail('$.slots', 'an entry must declare at least one material slot', 'INVALID_ARRAY');
  } else {
    const seenSlotIndexes = new Set();
    passport.slots.forEach((slot, index) => {
      const path = `$.slots[${index}]`;
      if (!isPlainObject(slot)) {
        fail(path, 'expected object', 'TYPE_OBJECT');
        return;
      }
      for (const key of Object.keys(slot)) {
        if (!SLOT_KEYS.includes(key)) {
          fail(`${path}.${key}`, 'unknown key', 'UNKNOWN_KEY');
        }
      }
      if (!Number.isInteger(slot.slotIndex) || slot.slotIndex < 0) {
        fail(`${path}.slotIndex`, 'must be a non-negative integer', 'INVALID_NUMBER');
      } else if (seenSlotIndexes.has(slot.slotIndex)) {
        fail(`${path}.slotIndex`, 'must be unique', 'DUPLICATE_SLOT_INDEX');
      } else {
        seenSlotIndexes.add(slot.slotIndex);
      }
      if (!SEMANTIC_SURFACE_TYPES.includes(slot.semanticSurfaceType)) {
        fail(`${path}.semanticSurfaceType`, 'not in the shared surface enumeration', 'ENUM_OUT_OF_RANGE');
      }
      if (!UV_LAYOUT_TYPES.includes(slot.uvLayoutType)) {
        fail(`${path}.uvLayoutType`, 'not in the shared UV layout enumeration', 'ENUM_OUT_OF_RANGE');
      }
      if (!isPlainObject(slot.textures)) {
        fail(`${path}.textures`, 'expected object', 'TYPE_OBJECT');
      } else {
        for (const [key, value] of Object.entries(slot.textures)) {
          if (!PASSPORT_TEXTURE_SLOTS.includes(key)) {
            fail(`${path}.textures.${key}`, 'unknown texture slot', 'UNKNOWN_KEY');
          } else if (typeof value !== 'string' || value.length === 0) {
            fail(`${path}.textures.${key}`, 'must be a non-empty relative path', 'INVALID_PATH');
          }
        }
      }
      for (const key of ['roughnessFactor', 'metallicFactor']) {
        const value = slot[key];
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          fail(`${path}.${key}`, 'must be inside [0, 1]', 'VALUE_OUT_OF_RANGE');
        }
      }
    });
  }

  if (typeof passport.contentHash === 'string') {
    const recomputed = contentHash(passport, ['contentHash']);
    if (recomputed !== passport.contentHash) {
      fail('$.contentHash', 'content hash does not match the document', 'CONTENT_HASH_MISMATCH');
    }
  }
  return { ok: errors.length === 0, errors, contentHash: errors.length === 0 ? passport.contentHash : null };
}