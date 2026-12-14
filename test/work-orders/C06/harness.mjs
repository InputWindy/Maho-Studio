// Shared fixtures for the C06 work-order tests.
//
// Every absolute path used by a test is created at run time under the platform
// temporary directory, so no delivered file carries a machine path. Times are
// injected: the authority and the isolation port both read one mutable clock,
// which is how expiry, renewal and late arrival are produced without waiting.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256Bytes, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computePublishRequestDigest } from '../../../src/core/validators.mjs';
import { createCoordination } from '../../../src/coordination/coordination.mjs';
import { createIsolationAuthority } from '../../../host/authority/workspace_isolation.mjs';
import {
  createResourceAuthority,
  writePermissionFor,
} from '../../../host/authority/resource_authority.mjs';

export const T0 = '2026-01-01T00:00:00.000Z';
export const MINUTE = 60 * 1000;

export function at(iso, milliseconds) {
  return new Date(Date.parse(iso) + milliseconds).toISOString();
}

export function digest(seed) {
  return sha256Utf8(`c06:${seed}`);
}

export function bytesDigest(text) {
  return sha256Bytes(Buffer.from(text, 'utf8'));
}

export function createClock(startIso = T0) {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current),
    iso: () => new Date(current).toISOString(),
    advance(milliseconds) {
      current += milliseconds;
      return new Date(current).toISOString();
    },
    set(iso) {
      current = Date.parse(iso);
      return new Date(current).toISOString();
    },
  };
}

export function makeContainer(label = 'c06') {
  return mkdtempSync(join(tmpdir(), `${label}-`));
}

export function removeContainer(path) {
  if (typeof path !== 'string' || !path.startsWith(tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(path, { recursive: true, force: true });
}

export function writeTree(root, entries) {
  for (const [relativePath, text] of Object.entries(entries)) {
    const absolute = join(root, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, text, 'utf8');
  }
  return root;
}

export function assertOk(result) {
  assert.equal(result.statusType, 'Ok', JSON.stringify(result));
  return result.value;
}

export function assertRejected(result, code) {
  assert.equal(result.statusType, 'Rejected', `expected a rejection carrying ${code}, got ${JSON.stringify(result)}`);
  const codes = result.diagnostics.map((entry) => entry.code);
  assert.ok(codes.includes(code), `expected ${code}, got ${codes.join(', ')}`);
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.severityType, 'Error');
    assert.equal(typeof diagnostic.message, 'string');
  }
  return result;
}

export function providerOf(suffix = 'scene') {
  return {
    manifest: digest(`manifest:${suffix}`),
    packageDigest: digest(`package:${suffix}`),
    offerId: `offer.${suffix}`,
    environment: digest(`environment:${suffix}`),
  };
}

export function operatorOf(id = 'operator.publish-scene') {
  return { id, version: '1.0.0', digest: digest(`operator:${id}`) };
}

export function attemptOf(options = {}) {
  return {
    runId: options.runId ?? 'run.c06',
    taskId: options.taskId ?? 'task.publish',
    attemptId: options.attemptId ?? 'attempt-a',
    planRevision: options.planRevision ?? 1,
  };
}

export function targetOf(resourceId, expectedRevision = null) {
  return { resourceId, expectedRevision };
}

export function grantOf(options) {
  const attempt = options.attempt;
  const grantId = options.grantId ?? `grant.${attempt.attemptId}`;
  const permissions = options.permissions ?? [writePermissionFor(options.resourceId)];
  return {
    grantId,
    runId: attempt.runId,
    taskId: attempt.taskId,
    provider: options.provider,
    subject: digest(`grant-subject:${grantId}`),
    permissions,
    expiresAt: options.expiresAt,
    issuerId: 'host.c06',
  };
}

export function textValue(text) {
  return {
    type: { id: 'c06.text', version: '1.0.0', digest: digest('type:c06.text') },
    storageType: 'Inline',
    value: text,
  };
}

export function requestFor(options) {
  const subject = {
    operator: options.operator ?? operatorOf(),
    provider: options.provider,
    inputs: options.inputs ?? { note: textValue(options.note ?? 'candidate') },
    target: options.target,
    reads: options.reads ?? [],
  };
  return { subject, request: computePublishRequestDigest(subject) };
}

export function intentOf(options) {
  return {
    operationId: options.operationId,
    attemptId: options.attemptId,
    target: options.target,
    request: options.request,
    provider: options.provider,
  };
}

export function artifactOf(seed) {
  return {
    content: digest(`artifact:${seed}`),
    bytes: seed.length,
    dependencies: [],
  };
}

export function createFixture(options = {}) {
  const container = makeContainer(options.label ?? 'c06');
  const rootDir = join(container, 'workspaces');
  const stateDir = join(container, 'authority');
  const sourceRoot = join(container, 'sources');
  const startIso = options.startIso ?? T0;
  mkdirSync(sourceRoot, { recursive: true });
  const clock = createClock(startIso);
  const isolation = createIsolationAuthority({ rootDir, clock: () => clock.now() });
  const authority = createResourceAuthority({
    stateDir,
    clock: () => clock.now(),
    verifySeal: (seal) => isolation.verifySeal(seal),
    lockTimeoutMs: options.lockTimeoutMs ?? 2000,
    lockStaleMs: options.lockStaleMs ?? 5000,
    leaseTtlMs: options.leaseTtlMs ?? 5 * MINUTE,
  });
  const deadlineIso = options.deadlineIso ?? at(startIso, 60 * MINUTE);
  const coordination = createCoordination({
    authority,
    clock: () => clock.now(),
    deadlineFor: options.deadlineFor ?? (() => deadlineIso),
  });
  return {
    container,
    rootDir,
    stateDir,
    sourceRoot,
    clock,
    isolation,
    authority,
    coordination,
    deadlineIso,
    dispose() {
      removeContainer(container);
    },
  };
}

export function makeSources(fixture, key, entries) {
  const root = join(fixture.sourceRoot, key);
  writeTree(root, entries);
  return Object.keys(entries).map((relativePath) => ({
    relativePath,
    sourcePath: join(root, ...relativePath.split('/')),
  }));
}

export function createWorkspace(fixture, options) {
  const created = fixture.isolation.createWorkspace({
    attemptId: options.attemptId,
    allowedWritePaths: options.allowedWritePaths,
    baseline: options.baseline ?? [],
  });
  return assertOk(created);
}

export function writeCandidate(fixture, workspace, files) {
  for (const [relativePath, text] of Object.entries(files)) {
    assertOk(fixture.isolation.writeFile(workspace, relativePath, text));
  }
}

export function sealWorkspace(fixture, workspace) {
  return assertOk(fixture.isolation.sealCandidate(workspace));
}

export function mountCandidate(fixture, options) {
  const workspace = createWorkspace(fixture, options);
  if (options.files !== undefined) writeCandidate(fixture, workspace, options.files);
  return { workspace, seal: sealWorkspace(fixture, workspace) };
}

// Drive the happy path up to a committed revision and hand back every record a
// test may need to assert on.
export async function publishOnce(fixture, options) {
  const attempt = options.attempt;
  const provider = options.provider;
  const target = options.target;
  const grant = options.grant ?? grantOf({
    attempt,
    provider,
    resourceId: target.resourceId,
    expiresAt: options.grantExpiresAt ?? at(fixture.clock.iso(), 10 * MINUTE),
  });
  const lease = assertOk(await fixture.coordination.acquire(attempt, target, grant));
  const candidate = options.candidate;
  const { subject, request } = requestFor({
    provider,
    target,
    reads: options.reads ?? [],
    note: options.note ?? attempt.attemptId,
    operator: options.operator,
  });
  const intent = intentOf({
    operationId: options.operationId ?? `op.${attempt.attemptId}`,
    attemptId: attempt.attemptId,
    target,
    request,
    provider,
  });
  assertOk(await fixture.coordination.prepare(attempt, lease, intent, {
    seal: candidate.seal,
    requestSubject: subject,
  }));
  if (options.dispatch !== false) assertOk(await fixture.coordination.markDispatched(intent));
  const proof = assertOk(await fixture.coordination.commit({
    attempt,
    lease,
    intent,
    grant,
    candidate: options.withCandidate === false ? undefined : candidate.seal,
  }));
  return { attempt, provider, target, grant, lease, intent, subject, proof, candidate };
}
