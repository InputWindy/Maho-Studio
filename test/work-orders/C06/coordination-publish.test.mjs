// C06 - the Coordination interface end to end: eligibility, sealing, intent
// lifecycle, the atomic commit point, lost responses and reconciliation.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Utf8 } from '../../../src/core/canonical.mjs';
import {
  MINUTE,
  T0,
  artifactOf,
  assertOk,
  assertRejected,
  at,
  attemptOf,
  createFixture,
  grantOf,
  intentOf,
  mountCandidate,
  providerOf,
  publishOnce,
  requestFor,
  targetOf,
} from './harness.mjs';

function fixtureWithCandidate(options = {}) {
  const fixture = createFixture(options);
  const candidate = mountCandidate(fixture, {
    attemptId: options.attemptId ?? 'attempt-a',
    allowedWritePaths: ['candidates'],
    baseline: [],
    files: { 'candidates/crown.json': '{"crown":"upright"}\n' },
  });
  return { fixture, candidate };
}

async function prepared(fixture, options) {
  const provider = options.provider;
  const target = options.target;
  const attempt = options.attempt;
  const grant = options.grant ?? grantOf({
    attempt,
    provider,
    resourceId: target.resourceId,
    expiresAt: options.grantExpiresAt ?? at(fixture.clock.iso(), 10 * MINUTE),
  });
  const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
  const { subject, request } = requestFor({ provider, target, note: attempt.attemptId });
  const intent = options.intent ?? intentOf({
    operationId: options.operationId ?? `op.${attempt.attemptId}`,
    attemptId: attempt.attemptId,
    target,
    request,
    provider,
  });
  assertOk(await fixture.coordination.prepare(attempt, lease, intent, {
    seal: options.candidate.seal,
    requestSubject: subject,
  }));
  return { attempt, provider, target, grant, lease, intent, subject };
}

test('the intent provider must be the one the lease was granted for', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const { request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider: providerOf('other'),
    });
    assertRejected(
      await fixture.authority.prepareIntent({ attempt, lease, intent, seal: candidate.seal }),
      'authority.provider-mismatch',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.intents.length, 0);
  } finally {
    fixture.dispose();
  }
});

test('repeating the same request for the same attempt stays idempotent', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const first = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const second = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    assert.deepEqual(second, first, 'the same acquire request must return the same lease');
    assert.equal(second.fence, 1);

    const { subject, request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider,
    });
    const preparedOnce = assertOk(await fixture.coordination.prepare(attempt, first, intent, {
      seal: candidate.seal,
      requestSubject: subject,
    }));
    const preparedTwice = assertOk(await fixture.coordination.prepare(attempt, second, intent, {
      seal: candidate.seal,
      requestSubject: subject,
    }));
    assert.deepEqual(preparedTwice, preparedOnce);
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.intents.length, 1);
    assert.equal(view.fence, 1);

    const other = requestFor({ provider, target, note: 'other' });
    assertRejected(
      await fixture.coordination.prepare(attempt, second, { ...intent, request: other.request }, { seal: candidate.seal }),
      'authority.request-conflict',
    );
  } finally {
    fixture.dispose();
  }
});

test('a response cannot be lost before the dispatch mark is durable', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertRejected(
      await fixture.coordination.handleResponseLost(record.intent, { reasonType: 'Unknown' }),
      'authority.intent-not-dispatched',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.intents[0].stateType, 'Prepared');
    assert.equal(view.intents[0].reconciling, false);
  } finally {
    fixture.dispose();
  }
});

test('a full publish commits one revision and hands back a reconstructible proof', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const published = await publishOnce(fixture, { attempt, provider, target, candidate });

    assert.equal(published.proof.operationId, 'op.attempt-a');
    assert.equal(published.proof.request, published.intent.request);
    assert.equal(published.proof.revision, '1');
    assert.deepEqual(published.proof.evidence.dependencies, []);
    assert.match(published.proof.evidence.content, /^sha256:[0-9a-f]{64}$/);

    const view = assertOk(await fixture.coordination.inspect('resource.scene'));
    assert.equal(view.revision, '1');
    assert.equal(view.fence, 1);
    const payload = view.evidence['op.attempt-a'];
    assert.equal(payload.evidenceType, 'CommitProof');
    assert.equal(payload.previousRevision, null);
    assert.equal(payload.revision, '1');
    assert.equal(payload.candidateManifest, candidate.seal.manifestDigest);
    assert.equal(payload.candidateChangeSet, candidate.seal.changeSetDigest);
    assert.deepEqual(payload.changedPaths, ['candidates/crown.json']);
    const text = canonicalize(payload);
    assert.equal(published.proof.evidence.content, sha256Utf8(text));
    assert.equal(published.proof.evidence.bytes, Buffer.byteLength(text, 'utf8'));

    assert.equal(view.intents[0].stateType, 'Applied');
    assert.equal(view.intents[0].integrityType, 'Complete');
    assert.equal(view.intents[0].reconciling, false);
    assert.equal(view.revisionHistory[0].sourceType, 'Committed');

    assertOk(await fixture.coordination.release(published.lease));
    const released = assertOk(await fixture.authority.describe('resource.scene'));
    assert.equal(released.lease.released, true);
    assert.equal(released.fence, 1);
  } finally {
    fixture.dispose();
  }
});

test('renew extends the lease of the same in-flight attempt without changing the fence', async () => {
  const { fixture, candidate } = fixtureWithCandidate({ leaseTtlMs: 2 * MINUTE });
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    assert.equal(lease.expiresAt, at(T0, 2 * MINUTE));
    const renewed = assertOk(await fixture.coordination.renew({ ...lease, expiresAt: at(T0, 6 * MINUTE) }));
    assert.equal(renewed.fence, lease.fence);
    assert.equal(renewed.expiresAt, at(T0, 6 * MINUTE));
    const view = assertOk(await fixture.coordination.inspect('resource.scene'));
    assert.equal(view.fence, 1);
    assert.equal(view.lease.expiresAt, at(T0, 6 * MINUTE));
    assert.equal(view.lease.renewedAt, T0);

    const { subject, request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider,
    });
    assertOk(await fixture.coordination.prepare(attempt, renewed, intent, {
      seal: candidate.seal,
      requestSubject: subject,
    }));
    assertOk(await fixture.coordination.markDispatched(intent));
    const proof = assertOk(await fixture.coordination.commit({
      attempt,
      lease: renewed,
      intent,
      grant,
    }));
    assert.equal(proof.revision, '1');
  } finally {
    fixture.dispose();
  }
});

test('an expired or revoked lease cannot reach the commit point', async () => {
  const expiredCase = fixtureWithCandidate({ leaseTtlMs: 2 * MINUTE });
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(expiredCase.fixture, { provider, target, attempt, candidate: expiredCase.candidate });
    assertOk(await expiredCase.fixture.coordination.markDispatched(record.intent));
    expiredCase.fixture.clock.advance(3 * MINUTE);
    assertRejected(
      await expiredCase.fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.lease-expired',
    );
    const view = assertOk(await expiredCase.fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.lease.expiredAt, at(T0, 3 * MINUTE));
    assert.equal(view.intents[0].stateType, 'DispatchedUnknown');
  } finally {
    expiredCase.fixture.dispose();
  }

  const revokedCase = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(revokedCase.fixture, { provider, target, attempt, candidate: revokedCase.candidate });
    assertOk(await revokedCase.fixture.authority.revokeLease({
      resourceId: target.resourceId,
      attemptId: attempt.attemptId,
      fence: record.lease.fence,
      reasonType: 'AttemptStopped',
    }));
    assertRejected(
      await revokedCase.fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.lease-revoked',
    );
    const view = assertOk(await revokedCase.fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.lease.revoked, true);
  } finally {
    revokedCase.fixture.dispose();
  }
});

test('a lease copy cannot stand in for the authoritative record at the commit point', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertOk(await fixture.coordination.markDispatched(record.intent));

    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: { ...record.lease, attemptId: 'attempt-b' },
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.lease-holder',
    );
    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: { ...record.lease, fence: record.lease.fence - 1 },
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.fence-stale',
    );
    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: { ...record.grant, grantId: 'grant.forged' },
      }),
      'authority.grant-mismatch',
    );
    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: { ...record.grant, provider: providerOf('other') },
      }),
      'authority.grant-provider',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.fence, record.lease.fence);
  } finally {
    fixture.dispose();
  }
});

test('one attemptId can never hold a second operationId, on any resource', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    const registry = fixture.authority.readOperationRegistry();
    assert.equal(registry.attempts['attempt-a'].operationId, 'op.attempt-a');
    assert.equal(registry.operations['op.attempt-a'].resourceId, 'resource.scene');

    const second = requestFor({ provider, target, note: 'second' });
    const secondIntent = intentOf({
      operationId: 'op.attempt-a-second',
      attemptId: attempt.attemptId,
      target,
      request: second.request,
      provider,
    });
    assertRejected(
      await fixture.coordination.prepare(attempt, record.lease, secondIntent, { seal: candidate.seal }),
      'authority.operation-exists',
    );

    // A different resource does not grant a second operationId either: the
    // binding lives in the durable operation registry, not in one resource file.
    const other = targetOf('resource.other', null);
    const otherGrant = grantOf({ attempt, provider, resourceId: other.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const otherLease = assertOk(await fixture.coordination.acquire(attempt, other, otherGrant));
    const otherRequest = requestFor({ provider, target: other, note: 'other' });
    const otherIntent = intentOf({
      operationId: 'op.attempt-a-other',
      attemptId: attempt.attemptId,
      target: other,
      request: otherRequest.request,
      provider,
    });
    assertRejected(
      await fixture.coordination.prepare(attempt, otherLease, otherIntent, { seal: candidate.seal }),
      'authority.operation-exists',
    );
  } finally {
    fixture.dispose();
  }
});

test('an unsealed candidate never enters publish coordination', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const { request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider,
    });
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, intent),
      'coordination.candidate-required',
    );
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, intent, { seal: { ...candidate.seal, sealed: false } }),
      'candidate.unsealed',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.intents.length, 0);
    assert.equal(view.lease.released, false);
  } finally {
    fixture.dispose();
  }
});

test('a candidate tampered after sealing is refused, before and at the commit point', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const { request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider,
    });
    writeFileSync(join(candidate.workspace.workPath, 'candidates', 'crown.json'), '{"crown":"tilted"}\n');
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, intent, { seal: candidate.seal }),
      'candidate.tampered',
    );

    // Seal again from the tampered bytes, prepare, then tamper once more: the
    // commit point re-reads the bytes and refuses.
    const resealed = assertOk(fixture.isolation.sealCandidate(candidate.workspace));
    assertOk(await fixture.coordination.prepare(attempt, lease, intent, { seal: resealed }));
    writeFileSync(join(candidate.workspace.workPath, 'candidates', 'crown.json'), '{"crown":"sideways"}\n');
    assertRejected(
      await fixture.coordination.commit({ attempt, lease, intent, grant, candidate: resealed }),
      'candidate.tampered',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.intents[0].stateType, 'Prepared');
  } finally {
    fixture.dispose();
  }
});

test('the intent request must be H({operator, provider, inputs, target, reads})', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const subject = requestFor({ provider, target, note: 'candidate' }).subject;
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request: requestFor({ provider, target, note: 'something else' }).request,
      provider,
    });
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, intent, { seal: candidate.seal, requestSubject: subject }),
      'coordination.request-digest',
    );
    const foreignTarget = targetOf('resource.elsewhere', null);
    const misdirected = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request: requestFor({ provider, target: foreignTarget }).request,
      provider,
    });
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, misdirected, {
        seal: candidate.seal,
        requestSubject: requestFor({ provider, target: foreignTarget }).subject,
      }),
      'coordination.request-target',
    );
    assertRejected(
      await fixture.coordination.prepare(attempt, lease, intent, {
        seal: candidate.seal,
        requestSubject: { operator: 'not a ref' },
      }),
      'coordination.request-subject',
    );
  } finally {
    fixture.dispose();
  }
});

test('a lost response keeps the target isolated and forbids a replay', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertOk(await fixture.coordination.markDispatched(record.intent));
    const lost = assertOk(await fixture.coordination.handleResponseLost(record.intent, {
      reasonType: 'ResponseTimeout',
    }));
    assert.equal(lost.stateType, 'DispatchedUnknown');
    assert.equal(lost.reconciling, true);
    assert.equal(lost.isolationHeld, true);
    assert.equal(lost.fence, record.lease.fence);
    assert.equal(lost.leaseExpiresAt, record.lease.expiresAt);
    assert.equal(lost.reconciliationCount, 1);

    // No replay at the boundary.
    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.reconciling',
    );
    // No new lease for another attempt.
    const rival = attemptOf({ attemptId: 'attempt-b' });
    assertRejected(
      await fixture.coordination.acquire(rival, target, grantOf({
        attempt: rival,
        provider,
        resourceId: target.resourceId,
        expiresAt: at(T0, 10 * MINUTE),
      })),
      'authority.intent-isolation',
    );
    // No release while reconciling.
    assertRejected(await fixture.coordination.release(record.lease), 'authority.intent-open');

    const unknown = { statusType: 'Unknown', diagnostics: [{ code: 'reconcile.no-record', severityType: 'Info', message: 'the provider has no record yet' }] };
    assertOk(await fixture.coordination.resolve(record.intent, unknown));
    const stillIsolated = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(stillIsolated.revision, null);
    assert.equal(stillIsolated.intents[0].reconciling, true);
    assert.equal(stillIsolated.intents[0].reconciliationCount, 2);
    assert.equal(stillIsolated.fence, record.lease.fence);
  } finally {
    fixture.dispose();
  }
});

test('NotApplied closes the operationId permanently and a late request stays refused', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertOk(await fixture.coordination.markDispatched(record.intent));
    assertOk(await fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ProcessCrash' }));
    assertOk(await fixture.coordination.resolve(record.intent, {
      statusType: 'NotApplied',
      operationId: record.intent.operationId,
      request: record.intent.request,
      evidence: artifactOf('provider-negative-proof'),
    }));

    const closed = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(closed.revision, null, 'a NotApplied write must not advance the revision');
    assert.equal(closed.intents[0].stateType, 'NotApplied');
    assert.deepEqual(closed.closedOperations, ['op.attempt-a']);

    assertRejected(
      await fixture.coordination.commit({
        attempt,
        lease: record.lease,
        intent: record.intent,
        grant: record.grant,
      }),
      'authority.operation-closed',
    );
    assertRejected(
      await fixture.coordination.prepare(attempt, record.lease, record.intent, { seal: candidate.seal }),
      'authority.operation-closed',
    );
    assertOk(await fixture.coordination.release(record.lease));

    // Recovery needs a new grant, a new attempt, a new lease and a new
    // operationId; the old candidate cannot be reused across attempts.
    const successorCandidate = mountCandidate(fixture, {
      attemptId: 'attempt-b',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/crown.json': '{"crown":"upright"}\n' },
    });
    const successor = attemptOf({ attemptId: 'attempt-b' });
    const grant = grantOf({ attempt: successor, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(successor, target, grant));
    const next = requestFor({ provider, target, note: 'successor' });
    const intent = intentOf({
      operationId: 'op.attempt-b',
      attemptId: successor.attemptId,
      target,
      request: next.request,
      provider,
    });
    assertOk(await fixture.coordination.prepare(successor, lease, intent, {
      seal: successorCandidate.seal,
      requestSubject: next.subject,
    }));
    assertOk(await fixture.coordination.markDispatched(intent));
    const proof = assertOk(await fixture.coordination.commit({ attempt: successor, lease, intent, grant }));
    assert.equal(proof.revision, '1');
  } finally {
    fixture.dispose();
  }
});

test('Applied reconciliation advances the revision and separates a damaged output', async () => {
  const damaged = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(damaged.fixture, { provider, target, attempt, candidate: damaged.candidate });
    assertOk(await damaged.fixture.coordination.markDispatched(record.intent));
    assertOk(await damaged.fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ConnectionLost' }));
    assertOk(await damaged.fixture.coordination.resolve(record.intent, {
      statusType: 'Applied',
      proof: {
        operationId: record.intent.operationId,
        request: record.intent.request,
        revision: '1',
        evidence: artifactOf('provider-commit-proof'),
      },
    }));
    const view = assertOk(await damaged.fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, '1');
    assert.equal(view.intents[0].stateType, 'Applied');
    assert.equal(view.intents[0].integrityType, 'OutputDamaged');
    assert.equal(view.intents[0].reconciling, false);
    assert.equal(view.revisionHistory[0].sourceType, 'Reconciled');
    // A second resolve cannot rewrite the recorded fact.
    assertRejected(
      await damaged.fixture.coordination.resolve(record.intent, {
        statusType: 'Unknown',
        diagnostics: [{ code: 'reconcile.late', severityType: 'Info', message: 'late' }],
      }),
      'authority.intent-terminal',
    );
  } finally {
    damaged.fixture.dispose();
  }

  const intact = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(intact.fixture, { provider, target, attempt, candidate: intact.candidate });
    assertOk(await intact.fixture.coordination.markDispatched(record.intent));
    assertOk(await intact.fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ProcessCrash' }));
    assertOk(await intact.fixture.coordination.resolve(record.intent, {
      statusType: 'Applied',
      proof: {
        operationId: record.intent.operationId,
        request: record.intent.request,
        revision: '1',
        evidence: artifactOf('provider-commit-proof'),
      },
      output: { outputs: {}, diagnostics: [] },
    }));
    const view = assertOk(await intact.fixture.coordination.inspect(target.resourceId));
    assert.equal(view.intents[0].integrityType, 'Complete');
    assert.equal(view.revision, '1');
  } finally {
    intact.fixture.dispose();
  }
});

test('Applied is refused for a request that was never marked as possibly delivered', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertRejected(
      await fixture.coordination.resolve(record.intent, {
        statusType: 'Applied',
        proof: {
          operationId: record.intent.operationId,
          request: record.intent.request,
          revision: '1',
          evidence: artifactOf('unexpected-proof'),
        },
      }),
      'authority.unexpected-applied',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
  } finally {
    fixture.dispose();
  }
});

test('a proof for another operation or request is refused', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertOk(await fixture.coordination.markDispatched(record.intent));
    assertOk(await fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ResponseTimeout' }));
    const baseProof = {
      operationId: record.intent.operationId,
      request: record.intent.request,
      revision: '1',
      evidence: artifactOf('provider-proof'),
    };
    assertRejected(
      await fixture.coordination.resolve(record.intent, {
        statusType: 'Applied',
        proof: { ...baseProof, operationId: 'op.other' },
      }),
      'coordination.proof-operation',
    );
    assertRejected(
      await fixture.coordination.resolve(record.intent, {
        statusType: 'Applied',
        proof: { ...baseProof, request: requestFor({ provider, target, note: 'elsewhere' }).request },
      }),
      'coordination.proof-request',
    );
    assertRejected(
      await fixture.coordination.resolve(record.intent, {
        statusType: 'NotApplied',
        operationId: 'op.other',
        request: record.intent.request,
        evidence: artifactOf('negative'),
      }),
      'coordination.proof-operation',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.closedOperations.length, 0);
  } finally {
    fixture.dispose();
  }
});

test('an Applied proof has to name a revision that is not the one it replaced', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const resourceId = 'resource.scene';
    assertOk(await fixture.authority.recordExternalRevision({
      resourceId,
      revision: '7',
      evidence: artifactOf('external-seven'),
      reasonType: 'OutOfBandWrite',
    }));
    const target = targetOf(resourceId, '7');
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertOk(await fixture.coordination.markDispatched(record.intent));
    assertOk(await fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ResponseTimeout' }));
    assertRejected(
      await fixture.coordination.resolve(record.intent, {
        statusType: 'Applied',
        proof: {
          operationId: record.intent.operationId,
          request: record.intent.request,
          revision: '7',
          evidence: artifactOf('no-progress'),
        },
      }),
      'coordination.proof-revision',
    );
    const view = assertOk(await fixture.coordination.inspect(resourceId));
    assert.equal(view.revision, '7');
    assert.equal(view.intents[0].stateType, 'DispatchedUnknown');
  } finally {
    fixture.dispose();
  }
});

test('a rejected commit leaves the target at its revision and the candidate intact', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', '4');
    assertRejected(
      await fixture.coordination.acquire(
        attempt,
        target,
        grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
      ),
      'authority.revision-conflict',
    );
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.revision, null);
    assert.equal(view.fence, 0);
    assert.equal(view.conflicts.length, 1);
    assert.equal(view.conflicts[0].expectedRevision, '4');
    assert.equal(view.conflicts[0].currentRevision, null);
    assertOk(fixture.isolation.verifySeal(candidate.seal));
  } finally {
    fixture.dispose();
  }
});

test('release is refused until the target fact is terminally confirmed', async () => {
  const { fixture, candidate } = fixtureWithCandidate();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const record = await prepared(fixture, { provider, target, attempt, candidate });
    assertRejected(await fixture.coordination.release(record.lease), 'authority.intent-open');
    assertOk(await fixture.coordination.markDispatched(record.intent));
    assertOk(await fixture.coordination.handleResponseLost(record.intent, { reasonType: 'ResponseTimeout' }));
    assertRejected(await fixture.coordination.release(record.lease), 'authority.intent-open');
    assertOk(await fixture.coordination.resolve(record.intent, {
      statusType: 'NotApplied',
      operationId: record.intent.operationId,
      request: record.intent.request,
      evidence: artifactOf('negative-proof'),
    }));
    const released = assertOk(await fixture.coordination.release(record.lease));
    assert.equal(released.fence, record.lease.fence);
    const view = assertOk(await fixture.coordination.inspect(target.resourceId));
    assert.equal(view.lease.released, true);
    assert.equal(view.lease.releasedAt, T0);
  } finally {
    fixture.dispose();
  }
});
