/**
 * C23 — command line surface.
 *
 * The CLI must expose the same read-only checks as the library, keep the report
 * digest stable no matter how the manifests are ordered on disk, and separate
 * "the run passed" from "the command line was wrong" through its exit code.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { aggregateMetrics } from '../../../tools/learning-artifacts/index.mjs';
import {
  buildComparablePair,
  cloneManifest,
  createTempRoot,
  summarizeFixtureCost,
  withUnknownCost,
  writeContents,
  writeJsonFile,
} from './fixtures.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const cliPath = path.join(repoRoot, 'tools', 'learning-artifacts', 'cli.mjs');

let cliRunCounter = 0;

/**
 * Run the CLI with its output redirected to temporary files.
 *
 * Redirecting to files instead of capturing pipes keeps the test independent of
 * the hosting environment's stdio restrictions.
 */
function runCli(args) {
  cliRunCounter += 1;
  const stdoutFile = path.join(os.tmpdir(), `dsh-c23-cli-out-${process.pid}-${cliRunCounter}.txt`);
  const stderrFile = path.join(os.tmpdir(), `dsh-c23-cli-err-${process.pid}-${cliRunCounter}.txt`);
  const stdoutDescriptor = fs.openSync(stdoutFile, 'w');
  const stderrDescriptor = fs.openSync(stderrFile, 'w');
  let result;
  try {
    result = spawnSync(process.execPath, [cliPath, ...args], {
      stdio: ['ignore', stdoutDescriptor, stderrDescriptor],
      encoding: 'utf8',
    });
  } finally {
    fs.closeSync(stdoutDescriptor);
    fs.closeSync(stderrDescriptor);
  }
  const stdout = fs.readFileSync(stdoutFile, 'utf8');
  const stderr = fs.readFileSync(stderrFile, 'utf8');
  fs.rmSync(stdoutFile, { force: true });
  fs.rmSync(stderrFile, { force: true });
  return { status: result.status, stdout, stderr };
}

/** Relative-path plus content listing used to prove the run wrote nothing. */
function treeListing(root) {
  const lines = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else lines.push(`${relative} ${fs.readFileSync(absolute).toString('base64')}`);
    }
  };
  walk(root, '');
  return lines.join('\n');
}

function writeManifestFiles(root, fixtures) {
  const filePaths = [];
  for (const fixture of fixtures) {
    const filePath = path.join(root, `${fixture.manifest.experimentId}.json`);
    writeJsonFile(filePath, fixture.manifest);
    filePaths.push(filePath);
  }
  return filePaths;
}

function codesOf(payload) {
  const codes = new Set();
  for (const verification of payload.verifications) {
    for (const entry of verification.diagnostics) codes.add(entry.code);
  }
  if (payload.aggregation !== null) {
    for (const entry of payload.aggregation.diagnostics) codes.add(entry.code);
  }
  return codes;
}

test('the CLI verifies two manifests, aggregates them and reports the same digest as the library', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'cli-basic');
  const [alphaFile, betaFile] = writeManifestFiles(root, [pair.alpha, pair.beta]);

  const run = runCli(['--manifests', alphaFile, '--manifests', betaFile, '--json']);
  assert.equal(run.status, 0, run.stderr);

  const payload = JSON.parse(run.stdout);
  assert.equal(payload.payloadSchemaVersion, 1);
  assert.equal(payload.verifications.length, 2);
  assert.ok(payload.verifications.every((verification) => verification.statusType === 'Passed'));
  assert.ok(payload.verifications.every((verification) => verification.fileVerificationType === 'IndexOnlyUnverified'));
  assert.equal(payload.aggregation.statusType, 'Passed');
  assert.equal(payload.aggregation.aggregate.cost.totalCostMicros, 10750);
  assert.deepEqual(payload.aggregation.aggregate.denominators, {
    totalCount: 12,
    successCount: 4,
    failedCount: 2,
    timeoutCount: 2,
    refusedCount: 2,
    errorCount: 2,
    nonSuccessCount: 8,
  });

  const libraryReport = aggregateMetrics([pair.alpha.manifest, pair.beta.manifest]);
  assert.equal(payload.aggregation.reportDigest, libraryReport.reportDigest);
});

test('the report digest does not depend on manifest file order or on file creation order', async (t) => {
  const pair = buildComparablePair();
  const forwardRoot = createTempRoot(t, 'cli-order-forward');
  const backwardRoot = createTempRoot(t, 'cli-order-backward');
  const forwardFiles = writeManifestFiles(forwardRoot, [pair.alpha, pair.beta]);
  const backwardFiles = writeManifestFiles(backwardRoot, [pair.beta, pair.alpha]);

  const forward = runCli(['--manifests', forwardFiles[0], '--manifests', forwardFiles[1], '--json']);
  const swapped = runCli(['--manifests', backwardFiles[0], '--manifests', backwardFiles[1], '--json']);
  const directory = runCli(['--manifests', backwardRoot, '--json']);

  assert.equal(forward.status, 0, forward.stderr);
  assert.equal(swapped.status, 0, swapped.stderr);
  assert.equal(directory.status, 0, directory.stderr);

  const forwardDigest = JSON.parse(forward.stdout).aggregation.reportDigest;
  assert.equal(JSON.parse(swapped.stdout).aggregation.reportDigest, forwardDigest);
  assert.equal(JSON.parse(directory.stdout).aggregation.reportDigest, forwardDigest);
});

test('the CLI verifies bytes when an artifact root is supplied and reports it', async (t) => {
  const pair = buildComparablePair();
  const manifestRoot = createTempRoot(t, 'cli-bytes-manifests');
  const artifactRoot = createTempRoot(t, 'cli-bytes-artifacts');
  writeContents(artifactRoot, pair.alpha.contents);
  const [alphaFile] = writeManifestFiles(manifestRoot, [pair.alpha]);

  const run = runCli(['--manifests', alphaFile, '--artifacts-root', artifactRoot, '--json']);
  assert.equal(run.status, 0, run.stderr);

  const payload = JSON.parse(run.stdout);
  assert.equal(payload.verifyModeType, 'FullByteVerification');
  assert.equal(payload.verifications[0].fileVerificationType, 'ByteVerified');
  assert.deepEqual(payload.verifications[0].unverifiedScope, []);
  assert.ok(payload.verifications[0].artifacts.every((artifact) => artifact.verificationType === 'ByteVerified'));
});

test('the CLI exits 1 when a declared byte no longer matches, and writes nothing', async (t) => {
  const pair = buildComparablePair();
  const manifestRoot = createTempRoot(t, 'cli-tamper-manifests');
  const artifactRoot = createTempRoot(t, 'cli-tamper-artifacts');
  writeContents(artifactRoot, pair.alpha.contents);
  const [alphaFile] = writeManifestFiles(manifestRoot, [pair.alpha]);

  const target = path.join(artifactRoot, 'weights', 'base-model-default.safetensors');
  const bytes = fs.readFileSync(target);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(target, bytes);
  const tampered = `${treeListing(manifestRoot)}\n--\n${treeListing(artifactRoot)}`;

  const run = runCli(['--manifests', alphaFile, '--artifacts-root', artifactRoot, '--json']);
  assert.equal(run.status, 1);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.verifications[0].statusType, 'Rejected');
  assert.equal(payload.verifications[0].fileVerificationType, 'VerificationFailed');
  assert.ok(codesOf(payload).has('ArtifactFileDigestMismatch'));

  const after = `${treeListing(manifestRoot)}\n--\n${treeListing(artifactRoot)}`;
  assert.equal(after, tampered, 'the verifier must not modify the manifests or the artifact tree');
});

test('the CLI compares two manifests and refuses a comparison of incomparable runs', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'cli-compare');
  const [alphaFile, betaFile] = writeManifestFiles(root, [pair.alpha, pair.beta]);

  const comparable = runCli(['--manifests', alphaFile, '--manifests', betaFile, '--compare', '--json']);
  assert.equal(comparable.status, 0, comparable.stderr);
  const comparablePayload = JSON.parse(comparable.stdout);
  assert.equal(comparablePayload.comparison.statusType, 'Comparable');
  assert.equal(comparablePayload.comparison.conclusionType, 'DirectComparisonOnly');
  assert.equal(comparablePayload.aggregation, null);

  const swapped = runCli(['--manifests', betaFile, '--manifests', alphaFile, '--compare', '--json']);
  assert.equal(swapped.status, 0, swapped.stderr);
  assert.equal(
    JSON.parse(swapped.stdout).comparison.reportDigest,
    comparablePayload.comparison.reportDigest,
    'a symmetric comparison must not depend on argument order',
  );

  const alternate = cloneManifest(pair.beta.manifest);
  alternate.evalReport.templateDigest = `sha256:${'c'.repeat(64)}`;
  const alternateFile = path.join(root, 'incomparable.json');
  writeJsonFile(alternateFile, alternate);
  const incomparable = runCli(['--manifests', alphaFile, '--manifests', alternateFile, '--compare', '--json']);
  assert.equal(incomparable.status, 1);
  const incomparablePayload = JSON.parse(incomparable.stdout);
  assert.equal(incomparablePayload.comparison.statusType, 'Incomparable');
  assert.equal(incomparablePayload.comparison.conclusionType, 'NoConclusion');
});

test('the CLI refuses a comparison that does not name exactly two manifests', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'cli-compare-arity');
  const files = writeManifestFiles(root, [pair.alpha, pair.beta]);
  const third = cloneManifest(pair.alpha.manifest);
  third.experimentId = 'synth-exp-gamma';
  const thirdFile = path.join(root, 'third.json');
  writeJsonFile(thirdFile, third);

  const two = runCli(['--manifests', files[0], '--manifests', thirdFile, '--compare']);
  assert.equal(two.status, 0, two.stderr);

  const three = runCli(['--manifests', files[0], '--manifests', files[1], '--manifests', thirdFile, '--compare']);
  assert.equal(three.status, 2);
  assert.match(three.stderr, /恰好两份清单/);
});

test('the CLI applies a rules file and refuses an exact total while a cost is unknown', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'cli-rules');
  const manifest = cloneManifest(pair.beta.manifest);
  manifest.evalReport.records = withUnknownCost(manifest.evalReport.records);
  manifest.evalReport.costSummary = summarizeFixtureCost(manifest.evalReport.records);
  const manifestFile = path.join(root, 'unknown-cost.json');
  writeJsonFile(manifestFile, manifest);

  const lenient = runCli(['--manifests', manifestFile, '--json']);
  assert.equal(lenient.status, 0, lenient.stderr);
  assert.equal(JSON.parse(lenient.stdout).aggregation.aggregate.cost.costStatusType, 'IncompleteUnknownCost');

  const rulesFile = path.join(root, 'rules.json');
  writeJsonFile(rulesFile, { rulesSchemaVersion: 1, costPolicyType: 'RequireExact' });

  const strict = runCli(['--manifests', manifestFile, '--rules', rulesFile, '--json']);
  assert.equal(strict.status, 1);
  const payload = JSON.parse(strict.stdout);
  assert.equal(payload.aggregation.statusType, 'Rejected');
  assert.ok(codesOf(payload).has('IncompleteUnknownCost'));
  assert.equal(payload.aggregation.aggregate, null);
});

test('the CLI reports usage problems with exit code 2 and manifests with exit code 1', (t) => {
  const root = createTempRoot(t, 'cli-errors');
  const pair = buildComparablePair();
  const [alphaFile] = writeManifestFiles(root, [pair.alpha]);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--manifests/);
  assert.match(help.stdout, /--artifacts-root/);
  assert.match(help.stdout, /--compare/);

  const unknownOption = runCli(['--manifests', alphaFile, '--nonsense']);
  assert.equal(unknownOption.status, 2);
  assert.match(unknownOption.stderr, /--manifests/);

  const noManifest = runCli([]);
  assert.equal(noManifest.status, 2);

  const missingPath = runCli(['--manifests', path.join(root, 'no-such-file.json')]);
  assert.equal(missingPath.status, 1);
  assert.match(missingPath.stderr, /ManifestPathMissing/);

  const brokenFile = path.join(root, 'broken.json');
  fs.writeFileSync(brokenFile, '{ this is not json\n', 'utf8');
  const broken = runCli(['--manifests', brokenFile]);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /ManifestInvalidJson/);

  const human = runCli(['--manifests', alphaFile]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /Passed/);
  assert.match(human.stdout, /reportDigest/);
  assert.match(human.stdout, /IndexOnlyUnverified/);
});
