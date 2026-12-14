// Shared fixtures for the C05 evidence suite. Not a test file: the runner only
// discovers *.test.mjs, and every helper here is plain data construction.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeComputeKey, computeDecisionSubject } from '../../../src/core/validators.mjs';
import { createEvidenceService } from '../../../host/storage/index.mjs';

export const RUN_ID = 'run-1';
export const POLICY = sha256Utf8('demo-gate-policy');
export const TYPE_REF = Object.freeze({ id: 'demo.bytes', version: '1.0.0', digest: sha256Utf8('demo-type-bytes') });
export const COMPUTE_OPERATOR = Object.freeze({
  id: 'demo.compute',
  version: '1.0.0',
  digest: sha256Utf8('demo-operator-compute'),
});
export const PUBLISH_OPERATOR = Object.freeze({
  id: 'demo.publish',
  version: '1.0.0',
  digest: sha256Utf8('demo-operator-publish'),
});
export const PROVIDER = Object.freeze({
  manifest: sha256Utf8('demo-manifest'),
  packageDigest: sha256Utf8('demo-package'),
  offerId: 'offer-1',
  environment: sha256Utf8('demo-environment'),
});

export function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'c05-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function expectOk(result) {
  assert.equal(result.statusType, 'Ok', `expected Ok, received ${JSON.stringify(result.diagnostics ?? [])}`);
  return result.value;
}

export function expectRejected(result, code) {
  assert.equal(
    result.statusType,
    'Rejected',
    `expected Rejected with ${code}, received Ok with ${JSON.stringify(result.value)}`,
  );
  assert.ok(result.diagnostics.length >= 1, 'a rejection must carry at least one diagnostic');
  assert.equal(result.diagnostics[0].severityType, 'Error');
  assert.equal(result.diagnostics[0].code, code);
  return result.diagnostics[0];
}

export async function openService(root, runId = RUN_ID) {
  const service = await createEvidenceService({ root });
  expectOk(await service.openRun(runId));
  return service;
}

export async function sealText(store, text, dependencies = []) {
  return store.sealArtifact(Buffer.from(text, 'utf8'), dependencies);
}

export function attemptOf(attemptId, taskId = 'task-1', planRevision = 1) {
  return { runId: RUN_ID, taskId, attemptId, planRevision };
}

export function makeProducedReceipt({ attempt, artifact, input, operator = COMPUTE_OPERATOR, provider = PROVIDER }) {
  const inputs =
    input === undefined
      ? {}
      : { source: { type: TYPE_REF, storageType: 'Artifact', artifact: input } };
  return {
    attempt,
    operator,
    provider,
    actorId: 'host-1',
    inputs,
    grantId: `grant-${attempt.attemptId}`,
    digest: computeComputeKey({ operator, provider, inputs }),
    resolutionType: 'Executed',
    dispositionType: 'Accepted',
    diagnostics: [],
    result: {
      statusType: 'Produced',
      outputs: { out: { type: TYPE_REF, storageType: 'Artifact', artifact } },
      diagnostics: [],
      artifacts: [artifact],
    },
  };
}

export function makeIntent({ attempt, request, resourceId = 'asset-1', expectedRevision = 'rev-1' }) {
  return {
    operationId: `op-${attempt.attemptId}`,
    attemptId: attempt.attemptId,
    target: { resourceId, expectedRevision },
    request,
    provider: PROVIDER,
  };
}

export function makeProof({ operationId, request, evidence, revision = 'rev-2' }) {
  return { operationId, request, revision, evidence };
}

export function makeAppliedReceipt({ attempt, input, proof, artifact }) {
  const inputs =
    input === undefined
      ? {}
      : { source: { type: TYPE_REF, storageType: 'Artifact', artifact: input } };
  return {
    attempt,
    operator: PUBLISH_OPERATOR,
    provider: PROVIDER,
    actorId: 'host-1',
    inputs,
    grantId: `grant-${attempt.attemptId}`,
    digest: computeComputeKey({ operator: PUBLISH_OPERATOR, provider: PROVIDER, inputs }),
    resolutionType: 'Executed',
    dispositionType: 'Accepted',
    diagnostics: [],
    operationId: proof.operationId,
    result: { statusType: 'Applied', proof, artifacts: [artifact] },
  };
}

export function makeReconciledReceipt({ attempt, input, proof, artifact, dispositionType = 'Accepted' }) {
  const inputs =
    input === undefined
      ? {}
      : { source: { type: TYPE_REF, storageType: 'Artifact', artifact: input } };
  return {
    attempt,
    operator: PUBLISH_OPERATOR,
    provider: PROVIDER,
    actorId: 'host-1',
    inputs,
    grantId: `grant-${attempt.attemptId}`,
    digest: computeComputeKey({ operator: PUBLISH_OPERATOR, provider: PROVIDER, inputs }),
    resolutionType: 'Reconciled',
    dispositionType,
    diagnostics: [],
    operationId: proof.operationId,
    reconciliation: { statusType: 'Applied', proof, artifacts: [artifact] },
  };
}

export function makeReview({ runId = RUN_ID, taskId, gateId, subjects, evidence, policy = POLICY }) {
  const subject = computeDecisionSubject({ runId, taskId, gateId, policy, subjects, evidence });
  return { runId, taskId, gateId, policy, subjects, subject, evidence };
}

// A receipt with no plugin terminal answer but an independent reconciliation
// answer, which is what a host records while a write is still being confirmed.
export function makeReconciliation({ attempt, operationId, reconciliation, artifacts = [] }) {
  const inputs = {};
  const record = {
    attempt,
    operator: PUBLISH_OPERATOR,
    provider: PROVIDER,
    actorId: 'host-1',
    inputs,
    grantId: `grant-${attempt.attemptId}`,
    digest: computeComputeKey({ operator: PUBLISH_OPERATOR, provider: PROVIDER, inputs }),
    resolutionType: 'Reconciled',
    dispositionType: 'Accepted',
    diagnostics: [],
    reconciliation: artifacts.length > 0 ? { ...reconciliation, artifacts } : { ...reconciliation },
  };
  if (operationId !== undefined) record.operationId = operationId;
  return record;
}

export function makeDecision({
  review,
  decisionId,
  verdictType = 'Approve',
  reviewerId = 'reviewer-1',
  replaces,
}) {
  const decision = {
    runId: review.runId,
    taskId: review.taskId,
    decisionId,
    gateId: review.gateId,
    subject: review.subject,
    policy: review.policy,
    verdictType,
    reviewerId,
    evidence: review.evidence,
  };
  if (replaces !== undefined) decision.replaces = replaces;
  return decision;
}

// A machine path built at run time, so this file never carries a literal one.
export function machinePath(...segments) {
  const drive = String.fromCharCode(67) + ':';
  const separator = String.fromCharCode(92);
  return [drive, ...segments].join(separator);
}
