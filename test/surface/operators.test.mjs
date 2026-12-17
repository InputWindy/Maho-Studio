import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';

for (const script of ['graph', 'layers', 'recipes', 'charts', 'family', 'rosette']) {
  test(`Blender verifies native surface ${script} operators`, () => {
    const tool = detectBlenderBinary();
    assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
    const result = spawnSync(tool.binaryPath, [
      ...requiredArgumentPrefix(), '--python', join(import.meta.dirname, `${script}.py`),
    ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log);
    assert.ok(log.includes(`SURFACE_${script.toUpperCase()}_OK`), log);
  });
}
