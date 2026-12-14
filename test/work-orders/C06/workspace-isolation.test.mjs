// C06 - isolated write sets, path safety, baseline protection and candidate
// sealing. These cases exercise the host isolation port on the real filesystem
// under the platform temporary directory.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertOk,
  assertRejected,
  bytesDigest,
  createFixture,
  createWorkspace,
  makeSources,
  mountCandidate,
  sealWorkspace,
} from './harness.mjs';

test('an attempt workspace copies every protected original and records its SHA-256', () => {
  const fixture = createFixture();
  try {
    const baseline = makeSources(fixture, 'shared', {
      'scene/tree.json': '{"branches":3}\n',
      'scene/rock.json': '{"mass":7}\n',
    });
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline,
    });
    assert.equal(workspace.attemptId, 'attempt-a');
    assert.equal(workspace.originals.length, 2);
    for (const original of workspace.originals) {
      const bytes = readFileSync(original.sourcePath);
      assert.equal(original.digest, bytesDigest(bytes));
      assert.equal(original.bytes, bytes.length);
    }
    // The snapshot and the working copy both hold the original bytes.
    for (const entry of baseline) {
      const parts = entry.relativePath.split('/');
      assert.equal(
        readFileSync(join(workspace.baselinePath, ...parts), 'utf8'),
        readFileSync(entry.sourcePath, 'utf8'),
      );
      assert.equal(
        readFileSync(join(workspace.workPath, ...parts), 'utf8'),
        readFileSync(entry.sourcePath, 'utf8'),
      );
    }
    assertOk(fixture.isolation.verifyOriginals(workspace));
    assert.deepEqual(fixture.isolation.listFiles(workspace).value.map((entry) => entry.path), [
      'scene/rock.json',
      'scene/tree.json',
    ]);
  } finally {
    fixture.dispose();
  }
});

test('writes stay inside the declared allowed write set and inside safe relative paths', () => {
  const fixture = createFixture();
  try {
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates', 'notes.md'],
      baseline: makeSources(fixture, 'shared', { 'scene/tree.json': '{"branches":3}\n' }),
    });
    assertOk(fixture.isolation.writeFile(workspace, 'candidates/tree.json', '{"branches":4}\n'));
    assertOk(fixture.isolation.writeFile(workspace, 'notes.md', 'only the crown changed\n'));
    assertRejected(
      fixture.isolation.writeFile(workspace, 'scene/tree.json', '{}'),
      'isolation.path-not-allowed',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, '../attempt-b/work/x.json', '{}'),
      'isolation.path-traversal',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, '/outside/x.json', '{}'),
      'isolation.path-absolute',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, 'candidates\\tree.json', '{}'),
      'isolation.path-separator',
    );
    const driveRelative = ['C', 'candidates', 'tree.json'].join(':');
    assertRejected(
      fixture.isolation.writeFile(workspace, driveRelative, '{}'),
      'isolation.path-drive',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, 'candidates//tree.json', '{}'),
      'isolation.path-empty-segment',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, 'candidates/CON', '{}'),
      'isolation.path-reserved',
    );
    assertRejected(
      fixture.isolation.writeFile(workspace, 'candidates/x\u0000y.json', '{}'),
      'isolation.path-null',
    );
    assertRejected(
      fixture.isolation.readFile(workspace, '../../outside.json'),
      'isolation.path-traversal',
    );
  } finally {
    fixture.dispose();
  }
});

test('a junction inside the writable tree is refused instead of followed', () => {
  const fixture = createFixture();
  try {
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
    });
    const outside = join(fixture.container, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(workspace.workPath, 'candidates'), 'junction');
    assertRejected(
      fixture.isolation.writeFile(workspace, 'candidates/tree.json', '{}'),
      'isolation.symlink-escape',
    );
    assertRejected(fixture.isolation.sealCandidate(workspace), 'isolation.symlink-escape');
  } finally {
    fixture.dispose();
  }
});

test('sealing records an immutable manifest, per-file digests and a change set', () => {
  const fixture = createFixture();
  try {
    const baseline = makeSources(fixture, 'shared', { 'scene/tree.json': '{"branches":3}\n' });
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates', 'scene/tree.json'],
      baseline,
    });
    assertOk(fixture.isolation.writeFile(workspace, 'candidates/tree.json', '{"branches":4}\n'));
    assertOk(fixture.isolation.writeFile(workspace, 'candidates/new.json', '{}\n'));
    assertOk(fixture.isolation.writeFile(workspace, 'scene/tree.json', '{"branches":5}\n'));
    const seal = sealWorkspace(fixture, workspace);

    assert.equal(seal.sealed, true);
    assert.equal(seal.sealedAt, fixture.clock.iso());
    assert.deepEqual(seal.allowedWritePaths, ['candidates', 'scene/tree.json']);
    assert.deepEqual(seal.files.map((entry) => entry.path), [
      'candidates/new.json',
      'candidates/tree.json',
      'scene/tree.json',
    ]);
    assert.deepEqual(seal.baseline.map((entry) => entry.path), ['scene/tree.json']);
    assert.deepEqual(seal.changeSet.map((entry) => [entry.path, entry.changeType]), [
      ['candidates/new.json', 'Added'],
      ['candidates/tree.json', 'Added'],
      ['scene/tree.json', 'Modified'],
    ]);
    assert.equal(seal.changeSet[2].before, bytesDigest('{"branches":3}\n'));
    assert.equal(seal.changeSet[2].after, bytesDigest('{"branches":5}\n'));
    assert.deepEqual(seal.changedPaths, [
      'candidates/new.json',
      'candidates/tree.json',
      'scene/tree.json',
    ]);
    assert.match(seal.manifestDigest, /^sha256:[0-9a-f]{64}$/);
    assert.match(seal.changeSetDigest, /^sha256:[0-9a-f]{64}$/);
    assertOk(fixture.isolation.verifySeal(seal));
  } finally {
    fixture.dispose();
  }
});

test('writes behind the module back are still refused when the candidate is sealed', () => {
  const fixture = createFixture();
  try {
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: makeSources(fixture, 'shared', { 'scene/tree.json': '{"branches":3}\n' }),
    });
    writeFileSync(join(workspace.workPath, 'scene', 'tree.json'), '{"branches":99}\n');
    const modified = assertRejected(
      fixture.isolation.sealCandidate(workspace),
      'isolation.outside-writes',
    );
    assert.match(modified.diagnostics[0].message, /scene\/tree\.json/);

    writeFileSync(join(workspace.workPath, 'scene', 'tree.json'), '{"branches":3}\n');
    writeFileSync(join(workspace.workPath, 'scene', 'extra.json'), '{}\n');
    assertRejected(fixture.isolation.sealCandidate(workspace), 'isolation.outside-writes');
  } finally {
    fixture.dispose();
  }
});

test('a candidate modified after sealing is refused, and an unsealed record is refused', () => {
  const fixture = createFixture();
  try {
    const { workspace, seal } = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
      files: { 'candidates/tree.json': '{"branches":4}\n' },
    });
    assertOk(fixture.isolation.verifySeal(seal));
    writeFileSync(join(workspace.workPath, 'candidates', 'tree.json'), '{"branches":40}\n');
    assertRejected(fixture.isolation.verifySeal(seal), 'candidate.tampered');

    assertRejected(
      fixture.isolation.verifySeal({ ...seal, sealed: false }),
      'candidate.unsealed',
    );
    assertRejected(
      fixture.isolation.verifySeal({ ...seal, attemptId: 'attempt-absent' }),
      'candidate.workspace-missing',
    );
  } finally {
    fixture.dispose();
  }
});

test('a deletion inside the allowed write set becomes a Removed change entry', () => {
  const fixture = createFixture();
  try {
    const baseline = makeSources(fixture, 'shared', { 'candidates/old.json': '{}\n', 'scene/tree.json': 'x\n' });
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline,
    });
    assertRejected(fixture.isolation.removeFile(workspace, 'scene/tree.json'), 'isolation.path-not-allowed');
    assertOk(fixture.isolation.removeFile(workspace, 'candidates/old.json'));
    const seal = sealWorkspace(fixture, workspace);
    assert.deepEqual(seal.changeSet, [{
      path: 'candidates/old.json',
      changeType: 'Removed',
      before: bytesDigest('{}\n'),
      after: null,
    }]);
    assert.deepEqual(seal.changedPaths, ['candidates/old.json']);
    assert.equal(seal.files.length, 1);
    assert.equal(seal.files[0].path, 'scene/tree.json');
  } finally {
    fixture.dispose();
  }
});

test('two parallel write sets deliver without disturbing the protected originals', () => {
  const fixture = createFixture();
  try {
    const baseline = makeSources(fixture, 'shared', {
      'scene/tree.json': 'original-tree\n',
      'scene/guard.json': 'original-guard\n',
    });
    const before = baseline.map((entry) => bytesDigest(readFileSync(entry.sourcePath)));
    const first = mountCandidate(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline,
      files: { 'candidates/a.json': 'crown from A\n' },
    });
    const second = mountCandidate(fixture, {
      attemptId: 'attempt-b',
      allowedWritePaths: ['candidates'],
      baseline,
      files: { 'candidates/b.json': 'crown from B\n' },
    });
    assertOk(fixture.isolation.verifySeal(first.seal));
    assertOk(fixture.isolation.verifySeal(second.seal));
    assert.deepEqual(first.seal.changedPaths, ['candidates/a.json']);
    assert.deepEqual(second.seal.changedPaths, ['candidates/b.json']);
    assert.deepEqual(
      baseline.map((entry) => bytesDigest(readFileSync(entry.sourcePath))),
      before,
    );
    const digestOf = (seal) => seal.baseline.find((entry) => entry.path === 'scene/tree.json').digest;
    assert.equal(digestOf(first.seal), digestOf(second.seal));
    assert.equal(digestOf(first.seal), before[0]);
  } finally {
    fixture.dispose();
  }
});

test('a protected original changed while the attempt runs blocks the seal', () => {
  const fixture = createFixture();
  try {
    const baseline = makeSources(fixture, 'shared', { 'scene/tree.json': '{"branches":3}\n' });
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline,
    });
    assertOk(fixture.isolation.writeFile(workspace, 'candidates/tree.json', '{}\n'));
    writeFileSync(baseline[0].sourcePath, '{"branches":0}\n');
    assertRejected(fixture.isolation.verifyOriginals(workspace), 'isolation.original-modified');
    assertRejected(fixture.isolation.sealCandidate(workspace), 'isolation.original-modified');
  } finally {
    fixture.dispose();
  }
});

test('a second workspace for the same attempt is refused and disposal stays inside the root', () => {
  const fixture = createFixture();
  try {
    const workspace = createWorkspace(fixture, {
      attemptId: 'attempt-a',
      allowedWritePaths: ['candidates'],
      baseline: [],
    });
    assertRejected(
      fixture.isolation.createWorkspace({ attemptId: 'attempt-a', allowedWritePaths: [], baseline: [] }),
      'isolation.attempt-exists',
    );
    assertRejected(
      fixture.isolation.disposeWorkspace({ ...workspace, rootPath: fixture.container }),
      'isolation.workspace-mismatch',
    );
    assertOk(fixture.isolation.disposeWorkspace(workspace));
  } finally {
    fixture.dispose();
  }
});
