// Cost ledger for host dispatches.
//
// Every dispatch and every attempt the dispatcher runs opens one record. The
// record keeps three things apart, because collapsing any two of them is how a
// budget quietly stops meaning anything:
//
//   * `estimatedLimit`  the upper bound the host declared before running;
//   * `actualCost`      what was measured after running, or `Unknown` with a
//                       reason when nothing could be measured;
//   * `selectionExplanation` why this provider was chosen, which candidates were
//                       excluded and under which named policy rules.
//
// `Unknown` is a first-class value. A cost that was never measured is never
// stored as zero: this module rejects a `Measured` record with no dimension and
// rejects an `Unknown` record that carries numbers, so the two can never be
// confused by a later summary.

import { isValidId } from '../../src/core/validators.mjs';
import { deepFreeze } from '../../src/registry/index.mjs';
import { isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';

export const COST_DIMENSION_TYPES = Object.freeze([
  'budgetUnits',
  'cpuCoreMs',
  'diskMib',
  'vramMib',
  'wallMs',
]);

export const COST_STATUS_TYPES = Object.freeze(['Measured', 'Unknown']);

export const COST_RECORD_STATE_TYPES = Object.freeze(['Open', 'Closed']);

export const COST_CODES = Object.freeze({
  recordInvalid: 'cost.record-invalid',
  limitInvalid: 'cost.limit-invalid',
  explanationInvalid: 'cost.explanation-invalid',
  recordUnknown: 'cost.record-unknown',
  recordClosed: 'cost.record-closed',
  actualInvalid: 'cost.actual-invalid',
  unknownWithValues: 'cost.unknown-with-values',
});

const DIMENSION_INDEX = new Set(COST_DIMENSION_TYPES);

function normalizeDimensionTable(value, path, options = {}) {
  if (!isPlainObject(value)) return { error: `${path} must be a plain object` };
  const entries = Object.entries(value);
  if (entries.length === 0 && options.nonEmpty !== false) return { error: `${path} must name at least one dimension` };
  const table = {};
  for (const [dimension, amount] of entries) {
    if (!DIMENSION_INDEX.has(dimension)) {
      return { error: `${path}.${dimension} is not one of ${COST_DIMENSION_TYPES.join(', ')}` };
    }
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return { error: `${path}.${dimension} must be a non-negative safe integer` };
    }
    table[dimension] = amount;
  }
  return { table };
}

function normalizeProvider(value, path) {
  if (!isPlainObject(value)) return { error: `${path} must be a plain object` };
  for (const field of ['manifest', 'packageDigest', 'environment']) {
    if (typeof value[field] !== 'string' || value[field].length === 0) {
      return { error: `${path}.${field} must be a non-empty digest string` };
    }
  }
  if (!isValidId(value.offerId)) return { error: `${path}.offerId must be an ASCII identifier` };
  return { provider: { offerId: value.offerId, manifest: value.manifest, packageDigest: value.packageDigest, environment: value.environment } };
}

function normalizeExplanation(value) {
  if (!isPlainObject(value)) return { error: '$selectionExplanation must be a plain object' };
  if (typeof value.policyType !== 'string' || value.policyType.length === 0) {
    return { error: '$selectionExplanation.policyType must name the selection policy' };
  }
  if (typeof value.chosenProviderId !== 'string' || value.chosenProviderId.length === 0) {
    return { error: '$selectionExplanation.chosenProviderId must name the selected provider' };
  }
  if (!Array.isArray(value.ruleNames) || value.ruleNames.some((entry) => typeof entry !== 'string')) {
    return { error: '$selectionExplanation.ruleNames must be an array of rule names' };
  }
  const explanation = {
    policyType: value.policyType,
    chosenProviderId: value.chosenProviderId,
    ruleNames: [...value.ruleNames],
  };
  if (value.ranking !== undefined) {
    if (!Array.isArray(value.ranking)) return { error: '$selectionExplanation.ranking must be an array' };
    explanation.ranking = value.ranking.map((entry) => ({ ...entry }));
  }
  if (value.excluded !== undefined) {
    if (!Array.isArray(value.excluded)) return { error: '$selectionExplanation.excluded must be an array' };
    explanation.excluded = value.excluded.map((entry) => ({ ...entry }));
  }
  return { explanation };
}

function normalizeActualCost(value) {
  if (!isPlainObject(value)) return { error: '$actualCost must be a plain object' };
  if (!COST_STATUS_TYPES.includes(value.costStatusType)) {
    return { error: `$actualCost.costStatusType must be one of ${COST_STATUS_TYPES.join(', ')}` };
  }
  if (value.costStatusType === 'Unknown') {
    if (typeof value.reasonType !== 'string' || value.reasonType.length === 0) {
      return { error: '$actualCost.reasonType is required when the cost is Unknown' };
    }
    const carried = value.values;
    if (carried !== undefined && carried !== null) {
      if (!isPlainObject(carried)) return { error: '$actualCost.values must be a plain object when present' };
      if (Object.keys(carried).length > 0) {
        return {
          error: 'an Unknown cost may not carry values; an unmeasured amount is never recorded as zero or as an estimate',
        };
      }
    }
    return { actualCost: { costStatusType: 'Unknown', reasonType: value.reasonType, values: null, measuredAt: null, sourceType: null } };
  }
  const table = normalizeDimensionTable(value.values, '$actualCost.values');
  if (table.error !== undefined) return { error: table.error };
  if (typeof value.measuredAt !== 'string' || Number.isNaN(Date.parse(value.measuredAt))) {
    return { error: '$actualCost.measuredAt must be an ISO timestamp for a Measured cost' };
  }
  if (value.sourceType !== undefined && (typeof value.sourceType !== 'string' || value.sourceType.length === 0)) {
    return { error: '$actualCost.sourceType must be a non-empty string when present' };
  }
  return {
    actualCost: {
      costStatusType: 'Measured',
      values: table.table,
      measuredAt: value.measuredAt,
      sourceType: value.sourceType ?? 'HostMeasurement',
      reasonType: null,
    },
  };
}

export function createCostLedger(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createCostLedger expects an options object');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const records = new Map();
  let sequence = 0;

  function at() {
    const value = clock();
    return value instanceof Date ? value.toISOString() : String(value);
  }

  function snapshotOf(record) {
    return deepFreeze({
      recordId: record.recordId,
      stateType: record.stateType,
      dispatchId: record.dispatchId,
      runId: record.runId,
      taskId: record.taskId,
      attemptId: record.attemptId,
      attemptOrdinal: record.attemptOrdinal,
      provider: { ...record.provider },
      estimatedLimit: { ...record.estimatedLimit },
      selectionExplanation: {
        ...record.selectionExplanation,
        ruleNames: [...record.selectionExplanation.ruleNames],
        ...(record.selectionExplanation.ranking === undefined
          ? {}
          : { ranking: record.selectionExplanation.ranking.map((entry) => ({ ...entry })) }),
        ...(record.selectionExplanation.excluded === undefined
          ? {}
          : { excluded: record.selectionExplanation.excluded.map((entry) => ({ ...entry })) }),
      },
      openedAt: record.openedAt,
      closedAt: record.closedAt,
      actualCost:
        record.actualCost === null
          ? null
          : {
              ...record.actualCost,
              values: record.actualCost.values === null ? null : { ...record.actualCost.values },
            },
      variance: record.variance.map((entry) => ({ ...entry })),
    });
  }

  function openRecord(input) {
    if (!isPlainObject(input)) return rejected(COST_CODES.recordInvalid, 'a cost record must be a plain object');
    for (const field of ['runId', 'taskId', 'attemptId', 'dispatchId']) {
      if (!isValidId(input[field])) {
        return rejected(COST_CODES.recordInvalid, `$record.${field} must be an ASCII identifier`);
      }
    }
    const ordinal = input.attemptOrdinal === undefined ? 1 : input.attemptOrdinal;
    if (!Number.isSafeInteger(ordinal) || ordinal <= 0) {
      return rejected(COST_CODES.recordInvalid, '$record.attemptOrdinal must be a positive safe integer');
    }
    const provider = normalizeProvider(input.provider, '$record.provider');
    if (provider.error !== undefined) return rejected(COST_CODES.recordInvalid, provider.error);
    const limit = normalizeDimensionTable(input.estimatedLimit, '$record.estimatedLimit');
    if (limit.error !== undefined) return rejected(COST_CODES.limitInvalid, limit.error);
    const explanation = normalizeExplanation(input.selectionExplanation);
    if (explanation.error !== undefined) return rejected(COST_CODES.explanationInvalid, explanation.error);

    sequence += 1;
    const record = {
      recordId: `cost.${sequence}`,
      stateType: 'Open',
      dispatchId: input.dispatchId,
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      attemptOrdinal: ordinal,
      provider: provider.provider,
      estimatedLimit: limit.table,
      selectionExplanation: explanation.explanation,
      openedAt: at(),
      closedAt: null,
      actualCost: null,
      variance: [],
    };
    records.set(record.recordId, record);
    return ok(snapshotOf(record));
  }

  function closeRecord(recordId, actualCostInput) {
    if (typeof recordId !== 'string' || recordId.length === 0) {
      return rejected(COST_CODES.recordUnknown, 'recordId must be a non-empty string');
    }
    const record = records.get(recordId);
    if (record === undefined) return rejected(COST_CODES.recordUnknown, `no cost record ${JSON.stringify(recordId)} is tracked`);
    if (record.stateType === 'Closed') {
      return rejected(COST_CODES.recordClosed, `cost record ${recordId} is already closed; a record is written once`);
    }
    const actual = normalizeActualCost(actualCostInput);
    if (actual.error !== undefined) {
      const code =
        actual.error.includes('may not carry values') ? COST_CODES.unknownWithValues : COST_CODES.actualInvalid;
      return rejected(code, actual.error);
    }
    record.stateType = 'Closed';
    record.closedAt = at();
    record.actualCost = actual.actualCost;
    record.variance = [];
    if (record.actualCost.costStatusType === 'Measured') {
      for (const [dimension, estimated] of Object.entries(record.estimatedLimit)) {
        const measured = record.actualCost.values[dimension];
        if (measured === undefined) continue;
        record.variance.push({
          dimension,
          estimated,
          actual: measured,
          delta: measured - estimated,
          ratio: estimated === 0 ? null : Number((measured / estimated).toFixed(4)),
        });
      }
      record.variance.sort((left, right) => (left.dimension < right.dimension ? -1 : left.dimension > right.dimension ? 1 : 0));
    }
    return ok(snapshotOf(record));
  }

  function recordOf(recordId) {
    const record = records.get(recordId);
    return record === undefined ? null : snapshotOf(record);
  }

  function listRecords(filter = {}) {
    const wanted = ['runId', 'taskId', 'dispatchId', 'stateType'];
    return [...records.values()]
      .filter((record) => wanted.every((field) => filter[field] === undefined || record[field] === filter[field]))
      .sort((left, right) => left.recordId.localeCompare(right.recordId, 'en', { numeric: true }))
      .map((record) => snapshotOf(record));
  }

  function summary() {
    const measured = [];
    const unknown = [];
    const estimatedTotals = {};
    const measuredTotals = {};
    const varianceTotals = {};
    let openCount = 0;
    for (const record of records.values()) {
      if (record.stateType === 'Open') openCount += 1;
      for (const [dimension, amount] of Object.entries(record.estimatedLimit)) {
        estimatedTotals[dimension] = (estimatedTotals[dimension] ?? 0) + amount;
      }
      if (record.actualCost === null) continue;
      if (record.actualCost.costStatusType === 'Measured') {
        measured.push(record);
        for (const [dimension, amount] of Object.entries(record.actualCost.values)) {
          measuredTotals[dimension] = (measuredTotals[dimension] ?? 0) + amount;
        }
        for (const entry of record.variance) {
          const bucket = varianceTotals[entry.dimension] ?? {
            dimension: entry.dimension,
            sampleCount: 0,
            totalEstimated: 0,
            totalActual: 0,
            totalDelta: 0,
          };
          bucket.sampleCount += 1;
          bucket.totalEstimated += entry.estimated;
          bucket.totalActual += entry.actual;
          bucket.totalDelta += entry.delta;
          varianceTotals[entry.dimension] = bucket;
        }
      } else {
        unknown.push(record);
      }
    }
    const unknownByReason = {};
    for (const record of unknown) {
      const reasonType = record.actualCost.reasonType;
      unknownByReason[reasonType] = (unknownByReason[reasonType] ?? 0) + 1;
    }
    return deepFreeze({
      at: at(),
      recordCount: records.size,
      openCount,
      closedCount: records.size - openCount,
      measuredCount: measured.length,
      unknownCount: unknown.length,
      estimatedLimitTotals: estimatedTotals,
      measuredTotals,
      unknownByReason,
      varianceByDimension: Object.keys(varianceTotals)
        .sort()
        .map((dimension) => varianceTotals[dimension]),
    });
  }

  function explain(recordId) {
    const record = records.get(recordId);
    if (record === undefined) return null;
    return deepFreeze({
      recordId: record.recordId,
      dispatchId: record.dispatchId,
      provider: { ...record.provider },
      selectionExplanation: {
        ...record.selectionExplanation,
        ruleNames: [...record.selectionExplanation.ruleNames],
        ...(record.selectionExplanation.ranking === undefined
          ? {}
          : { ranking: record.selectionExplanation.ranking.map((entry) => ({ ...entry })) }),
        ...(record.selectionExplanation.excluded === undefined
          ? {}
          : { excluded: record.selectionExplanation.excluded.map((entry) => ({ ...entry })) }),
      },
      estimatedLimit: { ...record.estimatedLimit },
      actualCost:
        record.actualCost === null
          ? null
          : {
              ...record.actualCost,
              values: record.actualCost.values === null ? null : { ...record.actualCost.values },
            },
      variance: record.variance.map((entry) => ({ ...entry })),
    });
  }

  return Object.freeze({
    openRecord,
    closeRecord,
    recordOf,
    listRecords,
    summary,
    explain,
  });
}
