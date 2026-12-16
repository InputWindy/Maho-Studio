import { open } from 'node:fs/promises';
import { isValidId } from '../../src/core/validators.mjs';

const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'reasoningTokens'];
const zero = Object.fromEntries(fields.map(field => [field, 0]));
const count = value => Number.isSafeInteger(value) && value >= 0;

function identify(row, parentThreadId) {
  const meta = row?.payload;
  const spawn = meta?.source?.subagent?.thread_spawn;
  const agentPath = spawn?.agent_path;
  const threadId = meta?.id;
  // session_id may identify the common ancestor of multiple child threads.
  if (row?.type !== 'session_meta' || !isValidId(threadId) || !isValidId(parentThreadId)
      || threadId === parentThreadId || spawn?.parent_thread_id !== parentThreadId
      || (meta.parent_thread_id !== undefined && meta.parent_thread_id !== parentThreadId)
      || typeof agentPath !== 'string' || !agentPath.startsWith('/root/')
      || !agentPath.slice(6).split('/').every(isValidId)
      || (meta.agent_path !== undefined && meta.agent_path !== agentPath)) {
    throw new Error('Expected a direct child of the specified parent thread');
  }
  const start = meta.subagent_history_start_ordinal ?? 0;
  if (!count(start)) throw new Error('Invalid child history boundary');
  return { threadId, agentPath, start };
}

function validUsage(u) {
  return count(u.inputTokens) && count(u.outputTokens) && count(u.totalTokens)
    && u.inputTokens + u.outputTokens === u.totalTokens
    && (u.cachedInputTokens === null || (count(u.cachedInputTokens) && u.cachedInputTokens <= u.inputTokens))
    && (u.reasoningTokens === null || (count(u.reasoningTokens) && u.reasoningTokens <= u.outputTokens));
}

function snapshot(raw) {
  const u = {
    inputTokens: raw?.input_tokens,
    outputTokens: raw?.output_tokens,
    totalTokens: raw?.total_tokens,
    cachedInputTokens: raw?.cached_input_tokens ?? null,
    reasoningTokens: raw?.reasoning_output_tokens ?? null,
  };
  return validUsage(u) ? u : null;
}

// Each positive cumulative increment must match one request. A repeated
// snapshot may carry the previous request's nonzero last_token_usage.
function measure(turn, before, after, rawLast) {
  if (!before || !after) {
    turn.reasonType ??= 'MissingCounter';
    return;
  }
  if (fields.every(field => after[field] === before[field])) return;
  const last = snapshot(rawLast);
  const delta = {};
  for (const field of fields) {
    delta[field] = before[field] === null || after[field] === null ? null : after[field] - before[field];
  }
  if (!last || !validUsage(delta) || delta.totalTokens === 0
      || fields.some(field => delta[field] !== null && last[field] !== null && last[field] !== delta[field])) {
    turn.reasonType ??= 'CounterMismatch';
    return;
  }
  for (const field of fields) {
    turn.usage[field] = turn.usage[field] === null || delta[field] === null ? null : turn.usage[field] + delta[field];
  }
  turn.usage.calls++;
}

function parse(line, ordinal) {
  try {
    return JSON.parse(line);
  } catch {
    // Never pass through an exception that quotes private source data.
    throw new Error(`Invalid rollout JSON at line ${ordinal + 1}`);
  }
}

export async function readCodexThread(path, parentThreadId) {
  const file = await open(path, 'r');
  const turns = [];
  const seen = new Set();
  let identity;
  let ordinal = -1;
  let previous = zero;
  let turn;
  try {
    for await (const line of file.readLines()) {
      ordinal++;
      if (ordinal === 0) {
        identity = identify(parse(line, ordinal), parentThreadId);
        continue;
      }
      if (ordinal < identity.start) continue;
      const { type, payload, timestamp } = parse(line, ordinal);
      if (type === 'session_meta') throw new Error('Unexpected additional session metadata');
      if (type !== 'event_msg') continue;
      const event = payload.type;
      if (event === 'token_count') {
        const current = snapshot(payload.info?.total_token_usage);
        if (!turn) {
          if (previous && current && fields.every(field => previous[field] === current[field])) continue;
          throw new Error('Unscoped token count outside a child turn');
        }
        measure(turn, previous, current, payload.info?.last_token_usage);
        // A valid cumulative snapshot restores the baseline even when the
        // increment reaching it cannot be assigned to a single request.
        previous = current;
        continue;
      }
      if (!['task_started', 'task_complete', 'turn_aborted'].includes(event)) continue;
      const turnId = payload.turn_id;
      if (!isValidId(turnId) || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) {
        throw new Error('Invalid turn boundary');
      }
      if (event === 'task_started') {
        if (turn || seen.has(turnId)) throw new Error('Overlapping or duplicate turn');
        seen.add(turnId);
        turn = {
          threadId: identity.threadId, agentPath: identity.agentPath, turnId,
          startedAt: timestamp, endedAt: null, stateType: 'Open',
          usage: { ...zero, calls: 0 }, reasonType: null,
        };
        turns.push(turn);
      } else {
        if (turn?.turnId !== turnId) throw new Error('Mismatched turn boundary');
        turn.endedAt = timestamp;
        turn.stateType = event === 'task_complete' ? 'Completed' : 'Aborted';
        if (!turn.usage.calls) turn.reasonType ??= 'MissingUsage';
        if (turn.reasonType) turn.usage = null;
        turn = null;
      }
    }
  } finally {
    await file.close();
  }
  if (!identity || ordinal < identity.start) throw new Error('Truncated child thread history');
  if (turn) {
    turn.usage = null;
    turn.reasonType = 'OpenTurn';
  }
  return { threadId: identity.threadId, agentPath: identity.agentPath, turns };
}
