// Host resource authority: the persistent single source of truth for one
// mutable target.
//
// RUN_SEMANTICS.md section 3 fixes what this module must guarantee:
//
//   * one authoritative revision per resourceId, monotonic and never reused;
//   * one strictly increasing fence per resource;
//   * at most one exclusive, time-bounded lease;
//   * one operationId per attempt, bound to
//     request = H({operator, provider, inputs, target, reads});
//   * a commit point that atomically re-checks the authoritative lease, the
//     fence, the grant, the current revision and the sealed candidate.
//
// Durability. Every mutation runs under an atomically created exclusive lock
// file and rewrites the whole resource document through a temporary file plus
// rename. No in-process mutex is consulted, so a second process sees exactly
// the same revision, fence and lease. A reader never takes the lock: rename is
// atomic, so a read observes either the previous complete document or the next
// complete document, never a torn one.
//
// Global uniqueness. One operationId per attempt is a cross-resource property,
// so it is enforced by a separate durable operation registry with its own lock.
// Lock order is always resource -> registry, never the reverse, so the two
// locks cannot deadlock.
//
// The authority never merges native content. When the revision moved, the
// commit is refused and the conflict - current revision, expected revision, the
// revision the refused write would have produced, and the affected paths - is
// retained for the host and for the operator.

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { canonicalDigest, canonicalize, sha256Utf8 } from '../../src/core/canonical.mjs';
import { computePublishRequestDigest, isValidId } from '../../src/core/validators.mjs';
import {
  AUTHORITY_SCHEMA,
  TERMINAL_INTENT_STATES,
} from '../../src/coordination/ports.mjs';
import {
  checkArtifactRef,
  checkGrant,
  checkIntent,
  checkLease,
  checkReconciliation,
  checkSeal,
  checkTarget,
} from '../../src/coordination/guards.mjs';
import {
  compareText,
  delay,
  earlierTime,
  isExpired,
  isPlainObject,
  nowIso,
  ok,
  parseUtcMs,
  rejected,
} from '../../src/coordination/support.mjs';

const LOCK_RETRY_MS = 2;
const MAX_CONFLICTS = 64;
const OBSERVATION_CONFLICT = 'authority.revision-conflict';

// The permission a grant must carry to write one resource. "publish." is the
// namespace; the remainder is the exact resourceId, so no two resources share a
// permission token.
export function writePermissionFor(resourceId) {
  return `publish.${resourceId}`;
}

export function hasWritePermission(grant, resourceId) {
  if (!isPlainObject(grant) || !Array.isArray(grant.permissions)) return false;
  return grant.permissions.includes(writePermissionFor(resourceId));
}

function numericRevision(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function stamp(clock) {
  return nowIso(clock());
}

function leaseOf(record) {
  return {
    resourceId: record.resourceId,
    attemptId: record.attemptId,
    fence: record.fence,
    expiresAt: record.expiresAt,
  };
}

function leaseViewOf(record) {
  return {
    resourceId: record.resourceId,
    attemptId: record.attemptId,
    fence: record.fence,
    expiresAt: record.expiresAt,
    revoked: record.revoked,
    released: record.released,
    grantId: record.grantId,
    runId: record.runId,
    taskId: record.taskId,
    expectedRevision: record.expectedRevision,
    deadline: record.deadline,
    grantExpiresAt: record.grantExpiresAt,
    acquiredAt: record.acquiredAt,
    renewedAt: record.renewedAt,
    expiredAt: record.expiredAt,
    revokedAt: record.revokedAt,
    releasedAt: record.releasedAt,
    revocationReasonType: record.revocationReasonType,
  };
}

function intentOf(record) {
  return {
    operationId: record.operationId,
    attemptId: record.attemptId,
    target: { resourceId: record.target.resourceId, expectedRevision: record.target.expectedRevision },
    request: record.request,
    provider: record.provider,
  };
}

function intentViewOf(record) {
  return {
    operationId: record.operationId,
    attemptId: record.attemptId,
    runId: record.runId,
    taskId: record.taskId,
    stateType: record.stateType,
    request: record.request,
    provider: record.provider,
    target: { resourceId: record.target.resourceId, expectedRevision: record.target.expectedRevision },
    fence: record.fence,
    grantId: record.grantId,
    preparedAt: record.preparedAt,
    dispatchedAt: record.dispatchedAt,
    resolvedAt: record.resolvedAt,
    appliedAt: record.appliedAt,
    reconciling: record.reconciling,
    reconciliationCount: record.reconciliationCount,
    integrityType: record.integrityType,
    manifestDigest: record.seal === null ? null : record.seal.manifestDigest,
    changedPaths: record.seal === null ? [] : record.seal.changedPaths,
    proof: record.proof,
    negativeEvidence: record.negativeEvidence,
  };
}

function openIntentOf(document) {
  for (const operationId of Object.keys(document.intents).sort(compareText)) {
    const record = document.intents[operationId];
    if (!TERMINAL_INTENT_STATES.includes(record.stateType)) return record;
  }
  return null;
}

function previewNextRevision(document) {
  let sequence = document.revisionSeq;
  const current = numericRevision(document.revision);
  if (current !== null && current > sequence) sequence = current;
  for (let step = 1; step <= document.usedRevisions.length + 2; step += 1) {
    const candidateSequence = sequence + step;
    if (!Number.isSafeInteger(candidateSequence)) return null;
    const candidate = String(candidateSequence);
    if (!document.usedRevisions.includes(candidate)) return candidate;
  }
  return null;
}

function markRevisionUsed(document, revision) {
  document.usedRevisions.push(revision);
  const parsed = numericRevision(revision);
  if (parsed !== null && parsed > document.revisionSeq) document.revisionSeq = parsed;
}

export function createResourceAuthority(options = {}) {
  const stateDirOption = options.stateDir;
  if (typeof stateDirOption !== 'string' || stateDirOption.length === 0) {
    throw new TypeError('createResourceAuthority requires a non-empty stateDir');
  }
  const stateDir = stateDirOption;
  const resourcesDir = join(stateDir, 'resources');
  mkdirSync(resourcesDir, { recursive: true });
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const lockTimeoutMs = Number.isSafeInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0
    ? options.lockTimeoutMs
    : 5000;
  const lockStaleMs = Number.isSafeInteger(options.lockStaleMs) && options.lockStaleMs > 0
    ? options.lockStaleMs
    : 30000;
  // Every lease is handed out for one bounded window and then has to be
  // renewed. Renewal can only push the expiry towards the grant or the attempt
  // deadline, never past either one.
  const leaseTtlMs = Number.isSafeInteger(options.leaseTtlMs) && options.leaseTtlMs > 0
    ? options.leaseTtlMs
    : 5 * 60 * 1000;
  const verifySeal = typeof options.verifySeal === 'function' ? options.verifySeal : null;
  const registryStatePath = join(stateDir, 'operation-registry.json');
  const registryLockPath = join(stateDir, 'operation-registry.lock');

  let temporarySerial = 0;

  function resourcePaths(resourceId) {
    return {
      statePath: join(resourcesDir, `${resourceId}.json`),
      lockPath: join(resourcesDir, `${resourceId}.lock`),
    };
  }

  function requireIdentifier(value, label) {
    if (!isValidId(value)) {
      return rejected('authority.resource-id', `${label} must be an ASCII identifier`);
    }
    return null;
  }

  // Atomic exclusive lock: creation of the lock file is the test-and-set. A
  // lock left behind by a killed writer is reclaimed once it is older than the
  // staleness window; nothing relies on an in-process mutex.
  async function acquireLockFile(lockPath, label) {
    const startedAt = Date.now();
    for (;;) {
      try {
        const handle = openSync(lockPath, 'wx');
        try {
          writeFileSync(handle, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
        } finally {
          closeSync(handle);
        }
        return null;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let stats = null;
        try {
          stats = statSync(lockPath);
        } catch (inner) {
          if (inner.code === 'ENOENT') continue;
          throw inner;
        }
        if (stats !== null && Date.now() - stats.mtimeMs > lockStaleMs) {
          try {
            unlinkSync(lockPath);
          } catch (inner) {
            if (inner.code !== 'ENOENT') throw inner;
          }
          continue;
        }
        if (Date.now() - startedAt >= lockTimeoutMs) {
          return rejected('authority.lock-timeout', `${label} stayed locked by another writer for ${lockTimeoutMs} ms`);
        }
        await delay(LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS));
      }
    }
  }

  async function withLockFile(lockPath, label, run) {
    const blocked = await acquireLockFile(lockPath, label);
    if (blocked !== null) return blocked;
    try {
      return await run();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // A leftover lock file is reclaimed by the staleness window.
      }
    }
  }

  function readJsonFile(path) {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    return JSON.parse(text);
  }

  function writeJsonAtomic(path, value) {
    const temporaryPath = `${path}.tmp-${process.pid}-${temporarySerial}`;
    temporarySerial += 1;
    const text = `${canonicalize(value)}\n`;
    const handle = openSync(temporaryPath, 'w');
    try {
      writeFileSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    try {
      renameSync(temporaryPath, path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // The temporary file is already gone.
      }
      throw error;
    }
  }

  function createEmptyDocument(resourceId) {
    const at = stamp(clock);
    return {
      schema: AUTHORITY_SCHEMA,
      resourceId,
      createdAt: at,
      updatedAt: at,
      revision: null,
      revisionSeq: 0,
      usedRevisions: [],
      fence: 0,
      lease: null,
      attempts: {},
      intents: {},
      closedOperations: [],
      conflicts: [],
      revisionHistory: [],
      evidence: {},
    };
  }

  function assertDocumentShape(document, resourceId) {
    if (!isPlainObject(document)) throw new Error('authority record is not an object');
    if (document.schema !== AUTHORITY_SCHEMA) throw new Error('authority record has an unexpected schema');
    if (document.resourceId !== resourceId) throw new Error('authority record belongs to another resource');
    if (document.revision !== null && typeof document.revision !== 'string') {
      throw new Error('authority record has a malformed revision');
    }
    if (!Number.isSafeInteger(document.fence) || document.fence < 0) {
      throw new Error('authority record has a malformed fence');
    }
    if (!Array.isArray(document.usedRevisions)) throw new Error('authority record has no revision ledger');
    if (!isPlainObject(document.intents)) throw new Error('authority record has no intent table');
    if (document.lease !== null && !isPlainObject(document.lease)) {
      throw new Error('authority record has a malformed lease');
    }
    return document;
  }

  function readDocument(resourceId) {
    const { statePath } = resourcePaths(resourceId);
    const document = readJsonFile(statePath);
    if (document === null) return null;
    return assertDocumentShape(document, resourceId);
  }

  function writeDocument(document) {
    const { statePath } = resourcePaths(document.resourceId);
    writeJsonAtomic(statePath, document);
  }

  function rejectStateChange(reason, message) {
    return rejected(`authority.${reason}`, message);
  }

  async function withState(resourceId, mutate) {
    const identifier = requireIdentifier(resourceId, 'resourceId');
    if (identifier !== null) return identifier;
    const { lockPath } = resourcePaths(resourceId);
    return withLockFile(lockPath, `resource ${resourceId}`, async () => {
      let document;
      try {
        document = readDocument(resourceId) ?? createEmptyDocument(resourceId);
      } catch (error) {
        return rejectStateChange('state-corrupt', `the authoritative record for ${resourceId} cannot be read: ${error.message}`);
      }
      const outcome = await mutate(document);
      if (outcome === null || typeof outcome !== 'object' || outcome.result === undefined) {
        return rejectStateChange('internal', 'the mutation produced no result');
      }
      if (outcome.persist) {
        document.updatedAt = stamp(clock);
        try {
          writeDocument(document);
        } catch (error) {
          return rejectStateChange('state-write', `the authoritative record for ${resourceId} cannot be written: ${error.message}`);
        }
      }
      return outcome.result;
    });
  }

  function noPersist(result) {
    return { result, persist: false };
  }

  function persist(result) {
    return { result, persist: true };
  }

  function recordConflict(document, entry) {
    const conflict = {
      conflictType: entry.conflictType,
      at: entry.at,
      operationId: entry.operationId ?? null,
      attemptId: entry.attemptId ?? null,
      resourceId: document.resourceId,
      expectedRevision: entry.expectedRevision ?? null,
      currentRevision: document.revision,
      refusedRevision: previewNextRevision(document),
      affectedScope: {
        resourceId: document.resourceId,
        changedPaths: Array.isArray(entry.changedPaths) ? [...entry.changedPaths] : [],
        protectedOriginals: Array.isArray(entry.protectedOriginals) ? [...entry.protectedOriginals] : [],
      },
      resolutionType: 'NeverMergedAutomatically',
    };
    document.conflicts.push(conflict);
    if (document.conflicts.length > MAX_CONFLICTS) {
      document.conflicts.splice(0, document.conflicts.length - MAX_CONFLICTS);
    }
    return conflict;
  }

  function assertAuthoritativeLease(document, lease, at) {
    const current = document.lease;
    if (current === null) {
      return noPersist(rejected('authority.lease-missing', `resource ${document.resourceId} has no authoritative lease`));
    }
    if (current.revoked) {
      return noPersist(rejected(
        'authority.lease-revoked',
        `the lease held by attempt ${current.attemptId} was revoked at ${current.revokedAt}`,
      ));
    }
    if (current.released) {
      return noPersist(rejected(
        'authority.lease-released',
        `the lease held by attempt ${current.attemptId} was released at ${current.releasedAt}`,
      ));
    }
    if (isExpired(current.expiresAt, at)) {
      if (current.expiredAt === null) current.expiredAt = at;
      return persist(rejected(
        'authority.lease-expired',
        `the lease held by attempt ${current.attemptId} expired at ${current.expiresAt}`,
      ));
    }
    if (current.resourceId !== lease.resourceId) {
      return noPersist(rejected('authority.lease-resource', `the lease belongs to resource ${current.resourceId}`));
    }
    if (current.attemptId !== lease.attemptId) {
      return noPersist(rejected('authority.lease-holder', `the authoritative lease belongs to attempt ${current.attemptId}`));
    }
    if (current.fence !== lease.fence) {
      return noPersist(rejected('authority.fence-stale', `the authoritative fence is ${current.fence}, not ${lease.fence}`));
    }
    if (document.fence !== current.fence) {
      return noPersist(rejected('authority.fence-stale', `a newer fence ${document.fence} was issued for ${document.resourceId}`));
    }
    return null;
  }

  async function acquireLease(request = {}) {
    const targetCheck = checkTarget(request.target);
    if (targetCheck.statusType === 'Rejected') return targetCheck;
    const grantCheck = checkGrant(request.grant);
    if (grantCheck.statusType === 'Rejected') return grantCheck;
    const attempt = request.attempt;
    if (!isPlainObject(attempt) || !isValidId(attempt.runId) || !isValidId(attempt.taskId) || !isValidId(attempt.attemptId)) {
      return rejected('authority.attempt', 'acquireLease expects an attempt with runId, taskId and attemptId');
    }
    const target = request.target;
    const grant = request.grant;
    if (grant.runId !== attempt.runId || grant.taskId !== attempt.taskId) {
      return rejected('authority.grant-scope', 'the grant was issued for another run or task');
    }
    const deadline = typeof request.deadline === 'string' ? request.deadline : null;
    if (deadline !== null && parseUtcMs(deadline) === null) {
      return rejected('authority.deadline', 'deadline must be a UTC millisecond timestamp');
    }
    const resourceId = target.resourceId;
    return withState(resourceId, (document) => {
      const at = stamp(clock);
      const isolation = openIntentOf(document);
      if (isolation !== null) {
        return noPersist(rejected(
          'authority.intent-isolation',
          `resource ${resourceId} stays isolated until intent ${isolation.operationId} reaches a terminal state`,
        ));
      }
      const requestDigest = canonicalDigest({
        resourceId,
        runId: attempt.runId,
        taskId: attempt.taskId,
        attemptId: attempt.attemptId,
        grantId: grant.grantId,
        permissions: grant.permissions,
        expectedRevision: target.expectedRevision,
      });
      const current = document.lease;
      if (current !== null) {
        const active = !current.revoked && !current.released && !isExpired(current.expiresAt, at);
        if (active) {
          if (current.attemptId === attempt.attemptId && current.requestDigest === requestDigest) {
            return noPersist(ok(leaseOf(current)));
          }
          return noPersist(rejected(
            'authority.lease-held',
            `resource ${resourceId} is leased to attempt ${current.attemptId} until ${current.expiresAt}`,
          ));
        }
        if (!current.released && !current.revoked && current.expiredAt === null) current.expiredAt = at;
      }
      if (isExpired(grant.expiresAt, at)) {
        return persist(rejected('authority.grant-expired', `the grant ${grant.grantId} expired at ${grant.expiresAt}`));
      }
      if (!hasWritePermission(grant, resourceId)) {
        return persist(rejected(
          'authority.grant-permission',
          `the grant ${grant.grantId} does not carry ${writePermissionFor(resourceId)}`,
        ));
      }
      const ceiling = deadline === null ? grant.expiresAt : earlierTime(grant.expiresAt, deadline);
      const leaseWindow = new Date(parseUtcMs(at) + leaseTtlMs).toISOString();
      const expiresAt = earlierTime(ceiling, leaseWindow);
      if (isExpired(expiresAt, at)) {
        return persist(rejected('authority.attempt-expired', `the attempt deadline ${ceiling} has already passed`));
      }
      if (target.expectedRevision !== document.revision) {
        recordConflict(document, {
          conflictType: OBSERVATION_CONFLICT,
          at,
          attemptId: attempt.attemptId,
          expectedRevision: target.expectedRevision,
        });
        return persist(rejected(
          'authority.revision-conflict',
          `resource ${resourceId} is at revision ${document.revision ?? 'none'}, but the attempt expected ${target.expectedRevision ?? 'none'}`,
          { resourceId },
        ));
      }
      if (document.fence >= Number.MAX_SAFE_INTEGER) {
        return persist(rejected('authority.fence-exhausted', `resource ${resourceId} exhausted its fence sequence`));
      }
      const fence = document.fence + 1;
      document.fence = fence;
      document.lease = {
        leaseType: 'ExclusiveResourceLease',
        resourceId,
        attemptId: attempt.attemptId,
        runId: attempt.runId,
        taskId: attempt.taskId,
        fence,
        expiresAt,
        grantId: grant.grantId,
        providerDigest: canonicalDigest(grant.provider),
        expectedRevision: target.expectedRevision,
        requestDigest,
        deadline,
        grantExpiresAt: grant.expiresAt,
        acquiredAt: at,
        renewedAt: null,
        expiredAt: null,
        revoked: false,
        revokedAt: null,
        revocationReasonType: null,
        released: false,
        releasedAt: null,
      };
      return persist(ok(leaseOf(document.lease)));
    });
  }

  async function renewLease(request = {}) {
    const leaseCheck = checkLease(request.lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const lease = request.lease;
    return withState(lease.resourceId, (document) => {
      const at = stamp(clock);
      const current = document.lease;
      if (current === null) {
        return noPersist(rejected('authority.lease-missing', `resource ${lease.resourceId} has no authoritative lease`));
      }
      if (current.revoked) {
        return noPersist(rejected('authority.lease-revoked', `the lease held by attempt ${current.attemptId} was revoked`));
      }
      if (current.released) {
        return noPersist(rejected('authority.lease-released', `the lease held by attempt ${current.attemptId} was released`));
      }
      if (current.resourceId !== lease.resourceId) {
        return noPersist(rejected('authority.lease-resource', `the lease belongs to resource ${current.resourceId}`));
      }
      if (current.attemptId !== lease.attemptId) {
        return noPersist(rejected('authority.lease-holder', `the authoritative lease belongs to attempt ${current.attemptId}`));
      }
      if (current.fence !== lease.fence) {
        return noPersist(rejected('authority.fence-stale', `the authoritative fence is ${current.fence}, not ${lease.fence}`));
      }
      if (isExpired(current.expiresAt, at)) {
        if (current.expiredAt === null) current.expiredAt = at;
        return persist(rejected('authority.lease-expired', `the lease expired at ${current.expiresAt} and cannot be revived`));
      }
      const ceiling = current.deadline === null
        ? current.grantExpiresAt
        : (parseUtcMs(current.deadline) <= parseUtcMs(current.grantExpiresAt) ? current.deadline : current.grantExpiresAt);
      if (isExpired(lease.expiresAt, at)) {
        return noPersist(rejected('authority.lease-expiry', 'the requested expiry is not in the future'));
      }
      if (parseUtcMs(lease.expiresAt) <= parseUtcMs(current.expiresAt)) {
        return noPersist(rejected('authority.lease-shorten', 'renew may only extend the expiry of the same in-flight lease'));
      }
      if (parseUtcMs(lease.expiresAt) > parseUtcMs(ceiling)) {
        return noPersist(rejected(
          'authority.lease-ceiling',
          `the requested expiry ${lease.expiresAt} exceeds the grant or attempt ceiling ${ceiling}`,
        ));
      }
      current.expiresAt = lease.expiresAt;
      current.renewedAt = at;
      return persist(ok(leaseOf(current)));
    });
  }

  async function revokeLease(request = {}) {
    const resourceId = request.resourceId;
    const identifier = requireIdentifier(resourceId, 'resourceId');
    if (identifier !== null) return identifier;
    return withState(resourceId, (document) => {
      const at = stamp(clock);
      const current = document.lease;
      if (current === null) {
        return noPersist(rejected('authority.lease-missing', `resource ${resourceId} has no authoritative lease`));
      }
      if (current.attemptId !== request.attemptId || current.fence !== request.fence) {
        return noPersist(rejected('authority.fence-stale', `the authoritative fence is ${current.fence} for attempt ${current.attemptId}`));
      }
      if (current.released) {
        return noPersist(rejected('authority.lease-released', `the lease held by attempt ${current.attemptId} was released`));
      }
      if (current.revoked) return noPersist(ok(leaseOf(current)));
      current.revoked = true;
      current.revokedAt = at;
      current.revocationReasonType = request.reasonType === 'AttemptStopped' ? 'AttemptStopped' : 'HostRevoked';
      return persist(ok(leaseOf(current)));
    });
  }

  function readRegistry() {
    const document = readJsonFile(registryStatePath);
    if (document === null) return { schema: AUTHORITY_SCHEMA, updatedAt: null, attempts: {}, operations: {} };
    if (!isPlainObject(document) || !isPlainObject(document.attempts) || !isPlainObject(document.operations)) {
      throw new Error('the operation registry is malformed');
    }
    return document;
  }

  // Global uniqueness needs one owner. The resource lock is always taken first,
  // so the registry lock is only ever acquired while no other registry caller
  // holds a resource lock in the opposite order.
  async function bindOperation(binding) {
    return withLockFile(registryLockPath, 'the operation registry', async () => {
      let registry;
      try {
        registry = readRegistry();
      } catch (error) {
        return rejected('authority.registry-corrupt', `the operation registry cannot be read: ${error.message}`);
      }
      const existingAttempt = registry.attempts[binding.attemptId];
      if (existingAttempt !== undefined && existingAttempt.operationId !== binding.operationId) {
        return rejected(
          'authority.operation-exists',
          `attempt ${binding.attemptId} is already bound to operationId ${existingAttempt.operationId}`,
        );
      }
      const existingOperation = registry.operations[binding.operationId];
      if (existingOperation !== undefined) {
        if (existingOperation.attemptId !== binding.attemptId || existingOperation.resourceId !== binding.resourceId) {
          return rejected(
            'authority.operation-exists',
            `operationId ${binding.operationId} is already bound to attempt ${existingOperation.attemptId} on resource ${existingOperation.resourceId}`,
          );
        }
        return ok({ operationId: binding.operationId, resourceId: binding.resourceId, attemptId: binding.attemptId });
      }
      const at = stamp(clock);
      registry.schema = AUTHORITY_SCHEMA;
      registry.updatedAt = at;
      registry.attempts[binding.attemptId] = {
        operationId: binding.operationId,
        resourceId: binding.resourceId,
        runId: binding.runId,
        taskId: binding.taskId,
        boundAt: at,
      };
      registry.operations[binding.operationId] = {
        attemptId: binding.attemptId,
        resourceId: binding.resourceId,
        boundAt: at,
      };
      try {
        writeJsonAtomic(registryStatePath, registry);
      } catch (error) {
        return rejected('authority.state-write', `the operation registry cannot be written: ${error.message}`);
      }
      return ok({ operationId: binding.operationId, resourceId: binding.resourceId, attemptId: binding.attemptId });
    });
  }

  async function prepareIntent(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const leaseCheck = checkLease(request.lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const intent = request.intent;
    const lease = request.lease;
    const attempt = request.attempt;
    if (!isPlainObject(attempt) || !isValidId(attempt.runId) || !isValidId(attempt.taskId) || !isValidId(attempt.attemptId)) {
      return rejected('authority.attempt', 'prepareIntent expects an attempt with runId, taskId and attemptId');
    }
    if (attempt.attemptId !== intent.attemptId) {
      return rejected('authority.attempt-mismatch', 'the intent belongs to another attempt');
    }
    if (intent.attemptId !== lease.attemptId) {
      return rejected('authority.lease-holder', 'the intent attempt does not hold the lease');
    }
    if (intent.target.resourceId !== lease.resourceId) {
      return rejected('authority.lease-resource', 'the intent target is not the leased resource');
    }
    if (request.requestSubject !== undefined) {
      let computed;
      try {
        computed = computePublishRequestDigest(request.requestSubject);
      } catch (error) {
        return rejected('authority.request-subject', `the request subject is not publishable: ${error.message}`);
      }
      const subjectTarget = request.requestSubject.target;
      if (!isPlainObject(subjectTarget)
        || subjectTarget.resourceId !== intent.target.resourceId
        || subjectTarget.expectedRevision !== intent.target.expectedRevision) {
        return rejected('authority.request-target', 'the request subject describes another target');
      }
      if (computed !== intent.request) {
        return rejected('authority.request-digest', 'intent.request is not H({operator, provider, inputs, target, reads})');
      }
    }
    if (verifySeal === null) {
      return rejected('authority.seal-verifier-required', 'prepareIntent needs a seal verifier before a candidate may enter publish coordination');
    }
    const sealCheck = checkSeal(request.seal);
    if (sealCheck.statusType === 'Rejected') return sealCheck;
    if (request.seal.attemptId !== intent.attemptId) {
      return rejected('authority.candidate-attempt', 'the sealed candidate belongs to another attempt');
    }
    const sealVerdict = verifySeal(request.seal);
    if (sealVerdict.statusType === 'Rejected') return sealVerdict;

    const resourceId = intent.target.resourceId;
    return withState(resourceId, async (document) => {
      const at = stamp(clock);
      // A closed operationId is refused before every other rule, including the
      // idempotent replay of the same request.
      if (document.closedOperations.includes(intent.operationId)) {
        return noPersist(rejected(
          'authority.operation-closed',
          `operationId ${intent.operationId} was closed permanently and can never be sent again`,
        ));
      }
      const bound = document.attempts[intent.attemptId];
      if (bound !== undefined) {
        if (bound.operationId !== intent.operationId) {
          return noPersist(rejected(
            'authority.operation-exists',
            `attempt ${intent.attemptId} is already bound to operationId ${bound.operationId}`,
          ));
        }
        if (bound.runId !== attempt.runId || bound.taskId !== attempt.taskId) {
          return noPersist(rejected('authority.attempt-conflict', 'the attempt identity does not match its durable binding'));
        }
        const existing = document.intents[intent.operationId];
        if (existing !== undefined) {
          if (existing.request !== intent.request) {
            return noPersist(rejected('authority.request-conflict', 'the same operationId was prepared with a different request'));
          }
          return noPersist(ok(intentOf(existing)));
        }
      }
      const isolation = openIntentOf(document);
      if (isolation !== null && isolation.operationId !== intent.operationId) {
        return noPersist(rejected(
          'authority.intent-isolation',
          `resource ${resourceId} stays isolated until intent ${isolation.operationId} reaches a terminal state`,
        ));
      }
      const leaseVerdict = assertAuthoritativeLease(document, lease, at);
      if (leaseVerdict !== null) return leaseVerdict;
      if (document.lease.attemptId !== intent.attemptId || document.lease.fence !== lease.fence) {
        return noPersist(rejected('authority.fence-stale', 'the lease changed while the intent was being prepared'));
      }
      if (document.lease.expectedRevision !== intent.target.expectedRevision) {
        return noPersist(rejected(
          'authority.lease-revision',
          `the lease was granted against revision ${document.lease.expectedRevision ?? 'none'}`,
        ));
      }
      if (canonicalDigest(intent.provider) !== document.lease.providerDigest) {
        return noPersist(rejected(
          'authority.provider-mismatch',
          'the intent names a provider the lease was not granted for',
        ));
      }
      if (intent.target.expectedRevision !== document.revision) {
        recordConflict(document, {
          conflictType: OBSERVATION_CONFLICT,
          at,
          operationId: intent.operationId,
          attemptId: intent.attemptId,
          expectedRevision: intent.target.expectedRevision,
          changedPaths: request.seal.changedPaths,
        });
        return persist(rejected(
          'authority.revision-conflict',
          `resource ${resourceId} is at revision ${document.revision ?? 'none'}, but the intent expected ${intent.target.expectedRevision ?? 'none'}`,
          { resourceId },
        ));
      }
      const binding = await bindOperation({
        attemptId: intent.attemptId,
        operationId: intent.operationId,
        resourceId,
        runId: attempt.runId,
        taskId: attempt.taskId,
      });
      if (binding.statusType === 'Rejected') return noPersist(binding);
      const record = {
        operationId: intent.operationId,
        attemptId: intent.attemptId,
        runId: attempt.runId,
        taskId: attempt.taskId,
        request: intent.request,
        provider: intent.provider,
        target: { resourceId, expectedRevision: intent.target.expectedRevision },
        stateType: 'Prepared',
        preparedAt: at,
        dispatchedAt: null,
        resolvedAt: null,
        appliedAt: null,
        reconciling: false,
        reconciliationCount: 0,
        reconciliations: [],
        integrityType: null,
        grantId: document.lease.grantId,
        fence: document.lease.fence,
        seal: request.seal,
        proof: null,
        negativeEvidence: null,
      };
      document.intents[intent.operationId] = record;
      document.attempts[intent.attemptId] = {
        operationId: intent.operationId,
        runId: attempt.runId,
        taskId: attempt.taskId,
        resourceId,
        boundAt: at,
      };
      return persist(ok(intentOf(record)));
    });
  }

  async function markDispatched(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const intent = request.intent;
    return withState(intent.target.resourceId, (document) => {
      const at = stamp(clock);
      const record = document.intents[intent.operationId];
      if (record === undefined) {
        return noPersist(rejected('authority.unknown-intent', `operationId ${intent.operationId} is not recorded`));
      }
      if (record.attemptId !== intent.attemptId) {
        return noPersist(rejected('authority.intent-attempt', 'the intent belongs to another attempt'));
      }
      if (record.request !== intent.request) {
        return noPersist(rejected('authority.request-conflict', 'the same operationId was presented with a different request'));
      }
      if (TERMINAL_INTENT_STATES.includes(record.stateType)) {
        return noPersist(rejected(
          'authority.intent-terminal',
          `intent ${record.operationId} is already ${record.stateType}`,
        ));
      }
      if (record.stateType === 'DispatchedUnknown') return noPersist(ok(intentOf(record)));
      record.stateType = 'DispatchedUnknown';
      record.dispatchedAt = at;
      return persist(ok(intentOf(record)));
    });
  }

  async function recordResponseLost(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const intent = request.intent;
    const reasonType = ['ConnectionLost', 'ProcessCrash', 'ResponseTimeout'].includes(request.reasonType)
      ? request.reasonType
      : 'Unknown';
    return withState(intent.target.resourceId, (document) => {
      const at = stamp(clock);
      const record = document.intents[intent.operationId];
      if (record === undefined) {
        return noPersist(rejected('authority.unknown-intent', `operationId ${intent.operationId} is not recorded`));
      }
      if (record.attemptId !== intent.attemptId || record.request !== intent.request) {
        return noPersist(rejected('authority.intent-attempt', 'the intent identity does not match the recorded intent'));
      }
      if (TERMINAL_INTENT_STATES.includes(record.stateType)) {
        return noPersist(rejected('authority.intent-terminal', `intent ${record.operationId} is already ${record.stateType}`));
      }
      if (record.stateType !== 'DispatchedUnknown') {
        return noPersist(rejected(
          'authority.intent-not-dispatched',
          'a response cannot be lost before the request is durably marked as possibly delivered',
        ));
      }
      record.reconciling = true;
      record.reconciliationCount += 1;
      record.reconciliations.push({ at, reasonType, outcomeType: 'Unknown' });
      const lease = document.lease;
      return persist(ok({
        operationId: record.operationId,
        attemptId: record.attemptId,
        stateType: record.stateType,
        reconciling: record.reconciling,
        reconciliationCount: record.reconciliationCount,
        fence: lease === null ? null : lease.fence,
        leaseExpiresAt: lease === null ? null : lease.expiresAt,
        isolationHeld: true,
      }));
    });
  }

  async function resolveIntent(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const reconciliationCheck = checkReconciliation(request.reconciliation);
    if (reconciliationCheck.statusType === 'Rejected') return reconciliationCheck;
    const intent = request.intent;
    const reconciliation = request.reconciliation;
    return withState(intent.target.resourceId, (document) => {
      const at = stamp(clock);
      const record = document.intents[intent.operationId];
      if (record === undefined) {
        return noPersist(rejected('authority.unknown-intent', `operationId ${intent.operationId} is not recorded`));
      }
      if (record.attemptId !== intent.attemptId || record.request !== intent.request) {
        return noPersist(rejected('authority.request-conflict', 'the intent identity does not match the recorded intent'));
      }
      if (record.stateType === 'Applied') {
        return noPersist(rejected('authority.intent-terminal', `intent ${record.operationId} is already Applied`));
      }
      if (record.stateType === 'NotApplied') {
        return noPersist(rejected(
          'authority.operation-closed',
          `operationId ${record.operationId} was closed permanently and can never be resolved again`,
        ));
      }
      if (reconciliation.statusType === 'Applied') {
        if (record.stateType !== 'DispatchedUnknown') {
          return noPersist(rejected(
            'authority.unexpected-applied',
            'a request that was never marked as possibly delivered cannot report Applied',
          ));
        }
        const proof = reconciliation.proof;
        if (proof.operationId !== record.operationId) {
          return noPersist(rejected('authority.proof-operation', 'the proof names another operationId'));
        }
        if (proof.request !== record.request) {
          return noPersist(rejected('authority.proof-request', 'the proof was issued for a different request digest'));
        }
        if (proof.revision === record.target.expectedRevision) {
          return noPersist(rejected('authority.proof-revision', 'the proof revision equals the revision the write expected to replace'));
        }
        if (document.usedRevisions.includes(proof.revision)) {
          return noPersist(rejected('authority.revision-reused', `revision ${proof.revision} was already used for this resource`));
        }
        if (document.revision !== record.target.expectedRevision) {
          recordConflict(document, {
            conflictType: OBSERVATION_CONFLICT,
            at,
            operationId: record.operationId,
            attemptId: record.attemptId,
            expectedRevision: record.target.expectedRevision,
            changedPaths: record.seal === null ? [] : record.seal.changedPaths,
          });
          return persist(rejected(
            'authority.revision-conflict',
            `resource ${document.resourceId} is at revision ${document.revision ?? 'none'}, but the reconciled write expected ${record.target.expectedRevision ?? 'none'}`,
            { resourceId: document.resourceId },
          ));
        }
        document.revision = proof.revision;
        markRevisionUsed(document, proof.revision);
        document.revisionHistory.push({
          revision: proof.revision,
          previous: record.target.expectedRevision,
          operationId: record.operationId,
          attemptId: record.attemptId,
          fence: record.fence,
          at,
          sourceType: 'Reconciled',
        });
        record.stateType = 'Applied';
        record.appliedAt = at;
        record.resolvedAt = at;
        record.reconciling = false;
        record.proof = proof;
        record.integrityType = reconciliation.output === undefined ? 'OutputDamaged' : 'Complete';
        document.evidence[record.operationId] = {
          evidenceType: 'CommitProof',
          resourceId: document.resourceId,
          operationId: record.operationId,
          attemptId: record.attemptId,
          request: record.request,
          previousRevision: record.target.expectedRevision,
          revision: proof.revision,
          fence: record.fence,
          grantId: record.grantId,
          candidateManifest: record.seal === null ? null : record.seal.manifestDigest,
          candidateChangeSet: record.seal === null ? null : record.seal.changeSetDigest,
          changedPaths: record.seal === null ? [] : record.seal.changedPaths,
          committedAt: at,
          integrityType: record.integrityType,
        };
        return persist(ok(reconciliation));
      }
      if (reconciliation.statusType === 'NotApplied') {
        if (reconciliation.operationId !== record.operationId) {
          return noPersist(rejected('authority.proof-operation', 'the negative proof names another operationId'));
        }
        if (reconciliation.request !== record.request) {
          return noPersist(rejected('authority.proof-request', 'the negative proof was issued for a different request digest'));
        }
        record.stateType = 'NotApplied';
        record.resolvedAt = at;
        record.reconciling = false;
        record.negativeEvidence = reconciliation.evidence;
        if (!document.closedOperations.includes(record.operationId)) {
          document.closedOperations.push(record.operationId);
        }
        return persist(ok(reconciliation));
      }
      record.reconciling = true;
      record.reconciliationCount += 1;
      record.reconciliations.push({ at, reasonType: 'Unknown', outcomeType: 'Unknown' });
      return persist(ok(reconciliation));
    });
  }

  async function commitAtBoundary(request = {}) {
    const intentCheck = checkIntent(request.intent);
    if (intentCheck.statusType === 'Rejected') return intentCheck;
    const leaseCheck = checkLease(request.lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const grantCheck = checkGrant(request.grant);
    if (grantCheck.statusType === 'Rejected') return grantCheck;
    const attempt = request.attempt;
    if (!isPlainObject(attempt) || !isValidId(attempt.runId) || !isValidId(attempt.taskId) || !isValidId(attempt.attemptId)) {
      return rejected('authority.attempt', 'commitAtBoundary expects an attempt with runId, taskId and attemptId');
    }
    if (verifySeal === null) {
      return rejected('authority.seal-verifier-required', 'the commit point cannot check a candidate without a seal verifier');
    }
    const intent = request.intent;
    const grant = request.grant;
    const resourceId = intent.target.resourceId;
    if (grant.runId !== attempt.runId || grant.taskId !== attempt.taskId) {
      return rejected('authority.grant-scope', 'the grant was issued for another run or task');
    }
    if (intent.attemptId !== attempt.attemptId) {
      return rejected('authority.attempt-mismatch', 'the intent belongs to another attempt');
    }
    if (request.candidate !== undefined) {
      const candidateCheck = checkSeal(request.candidate);
      if (candidateCheck.statusType === 'Rejected') return candidateCheck;
    }
    return withState(resourceId, (document) => {
      const at = stamp(clock);
      if (document.closedOperations.includes(intent.operationId)) {
        return noPersist(rejected(
          'authority.operation-closed',
          `operationId ${intent.operationId} was closed permanently and can never be committed`,
          { resourceId },
        ));
      }
      const record = document.intents[intent.operationId];
      if (record === undefined) {
        return noPersist(rejected('authority.unknown-intent', `operationId ${intent.operationId} is not recorded`, { resourceId }));
      }
      if (record.attemptId !== intent.attemptId) {
        return noPersist(rejected('authority.intent-attempt', 'the intent belongs to another attempt'));
      }
      if (record.request !== intent.request) {
        return noPersist(rejected('authority.request-conflict', 'the same operationId was presented with a different request'));
      }
      if (record.stateType === 'Applied') {
        return noPersist(ok(record.proof));
      }
      if (record.stateType === 'NotApplied') {
        return noPersist(rejected(
          'authority.operation-closed',
          `operationId ${intent.operationId} was closed permanently and can never be committed`,
          { resourceId },
        ));
      }
      // Once an answer is lost the boundary may not be crossed again: the host
      // cannot tell "never applied" from "applied with a lost ack", and a second
      // crossing would be the blind replay RUN_SEMANTICS forbids.
      if (record.reconciling) {
        return noPersist(rejected(
          'authority.reconciling',
          `operationId ${record.operationId} lost its answer; the target stays isolated until reconcile reports Applied or NotApplied`,
          { resourceId },
        ));
      }
      const leaseVerdict = assertAuthoritativeLease(document, request.lease, at);
      if (leaseVerdict !== null) return leaseVerdict;
      if (record.fence !== request.lease.fence) {
        return noPersist(rejected('authority.fence-stale', `intent ${record.operationId} was prepared at fence ${record.fence}`));
      }
      if (request.grant.grantId !== record.grantId) {
        return noPersist(rejected('authority.grant-mismatch', `intent ${record.operationId} was prepared under grant ${record.grantId}`));
      }
      if (record.runId !== attempt.runId || record.taskId !== attempt.taskId) {
        return noPersist(rejected('authority.attempt-mismatch', 'the attempt identity does not match the intent record'));
      }
      if (canonicalDigest(grant.provider) !== document.lease.providerDigest) {
        return noPersist(rejected('authority.grant-provider', 'the grant names a provider the lease was not granted for'));
      }
      if (isExpired(request.grant.expiresAt, at)) {
        return noPersist(rejected('authority.grant-expired', `the grant ${grant.grantId} expired at ${grant.expiresAt}`));
      }
      if (!hasWritePermission(grant, resourceId)) {
        return noPersist(rejected(
          'authority.grant-permission',
          `the grant ${grant.grantId} does not carry ${writePermissionFor(resourceId)}`,
        ));
      }
      if (intent.target.expectedRevision !== record.target.expectedRevision) {
        return noPersist(rejected('authority.request-conflict', 'the presented target differs from the prepared target'));
      }
      if (record.target.expectedRevision !== document.revision) {
        recordConflict(document, {
          conflictType: OBSERVATION_CONFLICT,
          at,
          operationId: record.operationId,
          attemptId: record.attemptId,
          expectedRevision: record.target.expectedRevision,
          changedPaths: record.seal === null ? [] : record.seal.changedPaths,
        });
        return persist(rejected(
          'authority.revision-conflict',
          `resource ${resourceId} is at revision ${document.revision ?? 'none'}, but the write expected ${record.target.expectedRevision ?? 'none'}; the candidate is retained and the stale commit is refused`,
          { resourceId },
        ));
      }
      if (record.seal === null) {
        return noPersist(rejected('authority.candidate-unsealed', 'the intent has no sealed candidate'));
      }
      if (request.candidate !== undefined && request.candidate.manifestDigest !== record.seal.manifestDigest) {
        return noPersist(rejected('authority.candidate-mismatch', 'the presented candidate is not the one the intent prepared'));
      }
      const sealVerdict = verifySeal(record.seal);
      if (sealVerdict.statusType === 'Rejected') return noPersist(sealVerdict);
      const revision = previewNextRevision(document);
      if (revision === null) {
        return noPersist(rejected('authority.revision-exhausted', `resource ${resourceId} exhausted its revision sequence`));
      }
      const payload = {
        evidenceType: 'CommitProof',
        resourceId,
        operationId: record.operationId,
        attemptId: record.attemptId,
        request: record.request,
        previousRevision: record.target.expectedRevision,
        revision,
        fence: record.fence,
        grantId: record.grantId,
        candidateManifest: record.seal.manifestDigest,
        candidateChangeSet: record.seal.changeSetDigest,
        changedPaths: record.seal.changedPaths,
        committedAt: at,
      };
      const text = canonicalize(payload);
      const proof = {
        operationId: record.operationId,
        request: record.request,
        revision,
        evidence: { content: sha256Utf8(text), bytes: Buffer.byteLength(text, 'utf8'), dependencies: [] },
      };
      document.evidence[record.operationId] = payload;
      document.revision = revision;
      markRevisionUsed(document, revision);
      document.revisionHistory.push({
        revision,
        previous: record.target.expectedRevision,
        operationId: record.operationId,
        attemptId: record.attemptId,
        fence: record.fence,
        at,
        sourceType: 'Committed',
      });
      record.stateType = 'Applied';
      record.appliedAt = at;
      record.resolvedAt = at;
      record.reconciling = false;
      record.proof = proof;
      record.integrityType = 'Complete';
      return persist(ok(proof));
    });
  }

  async function releaseLease(request = {}) {
    const leaseCheck = checkLease(request.lease);
    if (leaseCheck.statusType === 'Rejected') return leaseCheck;
    const lease = request.lease;
    return withState(lease.resourceId, (document) => {
      const at = stamp(clock);
      const current = document.lease;
      if (current === null) {
        return noPersist(rejected('authority.lease-missing', `resource ${lease.resourceId} has no authoritative lease`));
      }
      if (current.attemptId !== lease.attemptId || current.fence !== lease.fence) {
        return noPersist(rejected('authority.fence-stale', `the authoritative fence is ${current.fence} for attempt ${current.attemptId}`));
      }
      if (current.released) return noPersist(ok(leaseOf(current)));
      if (current.revoked) {
        return noPersist(rejected('authority.lease-revoked', `the lease held by attempt ${current.attemptId} was revoked`));
      }
      const isolation = openIntentOf(document);
      if (isolation !== null) {
        return noPersist(rejected(
          'authority.intent-open',
          `isolation stays in place until intent ${isolation.operationId} is terminally resolved`,
        ));
      }
      current.released = true;
      current.releasedAt = at;
      return persist(ok(leaseOf(current)));
    });
  }

  // A target can move without this pipeline writing it: a person edits the
  // project, another service publishes, a restore lands. The host records that
  // fact here so the pointer stays authoritative and every in-flight writer is
  // measured against the revision that actually exists.
  async function recordExternalRevision(request = {}) {
    const resourceId = request.resourceId;
    const identifier = requireIdentifier(resourceId, 'resourceId');
    if (identifier !== null) return identifier;
    const revision = request.revision;
    if (!isValidId(revision)) {
      return rejected('authority.revision', 'recordExternalRevision expects an identifier revision');
    }
    const evidence = checkArtifactRef(request.evidence, '$evidence');
    if (evidence.statusType === 'Rejected') return evidence;
    return withState(resourceId, (document) => {
      const at = stamp(clock);
      if (document.usedRevisions.includes(revision)) {
        return noPersist(rejected('authority.revision-reused', `revision ${revision} was already used for ${resourceId}`));
      }
      if (revision === document.revision) {
        return noPersist(rejected('authority.revision-conflict', `resource ${resourceId} is already at revision ${revision}`));
      }
      const previous = document.revision;
      document.revision = revision;
      markRevisionUsed(document, revision);
      document.revisionHistory.push({
        revision,
        previous,
        operationId: null,
        attemptId: null,
        fence: document.lease === null ? null : document.lease.fence,
        at,
        sourceType: 'External',
      });
      document.evidence[`external.${revision}`] = {
        evidenceType: 'ExternalRevision',
        resourceId,
        revision,
        previousRevision: previous,
        reasonType: request.reasonType === 'Restore' ? 'Restore' : 'OutOfBandWrite',
        artifact: request.evidence,
        recordedAt: at,
      };
      return persist(ok({ resourceId, revision, previousRevision: previous }));
    });
  }

  function viewOf(document) {
    const intents = Object.keys(document.intents)
      .sort(compareText)
      .map((operationId) => intentViewOf(document.intents[operationId]));
    return {
      schema: document.schema,
      resourceId: document.resourceId,
      revision: document.revision,
      revisionSeq: document.revisionSeq,
      fence: document.fence,
      lease: document.lease === null ? null : leaseViewOf(document.lease),
      intents,
      attempts: document.attempts,
      closedOperations: document.closedOperations,
      conflicts: document.conflicts,
      revisionHistory: document.revisionHistory,
      evidence: document.evidence,
      updatedAt: document.updatedAt,
    };
  }

  async function describe(resourceId) {
    const identifier = requireIdentifier(resourceId, 'resourceId');
    if (identifier !== null) return identifier;
    let document;
    try {
      document = readDocument(resourceId);
    } catch (error) {
      return rejected('authority.state-corrupt', `the authoritative record for ${resourceId} cannot be read: ${error.message}`);
    }
    if (document === null) return rejected('authority.unknown-resource', `resource ${resourceId} has no authoritative record yet`);
    return ok(viewOf(document));
  }

  return Object.freeze({
    stateDir,
    describe,
    acquireLease,
    renewLease,
    revokeLease,
    prepareIntent,
    markDispatched,
    recordResponseLost,
    resolveIntent,
    commitAtBoundary,
    releaseLease,
    recordExternalRevision,
    readOperationRegistry: () => readRegistry(),
  });
}
