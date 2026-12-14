import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { createEvidenceService as injectEvidence } from '../../../src/evidence/index.mjs';
import { createContentStore, createJournalStore, createEvidenceService } from '../../../host/storage/index.mjs';
import {
  RUN_ID, attemptOf, expectOk, expectRejected, makeProducedReceipt, sealText, temporaryRoot,
} from '../../work-orders/C05/fixtures.mjs';

test('A07 | injected evidence ports and the project host read identical persistent records', async (t) => {
  const root = temporaryRoot(t);
  await assert.rejects(injectEvidence({ root }), TypeError);
  assert.deepEqual(await readdir(root), []);

  const contentStore = await createContentStore({ root });
  const journalStore = await createJournalStore({ root });
  const service = await injectEvidence({ contentStore, journalStore });
  const attempt = attemptOf('attempt.injected');
  try {
    expectOk(await service.openRun(RUN_ID));
    const artifact = await sealText(contentStore, 'catalog revision');
    const receipt = makeProducedReceipt({ attempt, artifact });
    expectOk(await service.recordReceipt(attempt, receipt, { actorId: 'host' }));
    expectRejected(await service.receipt({ ...attempt, planRevision: -1 }), 'journal.record-invalid');
    assert.deepEqual(expectOk(await service.receipt(attempt)), receipt);
  } finally {
    await service.close();
  }

  const reopened = await createEvidenceService({ root });
  try {
    const receipt = expectOk(await reopened.receipt(attempt));
    assert.deepEqual(receipt.attempt, attempt);
    assert.deepEqual(expectOk(await reopened.origins(receipt.result.outputs.out.artifact.content)), [attempt]);
  } finally {
    await reopened.close();
  }
});
