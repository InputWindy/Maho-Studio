// Checkpoint compatibility.
//
// A checkpoint is only a resumable context while the five conditions that
// produced it still hold: the operator contract, the provider, the resolved
// inputs, the host environment and the checkpoint's own type. RUN_SEMANTICS.md
// section 2 forbids resuming a damaged or stale checkpoint, so the fingerprint
// is computed from exactly those five values and nothing else - a graph revision
// change alone never invalidates it, because an appended node does not change
// what this attempt consumed.

import { canonicalDigest } from '../core/canonical.mjs';

export const CHECKPOINT_MISMATCH_TYPES = Object.freeze([
  'Contract',
  'Provider',
  'Inputs',
  'Environment',
  'CheckpointType',
]);

export function checkpointComponents({ operator, provider, inputsDigest, environment, checkpointType }) {
  return {
    contract: canonicalDigest(operator),
    provider: canonicalDigest(provider),
    inputs: inputsDigest,
    environment,
    checkpointType: canonicalDigest(checkpointType),
  };
}

export function checkpointFingerprint(components) {
  return canonicalDigest({
    contract: components.contract,
    provider: components.provider,
    inputs: components.inputs,
    environment: components.environment,
    checkpointType: components.checkpointType,
  });
}

export function describeCheckpoint({ operator, provider, inputsDigest, environment, checkpoint, attemptId }) {
  const components = checkpointComponents({
    operator,
    provider,
    inputsDigest,
    environment,
    checkpointType: checkpoint.type,
  });
  return {
    attemptId: attemptId ?? null,
    fingerprint: checkpointFingerprint(components),
    components,
    value: checkpoint,
  };
}

// compareCheckpoint(stored, current) compares the two component records field by
// field so the diagnostic can name every drifted condition, not only the first.
export function compareCheckpoint(stored, current) {
  const mismatchTypes = [];
  if (stored.contract !== current.contract) mismatchTypes.push('Contract');
  if (stored.provider !== current.provider) mismatchTypes.push('Provider');
  if (stored.inputs !== current.inputs) mismatchTypes.push('Inputs');
  if (stored.environment !== current.environment) mismatchTypes.push('Environment');
  if (stored.checkpointType !== current.checkpointType) mismatchTypes.push('CheckpointType');
  return { compatible: mismatchTypes.length === 0, mismatchTypes };
}
