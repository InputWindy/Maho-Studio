// Durable event journal plus receipt, reconciliation, decision, review, intent
// and commit-proof storage for the project host.
//
// Layout under the store root:
//   journal/runs/<runId>/events/<seq>.json          EventRecord, append only
//   journal/runs/<runId>/events/head.json           { seq, digest } pointer
//   journal/runs/<runId>/txn/<txnId>.json           redo record, replayed on open
//   journal/runs/<runId>/receipts/<attemptId>.json  plugin terminal answers
//   journal/runs/<runId>/reconciliations/<attemptId>/<n>.json
//   journal/runs/<runId>/reviews/<n>.json
//   journal/runs/<runId>/decisions/<decisionId>.json
//   journal/runs/<runId>/intents/<operationId>.json
//   journal/runs/<runId>/commitproofs/<operationId>.json
//   journal/runs/<runId>/origins/<hex>.json         content -> attempts source index
//   journal/payloads/<hex>.json                     canonical JSON addressed by H(payload)
//
// Guarantees:
//   * seq starts at 1, increases by exactly one per run, and every event carries
//     previous = H(the preceding EventRecord). Reopening the store re-verifies
//     the whole chain, every payload digest and the head pointer, so a tampered,
//     broken or truncated log is refused instead of trusted;
//   * a multi-record write is staged as one redo record and replayed on open, so
//     a crash between the receipt, the origin index and the event cannot leave a
//     half-applied transaction;
//   * the plugin terminal answer and the independent reconciliation answer live
//     in different files and are merged only on read; neither replaces the other.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalDigest, canonicalize } from '../../src/core/canonical.mjs';
import { computeDecisionSubject, isSafeUInt, isValidDigest, isValidId } from '../../src/core/validators.mjs';
import {
  encodeRecord,
  readJsonFileIfPresent,
  readTextFileIfPresent,
  syncDirectory,
  writeAtomicNoClobber,
  writeAtomicReplace,
} from './atomic.mjs';
import { storeFailure } from './errors.mjs';
import {
  validateAttempt,
  validateCommitProof,
  validateDecision,
  validateEventRecord,
  validateIntent,
  validateReceipt,
  validateReview,
} from './record_validation.mjs';

const JOURNAL_VERSION = 1;
const TRANSACTION_TYPE = 'JournalTransaction';
const EVENT_FILE = /^(\d{12})\.json$/;
const NUMBERED_FILE = /^(\d{12})\.json$/;
const ORIGIN_FILE = /^([0-9a-f]{64})\.json$/;

function pad(seq) {
  return String(seq).padStart(12, '0');
}

function attemptKey(attempt) {
  return `${attempt.runId}/${attempt.taskId}/${attempt.attemptId}`;
}

function mergeAttempts(attempts) {
  const unique = new Map();
  for (const attempt of attempts) {
    const key = `${attemptKey(attempt)}@${attempt.planRevision}`;
    if (!unique.has(key)) {
      unique.set(key, {
        runId: attempt.runId,
        taskId: attempt.taskId,
        attemptId: attempt.attemptId,
        planRevision: attempt.planRevision,
      });
    }
  }
  return [...unique.values()].sort((left, right) => {
    const leftKey = `${left.runId}/${left.taskId}/${left.attemptId}/${pad(left.planRevision)}`;
    const rightKey = `${right.runId}/${right.taskId}/${right.attemptId}/${pad(right.planRevision)}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

// Every content an attempt is the source of: the explicit artifact table plus any
// artifact carried by an output value. This is the only definition the origin
// index is built from, on write and on recovery.
function producedContents(receipt) {
  const collected = new Map();
  const add = (artifact) => {
    if (!collected.has(artifact.content)) collected.set(artifact.content, artifact);
  };
  for (const outcome of [receipt.result, receipt.reconciliation]) {
    if (!outcome) continue;
    for (const artifact of outcome.artifacts ?? []) add(artifact);
    for (const value of Object.values(outcome.outputs ?? {})) {
      if (value.storageType === 'Artifact') add(value.artifact);
    }
  }
  return [...collected.values()].sort((left, right) => (left.content < right.content ? -1 : 1));
}

function createRunState(runId) {
  return {
    runId,
    events: [],
    eventDigests: [],
    receipts: new Map(),
    reconciliations: new Map(),
    reviews: [],
    decisions: new Map(),
    intents: new Map(),
    proofs: new Map(),
    origins: new Map(),
  };
}

class JournalStore {
  constructor(root) {
    this.root = root;
    this.journalRoot = join(root, 'journal');
    this.runsRoot = join(this.journalRoot, 'runs');
    this.payloadsRoot = join(this.journalRoot, 'payloads');
    this.runs = new Map();
    this.verifiedPayloads = new Set();
    this.closed = false;
    this.queue = Promise.resolve();
  }

  // ---------------------------------------------------------------- paths

  runRoot(runId) {
    return join(this.runsRoot, runId);
  }

  eventsRoot(runId) {
    return join(this.runRoot(runId), 'events');
  }

  eventPath(runId, seq) {
    return join(this.eventsRoot(runId), `${pad(seq)}.json`);
  }

  headPath(runId) {
    return join(this.eventsRoot(runId), 'head.json');
  }

  transactionRoot(runId) {
    return join(this.runRoot(runId), 'txn');
  }

  transactionPath(runId, txnId) {
    return join(this.transactionRoot(runId), `${txnId}.json`);
  }

  receiptsRoot(runId) {
    return join(this.runRoot(runId), 'receipts');
  }

  receiptPath(runId, attemptId) {
    return join(this.receiptsRoot(runId), `${attemptId}.json`);
  }

  reconciliationRoot(runId) {
    return join(this.runRoot(runId), 'reconciliations');
  }

  reconciliationPath(runId, attemptId, index) {
    return join(this.reconciliationRoot(runId), attemptId, `${pad(index)}.json`);
  }

  reviewsRoot(runId) {
    return join(this.runRoot(runId), 'reviews');
  }

  reviewPath(runId, index) {
    return join(this.reviewsRoot(runId), `${pad(index)}.json`);
  }

  decisionsRoot(runId) {
    return join(this.runRoot(runId), 'decisions');
  }

  decisionPath(runId, decisionId) {
    return join(this.decisionsRoot(runId), `${decisionId}.json`);
  }

  intentsRoot(runId) {
    return join(this.runRoot(runId), 'intents');
  }

  intentPath(runId, operationId) {
    return join(this.intentsRoot(runId), `${operationId}.json`);
  }

  proofsRoot(runId) {
    return join(this.runRoot(runId), 'commitproofs');
  }

  proofPath(runId, operationId) {
    return join(this.proofsRoot(runId), `${operationId}.json`);
  }

  originsRoot(runId) {
    return join(this.runRoot(runId), 'origins');
  }

  originPath(runId, content) {
    return join(this.originsRoot(runId), `${content.slice('sha256:'.length)}.json`);
  }

  payloadPath(digest) {
    return join(this.payloadsRoot, `${digest.slice('sha256:'.length)}.json`);
  }

  runDirectories(runId) {
    return [
      this.eventsRoot(runId),
      this.transactionRoot(runId),
      this.receiptsRoot(runId),
      this.reconciliationRoot(runId),
      this.reviewsRoot(runId),
      this.decisionsRoot(runId),
      this.intentsRoot(runId),
      this.proofsRoot(runId),
      this.originsRoot(runId),
    ];
  }

  assertOpen() {
    if (this.closed) throw storeFailure('StoreClosed', 'storage.closed', 'The journal store has been closed');
  }

  requireRun(runId) {
    if (!isValidId(runId)) {
      throw storeFailure('RunIdInvalid', 'journal.run-id', `${JSON.stringify(runId)} is not a valid run identifier`);
    }
    const state = this.runs.get(runId);
    if (!state) {
      throw storeFailure('RunNotFound', 'journal.run-not-found', `The run ${runId} is not present in this store`);
    }
    return state;
  }

  enqueue(task) {
    const run = this.queue.then(() => task());
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ---------------------------------------------------------------- payloads

  async writePayload(payload) {
    let bytes;
    try {
      bytes = Buffer.from(canonicalize(payload), 'utf8');
    } catch (error) {
      throw storeFailure(
        'PayloadInvalid',
        'journal.payload-invalid',
        `The payload is not canonical JSON: ${error.message}`,
      );
    }
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const installed = await writeAtomicNoClobber(this.payloadPath(digest), bytes);
    if (installed === 'exists') await this.verifyPayloadOnDisk(digest);
    this.verifiedPayloads.add(digest);
    return digest;
  }

  async verifyPayloadOnDisk(digest) {
    if (!isValidDigest(digest)) {
      throw storeFailure('PayloadInvalid', 'journal.payload-invalid', `${JSON.stringify(digest)} is not a digest`);
    }
    if (this.verifiedPayloads.has(digest)) return;
    const path = this.payloadPath(digest);
    let bytes;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw storeFailure(
          'PayloadMissing',
          'journal.payload-missing',
          `The payload ${digest} is referenced by the journal but missing on disk`,
          { digest },
        );
      }
      throw error;
    }
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== digest) {
      throw storeFailure(
        'PayloadCorrupt',
        'journal.payload-corrupt',
        `The payload ${digest} hashes to ${actual} on disk`,
        { digest, actual },
      );
    }
    this.verifiedPayloads.add(digest);
  }

  async readPayload(digest) {
    this.assertOpen();
    await this.verifyPayloadOnDisk(digest);
    const text = await readTextFileIfPresent(this.payloadPath(digest));
    if (text === null) {
      throw storeFailure('PayloadMissing', 'journal.payload-missing', `The payload ${digest} is missing`);
    }
    const payload = JSON.parse(text);
    if (canonicalize(payload) !== text) {
      throw storeFailure('PayloadCorrupt', 'journal.payload-corrupt', `The payload ${digest} is not stored canonically`);
    }
    return payload;
  }

  // ---------------------------------------------------------------- open

  async load() {
    await mkdir(this.runsRoot, { recursive: true });
    await mkdir(this.payloadsRoot, { recursive: true });
    const entries = await readdir(this.runsRoot, { withFileTypes: true });
    const runIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    runIds.sort();
    for (const runId of runIds) {
      if (!isValidId(runId)) {
        throw storeFailure('RunIdInvalid', 'journal.run-id', `The journal contains an invalid run directory name`);
      }
      await this.loadRun(runId);
    }
  }

  async ensureRunDirectories(runId) {
    for (const directory of this.runDirectories(runId)) await mkdir(directory, { recursive: true });
  }

  async loadRun(runId) {
    await this.ensureRunDirectories(runId);
    await this.recoverTransactions(runId);
    const state = createRunState(runId);
    await this.loadEvents(runId, state);
    await this.loadReceipts(runId, state);
    await this.loadReconciliations(runId, state);
    await this.loadReviews(runId, state);
    await this.loadDecisions(runId, state);
    await this.loadIntents(runId, state);
    await this.loadProofs(runId, state);
    await this.loadOrigins(runId, state);
    this.runs.set(runId, state);
  }

  async reloadRun(runId) {
    this.runs.delete(runId);
    await this.loadRun(runId);
  }

  async loadEvents(runId, state) {
    const directory = this.eventsRoot(runId);
    const files = (await readdir(directory)).filter((name) => EVENT_FILE.test(name));
    files.sort();
    let previous = null;
    for (const [index, file] of files.entries()) {
      const expected = index + 1;
      const match = EVENT_FILE.exec(file);
      if (Number(match[1]) !== expected) {
        throw storeFailure(
          'EventChainTruncated',
          'journal.event-chain-truncated',
          `The event log for ${runId} jumps to ${match[1]} where ${expected} was expected; an event is missing`,
          { runId, expected },
        );
      }
      const record = await readJsonFileIfPresent(join(directory, file));
      if (record === null) {
        throw storeFailure(
          'EventChainTruncated',
          'journal.event-chain-truncated',
          `The event ${file} for ${runId} disappeared while it was read`,
          { runId },
        );
      }
      validateEventRecord(record, `event(${runId},${expected})`, { runId });
      if (record.seq !== expected) {
        throw storeFailure(
          'EventSequenceMismatch',
          'journal.event-sequence',
          `The event filed as ${file} declares seq ${record.seq}`,
          { runId, expected, actual: record.seq },
        );
      }
      if (expected === 1) {
        if (record.previous !== undefined) {
          throw storeFailure(
            'EventChainBroken',
            'journal.event-chain-broken',
            `The first event of ${runId} must omit previous`,
            { runId },
          );
        }
      } else if (record.previous !== previous) {
        throw storeFailure(
          'EventChainBroken',
          'journal.event-chain-broken',
          `The event ${expected} of ${runId} does not chain to its predecessor; the log was tampered with or reordered`,
          { runId, expected },
        );
      }
      await this.verifyPayloadOnDisk(record.payload);
      const digest = canonicalDigest(record);
      state.events.push(record);
      state.eventDigests.push(digest);
      previous = digest;
    }

    const head = await readJsonFileIfPresent(this.headPath(runId));
    if (head === null) return;
    if (head === null || typeof head !== 'object' || Array.isArray(head)) {
      throw storeFailure('EventHeadMismatch', 'journal.event-head', `The head pointer of ${runId} is not an object`);
    }
    const keys = Object.keys(head).sort();
    if (keys.length !== 2 || keys[0] !== 'digest' || keys[1] !== 'seq') {
      throw storeFailure('EventHeadMismatch', 'journal.event-head', `The head pointer of ${runId} has unexpected fields`);
    }
    if (!isSafeUInt(head.seq)) {
      throw storeFailure('EventHeadMismatch', 'journal.event-head', `The head pointer of ${runId} has an invalid seq`);
    }
    if (!isValidDigest(head.digest)) {
      throw storeFailure('EventHeadMismatch', 'journal.event-head', `The head pointer of ${runId} has an invalid digest`);
    }
    if (head.seq > state.events.length) {
      throw storeFailure(
        'EventChainTruncated',
        'journal.event-chain-truncated',
        `The head pointer of ${runId} records seq ${head.seq} but the log ends at ${state.events.length}; events were removed`,
        { runId, head: head.seq, available: state.events.length },
      );
    }
    if (head.seq > 0 && state.eventDigests[head.seq - 1] !== head.digest) {
      throw storeFailure(
        'EventHeadMismatch',
        'journal.event-head',
        `The head pointer of ${runId} does not match the digest of event ${head.seq}`,
        { runId, head: head.seq },
      );
    }
  }

  async loadReceipts(runId, state) {
    const directory = this.receiptsRoot(runId);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.json'));
    files.sort();
    for (const file of files) {
      const attemptId = file.slice(0, -'.json'.length);
      if (!isValidId(attemptId)) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `The receipt file ${file} is not named by an attempt`);
      }
      const receipt = await readJsonFileIfPresent(join(directory, file));
      if (receipt === null) continue;
      validateReceipt(receipt, `receipt(${runId},${attemptId})`);
      if (receipt.attempt.attemptId !== attemptId) {
        throw storeFailure(
          'ReceiptAttemptMismatch',
          'receipt.attempt-mismatch',
          `The receipt filed under ${attemptId} declares attempt ${receipt.attempt.attemptId}`,
          { runId, attemptId },
        );
      }
      state.receipts.set(attemptId, receipt);
    }
  }

  async loadReconciliations(runId, state) {
    const root = this.reconciliationRoot(runId);
    const entries = await readdir(root, { withFileTypes: true });
    const attemptIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    for (const attemptId of attemptIds) {
      if (!isValidId(attemptId)) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `A reconciliation directory is not named by an attempt`);
      }
      const files = (await readdir(join(root, attemptId))).filter((name) => NUMBERED_FILE.test(name)).sort();
      const list = [];
      for (const [index, file] of files.entries()) {
        const expected = index + 1;
        const match = NUMBERED_FILE.exec(file);
        if (Number(match[1]) !== expected) {
          throw storeFailure(
            'InvalidRecord',
            'journal.record-invalid',
            `The reconciliation history of ${attemptId} skips a record`,
            { runId, attemptId },
          );
        }
        const receipt = await readJsonFileIfPresent(join(root, attemptId, file));
        if (receipt === null) continue;
        validateReceipt(receipt, `reconciliation(${runId},${attemptId},${expected})`);
        if (receipt.attempt.attemptId !== attemptId) {
          throw storeFailure(
            'ReceiptAttemptMismatch',
            'receipt.attempt-mismatch',
            `A reconciliation filed under ${attemptId} declares attempt ${receipt.attempt.attemptId}`,
            { runId, attemptId },
          );
        }
        list.push(receipt);
      }
      if (list.length > 0) state.reconciliations.set(attemptId, list);
    }
  }

  async loadReviews(runId, state) {
    const directory = this.reviewsRoot(runId);
    const files = (await readdir(directory)).filter((name) => NUMBERED_FILE.test(name)).sort();
    for (const [index, file] of files.entries()) {
      const expected = index + 1;
      if (Number(NUMBERED_FILE.exec(file)[1]) !== expected) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `The review history of ${runId} skips a record`);
      }
      const review = await readJsonFileIfPresent(join(directory, file));
      if (review === null) continue;
      validateReview(review, `review(${runId},${expected})`);
      state.reviews.push(review);
    }
  }

  async loadDecisions(runId, state) {
    const directory = this.decisionsRoot(runId);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
    for (const file of files) {
      const decisionId = file.slice(0, -'.json'.length);
      const decision = await readJsonFileIfPresent(join(directory, file));
      if (decision === null) continue;
      validateDecision(decision, `decision(${runId},${decisionId})`);
      if (decision.decisionId !== decisionId) {
        throw storeFailure(
          'InvalidRecord',
          'journal.record-invalid',
          `The decision filed under ${decisionId} declares ${decision.decisionId}`,
        );
      }
      state.decisions.set(decisionId, decision);
    }
  }

  async loadIntents(runId, state) {
    const directory = this.intentsRoot(runId);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
    for (const file of files) {
      const operationId = file.slice(0, -'.json'.length);
      const intent = await readJsonFileIfPresent(join(directory, file));
      if (intent === null) continue;
      validateIntent(intent, `intent(${runId},${operationId})`);
      if (intent.operationId !== operationId) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `An intent is filed under the wrong operationId`);
      }
      state.intents.set(operationId, intent);
    }
  }

  async loadProofs(runId, state) {
    const directory = this.proofsRoot(runId);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
    for (const file of files) {
      const operationId = file.slice(0, -'.json'.length);
      const proof = await readJsonFileIfPresent(join(directory, file));
      if (proof === null) continue;
      validateCommitProof(proof, `commit-proof(${runId},${operationId})`);
      if (proof.operationId !== operationId) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `A commit proof is filed under the wrong operationId`);
      }
      state.proofs.set(operationId, proof);
    }
  }

  async loadOrigins(runId, state) {
    const derived = new Map();
    const collect = (receipt) => {
      for (const artifact of producedContents(receipt)) {
        const current = derived.get(artifact.content) ?? [];
        derived.set(artifact.content, mergeAttempts([...current, receipt.attempt]));
      }
    };
    for (const receipt of state.receipts.values()) collect(receipt);
    for (const list of state.reconciliations.values()) for (const receipt of list) collect(receipt);
    state.origins = derived;

    const directory = this.originsRoot(runId);
    const files = (await readdir(directory)).filter((name) => ORIGIN_FILE.test(name)).sort();
    const filed = new Set();
    for (const file of files) {
      const content = `sha256:${ORIGIN_FILE.exec(file)[1]}`;
      filed.add(content);
      const stored = await readJsonFileIfPresent(join(directory, file));
      if (stored === null) continue;
      const expected = derived.get(content);
      if (!Array.isArray(stored) || expected === undefined) {
        throw storeFailure(
          'OriginIndexMismatch',
          'journal.origin-index',
          `The origin index of ${runId} names ${content}, which no receipt in this run produced`,
          { runId, content },
        );
      }
      for (const attempt of stored) validateAttempt(attempt, `origin(${content})`);
      const normalized = mergeAttempts(stored);
      if (canonicalize(normalized) !== canonicalize(expected)) {
        throw storeFailure(
          'OriginIndexMismatch',
          'journal.origin-index',
          `The origin index of ${runId} disagrees with the receipts for ${content}`,
          { runId, content },
        );
      }
    }
    for (const content of derived.keys()) {
      if (!filed.has(content)) {
        throw storeFailure(
          'OriginIndexMismatch',
          'journal.origin-index',
          `The origin index of ${runId} is missing an entry for ${content}`,
          { runId, content },
        );
      }
    }
  }

  // ---------------------------------------------------------------- transactions

  async recoverTransactions(runId) {
    const directory = this.transactionRoot(runId);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
    let recovered = 0;
    for (const file of files) {
      const txn = await readJsonFileIfPresent(join(directory, file));
      if (txn === null) continue;
      if (txn === null || typeof txn !== 'object' || Array.isArray(txn)) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `The pending transaction ${file} is not an object`);
      }
      if (txn.txnType !== TRANSACTION_TYPE || txn.version !== JOURNAL_VERSION || txn.runId !== runId) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `The pending transaction ${file} is not valid`);
      }
      if (!Array.isArray(txn.steps) || txn.steps.length === 0) {
        throw storeFailure('InvalidRecord', 'journal.record-invalid', `The pending transaction ${file} has no steps`);
      }
      await this.applyTransaction(runId, txn);
      await unlink(join(directory, file)).catch(() => {});
      recovered += 1;
    }
    if (recovered > 0) await syncDirectory(directory);
    return recovered;
  }

  async applyTransaction(runId, txn) {
    let appliedEvent = false;
    for (const step of txn.steps) {
      await this.applyStep(runId, step);
      if (step.stepType === 'Event') appliedEvent = true;
    }
    if (appliedEvent) await this.writeHead(runId);
  }

  async applyStep(runId, step) {
    if (step === null || typeof step !== 'object') {
      throw storeFailure('InvalidRecord', 'journal.record-invalid', 'A transaction step is not an object');
    }
    switch (step.stepType) {
      case 'Payload':
        await this.verifyPayloadOnDisk(step.digest);
        return;
      case 'Event': {
        validateEventRecord(step.event, `event(${runId},${step.event.seq})`, { runId });
        await this.writeRecordNoClobber(this.eventPath(runId, step.event.seq), step.event, 'EventConflict');
        return;
      }
      case 'Receipt': {
        validateReceipt(step.receipt, `receipt(${runId},${step.attemptId})`);
        await this.writeRecordNoClobber(this.receiptPath(runId, step.attemptId), step.receipt, 'ReceiptConflict');
        return;
      }
      case 'Reconciliation': {
        validateReceipt(step.receipt, `reconciliation(${runId},${step.attemptId},${step.index})`);
        await this.writeRecordNoClobber(
          this.reconciliationPath(runId, step.attemptId, step.index),
          step.receipt,
          'ReceiptConflict',
        );
        return;
      }
      case 'Review': {
        validateReview(step.review, `review(${runId},${step.index})`);
        await this.writeRecordNoClobber(this.reviewPath(runId, step.index), step.review, 'ReviewConflict');
        return;
      }
      case 'Decision': {
        validateDecision(step.decision, `decision(${runId},${step.decision.decisionId})`);
        await this.writeRecordNoClobber(
          this.decisionPath(runId, step.decision.decisionId),
          step.decision,
          'DecisionConflict',
        );
        return;
      }
      case 'Intent': {
        validateIntent(step.intent, `intent(${runId},${step.intent.operationId})`);
        await this.writeRecordNoClobber(this.intentPath(runId, step.intent.operationId), step.intent, 'IntentConflict');
        return;
      }
      case 'CommitProof': {
        validateCommitProof(step.proof, `commit-proof(${runId},${step.proof.operationId})`);
        await this.writeRecordNoClobber(this.proofPath(runId, step.proof.operationId), step.proof, 'CommitProofConflict');
        return;
      }
      case 'OriginIndex': {
        if (!isValidDigest(step.content)) {
          throw storeFailure('InvalidRecord', 'journal.record-invalid', 'An origin index step carries an invalid content');
        }
        if (!Array.isArray(step.attempts)) {
          throw storeFailure('InvalidRecord', 'journal.record-invalid', 'An origin index step carries no attempt list');
        }
        for (const attempt of step.attempts) validateAttempt(attempt, `origin(${step.content})`);
        await this.writeOriginIndex(runId, step.content, step.attempts);
        return;
      }
      default:
        throw storeFailure(
          'InvalidRecord',
          'journal.record-invalid',
          `The transaction step type ${JSON.stringify(step.stepType)} is unknown`,
        );
    }
  }

  async writeRecordNoClobber(path, value, conflictName) {
    const bytes = encodeRecord(value);
    const installed = await writeAtomicNoClobber(path, bytes);
    if (installed === 'exists') {
      const existingText = await readTextFileIfPresent(path);
      let existing = null;
      try {
        existing = existingText === null ? null : JSON.parse(existingText);
      } catch (error) {
        throw storeFailure(
          conflictName,
          'journal.record-conflict',
          `The journal record at this identity is not valid JSON: ${error.message}`,
          { path },
        );
      }
      if (existing === null || canonicalize(existing) !== canonicalize(value)) {
        throw storeFailure(
          conflictName,
          'journal.record-conflict',
          'An immutable journal record already exists at this identity with different content',
          { path },
        );
      }
    }
  }

  // The origin index grows with the run: it is a derived cache that is rebuilt
  // from the receipts on open. A write may only widen the stored list; a stored
  // entry that the new list does not contain is treated as tampering.
  async writeOriginIndex(runId, content, attempts) {
    const path = this.originPath(runId, content);
    const existing = await readJsonFileIfPresent(path);
    if (existing !== null) {
      if (!Array.isArray(existing)) {
        throw storeFailure('OriginIndexMismatch', 'journal.origin-index', `The origin index for ${content} is not a list`);
      }
      const stored = new Set(mergeAttempts(existing).map((attempt) => `${attemptKey(attempt)}@${attempt.planRevision}`));
      const widened = new Set(attempts.map((attempt) => `${attemptKey(attempt)}@${attempt.planRevision}`));
      for (const key of stored) {
        if (!widened.has(key)) {
          throw storeFailure(
            'OriginIndexMismatch',
            'journal.origin-index',
            `The new origin index for ${content} would drop an existing source`,
            { runId, content },
          );
        }
      }
      if (canonicalize(mergeAttempts(existing)) === canonicalize(attempts)) return;
    }
    await writeAtomicReplace(path, encodeRecord(attempts));
  }

  async writeHead(runId) {
    const directory = this.eventsRoot(runId);
    const files = (await readdir(directory)).filter((name) => EVENT_FILE.test(name)).sort();
    if (files.length === 0) return;
    const lastFile = files[files.length - 1];
    const last = await readJsonFileIfPresent(join(directory, lastFile));
    if (last === null) return;
    const head = { seq: last.seq, digest: canonicalDigest(last) };
    await writeAtomicReplace(this.headPath(runId), encodeRecord(head));
  }

  async commitTransaction(runId, eventInput, buildSteps) {
    const recovered = await this.recoverTransactions(runId);
    if (recovered > 0) await this.reloadRun(runId);
    const state = this.requireRun(runId);
    const seq = state.events.length + 1;
    const previous = state.eventDigests[state.events.length - 1];
    const event = this.composeEvent(runId, eventInput, seq, previous);
    const steps = await buildSteps(event);
    const transaction = {
      txnType: TRANSACTION_TYPE,
      version: JOURNAL_VERSION,
      txnId: `txn-${pad(seq)}`,
      runId,
      at: event.at,
      steps,
    };
    const path = this.transactionPath(runId, transaction.txnId);
    await writeAtomicNoClobber(path, encodeRecord(transaction));
    try {
      await this.applyTransaction(runId, transaction);
    } catch (error) {
      await this.reloadRun(runId).catch(() => {});
      throw error;
    }
    await unlink(path).catch(() => {});
    await syncDirectory(this.transactionRoot(runId));
    await this.reloadRun(runId);
    const committed = this.requireRun(runId);
    return { event: committed.events[seq - 1], steps };
  }

  composeEvent(runId, input, seq, previous) {
    const event = {
      runId,
      seq,
      eventId: input.eventId ?? `${runId}-e${pad(seq)}`,
      eventType: input.eventType,
      at: input.at ?? new Date().toISOString(),
      actorId: input.actorId,
      payload: input.payload,
    };
    if (input.taskId !== undefined) event.taskId = input.taskId;
    if (input.attemptId !== undefined) event.attemptId = input.attemptId;
    if (input.commandId !== undefined) event.commandId = input.commandId;
    if (previous !== undefined) event.previous = previous;
    validateEventRecord(event, `event(${runId},${seq})`, { runId });
    return event;
  }

  // ---------------------------------------------------------------- public API

  async openRun(runId) {
    this.assertOpen();
    if (!isValidId(runId)) {
      throw storeFailure('RunIdInvalid', 'journal.run-id', `${JSON.stringify(runId)} is not a valid run identifier`);
    }
    return this.enqueue(async () => {
      if (!this.runs.has(runId)) {
        await this.ensureRunDirectories(runId);
        this.runs.set(runId, createRunState(runId));
      }
      const state = this.runs.get(runId);
      return { runId, seq: state.events.length };
    });
  }

  async appendEvent(input) {
    this.assertOpen();
    if (!isValidId(input?.runId)) {
      throw storeFailure('RunIdInvalid', 'journal.run-id', 'appendEvent needs a valid runId');
    }
    return this.enqueue(async () => {
      this.requireRun(input.runId);
      const payloadDigest = await this.writePayload(input.payload);
      const { event } = await this.commitTransaction(
        input.runId,
        { ...input, payload: payloadDigest },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  async recordReceipt(attempt, receipt, options = {}) {
    this.assertOpen();
    validateAttempt(attempt, 'attempt');
    validateReceipt(receipt, 'receipt');
    if (canonicalize(receipt.attempt) !== canonicalize(attempt)) {
      throw storeFailure(
        'ReceiptAttemptMismatch',
        'receipt.attempt-mismatch',
        'The receipt is bound to a different attempt than the one it is filed under',
      );
    }
    return this.enqueue(async () => {
      const state = this.requireRun(attempt.runId);
      const existing = state.receipts.get(attempt.attemptId);
      if (existing !== undefined && canonicalize(existing) !== canonicalize(receipt)) {
        throw storeFailure(
          'ReceiptConflict',
          'receipt.conflict',
          `The attempt ${attempt.attemptId} already has a different terminal receipt`,
          { runId: attempt.runId, attemptId: attempt.attemptId },
        );
      }
      const payloadDigest = await this.writePayload(receipt);
      const originSteps = this.buildOriginSteps(attempt.runId, [receipt], [attempt]);
      const { event } = await this.commitTransaction(
        attempt.runId,
        {
          eventType: options.eventType ?? 'receipt',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          taskId: attempt.taskId,
          attemptId: attempt.attemptId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Receipt', attemptId: attempt.attemptId, receipt },
          ...originSteps,
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  async recordReconciliation(attempt, receipt, options = {}) {
    this.assertOpen();
    validateAttempt(attempt, 'attempt');
    validateReceipt(receipt, 'receipt');
    if (canonicalize(receipt.attempt) !== canonicalize(attempt)) {
      throw storeFailure(
        'ReceiptAttemptMismatch',
        'receipt.attempt-mismatch',
        'The reconciliation is bound to a different attempt than the one it is filed under',
      );
    }
    return this.enqueue(async () => {
      const state = this.requireRun(attempt.runId);
      if (!state.receipts.has(attempt.attemptId)) {
        throw storeFailure(
          'ReceiptNotFound',
          'receipt.not-found',
          `The attempt ${attempt.attemptId} has no terminal receipt to reconcile`,
          { runId: attempt.runId, attemptId: attempt.attemptId },
        );
      }
      const index = (state.reconciliations.get(attempt.attemptId) ?? []).length + 1;
      const payloadDigest = await this.writePayload(receipt);
      const originSteps = this.buildOriginSteps(attempt.runId, [receipt], [attempt]);
      const { event } = await this.commitTransaction(
        attempt.runId,
        {
          eventType: options.eventType ?? 'reconciliation',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          taskId: attempt.taskId,
          attemptId: attempt.attemptId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Reconciliation', attemptId: attempt.attemptId, index, receipt },
          ...originSteps,
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  async recordReview(review, options = {}) {
    this.assertOpen();
    validateReview(review, 'review');
    return this.enqueue(async () => {
      const state = this.requireRun(review.runId);
      if (review.subject !== this.computeReviewSubject(review)) {
        throw storeFailure(
          'InvalidRecord',
          'journal.record-invalid',
          'The review subject digest does not match its own run, task, gate, policy, subjects and evidence',
        );
      }
      const index = state.reviews.length + 1;
      const payloadDigest = await this.writePayload(review);
      const { event } = await this.commitTransaction(
        review.runId,
        {
          eventType: options.eventType ?? 'review',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          taskId: review.taskId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Review', index, review },
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  // The review subject is the frozen protocol digest; it is recomputed here so a
  // review cannot be filed with a subject that does not describe its own inputs.
  computeReviewSubject(review) {
    return computeDecisionSubject({
      runId: review.runId,
      taskId: review.taskId,
      gateId: review.gateId,
      policy: review.policy,
      subjects: review.subjects,
      evidence: review.evidence,
    });
  }

  async recordDecision(decision, options = {}) {
    this.assertOpen();
    validateDecision(decision, 'decision');
    return this.enqueue(async () => {
      const state = this.requireRun(decision.runId);
      const existing = state.decisions.get(decision.decisionId);
      if (existing !== undefined && canonicalize(existing) !== canonicalize(decision)) {
        throw storeFailure(
          'DecisionConflict',
          'decision.conflict',
          `The decision ${decision.decisionId} is already recorded with different content`,
        );
      }
      const payloadDigest = await this.writePayload(decision);
      const { event } = await this.commitTransaction(
        decision.runId,
        {
          eventType: options.eventType ?? 'decision',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          taskId: decision.taskId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Decision', decision },
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  async recordIntent(intent, options = {}) {
    this.assertOpen();
    validateIntent(intent, 'intent');
    const runId = options.runId;
    if (!isValidId(runId)) {
      throw storeFailure('RunIdInvalid', 'journal.run-id', 'recordIntent needs a valid runId');
    }
    return this.enqueue(async () => {
      const state = this.requireRun(runId);
      const existing = state.intents.get(intent.operationId);
      if (existing !== undefined && canonicalize(existing) !== canonicalize(intent)) {
        throw storeFailure(
          'IntentConflict',
          'intent.conflict',
          `The intent ${intent.operationId} is already recorded with different content`,
        );
      }
      for (const other of state.intents.values()) {
        if (other.attemptId === intent.attemptId && other.operationId !== intent.operationId) {
          throw storeFailure(
            'IntentConflict',
            'intent.conflict',
            `The attempt ${intent.attemptId} already owns the operation ${other.operationId}; one attempt cannot start a second write`,
            { attemptId: intent.attemptId },
          );
        }
      }
      const payloadDigest = await this.writePayload(intent);
      const { event } = await this.commitTransaction(
        runId,
        {
          eventType: options.eventType ?? 'intent',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          attemptId: intent.attemptId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'Intent', intent },
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  async recordCommitProof(proof, options = {}) {
    this.assertOpen();
    validateCommitProof(proof, 'commit-proof');
    return this.enqueue(async () => {
      const state = this.requireRun(options.runId);
      const intent = state.intents.get(proof.operationId);
      if (intent === undefined) {
        throw storeFailure(
          'IntentMissing',
          'intent.missing',
          `The commit proof ${proof.operationId} has no persisted intent`,
          { operationId: proof.operationId },
        );
      }
      if (intent.request !== proof.request) {
        throw storeFailure(
          'CommitProofConflict',
          'commit-proof.conflict',
          `The commit proof ${proof.operationId} does not describe the persisted intent request`,
          { operationId: proof.operationId },
        );
      }
      const existing = state.proofs.get(proof.operationId);
      if (existing !== undefined && canonicalize(existing) !== canonicalize(proof)) {
        throw storeFailure(
          'CommitProofConflict',
          'commit-proof.conflict',
          `The commit proof ${proof.operationId} is already recorded with different content`,
        );
      }
      const payloadDigest = await this.writePayload(proof);
      const { event } = await this.commitTransaction(
        options.runId,
        {
          eventType: options.eventType ?? 'commit-proof',
          actorId: options.actorId,
          at: options.at,
          commandId: options.commandId,
          attemptId: intent.attemptId,
          payload: payloadDigest,
        },
        async (event) => [
          { stepType: 'Payload', digest: payloadDigest },
          { stepType: 'CommitProof', proof },
          { stepType: 'Event', event },
        ],
      );
      return event;
    });
  }

  buildOriginSteps(runId, receipts, attempts) {
    const state = this.requireRun(runId);
    const updates = new Map();
    for (const receipt of receipts) {
      for (const artifact of producedContents(receipt)) {
        const current = updates.get(artifact.content) ?? state.origins.get(artifact.content) ?? [];
        updates.set(artifact.content, mergeAttempts([...current, ...attempts]));
      }
    }
    return [...updates.entries()]
      .sort((left, right) => (left[0] < right[0] ? -1 : 1))
      .map(([content, attemptList]) => ({ stepType: 'OriginIndex', content, attempts: attemptList }));
  }

  async readEvents(runId, afterSeq) {
    this.assertOpen();
    if (!isSafeUInt(afterSeq)) {
      throw storeFailure('InvalidRecord', 'journal.record-invalid', 'afterSeq must be a non-negative safe integer');
    }
    const state = this.requireRun(runId);
    return state.events.filter((event) => event.seq > afterSeq).map((event) => structuredClone(event));
  }

  async readReceipt(attempt) {
    this.assertOpen();
    validateAttempt(attempt, 'attempt');
    const state = this.requireRun(attempt.runId);
    const base = state.receipts.get(attempt.attemptId);
    if (base === undefined) {
      throw storeFailure(
        'ReceiptNotFound',
        'receipt.not-found',
        `No receipt is recorded for the attempt ${attempt.attemptId}`,
        { runId: attempt.runId, attemptId: attempt.attemptId },
      );
    }
    if (base.attempt.taskId !== attempt.taskId || base.attempt.planRevision !== attempt.planRevision) {
      throw storeFailure(
        'ReceiptAttemptMismatch',
        'receipt.attempt-mismatch',
        `The receipt for ${attempt.attemptId} belongs to task ${base.attempt.taskId} at plan revision ${base.attempt.planRevision}`,
        { runId: attempt.runId, attemptId: attempt.attemptId },
      );
    }
    const merged = structuredClone(base);
    delete merged.reconciliation;
    const history = state.reconciliations.get(attempt.attemptId) ?? [];
    if (history.length > 0) {
      const latest = history[history.length - 1];
      if (latest.reconciliation !== undefined) merged.reconciliation = structuredClone(latest.reconciliation);
      else if (base.reconciliation !== undefined) merged.reconciliation = structuredClone(base.reconciliation);
    } else if (base.reconciliation !== undefined) {
      merged.reconciliation = structuredClone(base.reconciliation);
    }
    return merged;
  }

  async receiptHistory(attempt) {
    this.assertOpen();
    validateAttempt(attempt, 'attempt');
    const state = this.requireRun(attempt.runId);
    const base = state.receipts.get(attempt.attemptId);
    const history = state.reconciliations.get(attempt.attemptId) ?? [];
    return {
      result: base === undefined ? null : structuredClone(base),
      reconciliations: history.map((receipt) => structuredClone(receipt)),
    };
  }

  async origins(content, options = {}) {
    this.assertOpen();
    if (!isValidDigest(content)) {
      throw storeFailure('PayloadInvalid', 'journal.payload-invalid', `${JSON.stringify(content)} is not a digest`);
    }
    if (options.runId !== undefined) {
      const state = this.requireRun(options.runId);
      return (state.origins.get(content) ?? []).map((attempt) => structuredClone(attempt));
    }
    const collected = [];
    for (const state of this.runs.values()) {
      collected.push(...(state.origins.get(content) ?? []));
    }
    return mergeAttempts(collected);
  }

  async listReviews(runId) {
    this.assertOpen();
    return this.requireRun(runId).reviews.map((review) => structuredClone(review));
  }

  async latestReview(runId, taskId, gateId) {
    this.assertOpen();
    const state = this.requireRun(runId);
    for (let index = state.reviews.length - 1; index >= 0; index -= 1) {
      const review = state.reviews[index];
      if (review.taskId === taskId && review.gateId === gateId) return structuredClone(review);
    }
    return null;
  }

  async listDecisions(runId) {
    this.assertOpen();
    const state = this.requireRun(runId);
    return [...state.decisions.values()]
      .map((decision) => structuredClone(decision))
      .sort((left, right) => (left.decisionId < right.decisionId ? -1 : 1));
  }

  async readDecision(runId, decisionId) {
    this.assertOpen();
    if (!isValidId(decisionId)) {
      throw storeFailure('InvalidRecord', 'journal.record-invalid', `${JSON.stringify(decisionId)} is not an identifier`);
    }
    const state = this.requireRun(runId);
    const decision = state.decisions.get(decisionId);
    if (decision === undefined) {
      throw storeFailure(
        'DecisionNotFound',
        'decision.not-found',
        `No decision ${decisionId} is recorded in ${runId}`,
        { runId, decisionId },
      );
    }
    return structuredClone(decision);
  }

  async readIntent(runId, operationId) {
    this.assertOpen();
    const state = this.requireRun(runId);
    const intent = state.intents.get(operationId);
    if (intent === undefined) {
      throw storeFailure(
        'IntentMissing',
        'intent.missing',
        `No intent ${operationId} is recorded in ${runId}`,
        { runId, operationId },
      );
    }
    return structuredClone(intent);
  }

  async readCommitProof(runId, operationId) {
    this.assertOpen();
    const state = this.requireRun(runId);
    const proof = state.proofs.get(operationId);
    if (proof === undefined) {
      throw storeFailure(
        'CommitProofMissing',
        'commit-proof.missing',
        `No commit proof ${operationId} is recorded in ${runId}`,
        { runId, operationId },
      );
    }
    return structuredClone(proof);
  }

  async runIds() {
    this.assertOpen();
    return [...this.runs.keys()].sort();
  }

  async close() {
    this.closed = true;
    this.runs.clear();
  }
}

export async function createJournalStore(options = {}) {
  const root = options.root;
  if (typeof root !== 'string' || root.length === 0) {
    throw storeFailure('StoreRoot', 'storage.root', 'createJournalStore needs a non-empty root directory');
  }
  await mkdir(join(root, 'journal', 'runs'), { recursive: true });
  await mkdir(join(root, 'journal', 'payloads'), { recursive: true });
  const store = new JournalStore(root);
  await store.load();
  return store;
}

export { attemptKey, mergeAttempts, producedContents };
