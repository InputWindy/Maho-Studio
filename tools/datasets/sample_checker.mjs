/**
 * Curated sample checks.
 *
 * A curated sample is the unit a model would train on. It is only trustworthy
 * when its identity is globally unique, its fields are complete, the group it
 * belongs to is registered, every evidence reference points at a declared
 * catalog reference without escaping the material root, and its review state
 * is backed by an actual approval record rather than a renamed candidate.
 */

import { SEVERITY_TYPE, addDiagnostic, validateRelativeReferencePath } from './parsers.mjs';

/** Review states a curated sample may declare. */
export const REVIEW_TYPE_VALUES = Object.freeze(['candidate', 'approved', 'rejected']);

/** Fields every curated sample must carry. */
export const REQUIRED_SAMPLE_FIELDS = Object.freeze([
  'id',
  'groupId',
  'taskType',
  'reviewType',
  'input',
  'target',
  'evidence',
]);

/** Fields that make an approval independently auditable. */
export const APPROVAL_EVIDENCE_FIELDS = Object.freeze(['reviewerId', 'reviewedAt', 'basis']);

const REVIEW_TYPE_SET = new Set(REVIEW_TYPE_VALUES);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isNonEmptyValue(value) {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim() !== '';
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return true;
}

function buildSampleLocation(filePath, lineNumber, directoryTaskType, value) {
  const location = { file: filePath, line: lineNumber, taskType: directoryTaskType };
  if (isPlainObject(value)) {
    if (isNonEmptyString(value.id)) {
      location.sampleId = value.id;
    }
    if (isNonEmptyString(value.groupId)) {
      location.groupId = value.groupId;
    }
    if (isNonEmptyString(value.taskType)) {
      location.declaredTaskType = value.taskType;
    }
  }
  return location;
}

function incrementCounter(counter, key) {
  const next = (counter[key] ?? 0) + 1;
  counter[key] = next;
}

function sortedEntries(counter) {
  const out = {};
  for (const key of Object.keys(counter).sort()) {
    out[key] = counter[key];
  }
  return out;
}

/**
 * Validate every curated sample and the catalog case lists that describe them.
 *
 * @param {{groupsDocument: object|null, baselines: Array<object>,
 *   curated: Array<{taskType: string, directoryPath: string,
 *   files: Array<{filePath: string, records: Array<{value: unknown, lineNumber: number}>}>}>,
 *   diagnostics: Array<object>}} input
 * @returns {object} the samples section of the verification report
 */
export function checkSamples(input) {
  const { groupsDocument, baselines, curated, diagnostics } = input;
  const diagnosticStart = diagnostics.length;

  const baselineByGroupId = new Map();
  const catalogByGroupId = new Map();
  for (const baseline of baselines) {
    baselineByGroupId.set(baseline.directoryName, baseline);
    if (baseline.catalogOk) {
      catalogByGroupId.set(baseline.directoryName, baseline.catalog);
    }
  }

  const approvedForTraining = new Set();
  if (isPlainObject(groupsDocument) && Array.isArray(groupsDocument.approvedForTraining)) {
    for (const groupId of groupsDocument.approvedForTraining) {
      if (isNonEmptyString(groupId)) {
        approvedForTraining.add(groupId);
      }
    }
  }

  const firstOccurrenceById = new Map();
  const observedIdsByGroup = new Map();
  const countsByGroup = {};
  const countsByTaskType = {};
  const countsByReviewType = {};
  let total = 0;
  let unresolvedGroupCount = 0;

  for (const taskDirectory of curated) {
    const directoryTaskType = taskDirectory.taskType;

    for (const file of taskDirectory.files) {
      for (const record of file.records) {
        total += 1;
        const value = record.value;
        const location = buildSampleLocation(file.filePath, record.lineNumber, directoryTaskType, value);

        if (!isPlainObject(value)) {
          addDiagnostic(diagnostics, {
            code: 'InvalidSampleRecord',
            message: `line ${record.lineNumber} must contain a JSON object, received ${Array.isArray(value) ? 'array' : typeof value}`,
            location,
          });
          continue;
        }

        const sampleId = isNonEmptyString(value.id) ? value.id : null;
        const groupId = isNonEmptyString(value.groupId) ? value.groupId : null;
        const declaredTaskType = isNonEmptyString(value.taskType) ? value.taskType : null;
        const reviewType = isNonEmptyString(value.reviewType) ? value.reviewType : null;

        for (const fieldName of REQUIRED_SAMPLE_FIELDS) {
          if (!Object.hasOwn(value, fieldName) || value[fieldName] === undefined || value[fieldName] === null) {
            addDiagnostic(diagnostics, {
              code: 'MissingSampleField',
              message: `required field "${fieldName}" is missing`,
              location: { ...location, fieldName },
            });
          }
        }

        if (sampleId === null) {
          addDiagnostic(diagnostics, {
            code: 'InvalidSampleField',
            message: 'field "id" must be a non-empty string',
            location: { ...location, fieldName: 'id' },
          });
        }
        if (groupId === null) {
          addDiagnostic(diagnostics, {
            code: 'InvalidSampleField',
            message: 'field "groupId" must be a non-empty string',
            location: { ...location, fieldName: 'groupId' },
          });
        }
        if (declaredTaskType === null) {
          if (Object.hasOwn(value, 'taskType') && value.taskType !== undefined && value.taskType !== null) {
            addDiagnostic(diagnostics, {
              code: 'InvalidSampleField',
              message: 'field "taskType" must be a non-empty string',
              location: { ...location, fieldName: 'taskType' },
            });
          }
        } else if (declaredTaskType !== directoryTaskType) {
          addDiagnostic(diagnostics, {
            code: 'TaskTypeDirectoryMismatch',
            message: `field "taskType" declares "${declaredTaskType}" but the sample is stored under "curated/${directoryTaskType}/"`,
            location: { ...location, fieldName: 'taskType' },
          });
        }

        if (reviewType === null) {
          if (Object.hasOwn(value, 'reviewType') && value.reviewType !== undefined && value.reviewType !== null) {
            addDiagnostic(diagnostics, {
              code: 'InvalidReviewType',
              message: `field "reviewType" must be one of ${REVIEW_TYPE_VALUES.join(', ')}`,
              location: { ...location, fieldName: 'reviewType' },
            });
          }
        } else if (!REVIEW_TYPE_SET.has(reviewType)) {
          addDiagnostic(diagnostics, {
            code: 'InvalidReviewType',
            message: `field "reviewType" declares "${reviewType}"; allowed values are ${REVIEW_TYPE_VALUES.join(', ')}`,
            location: { ...location, fieldName: 'reviewType' },
          });
        }

        for (const fieldName of ['input', 'target']) {
          if (Object.hasOwn(value, fieldName) && !isNonEmptyValue(value[fieldName])) {
            addDiagnostic(diagnostics, {
              code: 'InvalidSampleField',
              message: `field "${fieldName}" must not be empty`,
              location: { ...location, fieldName },
            });
          }
        }

        let evidencePaths = [];
        if (Object.hasOwn(value, 'evidence') && value.evidence !== undefined && value.evidence !== null) {
          if (!Array.isArray(value.evidence)) {
            addDiagnostic(diagnostics, {
              code: 'InvalidSampleField',
              message: 'field "evidence" must be an array of reference paths',
              location: { ...location, fieldName: 'evidence' },
            });
          } else if (value.evidence.length === 0) {
            addDiagnostic(diagnostics, {
              code: 'InvalidSampleField',
              message: 'field "evidence" must list at least one reference path',
              location: { ...location, fieldName: 'evidence' },
            });
          } else {
            value.evidence.forEach((entry, index) => {
              if (typeof entry !== 'string') {
                addDiagnostic(diagnostics, {
                  code: 'InvalidSampleField',
                  message: `evidence entry at index ${index} must be a string path`,
                  location: { ...location, fieldName: 'evidence', index },
                });
                return;
              }
              evidencePaths.push(entry);
            });
          }
        }

        if (sampleId !== null) {
          const first = firstOccurrenceById.get(sampleId);
          if (first === undefined) {
            firstOccurrenceById.set(sampleId, { file: file.filePath, line: record.lineNumber, groupId });
          } else {
            addDiagnostic(diagnostics, {
              code: 'DuplicateSampleId',
              message: `sample id "${sampleId}" already appears at line ${first.line} of another curated file; sample ids must be globally unique`,
              location: { ...location, firstOccurrenceFile: first.file, firstOccurrenceLine: first.line },
            });
          }
          if (groupId !== null) {
            incrementCounter(countsByGroup, groupId);
            observedIdsByGroup.set(sampleId, groupId);
          } else {
            unresolvedGroupCount += 1;
          }
        }
        if (declaredTaskType !== null) {
          incrementCounter(countsByTaskType, declaredTaskType);
        }
        if (reviewType !== null) {
          incrementCounter(countsByReviewType, reviewType);
        }

        if (groupId !== null && !baselineByGroupId.has(groupId)) {
          addDiagnostic(diagnostics, {
            code: 'UnknownBaselineGroup',
            message: `groupId "${groupId}" has no baseline directory; a sample cannot belong to an unregistered source group`,
            location: { ...location, fieldName: 'groupId' },
          });
        }

        const catalog = groupId === null ? undefined : catalogByGroupId.get(groupId);
        const catalogReferences = catalog !== undefined && isPlainObject(catalog.references) ? catalog.references : null;

        for (const evidencePath of evidencePaths) {
          const syntax = validateRelativeReferencePath(evidencePath);
          if (!syntax.ok) {
            addDiagnostic(diagnostics, {
              code: 'OutOfBoundsReference',
              message: `evidence reference "${evidencePath}" is not a safe relative path (${syntax.reason}); ${syntax.detail}`,
              location: { ...location, path: evidencePath, reason: syntax.reason },
            });
            continue;
          }
          if (catalogReferences === null) {
            continue;
          }
          if (!Object.hasOwn(catalogReferences, evidencePath)) {
            addDiagnostic(diagnostics, {
              code: 'MissingCatalogReference',
              message: `evidence reference "${evidencePath}" is not declared in the catalog "references" dictionary of group "${groupId}"`,
              location: { ...location, path: evidencePath },
            });
          }
        }

        if (reviewType === 'approved') {
          const baseline = groupId === null ? undefined : baselineByGroupId.get(groupId);
          const catalogTrainingApproved =
            catalog !== undefined && catalog.trainingApproved === true;
          const groupIsApproved = groupId !== null && approvedForTraining.has(groupId);

          if (groupId === null || baseline === undefined || !groupIsApproved || !catalogTrainingApproved) {
            addDiagnostic(diagnostics, {
              code: 'CandidateMarkedApproved',
              message:
                groupId === null
                  ? 'sample declares reviewType "approved" without a resolvable groupId'
                  : `sample declares reviewType "approved" but group "${groupId}" is not approved for training (listed in approvedForTraining: ${groupIsApproved}, catalog trainingApproved: ${catalogTrainingApproved})`,
              location: { ...location, fieldName: 'reviewType' },
            });
          }

          const approval = value.approval;
          const missingApprovalFields = APPROVAL_EVIDENCE_FIELDS.filter(
            (fieldName) => !isPlainObject(approval) || !isNonEmptyString(approval[fieldName]),
          );
          if (missingApprovalFields.length > 0) {
            addDiagnostic(diagnostics, {
              code: 'InvalidApprovalPromotion',
              message: `sample declares reviewType "approved" without independent review evidence; missing or empty approval fields: ${missingApprovalFields.join(', ')}`,
              location: { ...location, fieldName: 'approval', missingFields: missingApprovalFields },
            });
          }
        }
      }
    }
  }

  const caseReport = [];
  for (const baseline of baselines) {
    const catalog = catalogByGroupId.get(baseline.directoryName);
    if (catalog === undefined) {
      continue;
    }
    const declaredCases = Array.isArray(catalog.cases)
      ? catalog.cases.filter((entry) => isNonEmptyString(entry))
      : [];
    const declaredSet = new Set(declaredCases);

    const observed = [];
    for (const [sampleId, groupId] of observedIdsByGroup) {
      if (groupId === baseline.directoryName) {
        observed.push(sampleId);
      }
    }
    const observedSet = new Set(observed);

    const missingSampleIds = [...declaredSet].filter((caseId) => !observedSet.has(caseId)).sort();
    const unregisteredSampleIds = [...observedSet].filter((sampleId) => !declaredSet.has(sampleId)).sort();

    for (const caseId of missingSampleIds) {
      addDiagnostic(diagnostics, {
        code: 'MissingSampleForCase',
        message: `catalog case "${caseId}" of group "${baseline.directoryName}" has no curated sample`,
        location: { file: baseline.catalogFile, groupId: baseline.directoryName, caseId },
      });
    }
    for (const sampleId of unregisteredSampleIds) {
      const occurrence = firstOccurrenceById.get(sampleId);
      addDiagnostic(diagnostics, {
        code: 'UnregisteredCase',
        message: `curated sample "${sampleId}" of group "${baseline.directoryName}" is not listed in the catalog "cases" array`,
        location: {
          file: occurrence === undefined ? baseline.catalogFile : occurrence.file,
          line: occurrence === undefined ? undefined : occurrence.line,
          groupId: baseline.directoryName,
          sampleId,
        },
      });
    }

    caseReport.push({
      groupId: baseline.directoryName,
      declaredCount: declaredSet.size,
      observedCount: observedSet.size,
      missingSampleIds,
      unregisteredSampleIds,
      statusType: missingSampleIds.length === 0 && unregisteredSampleIds.length === 0 ? 'Passed' : 'Failed',
    });
  }

  const sampleCodesById = new Map();
  for (const entry of diagnostics.slice(diagnosticStart)) {
    if (entry.severityType !== SEVERITY_TYPE.BLOCKING) {
      continue;
    }
    const sampleId = entry.location.sampleId;
    if (typeof sampleId !== 'string') {
      continue;
    }
    const codes = sampleCodesById.get(sampleId) ?? new Set();
    codes.add(entry.code);
    sampleCodesById.set(sampleId, codes);
  }

  const conflictSamples = [...sampleCodesById.entries()]
    .map(([sampleId, codes]) => ({ sampleId, codes: [...codes].sort() }))
    .sort((left, right) => (left.sampleId < right.sampleId ? -1 : left.sampleId > right.sampleId ? 1 : 0));

  const duplicateSampleIds = [
    ...new Set(
      diagnostics
        .slice(diagnosticStart)
        .filter((entry) => entry.code === 'DuplicateSampleId' && typeof entry.location.sampleId === 'string')
        .map((entry) => entry.location.sampleId),
    ),
  ].sort();

  const hasBlocking = diagnostics
    .slice(diagnosticStart)
    .some((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING);

  return {
    ok: !hasBlocking,
    total,
    unresolvedGroupCount,
    countsByGroup: sortedEntries(countsByGroup),
    countsByTaskType: sortedEntries(countsByTaskType),
    countsByReviewType: sortedEntries(countsByReviewType),
    conflictSamples,
    duplicateSampleIds,
    caseReport,
    sampleIds: [...firstOccurrenceById.keys()].sort(),
  };
}
