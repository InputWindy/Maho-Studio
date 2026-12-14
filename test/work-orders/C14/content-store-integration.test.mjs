import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createContentStore } from '../../../host/storage/content_store.mjs';
import {
  buildComparisonReport,
  extractEmbeddedImages,
  verifyComparisonReport,
} from '../../../tools/review-report/index.mjs';
import {
  expectOk,
  findDiagnostic,
  makePng,
  pngFrame,
  revisionsOf,
  temporaryDirectory,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';

async function sealedPair(t) {
  const root = temporaryDirectory(t);
  const storeRoot = join(root, 'content-store');
  const store = await createContentStore({ root: storeRoot });
  const before = await store.sealArtifact(makePng({ tint: [190, 30, 30] }), []);
  const after = await store.sealArtifact(makePng({ tint: [30, 190, 30] }), []);
  await store.close();
  return { root, storeRoot, before, after };
}

function requestOf({ before, after }) {
  return {
    requestType: 'FrameComparisonRequest',
    title: 'C14 positive two: frames read from the immutable content store',
    revisions: revisionsOf('rev-before', 'rev-after'),
    views: [{ viewId: 'front', cameraId: 'cam-front', label: '主视角' }],
    frames: [
      pngFrame({
        frameId: 'stored-before',
        revisionId: 'rev-before',
        viewId: 'front',
        cameraId: 'cam-front',
        image: { byteLength: before.bytes, sha256: before.content },
        content: before.content,
        extra: {
          sourceType: 'ContentStore',
          content: before.content,
          dependencies: before.dependencies,
          bytes: before.bytes,
          sha256: before.content,
          mimeType: 'image/png',
          assetPath: undefined,
        },
      }),
      pngFrame({
        frameId: 'stored-after',
        revisionId: 'rev-after',
        viewId: 'front',
        cameraId: 'cam-front',
        image: { byteLength: after.bytes, sha256: after.content },
        content: after.content,
        extra: {
          sourceType: 'ContentStore',
          content: after.content,
          dependencies: after.dependencies,
          bytes: after.bytes,
          sha256: after.content,
          mimeType: 'image/png',
          assetPath: undefined,
        },
      }),
    ],
  };
}

test('C14 frames sealed by the C05 content store keep their revision and digest', async (t) => {
  const { root, storeRoot, before, after } = await sealedPair(t);
  const outDir = join(root, 'out');
  const portablePath = join(root, 'transport', 'stored.html');

  const result = await buildComparisonReport({
    input: requestOf({ before, after }),
    storeRoot,
    outDir,
    portableOut: portablePath,
    at: FIXED_AT,
  });
  const value = expectOk(result);
  assert.equal(value.summary.packagedFrameCount, 2);

  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  const stored = new Map(manifest.images.map((entry) => [entry.frameId, entry]));
  assert.equal(stored.get('stored-before').sha256, before.content);
  assert.equal(stored.get('stored-before').bytes, before.bytes);
  assert.equal(stored.get('stored-before').revisionId, 'rev-before');
  assert.equal(stored.get('stored-after').sha256, after.content);
  assert.equal(stored.get('stored-after').bytes, after.bytes);
  assert.equal(stored.get('stored-after').revisionId, 'rev-after');

  // The bytes on disk are the sealed bytes, verified again by digest.
  const copied = readFileSync(join(outDir, ...stored.get('stored-before').assetPath.split('/')));
  assert.equal(copied.length, before.bytes);
  const verification = await verifyComparisonReport(outDir);
  assert.equal(verification.statusType, 'Ok', JSON.stringify(verification.diagnostics));

  const embedded = extractEmbeddedImages(readFileSync(portablePath, 'utf8'));
  assert.deepEqual(
    embedded.map((image) => image.sha256).sort(),
    [before.content, after.content].sort(),
  );

  // An already-open store can be injected instead of a root.
  const injectedStore = await createContentStore({ root: storeRoot });
  t.after(() => injectedStore.close());
  const injected = await buildComparisonReport({
    input: requestOf({ before, after }),
    contentStore: injectedStore,
    outDir: join(root, 'out-injected'),
    at: FIXED_AT,
  });
  expectOk(injected);
});

test('C14 the build refuses bytes that no longer match the sealed digest', async (t) => {
  const { root, storeRoot, before, after } = await sealedPair(t);
  const artifactPath = join(storeRoot, 'sha256', before.content.slice('sha256:'.length));
  const original = readFileSync(artifactPath);
  writeFileSync(artifactPath, original.subarray(0, original.length - 3));

  const result = await buildComparisonReport({
    input: requestOf({ before, after }),
    storeRoot,
    outDir: join(root, 'out-truncated'),
    portableOut: join(root, 'transport', 'truncated.html'),
    at: FIXED_AT,
  });
  assert.equal(result.statusType, 'Rejected');
  const diagnostic = findDiagnostic(result, 'report.asset-store');
  assert.notEqual(diagnostic, null, JSON.stringify(result.diagnostics));
  assert.equal(diagnostic.severityType, 'Error');
  assert.equal(result.value.local, null);
  assert.equal(result.value.portable, null);

  unlinkSync(artifactPath);
  const missing = await buildComparisonReport({
    input: requestOf({ before, after }),
    storeRoot,
    outDir: join(root, 'out-missing'),
    at: FIXED_AT,
  });
  assert.equal(missing.statusType, 'Rejected');
  assert.notEqual(findDiagnostic(missing, 'report.asset-store'), null);
});
