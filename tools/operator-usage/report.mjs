import { isValidId } from '../../src/core/validators.mjs';

const bindingFields = ['threadId', 'turnId', 'runId', 'taskId', 'attemptId', 'operatorId'];
const turnFields = ['threadId', 'turnId', 'agentPath', 'startedAt', 'endedAt', 'stateType', 'usage', 'reasonType'];
const counters = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens', 'calls'];

function requireFields(row, fields, label) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== fields.length
      || !fields.every(field => Object.hasOwn(row, field))) {
    throw new TypeError(`invalid ${label} fields`);
  }
}

function add(a, b) {
  const result = a + b;
  if (!Number.isSafeInteger(result)) throw new RangeError('usage counter overflow');
  return result;
}

function validateUsage(usage) {
  requireFields(usage, counters, 'usage');
  for (const field of counters) {
    const n = usage[field];
    if (n === null && (field === 'cachedInputTokens' || field === 'reasoningTokens')) continue;
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`invalid ${field}`);
  }
  if (add(usage.inputTokens, usage.outputTokens) !== usage.totalTokens
      || usage.cachedInputTokens > usage.inputTokens || usage.reasoningTokens > usage.outputTokens) {
    throw new RangeError('inconsistent usage counters');
  }
}

function indexTurns(threads) {
  const seen = new Set();
  const turns = new Map();
  for (const thread of threads) {
    requireFields(thread, ['threadId', 'agentPath', 'turns'], 'thread');
    const { threadId, agentPath } = thread;
    if (!isValidId(threadId) || typeof agentPath !== 'string' || !agentPath.trim() || !Array.isArray(thread.turns)) {
      throw new TypeError('invalid thread');
    }
    if (seen.has(threadId)) throw new Error('duplicate thread');
    seen.add(threadId);
    for (const turn of thread.turns) {
      requireFields(turn, turnFields, 'turn');
      const { turnId, startedAt, endedAt, stateType, reasonType, usage } = turn;
      if (turn.threadId !== threadId || turn.agentPath !== agentPath || !isValidId(turnId)) {
        throw new TypeError('invalid turn identity');
      }
      if (!['Completed', 'Aborted', 'Open'].includes(stateType)
          || typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))
          || (stateType === 'Open' ? endedAt !== null
            : typeof endedAt !== 'string' || !(Date.parse(endedAt) >= Date.parse(startedAt)))
          || (reasonType !== null && (typeof reasonType !== 'string' || !reasonType.trim()))) {
        throw new TypeError('invalid turn boundary or reason');
      }
      if (usage !== null) validateUsage(usage);
      const key = JSON.stringify([threadId, turnId]);
      if (turns.has(key)) throw new Error('duplicate turn');
      turns.set(key, turn);
    }
  }
  return turns;
}

function isMeasured(turn) {
  return turn.stateType !== 'Open' && turn.usage !== null;
}

// Unknown subsets remain unknown even when some calls supplied a breakdown.
function sumUsage(rows) {
  return Object.fromEntries(counters.map(field => {
    let total = null;
    for (const { usage } of rows) {
      if (usage[field] === null) return [field, null];
      total = add(total ?? 0, usage[field]);
    }
    return [field, total];
  }));
}

function coverageOf(turns) {
  const measured = turns.filter(isMeasured);
  return {
    turnCount: turns.length,
    measuredCount: measured.length,
    missingCount: turns.filter(turn => turn.stateType === 'Missing').length,
    openCount: turns.filter(turn => turn.stateType === 'Open').length,
    abortedCount: turns.filter(turn => turn.stateType === 'Aborted').length,
    totalTokens: sumUsage(measured).totalTokens,
  };
}

function summarize(operatorId, attempts, rankedTokens) {
  const measured = attempts.filter(attempt => attempt.usage !== null);
  const usage = sumUsage(measured);
  const { totalTokens, cachedInputTokens } = usage;
  return {
    operatorId,
    attemptCount: attempts.length,
    measuredCount: measured.length,
    abortedCount: attempts.filter(attempt => attempt.aborted).length,
    ...usage,
    uncachedPlusOutputTokens: cachedInputTokens === null ? null : totalTokens - cachedInputTokens,
    sharePercent: rankedTokens && totalTokens !== null ? (totalTokens / rankedTokens) * 100 : null,
    meanTokens: measured.length ? totalTokens / measured.length : null,
    maxTokens: measured.reduce((max, attempt) => Math.max(max ?? 0, attempt.usage.totalTokens), null),
  };
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildReport(threads, assignments) {
  if (!Array.isArray(threads) || !Array.isArray(assignments)) throw new TypeError('expected two arrays');
  const turns = indexTurns(threads);
  const bound = new Set();
  const groups = new Map();
  for (const assignment of assignments) {
    requireFields(assignment, bindingFields, 'assignment');
    if (!bindingFields.every(field => isValidId(assignment[field]))) throw new TypeError('invalid assignment id');
    const { threadId, turnId, runId, taskId, attemptId, operatorId } = assignment;
    const key = JSON.stringify([threadId, turnId]);
    if (bound.has(key)) throw new Error('duplicate assignment for a turn');
    bound.add(key);
    const id = JSON.stringify([runId, taskId, attemptId]);
    if (!groups.has(id)) groups.set(id, { runId, taskId, attemptId, operatorId, turns: [] });
    const attempt = groups.get(id);
    if (attempt.operatorId !== operatorId) throw new Error('conflicting operators for an attempt');
    attempt.turns.push(turns.get(key) ?? {
      threadId, turnId, agentPath: null, startedAt: null, endedAt: null,
      stateType: 'Missing', usage: null, reasonType: 'TurnNotFound',
    });
  }

  const attempts = [...groups.values()];
  for (const attempt of attempts) {
    attempt.aborted = attempt.turns.some(turn => turn.stateType === 'Aborted');
    attempt.usage = attempt.turns.every(isMeasured) ? sumUsage(attempt.turns) : null;
  }
  const unassigned = [...turns].filter(([key]) => !bound.has(key)).map(([, turn]) => turn);
  const measured = attempts.filter(attempt => attempt.usage !== null);
  const rankedTokens = sumUsage(measured).totalTokens;
  const coverage = {
    threadCount: threads.length,
    attemptCount: attempts.length,
    measuredAttemptCount: measured.length,
    abortedAttemptCount: attempts.filter(attempt => attempt.aborted).length,
    rankedTokens,
    assigned: coverageOf(attempts.flatMap(attempt => attempt.turns)),
    unassigned: coverageOf(unassigned),
    observed: coverageOf([...turns.values()]),
  };
  const operators = [...Map.groupBy(attempts, attempt => attempt.operatorId)]
    .map(([id, rows]) => summarize(id, rows, rankedTokens))
    .sort((a, b) => compare(b.totalTokens ?? -1, a.totalTokens ?? -1) || compare(a.operatorId, b.operatorId));
  return { operators, attempts, unassigned, coverage };
}
