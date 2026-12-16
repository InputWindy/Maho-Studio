import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReport } from '../../tools/operator-usage/report.mjs';

const usage = { inputTokens: 80, cachedInputTokens: 60, outputTokens: 20, reasoningTokens: 10, totalTokens: 100, calls: 2 };

function turn(turnId, changes = {}) {
  return {
    threadId: 'worker', agentPath: '/root/worker', turnId,
    startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:01Z',
    stateType: 'Completed', usage, reasonType: null, ...changes,
  };
}

function thread(...turns) {
  return { threadId: turns[0].threadId, agentPath: turns[0].agentPath, turns };
}

function bind(turnId, changes = {}) {
  return { threadId: 'worker', turnId, runId: 'run', taskId: 'task', attemptId: 'first', operatorId: 'a', ...changes };
}

test('one attempt spans parallel agents, retries count separately, aborted usage stays visible', () => {
  const other = { threadId: 'other', agentPath: '/root/other' };
  const report = buildReport([
    thread(turn('one'), turn('two', { stateType: 'Aborted' }), turn('three'), turn('four')),
    thread(turn('one', other)),
  ], [
    bind('three', { taskId: 'next', operatorId: 'b' }),
    bind('one'), bind('one', { threadId: 'other' }), bind('two', { attemptId: 'retry' }),
  ]);
  assert.deepEqual(report.operators[0], {
    operatorId: 'a', attemptCount: 2, measuredCount: 2, abortedCount: 1, totalTokens: 300,
    inputTokens: 240, cachedInputTokens: 180, outputTokens: 60, reasoningTokens: 30, calls: 6,
    uncachedPlusOutputTokens: 120, meanTokens: 150, maxTokens: 200, sharePercent: 75,
  });
  assert.equal(report.operators[1].sharePercent, 25);
  assert.equal(report.attempts.find(row => row.attemptId === 'retry').aborted, true);
  assert.deepEqual(report.unassigned, [turn('four')]);
  assert.equal(report.coverage.observed.totalTokens, 500);
  assert.equal(report.coverage.unassigned.totalTokens, 100);
  assert.equal(report.coverage.rankedTokens, 400);
  assert.equal(report.coverage.abortedAttemptCount, 1);
});

test('partial attempts retain evidence but do not affect rankings, even with known turns', () => {
  const { operators, attempts, coverage } = buildReport([thread(
    turn('done'), turn('unknown', { usage: null, reasonType: 'NoMeasurement' }),
    turn('active', { stateType: 'Open', endedAt: null }),
    turn('done2', { usage: { ...usage, cachedInputTokens: null, reasoningTokens: null } }),
  )], [
    bind('done'), bind('missing'), bind('unknown', { attemptId: 'retry' }),
    bind('active', { runId: 'next' }), bind('done2', { operatorId: 'b', taskId: 'next' }),
  ]);
  assert.equal(operators[0].operatorId, 'b');
  assert.equal(operators[0].sharePercent, 100);
  assert.equal(operators[0].uncachedPlusOutputTokens, null);
  assert.equal(operators[0].reasoningTokens, null);
  assert.equal(operators[1].attemptCount, 3);
  assert.equal(operators[1].measuredCount, 0);
  for (const field of ['totalTokens', 'calls', 'sharePercent', 'meanTokens', 'maxTokens']) {
    assert.equal(operators[1][field], null);
  }
  assert.equal(attempts[0].turns[1].reasonType, 'TurnNotFound');
  assert.equal(attempts[0].usage, null);
  assert.deepEqual(coverage.assigned, {
    turnCount: 5, measuredCount: 2, missingCount: 1, openCount: 1, abortedCount: 0, totalTokens: 200,
  });
  assert.equal(coverage.observed.turnCount, 4);
  assert.equal(coverage.rankedTokens, 100);
});

test('ties are stable, observed zero differs from unknown, no share on an empty denominator', () => {
  const zero = { ...usage, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
  const { operators } = buildReport([thread(turn('a', { usage: zero }), turn('b', { usage: zero }))],
    [bind('c', { operatorId: 'c', taskId: 'c' }), bind('b', { operatorId: 'b', taskId: 'b' }), bind('a')]);
  assert.deepEqual(operators.map(row => [row.operatorId, row.totalTokens, row.sharePercent]),
    [['a', 0, null], ['b', 0, null], ['c', null, null]]);
  assert.equal(buildReport([], []).coverage.rankedTokens, null);
});

test('reject duplicate or ambiguous attribution, inconsistent identities and additional fields', () => {
  const sample = thread(turn('a'));
  assert.throws(() => buildReport([sample, sample], []), /duplicate thread/);
  assert.throws(() => buildReport([thread(turn('a'), turn('a'))], []), /duplicate turn/);
  assert.throws(() => buildReport([{ ...sample, threadId: 'wrong' }], []), /identity/);
  assert.throws(() => buildReport([], [bind('a'), bind('a')]), /duplicate assignment/);
  assert.throws(() => buildReport([], [bind('a'), bind('b', { operatorId: 'b' })]), /conflicting/);
  assert.throws(() => buildReport([], [bind('a', { runId: '' })]), /assignment id/);
  assert.throws(() => buildReport([], [bind('a', { extra: 'value' })]), /assignment fields/);
  assert.throws(() => buildReport([thread(turn('a', { message: 'private' }))], []), /turn fields/);
});

test('check counter relationships and safe integer limits, including unassigned turns', () => {
  for (const changes of [{ totalTokens: 110 }, { cachedInputTokens: 90 }, { reasoningTokens: 21 },
    { calls: -1 }, { calls: 0.3 }, { calls: null }, { inputTokens: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => buildReport([thread(turn('a', { usage: { ...usage, ...changes } }))], []));
  }
  const huge = { ...usage, calls: Number.MAX_SAFE_INTEGER };
  assert.throws(() => buildReport([thread(turn('a', { usage: huge }), turn('b'))], []), /overflow/);
});
