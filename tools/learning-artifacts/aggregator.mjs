/**
 * Full-denominator metric aggregation and pairwise comparison.
 *
 * Two rules decide the shape of every report in this module.
 *
 * **The denominator is every recorded attempt.** A success rate computed over a
 * successful subset is not a better number, it is a different question. The
 * report therefore always carries `totalCount`, `successCount`, `failedCount`,
 * `timeoutCount`, `refusedCount` and `errorCount`, and every metric states the
 * record count it is defined over. A summary that claims a smaller denominator,
 * or whose declared totals disagree with the submitted records, is refused with
 * `SuccessSubsetOnlyForbidden`.
 *
 * **An unknown cost is a gap, not a zero.** Costs are summed only over measured
 * records. If any record reports `Unknown`, the summary is labelled
 * `IncompleteUnknownCost`, `totalCostMicros` is null, and `unknownCostCount`
 * carries how many records have no reading. Recording an unknown cost as zero,
 * or asking for an exact total while unknowns exist, is refused with
 * `UnknownCostDisguisedAsZero` / `IncompleteUnknownCost`.
 *
 * Aggregation is pure: it never reads artifact bytes. Byte verification belongs
 * to the matcher and must be requested explicitly.
 *
 * The module never ranks, selects or recommends a model, an adapter or a
 * checkpoint. A comparison states a difference and, when the two runs are not
 * comparable, refuses to state one at all.
 */

import { canonicalDigest } from '../../src/core/canonical.mjs';
import {
  AGGREGATION_SCOPE_TYPE,
  COMPARISON_STATUS_TYPE,
  CONCLUSION_TYPE,
  COST_POLICY_TYPE,
  COST_STATUS_TYPE,
  COST_SUMMARY_STATUS_TYPE,
  DENOMINATOR_SCOPE_TYPE,
  METRIC_COMPLETENESS_TYPE,
  METRIC_STATUS_TYPE,
  NON_SUCCESS_OUTCOME_TYPES,
  ORDERING_BASIS_TYPE,
  OUTCOME_TYPE,
  OUTCOME_TYPES,
  OVERALL_STATUS_TYPE,
  SEVERITY_TYPE,
  addDiagnostic,
  buildLocation,
  computeRulesDigest,
  countBlockingDiagnostics,
  detectRole,
  normalizeManifest,
  normalizeRules,
  sortDiagnostics,
} from './schema.mjs';
import { checkManifestReferences } from './matcher.mjs';

/** Report schema version of an aggregated or compared report. */
export const AGGREGATION_REPORT_SCHEMA_VERSION = 1;

/** How a cost difference could be stated. */
export const COST_COMPARISON_TYPE = Object.freeze({
  COMPLETE_MEASURED: 'CompleteMeasured',
  INCOMPLETE_UNKNOWN_COST: 'IncompleteUnknownCost',
  CURRENCY_MISMATCH: 'CurrencyMismatch',
});

const DECLARED_COUNT_FIELDS = Object.freeze([
  'totalCount',
  'successCount',
  'failedCount',
  'timeoutCount',
  'refusedCount',
  'errorCount',
]);

const COUNT_FIELD_BY_OUTCOME_TYPE = Object.freeze({
  [OUTCOME_TYPE.SUCCESS]: 'successCount',
  [OUTCOME_TYPE.FAILED]: 'failedCount',
  [OUTCOME_TYPE.TIMEOUT]: 'timeoutCount',
  [OUTCOME_TYPE.REFUSED]: 'refusedCount',
  [OUTCOME_TYPE.ERROR]: 'errorCount',
});

const NON_SUCCESS_COUNT_FIELDS = Object.freeze(
  NON_SUCCESS_OUTCOME_TYPES.map((outcomeType) => COUNT_FIELD_BY_OUTCOME_TYPE[outcomeType]),
);

function isWellFormedText(value) {
  return typeof value === 'string' && value.isWellFormed();
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function sameStringArray(left, right) {
  const leftSorted = uniqueSorted(left);
  const rightSorted = uniqueSorted(right);
  if (leftSorted.length !== rightSorted.length) return false;
  return leftSorted.every((value, index) => value === rightSorted[index]);
}

function annotateDiagnostics(diagnostics, experimentId) {
  return diagnostics.map((entry) => {
    if (entry.location.experimentId !== undefined && entry.location.experimentId !== null) return entry;
    return {
      code: entry.code,
      severityType: entry.severityType,
      message: entry.message,
      location: buildLocation({ ...entry.location, experimentId }),
    };
  });
}

function countOutcomes(records) {
  const counts = {
    totalCount: records.length,
    successCount: 0,
    failedCount: 0,
    timeoutCount: 0,
    refusedCount: 0,
    errorCount: 0,
  };
  const fieldByOutcomeType = COUNT_FIELD_BY_OUTCOME_TYPE;
  for (const record of records) {
    const fieldName = fieldByOutcomeType[record.outcomeType];
    if (fieldName === undefined) continue;
    counts[fieldName] += 1;
  }
  return counts;
}

function countNonSuccess(counts) {
  return NON_SUCCESS_COUNT_FIELDS.reduce((total, fieldName) => total + counts[fieldName], 0);
}

/**
 * Summarise the cost of one record set.
 *
 * Only `Measured` records contribute to `knownCostMicros`. Every record without
 * a usable reading increments `unknownCostCount`; nothing is silently treated as
 * a zero-cost record.
 */
function summarizeCost(records) {
  let knownCostMicros = 0;
  let unknownCostCount = 0;
  let costedRecordCount = 0;
  const currencyCodes = new Set();
  for (const record of records) {
    const cost = record.cost;
    const measured =
      cost !== null &&
      cost !== undefined &&
      cost.statusType === COST_STATUS_TYPE.MEASURED &&
      Number.isInteger(cost.amountMicros) &&
      isWellFormedText(cost.currencyCode);
    if (!measured) {
      unknownCostCount += 1;
      continue;
    }
    costedRecordCount += 1;
    knownCostMicros += cost.amountMicros;
    currencyCodes.add(cost.currencyCode);
  }
  return {
    costStatusType:
      unknownCostCount === 0
        ? COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED
        : COST_SUMMARY_STATUS_TYPE.INCOMPLETE_UNKNOWN_COST,
    knownCostMicros,
    costedRecordCount,
    unknownCostCount,
    currencyCodes: [...currencyCodes].sort(),
    currencyCode: currencyCodes.size === 1 ? [...currencyCodes][0] : null,
  };
}

function checkDenominator(evalReport, diagnostics) {
  const records = evalReport === null || evalReport === undefined ? [] : evalReport.records;
  const recount = countOutcomes(records);

  if (evalReport !== null && evalReport !== undefined) {
    if (evalReport.denominatorScopeType === DENOMINATOR_SCOPE_TYPE.SUCCESS_ONLY) {
      addDiagnostic(diagnostics, {
        code: 'SuccessSubsetOnlyForbidden',
        message: 'the report declares a success-only denominator; every recorded attempt must stay in the denominator',
        location: { fieldName: 'denominatorScopeType' },
      });
    }

    const declared = evalReport.declaredCounts;
    if (declared !== null && declared !== undefined) {
      for (const fieldName of DECLARED_COUNT_FIELDS) {
        if (declared[fieldName] === recount[fieldName]) continue;
        addDiagnostic(diagnostics, {
          code: 'DeclaredCountMismatch',
          message: `declared ${fieldName} ${declared[fieldName]} disagrees with the ${recount[fieldName]} records actually submitted`,
          location: { fieldName: 'declaredCounts', countName: fieldName },
        });
      }
      const omittedRecordCount = declared.totalCount - recount.totalCount;
      const declaredNonSuccessCount = countNonSuccess(declared);
      const recountedNonSuccessCount = countNonSuccess(recount);
      if (omittedRecordCount > 0 && declaredNonSuccessCount > 0 && recountedNonSuccessCount === 0) {
        addDiagnostic(diagnostics, {
          code: 'SuccessSubsetOnlyForbidden',
          message:
            'the declared summary states non-success attempts but only successful records were submitted; a success subset cannot be aggregated',
          location: {
            fieldName: 'records',
            declaredTotalCount: declared.totalCount,
            submittedRecordCount: recount.totalCount,
          },
        });
      }
    }
  }

  return recount;
}

function checkDeclaredCostSummary(evalReport, cost, diagnostics) {
  const declared = evalReport?.costSummary ?? null;
  if (declared === null) return;
  if (declared.costStatusType === COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED && cost.unknownCostCount > 0) {
    addDiagnostic(diagnostics, {
      code: 'UnknownCostDisguisedAsZero',
      message:
        'the declared cost summary claims a complete measurement while records carry unknown costs; the missing readings are being presented as a total',
      location: {
        fieldName: 'costSummary',
        declaredUnknownCostCount: declared.unknownCostCount,
        recordedUnknownCostCount: cost.unknownCostCount,
      },
    });
  }
  if (declared.costStatusType !== cost.costStatusType) {
    addDiagnostic(diagnostics, {
      code: 'DeclaredCostMismatch',
      message: `declared cost completeness ${declared.costStatusType} disagrees with the recorded readings (${cost.costStatusType})`,
      location: { fieldName: 'costSummary', countName: 'costStatusType' },
    });
  }
  if (declared.unknownCostCount !== cost.unknownCostCount) {
    addDiagnostic(diagnostics, {
      code: 'DeclaredCostMismatch',
      message: `declared unknownCostCount ${declared.unknownCostCount} disagrees with the ${cost.unknownCostCount} records without a reading`,
      location: { fieldName: 'costSummary', countName: 'unknownCostCount' },
    });
  }
  if (
    declared.costStatusType === COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED &&
    declared.totalCostMicros !== cost.knownCostMicros
  ) {
    addDiagnostic(diagnostics, {
      code: 'DeclaredCostMismatch',
      message: `declared totalCostMicros ${declared.totalCostMicros} disagrees with the ${cost.knownCostMicros} micros of measured records`,
      location: { fieldName: 'costSummary', countName: 'totalCostMicros' },
    });
  }
}

function checkMetricCoverage(metricNames, records, rules, diagnostics) {
  if (rules.metricCompletenessType !== METRIC_COMPLETENESS_TYPE.REQUIRE_ALL) return;
  for (const metricName of metricNames) {
    const missingCount = records.filter((record) => record.metrics[metricName] === undefined).length;
    if (missingCount === 0) continue;
    addDiagnostic(diagnostics, {
      code: 'IncompleteMetricCoverage',
      message: `metric "${metricName}" is missing on ${missingCount} of ${records.length} records and the rules require complete coverage`,
      location: { fieldName: 'metrics', metricName, missingCount, recordCount: records.length },
    });
  }
}

function aggregateMetricValues(metricNames, records) {
  return metricNames.map((metricName) => {
    const values = [];
    for (const record of records) {
      const value = record.metrics[metricName];
      if (value === undefined) continue;
      values.push(value);
    }
    // Sorting before summing makes the report independent of record order: float
    // addition is not associative, so an unsorted sum would leak input order into
    // the digest.
    values.sort((left, right) => left - right);
    const sampleCount = values.length;
    const missingCount = records.length - sampleCount;
    let sum = null;
    let mean = null;
    let minimum = null;
    let maximum = null;
    if (sampleCount > 0) {
      sum = values.reduce((total, value) => total + value, 0);
      mean = sum / sampleCount;
      minimum = values[0];
      maximum = values[sampleCount - 1];
    }
    let metricStatusType;
    if (sampleCount === 0) metricStatusType = METRIC_STATUS_TYPE.NO_VALUES;
    else if (missingCount === 0) metricStatusType = METRIC_STATUS_TYPE.COMPLETE_COVERAGE;
    else metricStatusType = METRIC_STATUS_TYPE.PARTIAL_COVERAGE;
    return {
      metricName,
      sampleCount,
      missingCount,
      denominatorCount: records.length,
      sum,
      mean,
      minimum,
      maximum,
      metricStatusType,
    };
  });
}

function buildOutcomeShares(denominators) {
  return OUTCOME_TYPES.map((outcomeType) => {
    const count = denominators[COUNT_FIELD_BY_OUTCOME_TYPE[outcomeType]];
    return {
      outcomeType,
      count,
      denominatorCount: denominators.totalCount,
      share: denominators.totalCount === 0 ? null : count / denominators.totalCount,
    };
  });
}

const EMPTY_LEAKAGE = Object.freeze({
  statusType: 'Skipped',
  trainGroupIds: [],
  declaredEvalGroupIds: [],
  observedEvalGroupIds: [],
  overlappingGroupIds: [],
});

/**
 * Aggregate one experiment manifest into its honest summary.
 *
 * @param {unknown} input a raw manifest
 * @param {object} rules normalised rules
 * @param {Array<object>} diagnostics global collector
 * @param {Set<string>} seenExperimentIds
 * @returns {{summary: object, records: Array<object>}}
 */
function summarizeExperiment(input, rules, diagnostics, seenExperimentIds) {
  const normalized = normalizeManifest(input);
  const manifest = normalized.manifest;
  const declaredExperimentId = isWellFormedText(input?.experimentId) ? input.experimentId : null;
  const experimentId = manifest?.experimentId ?? declaredExperimentId;
  const experimentDiagnostics = [...normalized.diagnostics];

  let references = {
    checks: [],
    diagnostics: [],
    missingItems: [],
    mismatchItems: [],
    leakage: null,
  };
  if (manifest !== null) {
    references = checkManifestReferences(manifest);
    experimentDiagnostics.push(...references.diagnostics);
  }

  if (experimentId !== null) {
    if (seenExperimentIds.has(experimentId)) {
      addDiagnostic(experimentDiagnostics, {
        code: 'DuplicateExperimentId',
        message: `experiment "${experimentId}" is supplied more than once; one id must identify one experiment`,
        location: { fieldName: 'experimentId' },
      });
    }
    seenExperimentIds.add(experimentId);
  }

  const evalReport = manifest?.evalReport ?? null;
  const records = evalReport?.records ?? [];
  const denominators = checkDenominator(evalReport, experimentDiagnostics);
  const cost = summarizeCost(records);
  checkDeclaredCostSummary(evalReport, cost, experimentDiagnostics);
  checkMetricCoverage(evalReport?.metricNames ?? [], records, rules, experimentDiagnostics);

  if (cost.currencyCodes.length > 1) {
    addDiagnostic(experimentDiagnostics, {
      code: 'MixedCurrencyCost',
      message: `records were priced in ${cost.currencyCodes.length} currencies; a single total would be meaningless`,
      location: { fieldName: 'cost', currencyCodes: cost.currencyCodes.join(',') },
    });
  }
  if (rules.costPolicyType === COST_POLICY_TYPE.REQUIRE_EXACT && cost.unknownCostCount > 0) {
    addDiagnostic(experimentDiagnostics, {
      code: 'IncompleteUnknownCost',
      message: 'the rules require an exact cost but some records carry no measurement; no exact total can be produced',
      location: { fieldName: 'cost', unknownCostCount: cost.unknownCostCount },
    });
  }
  if (records.length > 0) {
    for (const metricName of evalReport?.metricNames ?? []) {
      const missingCount = records.filter((record) => record.metrics[metricName] === undefined).length;
      if (missingCount === 0) continue;
      addDiagnostic(experimentDiagnostics, {
        code: 'MissingMetricValue',
        severityType: SEVERITY_TYPE.WARNING,
        message: `metric "${metricName}" is absent on ${missingCount} of ${records.length} records; the metric denominator stays the full record count`,
        location: { fieldName: 'metrics', metricName, missingCount, recordCount: records.length },
      });
    }
  }

  const annotated = annotateDiagnostics(experimentDiagnostics, experimentId);
  diagnostics.push(...annotated);
  const rejectionCodes = uniqueSorted(
    annotated.filter((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING).map((entry) => entry.code),
  );

  const summary = {
    experimentId,
    statusType:
      rejectionCodes.length === 0 ? OVERALL_STATUS_TYPE.PASSED : OVERALL_STATUS_TYPE.REJECTED,
    manifestDigest: manifest?.manifestDigest ?? null,
    datasetReleaseId: detectRole(manifest, 'DatasetRelease')?.datasetReleaseId ?? null,
    datasetDigest: evalReport?.datasetDigest ?? null,
    baseModelId: evalReport?.baseModelId ?? null,
    baseModelDigest: evalReport?.baseModelDigest ?? null,
    adapterDigest: evalReport?.adapterDigest ?? null,
    tokenizerDigest: evalReport?.tokenizerDigest ?? null,
    templateDigest: evalReport?.templateDigest ?? null,
    evalGroupIds: references.leakage?.declaredEvalGroupIds ?? [],
    metricNames: evalReport?.metricNames ?? [],
    recordCount: denominators.totalCount,
    denominators: {
      ...denominators,
      nonSuccessCount: countNonSuccess(denominators),
    },
    declaredCounts: evalReport?.declaredCounts ?? null,
    denominatorScopeType: evalReport?.denominatorScopeType ?? null,
    cost,
    leakage: references.leakage ?? { ...EMPTY_LEAKAGE },
    rejectionCodes,
  };
  return { summary, records };
}

/**
 * Aggregate every recorded attempt of one or more experiments.
 *
 * @param {Array<unknown>} experiments raw experiment manifests
 * @param {object} [rulesInput] aggregation rules
 * @returns {object} the aggregated report; `aggregate` is null when the run is rejected
 */
export function aggregateMetrics(experiments, rulesInput = {}) {
  if (!Array.isArray(experiments) || experiments.length === 0) {
    throw new TypeError('aggregateMetrics requires a non-empty array of experiment manifests');
  }

  const diagnostics = [];
  const normalizedRules = normalizeRules(rulesInput);
  diagnostics.push(...normalizedRules.diagnostics);
  const rules = normalizedRules.rules;
  const rulesDigest = computeRulesDigest(rules);

  if (rules.successOnly) {
    addDiagnostic(diagnostics, {
      code: 'SuccessSubsetOnlyForbidden',
      message: 'the rules request a success-only aggregate; the denominator must be every recorded attempt',
      location: { fieldName: 'successOnly' },
    });
  }

  const seenExperimentIds = new Set();
  const summaries = [];
  const allRecords = [];
  for (const experiment of experiments) {
    const { summary, records } = summarizeExperiment(experiment, rules, diagnostics, seenExperimentIds);
    summaries.push(summary);
    allRecords.push(...records);
  }
  summaries.sort((left, right) => {
    const leftId = left.experimentId ?? '';
    const rightId = right.experimentId ?? '';
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    // Unidentifiable experiments still need a total order, otherwise their
    // summaries would follow input order and leak it into the report digest.
    const leftDigest = left.manifestDigest ?? canonicalDigest(left);
    const rightDigest = right.manifestDigest ?? canonicalDigest(right);
    return leftDigest < rightDigest ? -1 : leftDigest > rightDigest ? 1 : 0;
  });

  // Every experiment must agree on the metric set before their records can share
  // a denominator; merging two different metric definitions is not aggregation.
  const metricNames = summaries.length > 0 ? summaries[0].metricNames : [];
  for (const summary of summaries.slice(1)) {
    if (!sameStringArray(summary.metricNames, metricNames)) {
      addDiagnostic(diagnostics, {
        code: 'MetricSetMismatch',
        message: 'experiments declare different predefined metric sets and cannot share one aggregate',
        location: {
          experimentId: summary.experimentId,
          expectedMetrics: metricNames.join(','),
          actualMetrics: summary.metricNames.join(','),
        },
      });
    }
  }
  if (rules.metricNames !== null && !sameStringArray(metricNames, rules.metricNames)) {
    addDiagnostic(diagnostics, {
      code: 'MetricSetMismatch',
      message: 'the declared experiment metrics do not match rules.metricNames',
      location: {
        expectedMetrics: rules.metricNames.join(','),
        actualMetrics: metricNames.join(','),
      },
    });
  }

  const currencyCodes = uniqueSorted(summaries.flatMap((summary) => summary.cost.currencyCodes));
  if (currencyCodes.length > 1) {
    addDiagnostic(diagnostics, {
      code: 'MixedCurrencyCost',
      message: `experiments were priced in ${currencyCodes.length} currencies; a single total would be meaningless`,
      location: { currencyCodes: currencyCodes.join(',') },
    });
  }

  const sortedDiagnostics = sortDiagnostics(diagnostics);
  const blockingCount = countBlockingDiagnostics(sortedDiagnostics);

  const denominators = summaries.reduce(
    (totals, summary) => ({
      totalCount: totals.totalCount + summary.denominators.totalCount,
      successCount: totals.successCount + summary.denominators.successCount,
      failedCount: totals.failedCount + summary.denominators.failedCount,
      timeoutCount: totals.timeoutCount + summary.denominators.timeoutCount,
      refusedCount: totals.refusedCount + summary.denominators.refusedCount,
      errorCount: totals.errorCount + summary.denominators.errorCount,
    }),
    { totalCount: 0, successCount: 0, failedCount: 0, timeoutCount: 0, refusedCount: 0, errorCount: 0 },
  );
  denominators.nonSuccessCount = countNonSuccess(denominators);

  const cost = summaries.reduce(
    (totals, summary) => ({
      knownCostMicros: totals.knownCostMicros + summary.cost.knownCostMicros,
      costedRecordCount: totals.costedRecordCount + summary.cost.costedRecordCount,
      unknownCostCount: totals.unknownCostCount + summary.cost.unknownCostCount,
    }),
    { knownCostMicros: 0, costedRecordCount: 0, unknownCostCount: 0 },
  );

  let aggregate = null;
  if (blockingCount === 0) {
    const metrics = aggregateMetricValues(metricNames, allRecords);
    const valueCount = metrics.reduce((total, metric) => total + metric.sampleCount, 0);
    const possibleValueCount = metrics.length * denominators.totalCount;
    aggregate = {
      experimentCount: summaries.length,
      experimentIds: summaries.map((summary) => summary.experimentId),
      denominators,
      outcomeShares: buildOutcomeShares(denominators),
      metrics,
      metricCoverage: {
        valueCount,
        possibleValueCount,
        missingValueCount: possibleValueCount - valueCount,
        coverageRatio: possibleValueCount === 0 ? null : valueCount / possibleValueCount,
      },
      cost: {
        costStatusType:
          cost.unknownCostCount === 0
            ? COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED
            : COST_SUMMARY_STATUS_TYPE.INCOMPLETE_UNKNOWN_COST,
        knownCostMicros: cost.knownCostMicros,
        costedRecordCount: cost.costedRecordCount,
        unknownCostCount: cost.unknownCostCount,
        currencyCode: currencyCodes.length === 1 ? currencyCodes[0] : null,
        // A total exists only when every record was measured. When a reading is
        // missing this stays null: zero would be a fabricated measurement.
        totalCostMicros:
          cost.unknownCostCount === 0 ? cost.knownCostMicros : null,
      },
    };
  }

  const report = {
    reportSchemaVersion: AGGREGATION_REPORT_SCHEMA_VERSION,
    statusType:
      blockingCount === 0 ? OVERALL_STATUS_TYPE.PASSED : OVERALL_STATUS_TYPE.REJECTED,
    aggregationScopeType: AGGREGATION_SCOPE_TYPE.ALL_EXPERIMENT_RECORDS,
    rules,
    rulesDigest,
    experimentIds: summaries.map((summary) => summary.experimentId),
    experiments: summaries,
    aggregate,
    diagnostics: sortedDiagnostics,
  };
  report.reportDigest = canonicalDigest(report);
  return report;
}

function comparabilityCheck(checkType, failed, detail) {
  const check = { checkType, statusType: failed ? 'Failed' : 'Passed' };
  if (failed && detail !== undefined && detail !== null) check.detail = detail;
  return check;
}

function buildReason(reasonType, fieldName, leftValue, rightValue, message) {
  return {
    reasonType,
    fieldName,
    leftValue,
    rightValue,
    message,
  };
}

/**
 * Compare two experiments without ever selecting one.
 *
 * The pair is ordered by experiment id so that `compareExperiments(a, b)` and
 * `compareExperiments(b, a)` yield the same report and the same digest. Every
 * reason is listed; the comparison is only stated when the two runs share the
 * evaluation dataset, the prompt template, the tokenizer, the base model, the
 * metric set and the aggregation rules.
 *
 * @param {unknown} experimentA
 * @param {unknown} experimentB
 * @param {{rules?: object, rulesA?: object, rulesB?: object}} [options] `rules`
 *   applies to both sides; `rulesA` / `rulesB` override it per input, which lets
 *   a caller prove that two runs aggregated under different rules cannot be
 *   compared
 * @returns {object} the comparison report
 */
export function compareExperiments(experimentA, experimentB, options = {}) {
  const labelOf = (input) => (isWellFormedText(input?.experimentId) ? input.experimentId : '');
  const ordered = labelOf(experimentA) <= labelOf(experimentB);
  const leftInput = ordered ? experimentA : experimentB;
  const rightInput = ordered ? experimentB : experimentA;

  const rulesA = options.rulesA ?? options.rules ?? {};
  const rulesB = options.rulesB ?? options.rules ?? {};
  const leftRules = ordered ? rulesA : rulesB;
  const rightRules = ordered ? rulesB : rulesA;

  const leftReport = aggregateMetrics([leftInput], leftRules);
  const rightReport = aggregateMetrics([rightInput], rightRules);
  const leftSummary = leftReport.experiments[0];
  const rightSummary = rightReport.experiments[0];

  const diagnostics = sortDiagnostics([...leftReport.diagnostics, ...rightReport.diagnostics]);

  const checks = [];
  const incomparabilityReasons = [];
  const pushReason = (reason) => incomparabilityReasons.push(reason);

  const duplicateIdentity =
    leftSummary.experimentId !== null && leftSummary.experimentId === rightSummary.experimentId;
  if (duplicateIdentity) {
    pushReason(
      buildReason(
        'DuplicateExperimentId',
        'experimentId',
        leftSummary.experimentId,
        rightSummary.experimentId,
        'both sides carry the same experiment id',
      ),
    );
  }
  checks.push(
    comparabilityCheck(
      'ExperimentIdentity',
      duplicateIdentity,
      duplicateIdentity ? 'both sides carry the same experiment id' : null,
    ),
  );

  const anyRejected =
    leftSummary.statusType !== OVERALL_STATUS_TYPE.PASSED ||
    rightSummary.statusType !== OVERALL_STATUS_TYPE.PASSED;
  if (anyRejected) {
    pushReason(
      buildReason(
        'ExperimentRejected',
        'statusType',
        leftSummary.statusType,
        rightSummary.statusType,
        `a rejected experiment cannot enter a comparison (${uniqueSorted([
          ...leftSummary.rejectionCodes,
          ...rightSummary.rejectionCodes,
        ]).join(', ')})`,
      ),
    );
  }
  checks.push(
    comparabilityCheck('ExperimentOutcome', anyRejected, anyRejected ? 'at least one side was rejected' : null),
  );

  const fieldChecks = [
    {
      checkType: 'DatasetReleaseIdentity',
      fieldName: 'datasetReleaseId',
      reasonType: 'DatasetReleaseMismatch',
      left: leftSummary.datasetReleaseId,
      right: rightSummary.datasetReleaseId,
      message: 'the two experiments evaluated different dataset releases',
    },
    {
      checkType: 'DatasetDigest',
      fieldName: 'datasetDigest',
      reasonType: 'DatasetDigestMismatch',
      left: leftSummary.datasetDigest,
      right: rightSummary.datasetDigest,
      message: 'the two experiments evaluated different dataset content',
    },
    {
      checkType: 'PromptTemplateDigest',
      fieldName: 'templateDigest',
      reasonType: 'PromptTemplateMismatch',
      left: leftSummary.templateDigest,
      right: rightSummary.templateDigest,
      message: 'the two experiments used different prompt templates',
    },
    {
      checkType: 'TokenizerDigest',
      fieldName: 'tokenizerDigest',
      reasonType: 'TokenizerMismatch',
      left: leftSummary.tokenizerDigest,
      right: rightSummary.tokenizerDigest,
      message: 'the two experiments used different tokenizers',
    },
    {
      checkType: 'BaseModelIdentity',
      fieldName: 'baseModelId',
      reasonType: 'BaseModelMismatch',
      left: leftSummary.baseModelId,
      right: rightSummary.baseModelId,
      message: 'the two experiments were run on different base models',
    },
    {
      checkType: 'BaseModelDigest',
      fieldName: 'baseModelDigest',
      reasonType: 'BaseModelMismatch',
      left: leftSummary.baseModelDigest,
      right: rightSummary.baseModelDigest,
      message: 'the two experiments were run on different base model weights',
    },
    {
      checkType: 'AggregationRules',
      fieldName: 'rulesDigest',
      reasonType: 'AggregationRuleMismatch',
      left: leftReport.rulesDigest,
      right: rightReport.rulesDigest,
      message: 'the two sides were not aggregated with the same rules',
    },
  ];
  for (const fieldCheck of fieldChecks) {
    const failed = fieldCheck.left !== fieldCheck.right;
    if (failed) {
      pushReason(
        buildReason(
          fieldCheck.reasonType,
          fieldCheck.fieldName,
          fieldCheck.left,
          fieldCheck.right,
          fieldCheck.message,
        ),
      );
    }
    checks.push(comparabilityCheck(fieldCheck.checkType, failed, failed ? fieldCheck.message : null));
  }

  const evalGroupSetEqual = sameStringArray(leftSummary.evalGroupIds, rightSummary.evalGroupIds);
  if (!evalGroupSetEqual) {
    pushReason(
      buildReason(
        'EvalGroupSetMismatch',
        'evalGroupIds',
        leftSummary.evalGroupIds.join(','),
        rightSummary.evalGroupIds.join(','),
        'the two experiments evaluated different source groups, so their denominators answer different questions',
      ),
    );
  }
  checks.push(
    comparabilityCheck(
      'EvalGroupSet',
      !evalGroupSetEqual,
      evalGroupSetEqual ? null : 'different evaluation source groups',
    ),
  );

  const metricSetEqual = sameStringArray(leftSummary.metricNames, rightSummary.metricNames);
  if (!metricSetEqual) {
    pushReason(
      buildReason(
        'MetricSetMismatch',
        'metricNames',
        leftSummary.metricNames.join(','),
        rightSummary.metricNames.join(','),
        'the two experiments declared different metric sets',
      ),
    );
  }
  checks.push(comparabilityCheck('MetricSet', !metricSetEqual, metricSetEqual ? null : 'different metric sets'));

  incomparabilityReasons.sort((left, right) => {
    const leftKey = `${left.reasonType}\u0000${left.fieldName}`;
    const rightKey = `${right.reasonType}\u0000${right.fieldName}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  const comparable = incomparabilityReasons.length === 0 && leftReport.aggregate !== null && rightReport.aggregate !== null;

  let metrics = null;
  let cost = null;
  if (comparable) {
    const leftMetrics = leftReport.aggregate.metrics;
    const rightMetrics = rightReport.aggregate.metrics;
    metrics = leftMetrics.map((leftMetric) => {
      const rightMetric = rightMetrics.find((entry) => entry.metricName === leftMetric.metricName) ?? null;
      const delta =
        leftMetric.mean === null || rightMetric === null || rightMetric.mean === null
          ? null
          : rightMetric.mean - leftMetric.mean;
      return {
        metricName: leftMetric.metricName,
        leftSampleCount: leftMetric.sampleCount,
        rightSampleCount: rightMetric === null ? 0 : rightMetric.sampleCount,
        leftDenominatorCount: leftMetric.denominatorCount,
        rightDenominatorCount: rightMetric === null ? 0 : rightMetric.denominatorCount,
        leftMean: leftMetric.mean,
        rightMean: rightMetric === null ? null : rightMetric.mean,
        delta,
      };
    });

    const leftCost = leftReport.aggregate.cost;
    const rightCost = rightReport.aggregate.cost;
    let costComparisonType;
    if (leftCost.costStatusType !== COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED) {
      costComparisonType = COST_COMPARISON_TYPE.INCOMPLETE_UNKNOWN_COST;
    } else if (rightCost.costStatusType !== COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED) {
      costComparisonType = COST_COMPARISON_TYPE.INCOMPLETE_UNKNOWN_COST;
    } else if (leftCost.currencyCode !== rightCost.currencyCode) {
      costComparisonType = COST_COMPARISON_TYPE.CURRENCY_MISMATCH;
    } else {
      costComparisonType = COST_COMPARISON_TYPE.COMPLETE_MEASURED;
    }
    cost = {
      costComparisonType,
      leftKnownCostMicros: leftCost.knownCostMicros,
      rightKnownCostMicros: rightCost.knownCostMicros,
      leftUnknownCostCount: leftCost.unknownCostCount,
      rightUnknownCostCount: rightCost.unknownCostCount,
      currencyCode: leftCost.currencyCode === rightCost.currencyCode ? leftCost.currencyCode : null,
      // A difference exists only between two complete measurements in one currency.
      deltaCostMicros:
        costComparisonType === COST_COMPARISON_TYPE.COMPLETE_MEASURED
          ? rightCost.knownCostMicros - leftCost.knownCostMicros
          : null,
    };
  }

  const report = {
    reportSchemaVersion: AGGREGATION_REPORT_SCHEMA_VERSION,
    statusType: comparable ? COMPARISON_STATUS_TYPE.COMPARABLE : COMPARISON_STATUS_TYPE.INCOMPARABLE,
    conclusionType: comparable ? CONCLUSION_TYPE.DIRECT_COMPARISON_ONLY : CONCLUSION_TYPE.NO_CONCLUSION,
    orderingBasisType: ORDERING_BASIS_TYPE.EXPERIMENT_ID_ASCENDING,
    experimentIds: [leftSummary.experimentId, rightSummary.experimentId],
    rulesDigest: leftReport.rulesDigest,
    comparability: {
      checks,
      incomparabilityReasons,
    },
    metrics,
    cost,
    diagnostics,
  };
  report.reportDigest = canonicalDigest(report);
  return report;
}
