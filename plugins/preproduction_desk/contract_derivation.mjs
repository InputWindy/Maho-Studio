/**
 * Maho Studio - pre-production desk plugin: desk document -> intent contract.
 *
 * The desk holds human decisions of unbounded size; the contract is the one
 * frozen object every later stage must honour. Narrowing from the first to the
 * second is lossy in exactly one direction: anything that does not fit is
 * refused with an explicit code and the whole contract is withheld, never
 * truncated. A project can therefore never ship an intent contract that quietly
 * dropped a pillar somebody committed to.
 *
 * Rules implemented here (spec section 5):
 *   1. only draft cards with `statusType === 'Committed'` are considered;
 *   2. card types mapped to `null` in `DESK_CARD_CONTRACT_FIELD_BY_TYPE`
 *      (LoreEntity, QuestOutline) never enter the contract - narrative material
 *      lives outside a 6 KiB intent document - and are instead reported through
 *      the informational `NARRATIVE_OUT_OF_CONTRACT` refusal;
 *   3. more than `DESK_LIMITS.maxPillars` pillars or more than
 *      `DESK_LIMITS.maxRules` rules voids the whole contract;
 *   4. a canonical serialisation above `DESK_LIMITS.contractMaxBytes` voids it
 *      as well, reporting the measured `details.byteLength`;
 *   5. no committed pillar and no committed rule voids it (`CONTRACT_EMPTY`);
 *   6. ids are `pillar_0001` / `rule_0001` ... assigned in commit order, i.e. the
 *      order the cards appear in the document (threads in array order, cards in
 *      array order). Nothing is sorted here, and no Map/Set iteration order ever
 *      reaches the result;
 *   7. a statement repeated verbatim keeps its first occurrence, later ones are
 *      skipped with `DUPLICATE_CONTRACT_STATEMENT`;
 *   8. the result is plain canonical-encodable JSON, so `contentHash` over it is
 *      byte-stable across runs, hosts and Node.js versions.
 *
 * Limits and cardinality live in `desk_vocabulary.mjs` so that the desk
 * validators and this derivation can never drift apart; the plugin integration
 * test asserts the two agree.
 */

import { Buffer } from 'node:buffer';

import {
  canonicalStringify,
  contentHash,
  hasOwn,
  isPlainObject,
} from '../../src/core/canonical.mjs';
import { STYLE_TYPES } from '../../src/core/ir_schemas.mjs';
import { DESK_CARD_CONTRACT_FIELD_BY_TYPE, DESK_LIMITS } from './desk_vocabulary.mjs';

export const INTENT_CONTRACT_SCHEMA = 'maho.pgp.intent_contract/v1';
export const INTENT_CONTRACT_SCHEMA_VERSION = 1;

/** Desk documents are named `desk_<slug>`; contracts are `contract_<slug>`. */
const DESK_ID_PREFIX = 'desk_';
const CONTRACT_ID_PREFIX = 'contract_';
/** Coarse shape guard only: the authoritative identifier pattern lives in the desk validators. */
const DESK_SLUG_SHAPE = /^[a-z0-9_]+$/;

const PILLAR_ID_PREFIX = 'pillar_';
const RULE_ID_PREFIX = 'rule_';
const CONTRACT_ORDINAL_WIDTH = 4;

const PILLAR_FIELD = 'experiencePillars';
const RULE_FIELD = 'antiWhiteboxRules';

/** Raised only for an argument that is not a desk object at all. */
export class ContractDerivationError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, details?: object }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'ContractDerivationError';
    this.code = options.code ?? 'CONTRACT_DERIVATION_ERROR';
    this.details = options.details ?? {};
  }
}

/* ------------------------------------------------------------------------- */
/* Public API                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Derive the frozen intent contract from a desk document.
 *
 * Never throws for a merely invalid desk: every reason a contract cannot be
 * produced is reported as a refusal, so the caller can keep the conversation
 * alive and tell the humans what to change. Only a non-object argument throws,
 * because that is a programming error rather than a content problem.
 *
 * @param {object} desk desk document (expected to pass `validateDeskDocument`)
 * @returns {{ contract: object|null, refusals: Array<{ code: string, message: string, details: object }> }}
 */
export function deriveIntentContract(desk) {
  if (!isPlainObject(desk)) {
    throw new ContractDerivationError('deriveIntentContract requires a desk document object', {
      code: 'INVALID_DESK_ARGUMENT',
      details: { receivedTypeOf: typeof desk },
    });
  }

  const refusals = [];
  const contractId = readContractId(desk, refusals);
  const styleType = readStyleType(desk, refusals);
  const { pillars, rules, committedCardCount } = collectCommittedStatements(desk, refusals);

  // Both budgets are measured on the surviving entries, i.e. after duplicate
  // statements collapsed: a pillar somebody restated in a later thread is still
  // one pillar, so the budget counts distinct commitments rather than cards.
  const pillarOverflow = pillars.length > DESK_LIMITS.maxPillars;
  if (pillarOverflow) {
    refusals.push(createRefusal(
      'CONTRACT_PILLAR_LIMIT',
      `the desk committed ${pillars.length} experience pillars but an intent contract holds at most ${DESK_LIMITS.maxPillars}`,
      { pillarCount: pillars.length, maxPillars: DESK_LIMITS.maxPillars },
    ));
  }

  const ruleOverflow = rules.length > DESK_LIMITS.maxRules;
  if (ruleOverflow) {
    refusals.push(createRefusal(
      'CONTRACT_RULE_LIMIT',
      `the desk committed ${rules.length} anti-whitebox rules but an intent contract holds at most ${DESK_LIMITS.maxRules}`,
      { ruleCount: rules.length, maxRules: DESK_LIMITS.maxRules },
    ));
  }

  const isEmpty = pillars.length === 0 && rules.length === 0;
  if (isEmpty) {
    refusals.push(createRefusal(
      'CONTRACT_EMPTY',
      'the desk has no committed experience pillar and no committed anti-whitebox rule, so there is nothing to derive an intent contract from',
      { committedCardCount, pillarCount: 0, ruleCount: 0 },
    ));
  }

  if (contractId === null || styleType === null || pillarOverflow || ruleOverflow || isEmpty) {
    return { contract: null, refusals };
  }

  const candidate = {
    schemaType: INTENT_CONTRACT_SCHEMA,
    schemaVersion: INTENT_CONTRACT_SCHEMA_VERSION,
    contractId,
    styleType,
    experiencePillars: pillars,
    antiWhiteboxRules: rules,
  };

  // Byte count of the canonical form, i.e. exactly what a store would persist
  // and what `contentHash` would digest. The budget is the single authoritative
  // size gate: no per-statement cap is applied here, so an over-long statement
  // still reaches this check and fails loudly instead of being trimmed.
  const byteLength = Buffer.byteLength(canonicalStringify(candidate), 'utf8');
  if (byteLength > DESK_LIMITS.contractMaxBytes) {
    refusals.push(createRefusal(
      'CONTRACT_TOO_LARGE',
      `the canonical intent contract is ${byteLength} bytes, above the ${DESK_LIMITS.contractMaxBytes}-byte budget`,
      {
        byteLength,
        maxBytes: DESK_LIMITS.contractMaxBytes,
        pillarCount: pillars.length,
        ruleCount: rules.length,
      },
    ));
    return { contract: null, refusals };
  }

  return { contract: candidate, refusals };
}

/**
 * Stable content hash of a derived contract (spec rule 8).
 *
 * The contract carries no hash field of its own, so a caller that wants to
 * detect contract drift stores this alongside the document.
 *
 * @param {object} contract intent contract produced by `deriveIntentContract`
 * @returns {string} 64-hex SHA-256
 */
export function intentContractContentHash(contract) {
  return contentHash(contract);
}

/* ------------------------------------------------------------------------- */
/* Desk field readers                                                         */
/* ------------------------------------------------------------------------- */

function createRefusal(code, message, details) {
  return { code, message, details };
}

/**
 * `contractId` is `contract_` + the desk slug. Desks are validated upstream, so
 * only a structural mismatch can land here; the contract is withheld rather than
 * emitted with an unusable identifier.
 */
function readContractId(desk, refusals) {
  const deskId = desk.deskId;
  if (typeof deskId !== 'string' || !deskId.startsWith(DESK_ID_PREFIX)) {
    refusals.push(createRefusal(
      'INVALID_DESK_IDENTITY',
      `the desk id must be a string beginning with "${DESK_ID_PREFIX}"`,
      { deskId: typeof deskId === 'string' ? deskId : null },
    ));
    return null;
  }
  const deskSlug = deskId.slice(DESK_ID_PREFIX.length);
  if (deskSlug.length === 0 || !DESK_SLUG_SHAPE.test(deskSlug)) {
    refusals.push(createRefusal(
      'INVALID_DESK_IDENTITY',
      'the desk id must carry a non-empty lower_snake slug after its prefix',
      { deskId },
    ));
    return null;
  }
  return `${CONTRACT_ID_PREFIX}${deskSlug}`;
}

/**
 * `styleType` is copied from the desk, but only after checking it against the
 * frozen IR vocabulary: a contract that names a style the pipeline cannot
 * consume is worse than no contract.
 */
function readStyleType(desk, refusals) {
  const styleType = desk.styleType;
  if (typeof styleType === 'string' && STYLE_TYPES.includes(styleType)) {
    return styleType;
  }
  refusals.push(createRefusal(
    'INVALID_CONTRACT_STYLE_TYPE',
    'the desk style type must be one of the frozen pipeline style types',
    {
      styleType: typeof styleType === 'string' ? styleType : null,
      allowedStyleTypes: [...STYLE_TYPES],
    },
  ));
  return null;
}

/* ------------------------------------------------------------------------- */
/* Commit-order collection                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Walk the desk in document order and lift every committed card that belongs to
 * the contract into its target array.
 *
 * Ordering is the document order itself (threads in array order, then cards in
 * array order): it is deterministic by construction, needs no sort, and matches
 * the order in which the humans committed the cards.
 *
 * De-duplication is document-wide rather than per target array: an identical
 * sentence already sitting in the contract is redundant wherever it landed, and
 * the 6 KiB budget is shared by both arrays. The first occurrence therefore wins
 * even when a later card of another type repeats it.
 */
function collectCommittedStatements(desk, refusals) {
  const pillars = [];
  const rules = [];
  /** statement -> where it was first accepted; lookup only, never iterated. */
  const firstOccurrence = new Map();
  let committedCardCount = 0;

  const threads = Array.isArray(desk.threads) ? desk.threads : [];
  for (let threadIndex = 0; threadIndex < threads.length; threadIndex += 1) {
    const thread = threads[threadIndex];
    if (!isPlainObject(thread)) {
      continue;
    }
    const threadId = typeof thread.threadId === 'string' ? thread.threadId : null;
    const cards = Array.isArray(thread.draftCards) ? thread.draftCards : [];
    for (let cardIndex = 0; cardIndex < cards.length; cardIndex += 1) {
      const card = cards[cardIndex];
      if (!isPlainObject(card) || card.statusType !== 'Committed') {
        continue;
      }
      committedCardCount += 1;
      const cardId = typeof card.cardId === 'string' ? card.cardId : null;
      const location = { threadId, threadIndex, cardId, cardIndex };

      if (!hasOwn(DESK_CARD_CONTRACT_FIELD_BY_TYPE, card.cardType)) {
        refusals.push(createRefusal(
          'UNKNOWN_CONTRACT_CARD_TYPE',
          'the committed draft card carries a card type that no contract field maps to',
          { ...location, cardType: typeof card.cardType === 'string' ? card.cardType : null },
        ));
        continue;
      }

      const targetField = DESK_CARD_CONTRACT_FIELD_BY_TYPE[card.cardType];
      if (targetField === null) {
        // Narrative material is intentionally outside the intent contract.
        // Informational only: it never fails the contract.
        refusals.push(createRefusal(
          'NARRATIVE_OUT_OF_CONTRACT',
          'the committed draft card is narrative material that stays outside the intent contract and is recorded for review instead',
          { ...location, cardType: card.cardType },
        ));
        continue;
      }

      const statement = card.statement;
      if (typeof statement !== 'string' || statement.trim().length === 0) {
        refusals.push(createRefusal(
          'INVALID_CONTRACT_STATEMENT',
          'a committed draft card must carry a non-empty statement to enter the intent contract',
          { ...location, cardType: card.cardType },
        ));
        continue;
      }

      const previous = firstOccurrence.get(statement);
      if (previous !== undefined) {
        refusals.push(createRefusal(
          'DUPLICATE_CONTRACT_STATEMENT',
          'the statement already appears in the intent contract, so this later occurrence is skipped and the first one is kept',
          { ...location, cardType: card.cardType, firstOccurrence: previous },
        ));
        continue;
      }

      const targetList = targetField === PILLAR_FIELD ? pillars : rules;
      const entry = targetField === PILLAR_FIELD
        ? {
          pillarId: createOrdinalId(PILLAR_ID_PREFIX, targetList.length + 1),
          statement,
        }
        : {
          ruleId: createOrdinalId(RULE_ID_PREFIX, targetList.length + 1),
          statement,
        };
      targetList.push(entry);
      firstOccurrence.set(statement, {
        threadId,
        cardId,
        targetField,
        entryId: targetField === PILLAR_FIELD ? entry.pillarId : entry.ruleId,
      });
    }
  }

  return { pillars, rules, committedCardCount };
}

function createOrdinalId(prefix, ordinal) {
  return `${prefix}${String(ordinal).padStart(CONTRACT_ORDINAL_WIDTH, '0')}`;
}
