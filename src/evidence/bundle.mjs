// Public evidence bundle export.
//
// The bundle is built from logical identities, digests and verifiable
// references only. It never contains a filesystem path, a credential field or a
// workspace body unless the caller explicitly asks for bodies and passes the
// consent flag; even then every string is scanned and redacted. A redaction is
// reported in `redactions`, and strict mode refuses to export instead of
// shipping a sanitized surprise.

import { isValidDigest, isValidId } from '../core/validators.mjs';
import { evidenceFailure } from './errors.mjs';

const REDACTED = '[redacted]';

// Windows drive paths, UNC shares and POSIX home directories. Written with
// character classes so this source file does not itself contain a machine path.
const MACHINE_PATH = /(?:[A-Za-z]:[\\/]|\\\\[^\s\\/]+\\[^\s\\/]+|\/(?:Users|home|root)\/[^\s/]+)/g;
const CREDENTIAL_KEY = /token|secret|password|passwd|credential|authorization|cookie|session[-_]?key|api[-_]?key|private[-_]?key/i;
const CREDENTIAL_TEXT = /(?:password|passwd|token|secret|api[-_]?key)\s*[:=]\s*\S+/gi;

function resolveSubject(runId, revisionOrAttempt) {
  if (typeof revisionOrAttempt === 'string') {
    if (!isValidDigest(revisionOrAttempt)) {
      throw evidenceFailure(
        'RevisionNotFound',
        'evidence.revision-not-found',
        'The revision argument must be a content digest',
      );
    }
    return revisionOrAttempt;
  }
  if (revisionOrAttempt !== null && typeof revisionOrAttempt === 'object') {
    if (revisionOrAttempt.attemptId !== undefined) {
      return { ...revisionOrAttempt, runId: revisionOrAttempt.runId ?? runId };
    }
    if (revisionOrAttempt.content !== undefined) return revisionOrAttempt.content;
  }
  throw evidenceFailure(
    'RevisionNotFound',
    'evidence.revision-not-found',
    'The revision argument must be a content digest, an ArtifactRef or an attempt',
  );
}

export function sanitizeValue(value, path = '$', redactions = []) {
  if (typeof value === 'string') {
    let text = value;
    const withoutPaths = text.replace(MACHINE_PATH, REDACTED);
    if (withoutPaths !== text) {
      redactions.push({ field: path, redactionType: 'MachinePath' });
      text = withoutPaths;
    }
    const withoutCredentials = text.replace(CREDENTIAL_TEXT, REDACTED);
    if (withoutCredentials !== text) {
      redactions.push({ field: path, redactionType: 'CredentialText' });
      text = withoutCredentials;
    }
    return text;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeValue(item, `${path}[${index}]`, redactions));
  }
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (CREDENTIAL_KEY.test(key)) {
        redactions.push({ field: `${path}.${key}`, redactionType: 'CredentialField' });
        continue;
      }
      result[key] = sanitizeValue(item, `${path}.${key}`, redactions);
    }
    return result;
  }
  return value;
}

export function findMachinePaths(value) {
  const found = [];
  const walk = (node, path) => {
    if (typeof node === 'string') {
      const matches = node.match(MACHINE_PATH);
      if (matches !== null) found.push({ field: path, matches: matches.length });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) walk(item, `${path}.${key}`);
    }
  };
  walk(value, '$');
  return found;
}

export function createBundleExporter({ ledger, contentStore }) {
  if (!ledger || !contentStore) {
    throw new TypeError('createBundleExporter needs the ledger and the content store');
  }

  return async function exportEvidenceBundle(runId, revisionOrAttempt, options = {}) {
    if (!isValidId(runId)) {
      throw evidenceFailure('InvalidRunId', 'evidence.run-id', `${JSON.stringify(runId)} is not a valid run identifier`);
    }
    const subject = resolveSubject(runId, revisionOrAttempt);
    const lineage = await ledger.traceLineage(subject);
    const events = await ledger.readEventChain(runId, 0);

    const taskIds = new Set(lineage.attempts.map((entry) => entry.attempt.taskId));
    const decisions = [];
    const rejectedDecisions = [];
    for (const decision of await ledger.currentDecisions(runId)) {
      if (!taskIds.has(decision.taskId)) continue;
      try {
        await ledger.verifyDecision(decision, {
          runId,
          taskId: decision.taskId,
          gateId: decision.gateId,
          requireCurrent: true,
        });
        decisions.push(decision);
      } catch (error) {
        if (typeof error.code !== 'string') throw error;
        rejectedDecisions.push({ decisionId: decision.decisionId, code: error.code });
      }
    }

    const references = new Map();
    for (const entry of [...lineage.contents, ...lineage.inputs]) {
      references.set(entry.content, {
        content: entry.content,
        bytes: entry.bytes,
        dependencies: [...entry.dependencies],
      });
    }

    // A bundle only claims a domain verdict when every current gate agrees.
    // One Reject dominates; MoreEvidence prevents an Approve from being claimed.
    let domainQualityVerdictType = 'Unreviewed';
    if (decisions.length > 0) {
      const verdicts = decisions.map((decision) => decision.verdictType);
      if (verdicts.includes('Reject')) domainQualityVerdictType = 'Reject';
      else if (verdicts.includes('MoreEvidence')) domainQualityVerdictType = 'MoreEvidence';
      else domainQualityVerdictType = 'Approve';
    }

    const bundle = {
      bundleType: 'EvidenceBundle',
      version: '1.0.0',
      runId,
      revision: lineage.root,
      runIds: lineage.runIds,
      attempts: lineage.attempts.map((entry) => ({
        attempt: entry.attempt,
        resolutionType: entry.resolutionType,
        dispositionType: entry.dispositionType,
        operator: entry.operator,
        provider: entry.provider,
        computeKey: entry.computeKey,
        publishedType: entry.publishedType,
        inputPorts: entry.inputs.map((input) => ({
          port: input.port,
          content: input.content,
          bytes: input.bytes,
        })),
        producedContents: entry.producedContents,
      })),
      contents: lineage.contents,
      inputs: lineage.inputs,
      providers: lineage.providers,
      conditions: lineage.conditions,
      integrity: lineage.integrity,
      review: {
        domainQualityVerdictType,
        gateVerdicts: decisions.map((decision) => ({
          taskId: decision.taskId,
          gateId: decision.gateId,
          verdictType: decision.verdictType,
          decisionId: decision.decisionId,
        })),
        decisions: decisions.map((decision) => ({
          decisionId: decision.decisionId,
          taskId: decision.taskId,
          gateId: decision.gateId,
          verdictType: decision.verdictType,
          reviewerId: decision.reviewerId,
          policy: decision.policy,
          subject: decision.subject,
          replaces: decision.replaces,
          evidence: decision.evidence,
        })),
        rejectedDecisions,
      },
      events: events.map((event) => {
        const record = {
          seq: event.seq,
          eventId: event.eventId,
          eventType: event.eventType,
          at: event.at,
          actorId: event.actorId,
          payload: event.payload,
          digest: event.digest,
        };
        if (event.taskId !== undefined) record.taskId = event.taskId;
        if (event.attemptId !== undefined) record.attemptId = event.attemptId;
        if (event.commandId !== undefined) record.commandId = event.commandId;
        if (event.previous !== undefined) record.previous = event.previous;
        return record;
      }),
      references: [...references.values()].sort((left, right) => (left.content < right.content ? -1 : 1)),
      generatedAt: options.at ?? new Date().toISOString(),
    };

    if (options.title !== undefined) bundle.title = options.title;
    if (options.notes !== undefined) bundle.notes = options.notes;
    if (options.metadata !== undefined) bundle.metadata = options.metadata;

    if (options.includeBodies === true) {
      if (options.allowWorkspaceBody !== true) {
        throw evidenceFailure(
          'BundleConsentRequired',
          'evidence.bundle-consent',
          'Exporting artifact bodies needs allowWorkspaceBody: true; the public bundle never carries workspace content by default',
        );
      }
      const bodies = [];
      for (const entry of lineage.contents) {
        const artifact = await contentStore.readArtifact(entry, { verify: true });
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(artifact.bytes);
        } catch {
          continue;
        }
        bodies.push({ content: entry.content, text });
      }
      bundle.bodies = bodies;
    }

    const redactions = [];
    const sanitized = sanitizeValue(bundle, '$', redactions);
    const leaked = findMachinePaths(sanitized);
    if (leaked.length > 0) {
      throw evidenceFailure(
        'EvidenceBundleLeak',
        'evidence.bundle-leak',
        `The bundle still contains ${leaked.length} machine path field(s) after redaction`,
        { fields: leaked },
      );
    }
    if (redactions.length > 0 && options.strictRedaction === true) {
      throw evidenceFailure(
        'EvidenceBundleLeak',
        'evidence.bundle-leak',
        `Strict redaction refused ${redactions.length} sensitive field(s)`,
        { redactions },
      );
    }
    sanitized.redactions = redactions;
    return sanitized;
  };
}
