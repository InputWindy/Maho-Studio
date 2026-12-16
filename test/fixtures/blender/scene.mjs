// Test support only. Each native sample owns its Blender calls and input data.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary,
  normalizeProcessResult, readbackBlenderProject, sha256File,
} from '../../../plugins/blender/session/index.mjs';

export async function createSceneFixture({
  scriptPath, data = {}, expectedObjects, outputDirectory, outputFileName = 'scene.blend',
  blenderPath, runner = createNodeProcessRunner(), timeoutMs = 300000,
}) {
  const detection = detectBlenderBinary({ binaryPath: blenderPath });
  assert.equal(detection.statusType, 'Found', 'Native Blender required for this sample');
  assert.equal(basename(outputFileName), outputFileName);
  const directory = resolve(outputDirectory);
  mkdirSync(directory, { recursive: true });
  const targetPath = join(directory, outputFileName);
  const readbackPath = join(directory, 'readback.json');
  const inputPath = join(directory, 'fixture.json');
  assert.ok(!existsSync(targetPath) && !existsSync(readbackPath), 'Use a fresh fixture directory');
  writeFileSync(inputPath, JSON.stringify(data), { flag: 'wx' });
  const command = buildBlenderCommand({
    roleType: 'Build', blenderPath: detection.binaryPath, scriptPath, arguments: [inputPath, targetPath],
  });
  const processResult = normalizeProcessResult(await runner({ ...command, cwd: directory, timeoutMs }), command);
  assert.equal(processResult.exitCode, 0, processResult.stderr + processResult.stdout);
  assert.ok(!processResult.timedOut && !processResult.cancelled && !processResult.spawnErrorCode);
  const targetBytes = statSync(targetPath).size;
  const targetSha256 = await sha256File(targetPath);
  assert.ok(targetBytes > 0);
  writeFileSync(join(directory, 'before-readback.json'), JSON.stringify({ targetSha256, targetBytes }), { flag: 'wx' });

  const checked = await readbackBlenderProject({
    blendPath: targetPath, readbackPath, blenderPath: detection.binaryPath, runner, timeoutMs,
  });
  assert.equal(checked.statusType, 'Readable', JSON.stringify(checked.diagnostics));
  assert.equal(checked.processResult.exitCode, 0);
  const { readback, readbackSha256 } = checked;
  assert.equal(readback.fileBytes, targetBytes);
  assert.equal(readback.fileSha256, targetSha256);
  assert.equal(await sha256File(targetPath), targetSha256);
  assert.equal(await sha256File(readbackPath), readbackSha256);
  assert.deepEqual(readback.objects.map(({ name }) => name).sort(), [...expectedObjects].sort());
  return { targetPath, targetSha256, targetBytes, readback, readbackPath, readbackSha256 };
}
