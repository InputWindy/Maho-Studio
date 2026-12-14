/**
 * C23 — mechanical matching of one experiment manifest.
 *
 * Positive cases prove that a self-consistent declaration passes, that missing
 * local bytes are reported as index-only rather than verified, and that a
 * declared byte tree can be checked byte for byte.
 *
 * Negative cases prove that a base-model mismatch, a training/evaluation source
 * overlap, a missing artifact, an empty file index and a single changed byte are
 * each refused with a precise item location.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  verifyExperimentManifest,
  aggregateMetrics,
} from '../../../tools/learning-artifacts/index.mjs';
import {
  createTempRoot,
  buildComparablePair,
  buildEnvironment,
  buildExperiment,
  cloneManifest,
  findArtifact,
  measuredRecords,
  reverseArrays,
  writeContents,
} from './fixtures.mjs';

function codesOf(report) {
  return new Set(report.diagnostics.map((entry) => entry.code));
}

function blockingCodesOf(report) {
  return new Set(
    report.diagnostics
      .filter((entry) => entry.severityType === 'BlockingError')
      .map((entry) => entry.code),
  );
}

function assertBlocking(report, ...expectedCodes) {
  const found = blockingCodesOf(report);
  for (const code of expectedCodes) {
    assert.ok(found.has(code), `expected blocking diagnostic "${code}", found: ${[...found].join(', ') || '(none)'}`);
  }
  assert.equal(report.statusType, 'Rejected', 'a blocking diagnostic must surface as statusType "Rejected"');
}

function itemWith(report, collection, itemPath, fieldName) {
  const matches = report[collection].filter(
    (item) => item.itemPath === itemPath && (fieldName === undefined || item.fieldName === fieldName),
  );
  assert.ok(
    matches.length > 0,
    `expected an entry for ${itemPath}${fieldName === undefined ? '' : `#${fieldName}`} in ${collection}: ` +
      `${JSON.stringify(report[collection])}`,
  );
  return matches[0];
}

/** Rewrite every prefixed digest in a JSON value into its bare hex form. */
function stripDigestPrefixes(value) {
  if (Array.isArray(value)) {
    for (const item of value) stripDigestPrefixes(item);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (typeof child === 'string' && /^sha256:[0-9a-f]{64}$/.test(child)) {
      value[key] = child.slice('sha256:'.length);
      continue;
    }
    stripDigestPrefixes(child);
  }
}

// ---------------------------------------------------------------------------
// Positive case 1 — a complete declaration passes, index-only
// ---------------------------------------------------------------------------

test('two complete experiment manifests verify as index-only and every reference agrees', async () => {
  const pair = buildComparablePair();

  for (const fixture of [pair.alpha, pair.beta]) {
    const report = await verifyExperimentManifest(fixture.manifest);

    assert.equal(report.statusType, 'Passed');
    assert.equal(report.fileVerificationType, 'IndexOnlyUnverified');
    assert.equal(report.verifyModeType, 'IndexOnly');
    assert.equal(report.artifactsRoot, null);
    assert.deepEqual(report.unverifiedScope, [
      'artifactFileDigests',
      'artifactFileByteLengths',
      'artifactFiles',
    ]);
    assert.deepEqual(report.missingItems, []);
    assert.deepEqual(report.mismatchItems, []);
    assert.deepEqual(report.diagnostics, []);

    assert.equal(report.referenceChecks.length, 7);
    assert.ok(
      report.referenceChecks.every((check) => check.statusType === 'Passed' || check.statusType === 'Skipped'),
      `every reference check must pass or be honestly skipped: ${JSON.stringify(report.referenceChecks)}`,
    );
    const adapterCheck = report.referenceChecks.find((check) => check.checkType === 'AdapterCompatibility');
    assert.equal(adapterCheck.statusType, 'Passed');
    const packageCheck = report.referenceChecks.find((check) => check.checkType === 'DeploymentPackageReferences');
    assert.equal(packageCheck.statusType, 'Passed');

    assert.equal(report.leakage.statusType, 'Passed');
    assert.deepEqual(report.leakage.overlappingGroupIds, []);
    assert.equal(report.leakage.trainGroupIds.length, 2);
    assert.equal(report.leakage.declaredEvalGroupIds.length, 2);

    // Index-only still describes what it has: six declared files across four
    // shared artifacts plus the adapter and the deployment package.
    for (const artifact of report.artifacts) {
      assert.equal(artifact.verificationType, 'IndexOnlyUnverified');
      assert.equal(artifact.verifiedFileCount, 0);
      assert.ok(artifact.fileCount > 0);
      assert.ok(artifact.files.every((file) => file.statusType === 'Unverified'));
    }

    assert.equal(report.evalReportSummary.recordCount, 6);
    assert.deepEqual(report.evalReportSummary.metricNames, ['latencyMillis', 'qualityScore']);
    assert.match(report.reportDigest, /^sha256:[0-9a-f]{64}$/);
  }
});

test('a report digest does not depend on the order of artifacts, files, records or groups', async () => {
  const pair = buildComparablePair();

  const original = await verifyExperimentManifest(pair.alpha.manifest);
  const reversed = await verifyExperimentManifest(reverseArrays(pair.alpha.manifest));

  assert.equal(reversed.reportDigest, original.reportDigest, 'reverse order must reproduce the same report digest');
  assert.deepEqual(reversed.artifacts, original.artifacts);
  assert.deepEqual(reversed.referenceChecks, original.referenceChecks);
  assert.deepEqual(reversed.leakage, original.leakage);
});

// ---------------------------------------------------------------------------
// Positive case 2 — local bytes are verified only when a root is supplied
// ---------------------------------------------------------------------------

test('a local artifact tree is verified byte for byte and the report says so', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'bytes');
  writeContents(root, pair.alpha.contents);

  const report = await verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: root });

  assert.equal(report.statusType, 'Passed');
  assert.equal(report.fileVerificationType, 'ByteVerified');
  assert.equal(report.verifyModeType, 'FullByteVerification');
  assert.deepEqual(report.unverifiedScope, []);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.artifactsRoot, path.resolve(root));

  for (const artifact of report.artifacts) {
    assert.equal(artifact.verificationType, 'ByteVerified');
    assert.equal(artifact.verifiedFileCount, artifact.fileCount);
    assert.ok(
      artifact.files.every((file) => file.statusType === 'Matched'),
      `every declared file must match: ${JSON.stringify(artifact.files)}`,
    );
  }
});

test('the same manifest without a local root states that the original bytes were not checked', async () => {
  const pair = buildComparablePair();
  const indexOnly = await verifyExperimentManifest(pair.alpha.manifest);
  const withRoot = await verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: 'absent-root' });

  assert.equal(indexOnly.statusType, 'Passed');
  assert.equal(indexOnly.fileVerificationType, 'IndexOnlyUnverified');
  assert.ok(indexOnly.unverifiedScope.includes('artifactFileDigests'));
  assert.ok(
    !indexOnly.unverifiedScope.some((scope) => scope === 'artifactFilesVerified'),
    'an index-only run must not claim the bytes were verified',
  );

  // A root that was explicitly supplied but is absent is a rejection: the caller
  // asked for a byte check and did not get one.
  assert.equal(withRoot.statusType, 'Rejected');
  assert.equal(withRoot.fileVerificationType, 'IndexOnlyUnverified');
  assertBlocking(withRoot, 'MissingArtifactsRoot');
  itemWith(withRoot, 'missingItems', '.');
});

// ---------------------------------------------------------------------------
// Negative case 1 — an adapter bound to a different base model digest
// ---------------------------------------------------------------------------

test('an adapter bound to another base model digest blocks with BaseModelMismatch', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const adapter = findArtifact(declared, 'Adapter');
  const forgedDigest = `sha256:${'f'.repeat(64)}`;
  adapter.baseModelDigest = forgedDigest;

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'BaseModelMismatch');
  const mismatch = itemWith(report, 'mismatchItems', adapter.artifactId, 'baseModelDigest');
  assert.equal(mismatch.expectedValue, pair.environment.baseModelDigest);
  assert.equal(mismatch.actualValue, forgedDigest);

  const compatibilityCheck = report.referenceChecks.find((check) => check.checkType === 'AdapterCompatibility');
  assert.equal(compatibilityCheck.statusType, 'Failed');
  // The evaluation report still references the correct base model, so that check
  // must stay green: one mismatch must not smear across unrelated checks.
  const reportCheck = report.referenceChecks.find((check) => check.checkType === 'EvalReportReferences');
  assert.equal(reportCheck.statusType, 'Passed');

  const aggregation = aggregateMetrics([declared]);
  assert.equal(aggregation.statusType, 'Rejected');
  assert.equal(aggregation.aggregate, null);
  assert.ok(aggregation.diagnostics.some((entry) => entry.code === 'BaseModelMismatch'));
});

test('an adapter that names another base model identity blocks with BaseModelMismatch too', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const adapter = findArtifact(declared, 'Adapter');
  adapter.baseModelId = 'synth-other-base-model';

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'BaseModelMismatch');
  itemWith(report, 'mismatchItems', adapter.artifactId, 'baseModelId');
});

test('an adapter artifact that the evaluation report does not name is refused', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.adapterDigest = null;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'AdapterMismatch');
  const mismatch = itemWith(report, 'mismatchItems', 'evalReport.adapterDigest', 'adapterDigest');
  assert.equal(mismatch.actualValue, null);
  assert.equal(
    report.referenceChecks.find((check) => check.checkType === 'EvalReportReferences').statusType,
    'Failed',
  );
});

test('a deployment package that packages a different adapter blocks with AdapterMismatch', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const deploymentPackage = findArtifact(declared, 'DeploymentPackage');
  deploymentPackage.packagedAdapterDigest = `sha256:${'0'.repeat(64)}`;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'AdapterMismatch');
  itemWith(report, 'mismatchItems', deploymentPackage.artifactId, 'packagedAdapterDigest');
  const packageCheck = report.referenceChecks.find((check) => check.checkType === 'DeploymentPackageReferences');
  assert.equal(packageCheck.statusType, 'Failed');
});

test('a deployment package without a recovery condition is reported as a missing item', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const deploymentPackage = findArtifact(declared, 'DeploymentPackage');
  delete deploymentPackage.recovery;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'MissingRecoveryCondition');
  itemWith(report, 'missingItems', deploymentPackage.artifactId);
});

// ---------------------------------------------------------------------------
// Negative case 2 — one source group on both sides of the split
// ---------------------------------------------------------------------------

test('a group shared by the training and evaluation sides blocks with TrainEvalSourceLeakage', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const datasetRelease = findArtifact(declared, 'DatasetRelease');
  datasetRelease.trainGroupIds = ['synth-train-a', 'synth-eval-b'];

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'TrainEvalSourceLeakage');
  assert.equal(report.leakage.statusType, 'Failed');
  assert.deepEqual(report.leakage.overlappingGroupIds, ['synth-eval-b']);
  const disjointCheck = report.referenceChecks.find((check) => check.checkType === 'TrainEvalSourceDisjoint');
  assert.equal(disjointCheck.statusType, 'Failed');

  const aggregation = aggregateMetrics([declared]);
  assert.equal(aggregation.statusType, 'Rejected');
  assert.equal(aggregation.aggregate, null);
  const summary = aggregation.experiments[0];
  assert.equal(summary.statusType, 'Rejected');
  assert.deepEqual(summary.leakage.overlappingGroupIds, ['synth-eval-b']);
  assert.ok(summary.rejectionCodes.includes('TrainEvalSourceLeakage'));
});

test('a recorded sample drawn from a training group blocks even when the declaration hides it', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.records[0].groupId = 'synth-train-a';

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'TrainEvalSourceLeakage', 'EvalSampleGroupNotDeclared');
  assert.deepEqual(report.leakage.observedEvalGroupIds, ['synth-eval-a', 'synth-eval-b', 'synth-train-a']);
  assert.deepEqual(report.leakage.overlappingGroupIds, ['synth-train-a']);
  itemWith(report, 'mismatchItems', 'synth-train-a', 'groupId');
});

// ---------------------------------------------------------------------------
// Negative case 5 — missing tokenizer or template, empty index, one changed byte
// ---------------------------------------------------------------------------

test('a missing tokenizer artifact is refused and listed as a missing role', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.artifacts = declared.artifacts.filter((artifact) => artifact.artifactRoleType !== 'Tokenizer');

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'MissingArtifactRole');
  itemWith(report, 'missingItems', 'Tokenizer');
  const presenceCheck = report.referenceChecks.find((check) => check.checkType === 'ArtifactRolePresence');
  assert.equal(presenceCheck.statusType, 'Failed');
  assert.match(presenceCheck.detail, /Tokenizer/);
});

test('a missing prompt template artifact is refused and listed as a missing role', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.artifacts = declared.artifacts.filter((artifact) => artifact.artifactRoleType !== 'PromptTemplate');

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'MissingArtifactRole');
  itemWith(report, 'missingItems', 'PromptTemplate');
});

test('an artifact with an empty file index is refused and listed as a missing item', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const tokenizer = findArtifact(declared, 'Tokenizer');
  tokenizer.files = [];

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'MissingArtifactFileIndex');
  itemWith(report, 'missingItems', tokenizer.artifactId);
  assert.equal(
    report.referenceChecks.find((check) => check.checkType === 'ArtifactIdentity').statusType,
    'Failed',
  );
});

test('a changed file digest in the declaration is not reproduced by the artifact index', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const baseModel = findArtifact(declared, 'BaseModel');
  baseModel.files[0].digest = `sha256:${'a'.repeat(64)}`;

  const report = await verifyExperimentManifest(declared);

  assertBlocking(report, 'ArtifactDigestMismatch');
  itemWith(report, 'mismatchItems', baseModel.artifactId, 'artifactDigest');
  assert.equal(
    report.referenceChecks.find((check) => check.checkType === 'ArtifactIdentity').statusType,
    'Failed',
  );
});

test('one changed byte on disk blocks with ArtifactFileDigestMismatch and leaves other artifacts verified', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'tamper');
  writeContents(root, pair.alpha.contents);

  const relativePath = 'tokenizer/vocab.txt';
  const target = path.join(root, ...relativePath.split('/'));
  const bytes = fs.readFileSync(target);
  bytes[0] ^= 0xff;
  fs.writeFileSync(target, bytes);

  const report = await verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: root });

  assertBlocking(report, 'ArtifactFileDigestMismatch');
  const mismatch = itemWith(report, 'mismatchItems', relativePath, 'digest');
  assert.notEqual(mismatch.expectedValue, mismatch.actualValue);
  assert.equal(report.fileVerificationType, 'VerificationFailed');
  assert.deepEqual(report.unverifiedScope, ['artifactFileDigests']);

  const tokenizer = report.artifacts.find((artifact) => artifact.artifactRoleType === 'Tokenizer');
  assert.equal(tokenizer.verificationType, 'VerificationFailed');
  assert.equal(tokenizer.verifiedFileCount, tokenizer.fileCount - 1);
  const baseModel = report.artifacts.find((artifact) => artifact.artifactRoleType === 'BaseModel');
  assert.equal(baseModel.verificationType, 'ByteVerified', 'an untouched artifact must stay byte verified');
});

test('a truncated file blocks with ArtifactFileByteLengthMismatch', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'truncate');
  writeContents(root, pair.alpha.contents);

  const relativePath = 'templates/system-prompt-default.md';
  const target = path.join(root, ...relativePath.split('/'));
  const bytes = fs.readFileSync(target);
  fs.writeFileSync(target, bytes.subarray(0, bytes.length - 1));

  const report = await verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: root });
  assertBlocking(report, 'ArtifactFileByteLengthMismatch');
  itemWith(report, 'mismatchItems', relativePath, 'byteLength');
});

test('a declared file that is absent from the root is listed as missing', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'absent-file');
  writeContents(root, pair.alpha.contents);

  const relativePath = 'adapters/synth-exp-alpha.safetensors';
  fs.rmSync(path.join(root, ...relativePath.split('/')));

  const report = await verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: root });
  assertBlocking(report, 'ArtifactFileMissing');
  itemWith(report, 'missingItems', relativePath);
});

test('a declared file path that leaves the artifact root is refused', async (t) => {
  const pair = buildComparablePair();
  const root = createTempRoot(t, 'escape');
  writeContents(root, pair.alpha.contents);

  const declared = cloneManifest(pair.alpha.manifest);
  const tokenizer = findArtifact(declared, 'Tokenizer');
  tokenizer.files[0].filePath = '../outside-tokenizer.json';

  const report = await verifyExperimentManifest(declared, { artifactsRoot: root });
  assertBlocking(report, 'InvalidArtifactFilePath');
  itemWith(report, 'mismatchItems', '../outside-tokenizer.json', 'filePath');
});

// ---------------------------------------------------------------------------
// Closed schema
// ---------------------------------------------------------------------------

test('an undeclared field is refused instead of being ignored', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  declared.evalReport.tokenizerDigset = pair.environment.tokenizerDigest;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'UnknownField');
  assert.ok(codesOf(report).has('UnknownField'));
});

test('an experiment that declares two base models is refused as ambiguous', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  const baseModel = findArtifact(declared, 'BaseModel');
  const secondBaseModel = { ...cloneManifest(baseModel), artifactId: 'synth-artifact-base-second' };
  declared.artifacts.push(secondBaseModel);

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'DuplicateArtifactRole');
  itemWith(report, 'mismatchItems', 'BaseModel', 'artifactRoleType');
});

test('an artifact whose identity is not derived from its index cannot hide the difference', async () => {
  const pair = buildComparablePair();
  const environment = buildEnvironment();
  const experiment = buildExperiment({
    experimentId: 'synth-exp-custom',
    environment,
    records: measuredRecords(),
  });
  const declared = cloneManifest(experiment.manifest);
  const adapter = findArtifact(declared, 'Adapter');
  adapter.artifactDigest = `sha256:${'b'.repeat(64)}`;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'ArtifactDigestMismatch');
  itemWith(report, 'mismatchItems', adapter.artifactId, 'artifactDigest');
});

test('a manifest without any evaluation report is refused', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  delete declared.evalReport;

  const report = await verifyExperimentManifest(declared);
  assertBlocking(report, 'MissingEvalReport');
  itemWith(report, 'missingItems', 'evalReport');
});

test('verification returns a report directly and still survives an await', async (t) => {
  const pair = buildComparablePair();
  const direct = verifyExperimentManifest(pair.alpha.manifest);
  assert.equal(typeof direct?.then, 'undefined', 'the return value must be a report, not a pending promise');
  assert.equal(direct.statusType, 'Passed');

  const awaited = await verifyExperimentManifest(pair.alpha.manifest);
  assert.equal(awaited.reportDigest, direct.reportDigest);

  const root = createTempRoot(t, 'sync-bytes');
  writeContents(root, pair.alpha.contents);
  const byteReport = verifyExperimentManifest(pair.alpha.manifest, { artifactsRoot: root });
  assert.equal(byteReport.fileVerificationType, 'ByteVerified');
});

test('a bare 64-digit hex digest is accepted and normalised to the prefixed form', async () => {
  const pair = buildComparablePair();
  const declared = cloneManifest(pair.alpha.manifest);
  stripDigestPrefixes(declared);

  const report = await verifyExperimentManifest(declared);
  assert.equal(report.statusType, 'Passed');
  assert.ok(
    report.artifacts.every((artifact) => /^sha256:[0-9a-f]{64}$/.test(artifact.artifactDigest)),
    'every reported artifact digest must use the prefixed form',
  );
  assert.ok(report.artifacts.every((artifact) => artifact.files.every((file) => /^sha256:[0-9a-f]{64}$/.test(file.digest))));
});

test('a manifest that is not an object is rejected without throwing', async () => {
  const report = await verifyExperimentManifest('not a manifest');
  assert.equal(report.statusType, 'Rejected');
  assert.equal(report.experimentId, null);
  assert.ok(codesOf(report).has('InvalidManifestShape'));
});
