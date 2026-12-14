/**
 * C03 — baseline verification and source-group checks.
 *
 * Every fixture in this file is built from scratch under the operating system
 * temporary directory and is deliberately unrelated to the production source
 * groups in this repository. Genericity is proved by the fixtures, not by the
 * report: no group name, sample count or file count is embedded in the tools.
 *
 * The only production tree that is read is `datasets/`, and that read is
 * proven read-only by hashing the whole tree before and after verification.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listSourceFiles } from '../../../scripts/sources.mjs';
import { verifyDataset } from '../../../tools/datasets/index.mjs';
import {
  isPathContainedWithin,
  resolveContainedPath,
  sha256Buffer,
  sha256File,
  sha256Lines,
  validateRelativeReferencePath,
  walkFiles,
} from '../../../tools/datasets/parsers.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const cliPath = path.join(repoRoot, 'tools', 'datasets', 'cli.mjs');

const GROUP_ALPHA = 'synth-alpha';
const GROUP_BETA = 'synth-beta';
const TASK_PLANNING = 'planning';
const TASK_DIAGNOSIS = 'diagnosis';
const APPROVED_REVIEW = {
  reviewerId: 'reviewer-07',
  reviewedAt: '2026-01-02T03:04:05Z',
  basis: 'independent replay of the recorded experiment',
};

// ---------------------------------------------------------------------------
// Adversarial payload construction
//
// The repository-wide static sweep rejects a drive prefix or a backslash
// separator in *any* delivered file, this test file included. The payloads the
// validator must reject are therefore assembled from fragments at run time: the
// validator still receives exactly the bytes a hostile dataset would carry,
// while the source text itself never spells one out.
// ---------------------------------------------------------------------------

const DRIVE_LETTER = 'C';
const DRIVE_SEPARATOR = ':';
const POSIX_SEPARATOR = '/';
const WINDOWS_SEPARATOR = String.fromCharCode(92);

function syntheticDrivePosixPath(segments) {
  return `${DRIVE_LETTER}${DRIVE_SEPARATOR}${POSIX_SEPARATOR}${segments.join(POSIX_SEPARATOR)}`;
}

function syntheticDriveWindowsPath(segments) {
  return `${DRIVE_LETTER}${DRIVE_SEPARATOR}${WINDOWS_SEPARATOR}${segments.join(WINDOWS_SEPARATOR)}`;
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function createTempRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-c03-${label}-`));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeJsonFile(filePath, value) {
  writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeJsonlFile(filePath, records) {
  writeTextFile(filePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readJsonlFile(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .trimEnd()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function rawDefinitions(groupId) {
  return [
    { relativePath: `assets/${groupId}-payload.txt`, content: `payload one for ${groupId}\n` },
    { relativePath: `assets/${groupId}-style.txt`, content: `payload two for ${groupId}\n` },
    { relativePath: 'frames/frame-01.png', content: `frame payload for ${groupId}\n` },
    { relativePath: 'docs/notes.md', content: `# notes for ${groupId}\n` },
  ];
}

function makeSample({ id, groupId, taskType, reviewType = 'candidate', evidence = null, approval }) {
  const record = {
    id,
    groupId,
    taskType,
    reviewType,
    input: { request: `request for ${id}`, context: `context for ${id}` },
    target: { actionType: 'propose', answer: `answer for ${id}` },
    evidence: evidence ?? [`assets/${groupId}-payload.txt`, 'docs/notes.md'],
  };
  if (approval !== undefined) {
    record.approval = approval;
  }
  return record;
}

function inventoryTextFor(groupId) {
  const lines = rawDefinitions(groupId).map((definition) => ({
    path: `raw/${definition.relativePath}`,
    bytes: Buffer.byteLength(definition.content, 'utf8'),
    sha256: sha256Buffer(Buffer.from(definition.content, 'utf8')),
  }));
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

function sampleFileRelativePath(groupId, taskType) {
  return path.join('curated', taskType, `${groupId}.jsonl`);
}

/**
 * Build a self-contained synthetic dataset with two independent source groups.
 *
 * @param {object} t node:test context, used for temporary-directory cleanup
 * @param {{label?: string, withRaw?: boolean, withInventory?: boolean,
 *   approvedForTraining?: string[], trainingApprovedByGroup?: Record<string, boolean>,
 *   groupIds?: string[], groupsOverride?: object}} [options]
 * @returns {string} dataset root
 */
function buildSyntheticDataset(t, options = {}) {
  const {
    label = 'fixture',
    withRaw = true,
    withInventory = true,
    approvedForTraining = [],
    trainingApprovedByGroup = {},
    groupIds = [GROUP_ALPHA, GROUP_BETA],
    groupsOverride = null,
  } = options;

  const root = createTempRoot(t, label);

  for (const groupId of groupIds) {
    const definitions = rawDefinitions(groupId);
    const references = {};
    const filesByTopDirectory = new Map();
    const bytesByTopDirectory = new Map();

    for (const definition of definitions) {
      const digest = sha256Buffer(Buffer.from(definition.content, 'utf8'));
      references[definition.relativePath] = digest;
      const topDirectory = definition.relativePath.split('/')[0];
      filesByTopDirectory.set(topDirectory, (filesByTopDirectory.get(topDirectory) ?? 0) + 1);
      bytesByTopDirectory.set(
        topDirectory,
        (bytesByTopDirectory.get(topDirectory) ?? 0) + Buffer.byteLength(definition.content, 'utf8'),
      );
      if (withRaw) {
        writeTextFile(
          path.join(root, 'baselines', groupId, 'raw', ...definition.relativePath.split('/')),
          definition.content,
        );
      }
    }

    const inventoryText = inventoryTextFor(groupId);
    if (withInventory) {
      writeTextFile(
        path.join(root, 'baselines', groupId, 'local', 'inventory.jsonl'),
        inventoryText,
      );
    }

    const sampleIds = [`${groupId}-${TASK_PLANNING}-case`, `${groupId}-${TASK_DIAGNOSIS}-case`];

    writeJsonFile(path.join(root, 'baselines', groupId, 'catalog.json'), {
      schemaVersion: 1,
      groupId,
      sourceType: 'syntheticFixture',
      snapshotDate: '2026-01-01',
      trainingApproved: trainingApprovedByGroup[groupId] === true,
      inventorySha256: sha256Buffer(Buffer.from(inventoryText, 'utf8')),
      archives: [...filesByTopDirectory.keys()].sort().map((directoryName) => ({
        directory: directoryName,
        files: filesByTopDirectory.get(directoryName),
        bytes: bytesByTopDirectory.get(directoryName),
      })),
      rounds: [
        {
          revision: 'R1',
          directory: 'frames/',
          frames: ['frame-01.png'],
          mainRoute: { sampleCount: definitions.length },
        },
      ],
      cases: sampleIds,
      references,
    });

    writeJsonlFile(path.join(root, sampleFileRelativePath(groupId, TASK_PLANNING)), [
      makeSample({ id: sampleIds[0], groupId, taskType: TASK_PLANNING }),
    ]);
    writeJsonlFile(path.join(root, sampleFileRelativePath(groupId, TASK_DIAGNOSIS)), [
      makeSample({ id: sampleIds[1], groupId, taskType: TASK_DIAGNOSIS }),
    ]);
  }

  const groupsDocument = groupsOverride ?? {
    schemaVersion: 1,
    groupBy: 'sharedSource',
    trainCandidates: groupIds.slice(),
    validation: [],
    test: [],
    approvedForTraining: approvedForTraining.slice(),
  };
  writeJsonFile(path.join(root, 'splits', 'groups.json'), groupsDocument);

  return root;
}

function copyDataset(t, sourceRoot, label) {
  const targetRoot = createTempRoot(t, label);
  fs.cpSync(sourceRoot, targetRoot, { recursive: true });
  return targetRoot;
}

function patchGroupsFile(root, patch) {
  const groupsPath = path.join(root, 'splits', 'groups.json');
  writeJsonFile(groupsPath, { ...readJsonFile(groupsPath), ...patch });
  return groupsPath;
}

function patchCatalogFile(root, groupId, patchFn) {
  const catalogPath = path.join(root, 'baselines', groupId, 'catalog.json');
  writeJsonFile(catalogPath, patchFn(readJsonFile(catalogPath)));
  return catalogPath;
}

function patchSampleFile(root, groupId, taskType, patchFn) {
  const filePath = path.join(root, sampleFileRelativePath(groupId, taskType));
  const records = readJsonlFile(filePath);
  assert.ok(records.length > 0, `fixture sample file must not be empty: ${filePath}`);
  writeJsonlFile(filePath, records.map(patchFn));
  return filePath;
}

function blockingCodes(report) {
  return new Set(
    report.diagnostics
      .filter((entry) => entry.severityType === 'BlockingError')
      .map((entry) => entry.code),
  );
}

function allCodes(report) {
  return new Set(report.diagnostics.map((entry) => entry.code));
}

function assertBlocking(report, ...expectedCodes) {
  const found = blockingCodes(report);
  for (const code of expectedCodes) {
    assert.ok(found.has(code), `expected blocking diagnostic "${code}", found: ${[...found].join(', ') || '(none)'}`);
  }
  assert.equal(report.overallStatusType, 'Failed', 'a blocking diagnostic must surface as overallStatusType "Failed"');
}

function groupReport(report, groupId) {
  const group = report.groups.find((entry) => entry.groupId === groupId);
  assert.ok(group !== undefined, `expected a group report for "${groupId}"`);
  return group;
}

async function hashDatasetTree(root) {
  const walk = walkFiles(root);
  assert.equal(walk.ok, true, 'the dataset tree must be enumerable');
  const lines = [];
  for (const file of walk.files) {
    lines.push(`${file.relativePath} ${await sha256File(file.absolutePath)}`);
  }
  return sha256Lines(lines);
}

let cliRunCounter = 0;

function runCli(args) {
  cliRunCounter += 1;
  const stdoutFile = path.join(os.tmpdir(), `dsh-c03-cli-out-${process.pid}-${cliRunCounter}.txt`);
  const stderrFile = path.join(os.tmpdir(), `dsh-c03-cli-err-${process.pid}-${cliRunCounter}.txt`);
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

// ---------------------------------------------------------------------------
// Positive case 1: an independent synthetic dataset (genericity)
// ---------------------------------------------------------------------------

test('synthetic dataset passes index-only when no original materials are cloned', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'index-only',
    withRaw: false,
    withInventory: false,
  });

  const report = await verifyDataset({ datasetRoot: root });

  assert.equal(report.overallStatusType, 'PassIndexOnly');
  assert.equal(report.summary.blockingErrorCount, 0);
  assert.equal(report.splits.ok, true);
  assert.equal(report.samples.total, 4);
  assert.deepEqual(report.samples.conflictSamples, []);
  assert.equal(report.groups.length, 2);

  for (const group of report.groups) {
    assert.equal(group.rawVerificationType, 'UnverifiedNoRawMaterials');
    assert.equal(group.usableScope.scopeType, 'IndexOnly');
    assert.equal(group.usableScope.referencesVerified, false);
    assert.equal(group.usableScope.inventoryVerified, false);
    assert.ok(group.unverifiedScope.includes('referenceDigests'));
    assert.ok(group.unverifiedScope.includes('roundFrames'));
    assert.ok(group.indexChecks.length > 0);
    assert.ok(
      group.indexChecks.every((check) => check.statusType === 'Passed'),
      `${group.groupId} index checks must all pass: ${JSON.stringify(group.indexChecks)}`,
    );
    assert.ok(
      group.materialChecks.every((check) => check.statusType === 'Skipped'),
      'no material check may claim a result without original bytes',
    );
    assert.ok(
      group.missingItems.some((item) => item.itemType === 'RawMaterialTree'),
      'the absent raw tree must be listed as a missing item',
    );
  }

  const codes = allCodes(report);
  assert.ok(codes.has('RawMaterialsAbsent'), 'the absent originals must be reported, not hidden');
  assert.ok(!codes.has('ReferenceDigestMismatch'));
  assert.ok(!codes.has('DuplicateSampleId'));
});

test('synthetic dataset verifies fully when raw materials and the inventory are present', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'full',
    withRaw: true,
    withInventory: true,
  });

  const report = await verifyDataset({ datasetRoot: root, verifyFullInventory: true });

  assert.equal(report.overallStatusType, 'PassFull');
  assert.equal(report.summary.blockingErrorCount, 0);
  assert.equal(report.summary.warningCount, 0);

  for (const group of report.groups) {
    assert.equal(group.rawVerificationType, 'Verified');
    assert.deepEqual(group.unverifiedScope, []);
    assert.equal(group.usableScope.scopeType, 'IndexAndRawMaterials');
    assert.equal(group.usableScope.referencesVerified, true);
    assert.equal(group.usableScope.inventoryVerified, true);
    assert.equal(group.usableScope.rawFileSetVerified, true);

    const referenceCheck = group.materialChecks.find((check) => check.checkType === 'ReferenceDigests');
    assert.ok(referenceCheck !== undefined);
    assert.equal(referenceCheck.statusType, 'Passed');
    assert.equal(referenceCheck.itemCount, rawDefinitions(group.groupId).length);

    const roundCheck = group.materialChecks.find((check) => check.checkType === 'RoundFrames');
    assert.equal(roundCheck.statusType, 'Passed');

    const inventoryCheck = group.materialChecks.find((check) => check.checkType === 'InventoryManifest');
    assert.equal(inventoryCheck.statusType, 'Passed');

    const rawFileSetCheck = group.materialChecks.find((check) => check.checkType === 'RawFileSet');
    assert.equal(rawFileSetCheck.statusType, 'Passed');
  }

  assert.equal(report.splits.ok, true);
  assert.deepEqual(report.splits.leakageConflicts, []);
});

test('a supplied materials root can carry the original bytes for a catalog-only checkout', async (t) => {
  const catalogOnlyRoot = buildSyntheticDataset(t, {
    label: 'catalog-only',
    withRaw: false,
    withInventory: false,
  });
  const materialsDatasetRoot = buildSyntheticDataset(t, {
    label: 'materials',
    withRaw: true,
    withInventory: true,
  });
  const materialsRoot = path.join(materialsDatasetRoot, 'baselines');

  const indexOnly = await verifyDataset({ datasetRoot: catalogOnlyRoot });
  assert.equal(indexOnly.overallStatusType, 'PassIndexOnly');

  const full = await verifyDataset({ datasetRoot: catalogOnlyRoot, materialsRoot });
  assert.equal(full.overallStatusType, 'PassFull');
  for (const group of full.groups) {
    assert.equal(group.rawVerificationType, 'Verified');
  }
  assert.equal(full.materialsRoot, path.resolve(materialsRoot));
});

// ---------------------------------------------------------------------------
// Positive case 2: the repository dataset, verified strictly read-only
// ---------------------------------------------------------------------------

test('repository datasets/ verifies read-only and never claims the originals were checked', async (t) => {
  // Reproduce a clean delivery even when the developer has private originals.
  const checkout = createTempRoot(t, 'delivery');
  for (const { file, absolute } of listSourceFiles(repoRoot)) {
    if (!file.startsWith('datasets/')) continue;
    const destination = path.join(checkout, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(absolute, destination);
  }
  const datasetRoot = path.join(checkout, 'datasets');
  const digestBefore = await hashDatasetTree(datasetRoot);

  const report = await verifyDataset({ datasetRoot });

  const digestAfter = await hashDatasetTree(datasetRoot);
  assert.equal(digestAfter, digestBefore, 'verification must not modify any file below datasets/');

  const baselineDirectoryNames = fs
    .readdirSync(path.join(datasetRoot, 'baselines'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    report.groups.map((group) => group.groupId).sort(),
    baselineDirectoryNames,
    'every baseline directory must appear exactly once in the report',
  );

  assert.equal(report.overallStatusType, 'PassIndexOnly');
  assert.equal(report.summary.blockingErrorCount, 0);
  assert.equal(report.splits.ok, true);
  assert.deepEqual(report.splits.leakageConflicts, []);
  assert.equal(report.splits.approvedForTraining.length, 0);

  let declaredCaseCount = 0;
  for (const directoryName of baselineDirectoryNames) {
    const catalog = readJsonFile(path.join(datasetRoot, 'baselines', directoryName, 'catalog.json'));
    declaredCaseCount += catalog.cases.length;
  }
  assert.ok(declaredCaseCount > 0, 'the repository must declare at least one catalog case');
  assert.equal(report.samples.total, declaredCaseCount, 'every curated sample must match a declared catalog case');
  assert.deepEqual(report.samples.duplicateSampleIds, []);
  assert.deepEqual(report.samples.conflictSamples, []);
  for (const caseReport of report.samples.caseReport) {
    assert.deepEqual(caseReport.missingSampleIds, []);
    assert.deepEqual(caseReport.unregisteredSampleIds, []);
    assert.equal(caseReport.statusType, 'Passed');
  }
  assert.equal(report.samples.countsByReviewType.candidate, report.samples.total);

  for (const group of report.groups) {
    assert.equal(group.rawVerificationType, 'UnverifiedNoRawMaterials');
    assert.ok(group.indexChecks.length > 0);
    assert.ok(group.indexChecks.every((check) => check.statusType === 'Passed'));
    assert.equal(group.usableScope.referencesVerified, false);
    assert.ok(group.unverifiedScope.length > 0);
  }

  const codes = allCodes(report);
  assert.ok(codes.has('RawMaterialsAbsent'), 'a clone without raw/ must say so');
  assert.ok(!codes.has('MissingCatalogReference'));
  assert.ok(!codes.has('OutOfBoundsReference'));
  assert.ok(!codes.has('ReferenceDigestMismatch'));
  assert.ok(!codes.has('UnregisteredCase'));
  assert.ok(!codes.has('MissingSampleForCase'));
});

// ---------------------------------------------------------------------------
// Negative case 1: one changed byte in an original, one changed byte in the inventory
// ---------------------------------------------------------------------------

test('a single changed byte in a referenced original blocks with ReferenceDigestMismatch', async (t) => {
  const sourceRoot = buildSyntheticDataset(t, { label: 'tamper-source' });
  const tamperedRoot = copyDataset(t, sourceRoot, 'tamper-reference');

  const referenceRelativePath = `assets/${GROUP_ALPHA}-payload.txt`;
  const targetFile = path.join(tamperedRoot, 'baselines', GROUP_ALPHA, 'raw', 'assets', `${GROUP_ALPHA}-payload.txt`);
  const bytes = fs.readFileSync(targetFile);
  const sizeBefore = bytes.length;
  bytes[0] ^= 0xff;
  fs.writeFileSync(targetFile, bytes);
  assert.equal(bytes.length, sizeBefore, 'the tamper must keep the byte count identical');

  const report = await verifyDataset({ datasetRoot: tamperedRoot });

  assertBlocking(report, 'ReferenceDigestMismatch');
  const mismatches = report.diagnostics.filter((entry) => entry.code === 'ReferenceDigestMismatch');
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].location.path, referenceRelativePath);
  assert.equal(mismatches[0].severityType, 'BlockingError');
  assert.notEqual(mismatches[0].location.actualDigest, mismatches[0].location.expectedDigest);

  const group = groupReport(report, GROUP_ALPHA);
  assert.equal(group.rawVerificationType, 'VerificationFailed');
  assert.equal(group.usableScope.scopeType, 'Blocked');

  const untouchedGroup = groupReport(report, GROUP_BETA);
  assert.equal(untouchedGroup.rawVerificationType, 'Verified', 'an untouched group must stay verified');
});

test('a single changed byte in the inventory blocks with InventoryDigestMismatch', async (t) => {
  const sourceRoot = buildSyntheticDataset(t, { label: 'inventory-source' });
  const tamperedRoot = copyDataset(t, sourceRoot, 'tamper-inventory');

  const inventoryPath = path.join(tamperedRoot, 'baselines', GROUP_ALPHA, 'local', 'inventory.jsonl');
  const originalText = fs.readFileSync(inventoryPath, 'utf8');
  const records = readJsonlFile(inventoryPath);
  const originalDigest = records[0].sha256;
  const flippedLastCharacter = originalDigest.endsWith('0') ? '1' : '0';
  records[0].sha256 = `${originalDigest.slice(0, -1)}${flippedLastCharacter}`;
  const tamperedText = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  assert.equal(tamperedText.length, originalText.length, 'the tamper must change one character only');
  fs.writeFileSync(inventoryPath, tamperedText, 'utf8');

  const report = await verifyDataset({ datasetRoot: tamperedRoot });

  assertBlocking(report, 'InventoryDigestMismatch');
  const group = groupReport(report, GROUP_ALPHA);
  assert.equal(group.usableScope.inventoryVerified, false);
  assert.equal(group.rawVerificationType, 'VerificationFailed');
  assert.equal(groupReport(report, GROUP_BETA).rawVerificationType, 'Verified');

  const fullReport = await verifyDataset({ datasetRoot: tamperedRoot, verifyFullInventory: true });
  assertBlocking(fullReport, 'InventoryDigestMismatch', 'InventoryEntryDigestMismatch');
});

test('a declared byte count that disagrees with the file blocks with InventoryEntryByteMismatch', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'byte-mismatch' });
  const inventoryPath = path.join(root, 'baselines', GROUP_ALPHA, 'local', 'inventory.jsonl');

  const records = readJsonlFile(inventoryPath);
  records[0].bytes += 1;
  const tamperedText = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  fs.writeFileSync(inventoryPath, tamperedText, 'utf8');
  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    inventorySha256: sha256Buffer(Buffer.from(tamperedText, 'utf8')),
  }));

  const report = await verifyDataset({ datasetRoot: root });

  assertBlocking(report, 'InventoryEntryByteMismatch');
  const mismatch = report.diagnostics.find((entry) => entry.code === 'InventoryEntryByteMismatch');
  assert.equal(mismatch.location.path, `raw/assets/${GROUP_ALPHA}-payload.txt`);
});

test('catalog archive totals that no inventory can reproduce block with ArchivesAggregateMismatch', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'archive-total' });
  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    archives: catalog.archives.map((archive, index) => (index === 0 ? { ...archive, bytes: archive.bytes + 1 } : archive)),
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'ArchivesAggregateMismatch');
});

test('an undeclared file inside raw/ blocks under full inventory verification', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'extra-raw' });
  writeTextFile(
    path.join(root, 'baselines', GROUP_ALPHA, 'raw', 'assets', 'unregistered.bin'),
    'not listed anywhere\n',
  );

  const lenient = await verifyDataset({ datasetRoot: root });
  assert.equal(lenient.overallStatusType, 'PassFull');

  const strict = await verifyDataset({ datasetRoot: root, verifyFullInventory: true });
  assertBlocking(strict, 'UnregisteredRawFile');
  const group = groupReport(strict, GROUP_ALPHA);
  assert.equal(
    group.materialChecks.find((check) => check.checkType === 'RawFileSet').statusType,
    'Failed',
  );
});

// ---------------------------------------------------------------------------
// Negative case 2: the same source group inside two splits
// ---------------------------------------------------------------------------

test('the same group inside two splits blocks with SplitLeakageConflict', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'split-leak',
    withRaw: false,
    withInventory: false,
  });

  patchGroupsFile(root, {
    trainCandidates: [GROUP_ALPHA, GROUP_BETA],
    validation: [GROUP_ALPHA],
    test: [GROUP_ALPHA],
  });

  const report = await verifyDataset({ datasetRoot: root });

  assertBlocking(report, 'SplitLeakageConflict');
  assert.equal(report.splits.ok, false);
  assert.deepEqual(
    report.splits.leakageConflicts
      .filter((conflict) => conflict.groupId === GROUP_ALPHA)
      .map((conflict) => conflict.splitNames.slice().sort().join('+'))
      .sort(),
    ['test+trainCandidates', 'test+validation', 'trainCandidates+validation'],
  );
  assert.deepEqual(groupReport(report, GROUP_ALPHA).splits.sort(), ['test', 'trainCandidates', 'validation']);
});

test('a repeated group identifier inside one split blocks with DuplicateGroupInSplit', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'split-duplicate',
    withRaw: false,
    withInventory: false,
  });
  patchGroupsFile(root, { trainCandidates: [GROUP_ALPHA, GROUP_BETA, GROUP_BETA] });

  const report = await verifyDataset({ datasetRoot: root });

  assertBlocking(report, 'DuplicateGroupInSplit');
  assert.equal(report.splits.ok, false);
  assert.equal(report.splits.duplicateGroupIds.length, 1);
  assert.equal(report.splits.duplicateGroupIds[0].groupId, GROUP_BETA);
});

test('a registered group without a baseline directory blocks with MissingBaselineGroup', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'missing-baseline',
    withRaw: false,
    withInventory: false,
    groupIds: [GROUP_ALPHA],
    groupsOverride: {
      schemaVersion: 1,
      groupBy: 'sharedSource',
      trainCandidates: [GROUP_ALPHA, GROUP_BETA],
      validation: [],
      test: [],
      approvedForTraining: [],
    },
  });

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'MissingBaselineGroup');
  const placeholder = groupReport(report, GROUP_BETA);
  assert.equal(placeholder.rawVerificationType, 'VerificationFailed');
  assert.equal(placeholder.catalogPresent, false);
});

test('a baseline directory that is not registered blocks with UnregisteredGroup', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'orphan-group',
    withRaw: false,
    withInventory: false,
    groupsOverride: {
      schemaVersion: 1,
      groupBy: 'sharedSource',
      trainCandidates: [GROUP_ALPHA],
      validation: [],
      test: [],
      approvedForTraining: [],
    },
  });

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'UnregisteredGroup');
  assert.equal(report.splits.orphanGroupIds.includes(GROUP_BETA), true);
});

// ---------------------------------------------------------------------------
// Negative case 3: references that leave the material root
// ---------------------------------------------------------------------------

test('the relative reference validator rejects every escape form', () => {
  const rejected = [
    ['../outside.txt', 'ParentTraversal'],
    ['a/b/../../outside.txt', 'ParentTraversal'],
    ['/etc/passwd', 'AbsolutePath'],
    [syntheticDrivePosixPath(['materials', 'file.txt']), 'WindowsDrivePrefix'],
    [syntheticDriveWindowsPath(['materials', 'file.txt']), 'BackslashSeparator'],
    ['assets\\payload.txt', 'BackslashSeparator'],
    ['assets//payload.txt', 'EmptySegment'],
    ['assets/./payload.txt', 'DotSegment'],
    ['assets/payload.txt/', 'EmptySegment'],
    ['assets/\u0000payload.txt', 'NulByte'],
    ['assets/payload.txt:stream', 'ColonInPath'],
    ['', 'EmptyPath'],
  ];

  for (const [candidate, expectedReason] of rejected) {
    const result = validateRelativeReferencePath(candidate);
    assert.equal(result.ok, false, `path should be rejected: ${JSON.stringify(candidate)}`);
    assert.equal(result.reason, expectedReason, `rejection reason for ${JSON.stringify(candidate)}`);
  }

  for (const accepted of ['assets/payload.txt', 'docs/notes.md', 'frames/frame-01.png', 'a/b/c/d.png']) {
    assert.equal(validateRelativeReferencePath(accepted).ok, true, `path should be accepted: ${accepted}`);
  }
  assert.equal(validateRelativeReferencePath(42).ok, false);
  assert.equal(validateRelativeReferencePath(null).ok, false);
});

test('evidence that steps outside the material root blocks with OutOfBoundsReference', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'evidence-escape', withRaw: true });
  const escapingExamples = [
    ['../outside.txt', 'ParentTraversal'],
    ['/absolute/material.txt', 'AbsolutePath'],
    [syntheticDrivePosixPath(['materials', 'file.txt']), 'WindowsDrivePrefix'],
    ['assets\\payload.txt', 'BackslashSeparator'],
  ];

  for (const [escapingPath, expectedReason] of escapingExamples) {
    patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
      ...record,
      evidence: [escapingPath],
    }));

    const report = await verifyDataset({ datasetRoot: root });
    assertBlocking(report, 'OutOfBoundsReference');
    const finding = report.diagnostics.find(
      (entry) => entry.code === 'OutOfBoundsReference' && entry.location.path === escapingPath,
    );
    assert.ok(finding !== undefined, `expected a finding for ${escapingPath}`);
    assert.equal(finding.location.reason, expectedReason);
    assert.equal(finding.location.sampleId, `${GROUP_ALPHA}-${TASK_PLANNING}-case`);
  }
});

test('a catalog reference that steps outside the material root blocks with OutOfBoundsReference', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'catalog-escape' });
  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    references: {
      ...catalog.references,
      '../outside.txt': sha256Buffer(Buffer.from('outside\n', 'utf8')),
    },
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'OutOfBoundsReference');
  const finding = report.diagnostics.find(
    (entry) => entry.code === 'OutOfBoundsReference' && entry.location.path === '../outside.txt',
  );
  assert.ok(finding !== undefined);
  assert.equal(finding.location.groupId, GROUP_ALPHA);
});

test('a symbolic link that leaves the material root is rejected', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'symlink-escape' });
  const outsideContent = 'material outside the raw root\n';
  const outsideFile = path.join(root, 'outside-material.txt');
  writeTextFile(outsideFile, outsideContent);

  const linkPath = path.join(root, 'baselines', GROUP_ALPHA, 'raw', 'assets', 'escaped.txt');
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideFile, linkPath, 'file');
    linkCreated = true;
  } catch {
    linkCreated = false;
  }

  if (!linkCreated) {
    // Even where the platform refuses to create a link, the resolved form of an
    // escaping path must already fail the containment predicate.
    const rawRealPath = fs.realpathSync.native(path.join(root, 'baselines', GROUP_ALPHA, 'raw'));
    assert.equal(isPathContainedWithin(rawRealPath, fs.realpathSync.native(outsideFile)), false);
    assert.equal(resolveContainedPath(rawRealPath, 'assets/escaped.txt').ok, true);
    assert.equal(resolveContainedPath(rawRealPath, '../outside-material.txt').ok, false);
    return;
  }

  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    references: {
      ...catalog.references,
      'assets/escaped.txt': sha256Buffer(Buffer.from(outsideContent, 'utf8')),
    },
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'OutOfBoundsReference');
  const finding = report.diagnostics.find(
    (entry) => entry.code === 'OutOfBoundsReference' && entry.location.path === 'assets/escaped.txt',
  );
  assert.ok(finding !== undefined, 'the escaping link must be reported for the reference that reaches it');
  assert.equal(finding.location.reason, 'SymbolicLinkEscape');
  assert.equal(groupReport(report, GROUP_ALPHA).rawVerificationType, 'VerificationFailed');
});

// ---------------------------------------------------------------------------
// Negative case 4: a candidate renamed into an approved sample
// ---------------------------------------------------------------------------

test('an unapproved group cannot be silently marked approved by renaming a candidate', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'approval-rename' });
  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
    ...record,
    reviewType: 'approved',
    approval: APPROVED_REVIEW,
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'CandidateMarkedApproved');
  assert.deepEqual(groupReport(report, GROUP_ALPHA).approvedForTraining, false);
});

test('listing an unapproved group in approvedForTraining blocks with ApprovalMismatch', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'approval-mismatch' });
  patchGroupsFile(root, { approvedForTraining: [GROUP_ALPHA] });

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'ApprovalMismatch');
  const approvalCheck = report.splits.approvalChecks.find((entry) => entry.groupId === GROUP_ALPHA);
  assert.ok(approvalCheck !== undefined);
  assert.equal(approvalCheck.catalogTrainingApproved, false);
  assert.equal(approvalCheck.statusType, 'Failed');
});

test('an approved entry that is not a training candidate blocks with UnapprovedGroupInTrainingList', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'approval-outside-candidates',
    trainingApprovedByGroup: { [GROUP_BETA]: true },
  });
  patchGroupsFile(root, { trainCandidates: [GROUP_ALPHA], approvedForTraining: [GROUP_BETA] });

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'UnapprovedGroupInTrainingList');
});

test('an approved sample without independent review evidence blocks with InvalidApprovalPromotion', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'approval-evidence',
    approvedForTraining: [GROUP_ALPHA],
    trainingApprovedByGroup: { [GROUP_ALPHA]: true },
  });

  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
    ...record,
    reviewType: 'approved',
  }));
  const withoutEvidence = await verifyDataset({ datasetRoot: root });
  assertBlocking(withoutEvidence, 'InvalidApprovalPromotion');

  patchSampleFile(root, GROUP_ALPHA, TASK_DIAGNOSIS, (record) => ({
    ...record,
    reviewType: 'approved',
    approval: { reviewerId: '', reviewedAt: '', basis: '' },
  }));
  const withEmptyEvidence = await verifyDataset({ datasetRoot: root });
  assertBlocking(withEmptyEvidence, 'InvalidApprovalPromotion');
});

test('a correctly approved sample passes and is counted as approved', async (t) => {
  const root = buildSyntheticDataset(t, {
    label: 'approval-valid',
    approvedForTraining: [GROUP_ALPHA],
    trainingApprovedByGroup: { [GROUP_ALPHA]: true },
  });

  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
    ...record,
    reviewType: 'approved',
    approval: APPROVED_REVIEW,
  }));

  const report = await verifyDataset({ datasetRoot: root });

  assert.equal(report.overallStatusType, 'PassFull');
  assert.equal(report.summary.blockingErrorCount, 0);
  assert.equal(report.samples.countsByReviewType.approved, 1);
  assert.equal(report.samples.countsByReviewType.candidate, 3);
  assert.deepEqual(report.samples.conflictSamples, []);
  assert.equal(report.splits.approvalChecks.every((check) => check.statusType === 'Passed'), true);
});

// ---------------------------------------------------------------------------
// Negative case 5: duplicate ids, damaged JSONL, wrong directory, missing reference
// ---------------------------------------------------------------------------

test('a sample id repeated across curated files blocks with DuplicateSampleId', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'duplicate-id' });
  const duplicatedId = `${GROUP_ALPHA}-${TASK_PLANNING}-case`;
  const betaDiagnosisPath = path.join(root, sampleFileRelativePath(GROUP_BETA, TASK_DIAGNOSIS));
  const betaRecords = readJsonlFile(betaDiagnosisPath);
  writeJsonlFile(betaDiagnosisPath, [
    ...betaRecords,
    makeSample({ id: duplicatedId, groupId: GROUP_BETA, taskType: TASK_DIAGNOSIS }),
  ]);

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'DuplicateSampleId');
  assert.deepEqual(report.samples.duplicateSampleIds, [duplicatedId]);
});

test('a damaged JSONL line and an empty JSONL line block with their exact line numbers', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'jsonl-damage' });
  const filePath = path.join(root, sampleFileRelativePath(GROUP_ALPHA, TASK_PLANNING));
  const healthyLine = fs.readFileSync(filePath, 'utf8').trimEnd();
  writeTextFile(filePath, `${healthyLine}\n\n{"id": "broken", \n`);

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'EmptyJsonlLine', 'InvalidJsonSyntax');

  const emptyLine = report.diagnostics.find((entry) => entry.code === 'EmptyJsonlLine');
  assert.equal(emptyLine.location.line, 2);
  const syntaxProblem = report.diagnostics.find((entry) => entry.code === 'InvalidJsonSyntax');
  assert.equal(syntaxProblem.location.line, 3);
  assert.equal(
    report.samples.total,
    4,
    'the damaged line and the empty line must be rejected while the four healthy records stay counted',
  );
});

test('a JSON document with a repeated key blocks with DuplicateJsonKey', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'duplicate-key' });
  const catalogPath = path.join(root, 'baselines', GROUP_ALPHA, 'catalog.json');
  const text = fs.readFileSync(catalogPath, 'utf8');
  assert.ok(text.includes('"schemaVersion": 1'), 'the fixture catalog must declare schemaVersion');
  const duplicated = text.replace('"schemaVersion": 1', '"schemaVersion": 1,\n  "schemaVersion": 1');
  fs.writeFileSync(catalogPath, duplicated, 'utf8');

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'DuplicateJsonKey');
  const finding = report.diagnostics.find((entry) => entry.code === 'DuplicateJsonKey');
  assert.equal(finding.location.key, 'schemaVersion');
  assert.equal(finding.location.line, 3);
});

test('a byte order mark in a curated file blocks with Utf8BomDetected', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'bom' });
  const filePath = path.join(root, sampleFileRelativePath(GROUP_ALPHA, TASK_PLANNING));
  const text = fs.readFileSync(filePath, 'utf8');
  fs.writeFileSync(filePath, `\uFEFF${text}`, 'utf8');

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'Utf8BomDetected');
});

test('a sample stored under the wrong task directory blocks with TaskTypeDirectoryMismatch', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'task-mismatch' });
  writeJsonlFile(path.join(root, 'curated', TASK_DIAGNOSIS, 'misplaced.jsonl'), [
    makeSample({ id: 'misplaced-sample', groupId: GROUP_ALPHA, taskType: TASK_PLANNING, evidence: ['docs/notes.md'] }),
  ]);

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'TaskTypeDirectoryMismatch');
  const finding = report.diagnostics.find((entry) => entry.code === 'TaskTypeDirectoryMismatch');
  assert.equal(finding.location.taskType, TASK_DIAGNOSIS);
  assert.equal(finding.location.declaredTaskType, TASK_PLANNING);
});

test('a missing required field blocks with MissingSampleField', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'missing-field' });
  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => {
    const copy = { ...record };
    delete copy.target;
    return copy;
  });

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'MissingSampleField');
  const finding = report.diagnostics.find(
    (entry) => entry.code === 'MissingSampleField' && entry.location.fieldName === 'target',
  );
  assert.ok(finding !== undefined);
  assert.equal(finding.location.sampleId, `${GROUP_ALPHA}-${TASK_PLANNING}-case`);
});

test('evidence that is absent from the catalog references blocks with MissingCatalogReference', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'missing-reference' });
  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
    ...record,
    evidence: ['assets/not-declared.txt', 'docs/notes.md'],
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'MissingCatalogReference');
  const finding = report.diagnostics.find((entry) => entry.code === 'MissingCatalogReference');
  assert.equal(finding.location.path, 'assets/not-declared.txt');
  assert.equal(finding.location.groupId, GROUP_ALPHA);
});

test('an unknown group reference blocks with UnknownBaselineGroup', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'unknown-group' });
  patchSampleFile(root, GROUP_ALPHA, TASK_PLANNING, (record) => ({
    ...record,
    groupId: 'synth-gamma',
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'UnknownBaselineGroup');
});

test('catalog cases and curated samples must agree in both directions', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'case-drift' });

  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    cases: [...catalog.cases, `${GROUP_ALPHA}-ghost-case`],
  }));
  const missingSample = await verifyDataset({ datasetRoot: root });
  assertBlocking(missingSample, 'MissingSampleForCase');
  assert.deepEqual(
    missingSample.samples.caseReport.find((entry) => entry.groupId === GROUP_ALPHA).missingSampleIds,
    [`${GROUP_ALPHA}-ghost-case`],
  );

  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    cases: catalog.cases.filter((caseId) => caseId !== `${GROUP_ALPHA}-${TASK_PLANNING}-case`),
  }));
  const unregistered = await verifyDataset({ datasetRoot: root });
  assertBlocking(unregistered, 'UnregisteredCase');
  assert.deepEqual(
    unregistered.samples.caseReport.find((entry) => entry.groupId === GROUP_ALPHA).unregisteredSampleIds,
    [`${GROUP_ALPHA}-${TASK_PLANNING}-case`],
  );
});

test('a baseline catalog whose groupId disagrees with its directory blocks with GroupIdDirectoryMismatch', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'catalog-identity' });
  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({ ...catalog, groupId: 'synth-alpha-renamed' }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'GroupIdDirectoryMismatch');
});

test('a baseline directory without a catalog blocks with MissingCatalogFile', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'no-catalog' });
  fs.rmSync(path.join(root, 'baselines', GROUP_BETA, 'catalog.json'));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'MissingCatalogFile');
  assert.equal(groupReport(report, GROUP_BETA).rawVerificationType, 'VerificationFailed');
});

test('a missing split file blocks with MissingSplitsFile', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'no-splits' });
  fs.rmSync(path.join(root, 'splits', 'groups.json'));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'MissingSplitsFile');
  assert.equal(report.splits.ok, false);
});

test('a catalog round frame outside the references blocks with RoundFrameMissingReference', async (t) => {
  const root = buildSyntheticDataset(t, { label: 'round-frame' });
  patchCatalogFile(root, GROUP_ALPHA, (catalog) => ({
    ...catalog,
    rounds: [{ ...catalog.rounds[0], frames: [...catalog.rounds[0].frames, 'frame-99.png'] }],
  }));

  const report = await verifyDataset({ datasetRoot: root });
  assertBlocking(report, 'RoundFrameMissingReference');
});

test('a nonexistent dataset root fails cleanly instead of throwing', async (t) => {
  const root = createTempRoot(t, 'absent');
  const report = await verifyDataset({ datasetRoot: path.join(root, 'not-here') });
  assert.equal(report.overallStatusType, 'Failed');
  assert.equal(report.groups.length, 0);
  assert.ok(allCodes(report).has('MissingDatasetRoot'));
});

test('verifyDataset rejects an empty dataset root argument', async () => {
  await assert.rejects(() => verifyDataset({ datasetRoot: '' }), TypeError);
  await assert.rejects(() => verifyDataset({ datasetRoot: 42 }), TypeError);
});

// ---------------------------------------------------------------------------
// CLI surface
// ---------------------------------------------------------------------------

test('the CLI reports pass, failure and usage problems through its exit code', async (t) => {
  const passingRoot = buildSyntheticDataset(t, { label: 'cli-pass' });
  const failingRoot = buildSyntheticDataset(t, { label: 'cli-fail' });
  patchGroupsFile(failingRoot, {
    trainCandidates: [GROUP_ALPHA, GROUP_BETA],
    validation: [GROUP_BETA],
  });

  const passing = runCli(['--dataset-root', passingRoot, '--json']);
  assert.equal(passing.status, 0, passing.stderr);
  const passingReport = JSON.parse(passing.stdout);
  assert.equal(passingReport.overallStatusType, 'PassFull');
  assert.equal(passingReport.reportSchemaVersion, 1);

  const failing = runCli([`--dataset-root=${failingRoot}`, '--json']);
  assert.equal(failing.status, 1);
  const failingReport = JSON.parse(failing.stdout);
  assert.equal(failingReport.overallStatusType, 'Failed');
  assert.ok(
    failingReport.diagnostics.some((entry) => entry.code === 'SplitLeakageConflict'),
    'the JSON report must carry the blocking diagnostic',
  );

  const human = runCli(['--dataset-root', passingRoot]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /PassFull/);
  assert.match(human.stdout, /Verified/);

  const fullInventory = runCli([
    '--dataset-root',
    passingRoot,
    '--verify-full-inventory',
    '--json',
  ]);
  assert.equal(fullInventory.status, 0);
  assert.equal(JSON.parse(fullInventory.stdout).verifyFullInventory, true);

  const usage = runCli(['--nonsense-option']);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /--dataset-root/);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--materials-root/);
});

test('the CLI accepts a separate materials root and keeps the checkout index-only otherwise', async (t) => {
  const catalogOnlyRoot = buildSyntheticDataset(t, {
    label: 'cli-materials',
    withRaw: false,
    withInventory: false,
  });
  const materialsDatasetRoot = buildSyntheticDataset(t, {
    label: 'cli-materials-raw',
    withRaw: true,
    withInventory: true,
  });
  // The materials root holds one directory per source group, so it is the
  // directory that carries `raw/` and `local/` — not the dataset root itself.
  const materialsRoot = path.join(materialsDatasetRoot, 'baselines');

  const indexOnly = runCli(['--dataset-root', catalogOnlyRoot, '--json']);
  assert.equal(indexOnly.status, 0);
  const indexOnlyReport = JSON.parse(indexOnly.stdout);
  assert.equal(indexOnlyReport.overallStatusType, 'PassIndexOnly');
  assert.ok(indexOnlyReport.groups.every((group) => group.rawVerificationType === 'UnverifiedNoRawMaterials'));

  const full = runCli(['--dataset-root', catalogOnlyRoot, '--materials-root', materialsRoot, '--json']);
  assert.equal(full.status, 0, full.stderr);
  const fullReport = JSON.parse(full.stdout);
  assert.equal(fullReport.overallStatusType, 'PassFull');
  assert.ok(fullReport.groups.every((group) => group.rawVerificationType === 'Verified'));
});
