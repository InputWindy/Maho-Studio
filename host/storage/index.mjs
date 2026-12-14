// Project host storage surface.
//
// Only the project host selects filesystem stores. The ledger receives ports.

import { createEvidenceService as assembleEvidence } from '../../src/evidence/index.mjs';
import { createContentStore } from './content_store.mjs';
import { createJournalStore } from './journal_store.mjs';

export async function createEvidenceService({ root }) {
  const contentStore = await createContentStore({ root });
  const journalStore = await createJournalStore({ root });
  return assembleEvidence({ contentStore, journalStore });
}

export { createContentStore, createJournalStore };
export { StoreError, diagnosticOf, isStoreError, storeFailure } from './errors.mjs';
export {
  validateArtifactRef,
  validateAttempt,
  validateCommitProof,
  validateDecision,
  validateEventRecord,
  validateIntent,
  validateReceipt,
  validateReconciliation,
  validateReview,
  validateValue,
} from './record_validation.mjs';
