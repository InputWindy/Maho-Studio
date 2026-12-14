// C09 - protocol damage at the process boundary.
//
// A plugin is untrusted with respect to its own stdout. These cases launch real
// child processes that write byte sequences which are not protocol frames, exceed
// the negotiated frame limit, or answer the handshake with values nobody offered.
// Each one must be classified precisely and the connection must be isolated; a
// Publish attempt in the same situation becomes Unknown and is never replayed.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertOk,
  assertRejected,
  createFixture,
  processIsAlive,
  requestFor,
  waitFor,
} from './harness.mjs';

test('a plugin writing non protocol bytes to stdout is isolated with a parse error', async () => {
  const fixture = await createFixture({ label: 'garbage', mode: 'garbage', timeoutMs: 4000, cancelGraceMs: 300 });
  try {
    const starts = [];
    const receipt = assertOk(
      await fixture.host.runAttempt(
        requestFor(fixture, 'attempt-garbage', {
          timeoutMs: 4000,
          onProcessStart: (entry) => starts.push(entry),
        }),
      ),
    );
    assert.equal(receipt.receiptStatusType, 'Failed');
    assert.equal(receipt.outcome, null);
    assert.equal(receipt.artifacts.length, 0);
    assert.equal(receipt.protocol.reasonType, 'ProtocolCorrupted');
    assert.equal(receipt.protocol.errorCode, -32700);
    assert.equal(receipt.protocol.frameReasonType, 'ParseError');
    assert.equal(receipt.session.protocol, 'studio.operator/1.0');
    assert.equal(starts.length, 1);
    assert.ok(await waitFor(() => !processIsAlive(starts[0].pid), { timeoutMs: 8000 }));
    assert.ok(receipt.diagnostics.some((entry) => entry.code === 'ProtocolCorrupted'));
  } finally {
    fixture.dispose();
  }
});

test('a frame above the negotiated limit is isolated as an oversized frame', async () => {
  const fixture = await createFixture({
    label: 'oversize',
    mode: 'oversize',
    timeoutMs: 4000,
    cancelGraceMs: 300,
    pluginEnv: { MAHO_C09_OVERSIZE_BYTES: '300000' },
  });
  try {
    const receipt = assertOk(await fixture.host.runAttempt(requestFor(fixture, 'attempt-oversize', { timeoutMs: 4000 })));
    assert.equal(receipt.receiptStatusType, 'Failed');
    assert.equal(receipt.protocol.reasonType, 'ProtocolCorrupted');
    assert.equal(receipt.protocol.errorCode, -32600);
    assert.equal(receipt.protocol.frameReasonType, 'FrameTooLarge');
    assert.equal(receipt.artifacts.length, 0);
  } finally {
    fixture.dispose();
  }
});

test('a plugin answering the handshake with an unoffered protocol is refused with -32001', async () => {
  const fixture = await createFixture({ label: 'wrong-protocol', mode: 'wrong-protocol', timeoutMs: 5000 });
  try {
    const result = await fixture.host.runAttempt(requestFor(fixture, 'attempt-protocol'));
    assertRejected(result, 'HandshakeRejected');
    assert.match(result.diagnostics[0].message, /protocol/i);
  } finally {
    fixture.dispose();
  }
});

test('a plugin answering the handshake with a different manifest is refused', async () => {
  const fixture = await createFixture({ label: 'wrong-manifest', mode: 'wrong-manifest', timeoutMs: 5000 });
  try {
    const result = await fixture.host.runAttempt(requestFor(fixture, 'attempt-manifest'));
    assertRejected(result, 'ManifestMismatch');
  } finally {
    fixture.dispose();
  }
});

test('a publish attempt that corrupts the protocol stays Unknown and is never replayed', async () => {
  const fixture = await createFixture({ label: 'garbage-publish', mode: 'garbage', timeoutMs: 4000, cancelGraceMs: 300 });
  try {
    const starts = [];
    const receipt = assertOk(
      await fixture.host.runAttempt(
        requestFor(fixture, 'attempt-publish', {
          effectType: 'Publish',
          timeoutMs: 4000,
          onProcessStart: (entry) => starts.push(entry),
        }),
      ),
    );
    assert.equal(receipt.receiptStatusType, 'Unknown');
    assert.equal(receipt.reconciliationRequired, true);
    assert.equal(receipt.reconciliationStatusType, 'Unknown');
    assert.equal(typeof receipt.reconciliationReasonType, 'string');
    assert.ok(receipt.reconciliationReasonType.length > 0, 'the loss of the answer keeps a reason');
    assert.equal(receipt.protocol.errorCode, -32700);
    assert.equal(receipt.artifacts.length, 0);
    assert.equal(receipt.workspace, null);
    assert.equal(starts.length, 1, 'a publish with an unknown write state is never replayed');
  } finally {
    fixture.dispose();
  }
});
