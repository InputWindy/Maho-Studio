import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Utf8 } from '../../sdk/index.mjs';
import { claimAssetWork } from '../../plugins/asset-library/reuse/claims.mjs';

const task = {
  assetId: 'sample', revision: '1', brief: sha256Utf8('same'), assignmentType: 'Test', owner: 'original',
};

test('identity, owner and brief are required before writing the ledger', () => {
  assert.throws(() => claimAssetWork(':memory:', task), /ledger/);
  for (const field of Object.keys(task)) {
    assert.throws(() => claimAssetWork(join(tmpdir(), 'invalid'), { ...task, [field]: '' }), /Invalid work/);
  }
});

test('six competing processes obtain one insert and one durable owner per revision', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'claims.sqlite');
  const workers = Array.from({ length: 6 }, (_, index) => {
    const child = fork(new URL('./claim-worker.mjs', import.meta.url), [
      path, JSON.stringify({ ...task, owner: 'worker-' + index }),
    ]);
    return { child, ready: once(child, 'message'), exited: once(child, 'exit') };
  });
  try {
    for (const worker of workers) assert.equal((await worker.ready)[0], 'ready');
    const results = await Promise.all(workers.map(async ({ child, exited }) => {
      const response = once(child, 'message');
      child.send('start');
      const [record] = await response;
      assert.deepEqual(await exited, [0, null]);
      return { pid: child.pid, ...record };
    }));
    assert.equal(new Set(results.map((record) => record.pid)).size, workers.length);
    assert.equal(results.filter((record) => record.inserted).length, 1);
    assert.equal(new Set(results.map((record) => record.owner)).size, 1);
    const repeated = claimAssetWork(path, { ...task, owner: 'another' });
    assert.equal(repeated.inserted, false);
    assert.equal(repeated.owner, results[0].owner);
    assert.throws(() => claimAssetWork(path, { ...task, brief: sha256Utf8('changed') }), /Changed brief/);
    assert.deepEqual(claimAssetWork(path, task), repeated);
    assert.equal(claimAssetWork(path, { ...task, revision: '2' }).inserted, true);
    assert.equal(claimAssetWork(join(dir, 'independent.sqlite'), task).inserted, true);
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill();
  }
});
