import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';

import { readPngSummary } from '../../plugins/blender/render/index.mjs';
import { detectBlenderBinary, PYTHON_EXIT_CODE, requiredArgumentPrefix, sha256File } from '../../plugins/blender/session/index.mjs';

const root = mkdtempSync(join(tmpdir(), 'studio 材质 '));
const cli = join(import.meta.dirname, '../../plugins/blender/revision/cli.mjs');
const cube = join(root, 'cube.blend');
const sphere = join(root, 'sphere.blend');
const groups = ['外层', '涂层'];
const roughness = { groups, node: 'Stone', input: 'Roughness', before: 0.5, after: 0.25 };
const tone = { groups, node: 'Tones', stop: 1, before: [1, 1, 1, 1], after: [0.5, 0.25, 1, 1] };
const originals = new Map();

function run(executable, args, status = 0, env = process.env) {
  const result = spawnSync(executable, args, { cwd: root, env, encoding: 'utf8', timeout: 180000, windowsHide: true });
  assert.equal(result.status, status, result.error?.message ?? result.stderr + result.stdout);
  return result.stdout;
}

function sample(...args) {
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found', 'Native Blender required for material revision');
  run(tool.binaryPath, [...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'samples.py'), '--', ...args]);
}

before(async () => {
  sample('build', root);
  for (const file of [cube, sphere]) originals.set(file, await sha256File(file));
});

after(async () => {
  try {
    for (const [file, digest] of originals) assert.equal(await sha256File(file), digest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function revise(project, label, plan, failure) {
  const path = join(root, label + '.json');
  const out = join(root, label);
  writeFileSync(path, JSON.stringify({ sourceSha256: originals.get(project), ...plan }), { flag: 'wx' });
  const result = JSON.parse(run(process.execPath, [cli, '--project', project, '--plan', path, '--out', out], failure ? 1 : 0));
  if (failure) {
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, failure, result.message);
    assert.equal(existsSync(join(out, 'candidate.blend')), false);
    assert.equal(existsSync(join(out, 'frame-01.png')), false);
  } else {
    assert.equal(result.statusType, 'Verified');
    assert.equal(result.sourceSha256, originals.get(project));
  }
  return result;
}

test('the CLI refuses extra scripts and a missing pinned executable', () => {
  const out = join(root, 'blocked');
  const args = [cli, '--project', cube, '--material', '石材', '--out', out];
  assert.equal(JSON.parse(run(process.execPath, [...args, '--python', 'extra.py'], 2)).code, 'Usage');
  assert.equal(existsSync(out), false);
  const env = { ...process.env, MAHO_BLENDER_BIN: join(root, 'missing') };
  assert.equal(JSON.parse(run(process.execPath, args, 1, env)).code, 'ToolMissing');
  assert.equal(existsSync(join(out, 'inspect.json')), false);
});

test('read-only discovery resolves group paths and old values without offering connected inputs', async () => {
  const out = join(root, 'inspect');
  const args = [cli, '--project', cube, '--material', '石材', '--out', out];
  const result = JSON.parse(run(process.execPath, args));
  assert.equal(result.statusType, 'Inspected');
  assert.equal(result.sourceSha256, originals.get(cube));
  assert.deepEqual(result.materialObjects, ['Cube']);
  assert.equal(existsSync(join(out, 'candidate.blend')), false);
  const receipt = join(out, 'inspect.json');
  const { targets } = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(result.targetCount, targets.length);
  for (const { after: _, ...expected } of [roughness, tone]) {
    const matches = targets.filter(t => t.node === expected.node && t.input === expected.input && t.stop === expected.stop);
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].groups, groups);
    assert.deepEqual(matches[0].before, expected.before);
  }
  assert.ok(!targets.some(t => t.node === 'Stone' && t.input === 'Base Color'));
  const digest = await sha256File(receipt);
  assert.equal(JSON.parse(run(process.execPath, args, 1)).code, 'OutputExists');
  assert.equal(await sha256File(receipt), digest);
});

test('two independently reopened revisions preserve other settings and render only the requested view', async t => {
  const first = revise(cube, 'stone', {
    material: '石材', changes: [roughness, tone],
    preview: { cameras: ['Camera'], width: 96, height: 64, samples: 1 },
  });
  const second = revise(sphere, 'light', {
    material: 'Glass',
    changes: [{ groups: [], node: 'Glow', input: 'Color', before: [1, 1, 1, 1], after: [1, 0.5, 0.25, 1] }],
  });
  const stone = join(root, 'stone', 'candidate.blend');
  const light = join(root, 'light', 'candidate.blend');
  assert.deepEqual([first.changed, second.changed], [2, 1]);
  assert.equal(first.candidateSha256, await sha256File(stone));
  assert.equal(second.candidateSha256, await sha256File(light));
  sample('audit', stone, light);
  const png = readPngSummary(join(root, 'stone', 'frame-01.png'));
  assert.ok(png.pngSignatureValid && png.iendPresent);
  assert.deepEqual([png.width, png.height], [96, 64]);
  assert.equal(first.frames.length, 1);
  assert.equal(first.frames[0].camera, 'Camera');
  assert.equal(first.frames[0].sha256, png.sha256);
  assert.deepEqual(second.frames, []);
  assert.equal(existsSync(join(root, 'light', 'frame-01.png')), false);

  await t.test('verify rejects a changed adjacent ramp stop even when both requested edits survived', async () => {
    const out = join(root, 'tampered');
    mkdirSync(out);
    for (const file of ['request.json', 'build.json']) copyFileSync(join(root, 'stone', file), join(out, file));
    const copy = join(out, 'candidate.blend');
    sample('tamper', stone, copy);
    const script = join(import.meta.dirname, '../../plugins/blender/revision/scripts/revision.py');
    run(detectBlenderBinary().binaryPath, [
      ...requiredArgumentPrefix(), copy, '--python', script, '--', 'verify', out,
    ], Number(PYTHON_EXIT_CODE));
    const error = JSON.parse(readFileSync(join(out, 'error.json'), 'utf8'));
    assert.equal(error.message, 'protected data changed: groups');
    assert.equal(existsSync(join(out, 'verify.json')), false);
    assert.equal(existsSync(join(out, 'frame-01.png')), false);
    assert.equal(await sha256File(stone), first.candidateSha256);
  });
});

test('a different baseline or stale second edit leaves no candidate', () => {
  revise(cube, 'digest', {
    material: '石材', sourceSha256: originals.get(sphere), changes: [roughness],
  }, 'SourceMismatch');
  const stale = revise(cube, 'stale', {
    material: '石材', changes: [roughness, { ...tone, before: [0, 0, 0, 1] }],
  }, 'NativeFailed');
  assert.match(stale.message, /before/i);
});

test('linked, shared and animated targets cannot be written through the CLI', () => {
  for (const [cause, file, material, change] of [
    ['linked', cube, '石材', { groups, node: 'Stone', input: 'Base Color', before: [1, 1, 1, 1], after: tone.after }],
    ['shared', sphere, 'Shared', { groups: ['First'], node: 'Lamp', input: 'Strength', before: 1, after: 2 }],
    ['animated', sphere, 'Animated', { groups: [], node: 'Pulse', input: 'Strength', before: 1, after: 2 }],
  ]) {
    const result = revise(file, cause, { material, changes: [change] }, 'NativeFailed');
    assert.match(result.message, new RegExp(cause, 'i'));
  }
});
