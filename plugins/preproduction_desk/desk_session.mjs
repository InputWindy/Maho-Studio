/**
 * Maho Studio - pre-production desk plugin: the session operations that advance a desk.
 *
 * WHAT THIS FILE IS
 *   Five verbs a lounge needs: open a thread, write a message, propose a draft card, decide a card,
 *   archive a thread. Each one is a PURE function: it takes a desk document and returns a NEW desk
 *   document, leaving the caller's object byte-identical. Nothing here reads a clock, a file, a
 *   random source or the environment, so the same input always yields the same document - which is
 *   what lets a desk be persisted, content-hashed and replayed as project truth.
 *
 * WHY PURE AND DEEP-COPIED
 *   A desk is edited by a GUI that keeps the previous document in memory for undo, diffing and
 *   "what changed since the last save". An in-place mutation would silently rewrite that history,
 *   and the undo buffer would then hold a document the store never wrote. Every operation therefore
 *   clones first (structuredClone) and only ever touches the clone; the caller's object is never a
 *   mutation target, so a failed operation cannot leave a half-edited desk behind.
 *
 * WHY EVERY OPERATION ENDS IN THE DOCUMENT VALIDATOR
 *   The validator is the single authority for the frozen document shape. These operations build a
 *   candidate document but do not re-implement the shape rules (identifier pattern, closed
 *   vocabularies, length budgets, thread/message/card limits, author-role pairing, dangling
 *   references): duplicating any of them here would create a second opinion that drifts from the
 *   one the store and the derivation layers trust. So each verb mutates its clone, hands the result
 *   to `validateDeskDocument`, and converts a failure into `DESK_INVARIANT_VIOLATED` carrying the
 *   first eight errors. A document is therefore either valid or the call throws - never both.
 *
 * WHY SOME MISTAKES GET THEIR OWN CODE
 *   Four failures are about the ACTION, not the document: targeting a thread or card that does not
 *   exist, naming a verdict outside the closed decision set, and committing a card with no written
 *   reason. A control surface has to react to those precisely (disable the Commit button, offer to
 *   reload the thread), so they carry `UNKNOWN_THREAD`, `UNKNOWN_CARD`, `INVALID_DECISION_TYPE` and
 *   `MISSING_DECISION_RATIONALE`. Everything else is a document defect and reports as the invariant
 *   violation it is.
 *
 * WHY IDENTIFIERS ARE ALLOCATED FROM A SCAN, NOT FROM A COUNTER
 *   `msg_0001` / `card_0001` are ordinal identifiers, and a desk must never reuse an ordinal that
 *   already exists: a reused id would silently re-point every `sourceMessageIds` citation at a
 *   different message, so the reasoning recorded in a card would quietly describe text nobody
 *   wrote. The allocator therefore reads the highest ordinal actually present and continues from
 *   there. The search runs over the WHOLE desk, not just the thread, because the document validator
 *   requires every message id and card id to be globally unique: continuing only from the thread's
 *   own maximum would emit `msg_0001` in a second thread and collide with the first thread's
 *   `msg_0001`. Within a thread the numbering is still the thread's own sequence whenever that
 *   range is free, and the loop advances only over ordinals that are genuinely taken.
 */

import { isPlainObject } from '../../src/core/canonical.mjs';

import { validateDeskDocument } from './desk_document.mjs';
import { DESK_DECISION_TYPES } from './desk_vocabulary.mjs';

/* ------------------------------------------------------------------------- */
/* Vocabulary used only by the session layer                                  */
/* ------------------------------------------------------------------------- */

/** Identifier prefix of a message. */
const MESSAGE_ID_PREFIX = 'msg_';

/** Identifier prefix of a draft card. */
const CARD_ID_PREFIX = 'card_';

/** Zero-padded width of the ordinal, i.e. `msg_0001`. */
const ORDINAL_WIDTH = 4;

/** What may follow a prefix: digits and nothing else. */
const ORDINAL_DIGITS = /^\d+$/;

/** Lifecycle status a thread enters when it is archived. */
const THREAD_STATUS_TYPE_ARCHIVED = 'Archived';

/** Lifecycle status every freshly proposed card starts in. */
const CARD_STATUS_TYPE_DRAFT = 'Draft';

/**
 * A verdict maps onto exactly one lifecycle status. Keeping the map here (rather than an if-chain)
 * means a new verdict cannot be added without also stating what it does to the card.
 */
const CARD_STATUS_TYPE_BY_DECISION_TYPE = Object.freeze({
  Commit: 'Committed',
  Hold: 'PendingReview',
  Discard: 'Discarded',
});

/** How many validator errors travel with an invariant violation (a caller needs the head, not 200). */
const REPORTED_ERROR_LIMIT = 8;

/* ------------------------------------------------------------------------- */
/* Error type                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Raised when a session verb cannot produce a valid desk.
 *
 * `code` is a stable machine-readable token and `details` carries the structured context (the
 * offending identifier, the closed set it was compared against, or the validator errors). Mirrors
 * the house error shape used by the rest of the pipeline.
 */
export class DeskSessionError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, details?: object, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'DeskSessionError';
    this.code = options.code ?? 'DESK_SESSION_ERROR';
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
/* Small helpers                                                              */
/* ------------------------------------------------------------------------- */

/** Readable name for a value that failed a shape check. */
function describeValue(value) {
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

/**
 * Deep-copy the desk so the caller's document can never be mutated.
 *
 * `structuredClone` is the right tool here: a desk holds only JSON data, and it produces an
 * independent graph, so a subsequent push into `threads` or `messages` cannot reach back into the
 * object the caller is still holding.
 */
function cloneDesk(desk) {
  if (!isPlainObject(desk)) {
    throw new DeskSessionError(
      `desk session operations require a plain desk document object, received ${describeValue(desk)}`,
      {
        code: 'INVALID_DESK_ARGUMENT',
        details: { receivedType: describeValue(desk) },
      },
    );
  }
  return structuredClone(desk);
}

/**
 * The desk's thread list, refusing a document whose `threads` is not an array.
 *
 * A corrupt starting document cannot be advanced meaningfully, so the operation reports the
 * validator's own verdict instead of failing later on `undefined.push`.
 */
function requireThreadList(desk) {
  if (!Array.isArray(desk.threads)) {
    const check = validateDeskDocument(desk);
    throw new DeskSessionError('the desk document has no threads array to advance', {
      code: 'DESK_INVARIANT_VIOLATED',
      details: {
        errors: check.errors.slice(0, REPORTED_ERROR_LIMIT),
        errorCount: check.errors.length,
      },
    });
  }
  return desk.threads;
}

/**
 * One of a thread's record lists (messages / draft cards), refusing a non-array.
 *
 * The defect is reported in the validator's own error shape (a path, a message and a code), so a
 * caller that already knows how to display `details.errors` needs no second code path for it.
 */
function requireRecordList(thread, keyName) {
  const list = thread[keyName];
  if (!Array.isArray(list)) {
    throw new DeskSessionError(
      `thread "${String(thread.threadId)}" has no ${keyName} array to extend`,
      {
        code: 'DESK_INVARIANT_VIOLATED',
        details: {
          errors: [
            {
              path: `$.threads[threadId=${String(thread.threadId)}].${keyName}`,
              message: `${keyName} must be an array, received ${describeValue(list)}`,
              code: 'INVALID_DESK_SCHEMA',
            },
          ],
          errorCount: 1,
        },
      },
    );
  }
  return list;
}

/** The thread a verb targets, or `UNKNOWN_THREAD`. */
function requireThread(desk, threadId) {
  const threads = requireThreadList(desk);
  for (const thread of threads) {
    if (isPlainObject(thread) && thread.threadId === threadId) {
      return thread;
    }
  }
  throw new DeskSessionError(
    `the desk "${String(desk.deskId)}" has no thread "${String(threadId)}"`,
    {
      code: 'UNKNOWN_THREAD',
      details: {
        threadId: typeof threadId === 'string' ? threadId : null,
        receivedType: describeValue(threadId),
        knownThreadIds: threads
          .filter((thread) => isPlainObject(thread) && typeof thread.threadId === 'string')
          .map((thread) => thread.threadId),
      },
    },
  );
}

/** The draft card a verdict targets, or `UNKNOWN_CARD`. */
function requireDraftCard(desk, thread, cardId) {
  const cards = requireRecordList(thread, 'draftCards');
  for (const card of cards) {
    if (isPlainObject(card) && card.cardId === cardId) {
      return card;
    }
  }
  throw new DeskSessionError(
    `the thread "${String(thread.threadId)}" of desk "${String(desk.deskId)}" has no draft card "${String(cardId)}"`,
    {
      code: 'UNKNOWN_CARD',
      details: {
        threadId: typeof thread.threadId === 'string' ? thread.threadId : null,
        cardId: typeof cardId === 'string' ? cardId : null,
        receivedType: describeValue(cardId),
        knownCardIds: cards
          .filter((card) => isPlainObject(card) && typeof card.cardId === 'string')
          .map((card) => card.cardId),
      },
    },
  );
}

/* ------------------------------------------------------------------------- */
/* Deterministic identifier allocation                                        */
/* ------------------------------------------------------------------------- */

/**
 * Highest ordinal `prefix` already uses in one list of identifiers.
 *
 * Ids that merely start with the prefix but do not end in digits (a hand-written `msg_intro`) are
 * ignored rather than misread as zero, so an unusual identifier can never block allocation.
 */
function highestOrdinal(identifiers, prefix) {
  let highest = 0;
  for (const identifier of identifiers) {
    if (typeof identifier !== 'string' || !identifier.startsWith(prefix)) {
      continue;
    }
    const digits = identifier.slice(prefix.length);
    if (!ORDINAL_DIGITS.test(digits)) {
      continue;
    }
    const ordinal = Number.parseInt(digits, 10);
    if (Number.isSafeInteger(ordinal) && ordinal > highest) {
      highest = ordinal;
    }
  }
  return highest;
}

/** Zero-pad an ordinal to the desk's fixed identifier width. */
function formatOrdinal(ordinal) {
  return String(ordinal).padStart(ORDINAL_WIDTH, '0');
}

/** Every string identifier a record list carries under `idKeyName`. */
function collectIdentifiers(records, idKeyName) {
  if (!Array.isArray(records)) {
    return [];
  }
  const identifiers = [];
  for (const record of records) {
    const identifier = isPlainObject(record) ? record[idKeyName] : null;
    if (typeof identifier === 'string') {
      identifiers.push(identifier);
    }
  }
  return identifiers;
}

/** Every identifier of one record list across every thread of the desk. */
function collectDeskIdentifiers(desk, listKeyName, idKeyName) {
  const identifiers = [];
  for (const thread of Array.isArray(desk.threads) ? desk.threads : []) {
    if (!isPlainObject(thread)) {
      continue;
    }
    identifiers.push(...collectIdentifiers(thread[listKeyName], idKeyName));
  }
  return identifiers;
}

/**
 * Allocate the next identifier for `prefix`.
 *
 * The starting point is the thread's own highest ordinal + 1, exactly as the identifier scheme
 * documents; the loop then steps over any ordinal already present anywhere in the desk, because
 * message and card identifiers must be globally unique inside one document. Both properties hold at
 * once: a thread numbers from its own sequence, and no desk ever contains the same id twice.
 */
function allocateIdentifier({ threadIdentifiers, deskIdentifiers, prefix }) {
  const taken = new Set(deskIdentifiers);
  let ordinal = highestOrdinal(threadIdentifiers, prefix) + 1;
  while (taken.has(`${prefix}${formatOrdinal(ordinal)}`)) {
    ordinal += 1;
  }
  return `${prefix}${formatOrdinal(ordinal)}`;
}

/* ------------------------------------------------------------------------- */
/* The invariant gate                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Hand the finished document to the validator and return it, or throw.
 *
 * @param {object} desk the clone that was just advanced
 * @returns {object} the same clone, proven valid
 * @throws {DeskSessionError} `DESK_INVARIANT_VIOLATED` with the first eight validator errors
 */
function finishDesk(desk) {
  const check = validateDeskDocument(desk);
  if (!check.ok) {
    throw new DeskSessionError(
      `the desk operation produced an invalid document (${check.errors.length} violation(s), first: ${
        check.errors[0]?.path ?? '$'
      } ${check.errors[0]?.message ?? 'unknown'})`,
      {
        code: 'DESK_INVARIANT_VIOLATED',
        details: {
          errors: check.errors.slice(0, REPORTED_ERROR_LIMIT),
          errorCount: check.errors.length,
          deskId: typeof desk.deskId === 'string' ? desk.deskId : null,
        },
      },
    );
  }
  return desk;
}

/* ------------------------------------------------------------------------- */
/* Session verbs                                                              */
/* ------------------------------------------------------------------------- */

/**
 * Open a thread on the desk.
 *
 * A thread starts `Open` with no messages, no draft cards and no cited references. Everything that
 * makes it meaningful later is a separate verb, so the document never records a thread that claims
 * a conclusion nobody had yet.
 *
 * @param {object} desk desk document (must already pass `validateDeskDocument`)
 * @param {{ threadId: string, title: string, topicType: string }} request
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DESK_ARGUMENT` / `DESK_INVARIANT_VIOLATED`
 */
export function openThread(desk, { threadId, title, topicType } = {}) {
  const next = cloneDesk(desk);
  const threads = requireThreadList(next);
  threads.push({
    threadId,
    title,
    topicType,
    statusType: 'Open',
    messages: [],
    draftCards: [],
    referenceIds: [],
  });
  return finishDesk(next);
}

/**
 * Post one message into a thread.
 *
 * `createdAtOrder` is the conversation order the document records: the one-based position this
 * message takes in its thread, derived from the messages already present rather than from a clock,
 * so two runs that replay the same conversation produce the same document.
 *
 * Authorship is deliberately not re-checked here. A `Human` writes as themselves (role `null`) and
 * an `Agent` must write in one of the declared seats; the document validator owns that rule and
 * reports it as `MESSAGE_AUTHOR_ROLE_MISMATCH` inside the invariant violation, so there is exactly
 * one place where the pairing is defined. `participantRoleType` defaults to `null`, which is the
 * only legal value for a human message and an immediate validator error for an agent message that
 * forgot its seat.
 *
 * @param {object} desk desk document
 * @param {{
 *   threadId: string,
 *   authorType: string,
 *   participantRoleType?: string | null,
 *   body: string,
 * }} request
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DESK_ARGUMENT` / `UNKNOWN_THREAD` /
 *   `DESK_INVARIANT_VIOLATED`
 */
export function postMessage(
  desk,
  { threadId, authorType, participantRoleType = null, body } = {},
) {
  const next = cloneDesk(desk);
  const thread = requireThread(next, threadId);
  const messages = requireRecordList(thread, 'messages');

  const messageId = allocateIdentifier({
    threadIdentifiers: collectIdentifiers(messages, 'messageId'),
    deskIdentifiers: collectDeskIdentifiers(next, 'messages', 'messageId'),
    prefix: MESSAGE_ID_PREFIX,
  });
  const createdAtOrder = messages.length + 1;

  messages.push({
    messageId,
    authorType,
    participantRoleType,
    body,
    createdAtOrder,
  });
  return finishDesk(next);
}

/**
 * Propose a draft card in a thread.
 *
 * A proposal is not a conclusion: the card starts `Draft` with no decision rationale, and only
 * `decideDraftCard` can move it. `sourceMessageIds` cites the messages the proposal was distilled
 * from - copied, not aliased, so a caller cannot keep editing the array after the call - because
 * that citation is how a committer later checks the statement against what was actually said.
 *
 * @param {object} desk desk document
 * @param {{
 *   threadId: string,
 *   cardType: string,
 *   statement: string,
 *   sourceMessageIds?: string[],
 * }} request
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DESK_ARGUMENT` / `UNKNOWN_THREAD` /
 *   `DESK_INVARIANT_VIOLATED`
 */
export function proposeDraftCard(
  desk,
  { threadId, cardType, statement, sourceMessageIds = [] } = {},
) {
  const next = cloneDesk(desk);
  const thread = requireThread(next, threadId);
  const cards = requireRecordList(thread, 'draftCards');

  const cardId = allocateIdentifier({
    threadIdentifiers: collectIdentifiers(cards, 'cardId'),
    deskIdentifiers: collectDeskIdentifiers(next, 'draftCards', 'cardId'),
    prefix: CARD_ID_PREFIX,
  });

  cards.push({
    cardId,
    cardType,
    statusType: CARD_STATUS_TYPE_DRAFT,
    statement,
    // A caller that leaves the citations out proposes a card with no evidence; a caller that passes
    // a non-array is left as-is so the validator reports the shape defect instead of this layer
    // silently inventing an empty list.
    sourceMessageIds: Array.isArray(sourceMessageIds) ? [...sourceMessageIds] : sourceMessageIds,
    decisionRationale: null,
  });
  return finishDesk(next);
}

/**
 * Record a human verdict on a draft card.
 *
 * `Commit` moves the card to `Committed` and REQUIRES a written reason: a committed card is what the
 * intent contract and the blockout guideline are derived from, so the desk has to say why it holds -
 * otherwise the pipeline would consume a conclusion no one can defend a year later. `Hold` parks the
 * card in `PendingReview` and `Discard` retires it as `Discarded`; for those two the reason is
 * optional. A blank or whitespace-only rationale is recorded as `null` rather than as a string that
 * looks like reasoning but says nothing.
 *
 * @param {object} desk desk document
 * @param {{
 *   threadId: string,
 *   cardId: string,
 *   decisionType: string,
 *   decisionRationale?: string | null,
 * }} request
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DECISION_TYPE` / `INVALID_DECISION_RATIONALE` /
 *   `UNKNOWN_THREAD` / `UNKNOWN_CARD` / `MISSING_DECISION_RATIONALE` / `DESK_INVARIANT_VIOLATED`
 */
export function decideDraftCard(
  desk,
  { threadId, cardId, decisionType, decisionRationale = null } = {},
) {
  // The verdict is checked before the document is touched: an unknown verdict is not a document
  // defect but a caller mistake, and it must never reach the allocator or the validator.
  if (!DESK_DECISION_TYPES.includes(decisionType)) {
    throw new DeskSessionError(
      `"${String(decisionType)}" is not a desk decision; a card can only be Committed, Held or Discarded`,
      {
        code: 'INVALID_DECISION_TYPE',
        details: {
          decisionType: typeof decisionType === 'string' ? decisionType : null,
          receivedType: describeValue(decisionType),
          allowedDecisionTypes: [...DESK_DECISION_TYPES],
        },
      },
    );
  }
  if (decisionRationale !== null && typeof decisionRationale !== 'string') {
    throw new DeskSessionError(
      `decisionRationale must be a string or null, received ${describeValue(decisionRationale)}`,
      {
        code: 'INVALID_DECISION_RATIONALE',
        details: { decisionType, receivedType: describeValue(decisionRationale) },
      },
    );
  }

  const next = cloneDesk(desk);
  const thread = requireThread(next, threadId);
  const card = requireDraftCard(next, thread, cardId);

  const rationale =
    typeof decisionRationale === 'string' && decisionRationale.trim().length > 0
      ? decisionRationale
      : null;

  if (decisionType === 'Commit' && rationale === null) {
    throw new DeskSessionError(
      `card "${String(cardId)}" cannot be Committed without a decisionRationale: the contract and the blockout are derived from committed cards, so the reason has to be written down`,
      {
        code: 'MISSING_DECISION_RATIONALE',
        details: {
          threadId: typeof thread.threadId === 'string' ? thread.threadId : null,
          cardId: typeof card.cardId === 'string' ? card.cardId : null,
          decisionType,
          receivedType: describeValue(decisionRationale),
        },
      },
    );
  }

  card.statusType = CARD_STATUS_TYPE_BY_DECISION_TYPE[decisionType];
  card.decisionRationale = rationale;
  return finishDesk(next);
}

/**
 * Archive a thread.
 *
 * Archiving is how a lounge retires a discussion whose conclusions are already committed, without
 * deleting the evidence behind them. It is idempotent: archiving an archived thread returns a new
 * but otherwise identical document, so a double click cannot fail.
 *
 * @param {object} desk desk document
 * @param {{ threadId: string }} request
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DESK_ARGUMENT` / `UNKNOWN_THREAD` /
 *   `DESK_INVARIANT_VIOLATED`
 */
export function archiveThread(desk, { threadId } = {}) {
  const next = cloneDesk(desk);
  const thread = requireThread(next, threadId);
  thread.statusType = THREAD_STATUS_TYPE_ARCHIVED;
  return finishDesk(next);
}

/**
 * Replace the world blueprint the desk has agreed on.
 *
 * WHY THIS IS A SESSION VERB AND NOT A FREE-FORM EDIT. Everything else on a desk is a conversation;
 * the blueprint is the one part that has to become geometry, so it is written through the same
 * validate-then-accept path as a message or a card. A caller that could poke `desk.worldBlueprint`
 * directly would be able to hand Stage 1 a document no validator ever saw.
 *
 * The whole blueprint is replaced rather than merged: a biome that was deleted in the discussion must
 * disappear from the world, and a merge would make deletion impossible to express.
 *
 * @param {object} desk desk document
 * @param {{
 *   worldBoundsMeters?: number[],
 *   designSpineNotes?: string[],
 *   biomeRegions?: object[],
 * }} request any omitted field keeps its current value
 * @returns {object} a new desk document; the argument is untouched
 * @throws {DeskSessionError} `INVALID_DESK_ARGUMENT` / `INVALID_BLUEPRINT_VALUE` /
 *   `DESK_INVARIANT_VIOLATED`
 */
export function setWorldBlueprint(desk, request = {}) {
  if (!isPlainObject(request)) {
    throw new DeskSessionError('setWorldBlueprint requires a request object', {
      code: 'INVALID_DESK_ARGUMENT',
      details: { receivedType: typeof request },
    });
  }
  const next = cloneDesk(desk);
  const blueprint = next.worldBlueprint;
  if (request.worldBoundsMeters !== undefined) {
    blueprint.worldBoundsMeters = request.worldBoundsMeters;
  }
  if (request.designSpineNotes !== undefined) {
    blueprint.designSpineNotes = request.designSpineNotes;
  }
  if (request.biomeRegions !== undefined) {
    blueprint.biomeRegions = request.biomeRegions;
  }
  return finishDesk(next);
}