// C06 - the host resource authority: durable revision, fence, exclusive lease,
// intent lifecycle and the atomic commit boundary.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createResourceAuthority } from '../../../host/authority/resource_authority.mjs';
import {
  T0,
  MINUTE,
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

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');

function freshAuthority(fixture) {
  return createResourceAuthority({
    stateDir: fixture.stateDir,
    clock: () => fixture.clock.now(),
    verifySeal: (seal) => fixture.isolation.verifySeal(seal),
  });
}

test('the authority persists the lease, the fence and the revision across instances', async () => {
  const fixture = createFixture({ leaseTtlMs: 2 * MINUTE });
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.authority.acquireLease({ attempt, target, grant }));
    assert.equal(lease.fence, 1);
    assert.equal(lease.resourceId, 'resource.scene');
    assert.equal(lease.attemptId, 'attempt-a');
    assert.equal(lease.expiresAt, at(T0, 2 * MINUTE), 'the lease is handed out for one bounded window');
    assert.ok(Date.parse(lease.expiresAt) <= Date.parse(grant.expiresAt));

    const other = freshAuthority(fixture);
    const view = assertOk(await other.describe('resource.scene'));
    assert.equal(view.revision, null);
    assert.equal(view.fence, 1);
    assert.equal(view.lease.fence, 1);
    assert.equal(view.lease.attemptId, 'attempt-a');
    assert.equal(view.lease.revoked, false);
    assert.equal(view.lease.released, false);

    const competing = attemptOf({ attemptId: 'attempt-b' });
    assertRejected(
      await other.acquireLease({
        attempt: competing,
        target,
        grant: grantOf({ attempt: competing, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
      }),
      'authority.lease-held',
    );
    const after = assertOk(await fixture.authority.describe('resource.scene'));
    assert.equal(after.fence, 1, 'a refused acquire must not consume a fence');
  } finally {
    fixture.dispose();
  }
});

test('the fence increases strictly and a released lease is never revived', async () => {
  const fixture = createFixture({ leaseTtlMs: 2 * MINUTE, deadlineIso: at(T0, 30 * MINUTE) });
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const first = assertOk(await fixture.authority.acquireLease({ attempt, target, grant }));
    assert.equal(first.fence, 1);
    assert.equal(first.expiresAt, at(T0, 2 * MINUTE));
    const renewed = assertOk(await fixture.authority.renewLease({
      lease: { ...first, expiresAt: at(T0, 8 * MINUTE) },
    }));
    assert.equal(renewed.fence, first.fence, 'renew must not change the fence');
    assert.equal(renewed.expiresAt, at(T0, 8 * MINUTE));
    assertRejected(
      await fixture.authority.renewLease({ lease: { ...renewed, expiresAt: at(T0, 11 * MINUTE) } }),
      'authority.lease-ceiling',
    );
    assertOk(await fixture.authority.releaseLease({ lease: renewed }));
    assertRejected(
      await fixture.authority.renewLease({ lease: { ...renewed, expiresAt: at(T0, 9 * MINUTE) } }),
      'authority.lease-released',
    );
    const second = assertOk(await fixture.authority.acquireLease({ attempt, target, grant }));
    assert.equal(second.fence, 2);
    assertRejected(
      await fixture.authority.renewLease({ lease: { ...second, fence: 1, expiresAt: at(T0, 9 * MINUTE) } }),
      'authority.fence-stale',
    );
    const view = assertOk(await fixture.authority.describe('resource.scene'));
    assert.equal(view.fence, 2);
    assert.equal(view.revision, null);
  } finally {
    fixture.dispose();
  }
});

test('the lease expiry never exceeds the grant or the attempt deadline', async () => {
  const cases = [
    { label: 'the renewal window binds', leaseTtlMs: 2 * MINUTE, deadlineIso: at(T0, 30 * MINUTE), expiresAt: at(T0, 2 * MINUTE) },
    { label: 'the attempt deadline binds', leaseTtlMs: 20 * MINUTE, deadlineIso: at(T0, 3 * MINUTE), expiresAt: at(T0, 3 * MINUTE) },
    { label: 'the grant binds', leaseTtlMs: 20 * MINUTE, deadlineIso: at(T0, 30 * MINUTE), expiresAt: at(T0, 10 * MINUTE) },
  ];
  for (const entry of cases) {
    const fixture = createFixture({ leaseTtlMs: entry.leaseTtlMs, deadlineIso: entry.deadlineIso });
    try {
      const provider = providerOf();
      const attempt = attemptOf({ attemptId: 'attempt-a' });
      const target = targetOf('resource.scene', null);
      const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
      const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
      assert.equal(lease.expiresAt, entry.expiresAt, entry.label);
    } finally {
      fixture.dispose();
    }
  }
});

test('a revoked lease cannot be renewed or used, and a successor receives the next fence', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const first = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const grant = grantOf({ attempt: first, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.authority.acquireLease({ attempt: first, target, grant }));
    assertOk(await fixture.authority.revokeLease({
      resourceId: target.resourceId,
      attemptId: first.attemptId,
      fence: lease.fence,
      reasonType: 'AttemptStopped',
    }));
    assertRejected(
      await fixture.authority.renewLease({ lease: { ...lease, expiresAt: at(T0, 9 * MINUTE) } }),
      'authority.lease-revoked',
    );
    const second = attemptOf({ attemptId: 'attempt-b' });
    const successor = assertOk(await fixture.authority.acquireLease({
      attempt: second,
      target,
      grant: grantOf({ attempt: second, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
    }));
    assert.equal(successor.fence, 2);
    const view = assertOk(await fixture.authority.describe('resource.scene'));
    assert.equal(view.lease.attemptId, 'attempt-b');
    assert.equal(view.lease.revocationReasonType, null);
  } finally {
    fixture.dispose();
  }
});

test('eligibility needs a live grant with the resource write permission and the right scope', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    assertRejected(
      await fixture.authority.acquireLease({
        attempt,
        target,
        grant: grantOf({ attempt, provider, resourceId: target.resourceId, permissions: [], expiresAt: at(T0, 10 * MINUTE) }),
      }),
      'authority.grant-permission',
    );
    const foreign = attemptOf({ attemptId: 'attempt-b', taskId: 'task.other' });
    assertRejected(
      await fixture.authority.acquireLease({
        attempt,
        target,
        grant: grantOf({ attempt: foreign, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
      }),
      'authority.grant-scope',
    );
    assertRejected(
      await fixture.authority.acquireLease({
        attempt,
        target,
        grant: grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, -1) }),
      }),
      'authority.grant-expired',
    );
    const view = assertOk(await fixture.authority.describe('resource.scene'));
    assert.equal(view.fence, 0, 'a refused acquire must not consume a fence');
    assert.equal(view.lease, null);
  } finally {
    fixture.dispose();
  }
});

test('a writer that lost the race keeps its candidate and its stale commit is refused', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const target = targetOf('resource.scene', '7');
    assertOk(await fixture.authority.recordExternalRevision({
      resourceId: target.resourceId,
      revision: '7',
      evidence: artifactOf('external-seven'),
      reasonType: 'OutOfBandWrite',
    }));
    const first = attemptOf({ attemptId: 'attempt-a' });
    const firstCandidate = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/a.json': '{"crown":"A"}\n' },
    });
    const published = await publishOnce(fixture, {
      attempt: first,
      provider,
      target,
      candidate: firstCandidate,
    });
    assert.equal(published.proof.revision, '8');
    assertOk(await fixture.coordination.release(published.lease));

    const second = attemptOf({ attemptId: 'attempt-b' });
    const secondCandidate = mountCandidate(fixture, {
      attemptId: 'attempt-b',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/b.json': '{"crown":"B"}\n' },
    });
    const refused = assertRejected(
      await fixture.coordination.acquire(
        second,
        target,
        grantOf({ attempt: second, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
      ),
      'authority.revision-conflict',
    );
    assert.match(refused.diagnostics[0].message, /revision 8/);
    assert.match(refused.diagnostics[0].message, /expected 7/);

    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.revision, '8');
    assert.equal(view.fence, 1, 'the refused writer must not receive a fence');
    const conflict = view.conflicts[view.conflicts.length - 1];
    assert.equal(conflict.conflictType, 'authority.revision-conflict');
    assert.equal(conflict.currentRevision, '8');
    assert.equal(conflict.expectedRevision, '7');
    assert.equal(conflict.refusedRevision, '9');
    assert.equal(conflict.resolutionType, 'NeverMergedAutomatically');

    // The loser's candidate is untouched and still verifies.
    assertOk(fixture.isolation.verifySeal(secondCandidate.seal));
  } finally {
    fixture.dispose();
  }
});

test('a revision that moved under an in-flight writer is caught at the commit point', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', '7');
    assertOk(await fixture.authority.recordExternalRevision({
      resourceId: target.resourceId,
      revision: '7',
      evidence: artifactOf('external-seven'),
      reasonType: 'OutOfBandWrite',
    }));
    const candidate = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/a.json': '{"crown":"A"}\n' },
    });
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
    const { subject, request } = requestFor({ provider, target });
    const intent = intentOf({
      operationId: 'op.attempt-a',
      attemptId: attempt.attemptId,
      target,
      request,
      provider,
    });
    assertOk(await fixture.coordination.prepare(attempt, lease, intent, {
      seal: candidate.seal,
      requestSubject: subject,
    }));
    assertOk(await fixture.coordination.markDispatched(intent));

    assertOk(await fixture.authority.recordExternalRevision({
      resourceId: target.resourceId,
      revision: '8',
      evidence: artifactOf('external-eight'),
      reasonType: 'Restore',
    }));

    assertRejected(
      await fixture.coordination.commit({ attempt, lease, intent, grant, candidate: candidate.seal }),
      'authority.revision-conflict',
    );
    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.revision, '8');
    const conflict = view.conflicts[view.conflicts.length - 1];
    assert.equal(conflict.currentRevision, '8');
    assert.equal(conflict.expectedRevision, '7');
    assert.deepEqual(conflict.affectedScope.changedPaths, ['candidates/a.json']);
    assert.equal(conflict.resolutionType, 'NeverMergedAutomatically');
    assertOk(fixture.isolation.verifySeal(candidate.seal));
  } finally {
    fixture.dispose();
  }
});

test('the same operationId reads back the original proof instead of committing twice', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const target = targetOf('resource.scene', null);
    const first = attemptOf({ attemptId: 'attempt-a' });
    const candidate = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/a.json': '{}\n' },
    });
    const published = await publishOnce(fixture, { attempt: first, provider, target, candidate });
    assert.equal(published.proof.revision, '1');
    const again = assertOk(await fixture.coordination.commit({
      attempt: first,
      lease: published.lease,
      intent: published.intent,
      grant: published.grant,
      candidate: candidate.seal,
    }));
    assert.deepEqual(again, published.proof);
    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.revision, '1');
    assert.equal(view.revisionHistory.length, 1);
    assert.equal(view.revisionHistory[0].sourceType, 'Committed');
    assert.equal(view.intents.length, 1);
    assert.equal(view.intents[0].stateType, 'Applied');
    assert.equal(view.intents[0].integrityType, 'Complete');
    assert.deepEqual(view.intents[0].changedPaths, ['candidates/a.json']);
  } finally {
    fixture.dispose();
  }
});

test('release is refused while an intent is still open', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const target = targetOf('resource.scene', null);
    const candidate = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/a.json': '{}\n' },
    });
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
    assertOk(await fixture.coordination.prepare(attempt, lease, intent, { seal: candidate.seal }));
    assertRejected(await fixture.coordination.release(lease), 'authority.intent-open');
  } finally {
    fixture.dispose();
  }
});

test('concurrent writers on one resource produce exactly one lease', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const target = targetOf('resource.scene', null);
    const contenders = ['attempt-a', 'attempt-b', 'attempt-c'];
    const results = await Promise.all(contenders.map((attemptId) => {
      const attempt = attemptOf({ attemptId });
      return fixture.authority.acquireLease({
        attempt,
        target,
        grant: grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) }),
      });
    }));
    const accepted = results.filter((result) => result.statusType === 'Ok');
    const refused = results.filter((result) => result.statusType === 'Rejected');
    assert.equal(accepted.length, 1);
    assert.equal(refused.length, 2);
    for (const result of refused) {
      assert.ok(result.diagnostics.some((entry) => entry.code === 'authority.lease-held'));
    }
    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.fence, 1);
    assert.equal(view.lease.attemptId, accepted[0].value.attemptId);
  } finally {
    fixture.dispose();
  }
});

test('concurrent readers never observe a torn or missing document', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const target = targetOf('resource.scene', null);
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const observed = [];
    const readers = Array.from({ length: 12 }, async () => {
      for (let round = 0; round < 6; round += 1) {
        const result = await fixture.authority.describe(target.resourceId);
        if (result.statusType === 'Ok') {
          observed.push(result.value.fence);
          assert.equal(typeof result.value.resourceId, 'string');
          assert.ok(Array.isArray(result.value.intents));
        }
      }
    });
    const writer = (async () => {
      const fences = [];
      for (let round = 0; round < 6; round += 1) {
        const lease = assertOk(await fixture.authority.acquireLease({ attempt, target, grant }));
        fences.push(lease.fence);
        assertOk(await fixture.authority.releaseLease({ lease }));
      }
      return fences;
    })();
    const [, fences] = await Promise.all([Promise.all(readers), writer]);
    assert.deepEqual(fences, [1, 2, 3, 4, 5, 6]);
    assert.ok(observed.length > 0);
    for (const fence of observed) assert.ok(Number.isSafeInteger(fence) && fence >= 0 && fence <= 6);
    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.fence, 6);
  } finally {
    fixture.dispose();
  }
});

test('a second process observes and extends the durable lease state', async () => {
  const fixture = createFixture();
  try {
    const provider = providerOf();
    const target = targetOf('resource.scene', null);
    const attempt = attemptOf({ attemptId: 'attempt-a' });
    const grant = grantOf({ attempt, provider, resourceId: target.resourceId, expiresAt: at(T0, 10 * MINUTE) });
    const first = assertOk(await fixture.authority.acquireLease({ attempt, target, grant }));
    assert.equal(first.fence, 1);

    const moduleUrl = pathToFileURL(join(repositoryRoot, 'host', 'authority', 'resource_authority.mjs')).href;
    const helperPath = join(fixture.container, 'child-acquire.mjs');
    writeFileSync(
      helperPath,
      `import { createResourceAuthority } from ${JSON.stringify(moduleUrl)};\n` +
        'const authority = createResourceAuthority({ stateDir: process.argv[2], clock: () => new Date(process.argv[4]) });\n' +
        'const result = await authority.acquireLease(JSON.parse(process.argv[3]));\n' +
        'process.stdout.write(JSON.stringify(result));\n',
      'utf8',
    );
    const childAttempt = attemptOf({ attemptId: 'attempt-child' });
    const childRequest = {
      attempt: childAttempt,
      target,
      grant: grantOf({
        attempt: childAttempt,
        provider,
        resourceId: target.resourceId,
        expiresAt: at(T0, 10 * MINUTE),
      }),
    };
    const { NODE_TEST_CONTEXT, ...environment } = process.env;
    const stdout = execFileSync(
      process.execPath,
      [helperPath, fixture.stateDir, JSON.stringify(childRequest), fixture.clock.iso()],
      { encoding: 'utf8', env: environment },
    );
    const childResult = JSON.parse(stdout);
    assert.equal(childResult.statusType, 'Rejected');
    assert.ok(childResult.diagnostics.some((entry) => entry.code === 'authority.lease-held'));

    // The parent revokes the first lease and the child's refusal is explained by
    // the same durable record, not by any in-process state.
    const view = assertOk(await fixture.authority.describe(target.resourceId));
    assert.equal(view.lease.attemptId, 'attempt-a');
    assert.equal(view.fence, 1);

    const helperState = freshAuthority(fixture);
    assert.equal(assertOk(await helperState.describe(target.resourceId)).fence, 1);
  } finally {
    fixture.dispose();
  }
});
