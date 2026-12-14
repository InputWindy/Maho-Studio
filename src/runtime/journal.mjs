// Persistence port for the run journal.
//
// The scheduler owns no files. It writes through the C05 evidence service and
// the journal store it exposes:
//
//   events      run.opened / run.appended / run.command / run.effect and the
//               dedicated review, decision, intent, commit-proof and receipt
//               records all live in one append-only hash-chained log, so replay
//               sees one order;
//   receipts    a terminal plugin answer is filed under its attempt identity, so
//               Evidence.receipt(attempt) and the origin index keep working;
//   reviews and decisions keep their frozen subject digests.
//
// Every failure becomes a RuntimeError carrying the storage code: a host can
// distinguish a broken chain from a refused duplicate without parsing text.

import { CODES } from './codes.mjs';
import { RuntimeError } from './errors.mjs';

export function createJournalPort(evidence) {
  const journalStore = evidence.journalStore ?? evidence.ledger?.journalStore ?? null;
  if (journalStore === null || journalStore === undefined) {
    throw new TypeError('createJournalPort needs an evidence service with a journal store');
  }

  function raise(error, context) {
    const code = typeof error.code === 'string' ? error.code : CODES.persistence;
    throw new RuntimeError(code, `${context}: ${error.message}`);
  }

  async function call(work, context) {
    try {
      const result = await work();
      if (result !== null && typeof result === 'object' && result.statusType !== undefined) {
        if (result.statusType === 'Rejected') {
          const diagnostic = result.diagnostics[0];
          throw new RuntimeError(diagnostic.code, `${context}: ${diagnostic.message}`, {
            diagnostics: result.diagnostics,
          });
        }
        return result.value;
      }
      return result;
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      raise(error, context);
    }
  }

  return {
    journalStore,

    openRun(runId) {
      return call(() => evidence.openRun(runId), `the run ${runId} cannot be opened in the journal`);
    },

    append(input) {
      return call(() => evidence.appendEvent(input), `the event ${input.eventType} cannot be appended`);
    },

    read(runId) {
      return call(() => evidence.read(runId, 0), `the journal of ${runId} cannot be read`);
    },

    fetch(payload) {
      return call(() => evidence.fetch(payload), `the payload ${payload} cannot be read`);
    },

    runIds() {
      return call(() => journalStore.runIds(), 'the run index cannot be read');
    },

    recordReceipt(attempt, receipt, options) {
      return call(() => journalStore.recordReceipt(attempt, receipt, options), `the receipt for ${attempt.attemptId} cannot be recorded`);
    },

    // A reconciliation never overwrites the plugin's terminal answer: it is a
    // separate record under the same attempt, exactly as C05 stores it.
    recordReconciliation(attempt, receipt, options) {
      return call(
        () => journalStore.recordReconciliation(attempt, receipt, options),
        `the reconciliation of ${attempt.attemptId} cannot be recorded`,
      );
    },

    recordReview(review, options) {
      return call(() => journalStore.recordReview(review, options), `the review of ${review.taskId}/${review.gateId} cannot be recorded`);
    },

    latestReview(runId, taskId, gateId) {
      return call(() => journalStore.latestReview(runId, taskId, gateId), 'the latest review cannot be read');
    },

    recordDecision(decision, options) {
      return call(() => journalStore.recordDecision(decision, options), `the decision ${decision.decisionId} cannot be recorded`);
    },

    listDecisions(runId) {
      return call(() => journalStore.listDecisions(runId), `the decisions of ${runId} cannot be read`);
    },

    recordIntent(intent, options) {
      return call(() => journalStore.recordIntent(intent, options), `the intent ${intent.operationId} cannot be recorded`);
    },

    recordCommitProof(proof, options) {
      return call(() => journalStore.recordCommitProof(proof, options), `the commit proof ${proof.operationId} cannot be recorded`);
    },
  };
}
