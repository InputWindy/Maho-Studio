import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';

const root = resolve(import.meta.dirname, '../..');
const docs = join(root, 'docs/implementation');
const files = readdirSync(join(docs, 'model-examples')).filter(name => name.endsWith('.md')).sort();

test('MODEL_QUICK links every modeling example exactly once', () => {
  const quick = readFileSync(join(docs, 'MODEL_QUICK.md'), 'utf8');
  const links = [...quick.matchAll(/\]\(model-examples\/([^)]+)\)/g)].map(match => match[1]);
  assert.ok(files.length >= 5, 'Expected at least five modeling examples');
  assert.deepEqual(links.sort(), files);
});

for (const file of files) {
  test(`Blender runs ${file} independently from the checkout root`, () => {
    const source = readFileSync(join(docs, 'model-examples', file), 'utf8');
    const blocks = [...source.matchAll(/^```python\n([\s\S]*?)^```$/gm)];
    assert.equal(blocks.length, 1, 'Expected one standalone Python block');
    const code = blocks[0][1];
    assert.match(code, /^(?:assert\b|np\.testing\.assert_\w+\()/m, 'Expected an example assertion');
    const tool = detectBlenderBinary();
    assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
    const result = spawnSync(tool.binaryPath, [...requiredArgumentPrefix(), '--python-expr', `
import bpy, sys
sys.dont_write_bytecode = True
if not __debug__ or bpy.app.version != (4, 5, 13):
    raise RuntimeError("Expected Blender 4.5.13 with assertions enabled")
exec(compile(sys.stdin.buffer.read(), sys.argv[-1], "exec"), {})
print("EXAMPLE PASSED")
`, '--', file], { cwd: root, input: code, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log);
    assert.match(log, /^EXAMPLE PASSED$/m, log);
  });
}
