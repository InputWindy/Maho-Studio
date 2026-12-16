import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix, sha256File } from '../../plugins/blender/session/index.mjs';

test('Blender verifies atomic placement and independently inspects reopened shells', async (t) => {
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
  const dir = mkdtempSync(join(tmpdir(), 'studio-assembly-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'inspection.blend');
  const script = ['--python', join(import.meta.dirname, 'inspection.py')];
  function check(args, marker) {
    const result = spawnSync(tool.binaryPath, [...requiredArgumentPrefix(), ...args],
      { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log);
    assert.match(log, marker, log);
  }
  check([...script, '--', file], /ASSEMBLY CHECKS PASSED/);
  const digest = await sha256File(file);
  check([file, ...script], /ASSEMBLY REOPEN PASSED/);
  assert.equal(await sha256File(file), digest);
});
