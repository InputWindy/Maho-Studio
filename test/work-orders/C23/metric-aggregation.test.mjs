/**
 * C23 — full-denominator aggregation, cost accounting and comparability.
 *
 * The positive cases pin the exact denominators and the exact cost sum of a
 * synthetic pair of experiments, then prove that shuffling every input list
 * reproduces the same report digest.
 *
 * The negative cases refuse three failures that make a benchmark meaningless:
 * a success-only denominator, an unknown cost recorded as zero, and a
 * comparison between runs that were not evaluated under the same conditions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateMetrics,
  compareExperiments,
} from '../../../tools/learning-artifacts/index.mjs';
import {
  EXPERIMENT_ALPHA,
  EXPERIMENT_BETA,
  buildComparablePair,
  buildEnvironment,
  buildExperiment,
  cloneManifest,
  findArtifact,
  measuredRecords,
  reverseArrays,
  summarizeFixtureCost,
  withUnknownCost,
} from './fixtures.mjs';

const ALL_MEASURED_COST_MICROS = 10750;
const ALPHA_COST_MICROS = 4300;
const BETA_COST_MICROS = 6450;

function codesOf(report) {
  return new Set(report.diagnostics.map((entry) => entry.code));
}

function assertRejected(report, ...expectedCodes) {
  assert.equal(report.statusType, 'Rejected');
  assert.equal(report.aggregate, null, 'a rejected run must not expose a merged aggregate');
  const found = codesOf(report);
  for (const code of expectedCodes) {
    assert.ok(found.has(code), `expected "${code}", found: ${[...found].join(', ') || '(none)'}`);
  }
}

function buildManifest(options) {
  const environment = buildEnvironment(options.environment ?? {});
  return buildExperiment({
    experimentId: options.experimentId,
    environment,
    records: options.records ?? measuredRecords(),
    withDeploymentPackage: options.withDeploymentPackage,
  }).manifest;
}

/** Beta with one explicitly unknown cost, and a declaration that admits it. */
function unknownCostManifest() {
  const pair = buildComparablePair();
  const manifest = cloneManifest(pair.beta.manifest);
  manifest.evalReport.records = withUnknownCost(manifest.evalReport.records);
  manifest.evalReport.costSummary = summarizeFixtureCost(manifest.evalReport.records);
  return manifest;
}

// ---------------------------------------------------------------------------
// Positive case 1 — exact denominators, exact measured cost
// ---------------------------------------------------------------------------

test('two experiments aggregate over every recorded attempt with exact denominators', () => {
  const pair = buildComparablePair();
  const report = aggregateMetrics([pair.alpha.manifest, pair.beta.manifest]);

  assert.equal(report.statusType, 'Passed');
  assert.equal(report.aggregationScopeType, 'AllExperimentRecords');
  assert.deepEqual(report.experimentIds, [EXPERIMENT_ALPHA, EXPERIMENT_BETA]);

  const aggregate = report.aggregate;
  assert.ok(aggregate !== null);
  assert.equal(aggregate.denominators.totalCount, 12);
  assert.equal(aggregate.denominators.successCount, 4);
  assert.equal(aggregate.denominators.failedCount, 2);
  assert.equal(aggregate.denominators.timeoutCount, 2);
  assert.equal(aggregate.denominators.refusedCount, 2);
  assert.equal(aggregate.denominators.errorCount, 2);
  assert.equal(aggregate.denominators.nonSuccessCount, 8);

  // Every outcome share states the full denominator, not the success subset.
  assert.equal(aggregate.outcomeShares.length, 5);
  for (const share of aggregate.outcomeShares) {
    assert.equal(share.denominatorCount, 12);
    assert.equal(share.count, aggregate.denominators[`${share.outcomeType.toLowerCase()}Count`]);
    assert.ok(Math.abs(share.share - share.count / 12) < 1e-15);
  }
  const successShare = aggregate.outcomeShares.find((share) => share.outcomeType === 'Success');
  assert.ok(Math.abs(successShare.share - 4 / 12) < 1e-15);

  // Metrics always report the full record count as their denominator.
  const latency = aggregate.metrics.find((metric) => metric.metricName === 'latencyMillis');
  assert.equal(latency.denominatorCount, 12);
  assert.equal(latency.sampleCount, 10);
  assert.equal(latency.missingCount, 2);
  assert.equal(latency.metricStatusType, 'PartialCoverage');
  assert.equal(latency.sum, 12100);
  assert.equal(latency.mean, 1210);
  assert.equal(latency.minimum, 600);
  assert.equal(latency.maximum, 2100);

  const quality = aggregate.metrics.find((metric) => metric.metricName === 'qualityScore');
  assert.equal(quality.denominatorCount, 12);
  assert.equal(quality.sampleCount, 12);
  assert.equal(quality.missingCount, 0);
  assert.equal(quality.metricStatusType, 'CompleteCoverage');
  assert.equal(quality.sum, 5);
  assert.equal(quality.mean, 5 / 12);

  assert.deepEqual(aggregate.metricCoverage, {
    valueCount: 22,
    possibleValueCount: 24,
    missingValueCount: 2,
    coverageRatio: 22 / 24,
  });

  // The two zero-priced records declare unbilled local compute, so they are a
  // measured zero rather than an unknown cost, and the total stays exact.
  assert.equal(aggregate.cost.costStatusType, 'CompleteMeasured');
  assert.equal(aggregate.cost.knownCostMicros, ALL_MEASURED_COST_MICROS);
  assert.equal(aggregate.cost.totalCostMicros, ALL_MEASURED_COST_MICROS);
  assert.equal(aggregate.cost.costedRecordCount, 12);
  assert.equal(aggregate.cost.unknownCostCount, 0);
  assert.equal(aggregate.cost.currencyCode, 'USD');

  assert.equal(report.experiments.length, 2);
  assert.ok(report.experiments.every((experiment) => experiment.statusType === 'Passed'));
  assert.match(report.reportDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(report.rulesDigest.startsWith('sha256:'), true);
});

test('an explicitly unknown cost stays a gap and never enters the total as zero', () => {
  const manifest = unknownCostManifest();
  const report = aggregateMetrics([manifest]);

  assert.equal(report.statusType, 'Passed');
  const cost = report.aggregate.cost;
  assert.equal(cost.costStatusType, 'IncompleteUnknownCost');
  assert.equal(cost.unknownCostCount, 1);
  assert.equal(cost.costedRecordCount, 5);
  assert.equal(cost.knownCostMicros, BETA_COST_MICROS - 450);
  assert.equal(cost.totalCostMicros, null, 'an incomplete measurement must not state a total');

  const experiment = report.experiments[0];
  assert.equal(experiment.cost.costStatusType, 'IncompleteUnknownCost');
  assert.equal(experiment.cost.unknownCostCount, 1);
});

test('an aggregate report digest is independent of experiment, record and metric order', () => {
  const pair = buildComparablePair();
  const original = aggregateMetrics([pair.alpha.manifest, pair.beta.manifest]);
  const shuffled = aggregateMetrics([reverseArrays(pair.beta.manifest), reverseArrays(pair.alpha.manifest)]);

  assert.equal(shuffled.reportDigest, original.reportDigest);
  assert.deepEqual(shuffled.aggregate, original.aggregate);
  assert.deepEqual(shuffled.experiments, original.experiments);
});

// ---------------------------------------------------------------------------
// Negative case 3 — a success-only denominator
// ---------------------------------------------------------------------------

test('a declared success-only denominator is refused with SuccessSubsetOnlyForbidden', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.denominatorScopeType = 'SuccessOnly';

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'SuccessSubsetOnlyForbidden');
});

test('submitting only the success subset while declaring failures is refused', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.records = declared.evalReport.records.filter(
    (record) => record.outcomeType === 'Success',
  );
  declared.evalReport.costSummary = summarizeFixtureCost(declared.evalReport.records);

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'SuccessSubsetOnlyForbidden', 'DeclaredCountMismatch');

  const forbidden = report.diagnostics.filter((entry) => entry.code === 'SuccessSubsetOnlyForbidden');
  assert.ok(forbidden.length >= 1);
  assert.equal(forbidden[0].severityType, 'BlockingError');
});

test('rules that ask for a success-only aggregate are refused', () => {
  const pair = buildComparablePair();
  const report = aggregateMetrics([pair.alpha.manifest], { successOnly: true });
  assertRejected(report, 'SuccessSubsetOnlyForbidden');
});

test('declared totals that disagree with the submitted records are refused', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.declaredCounts.totalCount += 1;
  declared.evalReport.declaredCounts.failedCount += 1;

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'DeclaredCountMismatch');
});

test('a declared total that does not add up is refused when the manifest is read', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.declaredCounts.totalCount = 99;

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'InvalidDeclaredCounts');
});

// ---------------------------------------------------------------------------
// Negative case 4 — an unknown cost presented as zero
// ---------------------------------------------------------------------------

test('an unknown cost recorded as a measured zero is refused with UnknownCostDisguisedAsZero', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const errorRecord = declared.evalReport.records.find((record) => record.outcomeType === 'Error');
  errorRecord.cost = {
    statusType: 'Measured',
    amountMicros: 0,
    currencyCode: 'USD',
    measurementBasisType: 'ProviderInvoice',
  };

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'UnknownCostDisguisedAsZero');
});

test('a measured cost without any measurement basis is refused', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const errorRecord = declared.evalReport.records.find((record) => record.outcomeType === 'Error');
  delete errorRecord.cost.measurementBasisType;

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'InvalidCostMeasurementBasis');
});

test('a declared complete cost summary over unknown readings is refused', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.beta.manifest);
  declared.evalReport.records = withUnknownCost(declared.evalReport.records);
  declared.evalReport.costSummary = {
    costStatusType: 'CompleteMeasured',
    totalCostMicros: BETA_COST_MICROS,
    unknownCostCount: 0,
  };

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'UnknownCostDisguisedAsZero');
});

test('a zero total declared over unknown readings is refused', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.beta.manifest);
  declared.evalReport.records = withUnknownCost(declared.evalReport.records);
  declared.evalReport.costSummary = {
    costStatusType: 'CompleteMeasured',
    totalCostMicros: 0,
    unknownCostCount: 0,
  };

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'UnknownCostDisguisedAsZero');
});

test('rules that require an exact cost are refused while a reading is unknown', () => {
  const report = aggregateMetrics([unknownCostManifest()], { costPolicyType: 'RequireExact' });
  assertRejected(report, 'IncompleteUnknownCost');
});

test('an unknown cost that carries an amount is refused instead of being guessed', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const errorRecord = declared.evalReport.records.find((record) => record.outcomeType === 'Error');
  errorRecord.cost = { statusType: 'Unknown', unknownReasonCode: 'ProviderDidNotReportUsage', amountMicros: 0 };

  const report = aggregateMetrics([declared]);
  assertRejected(report, 'UnknownCostCarriesAmount');
});

// ---------------------------------------------------------------------------
// Merge preconditions
// ---------------------------------------------------------------------------

test('experiments with different metric sets cannot share one aggregate', () => {
  const pair = buildComparablePair();
  const narrowed = cloneManifest(pair.beta.manifest);
  narrowed.evalReport.metricNames = ['qualityScore'];
  for (const record of narrowed.evalReport.records) delete record.metrics.latencyMillis;
  narrowed.evalReport.costSummary = summarizeFixtureCost(narrowed.evalReport.records);

  const report = aggregateMetrics([pair.alpha.manifest, narrowed]);
  assertRejected(report, 'MetricSetMismatch');
});

test('the same experiment id twice cannot be merged into one aggregate', () => {
  const pair = buildComparablePair();
  const report = aggregateMetrics([pair.alpha.manifest, pair.alpha.manifest]);
  assertRejected(report, 'DuplicateExperimentId');
});

test('aggregateMetrics rejects an empty experiment list as a caller error', () => {
  assert.throws(() => aggregateMetrics([]), TypeError);
  assert.throws(() => aggregateMetrics(null), TypeError);
});

// ---------------------------------------------------------------------------
// Positive case 1 (continued) — comparability and a plain difference
// ---------------------------------------------------------------------------

test('two comparable experiments state their difference without naming a winner', () => {
  const pair = buildComparablePair();
  const comparison = compareExperiments(pair.alpha.manifest, pair.beta.manifest);

  assert.equal(comparison.statusType, 'Comparable');
  assert.equal(comparison.conclusionType, 'DirectComparisonOnly');
  assert.equal(comparison.orderingBasisType, 'ExperimentIdAscending');
  assert.deepEqual(comparison.experimentIds, [EXPERIMENT_ALPHA, EXPERIMENT_BETA]);
  assert.deepEqual(comparison.comparability.incomparabilityReasons, []);
  assert.ok(comparison.comparability.checks.every((check) => check.statusType === 'Passed'));

  const latency = comparison.metrics.find((metric) => metric.metricName === 'latencyMillis');
  assert.equal(latency.leftMean, 1250);
  assert.equal(latency.rightMean, 1170);
  assert.equal(latency.delta, -80);
  assert.equal(latency.leftDenominatorCount, 6);
  assert.equal(latency.rightDenominatorCount, 6);

  const quality = comparison.metrics.find((metric) => metric.metricName === 'qualityScore');
  assert.ok(Math.abs(quality.delta - 0.05) < 1e-12);

  assert.equal(comparison.cost.costComparisonType, 'CompleteMeasured');
  assert.equal(comparison.cost.leftKnownCostMicros, ALPHA_COST_MICROS);
  assert.equal(comparison.cost.rightKnownCostMicros, BETA_COST_MICROS);
  assert.equal(comparison.cost.deltaCostMicros, BETA_COST_MICROS - ALPHA_COST_MICROS);

  const serialized = JSON.stringify(comparison);
  assert.equal(
    /\b(recommend|recommendation|winner|best|selected|shouldUse)\b/i.test(serialized),
    false,
    'a comparison must not select or recommend an artifact',
  );
  assert.match(comparison.reportDigest, /^sha256:[0-9a-f]{64}$/);
});

test('swapping the two sides produces the same comparison report and digest', () => {
  const pair = buildComparablePair();
  const forward = compareExperiments(pair.alpha.manifest, pair.beta.manifest);
  const backward = compareExperiments(pair.beta.manifest, pair.alpha.manifest);

  assert.equal(backward.reportDigest, forward.reportDigest);
  assert.deepEqual(backward.metrics, forward.metrics);
  assert.deepEqual(backward.comparability.incomparabilityReasons, []);
});

test('an incomplete cost makes the cost delta unavailable while the metrics stay comparable', () => {
  const pair = buildComparablePair();
  const comparison = compareExperiments(pair.alpha.manifest, unknownCostManifest());

  assert.equal(comparison.statusType, 'Comparable');
  assert.equal(comparison.cost.costComparisonType, 'IncompleteUnknownCost');
  assert.equal(comparison.cost.deltaCostMicros, null);
  assert.equal(comparison.cost.rightUnknownCostCount, 1);
  assert.ok(comparison.metrics !== null);
});

// ---------------------------------------------------------------------------
// Negative case 6 — incomparable experiments refuse a conclusion
// ---------------------------------------------------------------------------

function assertIncomparable(comparison, reasonType) {
  assert.equal(comparison.statusType, 'Incomparable');
  assert.equal(comparison.conclusionType, 'NoConclusion');
  assert.equal(comparison.metrics, null, 'an incomparable pair must state no metric difference');
  assert.equal(comparison.cost, null, 'an incomparable pair must state no cost difference');
  const reasons = comparison.comparability.incomparabilityReasons.map((reason) => reason.reasonType);
  assert.ok(
    reasons.includes(reasonType),
    `expected reason "${reasonType}", found: ${reasons.join(', ') || '(none)'}`,
  );
  assert.deepEqual(comparison.experimentIds, [EXPERIMENT_ALPHA, EXPERIMENT_BETA]);
}

test('a different prompt template makes two experiments incomparable', () => {
  const pair = buildComparablePair();
  const alternate = buildManifest({ experimentId: EXPERIMENT_BETA, environment: { templateVariant: 'alternate' } });
  assertIncomparable(compareExperiments(pair.alpha.manifest, alternate), 'PromptTemplateMismatch');
});

test('a different evaluation dataset digest makes two experiments incomparable', () => {
  const pair = buildComparablePair();
  const alternate = buildManifest({ experimentId: EXPERIMENT_BETA, environment: { datasetVariant: 'alternate' } });
  assertIncomparable(compareExperiments(pair.alpha.manifest, alternate), 'DatasetDigestMismatch');
});

test('different base model weights make two experiments incomparable', () => {
  const pair = buildComparablePair();
  const alternate = buildManifest({ experimentId: EXPERIMENT_BETA, environment: { baseModelVariant: 'alternate' } });
  const comparison = compareExperiments(pair.alpha.manifest, alternate);
  assertIncomparable(comparison, 'BaseModelMismatch');
  assert.ok(
    comparison.comparability.incomparabilityReasons.some((reason) => reason.fieldName === 'baseModelDigest'),
  );
});

test('different aggregation rules make two experiments incomparable', () => {
  const pair = buildComparablePair();
  const comparison = compareExperiments(pair.alpha.manifest, pair.beta.manifest, {
    rulesA: {},
    rulesB: { costPolicyType: 'RequireExact' },
  });
  assertIncomparable(comparison, 'AggregationRuleMismatch');
});

test('different evaluation source groups make two experiments incomparable', () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.beta.manifest);
  const datasetRelease = findArtifact(declared, 'DatasetRelease');
  datasetRelease.evalGroupIds = ['synth-eval-a', 'synth-eval-c'];
  for (const record of declared.evalReport.records) {
    if (record.groupId === 'synth-eval-b') record.groupId = 'synth-eval-c';
  }

  // The mutated side must still be internally consistent; only the group set
  // differs, which is exactly the condition that makes the denominators
  // incompatible.
  const single = aggregateMetrics([declared]);
  assert.equal(single.statusType, 'Passed');

  const comparison = compareExperiments(pair.alpha.manifest, declared);
  assertIncomparable(comparison, 'EvalGroupSetMismatch');
});

test('an experiment refused by the matcher cannot enter a comparison', () => {
  const pair = buildComparablePair();
  const broken = cloneManifest(pair.beta.manifest);
  findArtifact(broken, 'Adapter').baseModelDigest = `sha256:${'e'.repeat(64)}`;

  const comparison = compareExperiments(pair.alpha.manifest, broken);
  assertIncomparable(comparison, 'ExperimentRejected');
  assert.equal(comparison.cost, null);
  assert.equal(
    compareExperiments(broken, pair.alpha.manifest).reportDigest,
    comparison.reportDigest,
    'refusing a comparison must not depend on argument order either',
  );
});
