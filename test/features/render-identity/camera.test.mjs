import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { before, after } from 'node:test';
import { crc32 } from 'node:zlib';

import { detectBlenderBinary, requiredArgumentPrefix } from '../../../plugins/blender/session/index.mjs';
import { executeRenderExperiment, FAILURE_CODES, readPngSummary, REUSE_REJECTION_CODES } from '../../../plugins/blender/render/index.mjs';
import {
  createPng, digestOfFile, differingPixelCount, readPngFile, removeContainer, temporaryContainer,
} from '../../work-orders/C13/harness.mjs';

const tool = detectBlenderBinary();
const root = temporaryContainer('optics');
after(() => removeContainer(root));
const fixed = {
  resolution: { width: 80, height: 60 }, samples: 1, engineType: 'CYCLES', deviceType: 'CPU',
  colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX', exposure: 0, gamma: 1 },
};

function capture(source, cameras = ['Still'], strict = true, existingFrames = []) {
  const sourceBlendPath = join(root, source + '.blend');
  return executeRenderExperiment({
    outputDirectory: join(root, 'run-' + source + '-' + cameras[0] + '-' + existingFrames.length),
    onlyMissing: existingFrames.length > 0,
    requireSelfContained: strict,
    spec: {
      sourceBlendPath, expectedSourceSha256: digestOfFile(sourceBlendPath),
      fixedConditions: fixed, cameras: cameras.map(name => ({ name })), existingFrames,
    },
  });
}

test('a non-boolean isolation policy cannot silently disable dependency checks', async () => {
  await assert.rejects(executeRenderExperiment({ outputDirectory: root, requireSelfContained: 'yes' }), /boolean/);
});

test('PNG validation allows standard colour chunks and rejects private chunks, trailing bytes and bad CRC', () => {
  const plain = createPng({ width: 2, height: 3 });
  const path = join(root, 'chunks.png');
  const inspect = data => {
    writeFileSync(path, data);
    return readPngSummary(path).safeChunks;
  };
  for (const tag of ['gAMA', 'tEXt', 'zTXt', 'iTXt', 'eXIf']) {
    const chunk = Buffer.alloc(16);
    chunk.writeUInt32BE(4);
    chunk.write(tag, 4, 'ascii');
    chunk.writeUInt32BE(45455, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 12)), 12);
    assert.equal(inspect(Buffer.concat([plain.subarray(0, 33), chunk, plain.subarray(33)])), tag === 'gAMA');
  }
  assert.equal(inspect(Buffer.concat([plain, Buffer.from('extra')])), false);
  plain[plain.length - 1] ^= 1;
  assert.equal(inspect(plain), false);
});

if (tool.statusType === 'Found') {
  before(() => {
    writeFileSync(join(root, 'albedo.png'), createPng({ width: 5, height: 6, fill: { r: 43, g: 189, b: 31, a: 255 } }));
    const native = spawnSync(tool.binaryPath, [
      ...requiredArgumentPrefix(), '--python', join(import.meta.dirname, 'fixtures.py'), '--', root,
      join(import.meta.dirname, '../../../plugins/blender/render/scripts/run_experiment.py'),
    ], { encoding: 'utf8', timeout: 180000, windowsHide: true });
    assert.equal(native.status, 0, native.stdout.slice(-2000) + native.stderr.slice(-2000));
  });

  test('named cameras use actual projection, lens and image gate independent of the active editor camera', async () => {
    const base = await capture('base', ['Still', 'Other', 'Enlarged', 'OffAxis', 'Perspective']);
    assert.equal(base.comparisonValidityType, 'Valid', JSON.stringify(base.failures));
    assert.equal(base.renderedCount, 5);
    const lookup = name => base.cameras.find(c => c.name === name);
    const pixels = name => readPngFile(base.frames.find(f => f.cameraName === name).framePath);
    const first = lookup('Still');
    assert.equal(first.capture.orthoScale, 6);
    assert.equal(first.capture.pixelAspect, 1.25);
    assert.equal(first.capture.depthOfField, null);
    assert.equal(lookup('Perspective').capture.depthOfField.focusDistance, 5);
    assert.equal(first.isActiveSceneCamera, true);
    assert.equal(lookup('Other').isActiveSceneCamera, false);
    assert.equal(first.cameraDigest, lookup('Other').cameraDigest);
    const original = pixels('Still');
    for (const frame of base.frames) assert.equal(readPngSummary(frame.framePath).safeChunks, true);
    assert.equal(differingPixelCount(original, pixels('Other')), 0);
    for (const changed of ['Enlarged', 'OffAxis', 'Perspective']) {
      assert.notEqual(first.cameraDigest, lookup(changed).cameraDigest);
      assert.ok(differingPixelCount(original, pixels(changed)) > 0);
    }
    for (const source of ['switched', 'square', 'border']) {
      const revision = await capture(source);
      assert.equal(revision.comparisonValidityType, 'Valid', JSON.stringify(revision.failures));
      const same = source === 'switched';
      assert.equal(first.cameraDigest === revision.frames[0].cameraDigest, same);
      assert.equal(differingPixelCount(original, readPngFile(revision.frames[0].framePath)) === 0, same);
    }
    const framePath = join(root, 'stamped.png');
    const bytes = readFileSync(framePath);
    assert.ok(bytes.includes('tEXtFile\0') && bytes.includes('synthetic-private-note'));
    assert.equal(readPngSummary(framePath).safeChunks, false);
    const cached = {
      ...base.frames.find(f => f.cameraName === 'Still'), framePath,
      frameBytes: bytes.length, frameSha256: digestOfFile(framePath),
    };
    const retry = await capture('base', ['Still'], false, [cached]);
    assert.equal(retry.comparisonValidityType, 'Valid', JSON.stringify(retry.failures));
    assert.equal(retry.existingFrameRejections[0].code, REUSE_REJECTION_CODES.fileInvalid);
    assert.equal(retry.renderedCount, 1);
    assert.equal(retry.reusedCount, 0);
    assert.equal(readPngSummary(retry.frames[0].framePath).safeChunks, true);
    assert.deepEqual(readFileSync(framePath), bytes);
  });

  test('unpacked inputs, cameras in a different scene and compositor writes cannot be certified', async () => {
    for (const [source, expected, camera, strict] of [
      ['linked', FAILURE_CODES.externalDependency, 'Still', true],
      ['switched', FAILURE_CODES.cameraNotFound, 'Unlinked', true],
      ['nested', FAILURE_CODES.uncontrolledOutput, 'Still', true],
      ['direct', FAILURE_CODES.uncontrolledOutput, 'Still', false],
    ]) {
      const result = await capture(source, [camera], strict);
      assert.equal(result.comparisonValidityType, 'Invalid');
      assert.equal(result.frames.length, 0);
      assert.ok(result.failures.some(f => f.code === expected), JSON.stringify(result.failures));
    }
    assert.equal(existsSync(join(root, 'uncontrolled')), false);
  });
} else {
  test('without Blender a strict capture returns no camera or frame evidence', async () => {
    assert.equal(tool.statusType, 'Missing');
    writeFileSync(join(root, 'offline.blend'), 'offline');
    const result = await capture('offline');
    assert.equal(result.statusType, 'Unavailable');
    assert.equal(result.comparisonValidityType, 'Invalid');
    assert.equal(result.cameras.length, 0);
    assert.equal(result.frames.length, 0);
  });
}
