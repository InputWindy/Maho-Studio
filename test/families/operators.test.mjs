import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';

const plugins = resolve(import.meta.dirname, '../../plugins/blender');
const run = `
import bpy, runpy, sys
sys.dont_write_bytecode = True
if not __debug__ or bpy.app.version != (4, 5, 13):
    raise RuntimeError("Expected Blender 4.5.13 with assertions enabled")
sys.path.insert(0, sys.argv[-2])
runpy.run_path(sys.argv[-1], run_name="__main__")
print("FAMILY CHECKS PASSED")
`;

for (const name of [
  'contract', 'flowers', 'instruments', 'tracery', 'dial', 'ridges', 'space', 'coverage',
  'flowers_v2', 'instruments_v2', 'tracery_v2', 'ridges_v2',
]) {
  test(`Blender checks L4 ${name}`, () => {
    const tool = detectBlenderBinary();
    assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
    const result = spawnSync(tool.binaryPath, [
      ...requiredArgumentPrefix(), '--python-expr', run, '--', plugins, join(import.meta.dirname, `${name}.py`),
    ], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log);
    assert.match(log, /^FAMILY CHECKS PASSED$/m, log);
  });
}
