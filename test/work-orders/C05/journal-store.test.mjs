import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sha256Bytes, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { canonicalDigest, canonicalize } from '../../../src/core/canonical.mjs';
import { createJournalStore } from '../../../host/storage/journal_store.mjs';
import {
  attemptOf,
  makeDecision,
  makeIntent,
  makeProof,
  makeProducedReceipt,
  makeReconciliation,
  makeReview,
  temporaryRoot,
} from './fixtures.mjs';

const artifactRef = (text, dependencies = []) => ({
  content: sha256Utf8(text),
  bytes: Buffer.byteLength(text),
  dependencies,
});

async function withJournal(t) {
  const root = temporaryRoot(t);
  const journal = await createJournalStore({ root });
  return { root, journal };
}

async function rejectCode(promise, name, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, name);
    assert.equal(error.code, code);
    return true;
  });
}

test('C05 journal keeps a continuous hash chain and recovers it after reopening', async (t) => {
  const { root, journal } = await withJournal(t);
  await journal.openRun('run-1');

  const first = await journal.appendEvent({
    runId: 'run-1',
    eventType: 'run-opened',
    actorId: 'host-1',
    at: '2026-01-01T00:00:00.000Z',
    payload: { policy: sha256Utf8('policy'), revision: 1 },
  });
  const second = await journal.appendEvent({
    runId: 'run-1',
    eventType: 'task-bound',
    actorId: 'host-1',
    at: '2026-01-01T00:00:01.000Z',
    taskId: 'task-1',
    payload: { grantId: 'grant-1' },
  });
  const third = await journal.appendEvent({
    runId: 'run-1',
    eventType: 'receipt-recorded',
    actorId: 'host-1',
    at: '2026-01-01T00:00:02.000Z',
    taskId: 'task-1',
    attemptId: 'attempt-1',
    payload: { resolutionType: 'Executed' },
  });

  assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3]);
  assert.equal(first.previous, undefined, 'the first event omits previous');
  assert.ok(second.previous.startsWith('sha256:'));
  assert.notEqual(second.previous, third.previous);
  const payload = await journal.readPayload(second.payload);
  assert.equal(payload.grantId, 'grant-1');
  assert.deepEqual(await journal.readEvents('run-1', 2), [third]);
  await journal.close();

  const reopened = await createJournalStore({ root });
  const events = await reopened.readEvents('run-1', 0);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(events[1].previous, canonicalDigest(events[0]));
  assert.equal(events[2].previous, canonicalDigest(events[1]));
  assert.equal(events[2].payload, third.payload);
  assert.equal((await reopened.readPayload(first.payload)).revision, 1);
});

test('C05 journal keeps the plugin answer and the independent reconciliation apart', async (t) => {
  const { root, journal } = await withJournal(t);
  await journal.openRun('run-1');
  const attempt = attemptOf('attempt-1');
  const produced = artifactRef('artifact-1');
  const receipt = makeProducedReceipt({ attempt, artifact: produced });
  await journal.recordReceipt(attempt, receipt, { actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' });

  const evidence = artifactRef('reconciliation-evidence');
  const reconciled = makeReconciliation({
    attempt,
    operationId: 'op-attempt-1',
    reconciliation: { statusType: 'Unknown', diagnostics: [{ code: 'host.unknown', severityType: 'Warning', message: 'not confirmed yet' }] },
    artifacts: [evidence],
  });
  await journal.recordReconciliation(attempt, reconciled, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' });

  const merged = await journal.readReceipt(attempt);
  assert.equal(merged.result.statusType, 'Produced', 'the plugin terminal answer survives');
  assert.equal(merged.reconciliation.statusType, 'Unknown', 'the independent answer is merged in');
  const history = await journal.receiptHistory(attempt);
  assert.equal(history.result.result.statusType, 'Produced');
  assert.equal(history.reconciliations.length, 1);
  await journal.close();

  const reopened = await createJournalStore({ root });
  const after = await reopened.readReceipt(attempt);
  assert.equal(after.result.statusType, 'Produced');
  assert.equal(after.reconciliation.statusType, 'Unknown');
  assert.deepEqual(await reopened.origins(evidence.content), [attempt]);
});

test('C05 journal rejects a truncated, tampered or payload-corrupted log on reopen', async (t) => {
  const build = async () => {
    const root = temporaryRoot(t);
    const journal = await createJournalStore({ root });
    await journal.openRun('run-1');
    for (const index of [1, 2, 3]) {
      await journal.appendEvent({
        runId: 'run-1',
        eventType: `step-${index}`,
        actorId: 'host-1',
        at: `2026-01-01T00:00:0${index}.000Z`,
        payload: { index },
      });
    }
    await journal.close();
    return root;
  };
  const eventsRoot = (root) => join(root, 'journal', 'runs', 'run-1', 'events');

  // 1. The tail event is deleted while the head pointer still records it.
  const truncated = await build();
  const files = readdirSync(eventsRoot(truncated)).filter((name) => name !== 'head.json').sort();
  rmSync(join(eventsRoot(truncated), files[files.length - 1]));
  await rejectCode(createJournalStore({ root: truncated }), 'EventChainTruncated', 'journal.event-chain-truncated');

  // 2. One event digest is rewritten.
  const tampered = await build();
  const target = join(eventsRoot(tampered), files[1]);
  const record = JSON.parse(readFileSync(target, 'utf8'));
  writeFileSync(target, `${JSON.stringify({ ...record, eventType: 'rewritten' }, null, 2)}\n`);
  await rejectCode(createJournalStore({ root: tampered }), 'EventChainBroken', 'journal.event-chain-broken');

  // 3. A payload body no longer matches the digest the event records.
  const corrupted = await build();
  const first = JSON.parse(readFileSync(join(eventsRoot(corrupted), files[0]), 'utf8'));
  const payloadPath = join(corrupted, 'journal', 'payloads', `${first.payload.slice('sha256:'.length)}.json`);
  writeFileSync(payloadPath, '{"index":99}');
  await rejectCode(createJournalStore({ root: corrupted }), 'PayloadCorrupt', 'journal.payload-corrupt');
});

test('C05 journal rejects an origin index that disagrees with the receipts', async (t) => {
  const { root, journal } = await withJournal(t);
  await journal.openRun('run-1');
  const attempt = attemptOf('attempt-1');
  const produced = artifactRef('artifact-1');
  await journal.recordReceipt(attempt, makeProducedReceipt({ attempt, artifact: produced }), {
    actorId: 'host-1',
    at: '2026-01-01T00:00:00.000Z',
  });
  await journal.close();

  const originPath = join(root, 'journal', 'runs', 'run-1', 'origins', `${produced.content.slice(7)}.json`);
  const stored = JSON.parse(readFileSync(originPath, 'utf8'));
  writeFileSync(originPath, `${JSON.stringify([...stored, attemptOf('attempt-forged')], null, 2)}\n`);
  await rejectCode(createJournalStore({ root }), 'OriginIndexMismatch', 'journal.origin-index');
});

test('C05 journal persists decisions, intents and commit proofs and enforces their bindings', async (t) => {
  const { root, journal } = await withJournal(t);
  await journal.openRun('run-1');
  const attempt = attemptOf('attempt-publish', 'task-publish');
  const evidence = artifactRef('proof-evidence');
  const request = sha256Utf8('publish-request');
  const intent = makeIntent({ attempt, request });

  await rejectCode(
    journal.recordCommitProof(makeProof({ operationId: intent.operationId, request, evidence }), { runId: 'run-1' }),
    'IntentMissing',
    'intent.missing',
  );

  await journal.recordIntent(intent, { runId: 'run-1', actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' });
  await rejectCode(
    journal.recordIntent(
      { ...intent, operationId: 'op-second', target: { resourceId: 'asset-2', expectedRevision: null } },
      { runId: 'run-1', actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' },
    ),
    'IntentConflict',
    'intent.conflict',
  );
  await rejectCode(
    journal.recordCommitProof(
      makeProof({ operationId: intent.operationId, request: sha256Utf8('other-request'), evidence }),
      { runId: 'run-1' },
    ),
    'CommitProofConflict',
    'commit-proof.conflict',
  );
  const proof = makeProof({ operationId: intent.operationId, request, evidence });
  await journal.recordCommitProof(proof, { runId: 'run-1', actorId: 'host-1', at: '2026-01-01T00:00:02.000Z' });

  const review = makeReview({
    taskId: 'task-publish',
    gateId: 'gate-1',
    subjects: [{ type: { id: 'demo.bytes', version: '1.0.0', digest: sha256Utf8('demo-type') }, storageType: 'Artifact', artifact: evidence }],
    evidence: [evidence],
  });
  await journal.recordReview(review, { actorId: 'host-1', at: '2026-01-01T00:00:03.000Z' });
  const decision = makeDecision({ review, decisionId: 'decision-1' });
  await journal.recordDecision(decision, { actorId: 'host-1', at: '2026-01-01T00:00:04.000Z' });
  await journal.close();

  const reopened = await createJournalStore({ root });
  assert.deepEqual(await reopened.readIntent('run-1', intent.operationId), intent);
  assert.deepEqual(await reopened.readCommitProof('run-1', intent.operationId), proof);
  assert.deepEqual(await reopened.readDecision('run-1', 'decision-1'), decision);
  assert.equal((await reopened.listReviews('run-1')).length, 1);
});

test('C05 journal replays a pending redo transaction on open', async (t) => {
  const { root, journal } = await withJournal(t);
  await journal.openRun('run-1');
  const attempt = attemptOf('attempt-1');
  const produced = artifactRef('redo-artifact');
  const receipt = makeProducedReceipt({ attempt, artifact: produced });
  await journal.close();

  // Reconstruct the state a crash between "redo file written" and "steps
  // applied" leaves behind: the payload is durable, the receipt, origin index
  // and event are still only named by the pending transaction.
  const payloadBytes = Buffer.from(canonicalize(receipt), 'utf8');
  const payloadDigest = sha256Bytes(payloadBytes);
  writeFileSync(join(root, 'journal', 'payloads', `${payloadDigest.slice(7)}.json`), payloadBytes);
  const event = {
    runId: 'run-1',
    seq: 1,
    eventId: 'run-1-e000000000001',
    eventType: 'receipt',
    at: '2026-01-01T00:00:00.000Z',
    actorId: 'host-1',
    payload: payloadDigest,
    taskId: 'task-1',
    attemptId: 'attempt-1',
  };
  const transaction = {
    txnType: 'JournalTransaction',
    version: 1,
    txnId: 'txn-000000000001',
    runId: 'run-1',
    at: '2026-01-01T00:00:00.000Z',
    steps: [
      { stepType: 'Payload', digest: payloadDigest },
      { stepType: 'Receipt', attemptId: 'attempt-1', receipt },
      { stepType: 'OriginIndex', content: produced.content, attempts: [attempt] },
      { stepType: 'Event', event },
    ],
  };
  const transactionPath = join(root, 'journal', 'runs', 'run-1', 'txn', 'txn-000000000001.json');
  writeFileSync(transactionPath, JSON.stringify(transaction, null, 2) + '\n');

  const recovered = await createJournalStore({ root });
  const events = await recovered.readEvents('run-1', 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'receipt');
  assert.equal(events[0].previous, undefined);
  assert.equal((await recovered.readReceipt(attempt)).result.statusType, 'Produced');
  assert.deepEqual(await recovered.origins(produced.content), [attempt]);
  assert.equal(readdirSync(join(root, 'journal', 'runs', 'run-1', 'txn')).length, 0, 'the redo record is consumed');
});

test('C05 journal refuses a second, different terminal receipt for one attempt', async (t) => {
  const { journal } = await withJournal(t);
  await journal.openRun('run-1');
  const attempt = attemptOf('attempt-1');
  const first = makeProducedReceipt({ attempt, artifact: artifactRef('artifact-1') });
  await journal.recordReceipt(attempt, first, { actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' });
  // Repeating the identical record is idempotent.
  await journal.recordReceipt(attempt, first, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' });

  const second = makeProducedReceipt({ attempt, artifact: artifactRef('artifact-2') });
  await rejectCode(
    journal.recordReceipt(attempt, second, { actorId: 'host-1', at: '2026-01-01T00:00:02.000Z' }),
    'ReceiptConflict',
    'receipt.conflict',
  );
});
