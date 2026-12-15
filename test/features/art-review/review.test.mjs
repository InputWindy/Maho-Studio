import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import {
  detectBlenderBinary, executeBlenderBuild, sha256File,
} from '../../../plugins/blender/session/index.mjs';
import { runArtReview, verifyShareablePng } from '../../../tools/art-review/index.mjs';
import {
  extractEmbeddedImages, scanValueForLeaks, verifyComparisonReport,
} from '../../../tools/review-report/index.mjs';
import { encodeTexturePng, LAYOUTS } from '../../acceptance/project_layouts.mjs';
import {
  createPng, digestOfBytes, differingPixelCount, readPngFile, removeContainer, temporaryContainer,
} from '../../work-orders/C13/harness.mjs';

const cli = join(import.meta.dirname, '../../../tools/art-review/cli.mjs');
const layout = LAYOUTS[0];
const fixedConditions = {
  resolution: { width: 96, height: 64 }, samples: 2, engineType: 'CYCLES', deviceType: 'CPU',
  colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX' },
};
const views = layout.cameras.map(c => ({ viewId: c.cameraId, cameraName: c.name })).reverse();
const read = path => JSON.parse(readFileSync(path, 'utf8'));

function workspace(t) {
  const root = temporaryContainer('审阅');
  t.after(() => removeContainer(root));
  const planPath = join(root, '计划.json');
  function plan(name, revisions, extra = {}) {
    const document = { title: '单件与修订', fixedConditions, revisions, views, ...extra };
    writeFileSync(planPath, JSON.stringify(document));
    return { planPath, outputDirectory: join(root, name) };
  }
  return { root, plan };
}

function invoke({ planPath, outputDirectory }) {
  return spawnSync(process.execPath, [cli, '--plan', planPath, '--out', outputDirectory], {
    encoding: 'utf8', timeout: 300000, windowsHide: true,
  });
}

test('portable PNG gate refuses text, EXIF and private chunks even with an exact declared digest', t => {
  const { root } = workspace(t);
  const path = join(root, 'captured.png');
  const png = createPng({ width: 8, height: 5 });
  const frame = data => ({ sha256: digestOfBytes(data), bytes: data.length, frameId: 'frame' });
  writeFileSync(path, png);
  verifyShareablePng(path, frame(png));
  const payload = Buffer.from('private.project.blend');
  for (const [name, data] of [
    ['tEXt', Buffer.concat([Buffer.from('File\0'), payload])],
    ['tEXt', Buffer.concat([Buffer.from('Note\0'), payload])],
    ['zTXt', Buffer.concat([Buffer.from('File\0\0'), deflateSync(payload)])],
    ['iTXt', Buffer.concat([Buffer.from('Note\0\x01\0\0\0'), deflateSync(payload)])],
    ['eXIf', Buffer.from('49492a0008000000000000000000', 'hex')],
    ['vpAg', payload],
  ]) {
    const chunk = Buffer.alloc(data.length + 12);
    chunk.writeUInt32BE(data.length);
    chunk.write(name, 4, 'latin1');
    data.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), data.length + 8);
    const modified = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
    writeFileSync(path, modified);
    assert.throws(() => verifyShareablePng(path, frame(modified)), { code: 'UnsafePngMetadata' });
    assert.throws(() => verifyShareablePng(path, frame(png)), { code: 'FrameChanged' });
    assert.deepEqual(readFileSync(path), modified);
  }
});

test('Share approval is explicit for every revision and precedes all source reads', async t => {
  const { plan } = workspace(t);
  const first = { revisionId: 'first', sourceBlendPath: 'absent.blend', approvedForShare: true };
  for (const flag of [false, undefined, 1, 'true']) {
    const args = plan('denied', [first, { ...first, revisionId: 'other', approvedForShare: flag }]);
    await assert.rejects(runArtReview(args), { code: 'ShareApprovalRequired' });
    assert.equal(existsSync(args.outputDirectory), false);
  }
  const denied = invoke(plan('denied', [{ ...first, approvedForShare: false }]));
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stderr).code, 'ShareApprovalRequired');
});

test('Reject stale digests, absolute paths, duplicate views, mixed camera modes and occupied outputs', async t => {
  const { root, plan } = workspace(t);
  const source = { revisionId: 'first', sourceBlendPath: 'source.blend', approvedForShare: true };
  const path = join(root, source.sourceBlendPath);
  writeFileSync(path, 'replaced');
  for (const [code, extra, fields] of [
    ['SourceDigestMismatch', {}, { expectedSourceSha256: 'sha256:' + '0'.repeat(64) }],
    ['RelativeBlendRequired', {}, { sourceBlendPath: path }],
    ['DuplicateId', { views: [views[0], views[0]] }],
    ['InvalidFields', { framing: { lightingType: 'Studio', margin: 0.1 } }],
  ]) {
    const args = plan('invalid', [{ ...source, ...fields }], extra);
    await assert.rejects(runArtReview(args), { code });
    assert.equal(existsSync(args.outputDirectory), false);
  }
  const occupied = plan('existing', [source]);
  mkdirSync(occupied.outputDirectory);
  const sentinel = join(occupied.outputDirectory, 'review.json');
  writeFileSync(sentinel, 'untouched');
  await assert.rejects(runArtReview(occupied), { code: 'EEXIST' });
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
});

test('Unavailable Blender leaves a failed receipt and no shareable document', async t => {
  const { root, plan } = workspace(t);
  writeFileSync(join(root, 'source.blend'), 'not opened');
  const args = plan('blocked', [{ revisionId: 'one', sourceBlendPath: 'source.blend', approvedForShare: true }]);
  await assert.rejects(runArtReview({ ...args, environment: {} }), { code: 'ToolMissing' });
  assert.equal(read(join(args.outputDirectory, 'review.json')).statusType, 'Failed');
  assert.equal(existsSync(join(args.outputDirectory, 'review.html')), false);
});

async function makeSource(root, revisionId, edit) {
  const recipe = structuredClone(layout.parts[0].recipe);
  for (const material of recipe.materials) {
    for (const texture of material.textures) texture.packImages = true;
  }
  edit?.(recipe);
  const result = await executeBlenderBuild({ recipe, recipeDirectory: root, outputDirectory: join(root, revisionId) });
  assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport));
  return {
    revisionId, sourceBlendPath: relative(root, result.targetPath), approvedForShare: true,
    expectedSourceSha256: await sha256File(result.targetPath),
  };
}

async function verify(root, count) {
  const page = join(root, 'review.html');
  for (const path of [join(root, 'review'), page]) {
    const result = await verifyComparisonReport(path);
    assert.equal(result.statusType, 'Ok');
    assert.equal(result.checkedImageCount, count);
  }
  const request = read(join(root, 'evidence', 'comparison-request.json'));
  const images = extractEmbeddedImages(readFileSync(page, 'utf8'));
  assert.equal(images.length, count);
  assert.equal(request.frames.length, count);
  for (const frame of request.frames) {
    const image = images.find(item => item.frameId === frame.frameId);
    assert.equal(frame.approvedForShare, true);
    assert.equal(image.sha256, frame.sha256);
    assert.deepEqual(image.bytes, readFileSync(join(root, frame.assetPath)));
    assert.match(frame.conditions.cameraDigest, /^sha256:[a-f0-9]{64}$/);
    assert.match(frame.conditions.sceneSettingsDigest, /^sha256:[a-f0-9]{64}$/);
  }
  return request.frames.map(frame => readPngFile(join(root, frame.assetPath)));
}

if (detectBlenderBinary().statusType === 'Found') {
  test('C11 native revisions through C13, C14 and the real CLI', async t => {
    const { root, plan } = workspace(t);
    mkdirSync(join(root, 'textures'));
    for (const image of layout.textureAssets) {
      writeFileSync(join(root, image.relativePath), encodeTexturePng(image.width, image.height, image.seed));
    }
    const a = await makeSource(root, 'A');
    const b = await makeSource(root, 'B', recipe => {
      recipe.cameras[0].lensMm *= 1.5;
      recipe.primitives.find(p => p.name === layout.focusObjectName).scale = [3, 2, 4];
    });
    await t.test('a single revision retains both original viewpoints and locks its bytes', async () => {
      const args = plan('single', [{ ...a, expectedSourceSha256: undefined }]);
      const run = invoke(args);
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.deepEqual(scanValueForLeaks(result, 'cli'), []);
      assert.equal(result.revisions[0].sourceSha256, a.expectedSourceSha256);
      assert.equal(result.revisions[0].renderSourceSha256, a.expectedSourceSha256);
      const [left, right] = await verify(args.outputDirectory, 2);
      assert.ok(differingPixelCount(left, right) > 0);
    });
    await t.test('a lens change under the same camera name invalidates just that comparison', async () => {
      const args = plan('drift', [a, b]);
      const run = invoke(args);
      assert.equal(run.status, 1, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.equal(result.statusType, 'Incomparable');
      assert.equal(result.summary.incomparableCellCount, 1);
      const changed = result.views.find(v => v.viewId === layout.cameras[0].cameraId);
      assert.equal(changed.comparabilityType, 'ViewMismatch');
      assert.ok(changed.differences.some(d => d.reasonCode === 'view.camera-mismatch'));
      await verify(args.outputDirectory, 4);
    });
    await t.test('automatic framing compares different proportions on a shared portrait canvas', async () => {
      const args = plan('framed', [a, b], {
        framing: { lightingType: 'Studio', margin: 0.09 },
        views: [
          { viewId: 'front', azimuthDeg: 0, elevationDeg: 10 },
          { viewId: 'side', azimuthDeg: 110, elevationDeg: 15 },
        ],
        fixedConditions: { ...fixedConditions, resolution: { width: 72, height: 96 } },
      });
      const result = await runArtReview(args);
      assert.equal(result.statusType, 'Ok', JSON.stringify(result));
      assert.equal(result.summary.comparableCellCount, 2);
      const evidence = read(join(args.outputDirectory, result.framingEvidence));
      for (const [i, revision] of result.revisions.entries()) {
        assert.notEqual(revision.renderSourceSha256, revision.sourceSha256);
        assert.equal(revision.renderSourceSha256, evidence.revisions[i].copySha256);
      }
      const images = await verify(args.outputDirectory, 4);
      assert.ok(differingPixelCount(images[0], images[2]) > 0);
    });
    await t.test('missing native camera preserves failed evidence without packaging', async () => {
      const args = plan('missing', [a], { views: [{ viewId: 'none', cameraName: 'NoSuchCamera' }] });
      await assert.rejects(runArtReview(args), { code: 'CameraNotFound' });
      assert.equal(existsSync(join(args.outputDirectory, 'review.html')), false);
      assert.equal(read(join(args.outputDirectory, 'evidence/render-1/experiment-result.json')).statusType, 'Failed');
    });
    await t.test('external texture blocks isolation even when the original texture still exists', async () => {
      const linked = await makeSource(root, 'linked', recipe => {
        for (const mat of recipe.materials) {
          for (const texture of mat.textures) texture.packImages = false;
        }
      });
      const args = plan('external', [linked]);
      await assert.rejects(runArtReview(args), { code: 'ExternalDependency' });
      assert.equal(existsSync(join(args.outputDirectory, 'review.html')), false);
      assert.equal(read(join(args.outputDirectory, 'evidence/render-1/experiment-result.json')).frames.length, 0);
    });
    for (const source of [a, b]) {
      assert.equal(await sha256File(join(root, source.sourceBlendPath)), source.expectedSourceSha256);
    }
  });
}
