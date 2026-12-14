// Evidence service assembly.
//
// `createEvidenceService(stores)` returns the read-only Evidence interface of
// host-v1 plus the write transactions that produce its records, lineage and
// bundle queries. Every method resolves to a protocol `Result`: domain failures
// become `Rejected` diagnostics, programming mistakes still throw.

import { CanonicalizationError } from '../core/canonical.mjs';
import { CoreError } from '../core/validators.mjs';
import { diagnosticOf, isStoreError } from './errors.mjs';
import { createBundleExporter } from './bundle.mjs';
import { createLedger } from './ledger.mjs';

function ok(value) {
  return { statusType: 'Ok', value };
}

function rejected(error) {
  return { statusType: 'Rejected', diagnostics: [diagnosticOf(error)] };
}

export async function createEvidenceService(stores = {}) {
  const contentStore = stores.contentStore ?? stores.content;
  const journalStore = stores.journalStore ?? stores.journal;
  if (!contentStore || !journalStore) {
    throw new TypeError('createEvidenceService needs injected { contentStore, journalStore }');
  }

  const ledger = createLedger({ contentStore, journalStore });
  const exportBundle = createBundleExporter({ ledger, contentStore });

  const guard = async (work) => {
    try {
      return ok(await work());
    } catch (error) {
      if (isStoreError(error)) return rejected(error);
      // A caller-supplied subject or value that the frozen core validators
      // refuse is a rejection, not a crash inside the evidence service.
      if (error instanceof CoreError || error instanceof CanonicalizationError) {
        return {
          statusType: 'Rejected',
          diagnostics: [{ code: error.code, severityType: 'Error', message: error.message }],
        };
      }
      throw error;
    }
  };

  return Object.freeze({
    // ---- Evidence interface (host-v1) ----
    read: (runId, afterSeq) => guard(() => ledger.read(runId, afterSeq)),
    fetch: (payload) => guard(() => ledger.fetch(payload)),
    receipt: (attempt) => guard(() => ledger.receipt(attempt)),
    origins: (content) => guard(() => ledger.origins(content)),

    // ---- write transactions ----
    openRun: (runId) => guard(() => ledger.openRun(runId)),
    appendEvent: (input) => guard(() => ledger.appendEvent(input)),
    recordReceipt: (attempt, record, options) => guard(() => ledger.recordReceipt(attempt, record, options)),
    recordReconciliation: (attempt, record, options) =>
      guard(() => ledger.recordReconciliation(attempt, record, options)),
    recordReview: (review, options) => guard(() => ledger.recordReview(review, options)),
    recordDecision: (decision, options) => guard(() => ledger.recordDecision(decision, options)),
    recordIntent: (intent, options) => guard(() => ledger.recordIntent(intent, options)),
    recordCommitProof: (proof, options) => guard(() => ledger.recordCommitProof(proof, options)),

    // ---- lineage and acceptance queries ----
    eventChain: (runId, afterSeq = 0) => guard(() => ledger.readEventChain(runId, afterSeq)),
    traceLineage: (subject) => guard(() => ledger.traceLineage(subject)),
    verifyDecision: (decision, options) => guard(() => ledger.verifyDecision(decision, options)),
    verifyDecisionForRevision: (request) => guard(() => ledger.verifyDecisionForRevision(request)),
    verifyPublishState: (value, options) => guard(() => ledger.verifyPublishState(value, options)),
    describeAcceptance: (request) => guard(() => ledger.describeAcceptance(request)),
    currentDecisions: (runId) => guard(() => ledger.currentDecisions(runId)),
    exportEvidenceBundle: (runId, revisionOrAttempt, options) =>
      guard(() => exportBundle(runId, revisionOrAttempt, options)),

    // ---- lifecycle and assembly escape hatch ----
    close: async () => {
      await journalStore.close();
      if (typeof contentStore.close === 'function') await contentStore.close();
    },
    ledger,
    contentStore,
    journalStore,
  });
}

export { createLedger } from './ledger.mjs';
export { createBundleExporter, findMachinePaths, sanitizeValue } from './bundle.mjs';
export { EvidenceError, evidenceFailure } from './errors.mjs';
