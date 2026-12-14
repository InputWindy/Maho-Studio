// Host side worker launcher: one isolated workspace, one managed plugin process,
// one verified and sealed set of declared artifacts.
//
// Responsibilities, in the order they happen:
//
//   1. authorization. The Grant must cover this run, task, provider and
//      permission and must not have expired (process_runner.authorizeExecution).
//   2. isolation. Without an isolation authority that can create a per-attempt
//      write set, execution is refused (IsolationUnavailable). Inputs are mounted
//      read-only under inputs/, the writable set is staging/ only, and the seal
//      refuses any write outside it.
//   3. binding recheck. The tool executable is re-hashed against the private
//      binding immediately before the spawn (ToolBindingDrift).
//   4. lifecycle. hello -> probe -> execute | reconcile, with progress collected
//      and suspend/cancel answered while execute is in flight.
//   5. artifact verification. A declared output is trusted only after its bytes
//      are re-read from staging/sha256/<hex>, its length and digest match, its
//      dependency closure is complete, and every record is reachable. Bytes are
//      then sealed into the host ContentStore, which re-verifies them again.
//   6. unknown external writes. A Publish attempt that ends without a verifiable
//      terminal answer is reported as Unknown with reconciliationRequired, never
//      replayed.
//
// The receipt never carries an absolute path: the workspace section names only
// relative locations, and the process section names the bound logical tool rather
// than where it lives.

import { createReadStream, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createIsolationAuthority } from '../authority/workspace_isolation.mjs';
import { createContentStore } from '../storage/content_store.mjs';
import { diagnostic, isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';
import { sha256Bytes } from '../../src/core/canonical.mjs';
import { checkArtifactRef, isValidDigest, isValidId } from '../../src/core/validators.mjs';
import { sha256FileSync } from '../../environment/discovery/digest.mjs';
import { createRpcClient } from '../../sdk/transport/rpc_client.mjs';
import {
  assertExecuteRequest,
  assertReconcileRequest,
  resolveWorkspacePath,
  stagingDirectoryOf,
  stagingPathForContent,
} from '../../sdk/transport/index.mjs';
import {
  WorkerError,
  WORKER_DIAGNOSTIC_CODES,
  assertBindingUnchanged,
  authorizeExecution,
  findBoundTool,
  startManagedProcess,
} from './process_runner.mjs';

export const RECEIPT_SCHEMA = 'maho.worker-receipt/1';

export const WORKER_STATUS_TYPES = Object.freeze([
  'Produced',
  'Applied',
  'Suspended',
  'Failed',
  'Cancelled',
  'Unknown',
  'ReconcileApplied',
  'ReconcileNotApplied',
  'ReconcileUnknown',
]);

const STAGING_DIRECTORY = 'staging';
const INPUT_DIRECTORY = 'inputs';
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_CANCEL_GRACE_MS = 1500;
const DEFAULT_EXIT_GRACE_MS = 500;

const ARTIFACT_REF_KEYS = ['bytes', 'content', 'dependencies'];

function workerFailure(code, message, extra = {}) {
  return rejected(code, message, extra);
}

// A delivery refusal keeps the process evidence beside the refusal: "the plugin
// exited 0" and "the declared artifact is missing" are both part of the record.
function rejectedWithProcess(code, message, processReceipt) {
  const diagnostics = [diagnostic(code, message)];
  if (processReceipt !== null && processReceipt !== undefined) {
    diagnostics.push(
      diagnostic(
        'ProcessReceipt',
        `exitCode=${processReceipt.exitCode} signal=${processReceipt.signalType} timedOut=${processReceipt.timedOut} cancelled=${processReceipt.cancelled} durationMs=${processReceipt.durationMs}`,
      ),
    );
  }
  return { statusType: 'Rejected', diagnostics };
}

function fromWorkerError(error) {
  if (error instanceof WorkerError) {
    const resourceId = error.details !== null && typeof error.details === 'object' ? error.details.logicalId : undefined;
    return rejected(error.code, error.message, resourceId === undefined ? undefined : { resourceId });
  }
  throw error;
}

function isIsolationAuthority(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.createWorkspace === 'function' &&
    typeof value.sealCandidate === 'function' &&
    typeof value.disposeWorkspace === 'function'
  );
}

function isContentStore(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.sealArtifact === 'function' &&
    typeof value.recordOf === 'function' &&
    typeof value.readArtifact === 'function'
  );
}

function assertAttempt(attempt) {
  if (!isPlainObject(attempt)) throw new WorkerError('InvalidAttempt', 'The attempt identity must be an object');
  for (const key of ['runId', 'taskId', 'attemptId']) {
    if (!isValidId(attempt[key])) throw new WorkerError('InvalidAttempt', `attempt.${key} must be an ASCII identifier`);
  }
  if (!Number.isSafeInteger(attempt.planRevision) || attempt.planRevision < 0) {
    throw new WorkerError('InvalidAttempt', 'attempt.planRevision must be a non-negative safe integer');
  }
  return attempt;
}

function assertProvider(provider) {
  if (!isPlainObject(provider)) throw new WorkerError('InvalidProvider', 'The provider must be an object');
  for (const key of ['manifest', 'packageDigest', 'environment']) {
    if (!isValidDigest(provider[key])) throw new WorkerError('InvalidProvider', `provider.${key} must be a digest`);
  }
  if (!isValidId(provider.offerId)) throw new WorkerError('InvalidProvider', 'provider.offerId must be an ASCII identifier');
  return provider;
}

function assertOperator(operator) {
  if (!isPlainObject(operator) || !isValidId(operator.id) || typeof operator.version !== 'string' || !isValidDigest(operator.digest)) {
    throw new WorkerError('InvalidOperator', 'The operator reference must carry id, version and digest');
  }
  return operator;
}

function assertMountInputs(inputs) {
  if (!Array.isArray(inputs)) throw new WorkerError('InvalidInputs', 'inputs must be an array');
  const seen = new Set();
  const normalized = [];
  for (const [index, input] of inputs.entries()) {
    if (!isPlainObject(input)) throw new WorkerError('InvalidInputs', `inputs[${index}] must be an object`);
    const relativePath = input.relativePath;
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      throw new WorkerError('InvalidInputs', `inputs[${index}].relativePath must be a non-empty string`);
    }
    if (
      relativePath.includes('\\') ||
      relativePath.startsWith('/') ||
      relativePath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new WorkerError('InvalidInputs', `inputs[${index}].relativePath must be a forward slash relative path`);
    }
    const mountPath = `${INPUT_DIRECTORY}/${relativePath}`;
    if (seen.has(mountPath)) throw new WorkerError('InvalidInputs', `inputs[${index}] repeats the mount "${mountPath}"`);
    seen.add(mountPath);
    const hasBytes = input.contentBytes !== undefined;
    if (!hasBytes && input.content === undefined) {
      throw new WorkerError('InvalidInputs', `inputs[${index}] must carry contentBytes or an existing content digest`);
    }
    if (hasBytes) {
      const bytes = input.contentBytes;
      if (!(typeof bytes === 'string' || bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) {
        throw new WorkerError('InvalidInputs', `inputs[${index}].contentBytes must be a string, bytes or an ArrayBuffer`);
      }
      if (input.content !== undefined && !isValidDigest(input.content)) {
        throw new WorkerError('InvalidInputs', `inputs[${index}].content must be a digest when it is given`);
      }
    } else if (!isValidDigest(input.content)) {
      throw new WorkerError('InvalidInputs', `inputs[${index}].content must be a digest`);
    }
    if (input.dependencies !== undefined && !Array.isArray(input.dependencies)) {
      throw new WorkerError('InvalidInputs', `inputs[${index}].dependencies must be an array of digests`);
    }
    normalized.push({
      relativePath,
      contentBytes: input.contentBytes,
      content: input.content,
      dependencies: input.dependencies,
    });
  }
  return normalized;
}

function toBuffer(bytes) {
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8');
  if (bytes instanceof ArrayBuffer) return Buffer.from(new Uint8Array(bytes));
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------

/**
 * Turn declared inputs into the exact bytes that will be mounted.
 *
 * The digest is computed from the bytes, never copied from the declaration: a
 * declared input digest that does not describe the supplied bytes is refused
 * before anything is written into the workspace.
 */
async function resolveInputs(inputs, store) {
  const resolved = [];
  for (const input of inputs) {
    if (input.contentBytes !== undefined) {
      const bytes = toBuffer(input.contentBytes);
      const content = sha256Bytes(bytes);
      if (input.content !== undefined && input.content !== content) {
        throw new WorkerError(
          'InputDigestMismatch',
          `The input "${input.relativePath}" hashes to ${content}, not the declared ${input.content}`,
        );
      }
      const dependencies = input.dependencies ?? [];
      for (const dependency of dependencies) {
        if (!isValidDigest(dependency)) {
          throw new WorkerError('InvalidInputs', `The input "${input.relativePath}" has an invalid dependency digest`);
        }
      }
      resolved.push({ relativePath: input.relativePath, bytes, content, dependencies: [...dependencies] });
      continue;
    }
    const record = await store.recordOf(input.content);
    if (record === null) {
      throw new WorkerError('InputNotStored', `The authorized input ${input.content} is not present in the content store`);
    }
    if (input.dependencies !== undefined && JSON.stringify(input.dependencies) !== JSON.stringify(record.dependencies)) {
      throw new WorkerError('InputDigestMismatch', `The input ${input.content} is registered with a different dependency set`);
    }
    const read = await store.readArtifact({
      content: record.content,
      bytes: record.bytes,
      dependencies: record.dependencies,
    });
    resolved.push({
      relativePath: input.relativePath,
      bytes: read.bytes,
      content: record.content,
      dependencies: [...record.dependencies],
    });
  }
  return resolved;
}

// ---------------------------------------------------------------------------------------------
// Artifact table verification
// ---------------------------------------------------------------------------------------------

function sortedArtifactTable(artifacts) {
  if (artifacts === undefined) return [];
  if (!Array.isArray(artifacts)) {
    throw new WorkerError('ArtifactTableInvalid', 'artifacts must be an array of ArtifactRef records');
  }
  const seen = new Set();
  let previous = null;
  const normalized = [];
  for (const [index, entry] of artifacts.entries()) {
    const checked = checkArtifactRef(entry, `artifacts[${index}]`);
    if (checked.statusType === 'Rejected') {
      const first = checked.diagnostics[0];
      throw new WorkerError('ArtifactTableInvalid', `artifacts[${index}] is not an ArtifactRef: ${first ? first.message : 'invalid'}`);
    }
    if (seen.has(entry.content)) {
      throw new WorkerError('ArtifactTableInvalid', `artifacts repeats ${entry.content}`);
    }
    if (previous !== null && !(previous < entry.content)) {
      throw new WorkerError('ArtifactTableOrder', 'artifacts must be ASCII ascending by content without duplicates');
    }
    seen.add(entry.content);
    previous = entry.content;
    normalized.push({ content: entry.content, bytes: entry.bytes, dependencies: [...entry.dependencies] });
  }
  return normalized;
}

function isArtifactRefShape(value) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === 3 && keys[0] === ARTIFACT_REF_KEYS[0] && keys[1] === ARTIFACT_REF_KEYS[1] && keys[2] === ARTIFACT_REF_KEYS[2];
}

function collectReferences(value, path, collected) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectReferences(entry, `${path}[${index}]`, collected));
    return;
  }
  if (!isPlainObject(value)) return;
  if (isArtifactRefShape(value)) {
    collected.push({ ref: value, path });
    return;
  }
  for (const key of Object.keys(value)) {
    collectReferences(value[key], `${path}.${key}`, collected);
  }
}

/**
 * Walk everything an outcome refers to except the artifact table itself.
 *
 * The table lists new records; the references say which of them are actually
 * used. Reachability is derived from the references, so an extra record that
 * nothing points at is refused instead of silently sealed.
 */
function referencedArtifacts(outcome) {
  const body = {};
  for (const key of Object.keys(outcome)) {
    if (key === 'artifacts') continue;
    body[key] = outcome[key];
  }
  const collected = [];
  collectReferences(body, 'outcome', collected);
  return collected;
}

function stagingFileFor(workPath, staging, content) {
  const relativePath = stagingPathForContent(content, staging);
  const absolute = resolveWorkspacePath(workPath, relativePath, `artifact ${content}`);
  return { relativePath, absolute };
}

/**
 * Verify the declared table, then seal every reachable record into the store.
 *
 * Every step re-reads bytes: the digest in the message is a claim, never proof.
 */
async function verifyAndSealArtifacts(context) {
  const { outcome, workPath, inputsByContent, store, staging } = context;
  const declared = sortedArtifactTable(outcome.artifacts);
  const declaredByContent = new Map(declared.map((entry) => [entry.content, entry]));
  const references = referencedArtifacts(outcome);

  for (const reference of references) {
    const content = reference.ref.content;
    if (!declaredByContent.has(content) && !inputsByContent.has(content)) {
      throw new WorkerError(
        'UndeclaredArtifact',
        `${reference.path} refers to ${content}, which this attempt neither declared nor received as an authorized input`,
      );
    }
  }

  const visited = new Set();
  const inStack = new Set();
  const sealOrder = [];

  function visit(content) {
    if (visited.has(content)) return;
    if (inStack.has(content)) {
      throw new WorkerError('ArtifactDependencyCycle', `The declared artifact table contains a cycle through ${content}`);
    }
    inStack.add(content);
    const record = declaredByContent.get(content);
    for (const dependency of record.dependencies) {
      if (declaredByContent.has(dependency)) {
        visit(dependency);
      } else if (!inputsByContent.has(dependency)) {
        throw new WorkerError(
          'IncompleteDependencyClosure',
          `${content} depends on ${dependency}, which is neither a declared record nor part of the authorized inputs`,
        );
      }
    }
    inStack.delete(content);
    visited.add(content);
    sealOrder.push(content);
  }

  const roots = new Set();
  for (const reference of references) {
    if (declaredByContent.has(reference.ref.content)) roots.add(reference.ref.content);
  }
  for (const content of roots) visit(content);
  for (const record of declared) {
    if (!visited.has(record.content)) {
      throw new WorkerError(
        'UnreachableArtifact',
        `The declared record ${record.content} is not reachable from any output, diagnostic, checkpoint or proof`,
      );
    }
  }

  const sealed = [];
  for (const content of sealOrder) {
    const record = declaredByContent.get(content);
    const existingInput = inputsByContent.get(content);
    let verified;
    if (existingInput !== undefined) {
      const inputRecord = await store.recordOf(content);
      if (inputRecord === null || inputRecord.bytes !== record.bytes) {
        throw new WorkerError('ArtifactDigestMismatch', `The declared record ${content} does not match the authorized input bytes`);
      }
      if (JSON.stringify(inputRecord.dependencies) !== JSON.stringify(record.dependencies)) {
        throw new WorkerError(
          'ArtifactDependencyMismatch',
          `The declared record ${content} reuses an input with a different dependency set`,
        );
      }
      verified = { content, bytes: inputRecord.bytes, dependencies: inputRecord.dependencies, sourceType: 'AuthorizedInput' };
    } else {
      const file = stagingFileFor(workPath, staging, content);
      let stats;
      try {
        stats = lstatSync(file.absolute);
      } catch {
        throw new WorkerError('MissingDeclaredArtifact', `The declared artifact ${content} is not present at ${file.relativePath}`, {
          details: { content, relativePath: file.relativePath },
        });
      }
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new WorkerError('MissingDeclaredArtifact', `The declared artifact ${content} is not a regular file`);
      }
      if (stats.size !== record.bytes) {
        throw new WorkerError(
          'ArtifactDigestMismatch',
          `The declared artifact ${content} is ${stats.size} bytes on disk but the record claims ${record.bytes}`,
          { reasonType: 'LengthMismatch', details: { content } },
        );
      }
      const actual = sha256FileSync(file.absolute);
      if (actual !== content) {
        throw new WorkerError('ArtifactDigestMismatch', `The declared artifact ${content} hashes to ${actual} on disk`, {
          reasonType: 'DigestMismatch',
          details: { content, actual },
        });
      }
      const existingRecord = await store.recordOf(content);
      if (existingRecord === null) {
        await store.sealArtifact(createReadStream(file.absolute), record.dependencies, {
          expectedContent: content,
          expectedBytes: record.bytes,
        });
      } else if (
        existingRecord.bytes !== record.bytes ||
        JSON.stringify(existingRecord.dependencies) !== JSON.stringify(record.dependencies)
      ) {
        throw new WorkerError(
          'ArtifactDependencyMismatch',
          `The content ${content} is already registered with a different length or dependency set`,
        );
      }
      verified = { content, bytes: record.bytes, dependencies: record.dependencies, sourceType: 'Produced' };
    }
    sealed.push(verified);
  }

  return {
    artifacts: declared,
    sealed,
    declaredCount: declared.length,
    referencedCount: references.length,
  };
}

function assertProofBinding(outcome, intent) {
  const proof = outcome.proof;
  if (proof.operationId !== intent.operationId) {
    throw new WorkerError('ProofMismatch', `The commit proof names operation ${proof.operationId}, not ${intent.operationId}`);
  }
  if (proof.request !== intent.request) {
    throw new WorkerError('ProofMismatch', 'The commit proof is bound to a different request digest');
  }
}

// ---------------------------------------------------------------------------------------------
// Plugin process session
// ---------------------------------------------------------------------------------------------

function assertPluginRecord(plugin, offerId) {
  if (!isPlainObject(plugin)) throw new WorkerError('PluginNotBound', `No plugin process is bound to the offer ${String(offerId)}`);
  // A plugin record is host configuration, not user input, but it is still a
  // closed object: a stray command line field must be refused, never ignored.
  const allowed = ['logicalId', 'entryPoint', 'env', 'protocols', 'features', 'manifest'];
  for (const key of Object.keys(plugin)) {
    if (!allowed.includes(key)) {
      throw new WorkerError(
        'ArbitraryCommandLine',
        `The plugin record carries "${key}". A worker is started from a bound executable plus a declared argument template; raw command lines and raw argument arrays are refused`,
        { reasonType: 'RawCommandLine', details: { field: key } },
      );
    }
  }
  if (!isValidId(plugin.logicalId)) throw new WorkerError('PluginNotBound', 'plugin.logicalId must be an ASCII identifier');
  if (typeof plugin.entryPoint !== 'string' || !isAbsolute(plugin.entryPoint)) {
    throw new WorkerError('PluginNotBound', 'plugin.entryPoint must be an absolute path');
  }
  if (!existsSync(plugin.entryPoint)) throw new WorkerError('PluginNotBound', 'plugin.entryPoint does not exist');
  if (plugin.env !== undefined && !isPlainObject(plugin.env)) throw new WorkerError('PluginNotBound', 'plugin.env must be an object');
  if (plugin.protocols !== undefined && !Array.isArray(plugin.protocols)) {
    throw new WorkerError('PluginNotBound', 'plugin.protocols must be an array');
  }
  return plugin;
}

/**
 * Run one plugin process through hello, probe and then the supplied interaction.
 *
 * The returned object classifies how the session ended; it never decides what the
 * attempt means. That decision belongs to runAttempt, which also owns artifact
 * verification and the seal.
 */
async function runPluginSession(context) {
  const { plugin, provider, attempt, workPath, clock, timeoutMs, cancelGraceMs, exitGraceMs, signal, interaction } = context;
  const stopType = context.stopType === 'Suspend' ? 'Suspend' : 'Cancel';

  const startedAt = clock().toISOString();
  const progress = [];
  const protocolEvents = [];

  let handle = null;
  let client = null;
  let session = null;
  let probe = null;
  let terminal = null;
  let failure = null;
  let softTimedOut = false;
  let cancelRequested = null;
  let softTimer = null;
  let cancelTimer = null;
  let detachAbort = null;

  const pluginEnv = { ...(plugin.env ?? {}), ...(context.extraEnv ?? {}) };

  try {
    handle = startManagedProcess(
      {
        binding: context.binding,
        logicalId: plugin.logicalId,
        templateId: 'plugin-entry',
        parameters: { entryPoint: plugin.entryPoint },
        allowedRoots: context.allowedRoots ?? [dirname(plugin.entryPoint)],
        cwd: workPath,
        env: pluginEnv,
        timeoutMs: timeoutMs + cancelGraceMs,
        terminationGraceMs: 2000,
        stdoutLimitBytes: context.stdoutLimitBytes,
        stderrLimitBytes: context.stderrLimitBytes,
        sampleIntervalMs: context.sampleIntervalMs,
      },
      {
        clock,
        templates: context.templates,
        envAllowList: context.envAllowList,
        baseEnv: context.baseEnv,
      },
    );
    if (typeof context.onProcessStart === 'function') {
      try {
        context.onProcessStart({ attemptId: attempt.attemptId, pid: handle.pid, startedAt: handle.startedAt });
      } catch {
        // An observer must never affect the attempt.
      }
    }
  } catch (error) {
    return {
      sessionType: 'Failed',
      failureReasonType: error instanceof WorkerError ? error.code : 'StartRefused',
      error,
      terminal: null,
      session: null,
      probe: null,
      process: null,
      progress,
      protocolEvents,
      protocol: { eventCount: 0, requestCount: 0, notificationCount: 0, errorCodes: [] },
      softTimedOut,
      cancelRequested,
      startedAt,
      finishedAt: clock().toISOString(),
    };
  }

  client = createRpcClient({
    readable: handle.stdoutStream,
    writable: handle.stdin,
    protocols: plugin.protocols ?? undefined,
    features: plugin.features ?? [],
    maxFrameBytes: context.maxFrameBytes,
    expectedManifest: provider.manifest,
    // The host's own deadline and cancel grace drive the stop. The request
    // timeout is only a backstop so a stuck adapter cannot outlive the process.
    requestTimeoutMs: timeoutMs + cancelGraceMs + 1000,
    handshakeTimeoutMs: Math.max(1000, Math.min(timeoutMs, 15000)),
    clock,
    onProgress: (entry) => {
      const recorded = {
        at: clock().toISOString(),
        attemptId: entry.attemptId,
        completed: entry.completed,
        total: entry.total ?? null,
        message: entry.message ?? null,
      };
      progress.push(recorded);
      if (entry.attemptId !== attempt.attemptId) {
        protocolEvents.push({ at: recorded.at, eventType: 'ProgressAttemptMismatch', attemptId: entry.attemptId });
        return;
      }
      if (context.onProgress !== undefined) {
        try {
          context.onProgress(recorded);
        } catch {
          // A listener must never affect the attempt.
        }
      }
    },
    onEvent: (event) => {
      protocolEvents.push(event);
      if (handle !== null) handle.recordProtocolEvent(event.eventType, event);
    },
  });

  const requestCancel = (reasonType) => {
    if (cancelRequested !== null) return;
    cancelRequested = reasonType;
    if (client.session !== null) {
      // suspend asks the plugin to stop safely and hand back a checkpoint;
      // cancel asks it to terminate. Both are only acknowledgements, so the host
      // still reclaims the process if no terminal answer follows.
      const control = stopType === 'Suspend' ? client.suspend : client.cancel;
      void control.call(client, attempt.attemptId).catch(() => {});
    }
    cancelTimer = setTimeout(() => {
      if (handle === null || handle.settled) return;
      // A deadline is a timeout in the receipt; a user or scheduler stop is a
      // cancellation. The two are kept apart on purpose.
      if (reasonType === 'Timeout') handle.terminate('Timeout');
      else handle.cancel(reasonType);
    }, cancelGraceMs);
    if (typeof cancelTimer.unref === 'function') cancelTimer.unref();
  };

  if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
    const abortListener = () => requestCancel('Cancelled');
    if (signal.aborted) requestCancel('Cancelled');
    else signal.addEventListener('abort', abortListener, { once: true });
    detachAbort = () => signal.removeEventListener('abort', abortListener);
  }

  softTimer = setTimeout(() => {
    softTimedOut = true;
    requestCancel('Timeout');
  }, timeoutMs);
  if (typeof softTimer.unref === 'function') softTimer.unref();

  try {
    session = await client.start();
    probe = await client.probe(provider.offerId);
    if (probe.offerId !== provider.offerId) {
      throw new WorkerError('EnvironmentDrift', 'The probe answered for a different offer than the bound provider');
    }
    if (probe.availabilityType !== 'Ready') {
      throw new WorkerError(
        'ProviderUnavailable',
        `The plugin reported the offer ${provider.offerId} as ${probe.availabilityType}; it is not a ready candidate`,
      );
    }
    if (probe.environment !== provider.environment) {
      throw new WorkerError('EnvironmentDrift', 'The probed environment digest differs from the bound provider environment');
    }
    terminal = await interaction(client, { attempt, probe, session });
  } catch (error) {
    failure = error;
  } finally {
    if (softTimer !== null) clearTimeout(softTimer);
    if (cancelTimer !== null) clearTimeout(cancelTimer);
    if (detachAbort !== null) detachAbort();
  }

  client.close('AttemptFinished');

  let processReceipt = null;
  try {
    const processCompletion = handle.completion;
    const raced = await Promise.race([
      processCompletion,
      new Promise((resolveTimeout) => {
        const timer = setTimeout(() => resolveTimeout(null), exitGraceMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (raced === null) {
      // The plugin did not exit after its stdin closed (a blocked write, a stuck
      // loop). The host reclaims the process it created instead of waiting.
      handle.terminate('TerminationGraceExpired');
      processReceipt = await processCompletion;
    } else {
      processReceipt = raced;
    }
  } catch {
    processReceipt = null;
  }

  let sessionType = 'Completed';
  let failureReasonType = null;
  if (terminal !== null) {
    sessionType = 'Terminal';
  } else if (softTimedOut || (processReceipt !== null && processReceipt.timedOut)) {
    // The host timed out: that is the reason this attempt ended, whatever the
    // plugin did just before it was terminated.
    sessionType = 'Timeout';
    failureReasonType = 'Timeout';
  } else if (failure !== null) {
    const reasonType = failure.reasonType ?? (failure instanceof WorkerError ? failure.code : 'Failed');
    if (reasonType === 'ProtocolCorrupted') {
      sessionType = 'ProtocolCorrupted';
      failureReasonType = 'ProtocolCorrupted';
    } else if (reasonType === 'ConnectionClosed') {
      sessionType = 'ConnectionLost';
      failureReasonType = 'ConnectionLost';
    } else if (reasonType === 'RequestTimeout') {
      sessionType = 'ResponseTimeout';
      failureReasonType = 'ResponseTimeout';
    } else if (reasonType === 'HandshakeRejected' || reasonType === 'ManifestMismatch' || reasonType === 'IncompatibleProtocol') {
      sessionType = 'HandshakeRejected';
      failureReasonType = reasonType;
    } else {
      sessionType = 'Failed';
      failureReasonType = reasonType;
    }
  } else if (cancelRequested !== null) {
    sessionType = cancelRequested === 'Timeout' ? 'Timeout' : 'Cancelled';
    failureReasonType = cancelRequested;
  } else if (processReceipt !== null && processReceipt.statusType === 'SpawnFailed') {
    sessionType = 'Failed';
    failureReasonType = 'SpawnFailed';
  } else if (processReceipt !== null && processReceipt.exitCode !== null && processReceipt.exitCode !== 0) {
    sessionType = 'Failed';
    failureReasonType = 'NonZeroExit';
  }

  const finishedAt = clock().toISOString();
  return {
    sessionType,
    failureReasonType,
    error: failure,
    terminal,
    session,
    probe,
    process: processReceipt,
    progress,
    protocolEvents,
    protocol: {
      eventCount: protocolEvents.length,
      requestCount: client.stats.requests,
      notificationCount: client.stats.notifications,
      errorCodes: [...client.errorCodes],
      errorCode: client.corruption === null ? null : client.corruption.code,
      reasonType: client.corruption === null ? null : client.corruption.reasonType,
      frameReasonType:
        client.corruption === null || client.corruption.details === null
          ? null
          : (client.corruption.details.frameReasonType ?? null),
    },
    softTimedOut,
    cancelRequested,
    startedAt,
    finishedAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Worker host
// ---------------------------------------------------------------------------------------------

export function createWorkerHost(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWorkerHost expects an options object');
  const isolation = options.isolation ?? null;
  const store = options.contentStore ?? null;
  const binding = options.binding ?? null;
  const plugins = isPlainObject(options.plugins) ? options.plugins : {};
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const exitGraceMs = options.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
  const baseEnv = options.baseEnv ?? process.env;
  const envAllowList = options.envAllowList;
  const templates = options.templates;
  const sampleIntervalMs = options.sampleIntervalMs;
  const stdoutLimitBytes = options.stdoutLimitBytes;
  const stderrLimitBytes = options.stderrLimitBytes;
  const workspaces = new Map();
  let reconcileSequence = 0;

  function resolvePlugin(request) {
    const offerId = request.provider !== undefined ? request.provider.offerId : undefined;
    const plugin = request.plugin ?? (offerId !== undefined ? plugins[offerId] : undefined);
    return assertPluginRecord(plugin, offerId);
  }

  function scope() {
    return {
      binding,
      clock,
      maxFrameBytes,
      cancelGraceMs,
      exitGraceMs,
      baseEnv,
      envAllowList,
      templates,
      sampleIntervalMs,
      stdoutLimitBytes,
      stderrLimitBytes,
    };
  }

  function createAttemptWorkspace(authority, attemptId, inputs) {
    if (!isIsolationAuthority(authority)) {
      return workerFailure(
        'IsolationUnavailable',
        'No isolation authority is attached; a worker only runs inside its own per-attempt write set',
      );
    }
    const created = authority.createWorkspace({
      attemptId,
      allowedWritePaths: [STAGING_DIRECTORY],
      baseline: inputs.map((input) => ({
        relativePath: `${INPUT_DIRECTORY}/${input.relativePath}`,
        content: input.bytes,
      })),
    });
    if (created.statusType !== 'Ok') {
      const first = created.diagnostics[0];
      return workerFailure('IsolationUnavailable', first ? first.message : 'The isolation authority refused the write set');
    }
    const workspace = created.value;
    mkdirSync(join(workspace.workPath, STAGING_DIRECTORY, 'sha256'), { recursive: true });
    return { statusType: 'Ok', workspace };
  }

  async function mountInputs(workspace, inputs) {
    const mounts = [];
    const byContent = new Map();
    for (const input of inputs) {
      const sealed = await store.sealArtifact(input.bytes, input.dependencies, {
        expectedContent: input.content,
        expectedBytes: input.bytes.length,
      });
      const mounted = `${INPUT_DIRECTORY}/${input.relativePath}`;
      mounts.push({ content: sealed.content, relativePath: mounted });
      byContent.set(sealed.content, {
        relativePath: mounted,
        bytes: sealed.bytes,
        dependencies: sealed.dependencies,
      });
    }
    mounts.sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
    return { mounts, byContent };
  }

  function verifyInputsUnchanged(workspace, inputs) {
    for (const input of inputs) {
      const absolute = resolveWorkspacePath(workspace.workPath, `${INPUT_DIRECTORY}/${input.relativePath}`, `input ${input.relativePath}`);
      let stats;
      try {
        stats = lstatSync(absolute);
      } catch {
        throw new WorkerError('InputModified', `The mounted input "${input.relativePath}" disappeared during the attempt`);
      }
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new WorkerError('InputModified', `The mounted input "${input.relativePath}" is no longer a regular file`);
      }
      const actual = sha256FileSync(absolute);
      if (actual !== input.content) {
        throw new WorkerError('InputModified', `The mounted input "${input.relativePath}" changed during the attempt`);
      }
    }
  }

  function sealCandidateReceipt(authority, workspace) {
    const seal = authority.sealCandidate(workspace);
    if (seal.statusType !== 'Ok') {
      const first = seal.diagnostics[0];
      throw new WorkerError('CandidateTampered', first ? first.message : 'The candidate could not be sealed');
    }
    return {
      attemptId: workspace.attemptId,
      staging: STAGING_DIRECTORY,
      sealedAt: seal.value.sealedAt,
      sealDigest: seal.value.manifestDigest,
      changeSetDigest: seal.value.changeSetDigest,
      changedPaths: seal.value.changedPaths,
      fileCount: seal.value.files.length,
    };
  }

  function classifyWithoutTerminal(effectType, session) {
    if (effectType === 'Publish') {
      return {
        receiptStatusType: 'Unknown',
        reconciliationRequired: true,
        reconciliationStatusType: 'Unknown',
        reconciliationReasonType: session.failureReasonType ?? 'Unknown',
      };
    }
    if (session.sessionType === 'Cancelled' || session.cancelRequested === 'Cancelled') {
      return {
        receiptStatusType: 'Cancelled',
        reconciliationRequired: false,
        reconciliationStatusType: null,
        reconciliationReasonType: null,
      };
    }
    return {
      receiptStatusType: 'Failed',
      reconciliationRequired: false,
      reconciliationStatusType: null,
      reconciliationReasonType: null,
    };
  }

  function buildDiagnostics(session, extraMessage) {
    const diagnostics = [];
    if (extraMessage !== undefined) {
      diagnostics.push(diagnostic(session.sessionType === 'ProtocolCorrupted' ? 'ProtocolCorrupted' : 'WorkerFailed', extraMessage));
    }
    if (session.error !== null && session.error !== undefined) {
      const code =
        session.error instanceof WorkerError
          ? session.error.code
          : session.sessionType === 'ProtocolCorrupted'
            ? 'ProtocolCorrupted'
            : 'WorkerFailed';
      diagnostics.push(diagnostic(code, `${session.error.reasonType ?? 'Failed'}: ${session.error.message}`));
    }
    for (const entry of session.protocolEvents) {
      if (entry.eventType !== 'ProtocolCorrupted' && entry.eventType !== 'InvalidProgress') continue;
      diagnostics.push(diagnostic('ProtocolEvent', `${entry.eventType}: ${entry.message ?? ''}`.trim()));
    }
    return diagnostics;
  }

  function bindingSection(plugin, bindingCheck) {
    return { logicalId: plugin.logicalId, driftStatusType: bindingCheck.driftStatusType, checkedAt: bindingCheck.checkedAt };
  }

  // A refused handshake is a binding/contract failure, not an attempt outcome: the
  // host must not record it as "the work ran and failed".
  function handshakeRejection(session) {
    if (session.terminal !== null || session.sessionType !== 'HandshakeRejected') return null;
    const code = session.error !== null && session.error !== undefined && session.error.reasonType === 'ManifestMismatch'
      ? 'ManifestMismatch'
      : 'HandshakeRejected';
    return rejected(code, session.error !== null && session.error !== undefined ? session.error.message : 'The plugin handshake was refused');
  }

  async function runAttempt(request) {
    const attempt = request.attempt;
    const startedAt = clock().toISOString();
    try {
      assertAttempt(attempt);
      const provider = assertProvider(request.provider);
      const operator = assertOperator(request.operator);
      const inputs = assertMountInputs(request.inputs ?? []);
      const effectType = request.invocation !== undefined ? request.invocation.effectType : undefined;
      if (!['Compute', 'Observe', 'Publish'].includes(effectType)) {
        return workerFailure('InvalidInvocation', 'invocation.effectType must be Compute, Observe or Publish');
      }
      const plugin = resolvePlugin(request);

      const authorization = authorizeExecution({
        grant: request.grant,
        attempt,
        provider,
        requiredPermission: request.requiredPermission,
        now: clock,
      });
      if (authorization.statusType !== 'Ok') {
        return workerFailure(WORKER_DIAGNOSTIC_CODES.authorizationRefused, authorization.message, {
          resourceId: isValidId(authorization.reasonType) ? authorization.reasonType : undefined,
        });
      }

      if (!isContentStore(store)) {
        return workerFailure('ContentStoreUnavailable', 'No content store is attached; a produced artifact cannot be sealed');
      }
      if (!isIsolationAuthority(isolation)) {
        return workerFailure(
          'IsolationUnavailable',
          'No isolation authority is attached; a worker only runs inside its own per-attempt write set',
        );
      }

      let bindingCheck;
      try {
        bindingCheck = assertBindingUnchanged(binding, findBoundTool(binding, plugin.logicalId));
      } catch (error) {
        return fromWorkerError(error);
      }

      let resolvedInputs;
      try {
        resolvedInputs = await resolveInputs(inputs, store);
      } catch (error) {
        return fromWorkerError(error);
      }

      const prepared = createAttemptWorkspace(isolation, attempt.attemptId, resolvedInputs);
      if (prepared.statusType !== 'Ok') return prepared;
      const workspace = prepared.workspace;
      workspaces.set(attempt.attemptId, workspace);

      let mounts;
      let inputsByContent;
      try {
        const mounted = await mountInputs(workspace, resolvedInputs);
        mounts = mounted.mounts;
        inputsByContent = mounted.byContent;
      } catch (error) {
        return fromWorkerError(error);
      }

      const staging = stagingDirectoryOf({ staging: STAGING_DIRECTORY });
      const executeRequest = {
        invocation: request.invocation,
        workspace: { attemptId: attempt.attemptId, inputs: mounts, staging },
      };
      try {
        assertExecuteRequest(executeRequest, 'executeRequest');
      } catch (error) {
        return workerFailure('InvalidInvocation', error.message);
      }

      const timeout = request.timeoutMs ?? timeoutMs;
      const session = await runPluginSession({
        ...scope(),
        plugin,
        provider,
        attempt,
        workPath: workspace.workPath,
        timeoutMs: timeout,
        stopType: request.stopType,
        signal: request.signal,
        extraEnv: request.env,
        onProgress: request.onProgress,
        onProcessStart: request.onProcessStart,
        allowedRoots: request.allowedRoots ?? [dirname(plugin.entryPoint)],
        interaction: async (client) => client.execute(executeRequest, { timeoutMs: timeout + cancelGraceMs + 1000 }),
      });

      if (session.terminal === null && session.error instanceof WorkerError) {
        return fromWorkerError(session.error);
      }
      const refusedHandshake = handshakeRejection(session);
      if (refusedHandshake !== null) return refusedHandshake;

      const classifier =
        session.terminal === null
          ? classifyWithoutTerminal(effectType, session)
          : {
              receiptStatusType: session.terminal.statusType,
              reconciliationRequired: false,
              reconciliationStatusType: null,
              reconciliationReasonType: null,
            };

      const diagnostics = buildDiagnostics(session, undefined);
      let verification = { artifacts: [], sealed: [], declaredCount: 0, referencedCount: 0 };
      let workspaceReceipt = null;

      if (session.terminal !== null) {
        const outcome = session.terminal;
        if (outcome.statusType === 'Applied' && effectType !== 'Publish') {
          return workerFailure('UnexpectedApplied', 'Only a Publish attempt may answer Applied');
        }
        if (outcome.statusType === 'Produced' && effectType === 'Publish') {
          return workerFailure('UnexpectedProduced', 'A Publish attempt must answer Applied, Failed or Cancelled, never Produced');
        }
        if (outcome.statusType === 'Applied') {
          try {
            assertProofBinding(outcome, request.invocation.intent);
          } catch (error) {
            return fromWorkerError(error);
          }
        }
        try {
          verification = await verifyAndSealArtifacts({
            outcome,
            workPath: workspace.workPath,
            staging,
            inputsByContent,
            store,
          });
          verifyInputsUnchanged(workspace, resolvedInputs);
          workspaceReceipt = sealCandidateReceipt(isolation, workspace);
        } catch (error) {
          if (error instanceof WorkerError) {
            // The exit status is part of the evidence: a plugin may exit 0 and
            // still have produced nothing that can be delivered.
            return rejectedWithProcess(error.code, error.message, session.process);
          }
          throw error;
        }
      }

      const finishedAt = clock().toISOString();
      return ok({
        receiptSchema: RECEIPT_SCHEMA,
        attempt,
        operator,
        provider,
        grantId: authorization.grantId,
        requiredPermission: authorization.requiredPermission,
        effectType,
        receiptStatusType: classifier.receiptStatusType,
        reconciliationRequired: classifier.reconciliationRequired,
        reconciliationStatusType: classifier.reconciliationStatusType,
        reconciliationReasonType: classifier.reconciliationReasonType,
        outcome: session.terminal,
        artifacts: verification.artifacts,
        sealedArtifacts: verification.sealed.map((entry) => entry.content),
        mounts,
        workspace: workspaceReceipt,
        session: session.session,
        probe: session.probe,
        progress: session.progress,
        diagnostics,
        process: session.process,
        protocol: session.protocol,
        binding: bindingSection(plugin, bindingCheck),
        startedAt,
        finishedAt,
        durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
        sessionType: session.sessionType,
        failureReasonType: session.failureReasonType,
        stopType: session.cancelRequested === null ? null : request.stopType === 'Suspend' ? 'Suspend' : 'Cancel',
        timedOut: session.failureReasonType === 'Timeout' || (session.process !== null && session.process.timedOut === true),
        cancelled: session.failureReasonType === 'Cancelled' || (session.process !== null && session.process.cancelled === true),
      });
    } catch (error) {
      return fromWorkerError(error);
    }
  }

  async function reconcile(request) {
    const startedAt = clock().toISOString();
    try {
      const intent = request.intent;
      if (!isPlainObject(intent) || !isValidId(intent.operationId) || !isValidId(intent.attemptId)) {
        return workerFailure('InvalidIntent', 'reconcile needs the original intent with operationId and attemptId');
      }
      const attempt = request.attempt;
      if (attempt === undefined) {
        return workerFailure('InvalidIntent', 'reconcile needs the original attempt identity so the Grant can be checked');
      }
      assertAttempt(attempt);
      if (attempt.attemptId !== intent.attemptId) {
        return workerFailure('InvalidIntent', 'The supplied attempt does not match intent.attemptId');
      }
      const provider = assertProvider(request.provider ?? intent.provider);
      const operator = assertOperator(request.operator);
      const inputs = assertMountInputs(request.inputs ?? []);
      const plugin = resolvePlugin(request);

      const authorization = authorizeExecution({
        grant: request.grant,
        attempt,
        provider,
        requiredPermission: request.requiredPermission,
        now: clock,
      });
      if (authorization.statusType !== 'Ok') {
        return workerFailure(WORKER_DIAGNOSTIC_CODES.authorizationRefused, authorization.message);
      }
      if (!isIsolationAuthority(isolation)) {
        return workerFailure('IsolationUnavailable', 'Reconciliation needs its own isolated read-only workspace');
      }
      if (!isContentStore(store)) {
        return workerFailure('ContentStoreUnavailable', 'Reconciliation cannot verify artifacts without a content store');
      }

      let bindingCheck;
      try {
        bindingCheck = assertBindingUnchanged(binding, findBoundTool(binding, plugin.logicalId));
      } catch (error) {
        return fromWorkerError(error);
      }

      let resolvedInputs;
      try {
        resolvedInputs = await resolveInputs(inputs, store);
      } catch (error) {
        return fromWorkerError(error);
      }

      // A reconciliation uses a brand new directory under a fresh authority root:
      // the original attempt's directory is never reopened, while
      // workspace.attemptId still names the intent's attempt as the protocol says.
      reconcileSequence += 1;
      const reconcileRoot = join(
        isolation.rootDir,
        'reconcile',
        `${Date.parse(startedAt)}-${reconcileSequence}-${intent.operationId}`,
      );
      const reconcileIsolation = createIsolationAuthority({ rootDir: reconcileRoot, clock });
      const prepared = createAttemptWorkspace(reconcileIsolation, intent.attemptId, resolvedInputs);
      if (prepared.statusType !== 'Ok') return prepared;
      const workspace = prepared.workspace;

      let mounts;
      let inputsByContent;
      try {
        const mounted = await mountInputs(workspace, resolvedInputs);
        mounts = mounted.mounts;
        inputsByContent = mounted.byContent;
      } catch (error) {
        return fromWorkerError(error);
      }

      const reconcileRequest = {
        intent,
        workspace: { attemptId: intent.attemptId, inputs: mounts, staging: STAGING_DIRECTORY },
      };
      try {
        assertReconcileRequest(reconcileRequest, 'reconcileRequest');
      } catch (error) {
        return workerFailure('InvalidIntent', error.message);
      }

      const timeout = request.timeoutMs ?? timeoutMs;
      const session = await runPluginSession({
        ...scope(),
        plugin,
        provider,
        attempt,
        workPath: workspace.workPath,
        timeoutMs: timeout,
        stopType: request.stopType,
        signal: request.signal,
        extraEnv: request.env,
        onProgress: request.onProgress,
        onProcessStart: request.onProcessStart,
        allowedRoots: request.allowedRoots ?? [dirname(plugin.entryPoint)],
        interaction: async (client) => client.reconcile(reconcileRequest, { timeoutMs: timeout + cancelGraceMs + 1000 }),
      });

      if (session.terminal === null && session.error instanceof WorkerError) {
        return fromWorkerError(session.error);
      }
      const refusedHandshake = handshakeRejection(session);
      if (refusedHandshake !== null) return refusedHandshake;

      if (session.terminal === null) {
        return ok({
          receiptSchema: RECEIPT_SCHEMA,
          receiptStatusType: 'ReconcileUnknown',
          reconciliationRequired: true,
          reconciliationStatusType: 'Unknown',
          reconciliationReasonType: session.failureReasonType ?? 'Unknown',
          attempt,
          operator,
          provider,
          intent,
          reconciliation: null,
          artifacts: [],
          mounts,
          workspace: null,
          session: session.session,
          progress: session.progress,
          diagnostics: buildDiagnostics(session, 'The reconciliation produced no verifiable answer'),
          process: session.process,
          protocol: session.protocol,
          binding: bindingSection(plugin, bindingCheck),
          startedAt,
          finishedAt: clock().toISOString(),
        });
      }

      const reconciliation = session.terminal;
      if (reconciliation.statusType === 'Applied') {
        try {
          assertProofBinding(reconciliation, intent);
        } catch (error) {
          return fromWorkerError(error);
        }
      }
      if (reconciliation.statusType === 'NotApplied') {
        if (reconciliation.operationId !== intent.operationId) {
          return workerFailure('ProofMismatch', 'The negative proof names a different operation');
        }
        if (reconciliation.request !== intent.request) {
          return workerFailure('ProofMismatch', 'The negative proof is bound to a different request digest');
        }
      }

      let verification = { artifacts: [], sealed: [], declaredCount: 0, referencedCount: 0 };
      if (reconciliation.statusType !== 'Unknown') {
        try {
          verification = await verifyAndSealArtifacts({
            outcome: reconciliation,
            workPath: workspace.workPath,
            staging: STAGING_DIRECTORY,
            inputsByContent,
            store,
          });
        } catch (error) {
          return fromWorkerError(error);
        }
      }
      verifyInputsUnchanged(workspace, resolvedInputs);
      const workspaceReceipt = sealCandidateReceipt(reconcileIsolation, workspace);

      const statusMap = {
        Applied: 'ReconcileApplied',
        NotApplied: 'ReconcileNotApplied',
        Unknown: 'ReconcileUnknown',
      };
      return ok({
        receiptSchema: RECEIPT_SCHEMA,
        receiptStatusType: statusMap[reconciliation.statusType],
        reconciliationRequired: reconciliation.statusType === 'Unknown',
        reconciliationStatusType: reconciliation.statusType,
        reconciliationReasonType: null,
        attempt,
        operator,
        provider,
        intent,
        reconciliation,
        artifacts: verification.artifacts,
        sealedArtifacts: verification.sealed.map((entry) => entry.content),
        mounts,
        workspace: workspaceReceipt,
        session: session.session,
        progress: session.progress,
        diagnostics: buildDiagnostics(session, undefined),
        process: session.process,
        protocol: session.protocol,
        binding: bindingSection(plugin, bindingCheck),
        startedAt,
        finishedAt: clock().toISOString(),
      });
    } catch (error) {
      return fromWorkerError(error);
    }
  }

  function disposeAttempt(attemptId) {
    if (!isValidId(attemptId)) return rejected('InvalidAttempt', 'attemptId must be an ASCII identifier');
    const workspace = workspaces.get(attemptId);
    if (workspace === undefined) return rejected('UnknownAttempt', `No workspace is tracked for the attempt ${attemptId}`);
    if (!isIsolationAuthority(isolation)) return rejected('IsolationUnavailable', 'No isolation authority is attached');
    const disposed = isolation.disposeWorkspace(workspace);
    if (disposed.statusType !== 'Ok') {
      const first = disposed.diagnostics[0];
      return rejected('DisposeRefused', first ? first.message : 'The workspace could not be disposed');
    }
    workspaces.delete(attemptId);
    return ok({ attemptId });
  }

  return Object.freeze({
    runAttempt,
    reconcile,
    disposeAttempt,
    get isolationRoot() {
      return isIsolationAuthority(isolation) ? isolation.rootDir : null;
    },
  });
}

// Convenience: build the two host services a worker host needs from one root.
export async function createWorkerHostServices(options = {}) {
  const rootDir = options.isolationRoot;
  const contentRoot = options.contentRoot;
  if (typeof rootDir !== 'string' || rootDir.length === 0) throw new TypeError('createWorkerHostServices needs isolationRoot');
  if (typeof contentRoot !== 'string' || contentRoot.length === 0) throw new TypeError('createWorkerHostServices needs contentRoot');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  return {
    isolation: createIsolationAuthority({ rootDir, clock }),
    contentStore: await createContentStore({ root: contentRoot }),
  };
}

export { WORKER_DIAGNOSTIC_CODES };
