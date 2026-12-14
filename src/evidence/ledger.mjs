// Evidence ledger: the read-only Evidence interface of host-v1 plus the write
// transactions that produce its records.
//
// Four identities are kept apart on purpose:
//   * taskId          a node of the run with one fixed meaning
//   * attemptId       one dispatch (or one reuse decision)
//   * content digest  the bytes, independent of who produced them
//   * Decision        the acceptance verdict, bound to its own subject digest
//
// Two attempts that produce the same bytes share one content object and keep two
// receipts and two origin entries. Binary integrity and domain quality are never
// derived from each other: integrity is re-hashed from the store, quality comes
// only from an independently persisted Decision.

import { canonicalDigest } from '../core/canonical.mjs';
import {
  computeComputeKey,
  computeDecisionSubject,
  isSafeUInt,
  isValidDigest,
  isValidId,
} from '../core/validators.mjs';
import { validateAttempt, validateDecision, validateReview } from './record_validation.mjs';
import { evidenceFailure } from './errors.mjs';

const PUBLISH_STATE_NONE = 'None';
const PUBLISH_STATE_APPLIED = 'Applied';

function byString(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function artifactsOf(outcome) {
  if (!outcome) return [];
  const collected = new Map();
  for (const artifact of outcome.artifacts ?? []) collected.set(artifact.content, artifact);
  for (const value of Object.values(outcome.outputs ?? {})) {
    if (value !== null && typeof value === 'object' && value.storageType === 'Artifact') {
      collected.set(value.artifact.content, value.artifact);
    }
  }
  return [...collected.values()].sort((left, right) => byString(left.content, right.content));
}

function isReceiptRecord(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    value.attempt !== undefined &&
    value.resolutionType !== undefined &&
    value.digest !== undefined
  );
}

function forged(message, details = {}) {
  return evidenceFailure('ForgedPublishState', 'evidence.forged-publish-state', message, details);
}

function normalizeLineageSubject(subject) {
  if (typeof subject === 'string') {
    if (!isValidDigest(subject)) {
      throw evidenceFailure(
        'RevisionNotFound',
        'evidence.revision-not-found',
        'A lineage subject string must be a content digest',
      );
    }
    return { content: subject };
  }
  if (subject === null || typeof subject !== 'object') {
    throw evidenceFailure(
      'RevisionNotFound',
      'evidence.revision-not-found',
      'A lineage subject must be a content digest, an ArtifactRef or an attempt',
    );
  }
  if (subject.attemptId !== undefined) {
    validateAttempt(subject, 'attempt');
    return { attempt: subject };
  }
  if (subject.content !== undefined) {
    if (!isValidDigest(subject.content)) {
      throw evidenceFailure('RevisionNotFound', 'evidence.revision-not-found', 'The subject content must be a digest');
    }
    return { content: subject.content };
  }
  throw evidenceFailure(
    'RevisionNotFound',
    'evidence.revision-not-found',
    'A lineage subject must carry either content or an attempt identity',
  );
}

export function createLedger({ contentStore, journalStore }) {
  if (!contentStore || !journalStore) {
    throw new TypeError('createLedger needs a content store and a journal store');
  }

  // ---------------------------------------------------------------- Evidence

  async function read(runId, afterSeq) {
    if (!isValidId(runId)) {
      throw evidenceFailure('InvalidRunId', 'evidence.run-id', `${JSON.stringify(runId)} is not a valid run identifier`);
    }
    if (!isSafeUInt(afterSeq)) {
      throw evidenceFailure('InvalidSeq', 'evidence.seq', 'afterSeq must be a non-negative safe integer');
    }
    return journalStore.readEvents(runId, afterSeq);
  }

  async function readEventChain(runId, afterSeq = 0) {
    const events = await journalStore.readEvents(runId, afterSeq);
    return events.map((event) => ({ ...event, digest: canonicalDigest(event) }));
  }

  async function fetch(payload) {
    if (!isValidDigest(payload)) {
      throw evidenceFailure('InvalidPayload', 'evidence.payload', `${JSON.stringify(payload)} is not a digest`);
    }
    return journalStore.readPayload(payload);
  }

  async function origins(content) {
    if (!isValidDigest(content)) {
      throw evidenceFailure('InvalidPayload', 'evidence.payload', `${JSON.stringify(content)} is not a digest`);
    }
    return journalStore.origins(content);
  }

  async function receipt(attempt) {
    const record = await journalStore.readReceipt(attempt);
    await verifyReceiptIntegrity(record);
    return record;
  }

  // ---------------------------------------------------------------- integrity

  async function verifyReceiptIntegrity(record) {
    const computeKey = computeComputeKey({
      operator: record.operator,
      provider: record.provider,
      inputs: record.inputs,
    });
    if (computeKey !== record.digest) {
      throw evidenceFailure(
        'ReceiptDigestMismatch',
        'receipt.digest-mismatch',
        `The receipt for ${record.attempt.attemptId} declares ${record.digest} but its operator, provider and inputs hash to ${computeKey}`,
        { attemptId: record.attempt.attemptId },
      );
    }
    if (record.resolutionType === 'Reused' && record.reusedFrom === undefined) {
      throw evidenceFailure(
        'ReceiptReuseUnbound',
        'receipt.reuse-unbound',
        `The reused receipt for ${record.attempt.attemptId} does not name the attempt it reused`,
        { attemptId: record.attempt.attemptId },
      );
    }
    if (record.dispositionType === 'Accepted' && record.result === undefined) {
      throw evidenceFailure(
        'ReceiptIncomplete',
        'receipt.incomplete',
        `The accepted receipt for ${record.attempt.attemptId} has no plugin terminal answer`,
        { attemptId: record.attempt.attemptId },
      );
    }
    for (const artifact of [...artifactsOf(record.result), ...artifactsOf(record.reconciliation)]) {
      await contentStore.verifyClosure(artifact);
    }
    // Inputs are evidence too: a receipt is only trustworthy while the revisions
    // it consumed are still intact in the store.
    for (const value of Object.values(record.inputs)) {
      if (value.storageType === 'Artifact') await contentStore.verifyClosure(value.artifact);
    }
    return verifyPublishState(record);
  }

  // A claim of Applied is only valid when the persisted intent and commit proof
  // agree with it. Nothing else in the journal can manufacture publish state.
  async function verifyPublishState(recordOrAttempt, options = {}) {
    const record = isReceiptRecord(recordOrAttempt)
      ? recordOrAttempt
      : await journalStore.readReceipt(recordOrAttempt);
    const claims = [];
    if (record.result?.statusType === 'Applied') claims.push(record.result);
    if (record.reconciliation?.statusType === 'Applied') claims.push(record.reconciliation);
    if (claims.length === 0) return { publishedType: PUBLISH_STATE_NONE };

    const operationId = record.operationId ?? claims[0].proof?.operationId;
    if (!isValidId(operationId)) {
      throw forged(
        `The attempt ${record.attempt.attemptId} claims Applied without an operation identifier`,
        { attemptId: record.attempt.attemptId },
      );
    }
    let intent;
    try {
      intent = await journalStore.readIntent(record.attempt.runId, operationId);
    } catch (error) {
      throw forged(
        `The attempt ${record.attempt.attemptId} claims Applied for ${operationId} but no intent is persisted`,
        { operationId, cause: error.code },
      );
    }
    let proof;
    try {
      proof = await journalStore.readCommitProof(record.attempt.runId, operationId);
    } catch (error) {
      throw forged(
        `The attempt ${record.attempt.attemptId} claims Applied for ${operationId} but no commit proof is persisted`,
        { operationId, cause: error.code },
      );
    }
    if (intent.operationId !== operationId || proof.operationId !== operationId) {
      throw forged(`The persisted intent or proof is filed under a different operationId than ${operationId}`, {
        operationId,
      });
    }
    if (proof.request !== intent.request) {
      throw forged(
        `The commit proof for ${operationId} does not describe the request recorded in its intent`,
        { operationId },
      );
    }
    if (intent.attemptId !== record.attempt.attemptId) {
      throw forged(
        `The intent for ${operationId} belongs to attempt ${intent.attemptId}, not ${record.attempt.attemptId}`,
        { operationId },
      );
    }
    if (options.verifyTarget !== false && intent.target === undefined) {
      throw forged(`The intent for ${operationId} carries no target`, { operationId });
    }
    try {
      await contentStore.verifyClosure(proof.evidence);
    } catch (error) {
      throw forged(
        `The commit proof evidence for ${operationId} is not a verifiable artifact: ${error.message}`,
        { operationId, cause: error.code },
      );
    }
    for (const claim of claims) {
      if (claim.proof === undefined || canonicalDigest(claim.proof) !== canonicalDigest(proof)) {
        throw forged(
          `The Applied answer for ${operationId} does not match the persisted commit proof`,
          { operationId },
        );
      }
    }
    return { publishedType: PUBLISH_STATE_APPLIED, operationId, intent, proof };
  }

  // ---------------------------------------------------------------- lineage

  async function traceLineage(subject) {
    const root = normalizeLineageSubject(subject);
    const contents = new Map();
    const attempts = new Map();
    const producers = new Map();
    const contentQueue = [];
    const attemptQueue = [];
    if (root.content !== undefined) contentQueue.push(root.content);
    if (root.attempt !== undefined) attemptQueue.push(root.attempt);

    let guard = 0;
    while (contentQueue.length > 0 || attemptQueue.length > 0) {
      guard += 1;
      if (guard > 1000000) {
        throw evidenceFailure(
          'LineageIncomplete',
          'evidence.lineage-incomplete',
          'The lineage walk did not terminate; the evidence graph is cyclic',
        );
      }
      while (contentQueue.length > 0) {
        const content = contentQueue.shift();
        if (contents.has(content)) continue;
        const stored = await contentStore.recordOf(content);
        if (stored === null) {
          throw evidenceFailure(
            'RevisionNotFound',
            'evidence.revision-not-found',
            `No artifact is registered for ${content}`,
            { content },
          );
        }
        // Re-read the bytes so a lineage can never be built from a corrupted
        // object, even when the record file still looks right.
        await contentStore.readArtifact(
          { content: stored.content, bytes: stored.bytes, dependencies: stored.dependencies },
          { verify: true },
        );
        contents.set(content, {
          content: stored.content,
          bytes: stored.bytes,
          dependencies: [...stored.dependencies],
        });
        for (const dependency of stored.dependencies) contentQueue.push(dependency);
        const sources = await journalStore.origins(content);
        producers.set(content, sources);
        for (const attempt of sources) attemptQueue.push(attempt);
      }
      while (attemptQueue.length > 0) {
        const candidate = attemptQueue.shift();
        const key = `${candidate.runId}/${candidate.taskId}/${candidate.attemptId}`;
        if (attempts.has(key)) continue;
        const record = await journalStore.readReceipt(candidate);
        const publish = await verifyReceiptIntegrity(record);
        const inputs = [];
        for (const [port, value] of Object.entries(record.inputs).sort((left, right) => byString(left[0], right[0]))) {
          if (value.storageType !== 'Artifact') continue;
          inputs.push({
            port,
            content: value.artifact.content,
            bytes: value.artifact.bytes,
            dependencies: [...value.artifact.dependencies],
          });
          contentQueue.push(value.artifact.content);
        }
        const produced = [...artifactsOf(record.result), ...artifactsOf(record.reconciliation)].map(
          (artifact) => artifact.content,
        );
        for (const content of produced) contentQueue.push(content);
        attempts.set(key, {
          attempt: record.attempt,
          resolutionType: record.resolutionType,
          dispositionType: record.dispositionType,
          operator: record.operator,
          provider: record.provider,
          computeKey: record.digest,
          operationId: record.operationId ?? record.result?.proof?.operationId,
          publishedType: publish.publishedType,
          inputs,
          producedContents: [...new Set(produced)].sort(byString),
        });
      }
    }

    const contentList = [...contents.values()].sort((left, right) => byString(left.content, right.content));
    const attemptList = [...attempts.values()].sort((left, right) =>
      byString(
        `${left.attempt.runId}/${left.attempt.taskId}/${left.attempt.attemptId}`,
        `${right.attempt.runId}/${right.attempt.taskId}/${right.attempt.attemptId}`,
      ),
    );
    const inputs = contentList.filter((entry) => (producers.get(entry.content) ?? []).length === 0);
    const providerIndex = new Map();
    const conditionIndex = new Map();
    for (const entry of attemptList) {
      providerIndex.set(canonicalDigest(entry.provider), entry.provider);
      conditionIndex.set(entry.computeKey, {
        digest: entry.computeKey,
        operator: entry.operator,
        provider: entry.provider,
      });
    }
    const conditions = [...conditionIndex.values()]
      .map((condition) => ({ ...condition }))
      .sort((left, right) => byString(left.digest, right.digest));
    const totalBytes = contentList.reduce((sum, entry) => sum + entry.bytes, 0);
    return {
      rootType: root.attempt !== undefined ? 'Attempt' : 'Content',
      root: root.attempt !== undefined ? { attempt: root.attempt } : { content: root.content },
      runIds: [...new Set(attemptList.map((entry) => entry.attempt.runId))].sort(byString),
      contents: contentList,
      attempts: attemptList,
      inputs,
      providers: [...providerIndex.values()].sort((left, right) => byString(canonicalDigest(left), canonicalDigest(right))),
      conditions,
      integrity: {
        binaryIntegrityType: 'Verified',
        verifiedContents: contentList.length,
        totalBytes,
      },
    };
  }

  // ---------------------------------------------------------------- decisions

  async function currentDecisions(runId) {
    const all = await journalStore.listDecisions(runId);
    const replaced = new Set(
      all.filter((decision) => decision.replaces !== undefined).map((decision) => decision.replaces),
    );
    const remaining = all.filter((decision) => !replaced.has(decision.decisionId));
    const groups = new Map();
    for (const decision of remaining) {
      const key = `${decision.taskId}/${decision.gateId}`;
      const group = groups.get(key) ?? [];
      group.push(decision);
      groups.set(key, group);
    }
    const current = [];
    for (const [, group] of [...groups.entries()].sort((left, right) => byString(left[0], right[0]))) {
      if (group.length > 1) {
        throw evidenceFailure(
          'DecisionAmbiguous',
          'decision.ambiguous',
          `The gate ${group[0].gateId} of task ${group[0].taskId} has ${group.length} current decisions; the chain is not linear`,
          { runId, taskId: group[0].taskId, gateId: group[0].gateId },
        );
      }
      current.push(group[0]);
    }
    return current.sort((left, right) =>
      byString(`${left.taskId}/${left.gateId}`, `${right.taskId}/${right.gateId}`),
    );
  }

  async function currentDecision(runId, taskId, gateId) {
    const scoped = (await currentDecisions(runId)).filter(
      (decision) => decision.taskId === taskId && decision.gateId === gateId,
    );
    return scoped[0] ?? null;
  }

  async function findStaleReview(runId, decision) {
    const reviews = await journalStore.listReviews(runId);
    return (
      reviews.find(
        (review) =>
          review.taskId === decision.taskId &&
          review.gateId === decision.gateId &&
          review.subject === decision.subject,
      ) ?? null
    );
  }

  function expectedSubjectFor(decision, subjects, evidence) {
    return computeDecisionSubject({
      runId: decision.runId,
      taskId: decision.taskId,
      gateId: decision.gateId,
      policy: decision.policy,
      subjects,
      evidence,
    });
  }

  async function verifyDecision(decision, options = {}) {
    validateDecision(decision, 'decision');
    if (options.runId !== undefined && decision.runId !== options.runId) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        `The decision belongs to run ${decision.runId}, not ${options.runId}`,
        { decisionId: decision.decisionId },
      );
    }
    if (options.taskId !== undefined && decision.taskId !== options.taskId) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        `The decision for task ${decision.taskId} cannot accept task ${options.taskId}; a decision is only valid inside its own task`,
        { decisionId: decision.decisionId },
      );
    }
    if (options.gateId !== undefined && decision.gateId !== options.gateId) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        `The decision for gate ${decision.gateId} cannot accept gate ${options.gateId}`,
        { decisionId: decision.decisionId },
      );
    }

    const review = options.review ?? (await journalStore.latestReview(decision.runId, decision.taskId, decision.gateId));
    if (review !== null) {
      validateReview(review, 'review');
      const reviewSubject = expectedSubjectFor(review, review.subjects, review.evidence);
      if (reviewSubject !== review.subject) {
        throw evidenceFailure(
          'DecisionSubjectMismatch',
          'evidence.decision-subject-mismatch',
          'The persisted review subject does not describe its own subjects and evidence',
          { reviewSubject: review.subject },
        );
      }
    }

    const subjects = options.subjects ?? review?.subjects;
    if (!Array.isArray(subjects) || subjects.length === 0) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        'The decision subject cannot be recomputed: no reviewed subjects were supplied or persisted',
        { decisionId: decision.decisionId },
      );
    }
    const evidence = options.evidence ?? review?.evidence ?? decision.evidence;
    const expected = expectedSubjectFor(decision, subjects, evidence);
    if (decision.subject !== expected) {
      const stale = await findStaleReview(decision.runId, decision);
      if (stale !== null) {
        throw evidenceFailure(
          'StaleRevisionDecision',
          'evidence.stale-revision-decision',
          `The decision ${decision.decisionId} was made against an older review and cannot accept the current revision`,
          { decisionId: decision.decisionId, expected, actual: decision.subject },
        );
      }
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        `The decision ${decision.decisionId} subject ${decision.subject} does not match the recomputed ${expected}`,
        { decisionId: decision.decisionId },
      );
    }
    if (review !== null && review.subject !== decision.subject) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        'The decision does not carry the subject of the review it answers',
        { decisionId: decision.decisionId },
      );
    }
    if (options.actorId !== undefined && decision.reviewerId === options.actorId) {
      throw evidenceFailure(
        'DecisionReviewerNotIndependent',
        'evidence.decision-reviewer',
        `The reviewer ${decision.reviewerId} cannot accept work that the same actor executed`,
        { decisionId: decision.decisionId },
      );
    }
    if (options.requireCurrent !== false) {
      const current = await currentDecision(decision.runId, decision.taskId, decision.gateId);
      if (current === null || current.decisionId !== decision.decisionId) {
        throw evidenceFailure(
          'StaleRevisionDecision',
          'evidence.stale-revision-decision',
          `The decision ${decision.decisionId} has been replaced and is no longer current`,
          { decisionId: decision.decisionId },
        );
      }
    }
    if (options.requirePersisted !== false) {
      const persisted = await journalStore.readDecision(decision.runId, decision.decisionId);
      if (canonicalDigest(persisted) !== canonicalDigest(decision)) {
        throw evidenceFailure(
          'DecisionSubjectMismatch',
          'evidence.decision-subject-mismatch',
          `The supplied decision ${decision.decisionId} differs from the persisted record`,
          { decisionId: decision.decisionId },
        );
      }
    }
    return { decision, review, expected };
  }

  // Verify that a decision exists for exactly this revision. Borrowing a decision
  // from an older revision, or from another task, is refused with a distinct code.
  async function verifyDecisionForRevision(request) {
    const { runId, taskId, gateId, subjects, evidence, policy } = request;
    if (!isValidId(runId) || !isValidId(taskId) || !isValidId(gateId) || !isValidDigest(policy)) {
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        'verifyDecisionForRevision needs a runId, taskId, gateId and policy digest',
      );
    }
    const expected = computeDecisionSubject({ runId, taskId, gateId, policy, subjects, evidence });
    const current = await currentDecision(runId, taskId, gateId);
    if (current === null) {
      throw evidenceFailure(
        'DecisionNotFound',
        'decision.not-found',
        `The gate ${gateId} of task ${taskId} has no decision`,
        { runId, taskId, gateId },
      );
    }
    if (current.subject !== expected || current.policy !== policy) {
      const stale = await findStaleReview(runId, current);
      if (stale !== null) {
        throw evidenceFailure(
          'StaleRevisionDecision',
          'evidence.stale-revision-decision',
          `The current decision ${current.decisionId} was accepted for an older revision and cannot accept the current one`,
          { decisionId: current.decisionId, expected, actual: current.subject },
        );
      }
      throw evidenceFailure(
        'DecisionSubjectMismatch',
        'evidence.decision-subject-mismatch',
        `The current decision ${current.decisionId} does not accept the requested subjects`,
        { decisionId: current.decisionId, expected, actual: current.subject },
      );
    }
    await verifyDecision(current, { runId, taskId, gateId, subjects, evidence });
    return { decision: current, subject: expected };
  }

  async function recordReview(review, options = {}) {
    validateReview(review, 'review');
    return journalStore.recordReview(review, options);
  }

  async function recordDecision(decision, options = {}) {
    validateDecision(decision, 'decision');
    const current = await currentDecision(decision.runId, decision.taskId, decision.gateId);
    if (current === null) {
      if (decision.replaces !== undefined) {
        throw evidenceFailure(
          'DecisionReplacementInvalid',
          'decision.replacement',
          `The first decision of gate ${decision.gateId} must not carry replaces`,
          { decisionId: decision.decisionId },
        );
      }
    } else if (decision.replaces !== current.decisionId) {
      throw evidenceFailure(
        'DecisionReplacementInvalid',
        'decision.replacement',
        `The decision ${decision.decisionId} must replace the current decision ${current.decisionId}`,
        { decisionId: decision.decisionId, current: current.decisionId },
      );
    }
    return journalStore.recordDecision(decision, options);
  }

  // ---------------------------------------------------------------- acceptance

  // Binary integrity and domain quality are reported side by side. Neither one
  // is derived from the other, and a missing decision never becomes an approval.
  async function describeAcceptance({ runId, taskId, gateId, content, attempt } = {}) {
    const references = [];
    if (content !== undefined) {
      const record = await contentStore.recordOf(content);
      if (record === null) {
        throw evidenceFailure('RevisionNotFound', 'evidence.revision-not-found', `No artifact is registered for ${content}`);
      }
      references.push({ content: record.content, bytes: record.bytes, dependencies: record.dependencies });
    }
    if (attempt !== undefined) {
      const record = await journalStore.readReceipt(attempt);
      references.push(...artifactsOf(record.result), ...artifactsOf(record.reconciliation));
    }
    let binaryIntegrityType = 'Unverified';
    let integrity = { artifacts: 0, totalBytes: 0 };
    try {
      let artifacts = 0;
      let totalBytes = 0;
      for (const reference of references) {
        const summary = await contentStore.verifyClosure(reference);
        artifacts += summary.artifacts;
        totalBytes += summary.totalBytes;
      }
      if (references.length > 0) binaryIntegrityType = 'Verified';
      integrity = { artifacts, totalBytes };
    } catch (error) {
      binaryIntegrityType = 'Failed';
      integrity = { artifacts: 0, totalBytes: 0, code: error.code, reason: error.message };
    }

    let domainQualityVerdictType = 'Unreviewed';
    let decision = null;
    if (taskId !== undefined && gateId !== undefined) {
      const current = await currentDecision(runId, taskId, gateId);
      if (current !== null) {
        await verifyDecision(current, { runId, taskId, gateId, requireCurrent: true });
        decision = current;
        domainQualityVerdictType = current.verdictType;
      }
    }
    return {
      binaryIntegrityType,
      domainQualityVerdictType,
      separationType: 'Independent',
      integrity,
      decision,
    };
  }

  return Object.freeze({
    // Evidence interface
    read,
    fetch,
    receipt,
    origins,
    // chains and lineage
    readEventChain,
    traceLineage,
    // decisions
    verifyDecision,
    verifyDecisionForRevision,
    recordReview,
    recordDecision,
    currentDecision,
    currentDecisions,
    // publish state
    verifyPublishState,
    // acceptance
    describeAcceptance,
    // write transactions
    openRun: (runId) => journalStore.openRun(runId),
    appendEvent: (input) => journalStore.appendEvent(input),
    recordReceipt: (attempt, record, options) => journalStore.recordReceipt(attempt, record, options),
    recordReconciliation: (attempt, record, options) =>
      journalStore.recordReconciliation(attempt, record, options),
    recordIntent: (intent, options) => journalStore.recordIntent(intent, options),
    recordCommitProof: (proof, options) => journalStore.recordCommitProof(proof, options),
    // raw access for the evidence bundle and host assembly
    contentStore,
    journalStore,
  });
}
