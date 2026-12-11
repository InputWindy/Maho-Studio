/**
 * Maho Studio - pre-production desk plugin: desk document construction, validation and hashing.
 *
 * WHY ONE FILE OWNS THE WHOLE DOCUMENT
 *   A desk is the only artifact in the pipeline whose author is a room full of humans. Everything
 *   downstream - the intent contract, the blockout guideline, Stage 1 to Stage 4 - trusts it
 *   without asking a person again, so the document is a frozen contract, not a scratch file. That
 *   makes construction, validation and hashing one responsibility: a creator that cannot emit an
 *   invalid document, a validator that reports every defect instead of the first one, and a hash
 *   that is stable enough to persist and compare. Splitting them would let the three drift.
 *
 * WHY UNKNOWN KEYS ARE REJECTED AT EVERY LEVEL
 *   A validator that only checks the keys it knows about cannot stop a caller from smuggling an
 *   unhandled field into a frozen document. That field would then survive persistence, compare
 *   unequal under the content hash, and be silently dropped by every derivation layer - a defect
 *   with no owner and no error. Exact-shape checking at every nesting level makes "I added a field
 *   to the desk" an immediate, path-precise failure at the seam where the field was invented.
 *
 * WHY ERRORS CARRY A PATH AND A CODE
 *   The validator runs inside session operations, inside the store and inside the tests. A human
 *   needs to know exactly which card of which thread is wrong; a caller needs a stable code to
 *   branch on. Messages are English and actionable, paths are JSON-path-like (`$.threads[0]...`).
 */

import { contentHash, hasOwn, isPlainObject } from '../../src/core/canonical.mjs';
import { STYLE_TYPES } from '../../src/core/ir_schemas.mjs';

import {
  DESK_CARD_STATUS_TYPES,
  DESK_DRAFT_CARD_TYPES,
  DESK_IDENTIFIER_PATTERN,
  DESK_LIMITS,
  DESK_MESSAGE_AUTHOR_TYPES,
  DESK_PARTICIPANT_ROLE_TYPES,
  DESK_REFERENCE_TYPES,
  DESK_THREAD_STATUS_TYPES,
  DESK_TOPIC_TYPES,
  isDeskIdentifier,
} from './desk_vocabulary.mjs';

/* ------------------------------------------------------------------------- */
/* Schema identity                                                            */
/* ------------------------------------------------------------------------- */

/** Frozen desk document schema identifier. */
export const DESK_DOCUMENT_SCHEMA = 'maho.pgp.preproduction_desk/v1';

/** Schema version stamped into every desk document. */
export const DESK_DOCUMENT_SCHEMA_VERSION = 1;

/** Default world bounds in metres (X, Y, Z) of a freshly created desk. */
const DEFAULT_WORLD_BOUNDS_METERS = Object.freeze([1000, 200, 1000]);

/** Longest accepted project name, in Unicode code points. */
const MAX_PROJECT_NAME_CHARS = 120;

/** Longest accepted desk id, including the `desk_` prefix. */
const MAX_DESK_ID_CHARS = 64;

/** Longest accepted design-spine note, in Unicode code points (the blockout schema allows 400). */
const MAX_DESIGN_SPINE_NOTE_CHARS = 400;

/** Everything a project name may contain that is not an identifier character. */
const NON_IDENTIFIER_RUN = /[^a-z0-9]+/g;

/* ------------------------------------------------------------------------- */
/* Error class                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Raised when a desk cannot be created, hashed or mutated safely.
 *
 * `code` is a stable machine-readable token; `details` carries the structured context (for example
 * the first validation errors). Follows the house error shape used by `src/core/canonical.mjs`.
 */
export class PreProductionDeskError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'PreProductionDeskError';
    this.code = options.code ?? 'PREPRODUCTION_DESK_ERROR';
    this.details = options.details ?? null;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Validation codes                                                           */
/* ------------------------------------------------------------------------- */

const DESK_ERROR = Object.freeze({
  INVALID_DESK_SCHEMA: 'INVALID_DESK_SCHEMA',
  UNKNOWN_DESK_KEY: 'UNKNOWN_DESK_KEY',
  DUPLICATE_DESK_ID: 'DUPLICATE_DESK_ID',
  INVALID_DESK_ENUM: 'INVALID_DESK_ENUM',
  MESSAGE_AUTHOR_ROLE_MISMATCH: 'MESSAGE_AUTHOR_ROLE_MISMATCH',
  DESK_LIMIT_EXCEEDED: 'DESK_LIMIT_EXCEEDED',
  MISSING_DECISION_RATIONALE: 'MISSING_DECISION_RATIONALE',
  DANGLING_DESK_REFERENCE: 'DANGLING_DESK_REFERENCE',
  INVALID_BLUEPRINT_VALUE: 'INVALID_BLUEPRINT_VALUE',
  SELF_NEIGHBOUR: 'SELF_NEIGHBOUR',
  UNKNOWN_NEIGHBOUR: 'UNKNOWN_NEIGHBOUR',
});

/* ------------------------------------------------------------------------- */
/* Frozen key sets (the document shape, one list per nesting level)           */
/* ------------------------------------------------------------------------- */

const DESK_TOP_LEVEL_KEYS = Object.freeze([
  'schemaType',
  'schemaVersion',
  'deskId',
  'projectName',
  'styleType',
  'threads',
  'references',
  'worldBlueprint',
]);

const THREAD_KEYS = Object.freeze([
  'threadId',
  'title',
  'topicType',
  'statusType',
  'messages',
  'draftCards',
  'referenceIds',
]);

const MESSAGE_KEYS = Object.freeze([
  'messageId',
  'authorType',
  'participantRoleType',
  'body',
  'createdAtOrder',
]);

const DRAFT_CARD_KEYS = Object.freeze([
  'cardId',
  'cardType',
  'statusType',
  'statement',
  'sourceMessageIds',
  'decisionRationale',
]);

const REFERENCE_KEYS = Object.freeze(['referenceId', 'referenceType', 'title', 'body']);

const WORLD_BLUEPRINT_KEYS = Object.freeze([
  'worldBoundsMeters',
  'designSpineNotes',
  'biomeRegions',
]);

const BIOME_REGION_KEYS = Object.freeze([
  'regionName',
  'biomeType',
  'centerXZ',
  'radiusMeters',
  'blendBufferMeters',
  'neighborRegionNames',
  'traversalIntentType',
  'entryDirections',
  'exitDirections',
  'landmarkNames',
  'subZoneCount',
]);

/* ------------------------------------------------------------------------- */
/* Validation sink                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Collects every violation found while walking a document.
 *
 * A validator that stops at the first defect forces one round trip per defect per human, which on
 * a 32-thread desk is unusable. Every check therefore records and continues; only a document that
 * is unreadable at the top (not an object, wrong schema) short-circuits.
 */
class DeskCheck {
  constructor() {
    this.errors = [];
  }

  get ok() {
    return this.errors.length === 0;
  }

  fail(path, message, code) {
    this.errors.push({ path, message, code });
  }

  result() {
    return { ok: this.ok, errors: this.errors };
  }

  describe(value) {
    if (value === null) {
      return 'null';
    }
    if (Array.isArray(value)) {
      return 'array';
    }
    if (isPlainObject(value)) {
      return 'object';
    }
    return typeof value;
  }

  rangeText(min, max, minExclusive) {
    const lowerBounded = Number.isFinite(min);
    const upperBounded = Number.isFinite(max);
    if (lowerBounded && upperBounded) {
      return `${minExclusive ? '>' : '>='} ${min} and <= ${max}`;
    }
    if (lowerBounded) {
      return `${minExclusive ? '>' : '>='} ${min}`;
    }
    if (upperBounded) {
      return `<= ${max}`;
    }
    return 'finite';
  }

  /**
   * Strict object check: unlisted keys are unknown keys, missing keys are schema violations.
   * Returns false when `value` is not a plain object, so callers can stop descending.
   */
  exactObject(path, value, allowedKeys) {
    if (!isPlainObject(value)) {
      this.fail(
        path,
        `expected a plain object, received ${this.describe(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        this.fail(
          `${path}.${key}`,
          `unknown key "${key}" is not part of the frozen desk schema; remove it or extend the schema deliberately`,
          DESK_ERROR.UNKNOWN_DESK_KEY,
        );
      }
    }
    for (const key of allowedKeys) {
      if (!hasOwn(value, key)) {
        this.fail(`${path}.${key}`, `missing required key "${key}"`, DESK_ERROR.INVALID_DESK_SCHEMA);
      }
    }
    return true;
  }

  /** Closed-set string. Reports a schema error for non-strings and an enum error for strangers. */
  enumField(path, value, allowedValues, label) {
    if (typeof value !== 'string') {
      this.fail(
        path,
        `${label} must be a string, received ${this.describe(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    if (!allowedValues.includes(value)) {
      this.fail(
        path,
        `${label} "${value}" is not in the closed set [${allowedValues.join(', ')}]`,
        DESK_ERROR.INVALID_DESK_ENUM,
      );
      return false;
    }
    return true;
  }

  /** Strict identifier, checked with the one shared identifier predicate. */
  identifierField(path, value, label) {
    if (!isDeskIdentifier(value)) {
      this.fail(
        path,
        `${label} must be a strict identifier matching ${DESK_IDENTIFIER_PATTERN} with 1..64 characters, received ${JSON.stringify(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    return true;
  }

  /** Registers an identifier in the global uniqueness table, reporting a repeat. */
  claimIdentifier(path, value, usedIds) {
    if (usedIds.has(value)) {
      this.fail(
        path,
        `duplicate identifier "${value}"; every desk id, thread id, message id, card id and reference id must be globally unique (first declared at ${usedIds.get(value)})`,
        DESK_ERROR.DUPLICATE_DESK_ID,
      );
      return false;
    }
    usedIds.set(value, path);
    return true;
  }

  /** Non-empty string with no length cap. */
  nonEmptyText(path, value, label) {
    if (typeof value !== 'string') {
      this.fail(
        path,
        `${label} must be a string, received ${this.describe(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    if (value.trim().length === 0) {
      this.fail(
        path,
        `${label} must not be empty or whitespace-only`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    return true;
  }

  /** Non-empty string of at most `maxLength` Unicode code points. */
  boundedText(path, value, label, maxLength) {
    if (typeof value !== 'string') {
      this.fail(
        path,
        `${label} must be a string, received ${this.describe(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return false;
    }
    const charLength = Array.from(value).length;
    if (charLength === 0) {
      this.fail(path, `${label} must not be empty`, DESK_ERROR.DESK_LIMIT_EXCEEDED);
      return false;
    }
    if (charLength > maxLength) {
      this.fail(
        path,
        `${label} is ${charLength} characters, exceeding the ${maxLength}-character limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
      return false;
    }
    return true;
  }

  /** Finite number, optionally integral and bounded. */
  numberField(path, value, label, options = {}) {
    const {
      min = Number.NEGATIVE_INFINITY,
      max = Number.POSITIVE_INFINITY,
      minExclusive = false,
      integer = false,
      code = DESK_ERROR.INVALID_BLUEPRINT_VALUE,
    } = options;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.fail(path, `${label} must be a finite number, received ${this.describe(value)}`, code);
      return false;
    }
    if (integer && !Number.isInteger(value)) {
      this.fail(path, `${label} must be an integer, received ${value}`, code);
      return false;
    }
    const belowMinimum = minExclusive ? value <= min : value < min;
    if (belowMinimum || value > max) {
      this.fail(
        path,
        `${label} must be ${this.rangeText(min, max, minExclusive)}, received ${value}`,
        code,
      );
      return false;
    }
    return true;
  }

  /**
   * Array whose entries must all be strings. Returns the array for further checks, or null when
   * the value is not an array (already reported).
   */
  stringArrayField(path, value, label) {
    if (!Array.isArray(value)) {
      this.fail(
        path,
        `${label} must be an array of strings, received ${this.describe(value)}`,
        DESK_ERROR.INVALID_DESK_SCHEMA,
      );
      return null;
    }
    for (let index = 0; index < value.length; index += 1) {
      if (typeof value[index] !== 'string') {
        this.fail(
          `${path}[${index}]`,
          `${label} entries must be strings, received ${this.describe(value[index])}`,
          DESK_ERROR.INVALID_DESK_SCHEMA,
        );
      }
    }
    return value;
  }
}

/* ------------------------------------------------------------------------- */
/* Document construction                                                      */
/* ------------------------------------------------------------------------- */

/**
 * Reduce a free-text project name to an identifier-safe slug.
 *
 * The name is a human label and may be any language, so the slug folds diacritics, lowercases and
 * joins the surviving ASCII runs with underscores. A name with no ASCII word at all (a fully CJK
 * name, for example) cannot be transliterated honestly, so it falls back to a deterministic
 * digest: the id stays a legal identifier, two different names never collapse onto the same id,
 * and the same project always produces the same id.
 */
function deskSlug(projectName) {
  const folded = projectName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const slug = folded
    .replace(NON_IDENTIFIER_RUN, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (slug.length === 0) {
    return contentHash(projectName).slice(0, 16);
  }
  const maxSlugChars = MAX_DESK_ID_CHARS - 'desk_'.length;
  if (slug.length <= maxSlugChars) {
    return slug;
  }
  return slug.slice(0, maxSlugChars).replace(/_+$/, '');
}

/**
 * Create a minimal, valid, empty desk document.
 *
 * A desk starts empty: no threads, no references, no biome regions. Empty is valid because the
 * document is the session truth rather than a finished deliverable - the first thread is a human
 * act, not a construction requirement. Everything that is NOT empty by nature (schema identity,
 * desk id, project name, style, world bounds) is fixed here.
 *
 * @param {{ projectName: string, styleType: string }} request
 * @returns {object} a desk document that already passes `validateDeskDocument`
 * @throws {PreProductionDeskError} `INVALID_PROJECT_NAME` / `INVALID_STYLE_TYPE` on bad input,
 *   `DESK_INVARIANT_VIOLATED` if the constructed document somehow fails its own validator.
 */
export function createDeskDocument({ projectName, styleType } = {}) {
  if (typeof projectName !== 'string' || projectName.trim().length === 0) {
    throw new PreProductionDeskError('projectName must be a non-empty string', {
      code: 'INVALID_PROJECT_NAME',
      details: { projectName },
    });
  }
  const projectNameChars = Array.from(projectName).length;
  if (projectNameChars > MAX_PROJECT_NAME_CHARS) {
    throw new PreProductionDeskError(
      `projectName is ${projectNameChars} characters, exceeding the ${MAX_PROJECT_NAME_CHARS}-character limit`,
      {
        code: 'INVALID_PROJECT_NAME',
        details: { charLength: projectNameChars, maxChars: MAX_PROJECT_NAME_CHARS },
      },
    );
  }
  if (!STYLE_TYPES.includes(styleType)) {
    throw new PreProductionDeskError(
      `styleType "${styleType}" is not in the closed style set [${STYLE_TYPES.join(', ')}]`,
      {
        code: 'INVALID_STYLE_TYPE',
        details: { styleType, allowedStyleTypes: [...STYLE_TYPES] },
      },
    );
  }

  const desk = {
    schemaType: DESK_DOCUMENT_SCHEMA,
    schemaVersion: DESK_DOCUMENT_SCHEMA_VERSION,
    deskId: `desk_${deskSlug(projectName)}`,
    projectName,
    styleType,
    threads: [],
    references: [],
    worldBlueprint: {
      worldBoundsMeters: [...DEFAULT_WORLD_BOUNDS_METERS],
      designSpineNotes: [],
      biomeRegions: [],
    },
  };

  const validation = validateDeskDocument(desk);
  if (!validation.ok) {
    throw new PreProductionDeskError('constructed desk document failed its own validator', {
      code: 'DESK_INVARIANT_VIOLATED',
      details: { errors: validation.errors.slice(0, 8) },
    });
  }
  return desk;
}

/* ------------------------------------------------------------------------- */
/* Document hashing                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Deterministic SHA-256 content hash of a desk document (keys sorted by code point, finite numbers
 * only, no attached `contentHash` field). Two desks that differ anywhere - even in a card's
 * rationale - hash differently; the same desk hashes identically on every platform.
 *
 * The hash is computed over whatever it is given, valid or not: the store uses it to detect
 * external edits before validating, so it must not depend on validation succeeding.
 *
 * @param {object} desk
 * @returns {string} 64 lowercase hexadecimal characters
 * @throws {PreProductionDeskError} `INVALID_DESK_ARGUMENT` when `desk` is not a plain object
 */
export function deskContentHash(desk) {
  if (!isPlainObject(desk)) {
    throw new PreProductionDeskError('deskContentHash expects a plain desk document object', {
      code: 'INVALID_DESK_ARGUMENT',
      details: { received: Array.isArray(desk) ? 'array' : typeof desk },
    });
  }
  return contentHash(desk);
}

/* ------------------------------------------------------------------------- */
/* Document validation                                                        */
/* ------------------------------------------------------------------------- */

function validateMessage(check, path, message, usedIds) {
  if (!check.exactObject(path, message, MESSAGE_KEYS)) {
    return;
  }
  if (check.identifierField(`${path}.messageId`, message.messageId, 'messageId')) {
    check.claimIdentifier(`${path}.messageId`, message.messageId, usedIds);
  }

  const authorValid = check.enumField(
    `${path}.authorType`,
    message.authorType,
    DESK_MESSAGE_AUTHOR_TYPES,
    'authorType',
  );

  const role = message.participantRoleType;
  const roleValid =
    role === null ||
    (typeof role === 'string' && DESK_PARTICIPANT_ROLE_TYPES.includes(role));
  if (!roleValid) {
    check.fail(
      `${path}.participantRoleType`,
      `participantRoleType must be null or one of [${DESK_PARTICIPANT_ROLE_TYPES.join(', ')}], received ${JSON.stringify(role)}`,
      DESK_ERROR.INVALID_DESK_ENUM,
    );
  }

  // Authorship rule: a human writes as themselves, an agent must write in a declared seat.
  if (authorValid) {
    if (message.authorType === 'Human' && role !== null) {
      check.fail(
        `${path}.participantRoleType`,
        'a Human message must set participantRoleType to null; roles describe agent seats, not the human',
        DESK_ERROR.MESSAGE_AUTHOR_ROLE_MISMATCH,
      );
    } else if (message.authorType === 'Agent' && role === null) {
      check.fail(
        `${path}.participantRoleType`,
        `an Agent message must declare one of [${DESK_PARTICIPANT_ROLE_TYPES.join(', ')}] as participantRoleType, not null`,
        DESK_ERROR.MESSAGE_AUTHOR_ROLE_MISMATCH,
      );
    }
  }

  if (typeof message.body !== 'string') {
    check.fail(
      `${path}.body`,
      `body must be a string, received ${check.describe(message.body)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    const bodyChars = Array.from(message.body).length;
    if (bodyChars > DESK_LIMITS.maxMessageChars) {
      check.fail(
        `${path}.body`,
        `body is ${bodyChars} characters, exceeding the ${DESK_LIMITS.maxMessageChars}-character limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
  }

  // `createdAtOrder` is the deterministic conversation order, so it must be a whole number.
  if (
    typeof message.createdAtOrder !== 'number' ||
    !Number.isFinite(message.createdAtOrder) ||
    !Number.isInteger(message.createdAtOrder) ||
    message.createdAtOrder < 0
  ) {
    check.fail(
      `${path}.createdAtOrder`,
      `createdAtOrder must be a non-negative integer, received ${JSON.stringify(message.createdAtOrder)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  }
}

function validateDraftCard(check, path, card, usedIds, messageIds) {
  if (!check.exactObject(path, card, DRAFT_CARD_KEYS)) {
    return;
  }
  if (check.identifierField(`${path}.cardId`, card.cardId, 'cardId')) {
    check.claimIdentifier(`${path}.cardId`, card.cardId, usedIds);
  }
  check.enumField(`${path}.cardType`, card.cardType, DESK_DRAFT_CARD_TYPES, 'cardType');
  check.enumField(`${path}.statusType`, card.statusType, DESK_CARD_STATUS_TYPES, 'statusType');
  check.boundedText(
    `${path}.statement`,
    card.statement,
    'statement',
    DESK_LIMITS.maxStatementChars,
  );

  // `sourceMessageIds` is the only in-thread relation the frozen card shape carries: a card cites
  // the messages it was distilled from, and no desk field cites another card. Resolving it here
  // (plus `thread.referenceIds` below) is therefore the complete set of dangling-reference checks.
  const sourceMessageIds = check.stringArrayField(
    `${path}.sourceMessageIds`,
    card.sourceMessageIds,
    'sourceMessageIds',
  );
  if (sourceMessageIds) {
    for (let index = 0; index < sourceMessageIds.length; index += 1) {
      const messageId = sourceMessageIds[index];
      if (typeof messageId !== 'string') {
        continue;
      }
      if (!messageIds.has(messageId)) {
        check.fail(
          `${path}.sourceMessageIds[${index}]`,
          `source message "${messageId}" is not declared in this thread's messages`,
          DESK_ERROR.DANGLING_DESK_REFERENCE,
        );
      }
    }
  }

  const rationale = card.decisionRationale;
  if (rationale === null) {
    if (card.statusType === 'Committed') {
      check.fail(
        `${path}.decisionRationale`,
        'a Committed card must record a non-empty decisionRationale: a human has to write down why the conclusion holds',
        DESK_ERROR.MISSING_DECISION_RATIONALE,
      );
    }
  } else if (typeof rationale === 'string') {
    const rationaleChars = Array.from(rationale).length;
    if (rationale.trim().length === 0) {
      if (card.statusType === 'Committed') {
        check.fail(
          `${path}.decisionRationale`,
          'a Committed card must record a non-empty decisionRationale: a human has to write down why the conclusion holds',
          DESK_ERROR.MISSING_DECISION_RATIONALE,
        );
      }
    } else if (rationaleChars > DESK_LIMITS.maxRationaleChars) {
      check.fail(
        `${path}.decisionRationale`,
        `decisionRationale is ${rationaleChars} characters, exceeding the ${DESK_LIMITS.maxRationaleChars}-character limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
  } else {
    check.fail(
      `${path}.decisionRationale`,
      `decisionRationale must be a string or null, received ${check.describe(rationale)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  }
}

function validateThread(check, path, thread, usedIds, declaredReferenceIds) {
  if (!check.exactObject(path, thread, THREAD_KEYS)) {
    return;
  }
  if (check.identifierField(`${path}.threadId`, thread.threadId, 'threadId')) {
    check.claimIdentifier(`${path}.threadId`, thread.threadId, usedIds);
  }
  check.nonEmptyText(`${path}.title`, thread.title, 'thread title');
  check.enumField(`${path}.topicType`, thread.topicType, DESK_TOPIC_TYPES, 'topicType');
  check.enumField(
    `${path}.statusType`,
    thread.statusType,
    DESK_THREAD_STATUS_TYPES,
    'statusType',
  );

  const messageIds = new Set();
  if (!Array.isArray(thread.messages)) {
    check.fail(
      `${path}.messages`,
      `messages must be an array, received ${check.describe(thread.messages)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    if (thread.messages.length > DESK_LIMITS.maxMessagesPerThread) {
      check.fail(
        `${path}.messages`,
        `thread holds ${thread.messages.length} messages, exceeding the ${DESK_LIMITS.maxMessagesPerThread}-message limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
    for (let index = 0; index < thread.messages.length; index += 1) {
      const messagePath = `${path}.messages[${index}]`;
      const message = thread.messages[index];
      validateMessage(check, messagePath, message, usedIds);
      if (isPlainObject(message) && isDeskIdentifier(message.messageId)) {
        messageIds.add(message.messageId);
      }
    }
  }

  if (!Array.isArray(thread.draftCards)) {
    check.fail(
      `${path}.draftCards`,
      `draftCards must be an array, received ${check.describe(thread.draftCards)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    if (thread.draftCards.length > DESK_LIMITS.maxCardsPerThread) {
      check.fail(
        `${path}.draftCards`,
        `thread holds ${thread.draftCards.length} draft cards, exceeding the ${DESK_LIMITS.maxCardsPerThread}-card limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
    for (let index = 0; index < thread.draftCards.length; index += 1) {
      validateDraftCard(
        check,
        `${path}.draftCards[${index}]`,
        thread.draftCards[index],
        usedIds,
        messageIds,
      );
    }
  }

  const referenceIds = check.stringArrayField(
    `${path}.referenceIds`,
    thread.referenceIds,
    'referenceIds',
  );
  if (referenceIds) {
    for (let index = 0; index < referenceIds.length; index += 1) {
      const referenceId = referenceIds[index];
      if (typeof referenceId !== 'string') {
        continue;
      }
      if (!declaredReferenceIds.has(referenceId)) {
        check.fail(
          `${path}.referenceIds[${index}]`,
          `referenceId "${referenceId}" is not declared in $.references`,
          DESK_ERROR.DANGLING_DESK_REFERENCE,
        );
      }
    }
  }
}

function validateReference(check, path, reference, usedIds) {
  if (!check.exactObject(path, reference, REFERENCE_KEYS)) {
    return;
  }
  if (check.identifierField(`${path}.referenceId`, reference.referenceId, 'referenceId')) {
    check.claimIdentifier(`${path}.referenceId`, reference.referenceId, usedIds);
  }
  check.enumField(
    `${path}.referenceType`,
    reference.referenceType,
    DESK_REFERENCE_TYPES,
    'referenceType',
  );
  check.nonEmptyText(`${path}.title`, reference.title, 'reference title');

  if (typeof reference.body !== 'string') {
    check.fail(
      `${path}.body`,
      `body must be a string, received ${check.describe(reference.body)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
    return;
  }
  const bodyChars = Array.from(reference.body).length;
  if (bodyChars > DESK_LIMITS.maxReferenceChars) {
    check.fail(
      `${path}.body`,
      `reference body is ${bodyChars} characters, exceeding the ${DESK_LIMITS.maxReferenceChars}-character limit`,
      DESK_ERROR.DESK_LIMIT_EXCEEDED,
    );
  }
}

function validateBiomeRegion(check, path, region, declaredRegionNames) {
  if (!check.exactObject(path, region, BIOME_REGION_KEYS)) {
    return;
  }
  check.nonEmptyText(`${path}.regionName`, region.regionName, 'regionName');
  check.nonEmptyText(`${path}.biomeType`, region.biomeType, 'biomeType');

  const centerXZ = region.centerXZ;
  if (!Array.isArray(centerXZ) || centerXZ.length !== 2) {
    check.fail(
      `${path}.centerXZ`,
      `centerXZ must be a two-element numeric vector [x, z], received ${check.describe(centerXZ)}`,
      DESK_ERROR.INVALID_BLUEPRINT_VALUE,
    );
  } else {
    for (let axis = 0; axis < 2; axis += 1) {
      check.numberField(`${path}.centerXZ[${axis}]`, centerXZ[axis], 'centerXZ component');
    }
  }

  check.numberField(`${path}.radiusMeters`, region.radiusMeters, 'radiusMeters', {
    min: 1,
    max: 50000,
  });
  check.numberField(
    `${path}.blendBufferMeters`,
    region.blendBufferMeters,
    'blendBufferMeters',
    { min: 0, minExclusive: true, max: 500 },
  );
  check.numberField(`${path}.subZoneCount`, region.subZoneCount, 'subZoneCount', {
    min: 1,
    max: 8,
    integer: true,
  });
  check.nonEmptyText(
    `${path}.traversalIntentType`,
    region.traversalIntentType,
    'traversalIntentType',
  );

  check.stringArrayField(`${path}.entryDirections`, region.entryDirections, 'entryDirections');
  check.stringArrayField(`${path}.exitDirections`, region.exitDirections, 'exitDirections');
  check.stringArrayField(`${path}.landmarkNames`, region.landmarkNames, 'landmarkNames');

  const neighborRegionNames = check.stringArrayField(
    `${path}.neighborRegionNames`,
    region.neighborRegionNames,
    'neighborRegionNames',
  );
  if (neighborRegionNames) {
    for (let index = 0; index < neighborRegionNames.length; index += 1) {
      const neighborName = neighborRegionNames[index];
      if (typeof neighborName !== 'string') {
        continue;
      }
      if (neighborName === region.regionName) {
        check.fail(
          `${path}.neighborRegionNames[${index}]`,
          'a biome region must not list itself as a neighbour',
          DESK_ERROR.SELF_NEIGHBOUR,
        );
      } else if (!declaredRegionNames.has(neighborName)) {
        check.fail(
          `${path}.neighborRegionNames[${index}]`,
          `neighbour "${neighborName}" is not declared in $.worldBlueprint.biomeRegions`,
          DESK_ERROR.UNKNOWN_NEIGHBOUR,
        );
      }
    }
  }
}

function validateWorldBlueprint(check, path, blueprint) {
  if (!check.exactObject(path, blueprint, WORLD_BLUEPRINT_KEYS)) {
    return;
  }

  const bounds = blueprint.worldBoundsMeters;
  if (!Array.isArray(bounds) || bounds.length !== 3) {
    check.fail(
      `${path}.worldBoundsMeters`,
      `worldBoundsMeters must be a three-element array [x, y, z], received ${check.describe(bounds)}`,
      DESK_ERROR.INVALID_BLUEPRINT_VALUE,
    );
  } else {
    for (let axis = 0; axis < 3; axis += 1) {
      check.numberField(`${path}.worldBoundsMeters[${axis}]`, bounds[axis], 'world bound', {
        min: 0,
        minExclusive: true,
        max: 20000,
      });
    }
  }

  const spineNotes = blueprint.designSpineNotes;
  if (!Array.isArray(spineNotes)) {
    check.fail(
      `${path}.designSpineNotes`,
      `designSpineNotes must be an array of strings, received ${check.describe(spineNotes)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    if (spineNotes.length > DESK_LIMITS.maxDesignSpineNotes) {
      check.fail(
        `${path}.designSpineNotes`,
        `designSpineNotes holds ${spineNotes.length} notes, exceeding the ${DESK_LIMITS.maxDesignSpineNotes}-note limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
    for (let index = 0; index < spineNotes.length; index += 1) {
      check.boundedText(
        `${path}.designSpineNotes[${index}]`,
        spineNotes[index],
        'design spine note',
        MAX_DESIGN_SPINE_NOTE_CHARS,
      );
    }
  }

  const regions = blueprint.biomeRegions;
  if (!Array.isArray(regions)) {
    check.fail(
      `${path}.biomeRegions`,
      `biomeRegions must be an array, received ${check.describe(regions)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
    return;
  }
  if (regions.length > DESK_LIMITS.maxBiomeRegions) {
    check.fail(
      `${path}.biomeRegions`,
      `desk declares ${regions.length} biome regions, exceeding the ${DESK_LIMITS.maxBiomeRegions}-region limit`,
      DESK_ERROR.DESK_LIMIT_EXCEEDED,
    );
  }

  // Neighbour references may be forward references, so the declared names are collected first.
  const declaredRegionNames = new Set();
  for (let index = 0; index < regions.length; index += 1) {
    const region = regions[index];
    if (!isPlainObject(region) || typeof region.regionName !== 'string') {
      continue;
    }
    if (declaredRegionNames.has(region.regionName)) {
      check.fail(
        `${path}.biomeRegions[${index}].regionName`,
        `duplicate regionName "${region.regionName}"; biome region names must be unique inside a world blueprint because neighbours are expressed by name`,
        DESK_ERROR.DUPLICATE_DESK_ID,
      );
    } else {
      declaredRegionNames.add(region.regionName);
    }
  }
  for (let index = 0; index < regions.length; index += 1) {
    validateBiomeRegion(check, `${path}.biomeRegions[${index}]`, regions[index], declaredRegionNames);
  }
}

/**
 * Validate a desk document and report EVERY violation, not just the first.
 *
 * The document shape is exact: unknown keys are rejected at every level, so the desk cannot carry
 * a field the derivation layers do not handle. Only two conditions short-circuit, because nothing
 * below them is readable: `desk` is not a plain object, or `schemaType` is not the desk schema.
 *
 * @param {object} desk
 * @returns {{ ok: boolean, errors: Array<{ path: string, message: string, code: string }> }}
 */
export function validateDeskDocument(desk) {
  if (!isPlainObject(desk)) {
    return {
      ok: false,
      errors: [
        {
          path: '$',
          message: `desk document must be a plain JSON object, received ${
            Array.isArray(desk) ? 'array' : typeof desk
          }`,
          code: DESK_ERROR.INVALID_DESK_SCHEMA,
        },
      ],
    };
  }
  if (desk.schemaType !== DESK_DOCUMENT_SCHEMA) {
    return {
      ok: false,
      errors: [
        {
          path: '$.schemaType',
          message: `desk document schemaType must be "${DESK_DOCUMENT_SCHEMA}", received ${JSON.stringify(
            desk.schemaType,
          )}`,
          code: DESK_ERROR.INVALID_DESK_SCHEMA,
        },
      ],
    };
  }

  const check = new DeskCheck();
  if (desk.schemaVersion !== DESK_DOCUMENT_SCHEMA_VERSION) {
    check.fail(
      '$.schemaVersion',
      `schemaVersion must be ${DESK_DOCUMENT_SCHEMA_VERSION}, received ${JSON.stringify(
        desk.schemaVersion,
      )}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  }
  check.exactObject('$', desk, DESK_TOP_LEVEL_KEYS);

  const usedIds = new Map();
  if (check.identifierField('$.deskId', desk.deskId, 'deskId')) {
    check.claimIdentifier('$.deskId', desk.deskId, usedIds);
  }
  check.boundedText('$.projectName', desk.projectName, 'projectName', MAX_PROJECT_NAME_CHARS);
  check.enumField('$.styleType', desk.styleType, STYLE_TYPES, 'styleType');

  // References are validated after the threads so that errors follow document order, but the
  // declared reference ids have to be known before a thread's `referenceIds` can be resolved.
  const declaredReferenceIds = new Set();
  if (Array.isArray(desk.references)) {
    for (const reference of desk.references) {
      if (isPlainObject(reference) && isDeskIdentifier(reference.referenceId)) {
        declaredReferenceIds.add(reference.referenceId);
      }
    }
  }

  if (!Array.isArray(desk.threads)) {
    check.fail(
      '$.threads',
      `threads must be an array, received ${check.describe(desk.threads)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    if (desk.threads.length > DESK_LIMITS.maxThreads) {
      check.fail(
        '$.threads',
        `desk holds ${desk.threads.length} threads, exceeding the ${DESK_LIMITS.maxThreads}-thread limit`,
        DESK_ERROR.DESK_LIMIT_EXCEEDED,
      );
    }
    for (let index = 0; index < desk.threads.length; index += 1) {
      validateThread(
        check,
        `$.threads[${index}]`,
        desk.threads[index],
        usedIds,
        declaredReferenceIds,
      );
    }
  }

  if (!Array.isArray(desk.references)) {
    check.fail(
      '$.references',
      `references must be an array, received ${check.describe(desk.references)}`,
      DESK_ERROR.INVALID_DESK_SCHEMA,
    );
  } else {
    for (let index = 0; index < desk.references.length; index += 1) {
      validateReference(check, `$.references[${index}]`, desk.references[index], usedIds);
    }
  }

  validateWorldBlueprint(check, '$.worldBlueprint', desk.worldBlueprint);

  return check.result();
}
