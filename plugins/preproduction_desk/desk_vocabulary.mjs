/**
 * Maho Studio - pre-production desk plugin: the closed desk vocabulary.
 *
 * WHAT THIS FILE IS FOR AND WHY ITS VOCABULARIES ARE CLOSED
 *   The desk document is the human-decision surface that feeds the asset pipeline: producers,
 *   directors and architects talk, and their agreed conclusions become an intent contract and then
 *   a frozen blockout guideline. Every value that crosses that seam is enumerated in this one file
 *   so the document validator, the contract derivation, the blockout derivation and the session
 *   operations cannot drift into three spellings of "Committed". The sets are CLOSED on purpose: a
 *   desk is a frozen document, so once a card is committed the pipeline consumes it without asking
 *   a human again; an open-ended string would let a caller smuggle in meaning the derivation layers
 *   do not handle ("Approved", "TODO", "committed") and that failure would only surface three
 *   stages later as a blockout nobody asked for. Closed sets turn every unsupported value into a
 *   validation error at the moment of writing - the only place a human is present to fix it - so
 *   adding a value is always a deliberate, reviewable edit to this file and never an accident in a
 *   caller. Field names and enum values stay English; only the human-readable role labels below
 *   are Chinese, because they are display text and never participate in a decision.
 */

/* ------------------------------------------------------------------------- */
/* Participants and authorship                                                */
/* ------------------------------------------------------------------------- */

/** The seats a desk may host. A message may only be written in one of these voices. */
export const DESK_PARTICIPANT_ROLE_TYPES = Object.freeze([
  'ProducerOrchestrator',
  'CreativeDirector',
  'NarrativeDirector',
  'ArtDirector',
  'ChiefArchitect',
]);

/** Who wrote a message. `Human` carries no role, `Agent` must carry one. */
export const DESK_MESSAGE_AUTHOR_TYPES = Object.freeze(['Human', 'Agent']);

/* ------------------------------------------------------------------------- */
/* Threads and messages                                                       */
/* ------------------------------------------------------------------------- */

/** Which conversation a thread belongs to. Drives reading order, not authority. */
export const DESK_TOPIC_TYPES = Object.freeze([
  'Creative',
  'Narrative',
  'Art',
  'Technical',
  'Production',
]);

/** A thread's lifecycle. `Committed` means the desk has taken what it needs from it. */
export const DESK_THREAD_STATUS_TYPES = Object.freeze(['Open', 'Committed', 'Archived']);

/* ------------------------------------------------------------------------- */
/* Draft cards and decisions                                                  */
/* ------------------------------------------------------------------------- */

/** The types of conclusion a desk may propose. Each one maps to a contract field (or to none). */
export const DESK_DRAFT_CARD_TYPES = Object.freeze([
  'DesignPillar',
  'StyleBibleEntry',
  'LoreEntity',
  'QuestOutline',
  'TechnicalConstraint',
]);

/** A card's lifecycle. Only `Committed` cards are consumed by contract derivation. */
export const DESK_CARD_STATUS_TYPES = Object.freeze([
  'Draft',
  'Committed',
  'PendingReview',
  'Discarded',
]);

/** The three verdicts a human may return on a proposed card. */
export const DESK_DECISION_TYPES = Object.freeze(['Commit', 'Hold', 'Discard']);

/**
 * Draft card type -> intent-contract field.
 * `null` = not a contract field: narrative material sits outside the 6 KiB contract's semantic
 * boundary, so it is recorded for review but can never be promoted into the contract.
 */
export const DESK_CARD_CONTRACT_FIELD_BY_TYPE = Object.freeze({
  DesignPillar: 'experiencePillars',
  StyleBibleEntry: 'antiWhiteboxRules',
  TechnicalConstraint: 'antiWhiteboxRules',
  LoreEntity: null,
  QuestOutline: null,
});

/* ------------------------------------------------------------------------- */
/* References                                                                 */
/* ------------------------------------------------------------------------- */

/** What a reference document is. References are cited evidence, never decisions. */
export const DESK_REFERENCE_TYPES = Object.freeze([
  'DesignOutline',
  'WorldNote',
  'TechnicalDoc',
  'StyleReference',
  'ConstraintNote',
]);

/* ------------------------------------------------------------------------- */
/* Limits                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Every hard bound the desk enforces. Kept in one table so the validator, the session operations
 * and the derivation layers read the same numbers instead of repeating literals.
 */
export const DESK_LIMITS = Object.freeze({
  maxPillars: 6,
  maxRules: 10,
  maxStatementChars: 160,
  maxRationaleChars: 400,
  maxMessageChars: 20000,
  maxReferenceChars: 200000,
  maxThreads: 32,
  maxMessagesPerThread: 200,
  maxCardsPerThread: 64,
  contractMaxBytes: 6144,
  maxBiomeRegions: 32,
  maxDesignSpineNotes: 24,
});

/* ------------------------------------------------------------------------- */
/* Identifiers                                                                */
/* ------------------------------------------------------------------------- */

/** Strict identifier: `[a-z0-9]([a-z0-9_]*[a-z0-9])?`, 1..64 characters. */
export const DESK_IDENTIFIER_PATTERN = /^[a-z0-9](?:[a-z0-9_]*[a-z0-9])?$/;

/**
 * True when `value` is a legal desk identifier. Identifier shape is checked here and only here so
 * that desk ids, thread ids, message ids, card ids and reference ids can never disagree.
 */
export function isDeskIdentifier(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 64 &&
    DESK_IDENTIFIER_PATTERN.test(value)
  );
}

/* ------------------------------------------------------------------------- */
/* Human-readable labels (display text only, never used in a decision)         */
/* ------------------------------------------------------------------------- */

const PARTICIPANT_LABELS = Object.freeze({
  ProducerOrchestrator: '制作人',
  CreativeDirector: '创意总导演',
  NarrativeDirector: '世界总编剧',
  ArtDirector: '艺术总监',
  ChiefArchitect: '首席架构师',
});

const UNKNOWN_PARTICIPANT_LABEL = '未知角色';

/**
 * Short Chinese display label for a participant role. Returns `未知角色` for anything that is not
 * one of the five closed roles, including non-strings and prototype key names such as `toString`.
 */
export function deskParticipantLabel(participantRoleType) {
  if (typeof participantRoleType !== 'string') {
    return UNKNOWN_PARTICIPANT_LABEL;
  }
  if (!Object.prototype.hasOwnProperty.call(PARTICIPANT_LABELS, participantRoleType)) {
    return UNKNOWN_PARTICIPANT_LABEL;
  }
  return PARTICIPANT_LABELS[participantRoleType];
}
