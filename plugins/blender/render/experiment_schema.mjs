// The declarative contract of one controlled comparison experiment.
//
// A controlled experiment answers a single question: "what changes in the picture
// when this one thing changes?" That question only has an answer when everything
// else is pinned. This module therefore separates the two halves of the document
// and never lets them blur:
//
//   fixedConditions   the render state that must be identical in every frame
//                     (resolution, sampling, engine, device, colour management,
//                     file format). A frame that was produced under anything else
//                     is not comparable and is refused later by the validator.
//   variables         the only dimensions the experiment is allowed to move, each
//                     one an explicit list of discrete levels. There may be zero
//                     (a pure multi camera sweep) or any number of them; the
//                     condition table is their cartesian product times the
//                     declared cameras.
//
// Nothing here names a scene, a material, a cloud, a camera or a level count: the
// document *is* the experiment. The Blender side reads the same document and
// applies it, so a new experiment is new data, never new code (R0).
//
// This module is pure computation: no file system, no process, no Blender. The
// runner owns bytes, the validator owns judgement.

import { DIGEST_REGEX, canonicalDigest } from '../../../sdk/index.mjs';
import { DEVICE_TYPES, ENGINE_TYPES } from '../session/recipe_schema.mjs';

export const EXPERIMENT_SCHEMA_VERSION = '1.0.0';

/** The variable operations the protocol knows how to apply and read back. */
export const VARIABLE_TYPES = Object.freeze([
  'MaterialInputToggle',
  'MaterialNodeParam',
  'ObjectVisibility',
  'CollectionVisibility',
  'WorldParam',
]);

/** How one condition of the table was satisfied. */
export const EXECUTION_MODE_TYPES = Object.freeze(['Rendered', 'ReusedExisting']);

/** The two answers the comparison can give. */
export const COMPARISON_VALIDITY_TYPES = Object.freeze(['Valid', 'Invalid']);

/** The three outcomes of a run. */
export const EXPERIMENT_STATUS_TYPES = Object.freeze(['Completed', 'Failed', 'Unavailable']);

/** Frames are only ever compared as PNG, so the format is part of the contract. */
export const FIXED_FILE_FORMATS = Object.freeze(['PNG']);

/** The Blender node name a new material starts with; the default toggle target. */
export const PRINCIPLED_NODE_NAME = 'Principled BSDF';

/** Upper bound on the expanded table, so a typo cannot ask for a million renders. */
export const MAX_CONDITION_COUNT = 4096;

/** Upper bound on the declared levels of one variable. */
export const MAX_LEVEL_COUNT = 64;

/** Why a comparison is not valid, or why a run could not produce one. */
export const FAILURE_CODES = Object.freeze({
  cameraNotFound: 'CameraNotFound',
  externalDependency: 'ExternalDependency',
  uncontrolledOutput: 'UncontrolledOutput',
  unsupportedCamera: 'UnsupportedCamera',
  variableNotApplied: 'VariableNotApplied',
  fixedConditionDrift: 'FixedConditionDrift',
  missingFrame: 'MissingFrame',
  frameInvalid: 'FrameInvalid',
  sourceMissing: 'SourceMissing',
  sourceDigestMismatch: 'SourceDigestMismatch',
  sourceMutated: 'SourceMutated',
  isolatedCopyMismatch: 'IsolatedCopyMismatch',
  renderFailed: 'RenderFailed',
  experimentCancelled: 'ExperimentCancelled',
  experimentTimeout: 'ExperimentTimeout',
  toolMissing: 'ToolMissing',
  experimentSpecInvalid: 'ExperimentSpecInvalid',
  fixedConditionLockFailed: 'FixedConditionLockFailed',
  fixedConditionObservationMissing: 'FixedConditionObservationMissing',
  cameraSummaryMissing: 'CameraSummaryMissing',
  frameCameraMismatch: 'FrameCameraMismatch',
  frameCameraDrift: 'FrameCameraDrift',
  frameFixedConditionsMismatch: 'FrameFixedConditionsMismatch',
  executionModeInvalid: 'ExecutionModeInvalid',
  conditionNotRendered: 'ConditionNotRendered',
  resultDocumentInvalid: 'ResultDocumentInvalid',
});

/** Why a recorded frame was not eligible for reuse. */
export const REUSE_REJECTION_CODES = Object.freeze({
  noRecord: 'NoExistingFrame',
  cameraMismatch: 'ExistingFrameCameraMismatch',
  cameraDigestMismatch: 'ExistingFrameCameraDigestMismatch',
  sourceMismatch: 'ExistingFrameSourceMismatch',
  fixedConditionsMismatch: 'ExistingFrameFixedConditionsMismatch',
  fileMissing: 'ExistingFrameFileMissing',
  fileInvalid: 'ExistingFrameFileInvalid',
});

export class ExperimentValidationError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'ExperimentValidationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ExperimentValidationError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requirePlainObject(value, path) {
  if (!isPlainObject(value)) fail('ExperimentSpecType', `${path} must be an object`);
  return value;
}

function requireExactKeys(value, allowed, required, path) {
  requirePlainObject(value, path);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail('ExperimentSpecUnknownField', `${path}.${key} is not a member of ${path}`);
  }
  for (const key of required) {
    if (value[key] === undefined) fail('ExperimentSpecMissingField', `${path}.${key} is required`);
  }
  return value;
}

function requireText(value, path, maximumLength = 200) {
  if (typeof value !== 'string' || value.length === 0) fail('ExperimentSpecText', `${path} must be a non-empty string`);
  if (value !== value.trim()) fail('ExperimentSpecText', `${path} must not start or end with whitespace`);
  if (value.length > maximumLength) fail('ExperimentSpecText', `${path} must be at most ${maximumLength} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) fail('ExperimentSpecText', `${path} must not contain control characters`);
  return value;
}

function requireDatablockName(value, path) {
  requireText(value, path, 200);
  return value;
}

function requireDigest(value, path) {
  if (typeof value !== 'string' || !DIGEST_REGEX.test(value)) {
    fail('ExperimentSpecDigest', `${path} must be a sha256 digest`);
  }
  return value;
}

function requirePositiveInteger(value, path, maximum) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    fail('ExperimentSpecInteger', `${path} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function requireFiniteNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('ExperimentSpecNumber', `${path} must be a finite number`);
  }
  return value;
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') fail('ExperimentSpecBoolean', `${path} must be a boolean`);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Fixed conditions
// ---------------------------------------------------------------------------------------------

/**
 * Validate and normalise the pinned half of the experiment.
 *
 * `samples` is intentionally absent for the WORKBENCH engine: that engine has no
 * sampling control, and accepting a number there would record a knob that does
 * not exist as if it did.
 */
export function validateFixedConditions(value, path = 'spec.fixedConditions') {
  requireExactKeys(value, ['resolution', 'samples', 'engineType', 'deviceType', 'colorManagement', 'fileFormat'], ['resolution', 'engineType', 'deviceType', 'colorManagement'], path);
  requireExactKeys(value.resolution, ['width', 'height'], ['width', 'height'], `${path}.resolution`);
  requirePlainObject(value.colorManagement, `${path}.colorManagement`);
  requireExactKeys(
    value.colorManagement,
    ['displayDevice', 'viewTransform', 'look', 'exposure', 'gamma'],
    ['displayDevice', 'viewTransform'],
    `${path}.colorManagement`,
  );
  if (!ENGINE_TYPES.includes(value.engineType)) {
    fail('ExperimentSpecEngine', `${path}.engineType must be one of ${ENGINE_TYPES.join(', ')}`);
  }
  if (!DEVICE_TYPES.includes(value.deviceType)) {
    fail('ExperimentSpecDevice', `${path}.deviceType must be one of ${DEVICE_TYPES.join(', ')}`);
  }
  const engineType = value.engineType;
  let samples = null;
  if (value.samples !== undefined && value.samples !== null) {
    samples = requirePositiveInteger(value.samples, `${path}.samples`, 1000000);
    if (engineType === 'WORKBENCH') {
      fail('ExperimentSpecSamples', `${path}.samples has no meaning for the WORKBENCH engine; declare it as null`);
    }
  } else if (engineType !== 'WORKBENCH') {
    fail('ExperimentSpecSamples', `${path}.samples is required for the ${engineType} engine`);
  }
  const colorManagement = value.colorManagement;
  const exposure = colorManagement.exposure === undefined ? 0 : requireFiniteNumber(colorManagement.exposure, `${path}.colorManagement.exposure`);
  const gamma = colorManagement.gamma === undefined ? 1 : requireFiniteNumber(colorManagement.gamma, `${path}.colorManagement.gamma`);
  if (!(gamma > 0)) fail('ExperimentSpecGamma', `${path}.colorManagement.gamma must be greater than zero`);
  const fileFormat = value.fileFormat === undefined ? 'PNG' : value.fileFormat;
  if (!FIXED_FILE_FORMATS.includes(fileFormat)) {
    fail('ExperimentSpecFormat', `${path}.fileFormat must be one of ${FIXED_FILE_FORMATS.join(', ')}`);
  }
  return {
    resolution: {
      width: requirePositiveInteger(value.resolution.width, `${path}.resolution.width`, 16384),
      height: requirePositiveInteger(value.resolution.height, `${path}.resolution.height`, 16384),
    },
    samples,
    engineType,
    deviceType: value.deviceType,
    colorManagement: {
      displayDevice: requireText(colorManagement.displayDevice, `${path}.colorManagement.displayDevice`, 120),
      viewTransform: requireText(colorManagement.viewTransform, `${path}.colorManagement.viewTransform`, 120),
      look: colorManagement.look === undefined ? 'None' : requireText(colorManagement.look, `${path}.colorManagement.look`, 120),
      exposure,
      gamma,
    },
    fileFormat,
  };
}

// ---------------------------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------------------------

const VARIABLE_TARGET_FIELDS = Object.freeze({
  MaterialInputToggle: Object.freeze({ allowed: ['materialName', 'nodeName', 'inputName'], required: ['materialName', 'inputName'] }),
  MaterialNodeParam: Object.freeze({ allowed: ['materialName', 'nodeName', 'inputName', 'propertyName'], required: ['materialName', 'nodeName'] }),
  ObjectVisibility: Object.freeze({ allowed: ['objectName'], required: ['objectName'] }),
  CollectionVisibility: Object.freeze({ allowed: ['collectionName'], required: ['collectionName'] }),
  WorldParam: Object.freeze({ allowed: ['nodeName', 'inputName'], required: ['nodeName', 'inputName'] }),
});

const VARIABLE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function serializeLevel(level) {
  if (typeof level === 'boolean') return level ? 'true' : 'false';
  if (typeof level === 'number') return String(level);
  return JSON.stringify(level);
}

function validateLevel(level, variableType, target, path) {
  if (level === null || level === undefined) fail('ExperimentSpecLevel', `${path} must not be null`);
  if (typeof level === 'number' && !Number.isFinite(level)) fail('ExperimentSpecLevel', `${path} must be finite`);
  switch (variableType) {
    case 'MaterialInputToggle':
    case 'ObjectVisibility':
    case 'CollectionVisibility':
      requireBoolean(level, path);
      return level;
    case 'WorldParam':
      requireFiniteNumber(level, path);
      return level;
    case 'MaterialNodeParam':
      if (target.propertyName !== undefined) {
        if (typeof level !== 'string' && typeof level !== 'number' && typeof level !== 'boolean') {
          fail('ExperimentSpecLevel', `${path} must be a string, number or boolean for a node property`);
        }
        if (typeof level === 'number' && !Number.isFinite(level)) fail('ExperimentSpecLevel', `${path} must be finite`);
        return level;
      }
      requireFiniteNumber(level, path);
      return level;
    default:
      fail('ExperimentSpecVariable', `${path} belongs to an unsupported variableType`);
      return null;
  }
}

function validateVariableTarget(variableType, value, path) {
  const shape = VARIABLE_TARGET_FIELDS[variableType];
  if (shape === undefined) fail('ExperimentSpecVariable', `${path} has unsupported variableType ${variableType}`);
  requireExactKeys(value, shape.allowed, shape.required, path);
  switch (variableType) {
    case 'MaterialInputToggle': {
      const target = {
        materialName: requireDatablockName(value.materialName, `${path}.materialName`),
        nodeName: requireDatablockName(value.nodeName === undefined ? PRINCIPLED_NODE_NAME : value.nodeName, `${path}.nodeName`),
        inputName: requireDatablockName(value.inputName, `${path}.inputName`),
      };
      return target;
    }
    case 'MaterialNodeParam': {
      if ((value.inputName === undefined) === (value.propertyName === undefined)) {
        fail('ExperimentSpecTarget', `${path} needs exactly one of inputName or propertyName`);
      }
      const target = {
        materialName: requireDatablockName(value.materialName, `${path}.materialName`),
        nodeName: requireDatablockName(value.nodeName, `${path}.nodeName`),
      };
      if (value.inputName !== undefined) target.inputName = requireDatablockName(value.inputName, `${path}.inputName`);
      if (value.propertyName !== undefined) target.propertyName = requireDatablockName(value.propertyName, `${path}.propertyName`);
      return target;
    }
    case 'ObjectVisibility':
      return { objectName: requireDatablockName(value.objectName, `${path}.objectName`) };
    case 'CollectionVisibility':
      return { collectionName: requireDatablockName(value.collectionName, `${path}.collectionName`) };
    case 'WorldParam':
      return {
        nodeName: requireDatablockName(value.nodeName, `${path}.nodeName`),
        inputName: requireDatablockName(value.inputName, `${path}.inputName`),
      };
    default:
      fail('ExperimentSpecVariable', `${path} has unsupported variableType ${variableType}`);
      return null;
  }
}

export function validateVariables(value, path = 'spec.variables') {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('ExperimentSpecVariables', `${path} must be an array`);
  const seenIds = new Set();
  const variables = [];
  for (const [index, entry] of value.entries()) {
    const where = `${path}[${index}]`;
    requireExactKeys(entry, ['variableId', 'variableType', 'target', 'levels'], ['variableId', 'variableType', 'target', 'levels'], where);
    const variableId = requireText(entry.variableId, `${where}.variableId`, 64);
    if (!VARIABLE_ID_PATTERN.test(variableId)) {
      fail('ExperimentSpecVariableId', `${where}.variableId must match ${VARIABLE_ID_PATTERN.source}`);
    }
    if (seenIds.has(variableId)) fail('ExperimentSpecVariableId', `${where}.variableId ${variableId} is declared twice`);
    seenIds.add(variableId);
    const variableType = entry.variableType;
    if (!VARIABLE_TYPES.includes(variableType)) {
      fail('ExperimentSpecVariable', `${where}.variableType must be one of ${VARIABLE_TYPES.join(', ')}`);
    }
    const target = validateVariableTarget(variableType, entry.target, `${where}.target`);
    if (!Array.isArray(entry.levels) || entry.levels.length === 0) {
      fail('ExperimentSpecLevel', `${where}.levels must be a non-empty array`);
    }
    if (entry.levels.length > MAX_LEVEL_COUNT) {
      fail('ExperimentSpecLevel', `${where}.levels may declare at most ${MAX_LEVEL_COUNT} levels`);
    }
    const levels = [];
    const seenLevels = new Set();
    for (const [levelIndex, rawLevel] of entry.levels.entries()) {
      const level = validateLevel(rawLevel, variableType, target, `${where}.levels[${levelIndex}]`);
      const key = serializeLevel(level);
      if (seenLevels.has(key)) fail('ExperimentSpecLevel', `${where}.levels declares ${key} twice`);
      seenLevels.add(key);
      levels.push(level);
    }
    variables.push({ variableId, variableType, target, levels });
  }
  return variables;
}

// ---------------------------------------------------------------------------------------------
// Existing frames (the observations a previous run already produced)
// ---------------------------------------------------------------------------------------------

const EXISTING_FRAME_REQUIRED = Object.freeze([
  'conditionKey',
  'cameraName',
  'cameraDigest',
  'fixedConditionsDigest',
  'sourceSha256',
  'framePath',
  'frameSha256',
  'frameBytes',
]);

export function validateExistingFrames(value, path = 'spec.existingFrames') {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('ExperimentSpecExistingFrames', `${path} must be an array`);
  const records = [];
  for (const [index, entry] of value.entries()) {
    const where = `${path}[${index}]`;
    if (!isPlainObject(entry)) fail('ExperimentSpecExistingFrames', `${where} must be an object`);
    for (const key of EXISTING_FRAME_REQUIRED) {
      if (entry[key] === undefined) fail('ExperimentSpecExistingFrames', `${where}.${key} is required`);
    }
    const resolution = entry.resolution === undefined || entry.resolution === null ? null : entry.resolution;
    records.push({
      conditionKey: requireText(entry.conditionKey, `${where}.conditionKey`, 2000),
      cameraName: requireText(entry.cameraName, `${where}.cameraName`),
      cameraDigest: requireDigest(entry.cameraDigest, `${where}.cameraDigest`),
      fixedConditionsDigest: requireDigest(entry.fixedConditionsDigest, `${where}.fixedConditionsDigest`),
      sourceSha256: requireDigest(entry.sourceSha256, `${where}.sourceSha256`),
      framePath: requireText(entry.framePath, `${where}.framePath`, 4096),
      frameSha256: requireDigest(entry.frameSha256, `${where}.frameSha256`),
      frameBytes: requirePositiveInteger(entry.frameBytes, `${where}.frameBytes`, Number.MAX_SAFE_INTEGER),
      appliedVariables: Array.isArray(entry.appliedVariables) ? entry.appliedVariables : [],
      executionModeType: EXECUTION_MODE_TYPES.includes(entry.executionModeType) ? entry.executionModeType : null,
      resolution:
        resolution === null
          ? null
          : {
              width: requirePositiveInteger(resolution.width, `${where}.resolution.width`, 16384),
              height: requirePositiveInteger(resolution.height, `${where}.resolution.height`, 16384),
            },
    });
  }
  return records;
}

// ---------------------------------------------------------------------------------------------
// The experiment document
// ---------------------------------------------------------------------------------------------

function validateCameras(value, path = 'spec.cameras') {
  if (!Array.isArray(value) || value.length === 0) fail('ExperimentSpecCameras', `${path} must be a non-empty array`);
  const names = [];
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    const where = `${path}[${index}]`;
    let name;
    if (typeof entry === 'string') {
      name = requireText(entry, where);
    } else {
      requireExactKeys(entry, ['name'], ['name'], where);
      name = requireText(entry.name, `${where}.name`);
    }
    if (name.includes('|') || name.includes('::')) {
      fail('ExperimentSpecCameraName', `${where}.name must not contain "|" or "::" (the condition key separator)`);
    }
    if (seen.has(name)) fail('ExperimentSpecCameraName', `${where}.name ${name} is declared twice`);
    seen.add(name);
    names.push({ name });
  }
  return names;
}

/** Validate one whole experiment document and return its normalised form. */
export function validateRenderExperimentSpec(value) {
  requirePlainObject(value, 'spec');
  requireExactKeys(
    value,
    ['experimentSchemaVersion', 'experimentName', 'sourceBlendPath', 'expectedSourceSha256', 'cameras', 'fixedConditions', 'variables', 'existingFrames'],
    ['sourceBlendPath', 'expectedSourceSha256', 'cameras', 'fixedConditions'],
    'spec',
  );
  if (value.experimentSchemaVersion !== undefined && value.experimentSchemaVersion !== EXPERIMENT_SCHEMA_VERSION) {
    fail('ExperimentSpecVersion', `spec.experimentSchemaVersion must be ${EXPERIMENT_SCHEMA_VERSION}`);
  }
  const experimentName =
    value.experimentName === undefined || value.experimentName === null ? null : requireText(value.experimentName, 'spec.experimentName', 200);
  const sourceBlendPath = requireText(value.sourceBlendPath, 'spec.sourceBlendPath', 4096);
  if (!/\.blend$/i.test(sourceBlendPath)) fail('ExperimentSpecSource', 'spec.sourceBlendPath must name a .blend file');
  const expectedSourceSha256 = requireDigest(value.expectedSourceSha256, 'spec.expectedSourceSha256');
  const cameras = validateCameras(value.cameras);
  const fixedConditions = validateFixedConditions(value.fixedConditions);
  const variables = validateVariables(value.variables);
  const existingFrames = validateExistingFrames(value.existingFrames);
  return {
    experimentSchemaVersion: EXPERIMENT_SCHEMA_VERSION,
    experimentName,
    sourceBlendPath,
    expectedSourceSha256,
    cameras,
    fixedConditions,
    variables,
    existingFrames,
  };
}

// ---------------------------------------------------------------------------------------------
// The condition table
// ---------------------------------------------------------------------------------------------

function cartesianAssignments(variables) {
  let combinations = [[]];
  for (const variable of variables) {
    const next = [];
    for (const combination of combinations) {
      for (const [levelIndex, level] of variable.levels.entries()) {
        next.push([...combination, { variable, level, levelIndex }]);
      }
    }
    combinations = next;
  }
  return combinations;
}

export function conditionKeyOf(cameraName, assignments) {
  if (assignments.length === 0) return `${cameraName}::baseline`;
  return `${cameraName}::${assignments.map((assignment) => `${assignment.variableId}=${serializeLevel(assignment.level)}`).join('|')}`;
}

/**
 * Expand cameras x variables x levels into the stable condition table.
 *
 * One condition is one frame: which camera observes, and which level every
 * declared variable holds while it does. The table is sorted by `conditionKey`
 * so two runs of the same document enumerate conditions in the same order
 * regardless of how the levels were written down.
 */
export function expandConditionTable(spec) {
  const normalized = validateRenderExperimentSpec(spec);
  const variables = normalized.variables;
  const combinations = cartesianAssignments(variables);
  const conditions = [];
  for (const camera of normalized.cameras) {
    for (const combination of combinations) {
      const assignments = combination.map((entry) => ({
        variableId: entry.variable.variableId,
        variableType: entry.variable.variableType,
        target: entry.variable.target,
        level: entry.level,
        levelIndex: entry.levelIndex,
      }));
      const conditionKey = conditionKeyOf(camera.name, assignments);
      conditions.push({
        conditionType: 'CameraCondition',
        conditionKey,
        cameraName: camera.name,
        assignments,
        conditionDigest: canonicalDigest({
          cameraName: camera.name,
          assignments: assignments.map((assignment) => ({ variableId: assignment.variableId, level: assignment.level })),
        }),
      });
    }
  }
  if (conditions.length > MAX_CONDITION_COUNT) {
    fail('ExperimentSpecConditionCount', `the experiment expands to ${conditions.length} conditions, above the ${MAX_CONDITION_COUNT} limit`);
  }
  conditions.sort((left, right) => (left.conditionKey < right.conditionKey ? -1 : left.conditionKey > right.conditionKey ? 1 : 0));
  const seen = new Set();
  for (const condition of conditions) {
    if (seen.has(condition.conditionKey)) fail('ExperimentSpecConditionKey', `two conditions produced the same key: ${condition.conditionKey}`);
    seen.add(condition.conditionKey);
  }
  return {
    variableCount: variables.length,
    cameraCount: normalized.cameras.length,
    levelCounts: variables.map((variable) => ({ variableId: variable.variableId, levelCount: variable.levels.length })),
    conditionCount: conditions.length,
    conditions,
  };
}

/** Stable file name of the frame a condition produces, relative to the output root. */
export function frameFileNameFor(condition) {
  return `frames/${condition.conditionDigest.slice('sha256:'.length, 'sha256:'.length + 20)}.png`;
}

/** Digest of the pinned half: the identity of "everything except the variables". */
export function computeFixedConditionsDigest(fixedConditions) {
  return canonicalDigest(validateFixedConditions(fixedConditions));
}

/**
 * Match recorded frames against the condition table, without touching bytes.
 *
 * A record is only a candidate when the condition key, the source revision and
 * the fixed-condition identity all agree; the runner then proves the bytes and
 * the camera summary. Every rejection carries a code and a reason so a caller can
 * see why a supposedly cached frame had to be rendered again.
 */
export function matchExistingFrames(options = {}) {
  const conditions = options.conditions ?? [];
  const existingFrames = options.existingFrames ?? [];
  const sourceSha256 = options.sourceSha256;
  const fixedConditionsDigest = options.fixedConditionsDigest;
  const byKey = new Map();
  for (const record of existingFrames) {
    if (!byKey.has(record.conditionKey)) byKey.set(record.conditionKey, record);
  }
  const reused = [];
  const missing = [];
  const rejections = [];
  for (const condition of conditions) {
    const record = byKey.get(condition.conditionKey);
    if (record === undefined) {
      missing.push(condition);
      continue;
    }
    let problem = null;
    if (record.cameraName !== condition.cameraName) {
      problem = { code: REUSE_REJECTION_CODES.cameraMismatch, message: `the record was observed through ${record.cameraName}` };
    } else if (record.sourceSha256 !== sourceSha256) {
      problem = { code: REUSE_REJECTION_CODES.sourceMismatch, message: 'the record was produced from a different source revision' };
    } else if (record.fixedConditionsDigest !== fixedConditionsDigest) {
      problem = { code: REUSE_REJECTION_CODES.fixedConditionsMismatch, message: 'the record was produced under different fixed conditions' };
    } else if (!DIGEST_REGEX.test(record.cameraDigest)) {
      problem = { code: REUSE_REJECTION_CODES.cameraDigestMismatch, message: 'the record carries no camera summary digest' };
    }
    if (problem !== null) {
      rejections.push({ conditionKey: condition.conditionKey, code: problem.code, message: problem.message });
      missing.push(condition);
      continue;
    }
    reused.push({ condition, record });
  }
  return { reused, missing, rejections };
}

/** Identity of one experiment document, independent of cached frame records. */
export function computeExperimentDigest(spec) {
  const normalized = validateRenderExperimentSpec(spec);
  const table = expandConditionTable(normalized);
  return canonicalDigest({
    experimentSchemaVersion: normalized.experimentSchemaVersion,
    experimentName: normalized.experimentName,
    sourceBlendPath: normalized.sourceBlendPath,
    expectedSourceSha256: normalized.expectedSourceSha256,
    fixedConditions: normalized.fixedConditions,
    fixedConditionsDigest: computeFixedConditionsDigest(normalized.fixedConditions),
    cameras: normalized.cameras.map((camera) => camera.name),
    variables: normalized.variables,
    conditionKeys: table.conditions.map((condition) => condition.conditionKey),
  });
}

/** Level serialisation used by `conditionKey`, exported for tests and diagnostics. */
export { serializeLevel };
