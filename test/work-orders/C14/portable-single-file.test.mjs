import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { findMachinePaths } from '../../../src/evidence/bundle.mjs';
import {
  buildComparisonReport,
  extractComparisonData,
  extractEmbeddedImages,
  modeTypeOfDocument,
  verifyComparisonReport,
} from '../../../tools/review-report/index.mjs';
import {
  collectKeys,
  expectOk,
  inspectPng,
  pngFrame,
  removeTree,
  revisionsOf,
  temporaryDirectory,
  writePngFile,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';

function matrix(t) {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const images = {
    frontBeforeOff: writePngFile(assets, 'frames/front-before-off.png', { tint: [210, 40, 40], width: 10, height: 8 }),
    frontAfterOff: writePngFile(assets, 'frames/front-after-off.png', { tint: [40, 210, 40], width: 10, height: 8 }),
    frontBeforeOn: writePngFile(assets, 'frames/front-before-on.png', { tint: [200, 60, 60], width: 10, height: 8 }),
    frontAfterOn: writePngFile(assets, 'frames/front-after-on.png', { tint: [60, 200, 60], width: 10, height: 8 }),
    sideBeforeOff: writePngFile(assets, 'frames/side-before-off.png', { tint: [40, 60, 210], width: 10, height: 8 }),
    sideAfterOff: writePngFile(assets, 'frames/side-after-off.png', { tint: [40, 210, 210], width: 10, height: 8 }),
    sideBeforeOn: writePngFile(assets, 'frames/side-before-on.png', { tint: [60, 80, 200], width: 10, height: 8 }),
    sideAfterOn: writePngFile(assets, 'frames/side-after-on.png', { tint: [60, 200, 200], width: 10, height: 8 }),
  };

  const frames = [
    pngFrame({ frameId: 'front-before-off', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: images.frontBeforeOff.relativePath, image: images.frontBeforeOff, conditions: { factors: { cloudEmission: 'off' } } }),
    pngFrame({ frameId: 'front-after-off', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: images.frontAfterOff.relativePath, image: images.frontAfterOff, conditions: { factors: { cloudEmission: 'off' } } }),
    pngFrame({ frameId: 'front-before-on', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: images.frontBeforeOn.relativePath, image: images.frontBeforeOn, conditions: { factors: { cloudEmission: 'on' } } }),
    pngFrame({ frameId: 'front-after-on', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: images.frontAfterOn.relativePath, image: images.frontAfterOn, conditions: { factors: { cloudEmission: 'on' } } }),
    pngFrame({ frameId: 'side-before-off', revisionId: 'rev-before', viewId: 'side', cameraId: 'cam-side', assetPath: images.sideBeforeOff.relativePath, image: images.sideBeforeOff, conditions: { factors: { cloudEmission: 'off' } } }),
    pngFrame({ frameId: 'side-after-off', revisionId: 'rev-after', viewId: 'side', cameraId: 'cam-side', assetPath: images.sideAfterOff.relativePath, image: images.sideAfterOff, conditions: { factors: { cloudEmission: 'off' } } }),
    pngFrame({ frameId: 'side-before-on', revisionId: 'rev-before', viewId: 'side', cameraId: 'cam-side', assetPath: images.sideBeforeOn.relativePath, image: images.sideBeforeOn, conditions: { factors: { cloudEmission: 'on' } } }),
    pngFrame({ frameId: 'side-after-on', revisionId: 'rev-after', viewId: 'side', cameraId: 'cam-side', assetPath: images.sideAfterOn.relativePath, image: images.sideAfterOn, conditions: { factors: { cloudEmission: 'on' } } }),
  ];

  const request = {
    requestType: 'FrameComparisonRequest',
    title: 'C14 positive one: two views, two revisions, two factor cells',
    revisions: revisionsOf('rev-before', 'rev-after'),
    views: [
      { viewId: 'front', cameraId: 'cam-front', label: '主视角' },
      { viewId: 'side', cameraId: 'cam-side', label: '侧视角' },
    ],
    frames,
  };

  return { root, assets, images, request };
}

test('C14 a real PNG fixture round-trips through the local page and the portable single file', async (t) => {
  const { root, assets, images, request } = matrix(t);

  for (const image of Object.values(images)) {
    const info = inspectPng(image.bytes);
    assert.equal(info.width, 10);
    assert.equal(info.height, 8);
    assert.deepEqual(info.chunkTypes, ['IHDR', 'IDAT', 'IEND']);
  }

  const outDir = join(root, 'out');
  const portablePath = join(root, 'transport', 'comparison.html');
  const result = await buildComparisonReport({
    input: request,
    assetRoot: assets,
    outDir,
    portableOut: portablePath,
    at: FIXED_AT,
  });
  assert.deepEqual(
    result.diagnostics.filter((entry) => entry.severityType === 'Error'),
    [],
    JSON.stringify(result.diagnostics),
  );
  const value = expectOk(result);
  assert.equal(value.summary.frameCount, 8);
  assert.equal(value.summary.packagedFrameCount, 8);
  assert.equal(value.summary.groupCount, 2);
  assert.equal(value.summary.cellCount, 4);
  assert.equal(value.summary.comparableCellCount, 4);
  assert.equal(value.summary.incomparableCellCount, 0);
  assert.equal(value.local.verification.statusType, 'Ok');
  assert.equal(value.portable.verification.statusType, 'Ok');
  assert.equal(value.portable.verification.checkedImageCount, 8);

  const portableHtml = readFileSync(portablePath, 'utf8');
  const localHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
  const manifestText = readFileSync(join(outDir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);

  // The original directory is gone; the portable file must survive on its own.
  removeTree(assets);
  assert.equal(existsSync(assets), false);
  assert.deepEqual(readdirSync(join(root, 'transport')), ['comparison.html'], 'the portable pack is one file');

  // --- self-containment ---------------------------------------------------
  assert.equal(modeTypeOfDocument(portableHtml), 'PortableSingleFile');
  assert.equal(/\bhttps?:/i.test(portableHtml), false, 'no web URL may appear in the portable file');
  assert.equal(portableHtml.includes('src="frames/'), false, 'no relative image reference may remain');
  assert.equal(portableHtml.includes('assets/'), false);
  assert.equal(portableHtml.includes('<link'), false);
  assert.equal(portableHtml.includes('url('), false);
  assert.deepEqual(findMachinePaths(portableHtml), [], 'the portable file leaks no machine path');
  assert.equal(/k[i]nd/i.test(portableHtml), false);

  // --- viewer interaction hooks -------------------------------------------
  for (const marker of [
    'id="view-select"',
    'id="factor-select"',
    'id="before-select"',
    'id="after-select"',
    'id="wipe-range"',
    'id="zoom-overlay"',
    'id="comparability-banner"',
    'id="condition-table"',
    'data-mode="wipe"',
    'data-mode="side"',
    'data-action="download"',
  ]) {
    assert.equal(portableHtml.includes(marker), true, `${marker} is missing from the portable viewer`);
  }
  const scriptMatch = /<script>\n([\s\S]*?)\n<\/script>/.exec(portableHtml);
  assert.notEqual(scriptMatch, null, 'the portable file carries one inline viewer script');
  const viewerSource = scriptMatch[1];
  assert.match(viewerSource, /setAttribute\("download"/, 'the viewer exports a single shareable image');
  assert.match(viewerSource, /--wipe-position/, 'the viewer drives the wipe slider');
  assert.match(viewerSource, /data-compare-mode/, 'the viewer switches between wipe and side-by-side');
  assert.equal(/\bfetch\s*\(/.test(viewerSource), false);

  const viewerFile = join(root, 'viewer-check.js');
  writeFileSync(viewerFile, viewerSource, 'utf8');
  execFileSync(process.execPath, ['--check', viewerFile], { stdio: ['ignore', 'ignore', 'pipe'] });

  // --- byte-exact extraction ----------------------------------------------
  const embedded = extractEmbeddedImages(portableHtml);
  assert.equal(embedded.length, 8);
  const originals = new Map(Object.values(images).map((image) => [image.sha256, image]));
  for (const image of embedded) {
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.sha256, image.declaredSha256);
    assert.equal(image.byteLength, image.declaredByteLength);
    const original = [...originals.values()].find((entry) => entry.sha256 === image.sha256);
    assert.notEqual(original, undefined, `no original matches ${image.frameId}`);
    assert.equal(Buffer.compare(image.bytes, original.bytes), 0, `${image.frameId} must be byte identical`);
    assert.equal(image.bytes.length, original.byteLength);
  }
  const totalBytes = Object.values(images).reduce((sum, image) => sum + image.byteLength, 0);

  // --- independent verification of the surviving file ---------------------
  const portableVerification = await verifyComparisonReport(portablePath);
  assert.equal(portableVerification.statusType, 'Ok', JSON.stringify(portableVerification.diagnostics));
  assert.equal(portableVerification.modeType, 'PortableSingleFile');
  assert.equal(portableVerification.checkedImageCount, 8);
  assert.equal(portableVerification.checkedBytes, totalBytes);

  const data = extractComparisonData(portableHtml);
  assert.equal(data.modeType, 'PortableSingleFile');
  assert.equal(data.cells.length, 4);
  assert.deepEqual(
    data.views.map((view) => view.viewId),
    ['front', 'side'],
  );
  assert.deepEqual(
    data.cells.map((cell) => cell.factorLabel).sort(),
    ['cloudEmission=off', 'cloudEmission=off', 'cloudEmission=on', 'cloudEmission=on'],
  );

  // --- local page ---------------------------------------------------------
  assert.equal(modeTypeOfDocument(localHtml), 'Local');
  assert.equal(localHtml.includes('data:image/'), false, 'the local page never embeds payloads');
  const localReferences = [...localHtml.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(localReferences.length, 8);
  for (const reference of localReferences) {
    assert.match(reference, /^frames\/[A-Za-z0-9._-]+\.png$/);
    assert.equal(existsSync(join(outDir, ...reference.split('/'))), true, `${reference} must exist next to the manifest`);
  }
  assert.equal(manifest.manifestType, 'ComparisonManifest');
  assert.equal(manifest.modeType, 'Local');
  assert.equal(manifest.images.length, 8);
  assert.equal(manifest.verification.statusType, 'Ok');
  assert.equal(manifest.verification.digestVerificationType, 'Verified');
  for (const entry of manifest.images) {
    assert.match(entry.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(entry.bytes > 0, true);
    assert.equal(entry.assetPath.startsWith('frames/'), true);
    assert.equal(entry.dispositionType, 'Packaged');
    assert.equal(typeof entry.conditions.colorTransform, 'string');
  }
  assert.deepEqual(findMachinePaths(manifest), []);
  assert.equal(/k[i]nd/i.test(manifestText), false);
  assert.equal(
    collectKeys(manifest).some((key) => /score/i.test(key)),
    false,
    'no field may claim an aesthetic score',
  );
  const localVerification = await verifyComparisonReport(outDir);
  assert.equal(localVerification.statusType, 'Ok', JSON.stringify(localVerification.diagnostics));
  assert.equal(localVerification.checkedBytes, totalBytes);
});
