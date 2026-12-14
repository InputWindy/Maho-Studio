import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import test from 'node:test';
import { sha256Bytes } from '../../../src/core/canonical.mjs';
import { findMachinePaths } from '../../../src/evidence/bundle.mjs';
import { buildComparisonReport } from '../../../tools/review-report/index.mjs';
import {
  expectOk,
  findDiagnostic,
  machinePathLike,
  makePng,
  pngFrame,
  revisionsOf,
  temporaryDirectory,
  writePngFile,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';
const FRONT = { viewId: 'front', cameraId: 'cam-front', label: '主视角' };

function baseRequest(frames) {
  return {
    requestType: 'FrameComparisonRequest',
    title: 'C14 packaging rejection',
    revisions: revisionsOf('rev-before', 'rev-after'),
    views: [FRONT],
    frames,
  };
}

async function build(sceneRoot, assets, request) {
  return buildComparisonReport({
    input: request,
    assetRoot: assets,
    outDir: join(sceneRoot, 'out'),
    portableOut: join(sceneRoot, 'transport', 'comparison.html'),
    at: FIXED_AT,
  });
}

function filesUnder(directory) {
  const found = [];
  if (!existsSync(directory)) return found;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(absolute));
    else found.push(absolute);
  }
  return found;
}

function assertBytesAbsent(directory, bytes, label) {
  for (const file of filesUnder(directory)) {
    const content = readFileSync(file);
    assert.equal(content.includes(bytes), false, `${label} must not appear in ${file}`);
  }
}

test('C14 an unapproved frame is excluded and never reaches any output byte', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const approvedBefore = writePngFile(assets, 'frames/before.png', { tint: [200, 30, 30] });
  const approvedAfter = writePngFile(assets, 'frames/after.png', { tint: [30, 200, 30] });
  const secret = writePngFile(assets, 'frames/secret.png', { tint: [7, 7, 240], width: 12, height: 9 });
  const secretTwo = writePngFile(assets, 'frames/secret-two.png', { tint: [240, 7, 240], width: 11, height: 9 });
  const missingFlag = pngFrame({
    frameId: 'missing-flag-after',
    revisionId: 'rev-after',
    viewId: 'side',
    cameraId: 'cam-side',
    conditionKey: 'side',
    assetPath: secretTwo.relativePath,
    image: secretTwo,
  });
  delete missingFlag.approvedForShare;

  const result = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'approved-before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: approvedBefore.relativePath, image: approvedBefore }),
      pngFrame({ frameId: 'approved-after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: approvedAfter.relativePath, image: approvedAfter }),
      pngFrame({
        frameId: 'unapproved-before',
        revisionId: 'rev-before',
        viewId: 'side',
        cameraId: 'cam-side',
        conditionKey: 'side',
        assetPath: secret.relativePath,
        image: secret,
        approvedForShare: false,
      }),
      missingFlag,
    ]),
  );

  assert.equal(result.statusType, 'Rejected');
  assert.notEqual(findDiagnostic(result, 'report.unapproved-asset'), null, JSON.stringify(result.diagnostics));
  const refusal = findDiagnostic(result, 'report.portable-refused');
  assert.notEqual(refusal, null, 'the shareable bundle must be refused');
  assert.equal(refusal.severityType, 'Error');
  assert.equal(result.value.portable, null);
  assert.equal(existsSync(join(root, 'transport', 'comparison.html')), false);

  // The local page still exists, but it carries only approved bytes.
  assert.notEqual(result.value.local, null);
  assert.equal(existsSync(join(root, 'out', 'index.html')), true);
  assertBytesAbsent(join(root, 'out'), secret.bytes, 'the unapproved frame bytes');
  const manifestText = readFileSync(join(root, 'out', 'manifest.json'), 'utf8');
  const html = readFileSync(join(root, 'out', 'index.html'), 'utf8');
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.images.length, 2);
  assert.equal(manifest.images.some((entry) => entry.frameId === 'unapproved-before'), false);
  assert.equal(manifestText.includes(secret.sha256.slice('sha256:'.length)), false);
  assert.equal(html.includes(secret.sha256.slice('sha256:'.length)), false);

  // The unapproved frames are still described as excluded evidence.
  const sideGroup = result.value.groups.find((group) => group.viewId === 'side');
  assert.notEqual(sideGroup, undefined, 'the excluded frames stay visible in the alignment');
  assert.equal(sideGroup.comparabilityType, 'UnapprovedAsset');
});

test('C14 a project file or a private log is refused by extension', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  mkdirSync(join(assets, 'frames'), { recursive: true });
  writeFileSync(join(assets, 'frames', 'scene.blend'), 'BLENDER-v300RENDER' + 'x'.repeat(64));
  writeFileSync(join(assets, 'frames', 'render.log'), 'private log line\n');

  for (const [name, code] of [
    ['frames/scene.blend', 'report.asset-format'],
    ['frames/render.log', 'report.asset-format'],
  ]) {
    const good = writePngFile(assets, 'frames/good.png', { tint: [90, 120, 20] });
    const result = await build(
      root,
      assets,
      baseRequest([
        pngFrame({ frameId: 'good', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: good.relativePath, image: good }),
        pngFrame({
          frameId: 'offender',
          revisionId: 'rev-after',
          viewId: 'front',
          cameraId: 'cam-front',
          assetPath: name,
          image: good,
          extra: { mimeType: 'image/png' },
        }),
      ]),
    );
    assert.equal(result.statusType, 'Rejected');
    const diagnostic = findDiagnostic(result, code);
    assert.notEqual(diagnostic, null, `${name}: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(diagnostic.frameId ?? null, null);
    assert.equal(result.value.local, null);
    assert.equal(result.value.portable, null);
    assert.equal(existsSync(join(root, 'out', 'index.html')), false);
    assert.equal(existsSync(join(root, 'transport', 'comparison.html')), false);
  }
});

test('C14 an absolute or escaping asset path is refused without echoing it', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const good = writePngFile(assets, 'frames/good.png', { tint: [12, 34, 56] });

  for (const badPath of [
    machinePathLike('\\', 'frames', 'good.png'),
    win32.join('..', 'frames', 'good.png'),
    '../../outside/good.png',
    '//server/share/good.png',
  ]) {
    const result = await build(
      root,
      assets,
      baseRequest([
        pngFrame({ frameId: 'good', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: good.relativePath, image: good }),
        pngFrame({
          frameId: 'offender',
          revisionId: 'rev-after',
          viewId: 'front',
          cameraId: 'cam-front',
          assetPath: badPath,
          image: good,
        }),
      ]),
    );
    assert.equal(result.statusType, 'Rejected', `${badPath} must be refused`);
    assert.notEqual(findDiagnostic(result, 'report.asset-path'), null, JSON.stringify(result.diagnostics));
    assert.deepEqual(findMachinePaths(result), [], 'the rejection must not echo the offending path');
    assert.equal(result.value.local, null);
    assert.equal(result.value.portable, null);
  }
});

test('C14 tampered bytes and a disguised non-image are refused by digest and by magic bytes', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const honest = writePngFile(assets, 'frames/honest.png', { tint: [10, 200, 10] });
  const other = writePngFile(assets, 'frames/other.png', { tint: [200, 10, 200] });
  const disguisedText = 'this is not a picture, only text\n';
  writeFileSync(join(assets, 'frames', 'disguised.png'), disguisedText);

  const tampered = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: honest.relativePath, image: honest }),
      pngFrame({ frameId: 'after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: other.relativePath, image: honest }),
    ]),
  );
  assert.equal(tampered.statusType, 'Rejected');
  const digest = findDiagnostic(tampered, 'report.asset-digest');
  assert.notEqual(digest, null, JSON.stringify(tampered.diagnostics));
  assert.equal(digest.severityType, 'Error');
  assert.equal(tampered.value.local, null);
  assert.equal(tampered.value.portable, null);

  const disguised = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: honest.relativePath, image: honest }),
      pngFrame({
        frameId: 'after',
        revisionId: 'rev-after',
        viewId: 'front',
        cameraId: 'cam-front',
        assetPath: 'frames/disguised.png',
        image: {
          byteLength: Buffer.byteLength(disguisedText),
          sha256: sha256Bytes(Buffer.from(disguisedText)),
        },
      }),
    ]),
  );
  assert.equal(disguised.statusType, 'Rejected');
  const format = findDiagnostic(disguised, 'report.asset-format');
  assert.notEqual(format, null, JSON.stringify(disguised.diagnostics));
});

test('C14 a mutable file swapped after declaration is caught by the second read', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const declared = writePngFile(assets, 'frames/frame.png', { tint: [5, 5, 5] });
  const declaredDigest = declared.sha256;
  const swap = makePng({ tint: [240, 240, 5], width: 9, height: 7 });
  writeFileSync(join(assets, 'frames', 'frame.png'), swap);

  const result = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: declared.relativePath, image: declared }),
      pngFrame({
        frameId: 'after',
        revisionId: 'rev-after',
        viewId: 'front',
        cameraId: 'cam-front',
        assetPath: declared.relativePath,
        image: { byteLength: swap.length, sha256: declaredDigest },
      }),
    ]),
  );
  assert.equal(result.statusType, 'Rejected');
  assert.notEqual(findDiagnostic(result, 'report.asset-digest'), null, JSON.stringify(result.diagnostics));
});

test('C14 the format gate is the magic bytes, not the file name', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  mkdirSync(join(assets, 'frames'), { recursive: true });

  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(48, 0x11), Buffer.from([0xff, 0xd9])]);
  const webp = Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0x20, 0x00, 0x00, 0x00]),
    Buffer.from('WEBPVP8 ', 'latin1'),
    Buffer.alloc(20, 0x22),
  ]);
  writeFileSync(join(assets, 'frames', 'still.jpg'), jpeg);
  writeFileSync(join(assets, 'frames', 'still.webp'), webp);

  const accepted = expectOk(
    await build(
      root,
      assets,
      baseRequest([
        pngFrame({
          frameId: 'jpg',
          revisionId: 'rev-before',
          viewId: 'front',
          cameraId: 'cam-front',
          assetPath: 'frames/still.jpg',
          image: { byteLength: jpeg.length, sha256: sha256Bytes(jpeg) },
          extra: { mimeType: 'image/jpeg' },
        }),
        pngFrame({
          frameId: 'webp',
          revisionId: 'rev-after',
          viewId: 'front',
          cameraId: 'cam-front',
          assetPath: 'frames/still.webp',
          image: { byteLength: webp.length, sha256: sha256Bytes(webp) },
          extra: { mimeType: 'image/webp' },
        }),
      ]),
    ),
  );
  assert.equal(accepted.summary.packagedFrameCount, 2);
  const manifest = JSON.parse(readFileSync(join(root, 'out', 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.images.map((entry) => entry.mimeType).sort(),
    ['image/jpeg', 'image/webp'],
  );

  // A PNG name over JPEG bytes is a mismatch, not an accepted alias.
  const swapped = writePngFile(assets, 'frames/swapped.png', { tint: [1, 2, 3] });
  writeFileSync(join(assets, 'frames', 'swapped.png'), jpeg);
  const mismatch = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: 'frames/still.jpg', image: { byteLength: jpeg.length, sha256: sha256Bytes(jpeg) }, extra: { mimeType: 'image/jpeg' } }),
      pngFrame({
        frameId: 'after',
        revisionId: 'rev-after',
        viewId: 'front',
        cameraId: 'cam-front',
        assetPath: 'frames/swapped.png',
        image: { byteLength: jpeg.length, sha256: sha256Bytes(jpeg) },
      }),
    ]),
  );
  assert.equal(mismatch.statusType, 'Rejected');
  assert.notEqual(findDiagnostic(mismatch, 'report.asset-mime'), null, JSON.stringify(mismatch.diagnostics));
  assert.equal(swapped.byteLength > 0, true);
});

test('C14 a condition block that disagrees with its revision is refused before alignment', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const image = writePngFile(assets, 'frames/frame.png', { tint: [90, 20, 90] });
  const frame = pngFrame({
    frameId: 'before',
    revisionId: 'rev-before',
    viewId: 'front',
    cameraId: 'cam-front',
    assetPath: image.relativePath,
    image,
  });
  frame.conditions.revisionId = 'rev-after';

  const result = await build(root, assets, baseRequest([frame]));
  assert.equal(result.statusType, 'Rejected');
  assert.notEqual(findDiagnostic(result, 'report.condition-revision'), null, JSON.stringify(result.diagnostics));
});

test('C14 the happy path of the same fixture still succeeds', async (t) => {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const before = writePngFile(assets, 'frames/before.png', { tint: [200, 30, 30] });
  const after = writePngFile(assets, 'frames/after.png', { tint: [30, 200, 30] });
  const result = await build(
    root,
    assets,
    baseRequest([
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: before.relativePath, image: before }),
      pngFrame({ frameId: 'after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: after.relativePath, image: after }),
    ]),
  );
  const value = expectOk(result);
  assert.equal(value.summary.packagedFrameCount, 2);
});
