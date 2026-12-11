/**
 * Maho Studio - asset library plugin: AI semantic cards.
 *
 * WHY THIS LAYER EXISTS AT ALL
 *   A passport answers "how big is it and what is it made of". A scene agent also asks: what is this
 *   FOR, where may it stand, how must it be turned, and what must never happen to it. Those are not
 *   measurable properties, so they need a different record with a different lifecycle - and one that
 *   says honestly whether a model wrote it or a rule did.
 *
 * WHY SIX PROFILES AND NOT ONE BAG OF OPTIONAL FIELDS
 *   A single flat record makes every field optional in practice, so a light ends up with no unit and
 *   a wall ends up with no front axis. Splitting the shape per profile means the validator can demand
 *   the COMPLETE physical description of that one profile and refuse the card otherwise.
 *
 * WHY A 30-LUMEN CARD CANNOT EXIST
 *   The light envelope is structural, not documentary: `recommendedIntensity` is a mandatory
 *   `{ unitType, min, default, max }` and a local fixture must be Lumens with `min >= 4000` (real
 *   practical and industrial lamps sit at 4,000-12,000 lm). Sun and moon fixtures are forced onto
 *   Lux. A card claiming a 30 lm lamp therefore cannot pass validation at all, whatever produced it.
 *
 * WHAT WAS CUT FROM THE VERSION THIS REPLACES
 *   The booth-rendered preview was the only engine dependency in this module's history. Cards now
 *   carry `previewSourceType` inherited from the passport (`BrowserRendered` / `Missing`) and never
 *   reference a stored image, so the same card works with or without any particular renderer.
 */

import { PgpError, contentHash, isPlainObject } from '../../../src/core/canonical.mjs';
import { PREVIEW_SOURCE_TYPES, PLACEMENT_SURFACE_TYPES } from './taxonomy.mjs';

/** Schema identifier of one semantic card. */
export const SEMANTIC_CARD_SCHEMA = 'maho.asset_library.semantic_card/v1';

/** Schema version of one semantic card. */
export const SEMANTIC_CARD_SCHEMA_VERSION = 1;

/** The six physical shapes a library entry can take in a level. */
export const SEMANTIC_PROFILE_TYPES = Object.freeze([
  'StaticProp',
  'SurfaceMaterial',
  'LightRig',
  'Foliage',
  'VfxEffect',
  'SurfaceDecal',
]);

/** The one profile object each `semanticProfileType` requires; the others must be absent. */
export const SEMANTIC_PROFILE_FIELD_BY_TYPE = Object.freeze({
  StaticProp: 'staticPropProfile',
  SurfaceMaterial: 'materialProfile',
  LightRig: 'lightProfile',
  Foliage: 'foliageProfile',
  VfxEffect: 'vfxProfile',
  SurfaceDecal: 'decalProfile',
});

/** Who produced the semantics. */
export const ANNOTATION_SOURCE_TYPES = Object.freeze(['Heuristic', 'MultimodalVlm']);

/** Photometric units a light profile may declare. */
export const LIGHT_UNIT_TYPES = Object.freeze(['Lumens', 'Lux']);

/** How a fixture may be mounted. */
export const MOUNT_POLICY_TYPES = Object.freeze(['CeilingHang', 'WallBracket', 'FloorStand', 'Pole', 'FreeFloating']);

/** The minimum a local practical fixture must be rated at, in lumens. */
export const LOCAL_LIGHT_MIN_LUMENS = 4000;

/** How an entry relates to its neighbours in the source scene. */
export const CO_OCCURRENCE_RELATION_TYPES = Object.freeze([
  'Adjacent',
  'Facing',
  'Supporting',
  'Container',
  'Companion',
]);

/** Raised when a card is structurally invalid. */
export class SemanticCardError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'SemanticCardError',
      code: options.code ?? 'SEMANTIC_CARD_ERROR',
      details: options.details ?? {},
    });
    this.name = 'SemanticCardError';
  }
}

/**
 * Decide which physical shape an entry takes.
 *
 * `SurfaceMaterial` is only ever produced on explicit request: a material is not a library entry, so
 * a surface card exists for the case where a caller deliberately describes a large terrain or
 * environment surface, not for a bare material asset.
 *
 * @param {object} passport
 * @param {string} [requestedProfileType]
 * @returns {string}
 */
export function inferProfileType(passport, requestedProfileType) {
  if (SEMANTIC_PROFILE_TYPES.includes(requestedProfileType)) {
    return requestedProfileType;
  }
  if (passport.categoryType === 'Lighting') {
    return 'LightRig';
  }
  if (passport.categoryType === 'Decals') {
    return 'SurfaceDecal';
  }
  if (passport.categoryType === 'Foliage') {
    return 'Foliage';
  }
  return 'StaticProp';
}

/**
 * Build the heuristic baseline card for one passport.
 *
 * Everything measurable comes from the passport; everything judged is derived by a stated rule and
 * recorded as `Heuristic`. This is the card a multimodal pass may later refine - it never is one by
 * accident.
 *
 * @param {object} passport a clean passport
 * @param {{ profileType?: string }} [options]
 * @returns {object}
 */
export function buildBaselineSemanticCard(passport, options = {}) {
  if (!isPlainObject(passport)) {
    throw new SemanticCardError('buildBaselineSemanticCard requires a passport object', {
      code: 'INVALID_ARGUMENT',
    });
  }
  const semanticProfileType = inferProfileType(passport, options.profileType);
  const height = Number(passport.geometry?.sizeMeters?.[1] ?? 0);
  const footprint = [
    Number(passport.geometry?.sizeMeters?.[0] ?? 0),
    Number(passport.geometry?.sizeMeters?.[2] ?? 0),
  ];

  const card = {
    schemaType: SEMANTIC_CARD_SCHEMA,
    schemaVersion: SEMANTIC_CARD_SCHEMA_VERSION,
    assetId: passport.assetId,
    assetName: passport.assetName,
    semanticProfileType,
    annotationSourceType: 'Heuristic',
    previewSourceType: PREVIEW_SOURCE_TYPES.includes(passport.preview?.previewSourceType)
      ? passport.preview.previewSourceType
      : 'Missing',
    purpose: describePurpose(passport, semanticProfileType),
    placement: {
      placementSurfaceType: PLACEMENT_SURFACE_TYPES.includes(passport.placementSurfaceType)
        ? passport.placementSurfaceType
        : 'Floor',
      frontAxisType: passport.frontAxisType,
      snapPolicyType: passport.placementSurfaceType === 'Wall' ? 'WallSnap' : 'GroundSnap',
    },
    avoidMistakes: deriveAvoidMistakes(passport, semanticProfileType, height),
    coOccurrence: [],
    [SEMANTIC_PROFILE_FIELD_BY_TYPE[semanticProfileType]]: buildProfile(
      passport,
      semanticProfileType,
      height,
      footprint,
    ),
  };
  card.contentHash = contentHash(card, ['contentHash']);
  return card;
}

function describePurpose(passport, semanticProfileType) {
  const subCategory = String(passport.subCategory ?? 'asset').toLowerCase();
  switch (semanticProfileType) {
    case 'LightRig':
      return `A ${subCategory} fixture that lights the space it is mounted in.`;
    case 'SurfaceDecal':
      return `A projected ${subCategory} marking applied onto an existing surface.`;
    case 'Foliage':
      return `A ${subCategory} cluster used to break up open ground and sightlines.`;
    case 'SurfaceDecal':
      return `A projected ${subCategory} marking.`;
    default:
      return `A ${subCategory} object that occupies floor or wall space.`;
  }
}

function deriveAvoidMistakes(passport, semanticProfileType, height) {
  const mistakes = [];
  if (semanticProfileType === 'StaticProp') {
    if (height > 1.4) {
      mistakes.push('Do not place inside a corridor narrower than its footprint.');
    }
    mistakes.push('Do not sink the entry below the floor: use the bottom-center offset, not the pivot.');
  }
  if (semanticProfileType === 'LightRig') {
    mistakes.push('Do not place a local fixture inside a wall or above the ceiling plane.');
  }
  if (semanticProfileType === 'Foliage') {
    mistakes.push('Do not scatter on a slope steeper than the ground snap tolerance.');
  }
  if (passport.placementSurfaceType === 'Wall') {
    mistakes.push('Do not place on the floor: this entry is authored against a wall.');
  }
  return mistakes;
}

function buildProfile(passport, semanticProfileType, height, footprint) {
  switch (semanticProfileType) {
    case 'StaticProp':
      return {
        coverType: height >= 1.75 ? 'FullCover' : height >= 1.0 ? 'CrouchCover' : 'None',
        sightBlocking: height >= 1.75,
        footprintMeters: footprint,
      };
    case 'SurfaceMaterial':
      return {
        physicalSurfaceType: passport.slots?.[0]?.semanticSurfaceType ?? 'Concrete',
        tileSizeMeters: 2,
        receiverRoleTypes: ['Ground', 'Wall'],
      };
    case 'LightRig':
      return {
        recommendedIntensity: {
          unitType: 'Lumens',
          min: LOCAL_LIGHT_MIN_LUMENS,
          default: 6000,
          max: 12000,
        },
        mountPolicyType: passport.placementSurfaceType === 'Ceiling' ? 'CeilingHang' : 'Pole',
        colorTemperatureKelvin: 4000,
      };
    case 'Foliage':
      return {
        stratumType: height >= 4 ? 'Canopy' : height >= 1 ? 'Shrub' : 'Ground',
        biomeType: 'Temperate',
        permeability: height >= 4 ? 'Partial' : 'Permeable',
      };
    case 'VfxEffect':
      return { lifecycleType: 'Looping', perfTierType: 'Medium' };
    case 'SurfaceDecal':
      return {
        projectionNormalPolicyType: 'SurfaceNormal',
        sizeMeters: footprint,
        targetSurfaceTypes: ['Floor', 'Wall'],
      };
    default:
      throw new SemanticCardError(`unknown semantic profile "${semanticProfileType}"`, {
        code: 'UNKNOWN_PROFILE_TYPE',
      });
  }
}

/**
 * Validate one semantic card, including the profile envelope rules.
 *
 * @param {unknown} card
 * @returns {{ ok: boolean, errors: object[] }}
 */
export function validateSemanticCard(card) {
  const errors = [];
  const fail = (path, message, code = 'INVALID_SEMANTIC_CARD') => errors.push({ path, message, code });
  if (!isPlainObject(card)) {
    return { ok: false, errors: [{ path: '$', message: 'expected object', code: 'TYPE_OBJECT' }] };
  }
  if (card.schemaType !== SEMANTIC_CARD_SCHEMA) {
    fail('$.schemaType', `must be "${SEMANTIC_CARD_SCHEMA}"`, 'SCHEMA_MISMATCH');
  }
  if (card.schemaVersion !== SEMANTIC_CARD_SCHEMA_VERSION) {
    fail('$.schemaVersion', `must be ${SEMANTIC_CARD_SCHEMA_VERSION}`, 'SCHEMA_VERSION_MISMATCH');
  }
  if (!SEMANTIC_PROFILE_TYPES.includes(card.semanticProfileType)) {
    fail('$.semanticProfileType', `must be one of ${SEMANTIC_PROFILE_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
    return { ok: false, errors };
  }
  if (!ANNOTATION_SOURCE_TYPES.includes(card.annotationSourceType)) {
    fail('$.annotationSourceType', `must be one of ${ANNOTATION_SOURCE_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
  }
  if (typeof card.purpose !== 'string' || card.purpose.length < 8) {
    fail('$.purpose', 'must state the purpose in at least a short sentence', 'INVALID_STRING');
  }
  if (!Array.isArray(card.avoidMistakes)) {
    fail('$.avoidMistakes', 'must be an array of strings', 'INVALID_ARRAY');
  }
  if (!Array.isArray(card.coOccurrence)) {
    fail('$.coOccurrence', 'must be an array', 'INVALID_ARRAY');
  } else {
    card.coOccurrence.forEach((record, index) => {
      if (!CO_OCCURRENCE_RELATION_TYPES.includes(record?.relationType)) {
        fail(`$.coOccurrence[${index}].relationType`, 'not in the relation enumeration', 'ENUM_OUT_OF_RANGE');
      }
    });
  }

  const requiredField = SEMANTIC_PROFILE_FIELD_BY_TYPE[card.semanticProfileType];
  for (const [profileType, field] of Object.entries(SEMANTIC_PROFILE_FIELD_BY_TYPE)) {
    const present = Object.hasOwn(card, field);
    if (field === requiredField && !present) {
      fail(`$.${field}`, `a ${profileType} card must carry "${field}"`, 'PROFILE_FIELD_MISSING');
    }
    if (field !== requiredField && present) {
      fail(`$.${field}`, `a ${card.semanticProfileType} card must NOT carry "${field}"`, 'PROFILE_FIELD_UNEXPECTED');
    }
  }

  if (requiredField === 'lightProfile' && isPlainObject(card.lightProfile)) {
    const envelope = card.lightProfile.recommendedIntensity;
    if (!isPlainObject(envelope)) {
      fail('$.lightProfile.recommendedIntensity', 'a light must declare an intensity envelope', 'LIGHT_ENVELOPE_MISSING');
    } else {
      const { unitType, min, default: defaultValue, max } = envelope;
      if (!LIGHT_UNIT_TYPES.includes(unitType)) {
        fail('$.lightProfile.recommendedIntensity.unitType', `must be one of ${LIGHT_UNIT_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
      }
      for (const key of ['min', 'default', 'max']) {
        if (!Number.isFinite(envelope[key])) {
          fail(`$.lightProfile.recommendedIntensity.${key}`, 'must be a finite number', 'INVALID_NUMBER');
        }
      }
      if (Number.isFinite(min) && Number.isFinite(defaultValue) && Number.isFinite(max)) {
        if (!(min <= defaultValue && defaultValue <= max)) {
          fail('$.lightProfile.recommendedIntensity', 'must satisfy min <= default <= max', 'LIGHT_ENVELOPE_INCONSISTENT');
        }
        // The candle rule: a local fixture rated below real practical lamp output cannot ship.
        if (unitType === 'Lumens' && min < LOCAL_LIGHT_MIN_LUMENS) {
          fail(
            '$.lightProfile.recommendedIntensity.min',
            `a local practical fixture must be rated at least ${LOCAL_LIGHT_MIN_LUMENS} lm`,
            'LIGHT_UNDERSPECIFIED',
          );
        }
        if (unitType === 'Lux' && min < 1000) {
          fail(
            '$.lightProfile.recommendedIntensity.min',
            'a sun or moon fixture expressed in Lux must be rated at least 1000 lx',
            'LIGHT_UNDERSPECIFIED',
          );
        }
      }
    }
    if (!MOUNT_POLICY_TYPES.includes(card.lightProfile.mountPolicyType)) {
      fail('$.lightProfile.mountPolicyType', `must be one of ${MOUNT_POLICY_TYPES.join('|')}`, 'ENUM_OUT_OF_RANGE');
    }
    if (!Number.isFinite(card.lightProfile.colorTemperatureKelvin)) {
      fail('$.lightProfile.colorTemperatureKelvin', 'must be a finite number', 'INVALID_NUMBER');
    }
  }

  if (requiredField === 'staticPropProfile' && isPlainObject(card.staticPropProfile)) {
    if (!['None', 'CrouchCover', 'FullCover'].includes(card.staticPropProfile.coverType)) {
      fail('$.staticPropProfile.coverType', 'not in the cover enumeration', 'ENUM_OUT_OF_RANGE');
    }
    if (!Array.isArray(card.staticPropProfile.footprintMeters) || card.staticPropProfile.footprintMeters.length !== 2) {
      fail('$.staticPropProfile.footprintMeters', 'must be two numbers', 'INVALID_VECTOR');
    }
  }

  if (typeof card.contentHash === 'string') {
    const recomputed = contentHash(card, ['contentHash']);
    if (recomputed !== card.contentHash) {
      fail('$.contentHash', 'content hash does not match the card', 'CONTENT_HASH_MISMATCH');
    }
  }
  return { ok: errors.length === 0, errors };
}