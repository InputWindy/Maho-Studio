/**
 * Maho Studio - pre-production desk plugin: entry and the `runPreProductionDesk` hook.
 *
 * WHAT THIS HOOK IS
 *   The desk's one job for the pipeline: take the document a lounge has been holding and turn it into
 *   the two artifacts the pipeline can consume - an `intent_contract/v1` and, from that contract, a
 *   frozen `blockout_guideline/v1` which is the sole input Stage 1 accepts. One call therefore moves a
 *   conversation one action forward AND restates the conclusions, so a caller can never hold a desk
 *   whose derived artifacts describe a previous version of it.
 *
 * WHY THE DERIVATIONS ARE NEVER CACHED
 *   A cache here would need an invalidation rule, and the only correct invalidation rule is "the desk
 *   changed" - which is exactly what recomputing means. The derivations are cheap, deterministic and
 *   pure, and they already report what they could not derive as refusals rather than by throwing, so
 *   every call returns a contract and a guideline that belong to the desk returned beside them. A
 *   stale pair is impossible by construction instead of by discipline.
 *
 * WHY THE ACTION IS A CLOSED SET
 *   A desk is the human-decision surface of the pipeline. An unrecognised action would mean a caller
 *   believes something happened to the document that this build cannot do; reporting a specific
 *   `UNKNOWN_DESK_ACTION` at the seam is the difference between a visible protocol gap and a silent
 *   no-op that loses a producer's decision.
 *
 * WHERE VALIDATION LIVES
 *   The session layer validates the document it produces, and the two derivation layers report their
 *   own refusals. This hook adds only what is about the REQUEST: is there a desk, is there an action,
 *   is the action one this build implements. It does not re-check the document's shape, because a
 *   second opinion would drift from the single authority in `desk_document.mjs`.
 */

import { isPlainObject } from '../../src/core/canonical.mjs';
import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';

import { deriveBlockoutGuideline } from './blockout_derivation.mjs';
import { deriveIntentContract } from './contract_derivation.mjs';
import {
  archiveThread,
  setWorldBlueprint,
  decideDraftCard,
  openThread,
  postMessage,
  proposeDraftCard,
} from './desk_session.mjs';

/* ------------------------------------------------------------------------- */
/* Vocabulary                                                                 */
/* ------------------------------------------------------------------------- */

/** The closed set of actions a caller may ask the desk for. */
export const DESK_ACTION_TYPES = Object.freeze([
  'OpenThread',
  'PostMessage',
  'ProposeDraftCard',
  'DecideDraftCard',
  'ArchiveThread',
  'SetWorldBlueprint',
  'DeriveOnly',
]);

/**
 * Action -> session verb. `DeriveOnly` is deliberately absent: it is the action that changes nothing
 * about the document and only asks for the derived pair, so it has no verb to dispatch to.
 */
const SESSION_OPERATION_BY_ACTION_TYPE = Object.freeze({
  OpenThread: openThread,
  PostMessage: postMessage,
  ProposeDraftCard: proposeDraftCard,
  DecideDraftCard: decideDraftCard,
  ArchiveThread: archiveThread,
  SetWorldBlueprint: setWorldBlueprint,
});

/** The action that leaves the document alone and only recomputes the derived artifacts. */
const ACTION_TYPE_DERIVE_ONLY = 'DeriveOnly';

/** Source tags that tell a caller which derivation produced a refusal. */
const REFUSAL_SOURCE_CONTRACT = 'contract';
const REFUSAL_SOURCE_BLOCKOUT = 'blockout';

/* ------------------------------------------------------------------------- */
/* Error type                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Raised when the hook itself cannot run: no request, no desk, or an action this build does not
 * implement. Document and session problems keep their own codes and are re-thrown untouched.
 */
export class DeskPluginError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, details?: object, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'DeskPluginError';
    this.code = options.code ?? 'DESK_PLUGIN_ERROR';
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
/* The hook                                                                   */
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

/** Tag every refusal from one derivation with the derivation it came from. */
function tagRefusals(refusals, source) {
  if (!Array.isArray(refusals)) {
    return [];
  }
  return refusals.map((refusal) => ({ ...refusal, source }));
}

/**
 * Advance the desk by one action and restate what it now implies.
 *
 * @param {{ desk?: object, action?: object }} request
 * @returns {{
 *   desk: object,
 *   contract: object | null,
 *   guideline: object | null,
 *   refusals: Array<{ code: string, message: string, details: object, source: string }>,
 * }}
 *   `desk` is the advanced document (the same object on `DeriveOnly`, since nothing was changed);
 *   `contract` / `guideline` are freshly derived from it and are `null` only when the corresponding
 *   derivation refused - the refusals say why;
 *   each refusal carries `source: 'contract'` or `'blockout'` so a caller can tell "the desk has not
 *   concluded enough yet" from "the world blueprint cannot be turned into a blockout".
 * @throws {DeskPluginError} `INVALID_DESK_REQUEST` / `UNKNOWN_DESK_ACTION` / `INVALID_DESK_DOCUMENT`
 * @throws {DeskSessionError} whatever the session verb refused, with its own code
 */
export function runPreProductionDesk(request) {
  if (!isPlainObject(request)) {
    throw new DeskPluginError(
      `runPreProductionDesk requires a request object with desk and action, received ${describeValue(request)}`,
      { code: 'INVALID_DESK_REQUEST', details: { receivedType: describeValue(request) } },
    );
  }

  const { desk, action } = request;
  const actionType = isPlainObject(action) ? action.actionType : undefined;
  const derivesOnly = actionType === ACTION_TYPE_DERIVE_ONLY;
  const operation = Object.prototype.hasOwnProperty.call(
    SESSION_OPERATION_BY_ACTION_TYPE,
    actionType,
  )
    ? SESSION_OPERATION_BY_ACTION_TYPE[actionType]
    : null;

  if (!derivesOnly && operation === null) {
    throw new DeskPluginError(
      `"${String(actionType)}" is not a desk action; this build implements ${DESK_ACTION_TYPES.join(', ')}`,
      {
        code: 'UNKNOWN_DESK_ACTION',
        details: {
          actionType: typeof actionType === 'string' ? actionType : null,
          receivedType: describeValue(actionType),
          allowedActionTypes: [...DESK_ACTION_TYPES],
        },
      },
    );
  }

  if (!isPlainObject(desk)) {
    throw new DeskPluginError(
      `the desk hook requires a desk document, received ${describeValue(desk)}`,
      { code: 'INVALID_DESK_DOCUMENT', details: { receivedType: describeValue(desk) } },
    );
  }

  // A session verb reads the payload it needs from the action by name (`threadId`, `cardId`, ...);
  // `actionType` rides along in the same object and is simply not one of those names.
  const nextDesk = operation === null ? desk : operation(desk, action);

  // Always recompute, in dependency order: the contract is the guideline's only contract input.
  const contractResult = deriveIntentContract(nextDesk);
  const contract = contractResult.contract;
  const blockoutResult = deriveBlockoutGuideline({ desk: nextDesk, contract });

  const refusals = [
    ...tagRefusals(contractResult.refusals, REFUSAL_SOURCE_CONTRACT),
    ...tagRefusals(blockoutResult.refusals, REFUSAL_SOURCE_BLOCKOUT),
  ];

  return {
    desk: nextDesk,
    contract,
    guideline: blockoutResult.guideline,
    refusals,
  };
}

/* ------------------------------------------------------------------------- */
/* Plugin factory                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Build the plugin. The manifest comes from `plugin.json` through the loader, so this factory never
 * invents its own identity.
 *
 * @param {{ manifest: object }} context
 * @returns {{ manifest: object, hooks: object }}
 */
export default function createPreProductionDeskPlugin({ manifest }) {
  return definePgpPlugin({
    manifest,
    hooks: {
      runPreProductionDesk,
    },
  });
}