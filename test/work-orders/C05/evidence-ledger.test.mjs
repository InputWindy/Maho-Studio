import assert from 'node:assert/strict';
import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sha256Utf8, canonicalDigest } from '../../../src/core/canonical.mjs';
import { createEvidenceService } from '../../../host/storage/index.mjs';
import {
  COMPUTE_OPERATOR,
  POLICY,
  RUN_ID,
  PROVIDER,
  TYPE_REF,
  attemptOf,
  expectOk,
  expectRejected,
  makeAppliedReceipt,
  makeDecision,
  makeIntent,
  makeProof,
  makeProducedReceipt,
  makeReview,
  openService,
  sealText,
  temporaryRoot,
} from './fixtures.mjs';

const artifactPath = (root, content) => join(root, 'sha256', content.slice('sha256:'.length));

async function recordProduced(service, { attemptId, taskId = 'task-1', input, output, at }) {
  const attempt = attemptOf(attemptId, taskId);
  const receipt = makeProducedReceipt({ attempt, artifact: output, input });
  expectOk(await service.recordReceipt(attempt, receipt, { actorId: 'host-1', at }));
  return { attempt, receipt };
}

test('C05 two attempts with identical bytes share one content object and keep both receipts and origins', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;

  const input = await sealText(store, 'source-revision');
  const middle = await sealText(store, 'middle-revision', [input.content]);
  const firstOutput = await sealText(store, 'published-revision', [middle.content]);
  const secondOutput = await sealText(store, 'published-revision', [middle.content]);
  assert.equal(firstOutput.content, secondOutput.content, 'the content object is shared');

  const first = await recordProduced(service, {
    attemptId: 'attempt-1',
    input: middle,
    output: firstOutput,
    at: '2026-01-01T00:00:00.000Z',
  });
  const second = await recordProduced(service, {
    attemptId: 'attempt-2',
    input: middle,
    output: secondOutput,
    at: '2026-01-01T00:00:01.000Z',
  });

  const origins = expectOk(await service.origins(firstOutput.content));
  assert.deepEqual(
    origins.map((attempt) => attempt.attemptId),
    ['attempt-1', 'attempt-2'],
    'two independent receipts survive the shared content object',
  );
  const receiptA = expectOk(await service.receipt(first.attempt));
  const receiptB = expectOk(await service.receipt(second.attempt));
  assert.equal(receiptA.result.statusType, 'Produced');
  assert.equal(receiptB.result.statusType, 'Produced');
  assert.notEqual(receiptA.attempt.attemptId, receiptB.attempt.attemptId);
  assert.notEqual(receiptA.grantId, receiptB.grantId, 'each attempt consumed its own grant');
  // The computation condition digest is deliberately independent of the attempt,
  // so two identical computations share it while their receipts stay separate.
  assert.equal(receiptA.digest, receiptB.digest);
  assert.equal(receiptA.result.artifacts[0].content, receiptB.result.artifacts[0].content);

  const events = expectOk(await service.read(RUN_ID, 0));
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.seq), [1, 2]);
  assert.equal(events[0].previous, undefined);
  assert.equal(events[1].previous === undefined, false);
  const payload = expectOk(await service.fetch(events[1].payload));
  assert.equal(payload.attempt.attemptId, 'attempt-2');

  const traced = expectOk(await service.traceLineage(firstOutput.content));
  assert.equal(traced.rootType, 'Content');
  assert.deepEqual(
    traced.contents.map((entry) => entry.content),
    [input.content, middle.content, firstOutput.content].sort(),
  );
  assert.deepEqual(
    traced.inputs.map((entry) => entry.content),
    [input.content, middle.content].sort(),
    'every revision that no recorded attempt produced is reported as an original input',
  );
  assert.equal(traced.attempts.length, 2);
  assert.equal(traced.conditions.length, 1, 'both attempts executed under one computation condition');
  assert.equal(traced.conditions[0].digest, traced.attempts[0].computeKey);
  assert.equal(traced.conditions[0].provider.environment, PROVIDER.environment);
  assert.equal(traced.conditions[0].operator.id, COMPUTE_OPERATOR.id);
  assert.equal(traced.integrity.binaryIntegrityType, 'Verified');

  const fromAttempt = expectOk(await service.traceLineage(second.attempt));
  assert.equal(fromAttempt.rootType, 'Attempt');
  assert.deepEqual(fromAttempt.contents.map((entry) => entry.content), traced.contents.map((entry) => entry.content));
});

test('C05 lineage, receipts and the hash chain survive closing and reopening the stores', async (t) => {
  const root = temporaryRoot(t);
  let service = await openService(root);
  const store = service.contentStore;
  const input = await sealText(store, 'input-revision');
  const output = await sealText(store, 'output-revision', [input.content]);
  const recorded = await recordProduced(service, {
    attemptId: 'attempt-1',
    input,
    output,
    at: '2026-01-01T00:00:00.000Z',
  });
  const eventCount = expectOk(await service.read(RUN_ID, 0)).length;
  await service.close();

  service = await createEvidenceService({ root });
  const events = expectOk(await service.read(RUN_ID, 0));
  assert.equal(events.length, eventCount, 'the event log is recovered exactly once');
  const chain = expectOk(await service.eventChain(RUN_ID, 0));
  events.forEach((event, index) => {
    assert.equal(chain[index].digest, canonicalDigest(event), 'the chain digest is recomputed from the record');
    if (index === 0) assert.equal(event.previous, undefined);
    else assert.equal(event.previous, chain[index - 1].digest, 'the recovered chain still links every event');
  });
  const traced = expectOk(await service.traceLineage(recorded.attempt));
  assert.equal(traced.rootType, 'Attempt');
  assert.deepEqual(traced.inputs.map((entry) => entry.content), [input.content]);
  assert.equal(traced.integrity.binaryIntegrityType, 'Verified');
  assert.deepEqual(traced.contents.map((entry) => entry.content), [input.content, output.content].sort());
  const fromOutput = expectOk(await service.traceLineage(output.content));
  assert.deepEqual(fromOutput.inputs.map((entry) => entry.content), [input.content]);
  assert.equal(fromOutput.attempts[0].attempt.attemptId, recorded.attempt.attemptId);
  const receipt = expectOk(await service.receipt(recorded.attempt));
  assert.equal(receipt.result.statusType, 'Produced');
  assert.deepEqual(expectOk(await service.origins(output.content)), [recorded.attempt]);
});

test('C05 refuses a decision borrowed from an older revision', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;

  const revisionOne = await sealText(store, 'revision-one');
  const value = { type: TYPE_REF, storageType: 'Artifact', artifact: revisionOne };
  const reviewOne = makeReview({ taskId: 'task-1', gateId: 'gate-1', subjects: [value], evidence: [revisionOne] });
  expectOk(await service.recordReview(reviewOne, { actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' }));
  const decisionOne = makeDecision({ review: reviewOne, decisionId: 'decision-one' });
  expectOk(await service.recordDecision(decisionOne, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' }));

  // The old revision is still accepted by its own decision.
  expectOk(
    await service.verifyDecisionForRevision({
      runId: RUN_ID,
      taskId: 'task-1',
      gateId: 'gate-1',
      policy: POLICY,
      subjects: [value],
      evidence: [revisionOne],
    }),
  );

  const revisionTwo = await sealText(store, 'revision-two', [revisionOne.content]);
  const valueTwo = { type: TYPE_REF, storageType: 'Artifact', artifact: revisionTwo };
  const reviewTwo = makeReview({ taskId: 'task-1', gateId: 'gate-1', subjects: [valueTwo], evidence: [revisionTwo] });
  expectOk(await service.recordReview(reviewTwo, { actorId: 'host-1', at: '2026-01-01T00:00:02.000Z' }));

  expectRejected(
    await service.verifyDecisionForRevision({
      runId: RUN_ID,
      taskId: 'task-1',
      gateId: 'gate-1',
      policy: POLICY,
      subjects: [valueTwo],
      evidence: [revisionTwo],
    }),
    'evidence.stale-revision-decision',
  );
  expectRejected(
    await service.verifyDecision(decisionOne, { subjects: [valueTwo], evidence: [revisionTwo] }),
    'evidence.stale-revision-decision',
  );
});

test('C05 refuses a decision copied from another task and a reviewer who executed the work', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;

  const revision = await sealText(store, 'task-two-revision');
  const value = { type: TYPE_REF, storageType: 'Artifact', artifact: revision };
  const review = makeReview({ taskId: 'task-2', gateId: 'gate-1', subjects: [value], evidence: [revision] });
  expectOk(await service.recordReview(review, { actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' }));
  const decision = makeDecision({ review, decisionId: 'decision-task-two' });
  expectOk(await service.recordDecision(decision, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' }));

  // The same decision is valid inside its own task...
  expectOk(await service.verifyDecision(decision, { taskId: 'task-2', gateId: 'gate-1' }));
  // ...and invalid the moment it is offered as acceptance for another task.
  expectRejected(await service.verifyDecision(decision, { taskId: 'task-1' }), 'evidence.decision-subject-mismatch');
  expectRejected(
    await service.verifyDecision(decision, { taskId: 'task-2', actorId: 'reviewer-1' }),
    'evidence.decision-reviewer',
  );

  // A different policy makes the recomputed subject differ.
  expectRejected(
    await service.verifyDecision(decision, { subjects: review.subjects, evidence: review.evidence, runId: 'run-2' }),
    'evidence.decision-subject-mismatch',
  );
});

test('C05 refuses a published claim without a matching intent and commit proof', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;

  const input = await sealText(store, 'publish-input');
  const evidence = await sealText(store, 'proof-evidence');
  const published = await sealText(store, 'published-output', [evidence.content]);

  // 1. A valid publication: intent, then proof, then the terminal answer.
  const goodAttempt = attemptOf('attempt-good', 'task-publish');
  const request = sha256Utf8('publish-request');
  const intent = makeIntent({ attempt: goodAttempt, request });
  expectOk(await service.recordIntent(intent, { runId: RUN_ID, actorId: 'host-1', at: '2026-01-01T00:00:00.000Z' }));
  const proof = makeProof({ operationId: intent.operationId, request, evidence });
  expectOk(await service.recordCommitProof(proof, { runId: RUN_ID, actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' }));
  expectOk(
    await service.recordReceipt(goodAttempt, makeAppliedReceipt({ attempt: goodAttempt, input, proof, artifact: published }), {
      actorId: 'host-1',
      at: '2026-01-01T00:00:02.000Z',
    }),
  );
  const state = expectOk(await service.verifyPublishState(goodAttempt));
  assert.equal(state.publishedType, 'Applied');
  assert.equal(state.operationId, intent.operationId);

  // 2. Applied with no persisted intent at all.
  const orphanAttempt = attemptOf('attempt-orphan', 'task-publish');
  const orphanProof = makeProof({ operationId: 'op-never-prepared', request, evidence });
  expectOk(
    await service.recordReceipt(
      orphanAttempt,
      makeAppliedReceipt({ attempt: orphanAttempt, input, proof: orphanProof, artifact: published }),
      { actorId: 'host-1', at: '2026-01-01T00:00:03.000Z' },
    ),
  );
  expectRejected(await service.receipt(orphanAttempt), 'evidence.forged-publish-state');

  // 3. Applied with an intent that belongs to another attempt.
  const otherAttempt = attemptOf('attempt-other', 'task-publish');
  const otherIntent = makeIntent({
    attempt: otherAttempt,
    request: sha256Utf8('other-publish-request'),
    resourceId: 'asset-2',
  });
  expectOk(await service.recordIntent(otherIntent, { runId: RUN_ID, actorId: 'host-1', at: '2026-01-01T00:00:04.000Z' }));
  const borrowedProof = makeProof({
    operationId: otherIntent.operationId,
    request: otherIntent.request,
    evidence,
  });
  expectOk(
    await service.recordCommitProof(borrowedProof, { runId: RUN_ID, actorId: 'host-1', at: '2026-01-01T00:00:05.000Z' }),
  );
  const borrower = attemptOf('attempt-borrower', 'task-publish');
  expectOk(
    await service.recordReceipt(
      borrower,
      makeAppliedReceipt({ attempt: borrower, input, proof: borrowedProof, artifact: published }),
      { actorId: 'host-1', at: '2026-01-01T00:00:06.000Z' },
    ),
  );
  expectRejected(await service.receipt(borrower), 'evidence.forged-publish-state');

  // 4. The persisted proof is rewritten on disk; reopening must not bless it.
  await service.close();
  const proofPath = join(root, 'journal', 'runs', RUN_ID, 'commitproofs', `${proof.operationId}.json`);
  const storedProof = JSON.parse(readFileSync(proofPath, 'utf8'));
  writeFileSync(proofPath, `${JSON.stringify({ ...storedProof, request: sha256Utf8('rewritten-request') }, null, 2)}\n`);
  const reopened = await createEvidenceService({ root });
  expectRejected(await reopened.receipt(goodAttempt), 'evidence.forged-publish-state');
});

test('C05 reports binary integrity and the domain verdict as two independent records', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;

  const artifact = await sealText(store, 'graded-revision');
  const attempt = attemptOf('attempt-1');
  expectOk(
    await service.recordReceipt(attempt, makeProducedReceipt({ attempt, artifact }), {
      actorId: 'host-1',
      at: '2026-01-01T00:00:00.000Z',
    }),
  );
  const value = { type: TYPE_REF, storageType: 'Artifact', artifact };
  const review = makeReview({ taskId: 'task-1', gateId: 'gate-1', subjects: [value], evidence: [artifact] });
  expectOk(await service.recordReview(review, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' }));
  expectOk(
    await service.recordDecision(makeDecision({ review, decisionId: 'decision-1' }), {
      actorId: 'host-1',
      at: '2026-01-01T00:00:02.000Z',
    }),
  );

  const healthy = expectOk(
    await service.describeAcceptance({ runId: RUN_ID, taskId: 'task-1', gateId: 'gate-1', content: artifact.content }),
  );
  assert.equal(healthy.binaryIntegrityType, 'Verified');
  assert.equal(healthy.domainQualityVerdictType, 'Approve');
  assert.equal(healthy.separationType, 'Independent');

  // Truncating the bytes destroys binary integrity. The review verdict is a
  // separate record and is not silently rewritten by a storage failure.
  truncateSync(artifactPath(root, artifact.content), artifact.bytes - 1);
  const damaged = expectOk(
    await service.describeAcceptance({ runId: RUN_ID, taskId: 'task-1', gateId: 'gate-1', content: artifact.content }),
  );
  assert.equal(damaged.binaryIntegrityType, 'Failed');
  assert.equal(damaged.integrity.code, 'content.length-mismatch');
  assert.equal(damaged.domainQualityVerdictType, 'Approve');
  expectRejected(await service.receipt(attempt), 'content.length-mismatch');
});

test('C05 rejects an unknown run and an invalid sequence cursor', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  expectRejected(await service.read('run-missing', 0), 'journal.run-not-found');
  expectRejected(await service.read(RUN_ID, -1), 'evidence.seq');
  expectRejected(await service.read(RUN_ID, 1.5), 'evidence.seq');
  expectRejected(await service.fetch('not-a-digest'), 'evidence.payload');
});

test('C05 rejects malformed caller input as a diagnostic instead of throwing', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);

  // A structurally valid decision whose supplied subjects are not protocol values.
  const decision = {
    runId: RUN_ID,
    taskId: 'task-1',
    decisionId: 'decision-probe',
    gateId: 'gate-1',
    subject: sha256Utf8('probe-subject'),
    policy: POLICY,
    verdictType: 'Approve',
    reviewerId: 'reviewer-1',
    evidence: [],
  };
  const malformed = await service.verifyDecision(decision, { subjects: ['not-a-protocol-value'] });
  expectRejected(malformed, 'core.object');

  // A decision that was never persisted cannot authorize anything.
  const unknown = await service.verifyDecision(decision, { subjects: [{ storageType: 'Inline' }] });
  assert.equal(unknown.statusType, 'Rejected');

  expectRejected(await service.verifyDecisionForRevision({ runId: RUN_ID }), 'evidence.decision-subject-mismatch');
  expectRejected(await service.recordReview({ runId: RUN_ID, taskId: 'task-1', gateId: 'gate-1' }), 'journal.record-invalid');
});
