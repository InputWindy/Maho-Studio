// Public SDK surface for plugins. Host control-plane types and implementations
// (Runtime, Coordination, Evidence) are deliberately not exported here.

export {
  PROTOCOL_V1,
  JSONRPC_VERSION,
  JSONRPC_ERRORS,
  SHAPE_TYPES,
  STORAGE_TYPES,
  EFFECT_TYPES,
  COMMIT_TYPES,
  REPEATABILITY_TYPES,
  SEVERITY_TYPES,
  AVAILABILITY_TYPES,
  RESOLUTION_STATUS_TYPES,
  SOURCE_TYPES,
  VERDICT_TYPES,
  OUTCOME_STATUS_TYPES,
  RECONCILIATION_STATUS_TYPES,
  RESULT_STATUS_TYPES,
  PROTOCOL_LOCK_PATHS,
  ID_REGEX,
  SEMVER_REGEX,
  DIGEST_REGEX,
  UTC_MS_TIME_REGEX,
  MAX_UINT,
} from '../src/core/constants.mjs';

export {
  CanonicalizationError,
  assertWellFormedString,
  canonicalize,
  canonicalDigest,
  sha256Utf8,
  sha256Bytes,
} from '../src/core/canonical.mjs';

export {
  isValidId,
  isValidVersion,
  isValidDigest,
  isValidUtcTime,
  isSafeUInt,
  isValidSet,
  checkShape,
  checkTypeDef,
  checkPort,
  checkOperatorDef,
  checkArtifactRef,
  checkValue,
  checkContractSet,
  validate,
  checkOutputs,
  computeRef,
} from '../src/core/validators.mjs';

export {
  PROTOCOL_LOCK_PATH,
  PROTOCOL_REFERENCE_COPIES,
  readProtocolLock,
  resolveProtocolLockPathMap,
  verifyProtocolLock,
  verifyProtocolLockWithReferenceCopies,
} from './protocol-lock.mjs';
