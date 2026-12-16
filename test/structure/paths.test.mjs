import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, requiredArgumentPrefix } from '../../plugins/blender/session/index.mjs';
import { computeFrames, placementFrameAt } from '../../plugins/blender/sweep/math_kernel.mjs';

function close(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-12, `${actual} != ${expected}`));
}

test('Blender verifies tapered paths, arch sections and branch frames against the sweep kernel', () => {
  const tool = detectBlenderBinary();
  assert.equal(tool.statusType, 'Found', 'Set MAHO_BLENDER_DIR for Blender 4.5.13');
  const result = spawnSync(tool.binaryPath, [
    ...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'paths.py'),
  ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.ifError(result.error);
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  assert.match(log, /PATHS CHECKS PASSED/, log);
  const report = result.stdout.match(/^PATH FRAMES (.+)$/m);
  assert.ok(report, log);
  const { path, axes, at, child } = JSON.parse(report[1]);
  let arcLength = 0;
  const samples = path.map((position, i) => {
    const left = path[i - 1] ?? position;
    const right = path[i + 1] ?? position;
    arcLength += Math.hypot(...position.map((v, j) => v - left[j]));
    const delta = right.map((v, j) => v - left[j]);
    const tangent = delta.map((v) => v / Math.hypot(...delta));
    return { position, tangent, arcLength };
  });
  const { frames, degenerateIndices } = computeFrames(samples, { frameModeType: 'ParallelTransport', closed: false });
  assert.deepEqual(degenerateIndices, []);
  assert.equal(axes.length, frames.length);
  frames.forEach(({ normal, binormal }, i) => {
    close(axes[i][0], normal);
    close(axes[i][1], binormal);
  });
  const anchor = placementFrameAt(samples, frames, at * arcLength);
  close(child[0], anchor.position);
  close(child[1], anchor.position.map((value, i) => value + anchor.normal[i]));
  close(child[2], anchor.position.map((value, i) => value + anchor.tangent[i]));
});
