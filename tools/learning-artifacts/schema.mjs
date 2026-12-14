/**
 * Closed schema for learning-experiment manifests.
 *
 * This module owns the vocabulary and the structural normalisation of one
 * experiment manifest. It answers a single question: *what did the experiment
 * declare?* It never reads bytes, never compares artifacts and never merges
 * metrics, so a caller can inspect the declaration before any of those steps.
 *
 * Three properties drive every decision here:
 *
 *   1. The structure is closed. Every object declares its allowed fields, so a
 *      misspelled field is refused instead of silently ignored. A manifest that
 *      says `tokenizerDigset` must not verify.
 *   2. Declarations and derivations are separated. An artifact identity digest
 *      is *derived* from its declared file index, so a manifest cannot hold an
 *      identity that its own file list does not reproduce.
 *   3. Unknowns stay unknown. A missing metric value, a missing cost reading and
 *      an unpriced record are represented as explicit gaps, never as zero.
 *
 * Normalisation is also the single place where order independence is achieved:
 * every array that reaches a report is sorted here, so reordering the input
 * files, artifacts, group identifiers or evaluation records cannot change a
 * report digest.
 */

import { canonicalDigest } from '../../src/core/canonical.mjs';
import { validateRelativePathSyntax } from '../datasets/parsers.mjs';

/** Manifest schema version understood by this module. */
export const MANIFEST_SCHEMA_VERSION = 1;

/** Aggregation rule schema version understood by this module. */
export const RULES_SCHEMA_VERSION = 1;

/** Severity carried by every diagnostic. A result passes only without blocking entries. */
export const SEVERITY_TYPE = Object.freeze({
  BLOCKING: 'BlockingError',
  WARNING: 'Warning',
});

/** The six artifact roles a manifest may declare. */
export const ARTIFACT_ROLE_TYPE = Object.freeze({
  BASE_MODEL: 'BaseModel',
  ADAPTER: 'Adapter',
  TOKENIZER: 'Tokenizer',
  PROMPT_TEMPLATE: 'PromptTemplate',
  DEPLOYMENT_PACKAGE: 'DeploymentPackage',
  DATASET_RELEASE: 'DatasetRelease',
});

/** Every artifact role, in report order. */
export const ARTIFACT_ROLE_TYPES = Object.freeze([
  ARTIFACT_ROLE_TYPE.BASE_MODEL,
  ARTIFACT_ROLE_TYPE.ADAPTER,
  ARTIFACT_ROLE_TYPE.TOKENIZER,
  ARTIFACT_ROLE_TYPE.PROMPT_TEMPLATE,
  ARTIFACT_ROLE_TYPE.DEPLOYMENT_PACKAGE,
  ARTIFACT_ROLE_TYPE.DATASET_RELEASE,
]);

/**
 * Roles without which a training/evaluation experiment cannot be reproduced.
 * An adapter is optional (a base model may be evaluated untouched); a deployment
 * package is optional (it belongs to the publish step, not to the experiment).
 */
export const REQUIRED_ARTIFACT_ROLE_TYPES = Object.freeze([
  ARTIFACT_ROLE_TYPE.BASE_MODEL,
  ARTIFACT_ROLE_TYPE.TOKENIZER,
  ARTIFACT_ROLE_TYPE.PROMPT_TEMPLATE,
  ARTIFACT_ROLE_TYPE.DATASET_RELEASE,
]);

/**
 * Every role is declared at most once. Two base models, two tokenizers or two
 * adapters inside one experiment would make "the" compatible artifact ambiguous,
 * and an ambiguous compatibility statement cannot block a mismatch.
 */
export const SINGLE_INSTANCE_ARTIFACT_ROLE_TYPES = ARTIFACT_ROLE_TYPES;

/** One evaluation attempt can end in exactly one of these outcomes. */
export const OUTCOME_TYPE = Object.freeze({
  SUCCESS: 'Success',
  FAILED: 'Failed',
  TIMEOUT: 'Timeout',
  REFUSED: 'Refused',
  ERROR: 'Error',
});

/** Every outcome, in the fixed report order (success first, never success only). */
export const OUTCOME_TYPES = Object.freeze([
  OUTCOME_TYPE.SUCCESS,
  OUTCOME_TYPE.FAILED,
  OUTCOME_TYPE.TIMEOUT,
  OUTCOME_TYPE.REFUSED,
  OUTCOME_TYPE.ERROR,
]);

/** Outcome names that are not a success; a summary that hides them is rejected. */
export const NON_SUCCESS_OUTCOME_TYPES = Object.freeze([
  OUTCOME_TYPE.FAILED,
  OUTCOME_TYPE.TIMEOUT,
  OUTCOME_TYPE.REFUSED,
  OUTCOME_TYPE.ERROR,
]);

/** An explicit cost reading is either measured or unknown. There is no third state. */
export const COST_STATUS_TYPE = Object.freeze({
  MEASURED: 'Measured',
  UNKNOWN: 'Unknown',
});

/**
 * Accepted measurement bases. `LocalComputeNoCharge` is the only basis that may
 * accompany a zero amount: a zero is otherwise indistinguishable from an unknown
 * cost that was written down as zero.
 */
export const COST_MEASUREMENT_BASIS_TYPE = Object.freeze({
  PROVIDER_INVOICE: 'ProviderInvoice',
  USAGE_METER: 'UsageMeter',
  PROVIDER_REPORT: 'ProviderReport',
  LOCAL_COMPUTE_NO_CHARGE: 'LocalComputeNoCharge',
});

/** Cost completeness of one summary. */
export const COST_SUMMARY_STATUS_TYPE = Object.freeze({
  COMPLETE_MEASURED: 'CompleteMeasured',
  INCOMPLETE_UNKNOWN_COST: 'IncompleteUnknownCost',
});

/** Declared rollback conditions carried by a deployment package. */
export const RECOVERY_CONDITION_TYPE = Object.freeze({
  ROLLBACK_TO_BASE_MODEL: 'RollbackToBaseModel',
  ROLLBACK_TO_PREVIOUS_PACKAGE: 'RollbackToPreviousPackage',
  MANUAL_REBUILD_REQUIRED: 'ManualRebuildRequired',
  NO_RECOVERY_PATH: 'NoRecoveryPath',
});

/** How far the artifact bytes were actually checked. */
export const FILE_VERIFICATION_TYPE = Object.freeze({
  BYTE_VERIFIED: 'ByteVerified',
  INDEX_ONLY_UNVERIFIED: 'IndexOnlyUnverified',
  VERIFICATION_FAILED: 'VerificationFailed',
});

/** Denominator a declared summary claims to use. */
export const DENOMINATOR_SCOPE_TYPE = Object.freeze({
  ALL_ATTEMPTS: 'AllAttempts',
  SUCCESS_ONLY: 'SuccessOnly',
});

/** Overall verdict of one verification or aggregation run. */
export const OVERALL_STATUS_TYPE = Object.freeze({
  PASSED: 'Passed',
  REJECTED: 'Rejected',
});

/** Compatibility verdict of one comparison. */
export const COMPARISON_STATUS_TYPE = Object.freeze({
  COMPARABLE: 'Comparable',
  INCOMPARABLE: 'Incomparable',
});

/** A comparison never selects a model or a checkpoint, only states a difference. */
export const CONCLUSION_TYPE = Object.freeze({
  NO_CONCLUSION: 'NoConclusion',
  DIRECT_COMPARISON_ONLY: 'DirectComparisonOnly',
});

/** Cost policy carried by the aggregation rules. */
export const COST_POLICY_TYPE = Object.freeze({
  REPORT_UNKNOWN_EXPLICITLY: 'ReportUnknownExplicitly',
  REQUIRE_EXACT: 'RequireExact',
});

/** Metric coverage policy carried by the aggregation rules. */
export const METRIC_COMPLETENESS_TYPE = Object.freeze({
  ALLOW_MISSING: 'AllowMissing',
  REQUIRE_ALL: 'RequireAll',
});

/** Metric coverage reached by one aggregated metric. */
export const METRIC_STATUS_TYPE = Object.freeze({
  COMPLETE_COVERAGE: 'CompleteCoverage',
  PARTIAL_COVERAGE: 'PartialCoverage',
  NO_VALUES: 'NoValues',
});

/** Ordering basis recorded by a symmetric comparison report. */
export const ORDERING_BASIS_TYPE = Object.freeze({
  EXPERIMENT_ID_ASCENDING: 'ExperimentIdAscending',
});

/** Scope of an aggregated report: always every recorded attempt. */
export const AGGREGATION_SCOPE_TYPE = Object.freeze({
  ALL_EXPERIMENT_RECORDS: 'AllExperimentRecords',
});

/** `sha256:` followed by 64 lowercase hex digits. */
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Bare 64-digit lowercase hex. Accepted on input and normalised to the prefixed
 * form so a report never has to compare two spellings of the same digest.
 */
const BARE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Stable identifier: starts alphanumeric, then letters, digits, dot, dash, underscore. */
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** ISO 4217 alphabetic currency code. */
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

const MANIFEST_KEYS = new Set(['manifestSchemaVersion', 'experimentId', 'description', 'artifacts', 'evalReport']);
const ARTIFACT_COMMON_KEYS = new Set(['artifactId', 'artifactRoleType', 'artifactDigest', 'files']);
const ARTIFACT_ROLE_KEYS = new Map([
  [ARTIFACT_ROLE_TYPE.BASE_MODEL, new Set(['baseModelId'])],
  [ARTIFACT_ROLE_TYPE.TOKENIZER, new Set(['tokenizerId'])],
  [ARTIFACT_ROLE_TYPE.PROMPT_TEMPLATE, new Set(['templateId'])],
  [
    ARTIFACT_ROLE_TYPE.ADAPTER,
    new Set(['adapterId', 'baseModelId', 'baseModelDigest', 'tokenizerDigest', 'templateDigest']),
  ],
  [
    ARTIFACT_ROLE_TYPE.DEPLOYMENT_PACKAGE,
    new Set([
      'packageId',
      'packagedBaseModelDigest',
      'packagedAdapterDigest',
      'packagedTokenizerDigest',
      'packagedTemplateDigest',
      'recovery',
    ]),
  ],
  [ARTIFACT_ROLE_TYPE.DATASET_RELEASE, new Set(['datasetReleaseId', 'trainGroupIds', 'evalGroupIds'])],
]);
const FILE_KEYS = new Set(['filePath', 'byteLength', 'digest']);
const RECOVERY_KEYS = new Set(['recoveryConditionType', 'recoveryEvidenceDigest', 'recoverySteps']);
const EVAL_REPORT_KEYS = new Set([
  'reportId',
  'datasetReleaseId',
  'datasetDigest',
  'baseModelId',
  'baseModelDigest',
  'adapterDigest',
  'tokenizerDigest',
  'templateDigest',
  'metricNames',
  'denominatorScopeType',
  'records',
  'declaredCounts',
  'costSummary',
]);
const RECORD_KEYS = new Set(['sampleId', 'groupId', 'outcomeType', 'metrics', 'cost']);
const COST_KEYS = new Set([
  'statusType',
  'amountMicros',
  'currencyCode',
  'measurementBasisType',
  'unknownReasonCode',
]);
const DECLARED_COUNT_KEYS = new Set([
  'totalCount',
  'successCount',
  'failedCount',
  'timeoutCount',
  'refusedCount',
  'errorCount',
]);
const COST_SUMMARY_KEYS = new Set(['costStatusType', 'totalCostMicros', 'unknownCostCount']);
const RULES_KEYS = new Set([
  'rulesSchemaVersion',
  'metricNames',
  'costPolicyType',
  'metricCompletenessType',
  'successOnly',
]);

// ---------------------------------------------------------------------------
// Primitive readers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isWellFormed(value) {
  return typeof value === 'string' && value.isWellFormed();
}

function isNonEmptyString(value) {
  return isWellFormed(value) && value.trim() !== '' && !CONTROL_CHARACTER_PATTERN.test(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Append one structured diagnostic.
 *
 * @param {Array<object>} diagnostics
 * @param {{code: string, message: string, severityType?: string, location?: object}} entry
 * @returns {object} the stored diagnostic
 */
export function addDiagnostic(diagnostics, entry) {
  const diagnostic = {
    code: entry.code,
    severityType: entry.severityType ?? SEVERITY_TYPE.BLOCKING,
    message: entry.message,
    location: buildLocation(entry.location),
  };
  diagnostics.push(diagnostic);
  return diagnostic;
}

/** Drop undefined and null location values so the location is canonical JSON. */
export function buildLocation(location) {
  const result = {};
  if (!isPlainObject(location)) return result;
  for (const key of Object.keys(location).sort()) {
    const value = location[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && !value.isWellFormed()) continue;
    result[key] = value;
  }
  return result;
}

/** Count blocking diagnostics. */
export function countBlockingDiagnostics(diagnostics) {
  return diagnostics.filter((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING).length;
}

function checkClosedKeys(object, allowedKeys, diagnostics, location) {
  for (const key of Object.keys(object).sort()) {
    if (allowedKeys.has(key)) continue;
    addDiagnostic(diagnostics, {
      code: 'UnknownField',
      message: `field "${key}" is not part of the closed schema`,
      location: buildLocation({ ...location, fieldName: key }),
    });
  }
}

function readIdentifier(object, fieldName, diagnostics, location, required = true) {
  const value = object[fieldName];
  if (value === undefined || value === null) {
    if (required) {
      addDiagnostic(diagnostics, {
        code: 'MissingField',
        message: `required identifier "${fieldName}" is missing`,
        location: buildLocation({ ...location, fieldName }),
      });
    }
    return null;
  }
  if (!isWellFormed(value) || !IDENTIFIER_PATTERN.test(value)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidIdentifier',
      message: `"${fieldName}" must match ${IDENTIFIER_PATTERN.source}`,
      location: buildLocation({ ...location, fieldName }),
    });
    return null;
  }
  return value;
}

function readDigest(object, fieldName, diagnostics, location, required = true) {
  const value = object[fieldName];
  if (value === undefined || value === null) {
    if (required) {
      addDiagnostic(diagnostics, {
        code: 'MissingField',
        message: `required digest "${fieldName}" is missing`,
        location: buildLocation({ ...location, fieldName }),
      });
    }
    return null;
  }
  if (!isWellFormed(value)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidDigestFormat',
      message:
        `"${fieldName}" must be "sha256:" followed by 64 lowercase hex digits ` +
        '(the bare 64-digit form is accepted and normalised)',
      location: buildLocation({ ...location, fieldName }),
    });
    return null;
  }
  if (DIGEST_PATTERN.test(value)) return value;
  if (BARE_DIGEST_PATTERN.test(value)) return `sha256:${value}`;
  addDiagnostic(diagnostics, {
    code: 'InvalidDigestFormat',
    message:
      `"${fieldName}" must be "sha256:" followed by 64 lowercase hex digits ` +
      '(the bare 64-digit form is accepted and normalised)',
    location: buildLocation({ ...location, fieldName }),
  });
  return null;
}

function readEnum(object, fieldName, allowedValues, diagnostics, location, fallback = null) {
  const value = object[fieldName];
  if (value === undefined || value === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingField',
      message: `required classification "${fieldName}" is missing`,
      location: buildLocation({ ...location, fieldName }),
    });
    return fallback;
  }
  if (typeof value !== 'string' || !allowedValues.includes(value)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidClassification',
      message: `"${fieldName}" must be one of ${allowedValues.join(', ')}`,
      location: buildLocation({ ...location, fieldName }),
    });
    return fallback;
  }
  return value;
}

function readOptionalEnum(object, fieldName, allowedValues, diagnostics, location, fallback) {
  if (object[fieldName] === undefined || object[fieldName] === null) return fallback;
  return readEnum(object, fieldName, allowedValues, diagnostics, location, fallback);
}

function readIdentifierArray(object, fieldName, diagnostics, location, mismatches) {
  const value = object[fieldName];
  if (!Array.isArray(value)) {
    addDiagnostic(diagnostics, {
      code: 'MissingField',
      message: `required group list "${fieldName}" is missing or is not an array`,
      location: buildLocation({ ...location, fieldName }),
    });
    return [];
  }
  const identifiers = new Set();
  for (const entry of value) {
    if (!isNonEmptyString(entry) || !IDENTIFIER_PATTERN.test(entry)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidGroupIdentifier',
        message: `"${fieldName}" may only contain stable group identifiers`,
        location: buildLocation({ ...location, fieldName }),
      });
      continue;
    }
    if (identifiers.has(entry)) {
      addDiagnostic(diagnostics, {
        code: 'DuplicateGroupId',
        message: `group "${entry}" is declared more than once in "${fieldName}"`,
        location: buildLocation({ ...location, fieldName, groupId: entry }),
      });
      mismatches.push({
        itemType: 'GroupIdentifier',
        itemPath: `${location.artifactId ?? ''}#${fieldName}`,
        fieldName: 'groupId',
        expectedValue: 'unique',
        actualValue: entry,
      });
      continue;
    }
    identifiers.add(entry);
  }
  return [...identifiers].sort();
}

// ---------------------------------------------------------------------------
// Artifact file index
// ---------------------------------------------------------------------------

/**
 * Derive the identity digest of an artifact from its declared file index.
 *
 * The index is the artifact's complete identity statement: file paths, declared
 * byte lengths and per-file SHA-256 values. Two artifacts with the same files
 * under different identities are therefore distinguishable, and an artifact
 * cannot keep its identity after its index changes.
 *
 * @param {{artifactId?: string|null, artifactRoleType?: string|null, files: Array<object>}} artifact
 * @returns {string} `sha256:` digest over the canonical file index
 */
export function computeArtifactDigest(artifact) {
  const files = Array.isArray(artifact?.files)
    ? artifact.files
        .filter((file) => isPlainObject(file))
        .map((file) => ({
          digest: normalizeDigestText(file.digest),
          filePath: file.filePath ?? null,
          byteLength: isNonNegativeInteger(file.byteLength) ? file.byteLength : null,
        }))
        .sort((left, right) => {
          const leftPath = left.filePath ?? '';
          const rightPath = right.filePath ?? '';
          return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
        })
    : [];
  return canonicalDigest({
    artifactId: artifact?.artifactId ?? null,
    artifactRoleType: artifact?.artifactRoleType ?? null,
    files,
  });
}

/**
 * Normalise a declared digest string to the prefixed form.
 *
 * Producers and readers agree on one spelling; anything unusable becomes null so
 * the digest stays reproducible from the declaration alone.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeDigestText(value) {
  if (typeof value !== 'string' || !value.isWellFormed()) return null;
  if (DIGEST_PATTERN.test(value)) return value;
  if (BARE_DIGEST_PATTERN.test(value)) return `sha256:${value}`;
  return null;
}

function normalizeFiles(artifact, diagnostics, location, missingItems, mismatchItems) {
  const rawFiles = artifact.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    addDiagnostic(diagnostics, {
      code: 'MissingArtifactFileIndex',
      message: 'an artifact must declare a non-empty file list with an expected SHA-256 per file',
      location: buildLocation({ ...location, fieldName: 'files' }),
    });
    missingItems.push({
      itemType: 'ArtifactFileIndex',
      itemPath: location.artifactId ?? '',
      detail: 'the artifact declares no file index',
    });
    return [];
  }

  const files = [];
  const seenPaths = new Set();
  for (const entry of rawFiles) {
    if (!isPlainObject(entry)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidArtifactFileEntry',
        message: 'each file entry must be an object',
        location: buildLocation({ ...location, fieldName: 'files' }),
      });
      continue;
    }
    checkClosedKeys(entry, FILE_KEYS, diagnostics, location);
    const fileLocation = { ...location, fieldName: 'files' };
    const syntax = validateRelativePathSyntax(entry.filePath, { allowTrailingSlash: false });
    let filePath = null;
    if (!syntax.ok) {
      addDiagnostic(diagnostics, {
        code: 'InvalidArtifactFilePath',
        message: `declared file path is not a safe repository-relative path (${syntax.reason}: ${syntax.detail})`,
        location: buildLocation({ ...fileLocation, filePath: typeof entry.filePath === 'string' ? entry.filePath : null }),
      });
      mismatchItems.push({
        itemType: 'ArtifactFile',
        itemPath: typeof entry.filePath === 'string' ? entry.filePath : '',
        fieldName: 'filePath',
        expectedValue: 'safe relative path',
        actualValue: syntax.reason ?? 'invalid',
      });
    } else {
      filePath = entry.filePath;
    }

    const byteLengthValid = isNonNegativeInteger(entry.byteLength);
    if (!byteLengthValid) {
      addDiagnostic(diagnostics, {
        code: 'InvalidArtifactFileByteLength',
        message: 'declared byte length must be a non-negative integer',
        location: buildLocation({ ...fileLocation, filePath }),
      });
      missingItems.push({
        itemType: 'ArtifactFileByteLength',
        itemPath: filePath ?? '',
        detail: 'no usable byte length is declared',
      });
    }

    const digest = readDigest(entry, 'digest', diagnostics, fileLocation, true);
    if (digest === null) {
      missingItems.push({
        itemType: 'ArtifactFileDigest',
        itemPath: filePath ?? '',
        detail: 'no usable expected SHA-256 is declared',
      });
    }

    if (filePath === null) continue;
    if (seenPaths.has(filePath)) {
      addDiagnostic(diagnostics, {
        code: 'DuplicateArtifactFile',
        message: `file "${filePath}" is declared more than once in one artifact`,
        location: buildLocation({ ...fileLocation, filePath }),
      });
      mismatchItems.push({
        itemType: 'ArtifactFile',
        itemPath: filePath,
        fieldName: 'filePath',
        expectedValue: 'unique',
        actualValue: filePath,
      });
      continue;
    }
    seenPaths.add(filePath);
    if (digest === null || !byteLengthValid) continue;
    files.push({ filePath, byteLength: entry.byteLength, digest });
  }

  files.sort((left, right) => (left.filePath < right.filePath ? -1 : left.filePath > right.filePath ? 1 : 0));
  return files;
}

function normalizeRecovery(artifact, diagnostics, location, missingItems, mismatches) {
  const rawRecovery = artifact.recovery;
  if (!isPlainObject(rawRecovery)) {
    addDiagnostic(diagnostics, {
      code: 'MissingRecoveryCondition',
      message: 'a deployment package must declare its rollback condition, evidence digest and steps',
      location: buildLocation({ ...location, fieldName: 'recovery' }),
    });
    missingItems.push({
      itemType: 'RecoveryCondition',
      itemPath: location.artifactId ?? '',
      detail: 'deployment package declares no recovery block',
    });
    return null;
  }
  checkClosedKeys(rawRecovery, RECOVERY_KEYS, diagnostics, location);
  const recoveryConditionType = readEnum(
    rawRecovery,
    'recoveryConditionType',
    Object.values(RECOVERY_CONDITION_TYPE),
    diagnostics,
    location,
  );
  const recoveryEvidenceDigest = readDigest(rawRecovery, 'recoveryEvidenceDigest', diagnostics, location, true);
  const steps = rawRecovery.recoverySteps;
  const recoverySteps = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    addDiagnostic(diagnostics, {
      code: 'MissingRecoverySteps',
      message: 'a deployment package must declare at least one recovery step',
      location: buildLocation({ ...location, fieldName: 'recoverySteps' }),
    });
    missingItems.push({
      itemType: 'RecoverySteps',
      itemPath: location.artifactId ?? '',
      detail: 'deployment package declares no recovery step',
    });
  } else {
    for (const step of steps) {
      if (!isNonEmptyString(step)) {
        addDiagnostic(diagnostics, {
          code: 'InvalidRecoveryStep',
          message: 'each recovery step must be a non-empty string',
          location: buildLocation({ ...location, fieldName: 'recoverySteps' }),
        });
        continue;
      }
      recoverySteps.push(step);
    }
    recoverySteps.sort();
  }
  if (recoveryConditionType === null || recoveryEvidenceDigest === null || recoverySteps.length === 0) {
    mismatches.push({
      itemType: 'RecoveryCondition',
      itemPath: location.artifactId ?? '',
      fieldName: 'recovery',
      expectedValue: 'declared condition, evidence digest and steps',
      actualValue: 'incomplete',
    });
  }
  return { recoveryConditionType, recoveryEvidenceDigest, recoverySteps };
}

function normalizeArtifact(rawArtifact, index, diagnostics, missingItems, mismatches) {
  if (!isPlainObject(rawArtifact)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidArtifactShape',
      message: `artifact at index ${index} must be an object`,
      location: { artifactIndex: index },
    });
    return null;
  }

  const artifactId = readIdentifier(rawArtifact, 'artifactId', diagnostics, { artifactIndex: index });
  const artifactRoleType = readEnum(
    rawArtifact,
    'artifactRoleType',
    ARTIFACT_ROLE_TYPES,
    diagnostics,
    { artifactIndex: index },
  );
  if (artifactId === null || artifactRoleType === null) return null;

  const location = { artifactId, artifactRoleType };
  const roleKeys = ARTIFACT_ROLE_KEYS.get(artifactRoleType);
  const allowedKeys = new Set([...ARTIFACT_COMMON_KEYS, ...roleKeys]);
  checkClosedKeys(rawArtifact, allowedKeys, diagnostics, location);

  const files = normalizeFiles(rawArtifact, diagnostics, location, missingItems, mismatches);
  const declaredDigest = readDigest(rawArtifact, 'artifactDigest', diagnostics, location, true);

  const artifact = {
    artifactId,
    artifactRoleType,
    artifactDigest: declaredDigest,
    computedArtifactDigest: computeArtifactDigest({ artifactId, artifactRoleType, files }),
    files,
    baseModelId: null,
    tokenizerId: null,
    templateId: null,
    adapterId: null,
    packageId: null,
    datasetReleaseId: null,
    trainGroupIds: [],
    evalGroupIds: [],
    compatibility: null,
    packaged: null,
    recovery: null,
  };

  if (declaredDigest !== null && declaredDigest !== artifact.computedArtifactDigest) {
    addDiagnostic(diagnostics, {
      code: 'ArtifactDigestMismatch',
      message: 'the declared artifact digest is not reproduced by the declared file index',
      location: buildLocation({ ...location, fieldName: 'artifactDigest' }),
    });
    mismatches.push({
      itemType: 'ArtifactDigest',
      itemPath: artifactId,
      fieldName: 'artifactDigest',
      expectedValue: artifact.computedArtifactDigest,
      actualValue: declaredDigest,
    });
  }

  switch (artifactRoleType) {
    case ARTIFACT_ROLE_TYPE.BASE_MODEL: {
      artifact.baseModelId = readIdentifier(rawArtifact, 'baseModelId', diagnostics, location);
      break;
    }
    case ARTIFACT_ROLE_TYPE.TOKENIZER: {
      artifact.tokenizerId = readIdentifier(rawArtifact, 'tokenizerId', diagnostics, location);
      break;
    }
    case ARTIFACT_ROLE_TYPE.PROMPT_TEMPLATE: {
      artifact.templateId = readIdentifier(rawArtifact, 'templateId', diagnostics, location);
      break;
    }
    case ARTIFACT_ROLE_TYPE.ADAPTER: {
      artifact.adapterId = readIdentifier(rawArtifact, 'adapterId', diagnostics, location);
      artifact.compatibility = {
        baseModelId: readIdentifier(rawArtifact, 'baseModelId', diagnostics, location),
        baseModelDigest: readDigest(rawArtifact, 'baseModelDigest', diagnostics, location),
        tokenizerDigest: readDigest(rawArtifact, 'tokenizerDigest', diagnostics, location),
        templateDigest: readDigest(rawArtifact, 'templateDigest', diagnostics, location),
      };
      break;
    }
    case ARTIFACT_ROLE_TYPE.DEPLOYMENT_PACKAGE: {
      artifact.packageId = readIdentifier(rawArtifact, 'packageId', diagnostics, location);
      const packaged = {
        baseModelDigest: readDigest(rawArtifact, 'packagedBaseModelDigest', diagnostics, location),
        adapterDigest: readDigest(rawArtifact, 'packagedAdapterDigest', diagnostics, location),
        tokenizerDigest: readDigest(rawArtifact, 'packagedTokenizerDigest', diagnostics, location),
        templateDigest: readDigest(rawArtifact, 'packagedTemplateDigest', diagnostics, location),
      };
      artifact.packaged = packaged;
      artifact.recovery = normalizeRecovery(rawArtifact, diagnostics, location, missingItems, mismatches);
      break;
    }
    case ARTIFACT_ROLE_TYPE.DATASET_RELEASE: {
      artifact.datasetReleaseId = readIdentifier(rawArtifact, 'datasetReleaseId', diagnostics, location);
      artifact.trainGroupIds = readIdentifierArray(rawArtifact, 'trainGroupIds', diagnostics, location, mismatches);
      artifact.evalGroupIds = readIdentifierArray(rawArtifact, 'evalGroupIds', diagnostics, location, mismatches);
      break;
    }
    default:
      break;
  }

  return artifact;
}

// ---------------------------------------------------------------------------
// Evaluation records
// ---------------------------------------------------------------------------

function normalizeCost(rawCost, diagnostics, location, mismatches) {
  const empty = {
    statusType: COST_STATUS_TYPE.UNKNOWN,
    amountMicros: null,
    currencyCode: null,
    measurementBasisType: null,
    unknownReasonCode: 'CostRecordAbsent',
  };

  if (rawCost === undefined || rawCost === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingCostRecord',
      message: 'every evaluation record must carry an explicit cost; an absent cost is unknown, never zero',
      location: buildLocation({ ...location, fieldName: 'cost' }),
    });
    mismatches.push({
      itemType: 'CostRecord',
      itemPath: location.sampleId ?? '',
      fieldName: 'cost',
      expectedValue: 'explicit cost record',
      actualValue: 'absent',
    });
    return empty;
  }
  if (!isPlainObject(rawCost)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCostRecord',
      message: 'cost must be an object with a statusType of Measured or Unknown',
      location: buildLocation({ ...location, fieldName: 'cost' }),
    });
    return empty;
  }
  checkClosedKeys(rawCost, COST_KEYS, diagnostics, location);
  const statusType = readEnum(rawCost, 'statusType', Object.values(COST_STATUS_TYPE), diagnostics, location);
  if (statusType === null) return empty;

  if (statusType === COST_STATUS_TYPE.UNKNOWN) {
    if (rawCost.amountMicros !== undefined && rawCost.amountMicros !== null) {
      addDiagnostic(diagnostics, {
        code: 'UnknownCostCarriesAmount',
        message: 'an unknown cost must not carry an amount; declare Measured with a measurement basis instead',
        location: buildLocation({ ...location, fieldName: 'amountMicros' }),
      });
      mismatches.push({
        itemType: 'CostRecord',
        itemPath: location.sampleId ?? '',
        fieldName: 'amountMicros',
        expectedValue: 'absent for an unknown cost',
        actualValue: 'present',
      });
    }
    const unknownReasonCode = isNonEmptyString(rawCost.unknownReasonCode) ? rawCost.unknownReasonCode : null;
    if (unknownReasonCode === null) {
      addDiagnostic(diagnostics, {
        code: 'MissingUnknownCostReason',
        message: 'an unknown cost must state why it is unknown',
        location: buildLocation({ ...location, fieldName: 'unknownReasonCode' }),
      });
    }
    return {
      statusType,
      amountMicros: null,
      currencyCode: null,
      measurementBasisType: null,
      unknownReasonCode: unknownReasonCode ?? 'UnstatedUnknownReason',
    };
  }

  const amountMicros = rawCost.amountMicros;
  const amountOk = isNonNegativeInteger(amountMicros);
  if (!amountOk) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCostAmount',
      message: 'a measured cost needs a non-negative integer amount in micros',
      location: buildLocation({ ...location, fieldName: 'amountMicros' }),
    });
  }
  const currencyCode = isWellFormed(rawCost.currencyCode) && CURRENCY_PATTERN.test(rawCost.currencyCode)
    ? rawCost.currencyCode
    : null;
  if (currencyCode === null) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCurrencyCode',
      message: 'a measured cost needs an ISO 4217 currency code',
      location: buildLocation({ ...location, fieldName: 'currencyCode' }),
    });
  }
  const measurementBasisType = Object.values(COST_MEASUREMENT_BASIS_TYPE).includes(rawCost.measurementBasisType)
    ? rawCost.measurementBasisType
    : null;
  if (measurementBasisType === null) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCostMeasurementBasis',
      message: `a measured cost needs a measurement basis: ${Object.values(COST_MEASUREMENT_BASIS_TYPE).join(', ')}`,
      location: buildLocation({ ...location, fieldName: 'measurementBasisType' }),
    });
  }

  if (amountOk && amountMicros === 0 && measurementBasisType !== COST_MEASUREMENT_BASIS_TYPE.LOCAL_COMPUTE_NO_CHARGE) {
    addDiagnostic(diagnostics, {
      code: 'UnknownCostDisguisedAsZero',
      message:
        'a zero amount is accepted only with the LocalComputeNoCharge basis; otherwise an unmeasured cost is being recorded as zero',
      location: buildLocation({ ...location, fieldName: 'amountMicros' }),
    });
    mismatches.push({
      itemType: 'CostRecord',
      itemPath: location.sampleId ?? '',
      fieldName: 'amountMicros',
      expectedValue: 'Measured with a measurement basis that supports the amount',
      actualValue: '0',
    });
  }

  if (!amountOk || currencyCode === null || measurementBasisType === null) {
    return {
      statusType: COST_STATUS_TYPE.UNKNOWN,
      amountMicros: null,
      currencyCode: null,
      measurementBasisType: null,
      unknownReasonCode: 'InvalidMeasuredCost',
    };
  }

  return {
    statusType: COST_STATUS_TYPE.MEASURED,
    amountMicros,
    currencyCode,
    measurementBasisType,
    unknownReasonCode: null,
  };
}

function normalizeRecord(rawRecord, index, metricNames, diagnostics, mismatches) {
  if (!isPlainObject(rawRecord)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidEvalRecordShape',
      message: `evaluation record at index ${index} must be an object`,
      location: { recordIndex: index },
    });
    return null;
  }
  checkClosedKeys(rawRecord, RECORD_KEYS, diagnostics, { recordIndex: index });
  const sampleId = readIdentifier(rawRecord, 'sampleId', diagnostics, { recordIndex: index });
  const groupId = readIdentifier(rawRecord, 'groupId', diagnostics, { recordIndex: index });
  const outcomeType = readEnum(
    rawRecord,
    'outcomeType',
    OUTCOME_TYPES,
    diagnostics,
    { recordIndex: index },
  );
  const location = { recordIndex: index, sampleId, groupId };

  const metrics = {};
  const rawMetrics = rawRecord.metrics;
  if (rawMetrics !== undefined && rawMetrics !== null && !isPlainObject(rawMetrics)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidMetricObject',
      message: 'record metrics must be an object of predefined metric names',
      location: buildLocation({ ...location, fieldName: 'metrics' }),
    });
  } else if (isPlainObject(rawMetrics)) {
    for (const metricName of Object.keys(rawMetrics).sort()) {
      if (!metricNames.includes(metricName)) {
        addDiagnostic(diagnostics, {
          code: 'UnknownMetricName',
          message: `metric "${metricName}" is not declared in evalReport.metricNames`,
          location: buildLocation({ ...location, fieldName: 'metrics', metricName }),
        });
        continue;
      }
      const value = rawMetrics[metricName];
      if (!isFiniteNumber(value)) {
        addDiagnostic(diagnostics, {
          code: 'InvalidMetricValue',
          message: `metric "${metricName}" must be a finite number`,
          location: buildLocation({ ...location, fieldName: 'metrics', metricName }),
        });
        continue;
      }
      metrics[metricName] = value;
    }
  }

  const cost = normalizeCost(rawRecord.cost, diagnostics, location, mismatches);

  if (sampleId === null || groupId === null || outcomeType === null) return null;
  return { sampleId, groupId, outcomeType, metrics, cost };
}

function normalizeDeclaredCounts(rawCounts, diagnostics, mismatches) {
  if (rawCounts === undefined || rawCounts === null) return null;
  if (!isPlainObject(rawCounts)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidDeclaredCounts',
      message: 'declaredCounts must be an object of non-negative integers',
      location: { fieldName: 'declaredCounts' },
    });
    return null;
  }
  checkClosedKeys(rawCounts, DECLARED_COUNT_KEYS, diagnostics, { fieldName: 'declaredCounts' });
  const counts = {};
  let ok = true;
  for (const fieldName of [...DECLARED_COUNT_KEYS].sort()) {
    const value = rawCounts[fieldName];
    if (!isNonNegativeInteger(value)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidDeclaredCount',
        message: `declared count "${fieldName}" must be a non-negative integer`,
        location: { fieldName: 'declaredCounts', countName: fieldName },
      });
      ok = false;
      continue;
    }
    counts[fieldName] = value;
  }
  if (!ok) return null;
  const outcomeTotal =
    counts.successCount + counts.failedCount + counts.timeoutCount + counts.refusedCount + counts.errorCount;
  if (outcomeTotal !== counts.totalCount) {
    addDiagnostic(diagnostics, {
      code: 'InvalidDeclaredCounts',
      message: `declared outcome counts sum to ${outcomeTotal}, which disagrees with totalCount ${counts.totalCount}`,
      location: { fieldName: 'declaredCounts' },
    });
    mismatches.push({
      itemType: 'DeclaredCounts',
      itemPath: 'evalReport.declaredCounts',
      fieldName: 'totalCount',
      expectedValue: String(outcomeTotal),
      actualValue: String(counts.totalCount),
    });
    return null;
  }
  return counts;
}

function normalizeCostSummary(rawSummary, diagnostics, mismatches) {
  if (rawSummary === undefined || rawSummary === null) return null;
  if (!isPlainObject(rawSummary)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCostSummary',
      message: 'costSummary must be an object',
      location: { fieldName: 'costSummary' },
    });
    return null;
  }
  checkClosedKeys(rawSummary, COST_SUMMARY_KEYS, diagnostics, { fieldName: 'costSummary' });
  const costStatusType = readEnum(
    rawSummary,
    'costStatusType',
    Object.values(COST_SUMMARY_STATUS_TYPE),
    diagnostics,
    { fieldName: 'costSummary' },
  );
  const rawTotal = rawSummary.totalCostMicros;
  const unknownCostCount = rawSummary.unknownCostCount;
  let ok = costStatusType !== null;

  let totalCostMicros = null;
  if (costStatusType === COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED) {
    if (!isNonNegativeInteger(rawTotal)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidCostSummary',
        message: 'a complete cost summary must state totalCostMicros as a non-negative integer',
        location: { fieldName: 'costSummary', countName: 'totalCostMicros' },
      });
      ok = false;
    } else {
      totalCostMicros = rawTotal;
    }
  } else if (rawTotal !== undefined && rawTotal !== null) {
    // An incomplete summary that carries a number would be read as a total.
    addDiagnostic(diagnostics, {
      code: 'InvalidCostSummary',
      message: 'an incomplete cost summary must not state a total; the unknown readings would be presented as a sum',
      location: { fieldName: 'costSummary', countName: 'totalCostMicros' },
    });
    ok = false;
  }

  if (!isNonNegativeInteger(unknownCostCount)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidCostSummary',
      message: 'costSummary.unknownCostCount must be a non-negative integer',
      location: { fieldName: 'costSummary', countName: 'unknownCostCount' },
    });
    ok = false;
  }
  if (!ok) {
    mismatches.push({
      itemType: 'CostSummary',
      itemPath: 'evalReport.costSummary',
      fieldName: 'costSummary',
      expectedValue: 'closed cost summary',
      actualValue: 'invalid',
    });
    return null;
  }
  return { costStatusType, totalCostMicros, unknownCostCount };
}

function normalizeEvalReport(rawReport, diagnostics, missingItems, mismatches) {
  if (!isPlainObject(rawReport)) {
    addDiagnostic(diagnostics, {
      code: 'MissingEvalReport',
      message: 'the manifest must declare one evaluation report',
      location: { fieldName: 'evalReport' },
    });
    missingItems.push({
      itemType: 'EvalReport',
      itemPath: 'evalReport',
      detail: 'no evaluation report is declared',
    });
    return null;
  }
  checkClosedKeys(rawReport, EVAL_REPORT_KEYS, diagnostics, {});

  const reportId = readIdentifier(rawReport, 'reportId', diagnostics, {});
  const datasetReleaseId = readIdentifier(rawReport, 'datasetReleaseId', diagnostics, {});
  const datasetDigest = readDigest(rawReport, 'datasetDigest', diagnostics, {});
  const baseModelId = readIdentifier(rawReport, 'baseModelId', diagnostics, {});
  const baseModelDigest = readDigest(rawReport, 'baseModelDigest', diagnostics, {});
  const adapterDigest = readDigest(rawReport, 'adapterDigest', diagnostics, {}, false);
  const tokenizerDigest = readDigest(rawReport, 'tokenizerDigest', diagnostics, {});
  const templateDigest = readDigest(rawReport, 'templateDigest', diagnostics, {});

  const metricNames = [];
  const rawMetricNames = rawReport.metricNames;
  if (!Array.isArray(rawMetricNames) || rawMetricNames.length === 0) {
    addDiagnostic(diagnostics, {
      code: 'InvalidMetricNames',
      message: 'evalReport.metricNames must be a non-empty array of predefined metric names',
      location: { fieldName: 'metricNames' },
    });
  } else {
    const seen = new Set();
    for (const metricName of rawMetricNames) {
      if (!isNonEmptyString(metricName)) {
        addDiagnostic(diagnostics, {
          code: 'InvalidMetricNames',
          message: 'every metric name must be a non-empty string',
          location: { fieldName: 'metricNames' },
        });
        continue;
      }
      if (seen.has(metricName)) {
        addDiagnostic(diagnostics, {
          code: 'DuplicateMetricName',
          message: `metric "${metricName}" is declared more than once`,
          location: { fieldName: 'metricNames', metricName },
        });
        continue;
      }
      seen.add(metricName);
      metricNames.push(metricName);
    }
    metricNames.sort();
  }
  if (metricNames.length === 0) {
    missingItems.push({
      itemType: 'MetricNames',
      itemPath: 'evalReport.metricNames',
      detail: 'no predefined metric name is declared',
    });
  }

  const denominatorScopeType = readEnum(
    rawReport,
    'denominatorScopeType',
    Object.values(DENOMINATOR_SCOPE_TYPE),
    diagnostics,
    {},
  );

  const records = [];
  const rawRecords = rawReport.records;
  if (!Array.isArray(rawRecords)) {
    addDiagnostic(diagnostics, {
      code: 'MissingEvalRecords',
      message: 'evalReport.records must be an array of evaluation records',
      location: { fieldName: 'records' },
    });
  } else {
    const sampleIds = new Set();
    for (let index = 0; index < rawRecords.length; index += 1) {
      const record = normalizeRecord(rawRecords[index], index, metricNames, diagnostics, mismatches);
      if (record === null) continue;
      if (sampleIds.has(record.sampleId)) {
        addDiagnostic(diagnostics, {
          code: 'DuplicateSampleId',
          message: `sample "${record.sampleId}" is recorded more than once`,
          location: { sampleId: record.sampleId },
        });
        mismatches.push({
          itemType: 'EvalRecord',
          itemPath: record.sampleId,
          fieldName: 'sampleId',
          expectedValue: 'unique',
          actualValue: record.sampleId,
        });
        continue;
      }
      sampleIds.add(record.sampleId);
      records.push(record);
    }
  }

  records.sort((left, right) => {
    if (left.sampleId !== right.sampleId) return left.sampleId < right.sampleId ? -1 : 1;
    const leftText = canonicalDigest(left);
    const rightText = canonicalDigest(right);
    return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
  });

  if (records.length === 0) {
    addDiagnostic(diagnostics, {
      code: 'EmptyEvalRecords',
      message: 'an evaluation report must contain at least one recorded attempt',
      location: { fieldName: 'records' },
    });
    missingItems.push({
      itemType: 'EvalRecords',
      itemPath: 'evalReport.records',
      detail: 'the evaluation report carries no attempt',
    });
  }

  return {
    reportId,
    datasetReleaseId,
    datasetDigest,
    baseModelId,
    baseModelDigest,
    adapterDigest,
    tokenizerDigest,
    templateDigest,
    metricNames,
    denominatorScopeType,
    records,
    declaredCounts: normalizeDeclaredCounts(rawReport.declaredCounts, diagnostics, mismatches),
    costSummary: normalizeCostSummary(rawReport.costSummary, diagnostics, mismatches),
  };
}

// ---------------------------------------------------------------------------
// Manifest normalisation
// ---------------------------------------------------------------------------

/**
 * Normalise one experiment manifest into the closed internal shape.
 *
 * @param {unknown} input
 * @returns {{ok: boolean, manifest: object|null, diagnostics: Array<object>,
 *   missingItems: Array<object>, mismatchItems: Array<object>}}
 */
export function normalizeManifest(input) {
  const diagnostics = [];
  const missingItems = [];
  const mismatchItems = [];

  if (!isPlainObject(input)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidManifestShape',
      message: 'an experiment manifest must be a JSON object',
    });
    return { ok: false, manifest: null, diagnostics, missingItems, mismatchItems };
  }

  checkClosedKeys(input, MANIFEST_KEYS, diagnostics, {});

  if (input.manifestSchemaVersion !== MANIFEST_SCHEMA_VERSION) {
    addDiagnostic(diagnostics, {
      code: 'UnsupportedManifestSchemaVersion',
      message: `manifestSchemaVersion must be ${MANIFEST_SCHEMA_VERSION}`,
      location: { fieldName: 'manifestSchemaVersion' },
    });
  }

  const experimentId = readIdentifier(input, 'experimentId', diagnostics, {});
  const description = isNonEmptyString(input.description) ? input.description : null;

  const artifacts = [];
  const rawArtifacts = input.artifacts;
  if (!Array.isArray(rawArtifacts)) {
    addDiagnostic(diagnostics, {
      code: 'MissingArtifacts',
      message: 'artifacts must be an array of declared artifacts',
      location: { fieldName: 'artifacts' },
    });
  } else {
    const countsByRole = new Map();
    for (let index = 0; index < rawArtifacts.length; index += 1) {
      const artifact = normalizeArtifact(rawArtifacts[index], index, diagnostics, missingItems, mismatchItems);
      if (artifact === null) continue;
      const seenCount = (countsByRole.get(artifact.artifactRoleType) ?? 0) + 1;
      countsByRole.set(artifact.artifactRoleType, seenCount);
      if (seenCount > 1) {
        addDiagnostic(diagnostics, {
          code: 'DuplicateArtifactRole',
          message: `role "${artifact.artifactRoleType}" is declared more than once; one role is at most one artifact`,
          location: { artifactId: artifact.artifactId, artifactRoleType: artifact.artifactRoleType },
        });
        mismatchItems.push({
          itemType: 'ArtifactRole',
          itemPath: artifact.artifactRoleType,
          fieldName: 'artifactRoleType',
          expectedValue: 'at most one artifact per role',
          actualValue: artifact.artifactId,
        });
        continue;
      }
      artifacts.push(artifact);
    }
  }

  artifacts.sort((left, right) => {
    if (left.artifactId !== right.artifactId) return left.artifactId < right.artifactId ? -1 : 1;
    return left.artifactRoleType < right.artifactRoleType ? -1 : 1;
  });

  const declaredRoles = new Set(artifacts.map((artifact) => artifact.artifactRoleType));
  const requiredRoleTypes = REQUIRED_ARTIFACT_ROLE_TYPES;
  for (const roleType of requiredRoleTypes) {
    if (declaredRoles.has(roleType)) continue;
    addDiagnostic(diagnostics, {
      code: 'MissingArtifactRole',
      message: `required artifact role "${roleType}" is not declared`,
      location: { artifactRoleType: roleType },
    });
    missingItems.push({
      itemType: 'ArtifactRole',
      itemPath: roleType,
      detail: `no ${roleType} artifact is declared`,
    });
  }

  const evalReport = normalizeEvalReport(input.evalReport, diagnostics, missingItems, mismatchItems);

  // Duplicate identity digests across artifacts defeat every later comparison,
  // so they are refused here instead of being silently tolerated.
  const seenArtifactDigests = new Set();
  for (const artifact of artifacts) {
    if (artifact.artifactDigest === null) continue;
    if (seenArtifactDigests.has(artifact.artifactDigest)) {
      addDiagnostic(diagnostics, {
        code: 'DuplicateArtifactDigest',
        message: 'two artifacts declare the same identity digest; their provenance is ambiguous',
        location: { artifactId: artifact.artifactId, artifactDigest: artifact.artifactDigest },
      });
      mismatchItems.push({
        itemType: 'ArtifactDigest',
        itemPath: artifact.artifactId,
        fieldName: 'artifactDigest',
        expectedValue: 'unique',
        actualValue: artifact.artifactDigest,
      });
      continue;
    }
    seenArtifactDigests.add(artifact.artifactDigest);
  }

  const manifest = {
    manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
    experimentId,
    description,
    artifacts,
    evalReport,
  };
  manifest.manifestDigest = canonicalDigest(manifest);

  const sortedMismatchItems = sortItems(mismatchItems);
  const sortedMissingItems = sortItems(missingItems);

  return {
    ok: countBlockingDiagnostics(diagnostics) === 0,
    manifest,
    diagnostics,
    missingItems: sortedMissingItems,
    mismatchItems: sortedMismatchItems,
  };
}

/**
 * Return the single artifact declared for one role.
 *
 * @param {object|null} manifest a normalised manifest
 * @param {string} roleType one of ARTIFACT_ROLE_TYPE
 * @returns {object|null} the artifact, or null when the role is not declared
 */
export function detectRole(manifest, roleType) {
  const artifacts = manifest?.artifacts ?? [];
  for (const artifact of artifacts) {
    if (artifact.artifactRoleType === roleType) return artifact;
  }
  return null;
}

/** Sort item lists by a stable key so report digests do not depend on discovery order. */
export function sortItems(items) {
  return items.slice().sort((left, right) => {
    const leftKey = `${left.itemType ?? ''}\u0000${left.itemPath ?? ''}\u0000${left.fieldName ?? ''}`;
    const rightKey = `${right.itemType ?? ''}\u0000${right.itemPath ?? ''}\u0000${right.fieldName ?? ''}`;
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    const leftValue = `${left.expectedValue ?? ''}\u0000${left.actualValue ?? ''}`;
    const rightValue = `${right.expectedValue ?? ''}\u0000${right.actualValue ?? ''}`;
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
}

/** Sort and deduplicate diagnostics for a stable report digest. */
export function sortDiagnostics(diagnostics) {
  const keyed = diagnostics.map((entry) => ({
    entry,
    key: `${entry.severityType ?? ''}\u0000${entry.code}\u0000${entry.message}\u0000${canonicalDigest(entry.location ?? {})}`,
  }));
  keyed.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const seen = new Set();
  const sorted = [];
  for (const item of keyed) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    sorted.push(item.entry);
  }
  return sorted;
}

// ---------------------------------------------------------------------------
// Aggregation rules
// ---------------------------------------------------------------------------

/** Default aggregation rules: every attempt counted, unknown costs reported. */
export const DEFAULT_RULES = Object.freeze({
  rulesSchemaVersion: RULES_SCHEMA_VERSION,
  metricNames: null,
  costPolicyType: COST_POLICY_TYPE.REPORT_UNKNOWN_EXPLICITLY,
  metricCompletenessType: METRIC_COMPLETENESS_TYPE.ALLOW_MISSING,
  successOnly: false,
});

/**
 * Normalise the aggregation rules.
 *
 * @param {unknown} input
 * @returns {{ok: boolean, rules: object, diagnostics: Array<object>}}
 */
export function normalizeRules(input) {
  const diagnostics = [];
  if (input === undefined || input === null) {
    return { ok: true, rules: { ...DEFAULT_RULES }, diagnostics };
  }
  if (!isPlainObject(input)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidRulesShape',
      message: 'aggregation rules must be an object',
    });
    return { ok: false, rules: { ...DEFAULT_RULES }, diagnostics };
  }
  checkClosedKeys(input, RULES_KEYS, diagnostics, { fieldName: 'rules' });
  if (input.rulesSchemaVersion !== undefined && input.rulesSchemaVersion !== RULES_SCHEMA_VERSION) {
    addDiagnostic(diagnostics, {
      code: 'UnsupportedRulesSchemaVersion',
      message: `rulesSchemaVersion must be ${RULES_SCHEMA_VERSION}`,
      location: { fieldName: 'rulesSchemaVersion' },
    });
  }

  let metricNames = null;
  if (input.metricNames !== undefined && input.metricNames !== null) {
    if (!Array.isArray(input.metricNames) || input.metricNames.length === 0) {
      addDiagnostic(diagnostics, {
        code: 'InvalidRulesMetricNames',
        message: 'rules.metricNames must be a non-empty array when supplied',
        location: { fieldName: 'metricNames' },
      });
    } else {
      const unique = new Set();
      for (const metricName of input.metricNames) {
        if (!isNonEmptyString(metricName)) {
          addDiagnostic(diagnostics, {
            code: 'InvalidRulesMetricNames',
            message: 'every rule metric name must be a non-empty string',
            location: { fieldName: 'metricNames' },
          });
          continue;
        }
        unique.add(metricName);
      }
      metricNames = [...unique].sort();
    }
  }

  const costPolicyType = readOptionalEnum(
    input,
    'costPolicyType',
    Object.values(COST_POLICY_TYPE),
    diagnostics,
    { fieldName: 'rules' },
    COST_POLICY_TYPE.REPORT_UNKNOWN_EXPLICITLY,
  );
  const metricCompletenessType = readOptionalEnum(
    input,
    'metricCompletenessType',
    Object.values(METRIC_COMPLETENESS_TYPE),
    diagnostics,
    { fieldName: 'rules' },
    METRIC_COMPLETENESS_TYPE.ALLOW_MISSING,
  );
  let successOnly = false;
  if (input.successOnly !== undefined && input.successOnly !== null) {
    if (typeof input.successOnly !== 'boolean') {
      addDiagnostic(diagnostics, {
        code: 'InvalidRulesSuccessOnly',
        message: 'rules.successOnly must be a boolean',
        location: { fieldName: 'successOnly' },
      });
    } else {
      successOnly = input.successOnly;
    }
  }

  const rules = {
    rulesSchemaVersion: RULES_SCHEMA_VERSION,
    metricNames,
    costPolicyType: costPolicyType === null ? COST_POLICY_TYPE.REPORT_UNKNOWN_EXPLICITLY : costPolicyType,
    metricCompletenessType:
      metricCompletenessType === null ? METRIC_COMPLETENESS_TYPE.ALLOW_MISSING : metricCompletenessType,
    successOnly,
  };
  return { ok: countBlockingDiagnostics(diagnostics) === 0, rules, diagnostics };
}

/** Digest of the normalised rules; two reports may only be compared when it matches. */
export function computeRulesDigest(rules) {
  return canonicalDigest(rules);
}
