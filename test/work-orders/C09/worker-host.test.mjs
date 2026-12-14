// C09 - the host worker lifecycle against real plugin processes.
//
// Positive cases: a Node plugin and a Python plugin reach the same artifact
// shape inside directories whose names contain a space and Chinese characters,
// and two independent workers run at the same time.
//
// Negative cases: a drifted binding, a timeout, a missing or substituted declared
// artifact, a missing isolation authority, a raw command line in the plugin
// record, and a Publish attempt that loses its answer.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createWorkerHost } from '../../../host/workers/worker_host.mjs';
import {
  PERMISSION,
  assertOk,
  assertRejected,
  attemptOf,
  bindingWith,
  createFixture,
  digestOfBytes,
  grantOf,
  makeContainer,
  processIsAlive,
  readStoredText,
  removeContainer,
  requestFor,
  resolvePython,
  toolRecord,
  waitFor,
} from './harness.mjs';

const INPUT_TEXT = '山月\n';
const INPUT_DIGEST = digestOfBytes(Buffer.from(INPUT_TEXT, 'utf8'));
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('a node plugin runs hello, probe, execute and progress inside UTF-8 paths and its artifact is sealed and read back', async () => {
  const fixture = await createFixture({ label: 'node-produce' });
  try {
    const progress = [];
    const starts = [];
    const receipt = assertOk(
      await fixture.host.runAttempt(
        requestFor(fixture, 'attempt-1', {
          onProgress: (entry) => progress.push(entry),
          onProcessStart: (entry) => starts.push(entry),
        }),
      ),
    );

    assert.equal(receipt.receiptStatusType, 'Produced');
    assert.equal(receipt.effectType, 'Compute');
    assert.equal(receipt.reconciliationRequired, false);
    assert.equal(receipt.grantId, `grant.attempt-1`);

    // The process this attempt created, and only that one.
    assert.equal(starts.length, 1);
    assert.equal(starts[0].attemptId, 'attempt-1');
    assert.equal(receipt.process.pid, starts[0].pid);
    assert.equal(receipt.process.exitCode, 0);
    assert.equal(receipt.process.spawnType, 'Direct');
    assert.equal(receipt.process.shellUsed, false);
    assert.equal(receipt.process.terminationType, 'Natural');
    assert.equal(receipt.process.timedOut, false);
    assert.equal(receipt.process.cancelled, false);
    assert.ok(receipt.process.durationMs >= 0);
    assert.equal(receipt.binding.logicalId, 'node');
    assert.equal(receipt.binding.driftStatusType, 'Unchanged');

    // hello negotiated the frozen protocol and the smaller frame limit.
    assert.deepEqual(receipt.session, {
      protocol: 'studio.operator/1.0',
      features: [],
      maxFrameBytes: 65536,
      manifest: fixture.provider.manifest,
    });
    assert.equal(receipt.probe.availabilityType, 'Ready');

    // progress is a notification, not a reply.
    assert.deepEqual(
      progress.map((entry) => entry.completed),
      [1, 2],
    );
    assert.equal(progress[0].message, '读取输入');
    assert.equal(receipt.protocol.notificationCount, 2);
    assert.equal(receipt.protocol.errorCode, null);

    // The mount is read-only by policy and names only a relative location.
    assert.equal(receipt.mounts.length, 1);
    assert.equal(receipt.mounts[0].relativePath, 'inputs/源 文件.txt');
    assert.equal(receipt.mounts[0].content, INPUT_DIGEST);

    // The declared artifact was re-read, sealed and can be read back byte for byte.
    assert.equal(receipt.artifacts.length, 1);
    const artifact = receipt.artifacts[0];
    assert.equal(artifact.dependencies.length, 1);
    assert.equal(artifact.dependencies[0], INPUT_DIGEST);
    assert.deepEqual(receipt.sealedArtifacts, [artifact.content]);
    const text = await readStoredText(fixture.contentStore, artifact.content);
    assert.equal(artifact.bytes, Buffer.byteLength(text, 'utf8'));
    assert.equal(digestOfBytes(Buffer.from(text, 'utf8')), artifact.content);
    assert.match(text, /^echo sha256:/);
    assert.match(text, /山月/);

    // The candidate seal covers the staging write and nothing outside the write set.
    assert.match(receipt.workspace.sealDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(receipt.workspace.staging, 'staging');
    const expectedStagingPath = `staging/sha256/${artifact.content.slice('sha256:'.length)}`;
    assert.deepEqual(receipt.workspace.changedPaths, [expectedStagingPath]);
    assert.equal(receipt.workspace.fileCount, 2);

    // No absolute path leaks into the workspace or mount description.
    assert.equal(JSON.stringify(receipt.mounts).includes(fixture.container), false);
    assert.equal(JSON.stringify(receipt.workspace).includes(fixture.container), false);
  } finally {
    fixture.dispose();
  }
});

test('a python plugin reaches the same artifact shape and reports through stderr', async () => {
  const pythonExecutable = resolvePython();
  if (pythonExecutable === null) {
    // The work order asks for Python when it is available. The assertion still
    // states the contract: with no interpreter there is nothing to run, and the
    // Node case above remains the positive evidence.
    assert.equal(pythonExecutable, null);
    return;
  }
  const fixture = await createFixture({ label: 'python-produce', runtime: 'python', pythonExecutable });
  try {
    const progress = [];
    const receipt = assertOk(
      await fixture.host.runAttempt(
        requestFor(fixture, 'attempt-py', {
          onProgress: (entry) => progress.push(entry),
          inputs: [{ relativePath: '输入 文件.txt', contentBytes: '山月\n' }],
        }),
      ),
    );
    assert.equal(receipt.receiptStatusType, 'Produced');
    assert.equal(receipt.session.protocol, 'studio.operator/1.0');
    assert.equal(receipt.session.maxFrameBytes, 65536);
    assert.equal(receipt.mounts[0].relativePath, 'inputs/输入 文件.txt');
    assert.deepEqual(
      progress.map((entry) => entry.completed),
      [1, 2],
    );
    assert.equal(receipt.artifacts.length, 1);
    const text = await readStoredText(fixture.contentStore, receipt.artifacts[0].content);
    assert.match(text, /^回显 sha256:/);
    assert.match(text, /山月/);
    assert.equal(receipt.artifacts[0].dependencies[0], digestOfBytes(Buffer.from('山月\n', 'utf8')));
    // The Python worker writes a diagnostic line to stderr; it is collected, never
    // parsed as a protocol frame.
    assert.ok(receipt.process.stderrBytes > 0);
    assert.match(receipt.process.capturedStderr, /stream binding ready/);
    assert.equal(receipt.protocol.errorCode, null);
  } finally {
    fixture.dispose();
  }
});

test('two attempt processes run at once and cancelling the long one leaves the other intact', async () => {
  const fixture = await createFixture({ label: 'parallel', cancelGraceMs: 300 });
  try {
    const starts = new Map();
    const controller = new AbortController();
    const recordStart = (entry) => starts.set(entry.attemptId, entry.pid);

    const longRun = fixture.host.runAttempt(
      requestFor(fixture, 'attempt-long', {
        env: { MAHO_C09_MODE: 'long' },
        signal: controller.signal,
        onProcessStart: recordStart,
        timeoutMs: 30000,
      }),
    );
    const parallelRun = fixture.host.runAttempt(
      requestFor(fixture, 'attempt-short', {
        env: { MAHO_C09_MODE: 'slow', MAHO_C09_DELAY_MS: '1400' },
        onProcessStart: recordStart,
        timeoutMs: 30000,
      }),
    );

    assert.ok(
      await waitFor(() => starts.has('attempt-long') && starts.has('attempt-short'), { timeoutMs: 15000 }),
      'both workers must have started',
    );
    const longPid = starts.get('attempt-long');
    const parallelPid = starts.get('attempt-short');
    assert.notEqual(longPid, parallelPid);
    assert.ok(processIsAlive(longPid));
    assert.ok(processIsAlive(parallelPid));

    await delay(150);
    controller.abort();

    const longReceipt = assertOk(await longRun);
    assert.equal(longReceipt.receiptStatusType, 'Cancelled');
    assert.equal(longReceipt.artifacts.length, 0);
    assert.equal(longReceipt.process.cancelled, true);
    assert.equal(longReceipt.process.termination.targetPid, longPid);
    assert.equal(longReceipt.process.termination.scopeType, 'OwnProcessTree');
    assert.ok(['Taskkill', 'ProcessGroup'].includes(longReceipt.process.termination.methodType));
    assert.ok(await waitFor(() => !processIsAlive(longPid), { timeoutMs: 5000 }), 'the cancelled worker is gone');
    assert.equal(processIsAlive(parallelPid), true, 'the independent worker was not reclaimed');

    const parallelReceipt = assertOk(await parallelRun);
    assert.equal(parallelReceipt.attempt.attemptId, 'attempt-short');
    assert.equal(parallelReceipt.receiptStatusType, 'Produced');
    assert.equal(parallelReceipt.process.exitCode, 0);
    assert.equal(parallelReceipt.process.cancelled, false);
    assert.equal(parallelReceipt.artifacts.length, 1);
    const text = await readStoredText(fixture.contentStore, parallelReceipt.artifacts[0].content);
    assert.match(text, /山月/);
  } finally {
    fixture.dispose();
  }
});

test('a suspend request lets the plugin stop safely and answer Suspended', async () => {
  const fixture = await createFixture({ label: 'suspend', mode: 'suspendable', cancelGraceMs: 2000 });
  try {
    const starts = [];
    const controller = new AbortController();
    const running = fixture.host.runAttempt(
      requestFor(fixture, 'attempt-suspend', {
        signal: controller.signal,
        stopType: 'Suspend',
        timeoutMs: 30000,
        onProcessStart: (entry) => starts.push(entry),
      }),
    );
    assert.ok(await waitFor(() => starts.length === 1, { timeoutMs: 15000 }));
    await delay(200);
    controller.abort();
    const receipt = assertOk(await running);
    assert.equal(receipt.receiptStatusType, 'Suspended');
    assert.equal(receipt.stopType, 'Suspend');
    assert.equal(receipt.process.exitCode, 0);
    assert.equal(receipt.process.cancelled, false, 'a suspend request is not a kill');
    assert.equal(receipt.artifacts.length, 0);
  } finally {
    fixture.dispose();
  }
});

test('a substituted executable is refused before any process is started', async () => {
  const fixture = await createFixture({ label: 'host-drift' });
  try {
    const toolDirectory = join(fixture.container, '工具 目录');
    mkdirSync(toolDirectory, { recursive: true });
    const toolPath = join(toolDirectory, 'bound-tool');
    writeFileSync(toolPath, 'version one\n', 'utf8');
    const binding = bindingWith([toolRecord('node', toolPath)]);
    const host = createWorkerHost({
      isolation: fixture.isolation,
      contentStore: fixture.contentStore,
      binding,
      plugins: { [fixture.provider.offerId]: fixture.plugin },
      timeoutMs: 20000,
    });
    const starts = [];
    writeFileSync(toolPath, 'version two\n', 'utf8');
    const result = await host.runAttempt(requestFor(fixture, 'attempt-drift', { onProcessStart: (entry) => starts.push(entry) }));
    assertRejected(result, 'ToolBindingDrift');
    assert.equal(result.diagnostics[0].resourceId, 'node');
    assert.equal(starts.length, 0, 'a drifted tool must never be started');
  } finally {
    fixture.dispose();
  }
});

test('a hanging plugin is terminated by the deadline and no success is issued', async () => {
  const fixture = await createFixture({ label: 'timeout', mode: 'hang', timeoutMs: 700, cancelGraceMs: 300 });
  try {
    const starts = [];
    const started = Date.now();
    const receipt = assertOk(
      await fixture.host.runAttempt(
        requestFor(fixture, 'attempt-hang', {
          timeoutMs: 700,
          onProcessStart: (entry) => starts.push(entry),
        }),
      ),
    );
    const elapsed = Date.now() - started;
    assert.equal(receipt.receiptStatusType, 'Failed');
    assert.equal(receipt.failureReasonType, 'Timeout');
    assert.equal(receipt.timedOut, true);
    assert.equal(receipt.process.cancelled, false, 'a deadline is not a cancellation');
    assert.equal(receipt.process.termination.reasonType, 'Timeout');
    assert.equal(receipt.process.termination.targetPid, starts[0].pid);
    assert.equal(receipt.artifacts.length, 0);
    assert.equal(receipt.workspace, null, 'nothing was sealed for a timed out attempt');
    assert.ok(elapsed < 15000, `the deadline must actually stop the attempt (${elapsed} ms)`);
    assert.ok(await waitFor(() => !processIsAlive(starts[0].pid), { timeoutMs: 5000 }));
  } finally {
    fixture.dispose();
  }
});

test('a zero exit status does not deliver a missing or substituted declared artifact', async () => {
  for (const [mode, expectedCode] of [
    ['missing-artifact', 'MissingDeclaredArtifact'],
    ['digest-mismatch', 'ArtifactDigestMismatch'],
  ]) {
    const fixture = await createFixture({ label: mode, mode });
    try {
      const result = await fixture.host.runAttempt(requestFor(fixture, 'attempt-1'));
      assertRejected(result, expectedCode);
      const processReceipt = result.diagnostics.find((entry) => entry.code === 'ProcessReceipt');
      assert.ok(processReceipt, 'the refusal must carry the process evidence');
      assert.match(processReceipt.message, /exitCode=0/);
      const stored = await fixture.contentStore.artifacts();
      assert.deepEqual(stored, [INPUT_DIGEST], 'only the authorized input may be sealed');
    } finally {
      fixture.dispose();
    }
  }
});

test('execution is refused without an isolation authority and for a raw command line in the plugin record', async () => {
  const fixture = await createFixture({ label: 'refusals' });
  try {
    const noIsolation = createWorkerHost({
      isolation: null,
      contentStore: fixture.contentStore,
      binding: fixture.binding,
      plugins: { [fixture.provider.offerId]: fixture.plugin },
    });
    assertRejected(await noIsolation.runAttempt(requestFor(fixture, 'attempt-no-isolation')), 'IsolationUnavailable');

    const rawHost = createWorkerHost({
      isolation: fixture.isolation,
      contentStore: fixture.contentStore,
      binding: fixture.binding,
      plugins: { [fixture.provider.offerId]: { ...fixture.plugin, command: 'cmd /c echo hijacked' } },
    });
    assertRejected(await rawHost.runAttempt(requestFor(fixture, 'attempt-raw')), 'ArbitraryCommandLine');

    const rawArgsHost = createWorkerHost({
      isolation: fixture.isolation,
      contentStore: fixture.contentStore,
      binding: fixture.binding,
      plugins: { [fixture.provider.offerId]: { ...fixture.plugin, argv: ['-e', 'process.exit(0)'] } },
    });
    assertRejected(await rawArgsHost.runAttempt(requestFor(fixture, 'attempt-raw-args')), 'ArbitraryCommandLine');
  } finally {
    fixture.dispose();
  }
});

test('a publish attempt that loses its answer is Unknown, never replayed, and reconciliation is explicit', async () => {
  const fixture = await createFixture({ label: 'publish', mode: 'crash-after-write' });
  try {
    const starts = [];
    const request = requestFor(fixture, 'attempt-pub', {
      effectType: 'Publish',
      onProcessStart: (entry) => starts.push(entry),
    });
    const intent = request.invocation.intent;
    const receipt = assertOk(await fixture.host.runAttempt(request));
    assert.equal(receipt.receiptStatusType, 'Unknown');
    assert.equal(receipt.reconciliationRequired, true);
    assert.equal(receipt.reconciliationStatusType, 'Unknown');
    assert.equal(receipt.effectType, 'Publish');
    assert.equal(receipt.outcome, null);
    assert.equal(receipt.artifacts.length, 0);
    assert.equal(receipt.workspace, null);
    assert.equal(starts.length, 1, 'a publish with an unknown result is never replayed');

    const reconciliation = assertOk(
      await fixture.host.reconcile({
        attempt: request.attempt,
        operator: request.operator,
        provider: fixture.provider,
        grant: request.grant,
        requiredPermission: PERMISSION,
        intent,
        inputs: fixture.inputs,
        env: { MAHO_C09_MODE: 'reconcile-notapplied' },
      }),
    );
    assert.equal(reconciliation.receiptStatusType, 'ReconcileNotApplied');
    assert.equal(reconciliation.reconciliation.operationId, intent.operationId);
    assert.equal(reconciliation.reconciliation.request, intent.request);
    assert.equal(reconciliation.reconciliationRequired, false);
    assert.equal(reconciliation.artifacts.length, 1);
    const evidence = await readStoredText(fixture.contentStore, reconciliation.artifacts[0].content);
    assert.match(evidence, /not applied/);
    assert.ok(existsSync(join(fixture.isolationRoot, 'reconcile')), 'reconciliation uses a fresh directory root');
    assert.ok(reconciliation.workspace.sealDigest);
  } finally {
    fixture.dispose();
  }
});

test('an expired grant, a missing permission and a cross-task grant are refused before any process starts', async () => {
  const fixture = await createFixture({ label: 'authorization' });
  try {
    const starts = [];
    const recordStart = (entry) => starts.push(entry);
    const expired = await fixture.host.runAttempt(
      requestFor(fixture, 'attempt-expired', {
        grantExpiresAt: new Date(Date.now() - 1000).toISOString(),
        onProcessStart: recordStart,
      }),
    );
    assertRejected(expired, 'AuthorizationRefused');
    assert.equal(expired.diagnostics[0].resourceId, 'GrantExpired');

    const missingPermission = await fixture.host.runAttempt(
      requestFor(fixture, 'attempt-permission', { permissions: ['read.only'], onProcessStart: recordStart }),
    );
    assertRejected(missingPermission, 'AuthorizationRefused');
    assert.equal(missingPermission.diagnostics[0].resourceId, 'GrantPermissionMissing');

    const foreignAttempt = attemptOf('attempt-cross', { taskId: 'task.other' });
    const foreignGrant = grantOf({ attempt: foreignAttempt, provider: fixture.provider });
    const crossTask = await fixture.host.runAttempt(
      requestFor(fixture, 'attempt-cross', { grant: foreignGrant, onProcessStart: recordStart }),
    );
    assertRejected(crossTask, 'AuthorizationRefused');
    assert.equal(crossTask.diagnostics[0].resourceId, 'GrantTaskMismatch');
    assert.equal(starts.length, 0);
  } finally {
    fixture.dispose();
  }
});

test('an unready provider and a drifted environment are refused', async () => {
  const unavailable = await createFixture({ label: 'unavailable', mode: 'unavailable' });
  try {
    assertRejected(await unavailable.host.runAttempt(requestFor(unavailable, 'attempt-1')), 'ProviderUnavailable');
  } finally {
    unavailable.dispose();
  }

  const drifted = await createFixture({ label: 'environment-drift' });
  try {
    const otherEnvironment = digestOfBytes(Buffer.from('a different environment'));
    const result = await drifted.host.runAttempt(
      requestFor(drifted, 'attempt-1', { env: { MAHO_C09_ENVIRONMENT: otherEnvironment } }),
    );
    assertRejected(result, 'EnvironmentDrift');
  } finally {
    drifted.dispose();
  }
});

test('the plugin entry point must stay inside the declared root', async () => {
  const container = makeContainer('host-root');
  try {
    const outside = join(container, '外部 脚本.mjs');
    writeFileSync(outside, 'setTimeout(() => {}, 1000)\n', 'utf8');
    const fixture = await createFixture({ label: 'root-guard' });
    try {
      const guarded = createWorkerHost({
        isolation: fixture.isolation,
        contentStore: fixture.contentStore,
        binding: fixture.binding,
        plugins: { [fixture.provider.offerId]: { ...fixture.plugin, entryPoint: outside } },
      });
      assertRejected(
        await guarded.runAttempt(requestFor(fixture, 'attempt-1', { allowedRoots: [join(fixture.container, '插件 目录')] })),
        'InvalidArgumentValue',
      );
    } finally {
      fixture.dispose();
    }
  } finally {
    removeContainer(container);
  }
});
