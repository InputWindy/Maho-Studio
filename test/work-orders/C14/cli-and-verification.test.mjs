import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { findMachinePaths } from '../../../src/evidence/bundle.mjs';
import { buildComparisonReport, verifyComparisonReport } from '../../../tools/review-report/index.mjs';
import {
  pngFrame,
  revisionsOf,
  temporaryDirectory,
  writePngFile,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';
const TOOL_ROOT = join(import.meta.dirname, '..', '..', '..', 'tools', 'review-report');
const CLI_PATH = join(TOOL_ROOT, 'cli.mjs');

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: typeof error.status === 'number' ? error.status : 1,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : '',
    };
  }
}

function prepare(t) {
  const root = temporaryDirectory(t);
  const before = writePngFile(root, 'assets/frames/before.png', { tint: [200, 40, 40] });
  const after = writePngFile(root, 'assets/frames/after.png', { tint: [40, 200, 40] });
  const request = {
    requestType: 'FrameComparisonRequest',
    title: 'C14 cli round trip',
    revisions: revisionsOf('rev-before', 'rev-after'),
    views: [{ viewId: 'front', cameraId: 'cam-front', label: '主视角' }],
    frames: [
      pngFrame({ frameId: 'before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', assetPath: before.relativePath, image: before }),
      pngFrame({ frameId: 'after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', assetPath: after.relativePath, image: after }),
    ],
  };
  const requestPath = join(root, 'request.json');
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, 'utf8');
  return {
    root,
    requestPath,
    outDir: join(root, 'out'),
    portablePath: join(root, 'transport', 'comparison.html'),
  };
}

test('C14 the CLI builds, reports and verifies without a machine path in its output', (t) => {
  const { requestPath, outDir, portablePath } = prepare(t);

  const build = runCli([
    '--input',
    requestPath,
    '--out-dir',
    outDir,
    '--portable-out',
    portablePath,
    '--json',
  ]);
  assert.equal(build.code, 0, build.stderr || build.stdout);
  const result = JSON.parse(build.stdout);
  assert.equal(result.statusType, 'Ok');
  assert.equal(result.value.summary.packagedFrameCount, 2);
  assert.equal(result.value.local.verification.statusType, 'Ok');
  assert.equal(result.value.portable.verification.statusType, 'Ok');
  assert.deepEqual(findMachinePaths(result), []);
  assert.equal(existsSync(join(outDir, 'index.html')), true);
  assert.equal(existsSync(join(outDir, 'manifest.json')), true);
  assert.equal(existsSync(portablePath), true);

  const verifyPortable = runCli(['--verify-only', portablePath, '--json']);
  assert.equal(verifyPortable.code, 0, verifyPortable.stderr || verifyPortable.stdout);
  const portableResult = JSON.parse(verifyPortable.stdout);
  assert.equal(portableResult.statusType, 'Ok');
  assert.equal(portableResult.modeType, 'PortableSingleFile');
  assert.equal(portableResult.checkedImageCount, 2);

  const verifyLocal = runCli(['--verify-only', outDir, '--json']);
  assert.equal(verifyLocal.code, 0, verifyLocal.stderr || verifyLocal.stdout);
  assert.equal(JSON.parse(verifyLocal.stdout).modeType, 'Local');

  const verifyManifest = runCli(['--verify-only', join(outDir, 'manifest.json'), '--json']);
  assert.equal(verifyManifest.code, 0, verifyManifest.stderr || verifyManifest.stdout);
  assert.equal(JSON.parse(verifyManifest.stdout).statusType, 'Ok');

  const human = runCli(['--input', requestPath, '--out-dir', join(temporaryDirectory(t), 'plain')]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /comparison report: Ok/);
  assert.deepEqual(findMachinePaths(human.stdout), []);
});

test('C14 the CLI refuses bad usage and a rejected request with a non-zero exit', (t) => {
  const usage = runCli([]);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /--input is required/);

  const unknown = runCli(['--nope', 'value']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option --nope/);

  const missingValue = runCli(['--input']);
  assert.equal(missingValue.code, 2);
  assert.match(missingValue.stderr, /--input needs a value/);

  const { root } = prepare(t);
  const badRequest = join(root, 'bad.json');
  writeFileSync(badRequest, `${JSON.stringify({ requestType: 'FrameComparisonRequest', frames: [] })}\n`, 'utf8');
  const rejected = runCli(['--input', badRequest, '--json']);
  assert.equal(rejected.code, 1);
  assert.equal(JSON.parse(rejected.stdout).statusType, 'Rejected');

  const missingReport = runCli(['--verify-only', join(root, 'nowhere', 'report.html'), '--json']);
  assert.equal(missingReport.code, 1);
  assert.equal(JSON.parse(missingReport.stdout).statusType, 'Rejected');
});

test('C14 verification notices a rewritten byte on either side', async (t) => {
  const { requestPath, outDir, portablePath } = prepare(t);
  const built = await buildComparisonReport({
    input: requestPath,
    outDir,
    portableOut: portablePath,
    at: FIXED_AT,
  });
  assert.equal(built.statusType, 'Ok');

  // One base64 character of one embedded image is flipped.
  const original = readFileSync(portablePath, 'utf8');
  const marker = 'data:image/png;base64,';
  const at = original.indexOf(marker) + marker.length + 40;
  const flipped = original[at] === 'A' ? 'B' : 'A';
  const tampered = `${original.slice(0, at)}${flipped}${original.slice(at + 1)}`;
  writeFileSync(portablePath, tampered, 'utf8');
  const portableVerification = await verifyComparisonReport(portablePath);
  assert.equal(portableVerification.statusType, 'Rejected');
  assert.equal(
    portableVerification.diagnostics.some((entry) => entry.code === 'report.verify-digest'),
    true,
    JSON.stringify(portableVerification.diagnostics),
  );

  // A copied local frame is rewritten with the same length.
  const framesDir = join(outDir, 'frames');
  const [firstFrame] = readdirSync(framesDir);
  const framePath = join(framesDir, firstFrame);
  const bytes = readFileSync(framePath);
  const swapped = Buffer.from(bytes);
  swapped[swapped.length - 1] = swapped[swapped.length - 1] ^ 0xff;
  writeFileSync(framePath, swapped);
  const localVerification = await verifyComparisonReport(outDir);
  assert.equal(localVerification.statusType, 'Rejected');
  assert.equal(
    localVerification.diagnostics.some((entry) => entry.code === 'report.asset-digest'),
    true,
    JSON.stringify(localVerification.diagnostics),
  );

  // An extra file in the managed directory is an orphan, not a silent extra.
  writeFileSync(framePath, bytes);
  writeFileSync(join(framesDir, 'smuggled.png'), bytes);
  const orphanVerification = await verifyComparisonReport(outDir);
  assert.equal(orphanVerification.statusType, 'Rejected');
  assert.equal(
    orphanVerification.diagnostics.some((entry) => entry.code === 'report.verify-orphan'),
    true,
    JSON.stringify(orphanVerification.diagnostics),
  );
});

test('C14 no module of the tool can open a socket', () => {
  const networkModule = /from\s+['"]node:(?:http|https|net|tls|dgram|dns|http2)['"]/;
  for (const file of readdirSync(TOOL_ROOT).filter((name) => name.endsWith('.mjs'))) {
    const source = readFileSync(join(TOOL_ROOT, file), 'utf8');
    assert.equal(networkModule.test(source), false, `${file} must not import a network module`);
    assert.equal(/\bXMLHttpRequest\b[^;]*=\s*new/.test(source), false, `${file} must not construct a request object`);
  }
});
