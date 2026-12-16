// Independent judgement over the evidence a render experiment produced.
//
// The runner can be wrong in ways the runner cannot see: a cached frame whose
// bytes were replaced, a condition table with one observation missing, a frame
// rendered while the colour management had drifted. This module therefore
// re-derives the expected table from the *declaration* and checks every recorded
// frame against it, from bytes on disk upwards. It never asks the render process
// whether the render was fine.
//
// Everything here is pure except the byte reads: no process, no Blender.
//
// The two drift domains are distinct by construction:
//   FixedConditionDrift   the pinned render state moved (resolution, sampling,
//                         engine, device, colour management, file format);
//   FixedConditionDrift   with detailType "CameraTransformDrift" the original
//                         observation matrix moved. A moved camera is not a new
//                         viewpoint, it is a broken controlled experiment.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';

import { canonicalDigest, DIGEST_REGEX } from '../../../sdk/index.mjs';

import {
  COMPARISON_VALIDITY_TYPES,
  EXECUTION_MODE_TYPES,
  FAILURE_CODES,
  expandConditionTable,
  computeFixedConditionsDigest,
  validateRenderExperimentSpec,
} from './experiment_schema.mjs';

export const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Only numeric colour/geometry data and the original raster are eligible for
// review and cache hits. Blender text, EXIF, profiles and opaque ancillary data
// can carry host paths even when the file digest is accurate.
const frameChunks = new Map(Object.entries({
  IHDR: 13, IEND: 0, cHRM: 32, gAMA: 4, sRGB: 1, sBIT: 4,
  pHYs: 9, oFFs: 9, cICP: 4, mDCV: 24, cLLI: 8,
}));

function safeFrameChunks(bytes) {
  let offset = PNG_SIGNATURE.length;
  let hasPixels = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const tag = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + size + 12;
    if (end > bytes.length || (offset === 8) !== (tag === 'IHDR')) return false;
    if (tag === 'IDAT') hasPixels ||= size > 0;
    else if (frameChunks.get(tag) !== size) return false;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    if (tag === 'IEND') return hasPixels && end === bytes.length;
    offset = end;
  }
  return false;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A failure entry with a shape every consumer can rely on. */
export function failure(code, subjectType, subject, message, extra = {}) {
  return {
    code,
    severityType: 'Error',
    subjectType,
    subject,
    message,
    detailType: extra.detailType ?? null,
    conditionKey: extra.conditionKey ?? null,
  };
}

function normalizeFailure(entry) {
  return {
    code: typeof entry.code === 'string' && entry.code.length > 0 ? entry.code : FAILURE_CODES.resultDocumentInvalid,
    severityType: entry.severityType === 'Warning' ? 'Warning' : 'Error',
    subjectType: typeof entry.subjectType === 'string' ? entry.subjectType : 'Experiment',
    subject: typeof entry.subject === 'string' ? entry.subject : 'experiment',
    message: typeof entry.message === 'string' ? entry.message : 'no message was recorded',
    detailType: typeof entry.detailType === 'string' ? entry.detailType : null,
    conditionKey: typeof entry.conditionKey === 'string' ? entry.conditionKey : null,
  };
}

/**
 * Read the bytes of a frame and describe them.
 *
 * The description is taken from the file itself, never from metadata a process
 * wrote about it: the PNG signature, the IHDR dimensions and the terminating
 * IEND chunk are the file's own claims.
 */
export function readPngSummary(path) {
  const empty = {
    exists: false,
    path,
    bytes: 0,
    sha256: null,
    pngSignatureValid: false,
    width: null,
    height: null,
    bitDepth: null,
    colorType: null,
    interlace: null,
    iendPresent: false,
    safeChunks: false,
  };
  if (typeof path !== 'string' || path.length === 0) return empty;
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return empty;
  }
  const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const pngSignatureValid = bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((value, index) => bytes[index] === value);
  let width = null;
  let height = null;
  let bitDepth = null;
  let colorType = null;
  let interlace = null;
  if (bytes.length >= 33 && bytes.subarray(12, 16).toString('latin1') === 'IHDR') {
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
    bitDepth = bytes[24];
    colorType = bytes[25];
    interlace = bytes[28];
  }
  const iendPresent = bytes.length >= 12 && bytes.subarray(bytes.length - 8, bytes.length - 4).toString('latin1') === 'IEND';
  const safeChunks = pngSignatureValid && safeFrameChunks(bytes);
  return { exists: true, path, bytes: bytes.length, sha256, pngSignatureValid, width, height, bitDepth, colorType, interlace, iendPresent, safeChunks };
}

/**
 * Check one recorded frame against the bytes on disk and the declared resolution.
 *
 * This is the function the runner and the auditor share, so a frame accepted for
 * reuse is held to exactly the standard a freshly rendered frame is held to.
 */
export function inspectFrameEvidence(record, expectedResolution) {
  const failures = [];
  const subject = typeof record?.conditionKey === 'string' ? record.conditionKey : String(record?.framePath ?? 'frame');
  const conditionKey = typeof record?.conditionKey === 'string' ? record.conditionKey : null;
  const summary = readPngSummary(record?.framePath);
  if (!summary.exists) {
    failures.push(failure(FAILURE_CODES.missingFrame, 'Frame', subject, 'the recorded frame file does not exist', { conditionKey }));
    return { summary: null, failures };
  }
  if (!summary.pngSignatureValid) {
    failures.push(failure(FAILURE_CODES.frameInvalid, 'Frame', subject, 'the frame bytes do not start with the PNG signature', { conditionKey }));
  } else if (!summary.safeChunks) {
    failures.push(failure(FAILURE_CODES.frameInvalid, 'Frame', subject, 'unsafe PNG metadata or invalid chunk structure', { conditionKey }));
  }
  if (summary.width === null || summary.height === null) {
    failures.push(failure(FAILURE_CODES.frameInvalid, 'Frame', subject, 'the frame bytes carry no readable IHDR header', { conditionKey }));
  }
  if (summary.sha256 !== record?.frameSha256) {
    failures.push(
      failure(FAILURE_CODES.frameInvalid, 'Frame', subject, `the frame bytes hash to ${String(summary.sha256)} instead of the recorded ${String(record?.frameSha256)}`, {
        conditionKey,
      }),
    );
  }
  if (summary.bytes !== record?.frameBytes) {
    failures.push(
      failure(FAILURE_CODES.frameInvalid, 'Frame', subject, `the frame is ${summary.bytes} bytes instead of the recorded ${String(record?.frameBytes)}`, { conditionKey }),
    );
  }
  if (!summary.iendPresent) {
    failures.push(failure(FAILURE_CODES.frameInvalid, 'Frame', subject, 'the PNG is truncated: it has no terminating IEND chunk', { conditionKey }));
  }
  if (expectedResolution !== undefined && expectedResolution !== null) {
    if (summary.width !== expectedResolution.width || summary.height !== expectedResolution.height) {
      failures.push(
        failure(
          FAILURE_CODES.frameInvalid,
          'Frame',
          subject,
          `the frame is ${String(summary.width)}x${String(summary.height)} instead of the fixed ${expectedResolution.width}x${expectedResolution.height}`,
          { conditionKey },
        ),
      );
    }
  }
  return { summary, failures };
}

/** Structural difference between two fixed-condition documents. */
export function diffFixedConditions(declared, observed) {
  const drifts = [];
  const present = observed === undefined || observed === null ? {} : observed;
  const walk = (path, left) => {
    if (isPlainObject(left)) {
      for (const key of Object.keys(left)) walk(path === '' ? key : `${path}.${key}`, left[key]);
      return;
    }
    const right = path === '' ? present : path.split('.').reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), present);
    if (typeof left === 'number' && typeof right === 'number') {
      const scale = Math.max(1, Math.abs(left), Math.abs(right));
      if (Math.abs(left - right) > 1e-9 * scale) drifts.push({ path, declared: left, observed: right });
      return;
    }
    if (left !== right) drifts.push({ path, declared: left === undefined ? null : left, observed: right === undefined ? null : right });
  };
  if (!isPlainObject(declared)) return drifts;
  for (const key of Object.keys(declared)) walk(key, declared[key]);
  return drifts;
}

function valuesEqual(left, right) {
  if (typeof left === 'number' && typeof right === 'number') {
    const scale = Math.max(1, Math.abs(left), Math.abs(right));
    return Math.abs(left - right) <= 1e-6 * scale;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => valuesEqual(value, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && valuesEqual(left[key], right[key]));
  }
  return left === right;
}

/**
 * Audit one result document against the experiment declaration.
 *
 * The auditor recomputes the condition table, the fixed-condition identity and
 * the frame bytes, then answers `Valid` only when nothing was found to be
 * missing, unapplied, drifted or fabricated. `failures[]` is the precise reason
 * list; `checks[]` records the passes so a green result is inspectable too.
 */
export function auditExperimentResult(result, options = {}) {
  const spec = validateRenderExperimentSpec(options.spec);
  const table = expandConditionTable(spec);
  const fixedConditionsDigest = computeFixedConditionsDigest(spec.fixedConditions);
  const failures = [];
  const checks = [];
  const failureKeys = new Set();
  const addFailure = (entry) => {
    const key = `${entry.code}|${entry.detailType ?? ''}|${entry.conditionKey ?? ''}|${entry.subject}`;
    if (failureKeys.has(key)) return;
    failureKeys.add(key);
    failures.push(entry);
  };
  const addCheck = (code, subject, passed, message) => {
    checks.push({ code, subject, statusType: passed ? 'Passed' : 'Failed', message });
  };

  if (!isPlainObject(result)) {
    addFailure(failure(FAILURE_CODES.resultDocumentInvalid, 'Experiment', 'result', 'the result document is not an object'));
    return { comparisonValidityType: 'Invalid', failures, checks };
  }

  for (const entry of Array.isArray(result.failures) ? result.failures : []) {
    if (!isPlainObject(entry)) continue;
    const normalized = normalizeFailure(entry);
    if (normalized.severityType === 'Error') addFailure(normalized);
  }

  // 1. The source revision: locked before the run, unchanged after it.
  const baseline = isPlainObject(result.sourceBaseline) ? result.sourceBaseline : null;
  if (baseline === null) {
    addFailure(failure(FAILURE_CODES.sourceDigestMismatch, 'Source', spec.sourceBlendPath, 'the result records no source baseline at all'));
  } else {
    const beforeMatches = baseline.observedSha256Before === spec.expectedSourceSha256;
    addCheck('SourceLockedBeforeRun', 'source', beforeMatches, beforeMatches ? 'the run opened the declared source revision' : `the run opened ${String(baseline.observedSha256Before)}`);
    if (!beforeMatches) {
      addFailure(failure(FAILURE_CODES.sourceDigestMismatch, 'Source', spec.sourceBlendPath, 'the source digest at the start of the run was not the declared digest'));
    }
    const afterMatches = baseline.observedSha256After === spec.expectedSourceSha256;
    addCheck('SourceUnchangedAfterRun', 'source', afterMatches, afterMatches ? 'the source bytes are unchanged' : `the source ended as ${String(baseline.observedSha256After)}`);
    if (!afterMatches) {
      addFailure(failure(FAILURE_CODES.sourceMutated, 'Source', spec.sourceBlendPath, 'the source bytes changed during the experiment; the comparison is not against one baseline'));
    }
  }

  // 2. The pinned half of the experiment: declared, observed, and identical.
  const observedFixed = result.fixedConditionsObserved;
  if (!isPlainObject(observedFixed)) {
    addFailure(
      failure(FAILURE_CODES.fixedConditionObservationMissing, 'FixedCondition', 'fixedConditions', 'the run recorded no observed fixed conditions, so nothing proves the lock held'),
    );
  } else {
    const drifts = diffFixedConditions(spec.fixedConditions, observedFixed);
    addCheck('FixedConditionsLocked', 'fixedConditions', drifts.length === 0, drifts.length === 0 ? 'every declared fixed condition is in force' : JSON.stringify(drifts));
    for (const drift of drifts) {
      addFailure(
        failure(
          FAILURE_CODES.fixedConditionDrift,
          'FixedCondition',
          drift.path,
          `the declared value ${JSON.stringify(drift.declared)} was observed as ${JSON.stringify(drift.observed)}`,
          { detailType: 'FixedConditions' },
        ),
      );
    }
  }
  if (result.fixedConditionsDigest !== fixedConditionsDigest) {
    addFailure(
      failure(
        FAILURE_CODES.fixedConditionDrift,
        'FixedCondition',
        'fixedConditionsDigest',
        `the result was produced for ${String(result.fixedConditionsDigest)} instead of ${fixedConditionsDigest}`,
        { detailType: 'FixedConditionsDigest' },
      ),
    );
  }

  // 3. The camera summary: every declared viewpoint exists, with a summary.
  const cameras = new Map();
  if (Array.isArray(result.cameras)) {
    for (const entry of result.cameras) {
      if (isPlainObject(entry) && typeof entry.name === 'string') cameras.set(entry.name, entry);
    }
  }
  for (const camera of spec.cameras) {
    const entry = cameras.get(camera.name);
    if (entry === undefined) {
      addFailure(failure(FAILURE_CODES.cameraNotFound, 'Camera', camera.name, 'the declared camera does not exist in the source project'));
      continue;
    }
    if (typeof entry.cameraDigest !== 'string' || !DIGEST_REGEX.test(entry.cameraDigest)) {
      addFailure(failure(FAILURE_CODES.cameraSummaryMissing, 'Camera', camera.name, 'the camera inventory carries no world-matrix summary digest'));
    }
  }

  // 4. The condition table: one observation per declared condition.
  const conditionRecords = new Map();
  for (const entry of Array.isArray(result.conditions) ? result.conditions : []) {
    if (isPlainObject(entry) && typeof entry.conditionKey === 'string') conditionRecords.set(entry.conditionKey, entry);
  }
  const frameRecords = new Map();
  for (const entry of Array.isArray(result.frames) ? result.frames : []) {
    if (isPlainObject(entry) && typeof entry.conditionKey === 'string') frameRecords.set(entry.conditionKey, entry);
  }
  // An experiment-level failure (a missing camera, a fixed condition that never
  // locked, a source that was mutated) already denies the comparison any meaning.
  // Asking for one frame per condition on top of it would bury the real cause.
  if (failures.some((entry) => entry.conditionKey === null)) {
    return { comparisonValidityType: 'Invalid', failures, checks };
  }

  for (const condition of table.conditions) {
    const conditionRecord = conditionRecords.get(condition.conditionKey);
    const frameRecord = frameRecords.get(condition.conditionKey);
    const where = { conditionKey: condition.conditionKey };
    if (conditionRecord === undefined) {
      addFailure(failure(FAILURE_CODES.missingFrame, 'Condition', condition.conditionKey, 'the condition table of the result does not contain this condition', where));
      continue;
    }
    if (!EXECUTION_MODE_TYPES.includes(conditionRecord.executionModeType)) {
      addFailure(
        failure(
          FAILURE_CODES.executionModeInvalid,
          'Condition',
          condition.conditionKey,
          `executionModeType ${String(conditionRecord.executionModeType)} is not one of ${EXECUTION_MODE_TYPES.join(', ')}`,
          where,
        ),
      );
    }
    if (conditionRecord.statusType === 'Failed') {
      const recorded = failures.some((entry) => entry.conditionKey === condition.conditionKey);
      if (!recorded) {
        addFailure(failure(FAILURE_CODES.conditionNotRendered, 'Condition', condition.conditionKey, 'the condition failed but no failure was recorded for it', where));
      }
      continue;
    }
    if (frameRecord === undefined) {
      addFailure(failure(FAILURE_CODES.missingFrame, 'Condition', condition.conditionKey, 'the condition reports a frame but the frame is not in the result', where));
      continue;
    }

    // 5. The frame belongs to this condition, this camera and this baseline.
    if (frameRecord.cameraName !== condition.cameraName) {
      addFailure(
        failure(FAILURE_CODES.frameCameraMismatch, 'Frame', condition.conditionKey, `the frame was observed through ${String(frameRecord.cameraName)}`, where),
      );
    }
    const cameraEntry = cameras.get(condition.cameraName);
    if (cameraEntry !== undefined && frameRecord.cameraDigest !== cameraEntry.cameraDigest) {
      addFailure(
        failure(
          FAILURE_CODES.fixedConditionDrift,
          'Camera',
          condition.cameraName,
          'the camera world matrix recorded for this frame is not the locked one',
          { detailType: 'CameraTransformDrift', conditionKey: condition.conditionKey },
        ),
      );
    }
    if (frameRecord.sourceSha256 !== spec.expectedSourceSha256) {
      addFailure(
        failure(
          FAILURE_CODES.sourceDigestMismatch,
          'Frame',
          condition.conditionKey,
          `the frame records source revision ${String(frameRecord.sourceSha256)}`,
          where,
        ),
      );
    }
    if (frameRecord.fixedConditionsDigest !== fixedConditionsDigest) {
      addFailure(
        failure(
          FAILURE_CODES.fixedConditionDrift,
          'Frame',
          condition.conditionKey,
          'the frame was rendered under a different fixed-condition document',
          { detailType: 'FrameFixedConditionsMismatch', conditionKey: condition.conditionKey },
        ),
      );
    }
    const evidence = inspectFrameEvidence(frameRecord, spec.fixedConditions.resolution);
    for (const entry of evidence.failures) addFailure(entry);

    // 5b. The fixed conditions observed while this condition rendered must be the
    // ones the inventory pinned. A frame rendered under a different state is not
    // comparable even if its own digest looks self-consistent.
    if (conditionRecord.executionModeType === 'Rendered' && !isPlainObject(conditionRecord.fixedConditionsObserved)) {
      addFailure(
        failure(FAILURE_CODES.fixedConditionObservationMissing, 'FixedCondition', condition.conditionKey,
          'a newly rendered frame must retain its observed fixed conditions', { conditionKey: condition.conditionKey }),
      );
    } else if (isPlainObject(observedFixed) && isPlainObject(conditionRecord.fixedConditionsObserved)) {
      for (const drift of diffFixedConditions(observedFixed, conditionRecord.fixedConditionsObserved)) {
        addFailure(
          failure(
            FAILURE_CODES.fixedConditionDrift,
            'FixedCondition',
            drift.path,
            `the pinned value ${JSON.stringify(drift.declared)} was observed as ${JSON.stringify(drift.observed)} while this condition rendered`,
            { detailType: 'ConditionFixedConditionsDrift', conditionKey: condition.conditionKey },
          ),
        );
      }
    }

    // 6. Every declared variable really took effect in this condition.
    const appliedRecords = Array.isArray(conditionRecord.appliedVariables) ? conditionRecord.appliedVariables : [];
    for (const assignment of condition.assignments) {
      const applied = appliedRecords.find((entry) => isPlainObject(entry) && entry.variableId === assignment.variableId);
      if (applied === undefined) {
        addFailure(
          failure(FAILURE_CODES.variableNotApplied, 'Variable', assignment.variableId, 'the condition carries no readback for this variable', where),
        );
        continue;
      }
      if (applied.statusType !== 'Applied') {
        addFailure(
          failure(
            FAILURE_CODES.variableNotApplied,
            'Variable',
            assignment.variableId,
            typeof applied.message === 'string' ? applied.message : 'the variable did not take effect',
            where,
          ),
        );
        continue;
      }
      if (!valuesEqual(applied.observedValue, applied.expectedValue)) {
        addFailure(
          failure(
            FAILURE_CODES.variableNotApplied,
            'Variable',
            assignment.variableId,
            `the target reported ${JSON.stringify(applied.observedValue)} instead of the expected ${JSON.stringify(applied.expectedValue)}`,
            where,
          ),
        );
        continue;
      }
      if (applied.level !== undefined && !valuesEqual(applied.level, assignment.level)) {
        addFailure(
          failure(
            FAILURE_CODES.variableNotApplied,
            'Variable',
            assignment.variableId,
            `the readback belongs to level ${JSON.stringify(applied.level)} instead of ${JSON.stringify(assignment.level)}`,
            where,
          ),
        );
        continue;
      }
      if (isPlainObject(applied.target) && canonicalDigest(applied.target) !== canonicalDigest(assignment.target)) {
        addFailure(
          failure(FAILURE_CODES.variableNotApplied, 'Variable', assignment.variableId, 'the readback targets a different object, node or input', where),
        );
        continue;
      }
      addCheck('VariableApplied', `${condition.conditionKey}/${assignment.variableId}`, true, 'the target read back the assigned value');
    }
  }

  const comparisonValidityType = failures.length === 0 ? COMPARISON_VALIDITY_TYPES[0] : COMPARISON_VALIDITY_TYPES[1];
  return { comparisonValidityType, failures, checks };
}
