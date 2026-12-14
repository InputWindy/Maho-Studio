// Shared fixtures for the C09 work order.
//
// Every absolute path is created at run time under the platform temporary
// directory, and the interesting directories deliberately contain a space and a
// Chinese segment, so the delivered files never carry a machine path while the
// tests still exercise UTF-8 paths end to end.
//
// The harness builds a real private binding (C02 schema), a real isolation
// authority (C06), a real content store (C05) and a worker host on top of them.
// Nothing is mocked: the plugin process is a real child process.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sha256FileSync } from '../../../environment/discovery/digest.mjs';
import { LOCAL_BINDING_SCHEMA_VERSION, computeBindingDigest, validateLocalBinding } from '../../../environment/discovery/schema.mjs';
import { createIsolationAuthority } from '../../../host/authority/workspace_isolation.mjs';
import { createContentStore } from '../../../host/storage/content_store.mjs';
import { createWorkerHost } from '../../../host/workers/worker_host.mjs';

export const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const FIXTURE_ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const TRANSPORT_URL = pathToFileURL(join(REPOSITORY_ROOT, 'sdk', 'transport', 'index.mjs')).href;
export const PROTOCOL_NAME = 'studio.operator/1.0';
export const PERMISSION = 'execute.operator';

export function digestOf(text) {
  return `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
}

export function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function futureIso(milliseconds = 3600 * 1000) {
  return new Date(Date.now() + milliseconds).toISOString();
}

// ---------------------------------------------------------------------------------------------
// Temporary containers
// ---------------------------------------------------------------------------------------------

export function makeContainer(label = 'case') {
  return mkdtempSync(join(os.tmpdir(), `maho c09 ${label} `));
}

export function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------
// Private binding
// ---------------------------------------------------------------------------------------------

export function toolRecord(logicalId, executablePath) {
  return {
    logicalId,
    executablePath,
    executableDigest: sha256FileSync(executablePath),
    revisionDigest: null,
    version: '1.0.0',
    lastVerifiedAt: new Date().toISOString(),
    managementType: 'UserManaged',
    statusType: 'Runnable',
    availabilityType: 'Ready',
    resolvedFromPathEnvironment: false,
  };
}

export function bindingWith(tools) {
  const binding = {
    bindingSchemaVersion: LOCAL_BINDING_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    environmentDigest: digestOf('c09:environment'),
    tools,
    searchTrace: { searchPaths: [], pathEnvironmentUsed: false, searchNames: [] },
    device: {
      diskTargetDirectory: null,
      cpuModelSummary: 'fixture',
      memoryTotalBytes: 1,
      memoryAvailableBytes: 1,
      diskTotalBytes: 1,
      diskAvailableBytes: 1,
      gpuSupportType: 'CpuOnly',
    },
  };
  binding.bindingDigest = computeBindingDigest(binding);
  validateLocalBinding(binding);
  return binding;
}

// ---------------------------------------------------------------------------------------------
// Real local tools
// ---------------------------------------------------------------------------------------------

/** Resolve a Python interpreter through its own `sys.executable`, or null. */
export function resolvePython() {
  const names = ['python', 'python3'];
  for (const name of names) {
    const probe = spawnSync(name, ['-c', 'import sys; sys.stdout.write(sys.executable)'], {
      encoding: 'utf8',
      timeout: 10000,
      shell: false,
      windowsHide: true,
    });
    if (probe.status !== 0 || typeof probe.stdout !== 'string') continue;
    const executable = probe.stdout.trim().split(/\r?\n/)[0];
    if (executable.length === 0) continue;
    const check = spawnSync(executable, ['-c', 'pass'], { timeout: 10000, shell: false, windowsHide: true });
    if (check.status === 0) return executable;
  }
  return null;
}

export function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export async function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------------------------
// Fixture installation
// ---------------------------------------------------------------------------------------------

export function installPlugin(container, options = {}) {
  const runtime = options.runtime ?? 'node';
  const directory = join(container, options.directory ?? '插件 目录');
  mkdirSync(directory, { recursive: true });
  const source = runtime === 'python' ? 'worker_python.py' : 'worker_node.mjs';
  const entryPoint = join(directory, runtime === 'python' ? '工作 器.py' : '工作 器.mjs');
  copyFileSync(join(FIXTURE_ROOT, source), entryPoint);
  return entryPoint;
}

// ---------------------------------------------------------------------------------------------
// Protocol values
// ---------------------------------------------------------------------------------------------

export function attemptOf(attemptId = 'attempt-1', options = {}) {
  return {
    runId: options.runId ?? 'run.c09',
    taskId: options.taskId ?? 'task.c09',
    attemptId,
    planRevision: options.planRevision ?? 1,
  };
}

export function providerOf(manifest, environment, offerId = 'offer.c09') {
  return { manifest, packageDigest: digestOf('c09:package'), offerId, environment };
}

export function operatorOf() {
  return { id: 'operator.c09.echo', version: '1.0.0', digest: digestOf('c09:operator') };
}

export function grantOf(options) {
  const attempt = options.attempt;
  return {
    grantId: options.grantId ?? `grant.${attempt.attemptId}`,
    runId: attempt.runId,
    taskId: attempt.taskId,
    provider: options.provider,
    subject: digestOf(`c09:grant:${attempt.attemptId}`),
    permissions: options.permissions ?? [PERMISSION],
    expiresAt: options.expiresAt ?? futureIso(),
    issuerId: 'host.c09',
  };
}

export function invocationOf(options) {
  const attempt = options.attempt;
  const deadline = options.deadline ?? futureIso();
  const base = {
    attempt,
    provider: options.provider,
    operator: options.operator,
    inputs: options.inputs ?? {},
    grantId: options.grantId ?? `grant.${attempt.attemptId}`,
    deadline,
    limits: options.limits ?? { wallMs: 60000 },
    effectType: options.effectType ?? 'Compute',
  };
  if (base.effectType === 'Publish') {
    const resourceId = options.resourceId ?? 'resource.c09';
    return {
      ...base,
      reads: [resourceId],
      intent: {
        operationId: options.operationId ?? `op.${attempt.attemptId}`,
        attemptId: attempt.attemptId,
        target: { resourceId, expectedRevision: null },
        request: options.requestDigest ?? digestOf('c09:publish-request'),
        provider: options.provider,
      },
      lease: {
        resourceId,
        attemptId: attempt.attemptId,
        fence: 1,
        expiresAt: deadline,
      },
    };
  }
  if (base.effectType === 'Observe') return { ...base, reads: options.reads ?? ['resource.c09'] };
  return base;
}

// ---------------------------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------------------------

export function assertOk(result) {
  assert.equal(result.statusType, 'Ok', JSON.stringify(result.diagnostics ?? result));
  return result.value;
}

export function assertRejected(result, code) {
  assert.equal(result.statusType, 'Rejected', `expected a rejection carrying ${code}, got ${JSON.stringify(result.value ?? result)}`);
  const codes = result.diagnostics.map((entry) => entry.code);
  assert.ok(codes.includes(code), `expected ${code}, got ${codes.join(', ')}`);
  for (const entry of result.diagnostics) {
    assert.equal(entry.severityType, 'Error');
    assert.equal(typeof entry.message, 'string');
  }
  return result;
}

export async function readStoredText(store, content) {
  const record = await store.recordOf(content);
  assert.ok(record, `no content record for ${content}`);
  const read = await store.readArtifact({ content: record.content, bytes: record.bytes, dependencies: record.dependencies });
  return read.bytes.toString('utf8');
}

// ---------------------------------------------------------------------------------------------
// Worker host fixture
// ---------------------------------------------------------------------------------------------

export async function createFixture(options = {}) {
  const label = options.label ?? 'case';
  const runtime = options.runtime ?? 'node';
  const mode = options.mode ?? 'produce';
  const container = makeContainer(label);
  const isolationRoot = join(container, '隔离 工作 区');
  const contentRoot = join(container, '内容 库');
  const isolation = createIsolationAuthority({ rootDir: isolationRoot });
  const contentStore = await createContentStore({ root: contentRoot });
  const manifest = digestOf(`c09:manifest:${label}:${mode}`);
  const environment = digestOf('c09:environment');
  const provider = providerOf(manifest, environment);
  const logicalId = runtime === 'python' ? 'python' : 'node';
  const executablePath = options.executablePath ?? (runtime === 'python' ? options.pythonExecutable : process.execPath);
  if (typeof executablePath !== 'string') throw new Error('the python runtime was requested but was not resolved');
  const binding = options.binding ?? bindingWith([toolRecord(logicalId, executablePath)]);
  const entryPoint = installPlugin(container, { runtime });
  const maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024;
  const plugin = {
    logicalId,
    entryPoint,
    protocols: [PROTOCOL_NAME],
    env: {
      MAHO_C09_TRANSPORT: TRANSPORT_URL,
      MAHO_C09_MODE: mode,
      MAHO_C09_MANIFEST: manifest,
      MAHO_C09_ENVIRONMENT: environment,
      MAHO_C09_MAX_FRAME_BYTES: String(Math.min(maxFrameBytes, 65536)),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...(options.pluginEnv ?? {}),
    },
  };
  const host = createWorkerHost({
    isolation,
    contentStore,
    binding,
    plugins: { [provider.offerId]: plugin },
    timeoutMs: options.timeoutMs ?? 20000,
    cancelGraceMs: options.cancelGraceMs ?? 400,
    exitGraceMs: options.exitGraceMs ?? 400,
    sampleIntervalMs: options.sampleIntervalMs ?? 150,
    maxFrameBytes,
    ...(options.hostOptions ?? {}),
  });

  return {
    container,
    isolationRoot,
    contentRoot,
    isolation,
    contentStore,
    binding,
    provider,
    plugin,
    host,
    label,
    runtime,
    mode,
    inputs: options.inputs ?? [{ relativePath: '源 文件.txt', contentBytes: '山月\n' }],
    dispose() {
      removeContainer(container);
    },
  };
}

/**
 * Build a complete runAttempt request for one attempt identity.
 *
 * Overrides are applied to the protocol values, never merged blindly into the
 * request, so a test cannot accidentally produce a request the host would have to
 * guess about.
 */
export function requestFor(fixture, attemptId, overrides = {}) {
  const attempt = attemptOf(attemptId);
  const provider = fixture.provider;
  const grant =
    overrides.grant ??
    grantOf({
      attempt,
      provider,
      permissions: overrides.permissions,
      expiresAt: overrides.grantExpiresAt,
    });
  const invocation = invocationOf({
    attempt,
    provider,
    operator: operatorOf(),
    effectType: overrides.effectType ?? 'Compute',
    ...(overrides.invocation ?? {}),
  });
  const request = {
    attempt,
    operator: operatorOf(),
    provider,
    grant,
    requiredPermission: overrides.requiredPermission ?? PERMISSION,
    invocation,
    inputs: overrides.inputs ?? fixture.inputs,
    timeoutMs: overrides.timeoutMs ?? 20000,
  };
  for (const key of ['env', 'plugin', 'signal', 'onProgress', 'onProcessStart', 'allowedRoots', 'stopType']) {
    if (overrides[key] !== undefined) request[key] = overrides[key];
  }
  return request;
}
