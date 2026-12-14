/**
 * Dataset verification entry point.
 *
 * `verifyDataset` loads the dataset layout read-only, runs the split, sample
 * and material checks, and returns one structured report. The report answers
 * three questions separately, because collapsing them is how a clone ends up
 * claiming it verified bytes it has never seen:
 *
 *   - are the splits disjoint and are the approvals backed by the catalog?
 *   - are the curated samples unique, complete and traceable to catalog references?
 *   - were the index, and optionally the original bytes, actually verified?
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SEVERITY_TYPE,
  addDiagnostic,
  countBlockingDiagnostics,
  listSubdirectoryNames,
  readJsonFileStrict,
  readJsonlFileStrict,
  resolveRealDirectory,
} from './parsers.mjs';
import { checkSamples } from './sample_checker.mjs';
import { checkSplits } from './split_checker.mjs';
import { RAW_VERIFICATION_TYPE, verifyMaterials } from './material_verifier.mjs';

/** Report schema version; bump when the report shape changes. */
export const REPORT_SCHEMA_VERSION = 1;

/** Overall verdict of one verification run. */
export const OVERALL_STATUS_TYPE = Object.freeze({
  PASS_INDEX_ONLY: 'PassIndexOnly',
  PASS_FULL: 'PassFull',
  FAILED: 'Failed',
});

const GROUPS_RELATIVE_PATH = 'splits/groups.json';
const BASELINES_DIRECTORY_NAME = 'baselines';
const CURATED_DIRECTORY_NAME = 'curated';
const CATALOG_FILE_NAME = 'catalog.json';
const JSONL_FILE_SUFFIX = '.jsonl';

function defaultDatasetRoot() {
  return fileURLToPath(new URL(`../../datasets`, import.meta.url));
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listJsonlFiles(directoryPath) {
  let entries;
  try {
    entries = readdirSync(directoryPath, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(JSONL_FILE_SUFFIX))
    .map((entry) => entry.name)
    .sort();
}

function createEmptySections() {
  return {
    splits: {
      ok: false,
      groupsFile: null,
      trainCandidates: [],
      validation: [],
      test: [],
      approvedForTraining: [],
      counts: { trainCandidates: 0, validation: 0, test: 0, approvedForTraining: 0, distinctGroups: 0 },
      duplicateGroupIds: [],
      leakageConflicts: [],
      approvalChecks: [],
      orphanGroupIds: [],
      missingBaselineGroupIds: [],
      registeredGroupIds: [],
    },
    samples: {
      ok: false,
      total: 0,
      unresolvedGroupCount: 0,
      countsByGroup: {},
      countsByTaskType: {},
      countsByReviewType: {},
      conflictSamples: [],
      duplicateSampleIds: [],
      caseReport: [],
      sampleIds: [],
    },
  };
}

function summarizeDiagnostics(diagnostics, groupId) {
  return diagnostics
    .filter(
      (entry) =>
        entry.severityType === SEVERITY_TYPE.BLOCKING && entry.location.groupId === groupId,
    )
    .map((entry) => ({ code: entry.code, message: entry.message, location: entry.location }));
}

function buildReportSkeleton(options) {
  const sections = createEmptySections();
  return {
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
    overallStatusType: OVERALL_STATUS_TYPE.FAILED,
    datasetRoot: options.datasetRoot,
    materialsRoot: options.materialsRoot,
    verifyFullInventory: options.verifyFullInventory,
    groups: [],
    splits: sections.splits,
    samples: sections.samples,
    diagnostics: options.diagnostics,
    summary: {
      groupCount: 0,
      sampleCount: 0,
      blockingErrorCount: countBlockingDiagnostics(options.diagnostics),
      warningCount: options.diagnostics.filter((entry) => entry.severityType === SEVERITY_TYPE.WARNING).length,
      indexOnlyGroupIds: [],
      fullyVerifiedGroupIds: [],
      failedGroupIds: [],
    },
  };
}

function loadGroupsDocument(groupsFile, diagnostics) {
  const read = readJsonFileStrict(groupsFile, { diagnostics, location: { file: groupsFile } });
  if (read.missing) {
    addDiagnostic(diagnostics, {
      code: 'MissingSplitsFile',
      message: `required split file "${GROUPS_RELATIVE_PATH}" is missing; split exclusivity cannot be verified`,
      location: { file: groupsFile },
    });
    return { document: null, present: false };
  }
  if (!read.ok) {
    return { document: null, present: true };
  }
  if (!isPlainObject(read.value)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidSplitsSchema',
      message: `"${GROUPS_RELATIVE_PATH}" must contain a JSON object`,
      location: { file: groupsFile },
    });
    return { document: null, present: true };
  }
  return { document: read.value, present: true };
}

function loadBaselines(datasetRoot, diagnostics) {
  const baselinesRoot = path.join(datasetRoot, BASELINES_DIRECTORY_NAME);
  const baselinesRootReal = resolveRealDirectory(baselinesRoot);
  if (baselinesRootReal === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingBaselinesDirectory',
      severityType: SEVERITY_TYPE.WARNING,
      message: `no "${BASELINES_DIRECTORY_NAME}/" directory exists below the dataset root, so no source group can be indexed`,
      location: { path: BASELINES_DIRECTORY_NAME },
    });
    return [];
  }

  const baselines = [];
  for (const directoryName of listSubdirectoryNames(baselinesRoot)) {
    const directoryPath = path.join(baselinesRoot, directoryName);
    const catalogFile = path.join(directoryPath, CATALOG_FILE_NAME);
    const read = readJsonFileStrict(catalogFile, {
      diagnostics,
      location: { file: catalogFile, groupId: directoryName },
    });

    let catalogPresent = !read.missing;
    let catalogOk = false;
    let catalog = null;
    let catalogGroupId = null;

    if (read.missing) {
      catalogPresent = false;
    } else if (read.ok) {
      if (isPlainObject(read.value)) {
        catalog = read.value;
        catalogOk = true;
        catalogGroupId = typeof catalog.groupId === 'string' ? catalog.groupId : null;
      } else {
        addDiagnostic(diagnostics, {
          code: 'InvalidCatalogShape',
          message: `${CATALOG_FILE_NAME} must contain a JSON object`,
          location: { file: catalogFile, groupId: directoryName },
        });
      }
    }

    baselines.push({
      directoryName,
      directoryPath,
      catalogFile,
      catalogPresent,
      catalogOk,
      catalog,
      catalogGroupId,
    });
  }
  return baselines;
}

function loadCurated(datasetRoot, diagnostics) {
  const curatedRoot = path.join(datasetRoot, CURATED_DIRECTORY_NAME);
  const curatedRootReal = resolveRealDirectory(curatedRoot);
  if (curatedRootReal === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingCuratedDirectory',
      severityType: SEVERITY_TYPE.WARNING,
      message: `no "${CURATED_DIRECTORY_NAME}/" directory exists below the dataset root, so no curated sample can be checked`,
      location: { path: CURATED_DIRECTORY_NAME },
    });
    return [];
  }

  const taskDirectories = [];
  for (const taskType of listSubdirectoryNames(curatedRoot)) {
    const directoryPath = path.join(curatedRoot, taskType);
    const files = [];
    for (const fileName of listJsonlFiles(directoryPath)) {
      const filePath = path.join(directoryPath, fileName);
      const read = readJsonlFileStrict(filePath, {
        diagnostics,
        location: { file: filePath, taskType },
      });
      if (read.missing) {
        addDiagnostic(diagnostics, {
          code: 'MissingCuratedFile',
          message: `curated file disappeared while scanning "${CURATED_DIRECTORY_NAME}/${taskType}/"`,
          location: { file: filePath, taskType },
        });
        continue;
      }
      files.push({ filePath, records: read.records });
    }
    taskDirectories.push({ taskType, directoryPath, files });
  }
  return taskDirectories;
}

/**
 * Verify a dataset tree read-only.
 *
 * @param {{datasetRoot?: string, materialsRoot?: string|null, verifyFullInventory?: boolean}} [options]
 * @returns {Promise<object>} the structured verification report
 */
export async function verifyDataset(options = {}) {
  const requestedDatasetRoot = options.datasetRoot ?? defaultDatasetRoot();
  if (typeof requestedDatasetRoot !== 'string' || requestedDatasetRoot.trim() === '') {
    throw new TypeError('verifyDataset requires "datasetRoot" to be a non-empty path string');
  }
  if (
    options.materialsRoot !== undefined &&
    options.materialsRoot !== null &&
    (typeof options.materialsRoot !== 'string' || options.materialsRoot.trim() === '')
  ) {
    throw new TypeError('verifyDataset requires "materialsRoot" to be a non-empty path string when it is supplied');
  }

  const datasetRoot = path.resolve(requestedDatasetRoot);
  const materialsRoot =
    options.materialsRoot === undefined || options.materialsRoot === null
      ? null
      : path.resolve(options.materialsRoot);
  const verifyFullInventory = options.verifyFullInventory === true;
  const diagnostics = [];

  const datasetRootReal = resolveRealDirectory(datasetRoot);
  if (datasetRootReal === null) {
    addDiagnostic(diagnostics, {
      code: 'MissingDatasetRoot',
      message: 'the dataset root does not exist or is not a directory',
      location: { path: '.' },
    });
    return buildReportSkeleton({
      datasetRoot,
      materialsRoot,
      verifyFullInventory,
      diagnostics,
    });
  }

  let materialsRootReal = null;
  if (materialsRoot !== null) {
    materialsRootReal = resolveRealDirectory(materialsRoot);
    if (materialsRootReal === null) {
      addDiagnostic(diagnostics, {
        code: 'MissingMaterialsRoot',
        message: 'the supplied materials root does not exist or is not a directory; original bytes cannot be verified',
        location: { path: '.' },
      });
    }
  }

  const groupsFile = path.join(datasetRoot, GROUPS_RELATIVE_PATH.split('/').join(path.sep));
  const groupsLoad = loadGroupsDocument(groupsFile, diagnostics);
  const baselines = loadBaselines(datasetRoot, diagnostics);
  const curated = loadCurated(datasetRoot, diagnostics);

  const splitResult = checkSplits({
    groupsDocument: groupsLoad.document,
    groupsFile,
    baselines,
    diagnostics,
  });

  const sampleResult = checkSamples({
    groupsDocument: groupsLoad.document,
    baselines,
    curated,
    diagnostics,
  });

  const materialResult = await verifyMaterials({
    baselines,
    datasetRootReal,
    materialsRootReal,
    verifyFullInventory,
    diagnostics,
  });

  const baselineByDirectoryName = new Map();
  for (const baseline of baselines) {
    baselineByDirectoryName.set(baseline.directoryName, baseline);
  }

  const approvedForTraining = new Set(splitResult.approvedForTraining);
  const groupReports = [];

  for (const materialGroup of materialResult.groups) {
    const baseline = baselineByDirectoryName.get(materialGroup.groupId);
    const membership = splitResult.membershipByGroup.get(materialGroup.groupId) ?? [];
    const catalog = baseline === undefined ? null : baseline.catalog;
    groupReports.push({
      groupId: materialGroup.groupId,
      directoryName: materialGroup.groupId,
      catalogFile: baseline === undefined ? null : baseline.catalogFile,
      catalogPresent: baseline === undefined ? false : baseline.catalogPresent,
      catalogTrainingApproved: catalog === null ? null : catalog.trainingApproved === true,
      splits: membership,
      approvedForTraining: approvedForTraining.has(materialGroup.groupId),
      rawVerificationType: materialGroup.rawVerificationType,
      indexChecks: materialGroup.indexChecks,
      materialChecks: materialGroup.materialChecks,
      missingItems: materialGroup.missingItems,
      conflicts: summarizeDiagnostics(diagnostics, materialGroup.groupId),
      unverifiedScope: materialGroup.unverifiedScope,
      usableScope: materialGroup.usableScope,
      rawMaterialsPresent: materialGroup.rawMaterialsPresent,
      inventoryPresent: materialGroup.inventoryPresent,
      sampleCount: sampleResult.countsByGroup[materialGroup.groupId] ?? 0,
      caseCount: materialGroup.caseCount,
      roundCount: materialGroup.roundCount,
      referenceCount: materialGroup.referenceCount,
      archiveCount: materialGroup.archiveCount,
    });
  }

  for (const groupId of splitResult.missingBaselineGroupIds) {
    groupReports.push({
      groupId,
      directoryName: null,
      catalogFile: null,
      catalogPresent: false,
      catalogTrainingApproved: null,
      splits: splitResult.membershipByGroup.get(groupId) ?? [],
      approvedForTraining: approvedForTraining.has(groupId),
      rawVerificationType: RAW_VERIFICATION_TYPE.FAILED,
      indexChecks: [],
      materialChecks: [],
      missingItems: [{ itemType: 'BaselineDirectory', itemPath: `${BASELINES_DIRECTORY_NAME}/${groupId}/` }],
      conflicts: summarizeDiagnostics(diagnostics, groupId),
      unverifiedScope: ['baselineDirectory'],
      usableScope: {
        scopeType: 'Blocked',
        referencesVerified: false,
        roundFramesVerified: false,
        inventoryVerified: false,
        rawFileSetVerified: false,
      },
      rawMaterialsPresent: false,
      inventoryPresent: false,
      sampleCount: sampleResult.countsByGroup[groupId] ?? 0,
      caseCount: 0,
      roundCount: 0,
      referenceCount: 0,
      archiveCount: 0,
    });
  }

  groupReports.sort((left, right) => (left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0));

  const blockingErrorCount = countBlockingDiagnostics(diagnostics);
  const indexOnlyGroupIds = groupReports
    .filter((group) => group.rawVerificationType === RAW_VERIFICATION_TYPE.UNVERIFIED)
    .map((group) => group.groupId);
  const fullyVerifiedGroupIds = groupReports
    .filter((group) => group.rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED)
    .map((group) => group.groupId);
  const failedGroupIds = groupReports
    .filter((group) => group.rawVerificationType === RAW_VERIFICATION_TYPE.FAILED)
    .map((group) => group.groupId);

  let overallStatusType;
  if (blockingErrorCount > 0) {
    overallStatusType = OVERALL_STATUS_TYPE.FAILED;
  } else if (groupReports.length > 0 && fullyVerifiedGroupIds.length === groupReports.length) {
    overallStatusType = OVERALL_STATUS_TYPE.PASS_FULL;
  } else {
    overallStatusType = OVERALL_STATUS_TYPE.PASS_INDEX_ONLY;
  }

  const serializableSplits = { ...splitResult };
  delete serializableSplits.membershipByGroup;

  return {
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
    overallStatusType,
    datasetRoot,
    materialsRoot,
    verifyFullInventory,
    groups: groupReports,
    splits: serializableSplits,
    samples: sampleResult,
    diagnostics,
    summary: {
      groupCount: groupReports.length,
      sampleCount: sampleResult.total,
      blockingErrorCount,
      warningCount: diagnostics.filter((entry) => entry.severityType === SEVERITY_TYPE.WARNING).length,
      indexOnlyGroupIds,
      fullyVerifiedGroupIds,
      failedGroupIds,
    },
  };
}

export default verifyDataset;
