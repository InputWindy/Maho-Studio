// Coordination core: resource identity, version conflict, write permission and
// commit intent.
//
// `createCoordination` returns the host-internal Coordination interface from
// host-v1.d.ts (acquire, renew, prepare, resolve, release) plus the write-path
// helpers the host needs (markDispatched, handleResponseLost, commit, inspect).
//
// The core is pure policy. It never touches a filesystem and never mints a
// revision: durability, the fence and the commit point belong to the authority
// port. What the core does own is the ordering the frozen rules require:
//
//   acquire  -> a read of the target's current revision, an exclusive lease and
//               a strictly increasing fence, bounded by the grant and the
//               attempt deadline;
//   prepare  -> one operationId per attempt, bound to the request digest, and
//               only after a sealed candidate exists;
//   dispatch -> "possibly delivered" is persisted before the request leaves the
//               process;
//   lost     -> Reconciling, never a replay and never a second lease;
//   resolve  -> Applied / NotApplied / Unknown exactly as RUN_SEMANTICS.md
//               section 3 defines them;
//   release  -> only after the target fact is terminally confirmed.

import { computePublishRequestDigest } from '../core/validators.mjs';
import {
  checkAttempt,
  checkGrant,
  checkIntent,
  checkLease,
  checkReconciliation,
  checkSeal,
  checkTarget,
} from './guards.mjs';
import { LOSS_REASON_TYPES } from './ports.mjs';
import { isExpired, nowIso, parseUtcMs, rejected } from './support.mjs';

const AUTHORITY_METHODS = Object.freeze([
  'acquireLease',
  'renewLease',
  'prepareIntent',
  'markDispatched',
  'recordResponseLost',
  'resolveIntent',
  'commitAtBoundary',
  'releaseLease',
  'describe',
]);

export function createCoordination(options = {}) {
  const authority = options.authority;
  if (authority === null || typeof authority !== 'object') {
    throw new TypeError('createCoordination requires an authority port');
  }
  for (const method of AUTHORITY_METHODS) {
    if (typeof authority[method] !== 'function') {
      throw new TypeError(`the authority port must implement ${method}`);
    }
  }
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const deadlineFor = typeof options.deadlineFor === 'function' ? options.deadlineFor : null;

  // Acquire eligibility. The target's current revision has to match, the grant
  // must be live and in scope, and the lease it produces may not outlive the
  // grant or the attempt.
  async function acquire(attempt, target, grant) {
    const attemptCheck = checkAttempt(attempt);
    if (attemptCheck.statusType === 'Rejected') return attemptCheck;
    const targetCheck = checkTarget(target);
    if (targetCheck.statusType === 'Rejected') return targetCheck;
    const grantCheck = checkGrant(grant);
    if (grantCheck.statusType === 'Rejected') return grantCheck;
    if (grant.runId !== attempt.runId || grant.taskId !== attempt.taskId) {
      return rejected('coordination.grant-scope', 'the grant was issued for another run or task');
    }
    const at = nowIso(clock());
    if (isExpired(grant.expiresAt, at)) {
      return rejected('coordination.grant-expired', `the grant ${grant.grantId} expired at ${grant.expiresAt}`);
    }
    let deadline = null;
    if (deadlineFor !== null) {
      const resolved = deadlineFor(attempt);
      if (typeof resolved === 'string') {
        if (parseUtcMs(resolved) === null) {
          return rejected('coordination.deadline', 'the attempt deadline must be a UTC millisecond timestamp');
        }
        if (isExpired(resolved, at)) {
          return rejected('coordination.attempt-expired', `the attempt deadline ${resolved} has already passed`);
        }
        deadline = resolved;
      }
    }
    return await authority.acquireLease({ attempt, target, grant, deadline });
  }

  // Renew may only extend the expiry of the same in-flight lease. It cannot
  // change the fence and cannot revive an expired, released or revoked one; the
  // authority decides those cases against its own record.
  async function renew(lease) {
    const leaseCheck = checkLease(lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    return await authority.renewLease({ lease });
  }

  // Prepare binds one globally unique operationId to one attempt and one
  // request digest, persists a Prepared intent and isolates the target. A
  // candidate that is not sealed never reaches this point.
  async function prepare(attempt, lease, intent, plan = {}) {
    const attemptCheck = checkAttempt(attempt);
    if (attemptCheck.statusType === 'Rejected') return attemptCheck;
    const leaseCheck = checkLease(lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const intentCheck = checkIntent(intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    if (intent.attemptId !== attempt.attemptId) {
      return rejected('coordination.intent-attempt', 'the intent belongs to another attempt');
    }
    if (lease.attemptId !== attempt.attemptId) {
      return rejected('coordination.lease-holder', 'the lease belongs to another attempt');
    }
    if (intent.target.resourceId !== lease.resourceId) {
      return rejected('coordination.intent-target', 'the intent target is not the leased resource');
    }
    const seal = plan.seal ?? plan.candidate;
    if (seal === undefined) {
      return rejected(
        'coordination.candidate-required',
        'a sealed candidate must exist before an intent may enter publish coordination',
      );
    }
    const sealCheck = checkSeal(seal);
    if (sealCheck.statusType === 'Rejected') return sealCheck;
    if (seal.attemptId !== attempt.attemptId) {
      return rejected('coordination.candidate-attempt', 'the sealed candidate belongs to another attempt');
    }
    if (plan.requestSubject !== undefined) {
      let computed;
      try {
        computed = computePublishRequestDigest(plan.requestSubject);
      } catch (error) {
        return rejected(
          'coordination.request-subject',
          `the request subject is not a publishable H({operator, provider, inputs, target, reads}): ${error.message}`,
        );
      }
      const subjectTarget = plan.requestSubject.target;
      if (subjectTarget === null
        || typeof subjectTarget !== 'object'
        || subjectTarget.resourceId !== intent.target.resourceId
        || subjectTarget.expectedRevision !== intent.target.expectedRevision) {
        return rejected('coordination.request-target', 'the request subject describes another target');
      }
      if (computed !== intent.request) {
        return rejected('coordination.request-digest', 'intent.request is not H({operator, provider, inputs, target, reads})');
      }
    }
    return await authority.prepareIntent({
      attempt,
      lease,
      intent,
      seal,
      requestSubject: plan.requestSubject,
    });
  }

  // Persist "possibly delivered" before the request is handed to a sender. A
  // process that dies after this call must reconcile, never replay.
  async function markDispatched(intent) {
    const intentCheck = checkIntent(intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    return await authority.markDispatched({ intent });
  }

  // The answer is gone. The target stays isolated, the fence and the lease are
  // frozen, and no second request may be sent for this operationId.
  async function handleResponseLost(intent, detail = {}) {
    const intentCheck = checkIntent(intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const reasonType = LOSS_REASON_TYPES.includes(detail.reasonType) ? detail.reasonType : 'Unknown';
    return await authority.recordResponseLost({ intent, reasonType });
  }

  // Reconcile the original operation. Applied commits the recorded fact (and
  // distinguishes an intact output from an integrity failure), NotApplied closes
  // the operationId permanently, and Unknown keeps the isolation in place.
  async function resolve(intent, reconciliation) {
    const intentCheck = checkIntent(intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const reconciliationCheck = checkReconciliation(reconciliation);
    if (reconciliationCheck.statusType === 'Rejected') return reconciliationCheck;
    if (reconciliation.statusType === 'Applied') {
      if (reconciliation.proof.operationId !== intent.operationId) {
        return rejected('coordination.proof-operation', 'the proof names another operationId');
      }
      if (reconciliation.proof.request !== intent.request) {
        return rejected('coordination.proof-request', 'the proof was issued for a different request digest');
      }
      if (reconciliation.proof.revision === intent.target.expectedRevision) {
        return rejected('coordination.proof-revision', 'the proof revision equals the revision the write expected to replace');
      }
    }
    if (reconciliation.statusType === 'NotApplied') {
      if (reconciliation.operationId !== intent.operationId) {
        return rejected('coordination.proof-operation', 'the negative proof names another operationId');
      }
      if (reconciliation.request !== intent.request) {
        return rejected('coordination.proof-request', 'the negative proof was issued for a different request digest');
      }
    }
    return await authority.resolveIntent({ intent, reconciliation });
  }

  // Isolation is released only after the target fact is terminally confirmed.
  async function release(lease) {
    const leaseCheck = checkLease(lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    return await authority.releaseLease({ lease });
  }

  // The host's only door to the atomic commit point. Only the host calls this,
  // and the authority re-checks everything against its own record rather than
  // against the message.
  async function commit(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const leaseCheck = checkLease(request.lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const grantCheck = checkGrant(request.grant);
    if (grantCheck.statusType === 'Rejected') return grantCheck;
    if (request.candidate !== undefined) {
      const candidateCheck = checkSeal(request.candidate);
      if (candidateCheck.statusType === 'Rejected') return candidateCheck;
    }
    return await authority.commitAtBoundary({
      attempt: request.attempt,
      lease: request.lease,
      intent: request.intent,
      grant: request.grant,
      candidate: request.candidate,
    });
  }

  async function inspect(resourceId) {
    if (typeof resourceId !== 'string' || resourceId.length === 0) {
      return rejected('coordination.resource-id', 'inspect expects a resourceId');
    }
    return await authority.describe(resourceId);
  }

  return Object.freeze({
    acquire,
    renew,
    prepare,
    resolve,
    release,
    markDispatched,
    handleResponseLost,
    commit,
    inspect,
  });
}
