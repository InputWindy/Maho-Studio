/**
 * Mechanical matching for one learning-experiment manifest.
 *
 * The matcher answers three separate questions and never mixes them:
 *
 *   1. Does the declaration refer to itself consistently? (digests, identities,
 *      group sets)
 *   2. Do the declared references agree with each other? A base model, an
 *      adapter, a tokenizer, a prompt template, a dataset release and an
 *      evaluation report are one compatibility statement. If any of them names a
 *      different digest than the experiment used, the run is refused instead of
 *      being compared against numbers it never measured.
 *   3. Were the declared bytes actually seen? Only when a local artifact root is
 *      supplied. Without it the report says `IndexOnlyUnverified` and lists the
 *      scope it did not check. It never upgrades an index check into a byte
 *      check.
 *
 * Source-group leakage is treated as a refusal, not a warning: a training group
 * that also appears in the evaluation set makes every later number unusable.
 */

import { closeSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { canonicalDigest } from '../../src/core/canonical.mjs';
import {
  FILE_VERIFICATION_TYPE,
  OVERALL_STATUS_TYPE,
  addDiagnostic,
  buildLocation,
  countBlockingDiagnostics,
  detectRole,
  normalizeManifest,
  sortDiagnostics,
  sortItems,
} from './schema.mjs';
import { describePath, resolveContainedPath, resolveRealDirectory } from '../datasets/parsers.mjs';

/** Report schema version; bump when the verification report shape changes. */
export const VERIFICATION_REPORT_SCHEMA_VERSION = 1;

/** How the run was asked to verify artifacts. */
export const VERIFY_MODE_TYPE = Object.freeze({
  INDEX_ONLY: 'IndexOnly',
  FULL_BYTE_VERIFICATION: 'FullByteVerification',
});

/** Per-file outcome of the byte check. */
export const FILE_MATCH_STATUS_TYPE = Object.freeze({
  MATCHED: 'Matched',
  MISMATCHED: 'Mismatched',
  MISSING: 'Missing',
  UNVERIFIED: 'Unverified',
});

/** Per-check outcome. */
export const CHECK_STATUS_TYPE = Object.freeze({
  PASSED: 'Passed',
  FAILED: 'Failed',
  SKIPPED: 'Skipped',
});

const FULL_UNVERIFIED_SCOPE = Object.freeze(['artifactFileDigests', 'artifactFileByteLengths', 'artifactFiles']);
const FAILED_UNVERIFIED_SCOPE = Object.freeze(['artifactFileDigests']);

function buildCheck(checkType, statusType, detail) {
  const check = { checkType, statusType };
  if (detail !== undefined && detail !== null) check.detail = detail;
  return check;
}

function asText(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function recordMismatch(state, entry) {
  addDiagnostic(state.diagnostics, {
    code: entry.code,
    message: entry.message,
    location: buildLocation(entry.location),
  });
  state.mismatchItems.push({
    itemType: entry.itemType,
    itemPath: entry.itemPath,
    fieldName: entry.fieldName,
    expectedValue: asText(entry.expectedValue),
    actualValue: asText(entry.actualValue),
  });
}

function compareReference(state, input) {
  const { expectedValue, actualValue } = input;
  if (expectedValue !== null && actualValue !== null && expectedValue === actualValue) return true;
  recordMismatch(state, {
    code: input.code,
    message: input.message,
    itemType: input.itemType,
    itemPath: input.itemPath,
    fieldName: input.fieldName,
    expectedValue,
    actualValue,
    location: input.location,
  });
  return false;
}

/**
 * Detect a training/evaluation source-group overlap.
 *
 * The training set is the union declared by the dataset release. The evaluation
 * side is the union of the declared evaluation groups and the groups actually
 * observed in the records, so a record that silently pulls a training group into
 * the evaluation is caught even when the declaration hides it.
 *
 * @param {object|null} manifest a normalised manifest
 * @returns {{statusType: string, trainGroupIds: string[], declaredEvalGroupIds: string[],
 *   observedEvalGroupIds: string[], overlappingGroupIds: string[]}}
 */
export function detectSourceLeakage(manifest) {
  const datasetRelease = detectRole(manifest, 'DatasetRelease');
  const trainGroupIds = datasetRelease === null ? [] : datasetRelease.trainGroupIds;
  const declaredEvalGroupIds = datasetRelease === null ? [] : datasetRelease.evalGroupIds;
  const records = manifest?.evalReport?.records ?? [];
  const observedEvalGroupIds = [...new Set(records.map((record) => record.groupId))].sort();
  const trainSet = new Set(trainGroupIds);
  const overlappingGroupIds = [...new Set([...declaredEvalGroupIds, ...observedEvalGroupIds])]
    .filter((groupId) => trainSet.has(groupId))
    .sort();
  return {
    statusType: overlappingGroupIds.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
    trainGroupIds,
    declaredEvalGroupIds,
    observedEvalGroupIds,
    overlappingGroupIds,
  };
}

/**
 * Compare the references carried by one normalised manifest.
 *
 * Pure: no file access, so the aggregation entry point can reuse it.
 *
 * @param {object} manifest a normalised manifest
 * @returns {{checks: Array<object>, diagnostics: Array<object>, missingItems: Array<object>,
 *   mismatchItems: Array<object>, leakage: object}}
 */
export function checkManifestReferences(manifest) {
  const state = { diagnostics: [], missingItems: [], mismatchItems: [] };
  const checks = [];

  const baseModel = detectRole(manifest, 'BaseModel');
  const adapter = detectRole(manifest, 'Adapter');
  const tokenizer = detectRole(manifest, 'Tokenizer');
  const promptTemplate = detectRole(manifest, 'PromptTemplate');
  const deploymentPackage = detectRole(manifest, 'DeploymentPackage');
  const datasetRelease = detectRole(manifest, 'DatasetRelease');
  const evalReport = manifest.evalReport;

  // ---- 0. every role a reproducible experiment needs is declared ----
  const absentRoles = ['BaseModel', 'Tokenizer', 'PromptTemplate', 'DatasetRelease'].filter(
    (roleType) => detectRole(manifest, roleType) === null,
  );
  checks.push(
    buildCheck(
      'ArtifactRolePresence',
      absentRoles.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
      absentRoles.length === 0 ? null : `required roles absent: ${absentRoles.join(', ')}`,
    ),
  );

  // ---- 1. every artifact identity is reproduced by its own file index ----
  const digestFailures = [];
  for (const artifact of manifest.artifacts) {
    const reproduced = artifact.artifactDigest !== null && artifact.artifactDigest === artifact.computedArtifactDigest;
    if (!reproduced) {
      digestFailures.push(artifact.artifactId);
      if (artifact.artifactDigest === null) {
        state.missingItems.push({
          itemType: 'ArtifactDigest',
          itemPath: artifact.artifactId,
          detail: 'the artifact declares no identity digest',
        });
      }
    }
  }
  checks.push(
    buildCheck(
      'ArtifactIdentity',
      digestFailures.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
      digestFailures.length === 0 ? null : `identity digest not reproduced by the file index: ${digestFailures.join(', ')}`,
    ),
  );

  // ---- 2. adapter compatibility with the declared base, tokenizer, template ----
  if (adapter === null) {
    checks.push(
      buildCheck(
        'AdapterCompatibility',
        CHECK_STATUS_TYPE.SKIPPED,
        'no adapter is declared, so no adapter binding has to be checked',
      ),
    );
  } else {
    const failures = [];
    const compatibility = adapter.compatibility;
    const location = { artifactId: adapter.artifactId, artifactRoleType: adapter.artifactRoleType };
    if (baseModel === null) {
      state.missingItems.push({
        itemType: 'ArtifactReference',
        itemPath: `${adapter.artifactId}#baseModelId`,
        detail: 'the adapter binds a base model but none is declared',
      });
      failures.push('base model artifact absent');
    } else {
      const outcome = compareReference(state, {
        code: 'BaseModelMismatch',
        message: 'the adapter binds a base model that the experiment does not declare',
        itemType: 'AdapterReference',
        itemPath: adapter.artifactId,
        fieldName: 'baseModelDigest',
        expectedValue: baseModel.artifactDigest,
        actualValue: compatibility.baseModelDigest,
        location,
      });
      if (!outcome) failures.push('baseModelDigest');
      const identityOutcome = compareReference(state, {
        code: 'BaseModelMismatch',
        message: 'the adapter names a different base model identity than the declared base model artifact',
        itemType: 'AdapterReference',
        itemPath: adapter.artifactId,
        fieldName: 'baseModelId',
        expectedValue: baseModel.baseModelId,
        actualValue: compatibility.baseModelId,
        location,
      });
      if (!identityOutcome) failures.push('baseModelId');
    }
    if (tokenizer === null) {
      state.missingItems.push({
        itemType: 'ArtifactReference',
        itemPath: `${adapter.artifactId}#tokenizerDigest`,
        detail: 'the adapter binds a tokenizer digest but no tokenizer is declared',
      });
      failures.push('tokenizer artifact absent');
    } else {
      const outcome = compareReference(state, {
        code: 'TokenizerMismatch',
        message: 'the adapter binds a tokenizer that the experiment does not declare',
        itemType: 'AdapterReference',
        itemPath: adapter.artifactId,
        fieldName: 'tokenizerDigest',
        expectedValue: tokenizer.artifactDigest,
        actualValue: compatibility.tokenizerDigest,
        location,
      });
      if (!outcome) failures.push('tokenizerDigest');
    }
    if (promptTemplate === null) {
      state.missingItems.push({
        itemType: 'ArtifactReference',
        itemPath: `${adapter.artifactId}#templateDigest`,
        detail: 'the adapter binds a prompt template digest but no prompt template is declared',
      });
      failures.push('prompt template artifact absent');
    } else {
      const outcome = compareReference(state, {
        code: 'TemplateMismatch',
        message: 'the adapter binds a prompt template that the experiment does not declare',
        itemType: 'AdapterReference',
        itemPath: adapter.artifactId,
        fieldName: 'templateDigest',
        expectedValue: promptTemplate.artifactDigest,
        actualValue: compatibility.templateDigest,
        location,
      });
      if (!outcome) failures.push('templateDigest');
    }
    checks.push(
      buildCheck(
        'AdapterCompatibility',
        failures.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
        failures.length === 0 ? null : `adapter bindings disagree: ${failures.join(', ')}`,
      ),
    );
  }

  // ---- 3. the evaluation report names the artifacts the experiment declares ----
  if (evalReport === null) {
    checks.push(
      buildCheck('EvalReportReferences', CHECK_STATUS_TYPE.FAILED, 'no evaluation report is declared'),
    );
  } else {
    const failures = [];
    const location = { reportId: evalReport.reportId };
    const pairs = [
      {
        expected: baseModel === null ? null : baseModel.artifactDigest,
        actual: evalReport.baseModelDigest,
        fieldName: 'baseModelDigest',
        code: 'BaseModelMismatch',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.baseModelDigest',
        missingRole: 'BaseModel',
        message: 'the evaluation report names a base model digest that the experiment does not declare',
      },
      {
        expected: tokenizer === null ? null : tokenizer.artifactDigest,
        actual: evalReport.tokenizerDigest,
        fieldName: 'tokenizerDigest',
        code: 'TokenizerMismatch',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.tokenizerDigest',
        missingRole: 'Tokenizer',
        message: 'the evaluation report names a tokenizer digest that the experiment does not declare',
      },
      {
        expected: promptTemplate === null ? null : promptTemplate.artifactDigest,
        actual: evalReport.templateDigest,
        fieldName: 'templateDigest',
        code: 'TemplateMismatch',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.templateDigest',
        missingRole: 'PromptTemplate',
        message: 'the evaluation report names a prompt template digest that the experiment does not declare',
      },
    ];
    for (const pair of pairs) {
      if (pair.expected === null) {
        state.missingItems.push({
          itemType: 'ArtifactReference',
          itemPath: `evalReport.${pair.fieldName}`,
          detail: `${pair.missingRole} artifact is absent, so the report reference cannot be resolved`,
        });
        failures.push(`${pair.fieldName} (${pair.missingRole} absent)`);
        continue;
      }
      const outcome = compareReference(state, {
        code: pair.code,
        message: pair.message,
        itemType: pair.itemType,
        itemPath: pair.itemPath,
        fieldName: pair.fieldName,
        expectedValue: pair.expected,
        actualValue: pair.actual,
        location,
      });
      if (!outcome) failures.push(pair.fieldName);
    }

    if (baseModel !== null) {
      const outcome = compareReference(state, {
        code: 'BaseModelMismatch',
        message: 'the evaluation report names a base model identity that the experiment does not declare',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.baseModelId',
        fieldName: 'baseModelId',
        expectedValue: baseModel.baseModelId,
        actualValue: evalReport.baseModelId,
        location,
      });
      if (!outcome) failures.push('baseModelId');
    }

    if (evalReport.adapterDigest === null) {
      if (adapter !== null) {
        // Declaring an adapter while the report names none would let base-model
        // metrics be attributed to the adapter. The two statements must agree.
        recordMismatch(state, {
          code: 'AdapterMismatch',
          message:
            'an adapter artifact is declared but the evaluation report names no adapter digest; the reported metrics cannot be attributed to it',
          itemType: 'EvalReportReference',
          itemPath: 'evalReport.adapterDigest',
          fieldName: 'adapterDigest',
          expectedValue: adapter.artifactDigest,
          actualValue: null,
          location,
        });
        failures.push('adapterDigest (not named by the report)');
      }
    } else if (adapter === null) {
      state.missingItems.push({
        itemType: 'ArtifactRole',
        itemPath: 'Adapter',
        detail: 'the evaluation report was produced by an adapter but no adapter artifact is declared',
      });
      failures.push('adapterDigest (Adapter absent)');
    } else {
      const outcome = compareReference(state, {
        code: 'AdapterMismatch',
        message: 'the evaluation report names an adapter digest that the experiment does not declare',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.adapterDigest',
        fieldName: 'adapterDigest',
        expectedValue: adapter.artifactDigest,
        actualValue: evalReport.adapterDigest,
        location,
      });
      if (!outcome) failures.push('adapterDigest');
    }

    if (datasetRelease === null) {
      state.missingItems.push({
        itemType: 'ArtifactReference',
        itemPath: 'evalReport.datasetDigest',
        detail: 'the evaluation report names a dataset release but none is declared',
      });
      failures.push('datasetDigest (DatasetRelease absent)');
    } else {
      const digestOutcome = compareReference(state, {
        code: 'DatasetReleaseMismatch',
        message: 'the evaluation report names a dataset release digest that the experiment does not declare',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.datasetDigest',
        fieldName: 'datasetDigest',
        expectedValue: datasetRelease.artifactDigest,
        actualValue: evalReport.datasetDigest,
        location,
      });
      if (!digestOutcome) failures.push('datasetDigest');
      const identityOutcome = compareReference(state, {
        code: 'DatasetReleaseMismatch',
        message: 'the evaluation report names a dataset release identity that the experiment does not declare',
        itemType: 'EvalReportReference',
        itemPath: 'evalReport.datasetReleaseId',
        fieldName: 'datasetReleaseId',
        expectedValue: datasetRelease.datasetReleaseId,
        actualValue: evalReport.datasetReleaseId,
        location,
      });
      if (!identityOutcome) failures.push('datasetReleaseId');
    }

    checks.push(
      buildCheck(
        'EvalReportReferences',
        failures.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
        failures.length === 0 ? null : `evaluation report references disagree: ${failures.join(', ')}`,
      ),
    );
  }

  // ---- 4. every recorded sample belongs to a declared evaluation group ----
  const observedGroupIds = [...new Set((evalReport?.records ?? []).map((record) => record.groupId))].sort();
  if (datasetRelease === null || observedGroupIds.length === 0) {
    checks.push(
      buildCheck(
        'EvalSampleGroupDeclaration',
        CHECK_STATUS_TYPE.SKIPPED,
        'no dataset release or no recorded sample group is available to compare',
      ),
    );
  } else {
    const declaredSet = new Set(datasetRelease.evalGroupIds);
    const undeclaredGroupIds = observedGroupIds.filter((groupId) => !declaredSet.has(groupId));
    for (const groupId of undeclaredGroupIds) {
      recordMismatch(state, {
        code: 'EvalSampleGroupNotDeclared',
        message: `sample group "${groupId}" is not part of the declared evaluation groups`,
        itemType: 'EvalGroup',
        itemPath: groupId,
        fieldName: 'groupId',
        expectedValue: datasetRelease.evalGroupIds.join(','),
        actualValue: groupId,
        location: { groupId, datasetReleaseId: datasetRelease.datasetReleaseId },
      });
    }
    checks.push(
      buildCheck(
        'EvalSampleGroupDeclaration',
        undeclaredGroupIds.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
        undeclaredGroupIds.length === 0 ? null : `undeclared evaluation groups: ${undeclaredGroupIds.join(', ')}`,
      ),
    );
  }

  // ---- 5. a deployment package packages exactly the declared artifacts ----
  if (deploymentPackage === null) {
    checks.push(
      buildCheck(
        'DeploymentPackageReferences',
        CHECK_STATUS_TYPE.SKIPPED,
        'no deployment package is declared, so no packaged reference has to be resolved',
      ),
    );
  } else {
    const failures = [];
    const packaged = deploymentPackage.packaged;
    const location = {
      artifactId: deploymentPackage.artifactId,
      artifactRoleType: deploymentPackage.artifactRoleType,
    };
    const pairs = [
      {
        expected: baseModel === null ? null : baseModel.artifactDigest,
        actual: packaged.baseModelDigest,
        fieldName: 'packagedBaseModelDigest',
        code: 'BaseModelMismatch',
        missingRole: 'BaseModel',
        message: 'the deployment package packages a base model digest that the experiment does not declare',
      },
      {
        expected: adapter === null ? null : adapter.artifactDigest,
        actual: packaged.adapterDigest,
        fieldName: 'packagedAdapterDigest',
        code: adapter === null ? 'PackagedArtifactMissing' : 'AdapterMismatch',
        missingRole: 'Adapter',
        message: 'the deployment package packages an adapter that the experiment does not declare',
      },
      {
        expected: tokenizer === null ? null : tokenizer.artifactDigest,
        actual: packaged.tokenizerDigest,
        fieldName: 'packagedTokenizerDigest',
        code: 'TokenizerMismatch',
        missingRole: 'Tokenizer',
        message: 'the deployment package packages a tokenizer that the experiment does not declare',
      },
      {
        expected: promptTemplate === null ? null : promptTemplate.artifactDigest,
        actual: packaged.templateDigest,
        fieldName: 'packagedTemplateDigest',
        code: 'TemplateMismatch',
        missingRole: 'PromptTemplate',
        message: 'the deployment package packages a prompt template that the experiment does not declare',
      },
    ];
    for (const pair of pairs) {
      if (pair.expected === null) {
        state.missingItems.push({
          itemType: 'PackagedArtifact',
          itemPath: `${deploymentPackage.artifactId}#${pair.fieldName}`,
          detail: `${pair.missingRole} artifact is absent, so the packaged reference cannot be resolved`,
        });
        failures.push(`${pair.fieldName} (${pair.missingRole} absent)`);
        continue;
      }
      const outcome = compareReference(state, {
        code: pair.code,
        message: pair.message,
        itemType: 'DeploymentPackageReference',
        itemPath: deploymentPackage.artifactId,
        fieldName: pair.fieldName,
        expectedValue: pair.expected,
        actualValue: pair.actual,
        location,
      });
      if (!outcome) failures.push(pair.fieldName);
    }
    checks.push(
      buildCheck(
        'DeploymentPackageReferences',
        failures.length === 0 ? CHECK_STATUS_TYPE.PASSED : CHECK_STATUS_TYPE.FAILED,
        failures.length === 0 ? null : `packaged references disagree: ${failures.join(', ')}`,
      ),
    );
  }

  // ---- 6. training and evaluation source groups must be disjoint ----
  const leakage = detectSourceLeakage(manifest);
  if (leakage.statusType === CHECK_STATUS_TYPE.FAILED) {
    addDiagnostic(state.diagnostics, {
      code: 'TrainEvalSourceLeakage',
      message: `training group(s) ${leakage.overlappingGroupIds.join(', ')} also appear in the evaluation side; the run is refused`,
      location: buildLocation({
        groupIds: leakage.overlappingGroupIds.join(','),
        datasetReleaseId: datasetRelease?.datasetReleaseId ?? null,
      }),
    });
    state.mismatchItems.push({
      itemType: 'TrainEvalGroupOverlap',
      itemPath: leakage.overlappingGroupIds.join(','),
      fieldName: 'groupId',
      expectedValue: 'disjoint training and evaluation groups',
      actualValue: leakage.overlappingGroupIds.join(','),
    });
  }
  checks.push(
    buildCheck(
      'TrainEvalSourceDisjoint',
      leakage.statusType === CHECK_STATUS_TYPE.FAILED ? CHECK_STATUS_TYPE.FAILED : CHECK_STATUS_TYPE.PASSED,
      leakage.statusType === CHECK_STATUS_TYPE.FAILED
        ? `overlapping groups: ${leakage.overlappingGroupIds.join(', ')}`
        : null,
    ),
  );

  return {
    checks,
    diagnostics: state.diagnostics,
    missingItems: sortItems(state.missingItems),
    mismatchItems: sortItems(state.mismatchItems),
    leakage,
  };
}

// ---------------------------------------------------------------------------
// Byte verification
// ---------------------------------------------------------------------------

const HASH_CHUNK_BYTES = 1024 * 1024;

/**
 * Hash one file in fixed-size chunks.
 *
 * A model artifact can be far larger than memory, so the digest is computed by
 * reading the file piece by piece instead of loading it whole. Reading is
 * synchronous so the verification API can stay a plain function call; the chunk
 * loop keeps that choice from costing memory.
 *
 * @param {string} absolutePath
 * @returns {string} `sha256:` digest of the file bytes
 */
function digestFileBytes(absolutePath) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const descriptor = openSync(absolutePath, 'r');
  try {
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return `sha256:${hash.digest('hex')}`;
}

function verifyArtifactBytes(manifest, artifactsRoot) {
  const diagnostics = [];
  const missingItems = [];
  const mismatchItems = [];
  const rootPath = path.resolve(artifactsRoot);
  const rootReal = resolveRealDirectory(rootPath);

  const artifactReports = manifest.artifacts.map((artifact) => ({
    artifactId: artifact.artifactId,
    artifactRoleType: artifact.artifactRoleType,
    artifactDigest: artifact.artifactDigest,
    computedArtifactDigest: artifact.computedArtifactDigest,
    fileCount: artifact.files.length,
    verifiedFileCount: 0,
    verificationType: FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED,
    files: artifact.files.map((file) => ({
      filePath: file.filePath,
      byteLength: file.byteLength,
      digest: file.digest,
      statusType: FILE_MATCH_STATUS_TYPE.UNVERIFIED,
    })),
  }));

  if (rootReal === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingArtifactsRoot',
      message: 'the supplied artifact root does not exist or is not a directory; declared bytes cannot be checked',
      location: { artifactsRoot: rootPath },
    });
    missingItems.push({
      itemType: 'ArtifactsRoot',
      itemPath: '.',
      detail: 'the supplied artifact root is absent',
    });
    for (const report of artifactReports) report.verificationType = FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED;
    return {
      fileVerificationType: FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED,
      unverifiedScope: [...FULL_UNVERIFIED_SCOPE],
      artifacts: artifactReports,
      diagnostics,
      missingItems,
      mismatchItems,
    };
  }

  for (let artifactIndex = 0; artifactIndex < manifest.artifacts.length; artifactIndex += 1) {
    const artifact = manifest.artifacts[artifactIndex];
    const report = artifactReports[artifactIndex];
    let verifiedFileCount = 0;
    let failed = artifact.files.length === 0;

    for (let fileIndex = 0; fileIndex < artifact.files.length; fileIndex += 1) {
      const file = artifact.files[fileIndex];
      const fileReport = report.files[fileIndex];
      const location = { artifactId: artifact.artifactId, filePath: file.filePath };
      const resolved = resolveContainedPath(rootReal, file.filePath);

      if (!resolved.ok) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISMATCHED;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileOutOfBounds',
          message: `declared file path cannot be resolved inside the artifact root (${resolved.reason})`,
          location: buildLocation(location),
        });
        mismatchItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          fieldName: 'filePath',
          expectedValue: 'a path contained by the artifact root',
          actualValue: resolved.reason ?? 'unresolvable',
        });
        continue;
      }

      if (resolved.exists !== true) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISSING;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileMissing',
          message: 'the declared artifact file is absent from the artifact root',
          location: buildLocation(location),
        });
        missingItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          detail: 'declared file is absent from the supplied artifact root',
        });
        continue;
      }

      const description = describePath(resolved.absolutePath);
      if (!description.isFile) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISMATCHED;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileNotRegular',
          message: 'the declared artifact path is not a regular file',
          location: buildLocation(location),
        });
        mismatchItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          fieldName: 'filePath',
          expectedValue: 'regular file',
          actualValue: description.isDirectory ? 'directory' : description.isSymbolicLink ? 'symbolic link' : 'other',
        });
        continue;
      }

      if (description.size !== file.byteLength) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISMATCHED;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileByteLengthMismatch',
          message: 'the declared byte length disagrees with the file on disk',
          location: buildLocation(location),
        });
        mismatchItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          fieldName: 'byteLength',
          expectedValue: String(file.byteLength),
          actualValue: String(description.size),
        });
        continue;
      }

      let actualDigest;
      try {
        actualDigest = digestFileBytes(resolved.absolutePath);
      } catch (error) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISMATCHED;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileUnreadable',
          message: `the declared file cannot be read (${error && typeof error.code === 'string' ? error.code : 'EUNKNOWN'})`,
          location: buildLocation(location),
        });
        mismatchItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          fieldName: 'digest',
          expectedValue: file.digest,
          actualValue: 'unreadable',
        });
        continue;
      }
      if (actualDigest !== file.digest) {
        failed = true;
        fileReport.statusType = FILE_MATCH_STATUS_TYPE.MISMATCHED;
        addDiagnostic(diagnostics, {
          code: 'ArtifactFileDigestMismatch',
          message: 'the file on disk does not hash to the declared SHA-256',
          location: buildLocation({ ...location, expectedDigest: file.digest, actualDigest }),
        });
        mismatchItems.push({
          itemType: 'ArtifactFile',
          itemPath: file.filePath,
          fieldName: 'digest',
          expectedValue: file.digest,
          actualValue: actualDigest,
        });
        continue;
      }

      fileReport.statusType = FILE_MATCH_STATUS_TYPE.MATCHED;
      verifiedFileCount += 1;
    }

    report.verifiedFileCount = verifiedFileCount;
    if (!failed && verifiedFileCount === artifact.files.length && artifact.files.length > 0) {
      report.verificationType = FILE_VERIFICATION_TYPE.BYTE_VERIFIED;
    } else {
      report.verificationType = FILE_VERIFICATION_TYPE.VERIFICATION_FAILED;
    }
  }

  const everyArtifactVerified =
    artifactReports.length > 0 &&
    artifactReports.every((report) => report.verificationType === FILE_VERIFICATION_TYPE.BYTE_VERIFIED);
  const anyArtifactFailed = artifactReports.some(
    (report) => report.verificationType === FILE_VERIFICATION_TYPE.VERIFICATION_FAILED,
  );

  let fileVerificationType;
  let unverifiedScope;
  if (everyArtifactVerified) {
    fileVerificationType = FILE_VERIFICATION_TYPE.BYTE_VERIFIED;
    unverifiedScope = [];
  } else if (anyArtifactFailed) {
    fileVerificationType = FILE_VERIFICATION_TYPE.VERIFICATION_FAILED;
    unverifiedScope = [...FAILED_UNVERIFIED_SCOPE];
  } else {
    fileVerificationType = FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED;
    unverifiedScope = [...FULL_UNVERIFIED_SCOPE];
  }

  return {
    fileVerificationType,
    unverifiedScope,
    artifacts: artifactReports,
    diagnostics,
    missingItems,
    mismatchItems,
  };
}

function emptyArtifactReports(manifest) {
  return (manifest?.artifacts ?? []).map((artifact) => ({
    artifactId: artifact.artifactId,
    artifactRoleType: artifact.artifactRoleType,
    artifactDigest: artifact.artifactDigest,
    computedArtifactDigest: artifact.computedArtifactDigest,
    fileCount: artifact.files.length,
    verifiedFileCount: 0,
    verificationType: FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED,
    files: artifact.files.map((file) => ({
      filePath: file.filePath,
      byteLength: file.byteLength,
      digest: file.digest,
      statusType: FILE_MATCH_STATUS_TYPE.UNVERIFIED,
    })),
  }));
}

/**
 * Verify one experiment manifest.
 *
 * The function is synchronous on purpose: callers may either use the returned
 * report directly or `await` it (awaiting a non-promise yields the value), so a
 * call site cannot silently hold a promise where it expects a report. Byte
 * verification reads declared files in fixed-size chunks.
 *
 * @param {unknown} manifestInput a manifest object as parsed from JSON
 * @param {{artifactsRoot?: string|null}} [options] when `artifactsRoot` is absent
 *   the run is index-only and says so
 * @returns {object} the structured verification report
 */
export function verifyExperimentManifest(manifestInput, options = {}) {
  const artifactsRoot =
    options.artifactsRoot === undefined || options.artifactsRoot === null ? null : String(options.artifactsRoot);

  const normalized = normalizeManifest(manifestInput);
  const diagnostics = [...normalized.diagnostics];
  const manifest = normalized.manifest;

  let referenceChecks = [];
  let leakage = {
    statusType: CHECK_STATUS_TYPE.SKIPPED,
    trainGroupIds: [],
    declaredEvalGroupIds: [],
    observedEvalGroupIds: [],
    overlappingGroupIds: [],
  };
  let references = { missingItems: [], mismatchItems: [] };
  let byteVerification = {
    fileVerificationType: FILE_VERIFICATION_TYPE.INDEX_ONLY_UNVERIFIED,
    unverifiedScope: [...FULL_UNVERIFIED_SCOPE],
    artifacts: emptyArtifactReports(manifest),
    diagnostics: [],
    missingItems: [],
    mismatchItems: [],
  };

  if (manifest !== null) {
    const checked = checkManifestReferences(manifest);
    referenceChecks = checked.checks;
    leakage = checked.leakage;
    diagnostics.push(...checked.diagnostics);
    references = checked;
    if (artifactsRoot !== null) {
      byteVerification = verifyArtifactBytes(manifest, artifactsRoot);
      diagnostics.push(...byteVerification.diagnostics);
    }
  }

  const missingItems = sortItems([
    ...normalized.missingItems,
    ...references.missingItems,
    ...byteVerification.missingItems,
  ]);
  const mismatchItems = sortItems([
    ...normalized.mismatchItems,
    ...references.mismatchItems,
    ...byteVerification.mismatchItems,
  ]);
  const sortedDiagnostics = sortDiagnostics(diagnostics);

  const report = {
    reportSchemaVersion: VERIFICATION_REPORT_SCHEMA_VERSION,
    statusType:
      countBlockingDiagnostics(sortedDiagnostics) === 0
        ? OVERALL_STATUS_TYPE.PASSED
        : OVERALL_STATUS_TYPE.REJECTED,
    experimentId: manifest?.experimentId ?? null,
    manifestDigest: manifest?.manifestDigest ?? null,
    artifactsRoot,
    verifyModeType:
      artifactsRoot === null ? VERIFY_MODE_TYPE.INDEX_ONLY : VERIFY_MODE_TYPE.FULL_BYTE_VERIFICATION,
    fileVerificationType: byteVerification.fileVerificationType,
    unverifiedScope: byteVerification.unverifiedScope,
    artifacts: byteVerification.artifacts,
    referenceChecks,
    leakage,
    evalReportSummary:
      manifest?.evalReport === null || manifest?.evalReport === undefined
        ? null
        : {
            reportId: manifest.evalReport.reportId,
            recordCount: manifest.evalReport.records.length,
            metricNames: manifest.evalReport.metricNames,
            denominatorScopeType: manifest.evalReport.denominatorScopeType,
          },
    missingItems,
    mismatchItems,
    diagnostics: sortedDiagnostics,
  };
  report.reportDigest = canonicalDigest(report);
  return report;
}
