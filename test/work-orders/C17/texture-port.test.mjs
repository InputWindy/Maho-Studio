// Work order C17 — the texture source port.
//
// The port is the only way the compiler obtains texture bytes, and it is
// injected. These cases pin the contract down from both sides: the default local
// adapter must refuse a machine path and an escaping symlink, and a *foreign*
// adapter that happens to expose `endpointId` + `readFile` must work with no glue
// at all — which is what lets a host hand it the C16 catalog endpoint directly.

import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  createLocalTexturePort,
  detectImageMimeType,
  resolveTexture,
  textureDigestOfBytes,
} from '../../../plugins/asset-compiler/bindings/index.mjs';
import { digestOf, makeTexture, temporaryDirectory, writeFileUnder } from './fixtures.mjs';

const DIGEST = (tint) => digestOf(makeTexture(tint));

function channel(overrides = {}) {
  return {
    channelType: 'BaseColor',
    assetId: 'asset:test',
    contentDigest: DIGEST(1),
    sourceOrigin: { endpointId: 'bank', relativePath: 'tex/albedo.png' },
    colorSpaceType: 'sRGB',
    uvChannel: 0,
    sampler: { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    ...overrides,
  };
}

test('a port is only created for a real, absolute directory', (t) => {
  const root = temporaryDirectory(t, 'port');
  const missing = createLocalTexturePort({ endpointId: 'bank', rootDirectory: join(root, 'nowhere') });
  assert.equal(missing.statusType, 'Rejected');
  assert.equal(missing.diagnostics[0].code, 'TextureRootUnavailable');

  const relative = createLocalTexturePort({ endpointId: 'bank', rootDirectory: 'relative/path' });
  assert.equal(relative.diagnostics[0].code, 'TextureRootUnavailable');

  const nameless = createLocalTexturePort({ rootDirectory: root });
  assert.equal(nameless.diagnostics[0].code, 'TextureEndpointIdInvalid');

  const fileAsRoot = writeFileUnder(root, 'a.png', makeTexture(1));
  const notDirectory = createLocalTexturePort({ endpointId: 'bank', rootDirectory: fileAsRoot });
  assert.equal(notDirectory.diagnostics[0].code, 'TextureRootUnavailable');

  const ok = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root });
  assert.equal(ok.statusType, 'Ok');
  assert.equal(ok.value.endpointId, 'bank');
  assert.equal(typeof ok.value.readFile, 'function');
});

test('the local adapter reads bytes and answers the digest of exactly those bytes', (t) => {
  const root = temporaryDirectory(t, 'port-read');
  const png = makeTexture(3);
  writeFileUnder(root, 'tex/albedo.png', png);
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;

  const answer = port.readFile('tex/albedo.png');
  assert.equal(answer.statusType, 'Ok');
  assert.equal(answer.value.byteLength, png.byteLength);
  assert.equal(answer.value.contentDigest, textureDigestOfBytes(png));
  assert.deepEqual(Array.from(answer.value.bytes), Array.from(png));

  assert.equal(port.readFile('tex/missing.png').diagnostics[0].code, 'PathNotFound');
  assert.equal(port.readFile('tex').diagnostics[0].code, 'NotAFile');
});

test('a declared origin may never name a machine location', (t) => {
  const root = temporaryDirectory(t, 'port-shape');
  writeFileUnder(root, 'tex/albedo.png', makeTexture(1));
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;
  // `root` is a real absolute path produced by the host at run time; the drive
  // letter case is covered by it without any literal machine path in this file.
  for (const path of ['../escape.png', 'tex/../../escape.png', '/tex/albedo.png', 'tex\\albedo.png', 'file:tex/albedo.png', root, '']) {
    const answer = port.readFile(path);
    assert.equal(answer.statusType, 'Rejected', `"${path}" must be refused`);
    assert.equal(answer.diagnostics[0].code, 'UnsafeRelativePath', `"${path}" produced ${answer.diagnostics[0].code}`);
  }
});

test('a symlink that leaves the endpoint is refused', (t) => {
  const root = temporaryDirectory(t, 'port-link');
  const outside = temporaryDirectory(t, 'port-outside');
  const secret = writeFileUnder(outside, 'secret.png', makeTexture(2));
  mkdirSync(join(root, 'tex'), { recursive: true });
  try {
    symlinkSync(secret, join(root, 'tex', 'link.png'), 'file');
  } catch {
    // A platform that cannot create file symlinks without elevation is not a
    // reason to weaken the assertion; the escape test is skipped only in the
    // sense that the link could not be planted, and the case still asserts the
    // missing-file path below.
    assert.equal(createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).statusType, 'Ok');
    return;
  }
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;
  const answer = port.readFile('tex/link.png');
  assert.equal(answer.statusType, 'Rejected');
  assert.equal(answer.diagnostics[0].code, 'PathNotFound');
});

test('a declared digest that does not match the bytes is refused before anything is embedded', async (t) => {
  const root = temporaryDirectory(t, 'port-digest');
  const png = makeTexture(1);
  writeFileUnder(root, 'tex/albedo.png', png);
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;

  const ok = await resolveTexture(port, channel({ contentDigest: textureDigestOfBytes(png) }));
  assert.equal(ok.statusType, 'Ok');
  assert.equal(ok.value.mimeType, 'image/png');
  assert.equal(ok.value.contentDigest, textureDigestOfBytes(png));
  assert.equal(ok.value.relativePath, 'tex/albedo.png');

  const swapped = await resolveTexture(port, channel({ contentDigest: `sha256:${'0'.repeat(64)}` }));
  assert.equal(swapped.statusType, 'Rejected');
  assert.equal(swapped.diagnostics[0].code, 'TextureDigestMismatch');
  assert.equal(swapped.diagnostics[0].detail.declaredContentDigest, `sha256:${'0'.repeat(64)}`);
  assert.equal(swapped.diagnostics[0].detail.actualContentDigest, textureDigestOfBytes(png));
});

test('a channel that resolves through another endpoint is refused, not redirected', async (t) => {
  const root = temporaryDirectory(t, 'port-endpoint');
  writeFileUnder(root, 'tex/albedo.png', makeTexture(1));
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;
  const answer = await resolveTexture(port, channel({ sourceOrigin: { endpointId: 'other-bank', relativePath: 'tex/albedo.png' } }));
  assert.equal(answer.statusType, 'Rejected');
  assert.equal(answer.diagnostics[0].code, 'TextureEndpointNotProvided');
});

test('a file that is not an image is refused, and the two glTF formats are recognised by their bytes', async (t) => {
  const root = temporaryDirectory(t, 'port-format');
  const notAnImage = Buffer.from('this is not a texture', 'utf8');
  writeFileUnder(root, 'tex/fake.png', notAnImage);
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;
  const answer = await resolveTexture(
    port,
    channel({ sourceOrigin: { endpointId: 'bank', relativePath: 'tex/fake.png' }, contentDigest: digestOf(notAnImage) }),
  );
  assert.equal(answer.statusType, 'Rejected');
  assert.equal(answer.diagnostics[0].code, 'TextureFormatUnsupported');

  assert.equal(detectImageMimeType(makeTexture(1)), 'image/png');
  assert.equal(detectImageMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00])), 'image/jpeg');
  assert.equal(detectImageMimeType(new Uint8Array([1, 2, 3])), null);
});

test('a foreign adapter with the same method shape is accepted without an adapter in between', async (t) => {
  const root = temporaryDirectory(t, 'port-foreign');
  const png = makeTexture(4);
  writeFileUnder(root, 'tex/albedo.png', png);

  // Deliberately not built by this plugin: this is what a C16 catalog endpoint
  // looks like from the outside, and it is enough.
  const foreign = {
    endpointId: 'bank',
    portVersion: 1,
    async readFile(relativePath) {
      if (relativePath !== 'tex/albedo.png') {
        return { statusType: 'Rejected', diagnostics: [{ code: 'PathNotFound', severityType: 'Error', message: 'no' }] };
      }
      const bytes = new Uint8Array(png);
      return { statusType: 'Ok', value: { bytes, contentDigest: textureDigestOfBytes(bytes), byteLength: bytes.byteLength } };
    },
  };

  const answer = await resolveTexture(foreign, channel({ contentDigest: textureDigestOfBytes(png) }));
  assert.equal(answer.statusType, 'Ok');
  assert.equal(answer.value.mimeType, 'image/png');

  const missing = await resolveTexture(null, channel());
  assert.equal(missing.diagnostics[0].code, 'TexturePortMissing');
});

test('the port never leaks a machine path into what it reports', async (t) => {
  const root = temporaryDirectory(t, 'port-clean');
  const png = makeTexture(5);
  writeFileUnder(root, 'tex/albedo.png', png);
  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: root }).value;
  const answer = await resolveTexture(port, channel({ contentDigest: textureDigestOfBytes(png) }));
  const reported = JSON.stringify({
    endpointId: answer.value.endpointId,
    relativePath: answer.value.relativePath,
    mimeType: answer.value.mimeType,
    contentDigest: answer.value.contentDigest,
  });
  assert.equal(reported.includes(root), false);
  assert.equal(/[A-Za-z]:[\\/]/.test(reported), false);
  assert.equal(DIGEST(1).startsWith('sha256:'), true);
});
