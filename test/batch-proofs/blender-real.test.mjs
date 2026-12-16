import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix, sha256File } from '../../plugins/blender/session/index.mjs';

const cli = join(import.meta.dirname, '../../plugins/blender/proofs/cli.mjs');
const flags = ['--out', 'proofs', '--plan', 'input.json'];
const first = { id: '01', project: 'scene.blend', cameras: ['Camera', '近景'] };
const second = { ...first, id: '02', cameras: ['近景'] };

test('fixed CLI blocks extra flags and duplicate options', () => {
  for (const extra of [['--out', 'other'], ['--python', 'anything']]) {
    const run = spawnSync(process.execPath, [cli, ...flags, ...extra], { windowsHide: true });
    assert.equal(run.status, 2);
    assert.equal(JSON.parse(run.stdout).code, 'Usage');
  }
});

test('native proofs isolate bad cameras, preserve originals and validate cached frames', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'studio 复拍 '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function run(bin, args, code = 0) {
    const result = spawnSync(bin, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 180000 });
    assert.equal(result.status, code, result.error?.message ?? result.stdout + result.stderr);
    return result.stdout;
  }
  function batch(jobs, code = 0, samples = 1) {
    writeFileSync(join(cwd, 'input.json'), JSON.stringify({ jobs, width: 128, height: 72, samples }));
    return JSON.parse(run(process.execPath, [cli, ...flags], code));
  }
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found');
  run(tool.binaryPath, [...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'fixture.py'), '--', cwd]);
  const scene = join(cwd, 'scene.blend');
  const original = await sha256File(scene);
  const path = (...parts) => join(cwd, 'proofs', ...parts);
  const read = (...parts) => JSON.parse(readFileSync(path(...parts)));
  const failed = batch([{ ...first, id: 'bad', cameras: ['Light'] }, first], 1);
  assert.equal(failed.rendered, 1);
  assert.equal(failed.failed, 1);
  assert.equal(failed.failures[0].code, 'NativeFailed');
  assert.match(read('bad', 'result.json').error.message, /missing camera/);
  const result = read('01', 'result.json');
  assert.equal(result.input.sourceSha256, original);
  assert.equal(result.sourceAfterSha256, original);
  assert.equal(result.process.exitCode, 0);
  assert.ok(result.durationMs > 0);
  const report = read('01', 'frames.json');
  assert.equal(report.compositor, true);
  assert.equal(report.engine, 'CYCLES');
  assert.ok(['OPTIX', 'CPU'].includes(report.device));
  assert.deepEqual(report.frames.map(f => f.camera), first.cameras);
  assert.notEqual(report.frames[0].sha256, report.frames[1].sha256);
  assert.equal(report.frames[1].sha256, await sha256File(path('01', '02.png')));
  assert.deepEqual(batch([second, first]), { rendered: 1, reused: 1, failed: 0, failures: [], evidence: 'proofs' });
  assert.deepEqual(read('01', 'result.json'), result);
  assert.equal(existsSync(join(cwd, 'forbidden')), false);
  assert.equal(await sha256File(scene), original);
  assert.equal(batch([first], 1, 2).failures[0].code, 'Conflict');
  assert.equal(batch([{ ...first, cameras: first.cameras.toReversed() }], 1).failures[0].code, 'Conflict');
  const image = path('01', '01.png');
  writeFileSync(image, 'damaged');
  const conflict = batch([first, second], 1);
  assert.equal(conflict.reused, 1);
  assert.equal(conflict.failures[0].code, 'InvalidFrame');
  assert.equal(readFileSync(image, 'utf8'), 'damaged');
  appendFileSync(scene, 'changed');
  assert.equal(batch([second], 1).failures[0].code, 'Conflict');
});
