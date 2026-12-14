// C10 - the cost ledger on its own.
//
// The rule under test is that a cost which was not measured is recorded as
// Unknown with a reason, never as zero, and that a measured cost is compared with
// the declared ceiling it was allowed to use.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCostLedger } from '../../../host/resources/cost_ledger.mjs';
import { makeProvider, providerIdOf } from './fixtures.mjs';

function openEntry(overrides = {}) {
  const provider = makeProvider('alpha');
  return {
    dispatchId: 'dispatch.ledger',
    runId: 'run.ledger',
    taskId: 'task.ledger',
    attemptId: 'attempt.ledger',
    provider,
    estimatedLimit: { budgetUnits: 10, wallMs: 60000 },
    selectionExplanation: {
      policyType: 'DeterministicFirst',
      chosenProviderId: providerIdOf(provider),
      ruleNames: ['PreferDeterministic', 'CanonicalProviderKeyTieBreak'],
      ranking: [{ rank: 1, providerId: providerIdOf(provider) }],
      excluded: [],
    },
    ...overrides,
  };
}

test('a measured record keeps the declared ceiling, the measured cost and the variance', () => {
  const ledger = createCostLedger();
  const opened = ledger.openRecord(openEntry());
  assert.equal(opened.statusType, 'Ok');
  assert.equal(opened.value.stateType, 'Open');
  assert.equal(opened.value.actualCost, null);
  assert.equal(opened.value.estimatedLimit.budgetUnits, 10);
  assert.equal(opened.value.selectionExplanation.policyType, 'DeterministicFirst');

  const closed = ledger.closeRecord(opened.value.recordId, {
    costStatusType: 'Measured',
    values: { budgetUnits: 7, wallMs: 12000 },
    measuredAt: new Date().toISOString(),
    sourceType: 'FixtureMeasurement',
  });
  assert.equal(closed.statusType, 'Ok');
  assert.equal(closed.value.stateType, 'Closed');
  assert.equal(closed.value.actualCost.costStatusType, 'Measured');
  assert.deepEqual(closed.value.actualCost.values, { budgetUnits: 7, wallMs: 12000 });
  assert.deepEqual(
    closed.value.variance.map((entry) => [entry.dimension, entry.estimated, entry.actual, entry.delta]),
    [
      ['budgetUnits', 10, 7, -3],
      ['wallMs', 60000, 12000, -48000],
    ],
  );

  const summary = ledger.summary();
  assert.equal(summary.measuredCount, 1);
  assert.equal(summary.unknownCount, 0);
  assert.equal(summary.measuredTotals.budgetUnits, 7);
  assert.equal(summary.estimatedLimitTotals.budgetUnits, 10);
  assert.equal(summary.varianceByDimension.length, 2);

  const explained = ledger.explain(opened.value.recordId);
  assert.equal(explained.provider.offerId, 'offer.alpha');
  assert.equal(explained.selectionExplanation.chosenProviderId, providerIdOf(makeProvider('alpha')));
  assert.equal(explained.actualCost.costStatusType, 'Measured');
});

test('an unknown cost carries a reason and never carries numbers', () => {
  const ledger = createCostLedger();
  const opened = ledger.openRecord(openEntry());
  const refused = ledger.closeRecord(opened.value.recordId, {
    costStatusType: 'Unknown',
    reasonType: 'SamplerUnavailable',
    values: { budgetUnits: 0 },
  });
  assert.equal(refused.statusType, 'Rejected');
  assert.equal(refused.diagnostics[0].code, 'cost.unknown-with-values');
  assert.equal(ledger.recordOf(opened.value.recordId).stateType, 'Open');

  const missingReason = ledger.closeRecord(opened.value.recordId, { costStatusType: 'Unknown' });
  assert.equal(missingReason.statusType, 'Rejected');
  assert.equal(missingReason.diagnostics[0].code, 'cost.actual-invalid');

  const closed = ledger.closeRecord(opened.value.recordId, {
    costStatusType: 'Unknown',
    reasonType: 'SamplerUnavailable',
  });
  assert.equal(closed.statusType, 'Ok');
  assert.equal(closed.value.actualCost.costStatusType, 'Unknown');
  assert.equal(closed.value.actualCost.reasonType, 'SamplerUnavailable');
  assert.equal(closed.value.actualCost.values, null);
  assert.deepEqual(closed.value.variance, []);

  const summary = ledger.summary();
  assert.equal(summary.unknownCount, 1);
  assert.equal(summary.measuredCount, 0);
  assert.equal(summary.measuredTotals.budgetUnits, undefined);
  assert.deepEqual(summary.unknownByReason, { SamplerUnavailable: 1 });
});

test('a record is written once and a malformed ceiling is refused', () => {
  const ledger = createCostLedger();
  const opened = ledger.openRecord(openEntry());
  const first = ledger.closeRecord(opened.value.recordId, {
    costStatusType: 'Measured',
    values: { budgetUnits: 1 },
    measuredAt: new Date().toISOString(),
  });
  assert.equal(first.statusType, 'Ok');
  const second = ledger.closeRecord(opened.value.recordId, {
    costStatusType: 'Measured',
    values: { budgetUnits: 2 },
    measuredAt: new Date().toISOString(),
  });
  assert.equal(second.statusType, 'Rejected');
  assert.equal(second.diagnostics[0].code, 'cost.record-closed');

  const badLimit = ledger.openRecord(openEntry({ estimatedLimit: { mysteryUnits: 4 } }));
  assert.equal(badLimit.statusType, 'Rejected');
  assert.equal(badLimit.diagnostics[0].code, 'cost.limit-invalid');

  const badExplanation = ledger.openRecord(
    openEntry({ selectionExplanation: { policyType: 'DeterministicFirst', chosenProviderId: '', ruleNames: [] } }),
  );
  assert.equal(badExplanation.statusType, 'Rejected');
  assert.equal(badExplanation.diagnostics[0].code, 'cost.explanation-invalid');

  const unknownRecord = ledger.closeRecord('cost.999', {
    costStatusType: 'Unknown',
    reasonType: 'NoRecord',
  });
  assert.equal(unknownRecord.statusType, 'Rejected');
  assert.equal(unknownRecord.diagnostics[0].code, 'cost.record-unknown');
});

test('records can be filtered by dispatch and by task', () => {
  const ledger = createCostLedger();
  const first = ledger.openRecord(openEntry({ dispatchId: 'dispatch.a', taskId: 'task.a' }));
  const second = ledger.openRecord(openEntry({ dispatchId: 'dispatch.b', taskId: 'task.b' }));
  assert.equal(ledger.listRecords({ taskId: 'task.a' }).length, 1);
  assert.equal(ledger.listRecords({ taskId: 'task.a' })[0].recordId, first.value.recordId);
  assert.equal(ledger.listRecords({ dispatchId: 'dispatch.b' })[0].recordId, second.value.recordId);
  assert.equal(ledger.listRecords({ stateType: 'Open' }).length, 2);
  assert.equal(ledger.listRecords({ stateType: 'Closed' }).length, 0);
  assert.equal(ledger.summary().openCount, 2);
  assert.equal(ledger.summary().recordCount, 2);
});
