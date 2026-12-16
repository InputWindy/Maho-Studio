import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';

test('Blender reproduces directional waves, protected offsets and local triangle backtracking', () => {
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
  const result = spawnSync(tool.binaryPath, [
    ...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'fields.py'),
  ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.ifError(result.error);
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  assert.match(log, /SCULPT FIELD CHECKS PASSED/, log);
});
