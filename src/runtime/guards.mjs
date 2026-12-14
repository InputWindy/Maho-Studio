// Closed-object guards for the host control-plane values the scheduler accepts.
//
// Every guard mirrors src/runtime/host-v1.d.ts and src/core/protocol-v1.d.ts.
// Executor output is untrusted: an Outcome is checked against the operator contract with the
// core's own `checkOutputs`, so a plugin cannot widen a port set or smuggle an
// Error diagnostic into a successful answer.

import { checkOutputs, validate } from '../core/validators.mjs';
import { OUTCOME_STATUS_TYPES, RECONCILIATION_STATUS_TYPES, VERDICT_TYPES } from '../core/constants.mjs';
import { CODES } from './codes.mjs';
import { fail, ok, rejected } from './errors.mjs';
import {
  assertArtifactList,
  assertArtifactRef,
  assertArray,
  assertDiagnosticList,
  assertDigest,
  assertExact,
  assertId,
  assertIdSet,
  assertObject,
  assertOneOf,
  assertProvider,
  assertRef,
  assertText,
  assertTime,
  assertUInt,
} from './fields.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export function checkCommand(value, path = '$command') {
  assertExact(value, ['commandId', 'runId', 'expectedSeq'], [], path);
  assertId(value.commandId, `${path}.commandId`);
  assertId(value.runId, `${path}.runId`);
  assertUInt(value.expectedSeq, `${path}.expectedSeq`);
  return value;
}

export function checkGrant(value, path = '$grant') {
  assertExact(value, ['grantId', 'runId', 'taskId', 'provider', 'subject', 'permissions', 'expiresAt', 'issuerId'], [], path);
  assertId(value.grantId, `${path}.grantId`);
  assertId(value.runId, `${path}.runId`);
  assertId(value.taskId, `${path}.taskId`);
  assertProvider(value.provider, `${path}.provider`);
  assertDigest(value.subject, `${path}.subject`);
  assertIdSet(value.permissions, `${path}.permissions`);
  assertTime(value.expiresAt, `${path}.expiresAt`);
  assertId(value.issuerId, `${path}.issuerId`);
  return value;
}

export function checkDecision(value, path = '$decision') {
  assertExact(
    value,
    ['runId', 'taskId', 'decisionId', 'gateId', 'subject', 'policy', 'verdictType', 'reviewerId', 'evidence'],
    ['replaces'],
    path,
  );
  assertId(value.runId, `${path}.runId`);
  assertId(value.taskId, `${path}.taskId`);
  assertId(value.decisionId, `${path}.decisionId`);
  assertId(value.gateId, `${path}.gateId`);
  assertDigest(value.subject, `${path}.subject`);
  assertDigest(value.policy, `${path}.policy`);
  assertOneOf(value.verdictType, VERDICT_TYPES, `${path}.verdictType`);
  assertId(value.reviewerId, `${path}.reviewerId`);
  assertArtifactList(value.evidence, `${path}.evidence`);
  if (hasOwn.call(value, 'replaces')) assertId(value.replaces, `${path}.replaces`);
  return value;
}

export function checkProposal(value, path = '$proposal') {
  assertExact(value, ['runId', 'baseRevision', 'add', 'supersede', 'rationale', 'evidence'], [], path);
  assertId(value.runId, `${path}.runId`);
  assertUInt(value.baseRevision, `${path}.baseRevision`);
  assertArray(value.add, `${path}.add`);
  for (const [index, task] of value.add.entries()) {
    assertObject(task, `${path}.add[${index}]`);
    assertId(task.taskId, `${path}.add[${index}].taskId`);
  }
  assertIdSet(value.supersede, `${path}.supersede`);
  assertText(value.rationale, `${path}.rationale`);
  assertArtifactList(value.evidence, `${path}.evidence`);
  return value;
}

export function checkValue(contracts, value, path = '$value') {
  const result = validate(contracts, value);
  if (result.statusType === 'Rejected') {
    fail(CODES.checkpointType, `${path} is not a value declared by the contract set`, {
      diagnostics: result.diagnostics,
    });
  }
  return value;
}

function assertOutputPayload(value, path, required, optional) {
  assertExact(value, required, optional, path);
  assertObject(value.outputs, `${path}.outputs`);
  for (const [name, output] of Object.entries(value.outputs)) {
    assertId(name, `${path}.outputs key`);
    assertObject(output, `${path}.outputs.${name}`);
  }
  assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
  if (hasOwn.call(value, 'proposal')) checkProposal(value.proposal, `${path}.proposal`);
  return value;
}

function assertGap(value, path) {
  assertExact(value, ['need', 'acceptance'], [], path);
  assertObject(value.need, `${path}.need`);
  assertExact(value.need, ['operator', 'features'], ['pin'], `${path}.need`);
  assertRef(value.need.operator, `${path}.need.operator`);
  assertIdSet(value.need.features, `${path}.need.features`);
  if (hasOwn.call(value.need, 'pin')) assertProvider(value.need.pin, `${path}.need.pin`);
  assertArtifactRef(value.acceptance, `${path}.acceptance`);
  return value;
}

function assertArtifactListField(value, path) {
  assertArray(value, path);
  for (const [index, artifact] of value.entries()) assertArtifactRef(artifact, `${path}[${index}]`);
  return value;
}

// checkOutcome(operator, contracts, value) -> Result<Outcome>
//
// The operator definition is the contract the answer is measured against; the
// contracts let the core resolve value types for the output ports. `Produced`
// and `Applied.output` are re-checked with the core's `checkOutputs`, which also
// refuses a successful answer that carries an Error diagnostic.
export function checkOutcome(operator, contracts, value, path = '$outcome') {
  try {
    assertObject(value, path);
    assertOneOf(value.statusType, OUTCOME_STATUS_TYPES, `${path}.statusType`);
    switch (value.statusType) {
      case 'Produced':
        assertOutputPayload(value, path, ['statusType', 'outputs', 'diagnostics'], ['proposal', 'artifacts']);
        break;
      case 'Applied':
        assertExact(value, ['statusType', 'proof'], ['artifacts', 'output'], path);
        checkCommitProof(value.proof, `${path}.proof`);
        if (hasOwn.call(value, 'output')) {
          assertOutputPayload(value.output, `${path}.output`, ['outputs', 'diagnostics'], ['proposal']);
        }
        break;
      case 'Suspended':
        assertExact(value, ['statusType', 'diagnostics'], ['artifacts', 'checkpoint', 'gap'], path);
        assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
        if (hasOwn.call(value, 'checkpoint')) checkValue(contracts, value.checkpoint, `${path}.checkpoint`);
        if (hasOwn.call(value, 'gap')) assertGap(value.gap, `${path}.gap`);
        break;
      default:
        assertExact(value, ['statusType', 'diagnostics'], ['artifacts'], path);
        assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
        break;
    }
    if (hasOwn.call(value, 'artifacts')) assertArtifactListField(value.artifacts, `${path}.artifacts`);

    if (value.statusType === 'Produced') {
      const outputs = value.proposal === undefined
        ? { outputs: value.outputs, diagnostics: value.diagnostics }
        : { outputs: value.outputs, diagnostics: value.diagnostics, proposal: value.proposal };
      const checked = checkOutputs(operator, outputs, contracts);
      if (checked.statusType === 'Rejected') {
        return rejected(CODES.outputInvalid, checked.diagnostics[0].message, { diagnostics: checked.diagnostics });
      }
    }
    if (value.statusType === 'Applied' && hasOwn.call(value, 'output')) {
      const output = value.output;
      const outputs = output.proposal === undefined
        ? { outputs: output.outputs, diagnostics: output.diagnostics }
        : { outputs: output.outputs, diagnostics: output.diagnostics, proposal: output.proposal };
      const checked = checkOutputs(operator, outputs, contracts);
      if (checked.statusType === 'Rejected') {
        return rejected(CODES.outputInvalid, checked.diagnostics[0].message, { diagnostics: checked.diagnostics });
      }
    }
    return ok(value);
  } catch (error) {
    if (error.name === 'RuntimeError') {
      return {
        statusType: 'Rejected',
        diagnostics: [
          { code: error.code, severityType: 'Error', message: error.message },
          ...(Array.isArray(error.diagnostics) ? error.diagnostics : []),
        ],
      };
    }
    throw error;
  }
}

function checkCommitProof(value, path) {
  assertExact(value, ['operationId', 'request', 'revision', 'evidence'], [], path);
  assertId(value.operationId, `${path}.operationId`);
  assertDigest(value.request, `${path}.request`);
  assertId(value.revision, `${path}.revision`);
  assertArtifactRef(value.evidence, `${path}.evidence`);
  return value;
}

export function checkReconciliation(contracts, value, path = '$reconciliation') {
  try {
    assertObject(value, path);
    assertOneOf(value.statusType, RECONCILIATION_STATUS_TYPES, `${path}.statusType`);
    switch (value.statusType) {
      case 'Applied':
        assertExact(value, ['statusType', 'proof'], ['artifacts', 'output'], path);
        checkCommitProof(value.proof, `${path}.proof`);
        if (hasOwn.call(value, 'output')) {
          assertOutputPayload(value.output, `${path}.output`, ['outputs', 'diagnostics'], ['proposal']);
        }
        break;
      case 'NotApplied':
        assertExact(value, ['statusType', 'operationId', 'request', 'evidence'], ['artifacts'], path);
        assertId(value.operationId, `${path}.operationId`);
        assertDigest(value.request, `${path}.request`);
        assertArtifactRef(value.evidence, `${path}.evidence`);
        break;
      default:
        assertExact(value, ['statusType', 'diagnostics'], ['artifacts'], path);
        assertDiagnosticList(value.diagnostics, `${path}.diagnostics`);
        break;
    }
    if (hasOwn.call(value, 'artifacts')) assertArtifactListField(value.artifacts, `${path}.artifacts`);
    return ok(value);
  } catch (error) {
    if (error.name === 'RuntimeError') {
      return {
        statusType: 'Rejected',
        diagnostics: [
          { code: error.code, severityType: 'Error', message: error.message },
          ...(Array.isArray(error.diagnostics) ? error.diagnostics : []),
        ],
      };
    }
    throw error;
  }
}

// The review request and the decision share one subject digest; the scheduler
// recomputes it from the task's currently resolved inputs, never from what the
// caller claims.
export function checkReview(value, path = '$review') {
  assertExact(value, ['runId', 'taskId', 'gateId', 'policy', 'subjects', 'subject', 'evidence'], [], path);
  assertId(value.runId, `${path}.runId`);
  assertId(value.taskId, `${path}.taskId`);
  assertId(value.gateId, `${path}.gateId`);
  assertDigest(value.policy, `${path}.policy`);
  assertArray(value.subjects, `${path}.subjects`);
  for (const [index, subject] of value.subjects.entries()) {
    assertObject(subject, `${path}.subjects[${index}]`);
  }
  assertDigest(value.subject, `${path}.subject`);
  assertArtifactList(value.evidence, `${path}.evidence`);
  return value;
}

export function checkRunView(value, path = '$runView') {
  assertExact(value, ['runId', 'revision', 'seq', 'statusType', 'tasks', 'remaining'], [], path);
  assertId(value.runId, `${path}.runId`);
  assertUInt(value.revision, `${path}.revision`);
  assertUInt(value.seq, `${path}.seq`);
  assertOneOf(value.statusType, ['Open', 'Stopping', 'Closed'], `${path}.statusType`);
  assertObject(value.tasks, `${path}.tasks`);
  assertObject(value.remaining, `${path}.remaining`);
  return value;
}
