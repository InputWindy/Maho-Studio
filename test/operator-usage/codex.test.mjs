import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readCodexThread } from '../../tools/operator-usage/codex.mjs';

function header(extra = {}) {
  return { type: 'session_meta', payload: {
    id: 'worker', session_id: 'ancestor',
    source: { subagent: { thread_spawn: { parent_thread_id: 'director', agent_path: '/root/worker' } } },
    ...extra,
  } };
}

function event(type, turnId) {
  return { type: 'event_msg', timestamp: '2026-01-02T03:04:05.100Z', payload: { type, turn_id: turnId } };
}

function usage(input, output, cached, reasoning) {
  return {
    input_tokens: input, output_tokens: output, total_tokens: input + output,
    cached_input_tokens: cached, reasoning_output_tokens: reasoning,
  };
}

function counter(total, last = total) {
  return { type: 'event_msg', payload: {
    type: 'token_count', info: { total_token_usage: total, last_token_usage: last },
  } };
}

function round(id, ...events) {
  return [event('task_started', id), ...events, event('task_complete', id)];
}

async function read(t, rows) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-rollout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'child.jsonl');
  await writeFile(path, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  return readCodexThread(path, 'director');
}

test('reads only the child stream, deduplicates cumulative snapshots and carries the baseline across turns', async t => {
  const first = counter(usage(100, 10, 60, 2));
  const second = counter(usage(170, 20, 70, 6), usage(70, 10, 10, 4));
  const fork = [header({ id: 'director' }), ...round('parent', counter(usage(900, 70)))];
  const result = await read(t, [
    header({ subagent_history_start_ordinal: fork.length + 1 }), ...fork,
    event('thread_settings_applied'), ...round('a', first, first, second, second),
    { type: 'response_item', payload: { text: 'confidential' } },
    event('task_started', 'b'), second, counter(usage(200, 24, 90, 7), usage(30, 4, 20, 1)),
    event('turn_aborted', 'b'),
  ]);
  assert.equal(result.threadId, 'worker');
  assert.equal(result.agentPath, '/root/worker');
  assert.deepEqual(result.turns.map(r => [r.turnId, r.stateType, r.reasonType, r.usage]), [
    ['a', 'Completed', null, {
      inputTokens: 170, outputTokens: 20, cachedInputTokens: 70, reasoningTokens: 6, totalTokens: 190, calls: 2,
    }],
    ['b', 'Aborted', null, {
      inputTokens: 30, outputTokens: 4, cachedInputTokens: 20, reasoningTokens: 1, totalTokens: 34, calls: 1,
    }],
  ]);
  assert.equal(JSON.stringify(result).includes('confidential'), false);
});

test('absent breakdown, absent measurements and open turns are distinct', async t => {
  const snap = counter(usage(10, 5));
  const { turns } = await read(t, [
    header(), ...round('a', snap), ...round('b', snap),
    event('task_started', 'c'), counter(usage(17, 8), usage(7, 3)),
  ]);
  assert.deepEqual(turns[0].usage, {
    inputTokens: 10, outputTokens: 5, cachedInputTokens: null, reasoningTokens: null, totalTokens: 15, calls: 1,
  });
  assert.equal(turns[1].usage, null);
  assert.equal(turns[1].reasonType, 'MissingUsage');
  assert.equal(turns[2].usage, null);
  assert.equal(turns[2].reasonType, 'OpenTurn');
  assert.equal(turns[2].endedAt, null);
});

test('counter rollback, skipped calls and corrupt snapshots cannot inflate the next turn', async t => {
  const { turns } = await read(t, [
    header(), ...round('a', counter(usage(100, 20))),
    ...round('b', counter(usage(10, 1))),
    ...round('c', counter(usage(30, 6), usage(10, 3))),
    ...round('d', counter(usage(40, 7), usage(10, 1)), counter(null)),
    ...round('e', counter(usage(60, 9), usage(10, 1))),
    ...round('f', counter(usage(70, 10), usage(10, 1))),
  ]);
  assert.deepEqual(turns.map(turn => turn.usage?.totalTokens ?? null), [120, null, null, null, null, 11]);
  assert.deepEqual(turns.map(turn => turn.reasonType),
    [null, 'CounterMismatch', 'CounterMismatch', 'MissingCounter', 'MissingCounter', null]);
});

test('rejects impossible totals, unsafe counters and invalid subset deltas', async t => {
  const invalid = [
    { ...usage(20, 5), total_tokens: 24 }, usage(-1, 5), usage(1.2, 2), usage(2 ** 53, 3),
    usage(10, 3, 11), usage(10, 2, 1, 3),
  ];
  for (const values of invalid) {
    const { turns } = await read(t, [header(), ...round('a', counter(values))]);
    assert.equal(turns[0].usage, null);
  }
  const { turns } = await read(t, [
    header(), ...round('a', counter(usage(100, 10, 20, 6)), counter(usage(105, 20, 30, 7), usage(5, 10))),
  ]);
  assert.equal(turns[0].reasonType, 'CounterMismatch');
});

test('rejects ambiguous provenance and boundaries without quoting private rollout data', async t => {
  for (const rows of [
    [], [header({ source: 'vscode' })], [header({ id: 'director' })], [header({ id: null })],
    [header({ parent_thread_id: 'other' })], [header({ agent_path: '/root/other' })],
    [header({ subagent_history_start_ordinal: 2 })], [header(), header()],
    [header(), ...round('a'), ...round('a')], [header(), event('task_started', 'a'), event('turn_aborted', 'b')],
    [header(), event('task_started', 'a'), event('task_started', 'b')], [header(), counter(usage(10, 2))],
  ]) {
    await assert.rejects(read(t, rows));
  }
  await assert.rejects(read(t, [header(), '{private-data']), { message: 'Invalid rollout JSON at line 2' });
});
