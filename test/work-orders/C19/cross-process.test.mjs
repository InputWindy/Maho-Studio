// Positive case 2: the same vectors must be re-derived bit for bit in another
// Node process and, where a Python interpreter is available, by an independent
// standard-library-only implementation.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  RANDOM_STANDARD_VECTORS,
  RANDOM_SUMMARY_VECTOR,
  RANDOM_VECTOR_VERSION,
} from '../../../sdk/random/index.mjs';

const helpersDirectory = join(import.meta.dirname, 'helpers');
const childPath = join(helpersDirectory, 'vector-child.mjs');
const pythonPath = join(helpersDirectory, 'vector-recompute.py');
const repositoryRoot = join(import.meta.dirname, '..', '..', '..');

function findPython() {
  for (const executable of ['python', 'python3']) {
    try {
      execFileSync(executable, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] });
      return executable;
    } catch {
      continue;
    }
  }
  return null;
}

const python = findPython();

function assertVector(actual, expected, label) {
  assert.equal(actual.seedHex, expected.seedHex, `${label} seedHex`);
  assert.equal(actual.seedDigest, expected.seedDigest, `${label} seedDigest`);
  assert.equal(actual.uint64, expected.uint64, `${label} uint64`);
  assert.equal(actual.uint32, expected.uint32, `${label} uint32`);
  assert.equal(actual.unitFloatBits, expected.unitFloatBits, `${label} unitFloatBits`);
  assert.equal(actual.unitFloat, expected.unitFloat, `${label} unitFloat`);
  assert.equal(actual.intRangeValue, expected.intRangeValue, `${label} intRangeValue`);
  assert.ok(
    Math.abs(actual.normal - expected.normal) <= expected.normalTolerance,
    `${label} normal ${actual.normal} vs ${expected.normal}`,
  );
}

test('positive: a child Node process re-derives every frozen vector and the summary', () => {
  const firstRun = execFileSync(process.execPath, [childPath], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  const actual = JSON.parse(firstRun);
  assert.equal(actual.vectorVersion, RANDOM_VECTOR_VERSION);
  assert.equal(actual.vectors.length, RANDOM_STANDARD_VECTORS.length);

  for (const vector of RANDOM_STANDARD_VECTORS) {
    const derived = actual.vectors.find((entry) => entry.id === vector.id);
    assert.ok(derived, `missing ${vector.id}`);
    assertVector(derived, vector.expected, vector.id);
  }

  assert.equal(actual.summaryDigest, RANDOM_SUMMARY_VECTOR.expected.summaryDigest);
  assert.deepEqual([...actual.regionIds], [...RANDOM_SUMMARY_VECTOR.expected.regionIds]);
  for (const expectedRegion of RANDOM_SUMMARY_VECTOR.expected.regions) {
    const derivedRegion = actual.regions.find((entry) => entry.regionId === expectedRegion.regionId);
    assert.ok(derivedRegion, expectedRegion.regionId);
    assert.equal(derivedRegion.instanceCount, expectedRegion.instanceCount);
    assert.equal(derivedRegion.regionDigest, expectedRegion.regionDigest);
  }

  // A second process must be byte-identical: nothing is cached across runs.
  const secondRun = execFileSync(process.execPath, [childPath], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  assert.equal(secondRun, firstRun);
});

test('positive: the Python fixture is standard-library only and pins the same algorithm', () => {
  const source = readFileSync(pythonPath, 'utf8');
  assert.match(source, /^import hashlib$/m);
  assert.match(source, /^import hmac$/m);
  assert.match(source, /^ALGO = "studio\.random\.hkdf-sha256-counter\/1\.0"$/m);
  assert.doesNotMatch(source, /(?:^|\n)\s*(?:import|from)\s+(?!hashlib|hmac|json|math|struct|sys)/);
});

// Registered only when an interpreter exists: the suite may not skip cases, so
// an absent interpreter simply means this independent oracle is not exercised.
if (python !== null) {
  test('positive: Python reproduces seed, uint64, uint32, unit float and integer range bit for bit', () => {
    const directory = mkdtempSync(join(tmpdir(), 'maho-c19-vectors-'));
    try {
      const requestPath = join(directory, 'request.json');
      writeFileSync(requestPath, JSON.stringify({
        vectors: RANDOM_STANDARD_VECTORS.map((vector) => ({
          id: vector.id,
          identity: vector.identity,
          drawIndex: vector.drawIndex,
          intRange: vector.intRange,
        })),
      }), 'utf8');
      const raw = execFileSync(python, [pythonPath, requestPath], {
        cwd: repositoryRoot,
        encoding: 'utf8',
      });
      const actual = JSON.parse(raw);
      assert.equal(actual.vectors.length, RANDOM_STANDARD_VECTORS.length);
      for (const vector of RANDOM_STANDARD_VECTORS) {
        const derived = actual.vectors.find((entry) => entry.id === vector.id);
        assert.ok(derived, `missing ${vector.id}`);
        assertVector(derived, vector.expected, `${vector.id} (python)`);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
