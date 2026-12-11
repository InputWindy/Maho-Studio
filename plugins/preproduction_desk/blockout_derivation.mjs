/**
 * Maho Studio - pre-production desk plugin: desk + intent contract -> blockout_guideline/v1.
 *
 * POSITION IN THE PIPELINE
 *   `desk -> intent_contract -> blockout_guideline/v1 -> pgp.stage1.blockout_synthesize`.
 *   This module owns the last arrow and nothing else: it emits the frozen IR, never geometry,
 *   materials or operator calls. The document it returns passes `validateBlockoutGuideline()` and
 *   is consumed by Stage 1 exactly like the hand-authored `createSampleBlockoutGuideline()`.
 *
 * THE EIGHT MAPPING RULES, AND WHERE EACH ONE LIVES
 *   1. guidelineId         <- 'guideline_' + deskId minus its 'desk_' prefix     buildGuidelineId
 *   2. styleType           <- desk.styleType, a member of STYLE_TYPES            deriveBlockoutGuideline
 *   3. designSpineNotes    <- blueprint notes plus one 'Pillar: <statement>' per
 *                             contract pillar, <= 64 notes of <= 400 characters  buildDesignSpineNotes
 *   4. worldBoundsMeters   <- blueprint world bounds, copied                     deriveBlockoutGuideline
 *   5. biomePlans[]        <- one plan per biomeRegion                          buildBiomePlan
 *   6. assetLibraryAssetIds<- empty unless the desk names assets                collectAssetIds
 *   7. microAreaFanoutRange / maxDepth <- schema-shaped defaults                DEFAULT_*
 *   8. hard refusals       <- CONTRACT_REQUIRED / NO_BIOME_REGION /
 *                             REGION_NAME_NOT_IDENTIFIABLE / REGION_ID_COLLISION deriveBlockoutGuideline
 *
 * WHY THE SCHEMA DEFAULTS ARE WHAT THEY ARE
 *   `microAreaFanoutRange` is checked as a two-entry vector of POSITIVE numbers that must then be
 *   INTEGERS satisfying 1 <= min <= max <= 8, and `maxDepth` as an integer in 1..3. The defaults
 *   are therefore [2, 4] and 2: a fanout a human can still read as one level, and the smallest
 *   depth at which Stage 1 emits the biome partition *and* its sub-zones (it only builds sub-zones
 *   when `maxDepth >= 2`) while never descending into the micro-area ring this desk cannot author.
 *
 * THE SLUG RULE (defined once, in `toIdentifierSlug`)
 *   lowercase -> every run of characters outside [a-z0-9] becomes '_' -> strip leading/trailing
 *   '_' -> truncate to the namespace's ceiling -> if the result is empty or starts with a digit,
 *   prefix 'r_'. It maps region names ('biome_' + slug) and landmark names ('landmark_' + slug),
 *   so a region and a landmark that share a name still land in different namespaces. Two different
 *   region names that slug to the same id are refused (REGION_ID_COLLISION): silently merging two
 *   biomes into one plan produces a world the desk never agreed to, which is strictly worse than
 *   refusing to emit.
 *
 * WHY AN INVALID DESK IS REFUSED AND NEVER THROWN
 *   A refusal is a document-level answer a caller can show to a human next to the desk that caused
 *   it. An exception would have to be caught at one specific seam and would discard the rest of the
 *   diagnosis. So the only throw here is a non-object argument (a programming error, not a desk
 *   error); every other problem - including the ones the desk validator should already have caught -
 *   comes back as a refusal with `guideline: null`.
 *
 * HARD VERSUS INFORMATIONAL REFUSALS
 *   A refusal emitted while `guideline !== null` is INFORMATIONAL: the document is valid and
 *   usable, but something was normalised (a direction defaulted, a note truncated, a note lost to
 *   the 64-note ceiling). Treating every refusal as fatal discards usable guidelines; treating none
 *   as fatal silently accepts normalisation. Either way the caller can tell the two apart by code,
 *   and every refusal carries `deskContentHash` so it traces back to one desk revision.
 */

import { containsMachinePath, contentHash, isPlainObject } from '../../src/core/canonical.mjs';
import {
  BIOME_TYPES,
  BLOCKOUT_GUIDELINE_SCHEMA,
  DIRECTION_TYPES,
  PGP_SCHEMA_VERSION,
  STYLE_TYPES,
  TRAVERSAL_INTENT_TYPES,
  validateBlockoutGuideline,
} from '../../src/core/ir_schemas.mjs';

/* ------------------------------------------------------------------------- */
/* Error type                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Thrown only for a non-object argument. Every desk-level problem is a refusal, not an exception.
 */
export class BlockoutDerivationError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'BlockoutDerivationError';
    this.code = options.code ?? 'BLOCKOUT_DERIVATION_ERROR';
    this.details = options.details ?? null;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, details: this.details };
  }
}

/* ------------------------------------------------------------------------- */
/* Frozen bounds                                                              */
/* ------------------------------------------------------------------------- */

/** The ten keys of `maho.pgp.blockout_guideline/v1`, in schema order. */
export const BLOCKOUT_GUIDELINE_KEY_LIST = Object.freeze([
  'schemaType',
  'schemaVersion',
  'guidelineId',
  'styleType',
  'designSpineNotes',
  'worldBoundsMeters',
  'biomePlans',
  'assetLibraryAssetIds',
  'microAreaFanoutRange',
  'maxDepth',
]);

/** Fanout the desk proposes for Stage 1 micro-area authoring (Stage 1 does not consume it yet). */
export const DEFAULT_MICRO_AREA_FANOUT_RANGE = Object.freeze([2, 4]);

/** How many region levels Stage 1 may build: world + biome + sub-zone, no micro-area ring. */
export const DEFAULT_MAX_DEPTH = 2;

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_]*$/;
const IDENTIFIER_MAX_CHARS = 160;
const DESK_ID_PREFIX = 'desk_';
const GUIDELINE_ID_PREFIX = 'guideline_';
const REGION_ID_PREFIX = 'biome_';
const LANDMARK_ID_PREFIX = 'landmark_';
const FALLBACK_GUIDELINE_SLUG = 'desk';

const SLUG_MAX_CHARS = 64;
const REGION_SLUG_MAX_CHARS = SLUG_MAX_CHARS - REGION_ID_PREFIX.length;
const LANDMARK_SLUG_MAX_CHARS = SLUG_MAX_CHARS - LANDMARK_ID_PREFIX.length;

const MAX_BIOME_PLANS = 64;
const MAX_NEIGHBOUR_IDS = 32;
const MAX_LANDMARK_TARGETS = 64;
const MAX_ASSET_LIBRARY_ASSET_IDS = 512;
const MAX_DESIGN_SPINE_NOTES = 64;
const MAX_DESIGN_SPINE_NOTE_CHARS = 400;

/**
 * `SceneHierarchyIR` caps `regionName` at 120 characters and Stage 1 names every sub-zone
 * `<regionName> Sub-zone <n>`, whose longest suffix is 11 characters. A biome name therefore keeps
 * 11 characters of headroom so a desk region name can never make the Stage 1 scene unbuildable.
 */
const SCENE_REGION_NAME_MAX_CHARS = 120;
const STAGE1_SUB_ZONE_SUFFIX_MAX_CHARS = ' Sub-zone 8'.length;
const BIOME_REGION_NAME_MAX_CHARS = SCENE_REGION_NAME_MAX_CHARS - STAGE1_SUB_ZONE_SUFFIX_MAX_CHARS;

const WORLD_BOUNDS_MAX_METERS = 20000;
const CENTER_AXIS_MAX_ABS_METERS = 1e7;
const RADIUS_METERS_MIN = 1;
const RADIUS_METERS_MAX = 50000;
const BLEND_BUFFER_METERS_MAX = 500;
const SUB_ZONE_COUNT_MIN = 1;
const SUB_ZONE_COUNT_MAX = 8;

const DEFAULT_ENTRY_DIRECTIONS = Object.freeze(['South']);
const DEFAULT_EXIT_DIRECTIONS = Object.freeze(['North']);
const DEFAULT_TRAVERSAL_INTENT_TYPE = 'LinearTraverse';

/* ------------------------------------------------------------------------- */
/* Refusal vocabulary                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Refusals that make the document unusable: when one of these fires the answer is
 * `{ guideline: null, refusals }` and no partial document is ever emitted.
 */
export const HARD_BLOCKOUT_REFUSAL_CODE_TYPES = Object.freeze([
  'DESK_REQUIRED',
  'CONTRACT_REQUIRED',
  'NO_BIOME_REGION',
  'STYLE_TYPE_INVALID',
  'WORLD_BOUNDS_UNUSABLE',
  'BIOME_PLAN_LIMIT_EXCEEDED',
  'REGION_NAME_NOT_IDENTIFIABLE',
  'REGION_NAME_INVALID',
  'BIOME_REGION_UNUSABLE',
  'REGION_ID_COLLISION',
  'NEIGHBOUR_UNRESOLVED',
  'NEIGHBOUR_LIMIT_EXCEEDED',
  'GUIDELINE_SELF_CHECK_FAILED',
]);

/**
 * Refusals that only report a normalisation. The guideline is still emitted and still valid.
 */
export const INFORMATIONAL_BLOCKOUT_REFUSAL_CODE_TYPES = Object.freeze([
  'GUIDELINE_ID_DERIVED',
  'REGION_NAME_TRUNCATED',
  'DESIGN_SPINE_NOTES_IGNORED',
  'DESIGN_SPINE_NOTE_EMPTY',
  'DESIGN_SPINE_NOTE_TRUNCATED',
  'DESIGN_SPINE_NOTE_REJECTED',
  'DESIGN_SPINE_OVERFLOW',
  'DESIGN_SPINE_SYNTHESIZED',
  'CONTRACT_PILLARS_ABSENT',
  'PILLAR_STATEMENT_EMPTY',
  'FLOW_DIRECTION_REJECTED',
  'FLOW_DIRECTIONS_DEFAULTED',
  'TRAVERSAL_INTENT_DEFAULTED',
  'LANDMARK_NAME_NOT_IDENTIFIABLE',
  'LANDMARK_TARGET_LIMIT',
  'ASSET_ID_REJECTED',
  'ASSET_ID_LIMIT',
]);

const HARD_REFUSAL_CODE_SET = new Set(HARD_BLOCKOUT_REFUSAL_CODE_TYPES);

/* ------------------------------------------------------------------------- */
/* Small predicates                                                           */
/* ------------------------------------------------------------------------- */

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isIdentifier(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= IDENTIFIER_MAX_CHARS &&
    IDENTIFIER_PATTERN.test(value)
  );
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** Copy a two-axis vector, or `null` when it is not two finite numbers of sane magnitude. */
function readVector2(value) {
  if (!Array.isArray(value) || value.length !== 2) {
    return null;
  }
  const [x, z] = value;
  if (!isFiniteNumber(x) || !isFiniteNumber(z)) {
    return null;
  }
  if (Math.abs(x) > CENTER_AXIS_MAX_ABS_METERS || Math.abs(z) > CENTER_AXIS_MAX_ABS_METERS) {
    return null;
  }
  return [x, z];
}

function readVector3(value) {
  if (!Array.isArray(value) || value.length !== 3) {
    return null;
  }
  const [x, y, z] = value;
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) {
    return null;
  }
  if (x <= 0 || y <= 0 || z <= 0) {
    return null;
  }
  if (x > WORLD_BOUNDS_MAX_METERS || y > WORLD_BOUNDS_MAX_METERS || z > WORLD_BOUNDS_MAX_METERS) {
    return null;
  }
  return [x, y, z];
}

/**
 * Refusals travel with desk content, so a string that looks like a machine path is never echoed
 * back: a refusal may end up in a report that is written next to the project, and this repository
 * forbids machine-specific absolute paths in anything it stores.
 */
function safeLabel(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  return containsMachinePath(value) ? null : value;
}

/* ------------------------------------------------------------------------- */
/* The slug rule (defined once, used for regions and landmarks)               */
/* ------------------------------------------------------------------------- */

/**
 * Map a human-readable name onto a frozen-schema identifier.
 *
 * lowercase -> every run of characters outside [a-z0-9] becomes '_' -> strip leading/trailing '_'
 * -> truncate to `maxChars` -> prefix 'r_' when the result is empty or starts with a digit.
 * Returns '' when nothing but punctuation/unidentifiable script survived, which is the caller's
 * signal that the name cannot be mapped at all.
 *
 * The ceiling is applied AFTER the 'r_' prefix so an emitted id never exceeds `maxChars`.
 */
export function toIdentifierSlug(value, maxChars = SLUG_MAX_CHARS) {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : SLUG_MAX_CHARS;
  const text = typeof value === 'string' ? value : '';
  const scrubbed = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const candidate = scrubbed.slice(0, limit).replace(/^_+|_+$/g, '');
  if (candidate.length === 0) {
    return '';
  }
  if (/^[0-9]/.test(candidate)) {
    return `r_${candidate}`.slice(0, limit).replace(/_+$/g, '');
  }
  return candidate;
}

/* ------------------------------------------------------------------------- */
/* designSpineNotes                                                           */
/* ------------------------------------------------------------------------- */

function truncateSpineNote(text) {
  return text.length > MAX_DESIGN_SPINE_NOTE_CHARS
    ? text.slice(0, MAX_DESIGN_SPINE_NOTE_CHARS)
    : text;
}

/**
 * Rule 3: blueprint notes first, then one 'Pillar: <statement>' note per committed contract
 * pillar. Empty, unreadable or longer-than-400 notes are handled individually; the list as a whole
 * is capped at 64 entries, and the schema requires at least one note, so a desk that declared
 * nothing still gets one honest synthetic note instead of an unbuildable document.
 */
function buildDesignSpineNotes(blueprint, contract, push) {
  const notes = [];
  const declaredNotes = blueprint?.designSpineNotes;
  if (Array.isArray(declaredNotes)) {
    for (let index = 0; index < declaredNotes.length; index += 1) {
      const declared = declaredNotes[index];
      if (!isNonEmptyString(declared)) {
        push('DESIGN_SPINE_NOTE_EMPTY', 'a design spine note must be a non-empty string and was dropped', {
          noteIndex: index,
        });
        continue;
      }
      if (containsMachinePath(declared)) {
        push(
          'DESIGN_SPINE_NOTE_REJECTED',
          'a design spine note carried a machine-specific absolute path and was dropped',
          { noteIndex: index },
        );
        continue;
      }
      const note = truncateSpineNote(declared);
      if (note.length !== declared.length) {
        push('DESIGN_SPINE_NOTE_TRUNCATED', 'a design spine note exceeded 400 characters and was truncated', {
          noteIndex: index,
          declaredLength: declared.length,
          keptLength: note.length,
        });
      }
      notes.push(note);
    }
  } else if (declaredNotes !== undefined && declaredNotes !== null) {
    push('DESIGN_SPINE_NOTES_IGNORED', 'blueprint designSpineNotes is not an array and was ignored', {
      receivedType: typeof declaredNotes,
    });
  }

  if (contract !== null && contract !== undefined) {
    const pillars = contract.experiencePillars;
    if (!Array.isArray(pillars)) {
      push('CONTRACT_PILLARS_ABSENT', 'the contract declares no experiencePillars array', {
        receivedType: typeof pillars,
      });
    } else {
      for (let index = 0; index < pillars.length; index += 1) {
        const pillar = pillars[index];
        const statement = isPlainObject(pillar) ? pillar.statement : null;
        if (!isNonEmptyString(statement)) {
          push('PILLAR_STATEMENT_EMPTY', 'a contract pillar has no statement and contributed no note', {
            pillarIndex: index,
            pillarId: isPlainObject(pillar) ? safeLabel(pillar.pillarId) : null,
          });
          continue;
        }
        const rawNote = `Pillar: ${statement}`;
        const note = truncateSpineNote(rawNote);
        if (note.length !== rawNote.length) {
          push('DESIGN_SPINE_NOTE_TRUNCATED', 'a pillar note exceeded 400 characters and was truncated', {
            pillarIndex: index,
            declaredLength: rawNote.length,
            keptLength: note.length,
          });
        }
        notes.push(note);
      }
    }
  }

  if (notes.length > MAX_DESIGN_SPINE_NOTES) {
    push('DESIGN_SPINE_OVERFLOW', 'design spine notes exceeded 64 entries and the tail was dropped', {
      declaredNoteCount: notes.length,
      keptNoteCount: MAX_DESIGN_SPINE_NOTES,
    });
    notes.length = MAX_DESIGN_SPINE_NOTES;
  }

  if (notes.length === 0) {
    push(
      'DESIGN_SPINE_SYNTHESIZED',
      'the desk declared no usable design spine note and no pillar, so one neutral note was synthesized',
      { declaredNoteCount: 0, pillarCount: 0 },
    );
    notes.push(
      'Desk: no design spine note and no committed pillar were available, so this blockout follows the desk world blueprint alone.',
    );
  }

  return notes;
}

/* ------------------------------------------------------------------------- */
/* guidelineId                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Rule 1: 'guideline_' + deskId without its 'desk_' prefix. A desk whose id cannot be carried over
 * verbatim still gets a legal, deterministic id built from the same slug rule.
 */
function buildGuidelineId(desk, push) {
  const deskId = typeof desk.deskId === 'string' ? desk.deskId : '';
  const core = deskId.startsWith(DESK_ID_PREFIX) ? deskId.slice(DESK_ID_PREFIX.length) : deskId;
  if (core.length > 0) {
    const candidate = `${GUIDELINE_ID_PREFIX}${core}`;
    if (isIdentifier(candidate)) {
      return candidate;
    }
  }
  const fallbackCore =
    toIdentifierSlug(core) ||
    toIdentifierSlug(desk.projectName) ||
    FALLBACK_GUIDELINE_SLUG;
  push('GUIDELINE_ID_DERIVED', 'the desk id could not be carried into guidelineId verbatim', {
    deskId: safeLabel(deskId),
    projectName: safeLabel(desk.projectName),
    appliedGuidelineId: `${GUIDELINE_ID_PREFIX}${fallbackCore}`,
  });
  return `${GUIDELINE_ID_PREFIX}${fallbackCore}`;
}

/* ------------------------------------------------------------------------- */
/* rough3cFlowIntent helpers                                                  */
/* ------------------------------------------------------------------------- */

function normaliseDirections(rawValue, fallback, field, regionName, push) {
  const seen = new Set();
  const values = [];
  let rejectedCount = 0;
  if (Array.isArray(rawValue)) {
    for (const entry of rawValue) {
      if (typeof entry !== 'string' || !DIRECTION_TYPES.includes(entry)) {
        rejectedCount += 1;
        continue;
      }
      if (seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      values.push(entry);
    }
  }
  if (rejectedCount > 0) {
    push('FLOW_DIRECTION_REJECTED', 'a declared flow direction was not in DIRECTION_TYPES and was dropped', {
      regionName: safeLabel(regionName),
      field,
      rejectedCount,
    });
  }
  if (values.length === 0) {
    push('FLOW_DIRECTIONS_DEFAULTED', 'a flow direction list had no usable entry and was defaulted', {
      regionName: safeLabel(regionName),
      field,
      applied: [...fallback],
    });
    return [...fallback];
  }
  return values;
}

function normaliseTraversalIntent(rawValue, regionName, push) {
  if (typeof rawValue === 'string' && TRAVERSAL_INTENT_TYPES.includes(rawValue)) {
    return rawValue;
  }
  push('TRAVERSAL_INTENT_DEFAULTED', 'the traversal intent was missing or unknown and was defaulted', {
    regionName: safeLabel(regionName),
    declared: typeof rawValue === 'string' ? rawValue : null,
    applied: DEFAULT_TRAVERSAL_INTENT_TYPE,
  });
  return DEFAULT_TRAVERSAL_INTENT_TYPE;
}

function normaliseLandmarkTargets(rawValue, regionName, push) {
  const targets = [];
  const seen = new Set();
  if (!Array.isArray(rawValue)) {
    if (rawValue !== undefined && rawValue !== null) {
      push('LANDMARK_NAME_NOT_IDENTIFIABLE', 'landmarkNames is not an array and no landmark target was kept', {
        regionName: safeLabel(regionName),
        receivedType: typeof rawValue,
      });
    }
    return targets;
  }
  for (let index = 0; index < rawValue.length; index += 1) {
    const entry = rawValue[index];
    if (typeof entry !== 'string') {
      push('LANDMARK_NAME_NOT_IDENTIFIABLE', 'a landmark name was not a string and was dropped', {
        regionName: safeLabel(regionName),
        landmarkPosition: index,
      });
      continue;
    }
    const slug = toIdentifierSlug(entry, LANDMARK_SLUG_MAX_CHARS);
    if (slug.length === 0) {
      push('LANDMARK_NAME_NOT_IDENTIFIABLE', 'a landmark name produced an empty slug and was dropped', {
        regionName: safeLabel(regionName),
        landmarkPosition: index,
        landmarkName: safeLabel(entry),
      });
      continue;
    }
    const target = `${LANDMARK_ID_PREFIX}${slug}`;
    if (seen.has(target)) {
      continue;
    }
    seen.add(target);
    targets.push(target);
  }
  if (targets.length > MAX_LANDMARK_TARGETS) {
    push('LANDMARK_TARGET_LIMIT', 'a region declared more than 64 landmark targets and the tail was dropped', {
      regionName: safeLabel(regionName),
      declaredCount: targets.length,
      keptCount: MAX_LANDMARK_TARGETS,
    });
    targets.length = MAX_LANDMARK_TARGETS;
  }
  return targets;
}

/* ------------------------------------------------------------------------- */
/* One biome region -> one biome plan                                         */
/* ------------------------------------------------------------------------- */

/**
 * Rule 5: one `biomePlans[]` entry per `worldBlueprint.biomeRegions[]` entry.
 *
 * Returns the draft plan, or `null` after pushing the refusals that explain why this region cannot
 * become a plan. Nothing is clamped or invented: a region whose numbers sit outside the frozen
 * schema is refused, because a clamped radius is a biome the desk never agreed to.
 */
function buildBiomePlan(rawRegion, regionIndex, push) {
  if (!isPlainObject(rawRegion)) {
    push('BIOME_REGION_UNUSABLE', 'a biome region is not a plain object', {
      regionIndex,
      fields: ['$'],
    });
    return null;
  }

  const sourceName = rawRegion.regionName;
  const slug = toIdentifierSlug(typeof sourceName === 'string' ? sourceName : '', REGION_SLUG_MAX_CHARS);
  if (typeof sourceName !== 'string' || sourceName.length === 0 || slug.length === 0) {
    push('REGION_NAME_NOT_IDENTIFIABLE', 'a region name cannot be mapped onto an identifier', {
      regionIndex,
      regionName: safeLabel(sourceName),
      receivedType: typeof sourceName,
    });
    return null;
  }

  const fields = [];
  if (!isNonEmptyString(rawRegion.biomeType) || !BIOME_TYPES.includes(rawRegion.biomeType)) {
    fields.push('biomeType');
  }
  const centerXZ = readVector2(rawRegion.centerXZ);
  if (centerXZ === null) {
    fields.push('centerXZ');
  }
  const radiusMeters = rawRegion.radiusMeters;
  if (
    !isFiniteNumber(radiusMeters) ||
    radiusMeters < RADIUS_METERS_MIN ||
    radiusMeters > RADIUS_METERS_MAX
  ) {
    fields.push('radiusMeters');
  }
  const blendBufferMeters = rawRegion.blendBufferMeters;
  if (
    !isFiniteNumber(blendBufferMeters) ||
    blendBufferMeters <= 0 ||
    blendBufferMeters > BLEND_BUFFER_METERS_MAX
  ) {
    fields.push('blendBufferMeters');
  }
  const subZoneCount = rawRegion.subZoneCount;
  if (
    !Number.isInteger(subZoneCount) ||
    subZoneCount < SUB_ZONE_COUNT_MIN ||
    subZoneCount > SUB_ZONE_COUNT_MAX
  ) {
    fields.push('subZoneCount');
  }
  /* A missing neighbour list means "no neighbours"; a malformed one is a desk error, not silence. */
  if (rawRegion.neighborRegionNames !== undefined && !Array.isArray(rawRegion.neighborRegionNames)) {
    fields.push('neighborRegionNames');
  }

  if (containsMachinePath(sourceName)) {
    push('REGION_NAME_INVALID', 'a region name carries a machine-specific absolute path', {
      regionIndex,
      regionName: null,
    });
    fields.push('regionName');
  }
  if (fields.length > 0) {
    push(
      'BIOME_REGION_UNUSABLE',
      'a biome region cannot be mapped into a biome plan without inventing values',
      { regionIndex, regionName: safeLabel(sourceName), fields },
    );
    return null;
  }

  let regionName = sourceName;
  if (regionName.length > BIOME_REGION_NAME_MAX_CHARS) {
    regionName = regionName.slice(0, BIOME_REGION_NAME_MAX_CHARS);
    push(
      'REGION_NAME_TRUNCATED',
      'a region name was longer than a scene region name allows and was truncated',
      {
        regionIndex,
        regionName: safeLabel(sourceName),
        declaredLength: sourceName.length,
        keptLength: regionName.length,
      },
    );
  }

  const neighborRegionNames = [];
  const declaredNeighbours = Array.isArray(rawRegion.neighborRegionNames)
    ? rawRegion.neighborRegionNames
    : [];
  for (const neighbour of declaredNeighbours) {
    if (typeof neighbour === 'string' && neighbour.length > 0) {
      neighborRegionNames.push(neighbour);
    }
  }

  return {
    sourceName,
    regionName,
    regionId: `${REGION_ID_PREFIX}${slug}`,
    biomeType: rawRegion.biomeType,
    centerXZ,
    radiusMeters,
    blendBufferMeters,
    subZoneCount,
    neighborRegionNames,
    entryDirections: normaliseDirections(
      rawRegion.entryDirections,
      DEFAULT_ENTRY_DIRECTIONS,
      'entryDirections',
      sourceName,
      push,
    ),
    exitDirections: normaliseDirections(
      rawRegion.exitDirections,
      DEFAULT_EXIT_DIRECTIONS,
      'exitDirections',
      sourceName,
      push,
    ),
    traversalIntentType: normaliseTraversalIntent(rawRegion.traversalIntentType, sourceName, push),
    landmarkVisibilityTargets: normaliseLandmarkTargets(rawRegion.landmarkNames, sourceName, push),
  };
}

/* ------------------------------------------------------------------------- */
/* assetLibraryAssetIds                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Rule 6: the desk names no assets, so the list is empty. If a desk growing this capability later
 * does declare ids (top level or inside the world blueprint), they are deduplicated, validated as
 * schema identifiers and capped. A rejected id is dropped and reported; it never becomes a
 * dangling reference downstream.
 */
function collectAssetIds(desk, blueprint, push) {
  const declared = Array.isArray(desk.assetLibraryAssetIds)
    ? desk.assetLibraryAssetIds
    : Array.isArray(blueprint?.assetLibraryAssetIds)
      ? blueprint.assetLibraryAssetIds
      : [];
  const seen = new Set();
  const assetIds = [];
  for (let index = 0; index < declared.length; index += 1) {
    const entry = declared[index];
    if (!isIdentifier(entry)) {
      push('ASSET_ID_REJECTED', 'a declared asset library id was not a schema identifier and was dropped', {
        assetIndex: index,
        receivedType: typeof entry,
        entry: safeLabel(entry),
      });
      continue;
    }
    if (seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    assetIds.push(entry);
  }
  if (assetIds.length > MAX_ASSET_LIBRARY_ASSET_IDS) {
    push('ASSET_ID_LIMIT', 'more than 512 asset library ids were declared and the tail was dropped', {
      declaredCount: assetIds.length,
      keptCount: MAX_ASSET_LIBRARY_ASSET_IDS,
    });
    assetIds.length = MAX_ASSET_LIBRARY_ASSET_IDS;
  }
  return assetIds;
}

/* ------------------------------------------------------------------------- */
/* Neighbour resolution                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Rule 5 (neighbour half): a desk names neighbours by region name, the schema wants ids, and the
 * validator rejects both unknown ids and self-neighbours. Resolution happens against the plans that
 * were actually produced, so an id can never point at a region this guideline does not declare.
 */
function resolveNeighbourIds(plans, regionIdByName, push) {
  for (const plan of plans) {
    const ids = [];
    const seen = new Set();
    for (const neighbourName of plan.neighborRegionNames) {
      const neighbourId = regionIdByName.get(neighbourName);
      if (neighbourId === undefined) {
        push('NEIGHBOUR_UNRESOLVED', 'a declared neighbour does not resolve inside the produced biome plans', {
          regionName: safeLabel(plan.sourceName),
          neighbourRegionName: safeLabel(neighbourName),
          reason: 'unknown',
        });
        continue;
      }
      if (neighbourId === plan.regionId) {
        push('NEIGHBOUR_UNRESOLVED', 'a region declared itself as its own neighbour', {
          regionName: safeLabel(plan.sourceName),
          neighbourRegionName: safeLabel(neighbourName),
          reason: 'self',
        });
        continue;
      }
      if (seen.has(neighbourId)) {
        continue;
      }
      seen.add(neighbourId);
      ids.push(neighbourId);
    }
    if (ids.length > MAX_NEIGHBOUR_IDS) {
      push('NEIGHBOUR_LIMIT_EXCEEDED', 'a biome plan declares more than 32 neighbours', {
        regionName: safeLabel(plan.sourceName),
        declaredCount: ids.length,
      });
      ids.length = MAX_NEIGHBOUR_IDS;
    }
    plan.neighborRegionIds = ids;
  }
}

/* ------------------------------------------------------------------------- */
/* Derivation                                                                 */
/* ------------------------------------------------------------------------- */

function safeDeskContentHash(desk) {
  try {
    return contentHash(desk);
  } catch {
    return null;
  }
}

/**
 * Derive the frozen `maho.pgp.blockout_guideline/v1` document from a desk and its intent contract.
 *
 * @param {{ desk?: object, contract?: object|null }} request
 * @returns {{ guideline: object|null, refusals: Array<{ code: string, message: string, details: object }> }}
 * @throws {BlockoutDerivationError} when the argument is not a plain object
 */
export function deriveBlockoutGuideline(request) {
  if (!isPlainObject(request)) {
    throw new BlockoutDerivationError(
      'deriveBlockoutGuideline expects a plain object request with desk and contract',
      {
        code: 'INVALID_ARGUMENT',
        details: {
          receivedType: request === null ? 'null' : Array.isArray(request) ? 'array' : typeof request,
        },
      },
    );
  }

  const desk = isPlainObject(request.desk) ? request.desk : null;
  const contract = isPlainObject(request.contract) ? request.contract : null;
  const refusals = [];
  const deskContentHash = desk ? safeDeskContentHash(desk) : null;
  const push = (code, message, details = {}) => {
    refusals.push({ code, message, details: { ...details, deskContentHash } });
  };

  if (!desk) {
    push('DESK_REQUIRED', 'a desk document is required to derive a blockout guideline', {
      receivedType: request.desk === null ? 'null' : typeof request.desk,
    });
    return { guideline: null, refusals };
  }
  if (!contract) {
    push('CONTRACT_REQUIRED', 'an intent contract is required to derive a blockout guideline', {
      receivedType: request.contract === null ? 'null' : typeof request.contract,
    });
  }

  const blueprint = isPlainObject(desk.worldBlueprint) ? desk.worldBlueprint : null;
  const declaredRegions = Array.isArray(blueprint?.biomeRegions) ? blueprint.biomeRegions : [];
  if (declaredRegions.length === 0) {
    push('NO_BIOME_REGION', 'the desk world blueprint declares no biome region', {
      receivedType: Array.isArray(blueprint?.biomeRegions) ? 'array' : typeof blueprint?.biomeRegions,
    });
    return { guideline: null, refusals };
  }
  if (declaredRegions.length > MAX_BIOME_PLANS) {
    push('BIOME_PLAN_LIMIT_EXCEEDED', 'the world blueprint declares more regions than a blockout can carry', {
      declaredCount: declaredRegions.length,
      maxCount: MAX_BIOME_PLANS,
    });
  }

  /* Rule 2: styleType is a closed set, never coerced. */
  const styleType = desk.styleType;
  if (typeof styleType !== 'string' || !STYLE_TYPES.includes(styleType)) {
    push('STYLE_TYPE_INVALID', 'desk.styleType is not a member of STYLE_TYPES', {
      declared: typeof styleType === 'string' ? styleType : null,
      receivedType: typeof styleType,
    });
  }

  /* Rule 4: world bounds are copied, and refused rather than clamped. */
  const worldBoundsMeters = readVector3(blueprint.worldBoundsMeters);
  if (worldBoundsMeters === null) {
    push('WORLD_BOUNDS_UNUSABLE', 'worldBlueprint.worldBoundsMeters is not three positive axes within 20000 metres', {
      receivedType: Array.isArray(blueprint.worldBoundsMeters) ? 'array' : typeof blueprint.worldBoundsMeters,
    });
  }

  /* Rule 3: notes are built even when a hard refusal is already known, so one call diagnoses all. */
  const designSpineNotes = buildDesignSpineNotes(blueprint, contract, push);

  /* Rule 5: regions -> plans, with the identifier collision check done in slug space. */
  const plans = [];
  const regionIdByName = new Map();
  const regionNameById = new Map();
  const regionIndexById = new Map();
  for (let index = 0; index < declaredRegions.length; index += 1) {
    const plan = buildBiomePlan(declaredRegions[index], index, push);
    if (plan === null) {
      continue;
    }
    const ownerName = regionNameById.get(plan.regionId);
    if (ownerName !== undefined) {
      push('REGION_ID_COLLISION', 'two different region names map onto the same biome region id', {
        regionId: plan.regionId,
        regionIndexes: [regionIndexById.get(plan.regionId), index],
        regionNames: [safeLabel(ownerName), safeLabel(plan.sourceName)],
      });
      continue;
    }
    regionIdByName.set(plan.sourceName, plan.regionId);
    regionNameById.set(plan.regionId, plan.sourceName);
    regionIndexById.set(plan.regionId, index);
    plans.push(plan);
  }

  resolveNeighbourIds(plans, regionIdByName, push);

  /* Rule 6 */
  const assetLibraryAssetIds = collectAssetIds(desk, blueprint, push);

  if (refusals.some((refusal) => HARD_REFUSAL_CODE_SET.has(refusal.code))) {
    return { guideline: null, refusals };
  }

  /* Rules 1, 5 and 7: assemble in schema order. */
  const guideline = {
    schemaType: BLOCKOUT_GUIDELINE_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    guidelineId: buildGuidelineId(desk, push),
    styleType: desk.styleType,
    designSpineNotes,
    worldBoundsMeters,
    biomePlans: plans.map((plan) => ({
      regionId: plan.regionId,
      regionName: plan.regionName,
      biomeType: plan.biomeType,
      centerXZ: plan.centerXZ,
      radiusMeters: plan.radiusMeters,
      blendBufferMeters: plan.blendBufferMeters,
      neighborRegionIds: plan.neighborRegionIds,
      subZoneCount: plan.subZoneCount,
      rough3cFlowIntent: {
        entryDirections: plan.entryDirections,
        exitDirections: plan.exitDirections,
        traversalIntentType: plan.traversalIntentType,
        landmarkVisibilityTargets: plan.landmarkVisibilityTargets,
      },
    })),
    assetLibraryAssetIds,
    microAreaFanoutRange: [...DEFAULT_MICRO_AREA_FANOUT_RANGE],
    maxDepth: DEFAULT_MAX_DEPTH,
  };

  /* Exactly the ten frozen keys, never eleven: an extra key is rejected as surely as a missing one. */
  const emittedKeys = Object.keys(guideline);
  const keySetMatches =
    emittedKeys.length === BLOCKOUT_GUIDELINE_KEY_LIST.length &&
    BLOCKOUT_GUIDELINE_KEY_LIST.every((key) => Object.prototype.hasOwnProperty.call(guideline, key));
  if (!keySetMatches) {
    push('GUIDELINE_SELF_CHECK_FAILED', 'the derived guideline key set drifted from the frozen ten keys', {
      emittedKeys,
      expectedKeys: [...BLOCKOUT_GUIDELINE_KEY_LIST],
    });
    return { guideline: null, refusals };
  }

  /* Last line of defence: a guideline is never emitted unless the frozen schema accepts it. */
  const check = validateBlockoutGuideline(guideline);
  if (!check.ok) {
    push('GUIDELINE_SELF_CHECK_FAILED', 'the derived guideline was rejected by its own frozen schema', {
      errors: check.errors.slice(0, 8),
      errorCount: check.errorCount,
    });
    return { guideline: null, refusals };
  }

  return { guideline, refusals };
}
