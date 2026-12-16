import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';
import { buildArcLengthTable, computeFrames, createPathEvaluator } from '../../plugins/blender/sweep/math_kernel.mjs';

function close(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-12, `${actual} != ${expected}`));
}

test('Blender curve components match the sweep kernel, branch frames and sheet topology', () => {
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
  const result = spawnSync(tool.binaryPath, [
    ...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'curves.py'),
  ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.ifError(result.error);
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  assert.match(log, /CURVE CHECKS PASSED/, log);
  const report = result.stdout.match(/^CURVE FRAMES (.+)$/m);
  assert.ok(report, log);
  const { controls, parameter, arcLength, frames } = JSON.parse(report[1]);
  const curve = createPathEvaluator({ pathType: 'CubicBezier', points: controls, closed: false });
  const table = buildArcLengthTable(curve);
  assert.equal(parameter.length, 36);
  assert.equal(arcLength.length, parameter.length);
  const samples = parameter.map((position, i) => {
    const fraction = i / (parameter.length - 1);
    close(position, curve.pointAt(0, fraction));
    const { segment, u } = table.at(fraction * table.total);
    close(arcLength[i], curve.pointAt(segment, u));
    const left = parameter[i - 1] ?? position;
    const right = parameter[i + 1] ?? position;
    const delta = right.map((v, j) => v - left[j]);
    return { position, tangent: delta.map((v) => v / Math.hypot(...delta)) };
  });
  const reference = computeFrames(samples, { frameModeType: 'ParallelTransport', closed: false });
  assert.deepEqual(reference.degenerateIndices, []);
  assert.equal(frames.length, samples.length);
  frames.forEach((frame, i) => {
    close(frame.map((row) => row[0]), reference.frames[i].normal);
    close(frame.map((row) => row[1]), reference.frames[i].binormal);
    close(frame.map((row) => row[2]), samples[i].tangent);
  });
});
