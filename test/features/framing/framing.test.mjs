import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { prepareFramedRevisions } from '../../../plugins/blender/framing/index.mjs';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary, sha256File,
} from '../../../plugins/blender/session/process_port.mjs';

const views = [
  { viewId: 'oblique', azimuthDeg: -42, elevationDeg: 17 },
  { viewId: 'pole', azimuthDeg: 22, elevationDeg: 90 },
];
const settings = { views, resolution: { width: 324, height: 180 }, margin: .13, lightingType: 'Studio' };
const blender = detectBlenderBinary();

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'framing 构件 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function source(folder, revisionId) {
  const sourceBlendPath = join(folder, revisionId + '.blend');
  return { revisionId, sourceBlendPath, expectedSourceSha256: await sha256File(sourceBlendPath) };
}

test('invalid framing requests, unavailable executable and stale digests produce no outputs', async t => {
  const folder = await workspace(t);
  await writeFile(join(folder, 'invalid.blend'), 'not an asset');
  const asset = await source(folder, 'invalid');
  const outputDirectory = join(folder, 'out');
  const request = { ...settings, outputDirectory, revisions: [asset], environment: {} };
  for (const invalid of [
    { views: [] }, { views: [views[0], views[0]] }, { views: [{ ...views[0], elevationDeg: Infinity }] },
    { revisions: [] }, { revisions: [asset, asset] }, { revisions: [{ ...asset, sourceBlendPath: 'local.blend' }] },
    { outputDirectory: './review' }, { resolution: { width: 4.5, height: 8 } },
    { lightingType: undefined }, { margin: 0 }, { margin: .5 }, { margin: NaN }, { timeoutMs: -1 },
  ]) {
    await assert.rejects(prepareFramedRevisions({ ...request, ...invalid }), { code: 'InvalidInput' });
  }
  await assert.rejects(prepareFramedRevisions(request), { code: 'ToolMissing' });
  await writeFile(asset.sourceBlendPath, 'changed');
  await assert.rejects(prepareFramedRevisions(request), { code: 'SourceDigestMismatch' });
  assert.equal(existsSync(outputDirectory), false);
});

async function native(...args) {
  const command = buildBlenderCommand({
    roleType: 'Build', executablePath: blender.binaryPath,
    scriptPath: fileURLToPath(new URL('./specimens.py', import.meta.url)), arguments: args,
  });
  const run = await createNodeProcessRunner()(command);
  assert.equal(run.exitCode, 0, run.stderr + run.stdout);
}

if (blender.statusType === 'Found') {
  test('actual native framing covers transformed curves, modifiers and detached collection instances', async t => {
    const folder = await workspace(t);
    await native(folder);
    const revisions = await Promise.all(['narrow', 'broad'].map(name => source(folder, name)));
    for (const lightingType of ['Studio', 'Preserve']) {
      const outputDirectory = join(folder, 'copies', lightingType);
      const resolution = lightingType === 'Studio' ? settings.resolution : { width: 196, height: 360 };
      const request = { ...settings, revisions, lightingType, resolution, outputDirectory };
      const result = await prepareFramedRevisions(request);
      const record = JSON.parse(await readFile(result.evidencePath, 'utf8'));
      assert.deepEqual(record.pixelAspect, [1, 1]);
      assert.deepEqual(record.resolution, resolution);
      assert.deepEqual(result.views.map(v => v.viewId), views.map(v => v.viewId));
      assert.equal(result.revisions.length, 2);
      for (const [i, copy] of result.revisions.entries()) {
        assert.notEqual(copy.sourceBlendPath, revisions[i].sourceBlendPath);
        assert.equal(await sha256File(copy.sourceBlendPath), copy.expectedSourceSha256);
        assert.equal(await sha256File(revisions[i].sourceBlendPath), revisions[i].expectedSourceSha256);
        const item = record.revisions[i];
        assert.match(item.originalGeometrySha256, /^sha256:[0-9a-f]{64}$/);
        assert.equal(item.originalGeometrySha256, item.copyGeometrySha256);
      }
      for (const [i, view] of result.views.entries()) {
        const [a, b] = record.revisions.map(r => r.views[i]);
        assert.equal(a.cameraName, view.cameraName);
        assert.equal(b.cameraName, view.cameraName);
        assert.deepEqual(a.matrix, b.matrix);
        assert.equal(a.orthoScale, b.orthoScale);
        const margins = ['left', 'right', 'top', 'bottom'].map(k => Math.min(a[k], b[k]));
        assert.ok(Math.min(...margins) >= settings.margin);
        assert.ok(Math.min(...margins) < settings.margin + .00001, 'fit is tight on the limiting axis');
        assert.ok(Math.abs(margins[0] - margins[1]) < .00001);
        assert.ok(Math.abs(margins[2] - margins[3]) < .00001);
      }
      await native(outputDirectory, lightingType, String(settings.margin));
      await assert.rejects(prepareFramedRevisions(request), { code: 'OutputExists' });
    }
    for (const [name, code] of [
      ['empty', 'EmptyGeometry'], ['external', 'ExternalDependency'], ['collision', 'NameCollision'],
      ['visibility', 'UnsupportedModifier'], ['constraint', 'UnsupportedScene'],
      ['unresolved', 'ExternalDependency'],
    ]) {
      const outputDirectory = join(folder, 'reject', name);
      const bad = await source(folder, name);
      await assert.rejects(prepareFramedRevisions({
        ...settings, revisions: [revisions[0], bad], outputDirectory,
      }), { code });
      assert.equal(await sha256File(bad.sourceBlendPath), bad.expectedSourceSha256);
      assert.equal(existsSync(join(outputDirectory, 'revision-1.blend')), false);
      assert.equal(existsSync(join(outputDirectory, 'framing.json')), false);
    }
  });
}
