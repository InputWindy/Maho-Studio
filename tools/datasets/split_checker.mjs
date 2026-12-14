/**
 * Split exclusivity and training approval checks.
 *
 * The split file answers one question: which source groups feed training
 * candidates, which feed validation, which feed the independent test set, and
 * which of them are approved for training. Any overlap between the three sets
 * destroys the independence of an evaluation, so every overlap is a blocking
 * finding rather than a warning.
 */

import { SEVERITY_TYPE, addDiagnostic } from './parsers.mjs';

/** The three mutually exclusive assignment sets carried by `splits/groups.json`. */
export const SPLIT_NAMES = Object.freeze(['trainCandidates', 'validation', 'test']);

const SPLIT_LIST_PROPERTY = 'approvedForTraining';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function readIdentifierArray(document, propertyName, context) {
  const { groupsFile, diagnostics, required } = context;
  const rawValue = document[propertyName];

  if (rawValue === undefined || rawValue === null) {
    if (required) {
      addDiagnostic(diagnostics, {
        code: 'InvalidSplitsSchema',
        message: `split property "${propertyName}" is missing; it must be an array of group identifiers`,
        location: { file: groupsFile, splitName: propertyName },
      });
    } else {
      addDiagnostic(diagnostics, {
        code: 'MissingApprovedForTrainingList',
        severityType: SEVERITY_TYPE.WARNING,
        message: `split property "${propertyName}" is missing; it is treated as an empty list, so no group is approved for training`,
        location: { file: groupsFile, splitName: propertyName },
      });
    }
    return [];
  }

  if (!Array.isArray(rawValue)) {
    addDiagnostic(diagnostics, {
      code: 'InvalidSplitsSchema',
      message: `split property "${propertyName}" must be an array of group identifiers`,
      location: { file: groupsFile, splitName: propertyName },
    });
    return [];
  }

  const identifiers = [];
  rawValue.forEach((entry, index) => {
    if (!isNonEmptyString(entry)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidGroupIdentifier',
        message: `entry at index ${index} of "${propertyName}" must be a non-empty group identifier string`,
        location: { file: groupsFile, splitName: propertyName, index },
      });
      return;
    }
    identifiers.push(entry);
  });
  return identifiers;
}

function findDuplicates(identifiers, splitName, groupsFile, diagnostics) {
  const seen = new Map();
  const duplicates = [];
  identifiers.forEach((identifier, index) => {
    if (seen.has(identifier)) {
      const firstIndex = seen.get(identifier);
      duplicates.push({ groupId: identifier, splitName, indices: [firstIndex, index] });
      addDiagnostic(diagnostics, {
        code: 'DuplicateGroupInSplit',
        message: `group "${identifier}" appears more than once in "${splitName}" (indexes ${firstIndex} and ${index})`,
        location: { file: groupsFile, splitName, groupId: identifier, index, firstIndex },
      });
      return;
    }
    seen.set(identifier, index);
  });
  return duplicates;
}

function findLeakage(setBySplitName, groupsFile, diagnostics) {
  const conflicts = [];
  for (let left = 0; left < SPLIT_NAMES.length; left += 1) {
    for (let right = left + 1; right < SPLIT_NAMES.length; right += 1) {
      const leftName = SPLIT_NAMES[left];
      const rightName = SPLIT_NAMES[right];
      const leftSet = setBySplitName.get(leftName);
      const rightSet = setBySplitName.get(rightName);
      for (const groupId of leftSet) {
        if (!rightSet.has(groupId)) {
          continue;
        }
        conflicts.push({ groupId, splitNames: [leftName, rightName] });
        addDiagnostic(diagnostics, {
          code: 'SplitLeakageConflict',
          message: `group "${groupId}" is assigned to both "${leftName}" and "${rightName}"; the three sets must be pairwise disjoint`,
          location: { file: groupsFile, groupId, splitNames: [leftName, rightName] },
        });
      }
    }
  }
  return conflicts;
}

function checkApprovedGroups(approvedForTraining, context) {
  const { groupsFile, diagnostics, trainCandidateSet, validationSet, testSet, baselineByGroupId } = context;
  const checks = [];
  const seen = new Set();

  approvedForTraining.forEach((groupId, index) => {
    const location = { file: groupsFile, groupId, splitName: SPLIT_LIST_PROPERTY, index };

    if (seen.has(groupId)) {
      addDiagnostic(diagnostics, {
        code: 'DuplicateApprovedGroup',
        message: `group "${groupId}" is listed more than once in "${SPLIT_LIST_PROPERTY}"`,
        location,
      });
    }
    seen.add(groupId);

    const inTrainCandidates = trainCandidateSet.has(groupId);
    if (!inTrainCandidates) {
      addDiagnostic(diagnostics, {
        code: 'UnapprovedGroupInTrainingList',
        message: `group "${groupId}" is listed in "${SPLIT_LIST_PROPERTY}" but is not a training candidate; approval cannot widen the training set`,
        location,
      });
    }
    if (validationSet.has(groupId) || testSet.has(groupId)) {
      addDiagnostic(diagnostics, {
        code: 'ApprovedGroupInEvaluationSplit',
        message: `group "${groupId}" is listed in "${SPLIT_LIST_PROPERTY}" and also assigned to an evaluation split`,
        location,
      });
    }

    const baseline = baselineByGroupId.get(groupId);
    if (baseline === undefined) {
      addDiagnostic(diagnostics, {
        code: 'MissingBaselineGroup',
        message: `group "${groupId}" is listed in "${SPLIT_LIST_PROPERTY}" but no baseline directory exists for it`,
        location,
      });
      checks.push({ groupId, catalogPresent: false, catalogTrainingApproved: null, statusType: 'Failed' });
      return;
    }

    if (!baseline.catalogOk) {
      checks.push({ groupId, catalogPresent: baseline.catalogPresent, catalogTrainingApproved: null, statusType: 'Failed' });
      return;
    }

    const catalogTrainingApproved = baseline.catalog.trainingApproved === true;
    if (!catalogTrainingApproved) {
      addDiagnostic(diagnostics, {
        code: 'ApprovalMismatch',
        message: `group "${groupId}" is listed in "${SPLIT_LIST_PROPERTY}" but its catalog declares trainingApproved = ${JSON.stringify(baseline.catalog.trainingApproved)}`,
        location: { ...location, catalogFile: baseline.catalogFile },
      });
      checks.push({ groupId, catalogPresent: true, catalogTrainingApproved: false, statusType: 'Failed' });
      return;
    }

    checks.push({ groupId, catalogPresent: true, catalogTrainingApproved: true, statusType: inTrainCandidates ? 'Passed' : 'Failed' });
  });

  return checks;
}

function checkBaselineAlignment(context) {
  const { groupsFile, diagnostics, baselines, registeredGroupIds, baselineByGroupId } = context;
  const orphanGroupIds = [];

  for (const baseline of baselines) {
    if (!baseline.catalogPresent) {
      addDiagnostic(diagnostics, {
        code: 'MissingCatalogFile',
        message: `baseline directory "${baseline.directoryName}" has no catalog.json; the group cannot be indexed`,
        location: { groupId: baseline.directoryName, directoryName: baseline.directoryName, file: baseline.catalogFile },
      });
    } else if (baseline.catalogOk && baseline.catalogGroupId !== baseline.directoryName) {
      addDiagnostic(diagnostics, {
        code: 'GroupIdDirectoryMismatch',
        message: `catalog.json declares groupId ${JSON.stringify(baseline.catalogGroupId)} inside directory "${baseline.directoryName}"; the two must match`,
        location: { groupId: baseline.directoryName, directoryName: baseline.directoryName, file: baseline.catalogFile },
      });
    }

    if (!registeredGroupIds.has(baseline.directoryName)) {
      orphanGroupIds.push(baseline.directoryName);
      addDiagnostic(diagnostics, {
        code: 'UnregisteredGroup',
        message: `baseline directory "${baseline.directoryName}" is not registered in splits/groups.json; every source group needs an explicit assignment`,
        location: { groupId: baseline.directoryName, directoryName: baseline.directoryName, file: groupsFile },
      });
    }
  }

  for (const groupId of registeredGroupIds) {
    if (!baselineByGroupId.has(groupId)) {
      addDiagnostic(diagnostics, {
        code: 'MissingBaselineGroup',
        message: `group "${groupId}" is registered in splits/groups.json but no baseline directory exists for it`,
        location: { file: groupsFile, groupId },
      });
    }
  }

  return orphanGroupIds;
}

/**
 * Validate `splits/groups.json` against the discovered baselines.
 *
 * @param {{groupsDocument: object|null, groupsFile: string,
 *   baselines: Array<object>, diagnostics: Array<object>}} input
 * @returns {object} the splits section of the verification report
 */
export function checkSplits(input) {
  const { groupsDocument, groupsFile, baselines, diagnostics } = input;
  const diagnosticStart = diagnostics.length;

  const hasBlockingDiagnostic = () =>
    diagnostics
      .slice(diagnosticStart)
      .some((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING);

  const baselineByGroupId = new Map();
  for (const baseline of baselines) {
    baselineByGroupId.set(baseline.directoryName, baseline);
  }

  if (groupsDocument === null || groupsDocument === undefined || typeof groupsDocument !== 'object') {
    addDiagnostic(diagnostics, {
      code: 'InvalidSplitsSchema',
      message: 'splits/groups.json is missing or is not a JSON object; split exclusivity cannot be verified',
      location: { file: groupsFile },
    });
    return {
      ok: false,
      groupsFile,
      trainCandidates: [],
      validation: [],
      test: [],
      approvedForTraining: [],
      counts: { trainCandidates: 0, validation: 0, test: 0, approvedForTraining: 0, distinctGroups: 0 },
      duplicateGroupIds: [],
      leakageConflicts: [],
      approvalChecks: [],
      orphanGroupIds: baselines.map((baseline) => baseline.directoryName),
      missingBaselineGroupIds: [],
      registeredGroupIds: [],
      membershipByGroup: new Map(),
    };
  }

  const identifiersBySplitName = new Map();
  const splitValueBySplitName = new Map();
  for (const splitName of SPLIT_NAMES) {
    const identifiers = readIdentifierArray(groupsDocument, splitName, {
      groupsFile,
      diagnostics,
      required: true,
    });
    identifiersBySplitName.set(splitName, identifiers);
    splitValueBySplitName.set(splitName, new Set(identifiers));
  }
  const approvedForTraining = readIdentifierArray(groupsDocument, SPLIT_LIST_PROPERTY, {
    groupsFile,
    diagnostics,
    required: false,
  });

  const duplicateGroupIds = [];
  for (const splitName of SPLIT_NAMES) {
    duplicateGroupIds.push(
      ...findDuplicates(identifiersBySplitName.get(splitName), splitName, groupsFile, diagnostics),
    );
  }

  const leakageConflicts = findLeakage(splitValueBySplitName, groupsFile, diagnostics);

  const approvalChecks = checkApprovedGroups(approvedForTraining, {
    groupsFile,
    diagnostics,
    trainCandidateSet: splitValueBySplitName.get('trainCandidates'),
    validationSet: splitValueBySplitName.get('validation'),
    testSet: splitValueBySplitName.get('test'),
    baselineByGroupId,
  });

  const registeredGroupIds = new Set();
  for (const splitName of SPLIT_NAMES) {
    for (const groupId of splitValueBySplitName.get(splitName)) {
      registeredGroupIds.add(groupId);
    }
  }
  for (const groupId of approvedForTraining) {
    registeredGroupIds.add(groupId);
  }

  const orphanGroupIds = checkBaselineAlignment({
    groupsFile,
    diagnostics,
    baselines,
    registeredGroupIds,
    baselineByGroupId,
  });

  const missingBaselineGroupIds = [...registeredGroupIds]
    .filter((groupId) => !baselineByGroupId.has(groupId))
    .sort();

  const membershipByGroup = new Map();
  for (const splitName of SPLIT_NAMES) {
    for (const groupId of new Set(identifiersBySplitName.get(splitName))) {
      const existing = membershipByGroup.get(groupId) ?? [];
      existing.push(splitName);
      membershipByGroup.set(groupId, existing);
    }
  }

  const blocking = diagnostics
    .slice(diagnosticStart)
    .filter((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING);

  return {
    ok: blocking.length === 0,
    groupsFile,
    trainCandidates: identifiersBySplitName.get('trainCandidates'),
    validation: identifiersBySplitName.get('validation'),
    test: identifiersBySplitName.get('test'),
    approvedForTraining,
    counts: {
      trainCandidates: new Set(identifiersBySplitName.get('trainCandidates')).size,
      validation: new Set(identifiersBySplitName.get('validation')).size,
      test: new Set(identifiersBySplitName.get('test')).size,
      approvedForTraining: new Set(approvedForTraining).size,
      distinctGroups: registeredGroupIds.size,
    },
    duplicateGroupIds,
    leakageConflicts,
    approvalChecks,
    orphanGroupIds,
    missingBaselineGroupIds,
    registeredGroupIds: [...registeredGroupIds].sort(),
    membershipByGroup,
  };
}
