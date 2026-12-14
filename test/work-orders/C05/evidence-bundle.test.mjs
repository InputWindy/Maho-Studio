import assert from 'node:assert/strict';
import test from 'node:test';
import { findMachinePaths } from '../../../src/evidence/bundle.mjs';
import {
  RUN_ID,
  TYPE_REF,
  attemptOf,
  expectOk,
  expectRejected,
  machinePath,
  makeDecision,
  makeProducedReceipt,
  makeReview,
  openService,
  sealText,
  temporaryRoot,
} from './fixtures.mjs';

async function fixtureWithDecision(t) {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;
  const input = await sealText(store, 'bundle-input');
  const output = await sealText(store, 'bundle-output', [input.content]);
  const attempt = attemptOf('attempt-1');
  expectOk(
    await service.recordReceipt(attempt, makeProducedReceipt({ attempt, artifact: output, input }), {
      actorId: 'host-1',
      at: '2026-01-01T00:00:00.000Z',
    }),
  );
  const value = { type: TYPE_REF, storageType: 'Artifact', artifact: output };
  const review = makeReview({ taskId: 'task-1', gateId: 'gate-1', subjects: [value], evidence: [output] });
  expectOk(await service.recordReview(review, { actorId: 'host-1', at: '2026-01-01T00:00:01.000Z' }));
  expectOk(
    await service.recordDecision(makeDecision({ review, decisionId: 'decision-1' }), {
      actorId: 'host-1',
      at: '2026-01-01T00:00:02.000Z',
    }),
  );
  return { root, service, input, output, attempt, review, value };
}

test('C05 public bundle carries logical identities, digests and the chain but no machine path', async (t) => {
  const { service, output, input, attempt } = await fixtureWithDecision(t);
  const bundle = expectOk(
    await service.exportEvidenceBundle(RUN_ID, output.content, { at: '2026-01-01T00:00:03.000Z' }),
  );

  assert.equal(bundle.bundleType, 'EvidenceBundle');
  assert.equal(bundle.runId, RUN_ID);
  assert.deepEqual(bundle.revision, { content: output.content });
  assert.equal(bundle.attempts.length, 1);
  assert.equal(bundle.attempts[0].attempt.attemptId, attempt.attemptId);
  assert.equal(bundle.review.domainQualityVerdictType, 'Approve');
  assert.equal(bundle.review.decisions[0].decisionId, 'decision-1');
  assert.deepEqual(bundle.review.rejectedDecisions, []);
  assert.equal(bundle.integrity.binaryIntegrityType, 'Verified');
  assert.deepEqual(
    bundle.references.map((reference) => reference.content),
    [input.content, output.content].sort(),
  );
  const chain = expectOk(await service.eventChain(RUN_ID, 0));
  assert.equal(bundle.events.length, chain.length);
  assert.equal(chain.length, 3, 'receipt, review and decision were each journaled');
  assert.deepEqual(
    bundle.events.map((event) => event.digest),
    chain.map((event) => event.digest),
    'every published event digest matches the recomputed chain',
  );
  assert.equal(bundle.events[0].previous, undefined);
  assert.equal(bundle.events[1].previous, chain[0].digest, 'each event names its predecessor');
  assert.deepEqual(findMachinePaths(bundle), []);
  assert.equal(bundle.bodies, undefined, 'workspace bodies are not exported by default');
  assert.deepEqual(bundle.redactions, []);
});

test('C05 public bundle redacts a machine path and drops credential fields', async (t) => {
  const { service, output } = await fixtureWithDecision(t);
  const syntheticToken = 'sample-token';
  const syntheticPassword = 'sample-password';
  const note = `the scene lives at ${machinePath('Users', 'someone', 'scenes', 'scene.blend')}`;

  const bundle = expectOk(
    await service.exportEvidenceBundle(RUN_ID, output.content, {
      at: '2026-01-01T00:00:03.000Z',
      notes: note,
      metadata: { token: syntheticToken, nested: { password: syntheticPassword, label: 'kept' } },
    }),
  );
  assert.equal(bundle.notes.includes('[redacted]'), true);
  assert.equal(bundle.notes.includes(machinePath('Users', 'someone')), false);
  assert.equal(bundle.metadata.token, undefined, 'a credential key is dropped');
  assert.equal(bundle.metadata.nested.password, undefined);
  assert.equal(bundle.metadata.nested.label, 'kept', 'ordinary metadata survives');
  assert.ok(bundle.redactions.length >= 3);
  assert.ok(bundle.redactions.some((entry) => entry.redactionType === 'MachinePath'));
  assert.ok(bundle.redactions.some((entry) => entry.redactionType === 'CredentialField'));
  assert.deepEqual(findMachinePaths(bundle), []);

  expectRejected(
    await service.exportEvidenceBundle(RUN_ID, output.content, { notes: note, strictRedaction: true }),
    'evidence.bundle-leak',
  );
});

test('C05 public bundle refuses workspace bodies without consent and sanitizes them when permitted', async (t) => {
  const root = temporaryRoot(t);
  const service = await openService(root);
  const store = service.contentStore;
  const text = `material note; local copy at ${machinePath('Users', 'builder', 'textures', 'brick.png')}`;
  const artifact = await sealText(store, text);

  expectRejected(
    await service.exportEvidenceBundle(RUN_ID, artifact.content, { includeBodies: true }),
    'evidence.bundle-consent',
  );
  const withoutBodies = expectOk(await service.exportEvidenceBundle(RUN_ID, artifact.content));
  assert.equal(withoutBodies.bodies, undefined);

  const withBodies = expectOk(
    await service.exportEvidenceBundle(RUN_ID, artifact.content, {
      includeBodies: true,
      allowWorkspaceBody: true,
    }),
  );
  assert.equal(withBodies.bodies.length, 1);
  assert.equal(withBodies.bodies[0].content, artifact.content);
  assert.equal(withBodies.bodies[0].text.includes('material note'), true);
  assert.equal(withBodies.bodies[0].text.includes(machinePath('Users', 'builder')), false);
  assert.deepEqual(findMachinePaths(withBodies), []);
});

test('C05 public bundle keeps a stale approval out of the review section', async (t) => {
  const { service, output, review } = await fixtureWithDecision(t);
  // A newer review for a different revision makes the first approval stale.
  const revisionTwo = await sealText(service.contentStore, 'bundle-revision-two', [output.content]);
  const valueTwo = { type: TYPE_REF, storageType: 'Artifact', artifact: revisionTwo };
  const reviewTwo = makeReview({ taskId: 'task-1', gateId: 'gate-1', subjects: [valueTwo], evidence: [revisionTwo] });
  expectOk(await service.recordReview(reviewTwo, { actorId: 'host-1', at: '2026-01-01T00:00:04.000Z' }));

  const bundle = expectOk(
    await service.exportEvidenceBundle(RUN_ID, output.content, { at: '2026-01-01T00:00:05.000Z' }),
  );
  assert.deepEqual(bundle.review.decisions, [], 'a stale approval is never published as evidence');
  assert.equal(bundle.review.domainQualityVerdictType, 'Unreviewed');
  assert.deepEqual(bundle.review.rejectedDecisions, [
    { decisionId: 'decision-1', code: 'evidence.stale-revision-decision' },
  ]);
  // Both reviews remain recorded facts; only the current one may authorize.
  assert.notEqual(review.subject, reviewTwo.subject);
});

test('C05 public bundle rejects a revision that is not in the store', async (t) => {
  const { service } = await fixtureWithDecision(t);
  expectRejected(await service.exportEvidenceBundle(RUN_ID, 'sha256:' + '0'.repeat(64)), 'evidence.revision-not-found');
  expectRejected(await service.exportEvidenceBundle('run-missing', 'not-a-digest'), 'evidence.revision-not-found');
});
