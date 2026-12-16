import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cli = join(import.meta.dirname, '../../tools/operator-usage/cli.mjs');
const binding = {
  threadId: 'child', turnId: 'turn-a', runId: 'run', taskId: 'make', attemptId: 'first', operatorId: 'asset.create',
};

function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'operator usage '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  const map = join(dir, 'assignments.json');
  const usage = { input_tokens: 120, cached_input_tokens: 100, output_tokens: 11, reasoning_output_tokens: 2, total_tokens: 131 };
  const source = { subagent: { thread_spawn: { parent_thread_id: 'parent', agent_path: '/root/task' } } };
  const events = [
    { type: 'session_meta', payload: { id: 'child', source } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-a' } },
    { type: 'response_item', payload: { type: 'message', content: 'private-text' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-a' } },
  ];
  const contents = events.map((event, i) => JSON.stringify({ timestamp: new Date(i * 1000).toISOString(), ...event })).join('\n');
  writeFileSync(file, contents);
  writeFileSync(map, JSON.stringify([binding]));
  return { file, map, contents };
}

test('CLI discovers unassigned turns only in supplied logs, then ranks bound attempts', (t) => {
  const { file, map, contents } = fixture(t);
  const preview = run('--parent', 'parent', file);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /待归属 1 回合/);
  assert.match(preview.stdout, /threadId=child  turnId=turn-a/);
  assert.doesNotMatch(preview.stdout, /private-text|NaN|Infinity|undefined/);
  const args = ['--parent', 'parent', '--assignments', map, file];
  const ranked = run(...args);
  assert.equal(ranked.status, 0, ranked.stderr);
  assert.match(ranked.stdout, /完整实测 1\/1 次尝试，占比分母 131 token/);
  assert.match(ranked.stdout, /asset\.create\t131\t100%\t1\/1\t131\t131\t1\t120\t100\t11\t31/);
  const json = run(...args, '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.doesNotMatch(json.stdout, /private-text|rollout\.jsonl/);
  const report = JSON.parse(json.stdout);
  assert.equal(report.parentThreadId, 'parent');
  assert.equal(report.attempts[0].usage.totalTokens, 131);
  assert.deepEqual(report.unassigned, []);
  assert.equal(readFileSync(file, 'utf8'), contents);
});

test('CLI makes missing assignments and unknown totals visible', (t) => {
  const { file, map } = fixture(t);
  writeFileSync(map, JSON.stringify([{ ...binding, turnId: 'absent' }]));
  const result = run('--parent', 'parent', '--assignments', map, file);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /完整实测 0\/1 次尝试，占比分母 未知 token/);
  assert.match(result.stdout, /Missing  未知 token  TurnNotFound/);
  assert.match(result.stdout, /待归属（实测合计 131 token）/);
});

test('CLI requires an explicit scope and rejects invalid inputs without a partial report', (t) => {
  const { file, map } = fixture(t);
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--assignments/);
  writeFileSync(map, 'invalid-private-text');
  for (const args of [[file], ['--parent', 'parent'], ['--parent', 'wrong', file],
    ['--parent', 'wrong', '--parent', 'parent', file], ['--parent', 'parent', '--assignments', map, file]]) {
    const result = run('--json', ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr);
    assert.doesNotMatch(result.stderr, /private-text/);
  }
});
