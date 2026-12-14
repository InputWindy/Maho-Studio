import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { sha256Bytes, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { createContentStore } from '../../../host/storage/content_store.mjs';
import { sealText, temporaryRoot } from './fixtures.mjs';

const artifactPath = (root, content) => join(root, 'sha256', content.slice('sha256:'.length));
const recordPath = (root, content) => join(root, 'records', `${content.slice('sha256:'.length)}.json`);

async function withStore(t) {
  const root = temporaryRoot(t);
  const store = await createContentStore({ root });
  return { root, store };
}

async function rejectCode(promise, name, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, name);
    assert.equal(error.code, code);
    return true;
  });
}

test('C05 content store seals, deduplicates identical bytes and verifies the whole closure', async (t) => {
  const { root, store } = await withStore(t);

  const base = await sealText(store, 'base-revision', []);
  const top = await sealText(store, 'top-revision', [base.content]);
  assert.equal(base.content, sha256Utf8('base-revision'));
  assert.equal(top.dependencies.length, 1);
  assert.equal(top.dependencies[0], base.content);

  // Same bytes and same dependency set reuse the same content object.
  const reused = await sealText(store, 'top-revision', [base.content]);
  assert.deepEqual(reused, top);
  assert.equal(readdirSync(join(root, 'sha256')).length, 2, 'two content objects exist for three seals');

  const read = await store.readArtifact(top);
  assert.equal(read.bytes.toString('utf8'), 'top-revision');
  assert.equal(read.record.bytes, top.bytes);

  const closure = await store.verifyClosure(top);
  assert.equal(closure.artifacts, 2);
  assert.equal(closure.totalBytes, base.bytes + top.bytes);

  // A stream hashes exactly like a buffer.
  const streamed = await store.sealArtifact(Readable.from([Buffer.from('base-'), Buffer.from('revision')]), []);
  assert.equal(streamed.content, base.content);
  assert.equal(streamed.bytes, Buffer.byteLength('base-revision'));
});

test('C05 content store rejects a dependency set that is not canonical', async (t) => {
  const { store } = await withStore(t);
  const first = await sealText(store, 'first', []);
  const second = await sealText(store, 'second', []);
  const [lower, upper] = first.content < second.content ? [first.content, second.content] : [second.content, first.content];

  await rejectCode(store.sealArtifact(Buffer.from('x'), [upper, lower]), 'DependencySetOrder', 'content.dependency-order');
  await rejectCode(store.sealArtifact(Buffer.from('x'), [lower, lower]), 'DependencySetDuplicate', 'content.dependency-duplicate');
  await rejectCode(store.sealArtifact(Buffer.from('x'), ['not-a-digest']), 'DependencySetInvalid', 'content.dependency-set');
  await rejectCode(store.sealArtifact(Buffer.from('x'), 'nope'), 'DependencySetInvalid', 'content.dependency-set');
  await rejectCode(store.sealArtifact('a string is not bytes', []), 'ContentInputType', 'content.input');
});

test('C05 content store refuses a dependency that is missing or unverifiable before sealing', async (t) => {
  const { root, store } = await withStore(t);
  const missing = sha256Utf8('a revision that was never sealed');
  await rejectCode(store.sealArtifact(Buffer.from('x'), [missing]), 'ArtifactMissing', 'content.artifact-missing');

  const base = await sealText(store, 'base', []);
  const top = await sealText(store, 'top', [base.content]);
  // Replace the dependency bytes with the same length, so only a re-hash can see it.
  writeFileSync(artifactPath(root, base.content), 'BASE');
  await rejectCode(store.verifyClosure(top), 'ArtifactCorrupt', 'content.artifact-corrupt');
});

test('C05 content store refuses to rebind one digest to a second dependency record', async (t) => {
  const { root, store } = await withStore(t);
  const base = await sealText(store, 'base', []);
  const first = await sealText(store, 'shared-bytes', [base.content]);
  await rejectCode(
    store.sealArtifact(Buffer.from('shared-bytes'), []),
    'ArtifactDependencyConflict',
    'content.dependency-conflict',
  );
  const record = JSON.parse(readFileSync(recordPath(root, first.content), 'utf8'));
  assert.deepEqual(record.dependencies, [base.content], 'the first dependency record is unchanged');

  // Repeating the identical registration stays safe.
  assert.deepEqual(await sealText(store, 'shared-bytes', [base.content]), first);
});

test('C05 content store fails a read when the artifact is truncated by one byte', async (t) => {
  const { root, store } = await withStore(t);
  const artifact = await sealText(store, '0123456789', []);
  const path = artifactPath(root, artifact.content);
  truncateSync(path, artifact.bytes - 1);

  await rejectCode(store.readArtifact(artifact), 'ArtifactLengthMismatch', 'content.length-mismatch');
  await rejectCode(store.verifyClosure(artifact), 'ArtifactLengthMismatch', 'content.length-mismatch');
  assert.equal(statSync(path).size, artifact.bytes - 1);

  // verify: false is the explicit "do not trust the index" escape hatch: it
  // returns whatever is on disk and makes no integrity claim.
  const unverified = await store.readArtifact(artifact, { verify: false });
  assert.equal(unverified.bytes.length, artifact.bytes - 1);
});

test('C05 content store fails the closure when a dependency is replaced or its table is edited', async (t) => {
  const { root, store } = await withStore(t);
  const base = await sealText(store, 'base-bytes', []);
  const top = await sealText(store, 'top-bytes', [base.content]);

  // 1. A dependency is appended to the base record and points nowhere.
  const baseRecord = JSON.parse(readFileSync(recordPath(root, base.content), 'utf8'));
  const ghost = sha256Utf8('ghost');
  writeFileSync(recordPath(root, base.content), `${JSON.stringify({ ...baseRecord, dependencies: [ghost] }, null, 2)}\n`);
  await rejectCode(store.verifyClosure(top), 'ArtifactMissing', 'content.artifact-missing');

  // 2. Restore the base record, then drop the dependency from the top record.
  writeFileSync(recordPath(root, base.content), `${JSON.stringify(baseRecord, null, 2)}\n`);
  const topRecord = JSON.parse(readFileSync(recordPath(root, top.content), 'utf8'));
  writeFileSync(recordPath(root, top.content), `${JSON.stringify({ ...topRecord, dependencies: [] }, null, 2)}\n`);
  await rejectCode(store.verifyClosure(top), 'ArtifactRefMismatch', 'content.ref-mismatch');
  await rejectCode(store.readArtifact(top), 'ArtifactRefMismatch', 'content.ref-mismatch');
});

test('C05 content store detects a cycle in a hand-edited dependency table', async (t) => {
  const { root, store } = await withStore(t);
  const bytesA = Buffer.from('cycle-a');
  const bytesB = Buffer.from('cycle-b');
  const contentA = sha256Bytes(bytesA);
  const contentB = sha256Bytes(bytesB);
  mkdirSync(join(root, 'sha256'), { recursive: true });
  mkdirSync(join(root, 'records'), { recursive: true });
  writeFileSync(artifactPath(root, contentA), bytesA);
  writeFileSync(artifactPath(root, contentB), bytesB);
  const record = (content, bytes, dependencies) => ({
    recordType: 'ArtifactRecord',
    version: 1,
    content,
    bytes: bytes.length,
    dependencies,
  });
  writeFileSync(recordPath(root, contentA), `${JSON.stringify(record(contentA, bytesA, [contentB]), null, 2)}\n`);
  writeFileSync(recordPath(root, contentB), `${JSON.stringify(record(contentB, bytesB, [contentA]), null, 2)}\n`);

  await rejectCode(
    store.verifyClosure({ content: contentA, bytes: bytesA.length, dependencies: [contentB] }),
    'DependencyCycle',
    'content.dependency-cycle',
  );
});

test('C05 content store never overwrites an existing object', async (t) => {
  const { root, store } = await withStore(t);
  const artifact = await sealText(store, 'immutable-bytes', []);
  const path = artifactPath(root, artifact.content);
  truncateSync(path, 3);

  await rejectCode(store.sealArtifact(Buffer.from('immutable-bytes'), []), 'ArtifactBytesConflict', 'content.bytes-conflict');
  assert.equal(statSync(path).size, 3, 'the damaged object was reported, not silently replaced');

  // Same length, different bytes: the object is damaged, so it is reported and
  // never silently reused as if it still held the promised content.
  const other = await sealText(store, 'another-object');
  writeFileSync(artifactPath(root, other.content), 'x'.repeat(other.bytes));
  await rejectCode(store.sealArtifact(Buffer.from('another-object'), []), 'ArtifactCorrupt', 'content.artifact-corrupt');
  assert.equal(statSync(artifactPath(root, other.content)).size, other.bytes);

  // Digest and length expectations are checked against the bytes actually read.
  await rejectCode(
    store.sealArtifact(Buffer.from('other-bytes'), [], { expectedContent: artifact.content }),
    'ContentDigestMismatch',
    'content.digest-mismatch',
  );
  await rejectCode(
    store.sealArtifact(Buffer.from('other-bytes'), [], { expectedBytes: artifact.bytes }),
    'ContentLengthMismatch',
    'content.length-mismatch',
  );
});
