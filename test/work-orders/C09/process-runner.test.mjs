// C09 - managed child processes: binding recheck, argv templates, own-tree
// reclamation and the measured resource summary.
//
// These cases start real processes. Two of them run at the same time on purpose:
// cancelling one must never disturb the other, which is only provable with real
// PIDs from the operating system.

import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { startManagedProcess } from '../../../host/workers/process_runner.mjs';
import {
  FIXTURE_ROOT,
  bindingWith,
  makeContainer,
  processIsAlive,
  removeContainer,
  toolRecord,
  waitFor,
} from './harness.mjs';

function installFixture(container, fileName, sourceName) {
  const directory = join(container, '插件 目录');
  mkdirSync(directory, { recursive: true });
  const target = join(directory, fileName);
  copyFileSync(join(FIXTURE_ROOT, sourceName), target);
  return target;
}

function parseJsonLine(text) {
  const line = text.trim().split(/\r?\n/)[0];
  return JSON.parse(line);
}

test('a bound executable runs with an argv vector inside UTF-8 paths', async () => {
  const container = makeContainer('runner-start');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '回 显.mjs', 'argv_echo.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const handle = startManagedProcess(
      {
        binding,
        logicalId: 'node',
        templateId: 'plugin-entry',
        parameters: { entryPoint },
        cwd,
        allowedRoots: [container],
        timeoutMs: 20000,
        env: { MAHO_TEST_VALUE: 'ok' },
      },
      { baseEnv: { ...process.env, MAHO_C09_SECRET: 'do-not-pass' } },
    );
    const receipt = await handle.completion;
    assert.equal(receipt.statusType, 'Exited');
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.spawnType, 'Direct');
    assert.equal(receipt.shellUsed, false);
    assert.equal(receipt.executableLogicalId, 'node');
    assert.match(receipt.executableDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(receipt.terminationType, 'Natural');
    assert.ok(receipt.durationMs >= 0);

    const observed = parseJsonLine(receipt.capturedStdout);
    assert.deepEqual(observed.argv, []);
    assert.equal(realpathSync(observed.cwd), realpathSync(cwd));
    assert.equal(observed.env.MAHO_TEST_VALUE, 'ok');
    assert.equal(observed.env.MAHO_C09_SECRET, null, 'the base environment is allow-listed, not inherited');
    assert.ok(receipt.log.some((entry) => entry.channelType === 'Stdout'));
    assert.equal(receipt.stdoutBytes, Buffer.byteLength(receipt.capturedStdout, 'utf8'));
    assert.ok(receipt.resourceSummary.durationMs >= 0);
  } finally {
    removeContainer(container);
  }
});

test('a raw command line, a raw argv array and shell execution are refused', () => {
  const container = makeContainer('runner-refuse');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '回 显.mjs', 'argv_echo.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const base = {
      binding,
      logicalId: 'node',
      templateId: 'plugin-entry',
      parameters: { entryPoint },
      cwd,
      allowedRoots: [container],
      timeoutMs: 20000,
    };
    const forbidden = [
      ['command', 'node -e "process.exit(0)"'],
      ['commandLine', 'node -e "process.exit(0)"'],
      ['shell', true],
      ['args', ['-e', 'process.exit(0)']],
      ['argv', '-e process.exit(0)'],
      ['rawCommand', 'echo hi'],
      ['executablePath', process.execPath],
    ];
    for (const [field, value] of forbidden) {
      assert.throws(
        () => startManagedProcess({ ...base, [field]: value }),
        (error) => {
          assert.equal(error.code, 'ArbitraryCommandLine', `field ${field}`);
          assert.equal(error.reasonType, 'RawCommandLine');
          return true;
        },
        `field ${field} must be refused`,
      );
    }
    assert.throws(
      () => startManagedProcess({ ...base, templateId: 'not-declared' }),
      (error) => error.code === 'InvalidArgumentTemplate',
    );
  } finally {
    removeContainer(container);
  }
});

test('a substituted executable is refused before it is started', () => {
  const container = makeContainer('runner-drift');
  try {
    const tools = join(container, '工具 目录');
    mkdirSync(tools, { recursive: true });
    const executable = join(tools, 'bound-tool');
    writeFileSync(executable, 'version one\n', 'utf8');
    const binding = bindingWith([toolRecord('node', executable)]);
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '回 显.mjs', 'argv_echo.mjs');
    writeFileSync(executable, 'version two\n', 'utf8');
    assert.throws(
      () =>
        startManagedProcess({
          binding,
          logicalId: 'node',
          templateId: 'plugin-entry',
          parameters: { entryPoint },
          cwd,
          allowedRoots: [container],
          timeoutMs: 20000,
        }),
      (error) => {
        assert.equal(error.code, 'ToolBindingDrift');
        assert.equal(error.reasonType, 'ExecutableChanged');
        assert.equal(error.details.driftType, 'ExecutableChanged');
        return true;
      },
    );
  } finally {
    removeContainer(container);
  }
});

test('a script shim that would need a shell is refused', () => {
  const container = makeContainer('runner-shim');
  try {
    const tools = join(container, '工具 目录');
    mkdirSync(tools, { recursive: true });
    const shim = join(tools, 'tool.cmd');
    writeFileSync(shim, '@echo off\r\necho hi\r\n', 'utf8');
    const binding = bindingWith([toolRecord('node', shim)]);
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    assert.throws(
      () =>
        startManagedProcess({
          binding,
          logicalId: 'node',
          templateId: 'plugin-entry',
          parameters: { entryPoint: shim },
          cwd,
          allowedRoots: [container],
          timeoutMs: 20000,
        }),
      (error) => {
        assert.equal(error.code, 'UnsupportedExecutable');
        assert.equal(error.reasonType, 'ScriptShim');
        return true;
      },
    );
  } finally {
    removeContainer(container);
  }
});

test('a declared template passes one value as one argument, never through a shell', async () => {
  const container = makeContainer('runner-template');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '回 显.mjs', 'argv_echo.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const templates = {
      'echo-args': {
        templateId: 'echo-args',
        fixedArgs: [],
        parameters: [
          { name: 'entryPoint', argumentType: 'AbsolutePath' },
          { name: 'payload', argumentType: 'Text', maxLength: 64 },
        ],
      },
    };
    const payload = 'a && b; echo pwned';
    const receipt = await startManagedProcess(
      {
        binding,
        logicalId: 'node',
        templateId: 'echo-args',
        parameters: { entryPoint, payload },
        cwd,
        allowedRoots: [container],
        timeoutMs: 20000,
      },
      { templates },
    ).completion;
    assert.equal(receipt.exitCode, 0);
    assert.deepEqual(parseJsonLine(receipt.capturedStdout).argv, [payload]);

    assert.throws(
      () =>
        startManagedProcess(
          {
            binding,
            logicalId: 'node',
            templateId: 'echo-args',
            parameters: { entryPoint, payload, extra: 'x' },
            cwd,
            allowedRoots: [container],
            timeoutMs: 20000,
          },
          { templates },
        ),
      (error) => error.code === 'InvalidArgumentValue' && error.reasonType === 'UndeclaredParameter',
    );
    assert.throws(
      () =>
        startManagedProcess(
          {
            binding,
            logicalId: 'node',
            templateId: 'echo-args',
            parameters: { entryPoint, payload: '--force' },
            cwd,
            allowedRoots: [container],
            timeoutMs: 20000,
          },
          { templates },
        ),
      (error) => error.code === 'InvalidArgumentValue',
    );
  } finally {
    removeContainer(container);
  }
});

test('cancelling one process terminates its own tree and leaves a parallel process untouched', async () => {
  const container = makeContainer('runner-cancel');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '睡 眠.mjs', 'sleeper.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const templates = {
      sleep: {
        templateId: 'sleep',
        fixedArgs: [],
        parameters: [
          { name: 'entryPoint', argumentType: 'AbsolutePath' },
          { name: 'milliseconds', argumentType: 'Integer', min: 0, max: 60000 },
        ],
      },
    };
    const start = (milliseconds) =>
      startManagedProcess(
        {
          binding,
          logicalId: 'node',
          templateId: 'sleep',
          parameters: { entryPoint, milliseconds },
          cwd,
          allowedRoots: [container],
          timeoutMs: 60000,
        },
        { templates },
      );

    const long = start(30000);
    const parallel = start(2500);
    try {
      assert.ok(Number.isSafeInteger(long.pid) && Number.isSafeInteger(parallel.pid));
      assert.notEqual(long.pid, parallel.pid);
      await waitFor(() => processIsAlive(long.pid) && processIsAlive(parallel.pid), { timeoutMs: 5000 });

      long.cancel('Cancelled');
      const longReceipt = await long.completion;
      assert.equal(longReceipt.cancelled, true);
      assert.equal(longReceipt.terminationType, 'Terminated');
      assert.equal(longReceipt.termination.targetPid, long.pid);
      assert.equal(longReceipt.termination.scopeType, 'OwnProcessTree');
      assert.ok(['Taskkill', 'ProcessGroup'].includes(longReceipt.termination.methodType));
      assert.equal(processIsAlive(long.pid), false, 'the cancelled process is gone');
      assert.equal(parallel.settled, false, 'the parallel process is still running');
      assert.equal(processIsAlive(parallel.pid), true, 'the parallel process was not reclaimed');

      const parallelReceipt = await parallel.completion;
      assert.equal(parallelReceipt.exitCode, 0);
      assert.equal(parallelReceipt.cancelled, false);
      assert.equal(parallelReceipt.terminationType, 'Natural');
      assert.equal(parallelReceipt.capturedStdout.trim(), 'slept 2500');
    } finally {
      long.terminate('TestCleanup');
      parallel.terminate('TestCleanup');
      await Promise.allSettled([long.completion, parallel.completion]);
    }
  } finally {
    removeContainer(container);
  }
});

test('a timeout terminates the child and reports a timeout receipt', async () => {
  const container = makeContainer('runner-timeout');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '睡 眠.mjs', 'sleeper.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const templates = {
      sleep: {
        templateId: 'sleep',
        fixedArgs: [],
        parameters: [
          { name: 'entryPoint', argumentType: 'AbsolutePath' },
          { name: 'milliseconds', argumentType: 'Integer', min: 0, max: 60000 },
        ],
      },
    };
    const started = Date.now();
    const handle = startManagedProcess(
      {
        binding,
        logicalId: 'node',
        templateId: 'sleep',
        parameters: { entryPoint, milliseconds: 30000 },
        cwd,
        allowedRoots: [container],
        timeoutMs: 400,
      },
      { templates },
    );
    const receipt = await handle.completion;
    const elapsed = Date.now() - started;
    assert.equal(receipt.timedOut, true);
    assert.equal(receipt.termination.reasonType, 'Timeout');
    assert.equal(receipt.termination.targetPid, handle.pid);
    assert.ok(elapsed < 8000, `the timeout must not wait for the child (${elapsed} ms)`);
    assert.equal(processIsAlive(handle.pid), false);
    assert.notEqual(receipt.exitCode, 0);
  } finally {
    removeContainer(container);
  }
});

test('resource usage is measured while the process runs, never invented', async () => {
  const container = makeContainer('runner-sample');
  try {
    const cwd = join(container, '工作 目录');
    mkdirSync(cwd, { recursive: true });
    const entryPoint = installFixture(container, '睡 眠.mjs', 'sleeper.mjs');
    const binding = bindingWith([toolRecord('node', process.execPath)]);
    const templates = {
      sleep: {
        templateId: 'sleep',
        fixedArgs: [],
        parameters: [
          { name: 'entryPoint', argumentType: 'AbsolutePath' },
          { name: 'milliseconds', argumentType: 'Integer', min: 0, max: 60000 },
        ],
      },
    };
    const handle = startManagedProcess(
      {
        binding,
        logicalId: 'node',
        templateId: 'sleep',
        parameters: { entryPoint, milliseconds: 900 },
        cwd,
        allowedRoots: [container],
        timeoutMs: 20000,
        sampleIntervalMs: 100,
      },
      { templates },
    );
    const receipt = await handle.completion;
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.capturedStdout.trim(), 'slept 900');
    assert.equal(receipt.stdoutBytes, Buffer.byteLength('slept 900\n', 'utf8'));
    const summary = receipt.resourceSummary;
    assert.equal(summary.durationMs, receipt.durationMs);
    assert.equal(summary.stdoutBytes, receipt.stdoutBytes);
    assert.ok(summary.sampleCount >= 1, `expected at least one sample, got ${summary.sampleCount}`);
    if (summary.memoryType === 'Measured') {
      assert.ok(summary.peakMemoryBytes > 0, 'a measured working set is a positive number of bytes');
      assert.ok(summary.latestMemoryBytes > 0);
    } else {
      assert.equal(summary.peakMemoryBytes, null, 'an unavailable measurement is null, never zero');
    }
    if (summary.cpuTimeType === 'Measured') {
      assert.ok(Number.isSafeInteger(summary.cpuTimeMs) && summary.cpuTimeMs >= 0);
    } else {
      assert.equal(summary.cpuTimeMs, null);
    }
  } finally {
    removeContainer(container);
  }
});
