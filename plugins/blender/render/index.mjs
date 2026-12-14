// Public surface of the controlled comparison render plugin.
//
// The layer deliberately exposes four things and nothing else:
//
//   the declaration    `RenderExperimentSpec` validation and the generic
//                      condition table (cameras x variables x levels);
//   the runner         `executeRenderExperiment`, which owns bytes and processes;
//   the validator      `auditExperimentResult`, which owns judgement and can be
//                      pointed at any recorded result, including a tampered one;
//   the frame reader   `readPngSummary` / `inspectFrameEvidence`, so a caller can
//                      inspect the evidence without re-running anything.
//
// No scene, material, camera or level count is named here: an experiment is data.

export {
  COMPARISON_VALIDITY_TYPES,
  EXECUTION_MODE_TYPES,
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_STATUS_TYPES,
  ExperimentValidationError,
  FAILURE_CODES,
  FIXED_FILE_FORMATS,
  MAX_CONDITION_COUNT,
  MAX_LEVEL_COUNT,
  PRINCIPLED_NODE_NAME,
  REUSE_REJECTION_CODES,
  VARIABLE_TYPES,
  computeExperimentDigest,
  computeFixedConditionsDigest,
  conditionKeyOf,
  expandConditionTable,
  frameFileNameFor,
  matchExistingFrames,
  validateExistingFrames,
  validateFixedConditions,
  validateRenderExperimentSpec,
  validateVariables,
} from './experiment_schema.mjs';

export {
  PNG_SIGNATURE,
  auditExperimentResult,
  diffFixedConditions,
  failure,
  inspectFrameEvidence,
  readPngSummary,
} from './validator.mjs';

export { EXPERIMENT_FAILURE_MARKER, EXPERIMENT_REPORT_MARKER, EXPERIMENT_REQUEST_VERSION, buildExperimentCommand, executeRenderExperiment } from './runner.mjs';
